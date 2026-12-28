/**
 * backup.test.ts — real SQLite files, a directory in place of the bucket.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { rebuildAllRecords } from '../publisher/records-rebuild.ts';
import {
  BACKUP_PREFIX,
  KEEP_BACKUPS,
  listBackups,
  restoreBackup,
  runBackup,
  type BackupStore,
  type OpenDatabase,
} from './backup.ts';

const MIGRATIONS_FOLDER = join(process.cwd(), 'drizzle');
const NOW = new Date('2026-12-29T03:00:00Z');
const openDatabase: OpenDatabase = (path) => new Database(path);

const kill = (attacker: string, weapon: string, round = 1) => ({
  round, weapon, attacker_puuid: attacker, victim_puuid: 'victim', attacker_team: 'Blue', victim_team: 'Red',
});

describe('backup', () => {
  let dir: string;
  let livePath: string;
  let live: Database.Database;
  let store: BackupStore;
  const bucketFile = (key: string) => join(dir, 'bucket', key);

  function addMatch(puuid: string, matchId: string, startedAt: number, kills: string) {
    live
      .prepare(`INSERT INTO match_records (riot_puuid, match_id, started_at, map, agent, kills, deaths, assists, result, rounds_played, is_match_mvp, kill_events_compact) VALUES (?, ?, ?, 'Ascent', 'Jett', 20, 5, 2, 'win', 25, 1, ?)`)
      .run(puuid, matchId, startedAt, kills);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'backup-test-'));
    livePath = join(dir, 'data.db');
    live = new Database(livePath);
    live.pragma('journal_mode = WAL');
    live.pragma('foreign_keys = ON');
    migrate(drizzle(live), { migrationsFolder: MIGRATIONS_FOLDER });

    live.exec(`INSERT INTO users (telegram_id, riot_puuid, riot_name) VALUES (1, 'me', 'O''Neil "ツ"'), (2, 'friend', 'Friend')`);
    addMatch('me', 'm1', 1000, JSON.stringify([kill('me', 'Sheriff'), kill('me', 'Sheriff', 2), kill('friend', 'Odin'), kill('stranger', 'Odin')]));
    addMatch('friend', 'm1', 1000, JSON.stringify([kill('me', 'Sheriff'), kill('friend', 'Odin'), kill('stranger', 'Odin')]));
    live.exec(`INSERT INTO match_rosters (match_id, riot_puuid, team) VALUES ('m1', 'me', 'Blue'), ('m1', 'stranger', 'Red')`);
    live.exec(`INSERT INTO detected_events (event_type, riot_puuid, match_id, payload_json) VALUES ('ace', 'me', 'm1', '{}')`);
    live.exec('CREATE TABLE _litestream_seq (id INTEGER PRIMARY KEY, seq INTEGER); INSERT INTO _litestream_seq VALUES (1, 7)');

    store = {
      put: async (key, path) => {
        mkdirSync(dirname(bucketFile(key)), { recursive: true });
        copyFileSync(path, bucketFile(key));
      },
      get: async (key, path) => copyFileSync(bucketFile(key), path),
      list: async (prefix) =>
        existsSync(bucketFile(prefix)) ? readdirSync(bucketFile(prefix)).map((name) => prefix + name) : [],
      delete: async (key) => rmSync(bucketFile(key)),
    };
  });

  afterEach(() => {
    live.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function backupAndRestore(): Promise<Database.Database> {
    const { key } = await runBackup({ livePath, store, openDatabase, now: NOW });
    const target = join(dir, 'restored', 'data.db');
    mkdirSync(dirname(target), { recursive: true });
    await restoreBackup({ key, livePath: target, store, openDatabase, now: NOW });
    return new Database(target);
  }

  it('keeps every row of the important tables, and only the player\'s own kills', async () => {
    addMatch('me', 'm-broken', 2000, 'not-json');
    addMatch('me', 'm-empty', 3000, '[]');

    const restored = await backupAndRestore();

    expect(restored.prepare('SELECT * FROM users ORDER BY telegram_id').all()).toEqual(
      live.prepare('SELECT * FROM users ORDER BY telegram_id').all(),
    );
    expect(restored.prepare('SELECT * FROM detected_events').all()).toEqual(live.prepare('SELECT * FROM detected_events').all());
    const kills = Object.fromEntries(
      (restored.prepare('SELECT riot_puuid || match_id AS k, kill_events_compact AS v FROM match_records').all() as Array<{ k: string; v: string }>).map((r) => [r.k, r.v]),
    );
    expect(JSON.parse(kills['mem1']!)).toEqual([kill('me', 'Sheriff'), kill('me', 'Sheriff', 2)]);
    expect(JSON.parse(kills['friendm1']!)).toEqual([kill('friend', 'Odin')]);
    expect(kills['mem-empty']).toBe('[]');
    expect(kills['mem-broken']).toBe('not-json');
    restored.close();
  });

  it('drops rosters and Litestream bookkeeping but keeps the live schema', async () => {
    const restored = await backupAndRestore();
    const schema = (db: Database.Database) =>
      db.prepare(`SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE '%litestream%' ORDER BY type, name`).all();

    expect(schema(restored)).toEqual(schema(live));
    expect(restored.prepare('SELECT * FROM match_rosters').all()).toEqual([]);
    expect(restored.prepare(`SELECT name FROM sqlite_master WHERE name LIKE '%litestream%'`).all()).toEqual([]);
    restored.close();
  });

  it('a restored database migrates and rebuilds the same records as the live one', async () => {
    const restored = await backupAndRestore();
    restored.pragma('foreign_keys = ON');
    migrate(drizzle(restored), { migrationsFolder: MIGRATIONS_FOLDER });

    await rebuildAllRecords(drizzle(live), NOW.getTime());
    await rebuildAllRecords(drizzle(restored), NOW.getTime());

    const records = (db: Database.Database) => [
      db.prepare('SELECT * FROM all_time_records ORDER BY record_type, weapon').all(),
      db.prepare('SELECT * FROM weekly_records').all(),
    ];
    expect(records(restored)).toEqual(records(live));
    expect(records(restored)[0]).toContainEqual(expect.objectContaining({ weapon: 'Sheriff', value: 2, riot_puuid: 'me' }));
    restored.close();
  });

  it('does not change the live database', async () => {
    const before = live.prepare('SELECT total_changes() AS n, (SELECT COUNT(*) FROM sqlite_master) AS objects').get();
    const version = live.pragma('data_version', { simple: true });
    await runBackup({ livePath, store, openDatabase, now: NOW });
    expect(live.prepare('SELECT total_changes() AS n, (SELECT COUNT(*) FROM sqlite_master) AS objects').get()).toEqual(before);
    expect(live.pragma('data_version', { simple: true })).toBe(version);
  });

  it(`keeps the newest ${KEEP_BACKUPS} backups and touches nothing else in the bucket`, async () => {
    mkdirSync(bucketFile(BACKUP_PREFIX), { recursive: true });
    const key = (day: number) => `${BACKUP_PREFIX}2026-11-${String(day).padStart(2, '0')}T03-00-00Z.db.gz`;
    for (let day = 1; day <= KEEP_BACKUPS; day++) writeFileSync(bucketFile(key(day)), 'old');
    writeFileSync(bucketFile(`${BACKUP_PREFIX}notes.txt`), 'someone else put this here');

    const { key: fresh, pruned } = await runBackup({ livePath, store, openDatabase, now: NOW });

    expect(pruned).toEqual([key(1)]);
    const kept = await listBackups(store);
    expect(kept).toHaveLength(KEEP_BACKUPS);
    expect(kept.at(-1)).toBe(fresh);
    expect(existsSync(bucketFile(`${BACKUP_PREFIX}notes.txt`))).toBe(true);
  });

  it('fails and keeps the old backups when the stored file cannot be opened', async () => {
    mkdirSync(bucketFile(BACKUP_PREFIX), { recursive: true });
    for (let day = 1; day <= 30; day++) writeFileSync(bucketFile(`${BACKUP_PREFIX}2026-11-${String(day).padStart(2, '0')}T03-00-00Z.db.gz`), 'old');
    const lossy: BackupStore = { ...store, put: async (key) => writeFileSync(bucketFile(key), 'truncated') };

    await expect(runBackup({ livePath, store: lossy, openDatabase, now: NOW })).rejects.toThrow();
    expect((await listBackups(store)).filter((k) => k.includes('2026-11-'))).toHaveLength(30);
  });

  it('restore sets the current database aside, WAL included, and refuses a bad download', async () => {
    const { key } = await runBackup({ livePath, store, openDatabase, now: NOW });
    const target = join(dir, 'prod.db');
    writeFileSync(target, 'current');
    writeFileSync(`${target}-wal`, 'current wal');

    const bad = `${BACKUP_PREFIX}2026-01-01T03-00-00Z.db.gz`;
    writeFileSync(bucketFile(bad), 'garbage');
    await expect(restoreBackup({ key: bad, livePath: target, store, openDatabase, now: NOW })).rejects.toThrow();
    expect(existsSync(`${target}-wal`)).toBe(true);
    expect(existsSync(`${target}.restoring`)).toBe(false);

    const { previous, counts } = await restoreBackup({ key, livePath: target, store, openDatabase, now: NOW });
    expect(counts).toMatchObject({ users: 2, match_records: 2, match_rosters: 0 });
    expect(existsSync(previous!) && existsSync(`${previous}-wal`)).toBe(true);
    expect(existsSync(`${target}-wal`)).toBe(false);
  });
});
