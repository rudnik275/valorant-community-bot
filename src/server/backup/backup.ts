/**
 * backup.ts — nightly backup of what cannot be fetched again (ADR 0006).
 *
 * The live database is ~600 MB and 85% of it is `kill_events_compact`: every
 * kill of all ten players, stored once per community member in the match. The
 * bot reads other people's kills only while detecting events right after the
 * scan. Records, aces and knives need the player's OWN kills, so the backup
 * keeps those and drops the rest: ~95 MB of SQLite, ~10 MB gzipped.
 *
 * The result is a complete database with the live schema, so restoring is
 * "put the file in place and start the bot" — migrations and
 * `rebuildAllRecords` work on it unchanged.
 *
 * No `bun:sqlite` import here: Vitest runs under Node, so the driver is injected.
 */

import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';

/** The part of `Database` that bun:sqlite and better-sqlite3 share. */
export interface SqliteHandle {
  exec(sql: string): unknown;
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
  close(): unknown;
}

export type OpenDatabase = (path: string) => SqliteHandle;

export interface BackupStore {
  put(key: string, filePath: string): Promise<void>;
  get(key: string, filePath: string): Promise<void>;
  /** Every key under `prefix`. */
  list(prefix: string): Promise<string[]>;
  delete(key: string): Promise<void>;
}

/** Row count per copied table. */
export type TableCounts = Record<string, number>;

/**
 * The bucket is shared with another project, and Litestream used
 * `valorant-bot/data.db/`. Nothing outside this prefix is ever listed or deleted.
 */
export const BACKUP_PREFIX = 'valorant-bot/backups/';
const BACKUP_KEY = /^valorant-bot\/backups\/\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\.db\.gz$/;
export const KEEP_BACKUPS = 30;

/**
 * Schema is kept, rows are not. `match_rosters` is read only while rendering a
 * match event minutes after the scan; a restored bot never looks at old ones.
 */
const TABLES_WITHOUT_ROWS = new Set(['match_rosters']);

const quoteId = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const quoteText = (value: string): string => `'${value.replaceAll("'", "''")}'`;

/** An unreadable blob is copied as it is: a backup must not lose what it cannot parse. */
const OWN_KILLS_ONLY = `CASE WHEN json_valid(t.kill_events_compact) THEN (
    SELECT json_group_array(json(k.value)) FROM json_each(t.kill_events_compact) k
    WHERE k.type = 'object' AND json_extract(k.value, '$.attacker_puuid') = t.riot_puuid
  ) ELSE t.kill_events_compact END`;

function countRows(db: SqliteHandle, tables: string[]): TableCounts {
  return Object.fromEntries(
    tables.map((table) => {
      const [row] = db.prepare(`SELECT COUNT(*) AS n FROM main.${quoteId(table)}`).all() as [{ n: number }];
      return [table, Number(row.n)];
    }),
  );
}

function listTables(db: SqliteHandle, schema: 'main' | 'live'): Array<{ name: string; sql: string }> {
  return db
    .prepare(
      `SELECT name, sql FROM ${schema}.sqlite_master
       WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_litestream_*'
       ORDER BY name`,
    )
    .all() as Array<{ name: string; sql: string }>;
}

/**
 * Write the trimmed copy of `livePath` into the empty database `out`.
 *
 * The live file is attached and only ever read. One transaction covers every
 * table, so the copy is a single consistent moment even while the bot writes.
 */
export function writeSlimCopy(out: SqliteHandle, livePath: string): TableCounts {
  out.exec('PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA foreign_keys=OFF;');
  out.exec(`ATTACH ${quoteText(livePath)} AS live`);
  out.exec('BEGIN');

  const tables = listTables(out, 'live');
  for (const { name, sql } of tables) {
    out.exec(sql);
    if (TABLES_WITHOUT_ROWS.has(name)) continue;
    const columns = (
      out.prepare(`SELECT name FROM pragma_table_info(${quoteText(name)}, 'live')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    const values = columns.map((column) =>
      name === 'match_records' && column === 'kill_events_compact' ? OWN_KILLS_ONLY : `t.${quoteId(column)}`,
    );
    out.exec(
      `INSERT INTO main.${quoteId(name)} (${columns.map(quoteId).join(', ')})
       SELECT ${values.join(', ')} FROM live.${quoteId(name)} t`,
    );
  }

  const indexes = out
    .prepare(`SELECT sql FROM live.sqlite_master WHERE type = 'index' AND sql IS NOT NULL AND tbl_name NOT GLOB '_litestream_*'`)
    .all() as Array<{ sql: string }>;
  for (const { sql } of indexes) out.exec(sql);

  out.exec('COMMIT');
  out.exec('DETACH live');
  return countRows(out, tables.map((t) => t.name));
}

/** Throws unless the file at `path` is a healthy database. Returns its row counts. */
function inspectDatabase(openDatabase: OpenDatabase, path: string): TableCounts {
  const db = openDatabase(path);
  try {
    const [check] = db.prepare('PRAGMA quick_check').all() as Array<Record<string, unknown>>;
    const verdict = Object.values(check ?? {})[0];
    if (verdict !== 'ok') throw new Error(`backup is corrupt: quick_check said ${String(verdict)}`);
    const counts = countRows(db, listTables(db, 'main').map((t) => t.name));
    if (!counts['users']) throw new Error('backup has no users');
    return counts;
  } finally {
    db.close();
  }
}

async function downloadDatabase(store: BackupStore, key: string, targetPath: string): Promise<void> {
  const archive = `${targetPath}.gz`;
  try {
    await store.get(key, archive);
    await pipeline(createReadStream(archive), createGunzip(), createWriteStream(targetPath));
  } finally {
    await rm(archive, { force: true });
  }
}

/** Oldest first — the timestamp in the key sorts as text. */
export async function listBackups(store: BackupStore): Promise<string[]> {
  return (await store.list(BACKUP_PREFIX)).filter((key) => BACKUP_KEY.test(key)).sort();
}

export interface RunBackupDeps {
  livePath: string;
  store: BackupStore;
  openDatabase: OpenDatabase;
  now?: Date;
}

export interface BackupResult {
  key: string;
  counts: TableCounts;
  pruned: string[];
}

/**
 * Copy → gzip → upload → download it back and open it → prune old backups.
 *
 * The read-back is the point: the previous setup reported a healthy sync for
 * months while its compaction failed. Old backups go only after the new one
 * has proved it can be opened.
 */
export async function runBackup({ livePath, store, openDatabase, now = new Date() }: RunBackupDeps): Promise<BackupResult> {
  const dir = await mkdtemp(join(tmpdir(), 'valorant-backup-'));
  try {
    const copyPath = join(dir, 'copy.db');
    const out = openDatabase(copyPath);
    let counts: TableCounts;
    try {
      counts = writeSlimCopy(out, livePath);
    } finally {
      out.close();
    }

    const archivePath = `${copyPath}.gz`;
    await pipeline(createReadStream(copyPath), createGzip({ level: 9 }), createWriteStream(archivePath));
    await rm(copyPath);

    const key = `${BACKUP_PREFIX}${now.toISOString().slice(0, 19).replaceAll(':', '-')}Z.db.gz`;
    await store.put(key, archivePath);

    const readBackPath = join(dir, 'read-back.db');
    await downloadDatabase(store, key, readBackPath);
    const stored = inspectDatabase(openDatabase, readBackPath);
    if (JSON.stringify(stored) !== JSON.stringify(counts)) {
      throw new Error(`stored backup differs from the copy: ${JSON.stringify({ counts, stored })}`);
    }

    const pruned = (await listBackups(store)).slice(0, -KEEP_BACKUPS);
    for (const old of pruned) await store.delete(old);
    return { key, counts, pruned };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export interface RestoreBackupDeps {
  key: string;
  livePath: string;
  store: BackupStore;
  openDatabase: OpenDatabase;
  now?: Date;
}

/**
 * Put a backup in place of the live database. The bot must be stopped.
 *
 * The download is checked before the current file is touched, and the current
 * file (with its WAL) is set aside, never deleted.
 */
export async function restoreBackup({ key, livePath, store, openDatabase, now = new Date() }: RestoreBackupDeps): Promise<{ counts: TableCounts; previous: string | null }> {
  const incoming = `${livePath}.restoring`;
  let counts: TableCounts;
  try {
    await downloadDatabase(store, key, incoming);
    counts = inspectDatabase(openDatabase, incoming);
  } catch (err) {
    await rm(incoming, { force: true });
    throw err;
  }

  const previous = existsSync(livePath) ? `${livePath}.before-restore-${now.getTime()}` : null;
  for (const suffix of ['', '-wal', '-shm']) {
    if (!existsSync(livePath + suffix)) continue;
    // A WAL left behind would be replayed into the restored file.
    if (previous) await rename(livePath + suffix, previous + suffix);
    else await rm(livePath + suffix);
  }
  await rename(incoming, livePath);
  return { counts, previous };
}
