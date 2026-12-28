/**
 * records-rebuild.ts — Clear derived records tables and rebuild them from surviving match_records.
 *
 * Extracted from scripts/launch/backfill-records.ts.
 * All functions take an injected `db` parameter — no module-level singleton.
 *
 * clearDerivedRecords(db): DELETE FROM all_time_records + weekly_records.
 * rebuildAllRecords(db, nowMs?): compute every record first, then swap the
 *   tables' contents in one short transaction.
 *   `nowMs` decides which digest window is still open — see
 *   computeWeeklyMvpRecords. Defaults to Date.now(); injected by tests.
 *
 * Idempotent. After a clean rebuild, prev_value/prev_puuid reset to null — acceptable.
 *
 * Both SQLite drivers (bun:sqlite in prod, better-sqlite3 in tests) are
 * synchronous and so are their transactions: every query here must finish with
 * `.all()` / `.get()` / `.run()`. An `await` would commit the swap early, and
 * would let a live detector write a record between the reading and the swap.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyDb = any;

import { asc, desc, isNotNull, and, sql } from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import { matchRecords } from '../db/schema/match_records.ts';
import { allTimeRecords } from '../db/schema/all_time_records.ts';
import { weeklyRecords } from '../db/schema/weekly_records.ts';
import { computeWeekIso, digestWeekEndFor } from '../lib/kyiv-week.ts';

// --------------------------------------------------------------------------
// Helpers (copied from backfill-records.ts)
// --------------------------------------------------------------------------

// Weapons to exclude from kills_per_weapon backfill
export const BACKFILL_EXCLUDED = new Set([
  'Vandal', 'Phantom', 'Knife', 'Fall',
  '9c82e19d-4575-0200-1a81-3eacf00cf872', // Vandal
  'ee8e8d15-496b-07ac-e5f6-8fae5d4c7b1a', // Phantom
  '2f59173c-4bed-b6c3-2191-dea9b58be9c7', // Knife
]);

export const BACKFILL_WEAPON_NAME: Record<string, string> = {
  '4ade7faa-4cf1-8376-95ef-39884480959b': 'Operator',
  '910be174-449b-a89f-1c5d-ffa1a8c3d6c2': 'Marshal',
  '29a0cfab-485b-f5d5-779a-b59f85e204a8': 'Classic',
  '42da8ccc-40d5-affc-beec-15522c2d502d': 'Shorty',
  '44d4e95c-4157-0037-81b2-17841bf2e8e9': 'Frenzy',
  'a03b24d3-4319-996d-0f8c-94bbfba1dfc7': 'Ghost',
  '1baa85b4-4c70-1284-64bb-8481d58f4d8d': 'Sheriff',
  'f7e1b454-50c7-a545-a891-f5c154926dda': 'Stinger',
  '462080d1-4035-2937-7c09-27aa2a5c27a7': 'Spectre',
  'ec845bf4-4f79-ddda-a3da-0db3d5fb9896': 'Bucky',
  '63e6c2b6-4a8e-869c-3d4c-e38355226584': 'Ares',
  '55d8a0f4-4274-ca67-fe2c-06ab45efdf58': 'Odin',
  '2f59173c-4bed-b6c3-2191-dea9b58be9c7': 'Knife',
};

export function backfillCanonicalWeapon(raw: string): string {
  return BACKFILL_WEAPON_NAME[raw] ?? raw;
}

/**
 * Tie-break appended to every winner pick below: earliest achievement first.
 *
 * The live detectors take a record only on a strict `>` (see `upsertRecord`), so
 * the FIRST player to reach a value keeps it until somebody genuinely beats it.
 * A rebuild replays that same stream and has to land on the same person.
 * Without a secondary key SQLite handed a tied record to whichever row the scan
 * happened to emit, so two rebuilds of identical data crowned different people
 * and an unrelated purge silently moved a record nobody had beaten (owner,
 * 2026-08-09).
 *
 * `riot_puuid` separates two players inside the same match (identical
 * `started_at`) and matches the tie-break the digest boards use; `match_id`
 * completes the `match_records` primary key, so the ordering is total and can
 * never fall back on scan order.
 */
const EARLIEST_ACHIEVEMENT_FIRST = [
  matchRecords.started_at,
  matchRecords.riot_puuid,
  matchRecords.match_id,
];

// --------------------------------------------------------------------------
// Public API
// --------------------------------------------------------------------------

/**
 * Delete all rows from all_time_records and weekly_records.
 * Call this before rebuilding to avoid stale entries from departed players.
 */
export function clearDerivedRecords(db: AnyDb): void {
  db.delete(allTimeRecords).run();
  db.delete(weeklyRecords).run();
}

type AllTimeRecordRow = typeof allTimeRecords.$inferInsert;
type WeeklyRecordRow = typeof weeklyRecords.$inferInsert;

interface MatchRecordSpec {
  recordType: string;
  /** The `match_records` column whose maximum is the record. */
  column: SQLiteColumn;
  /** Column value → stored record value. Identity when omitted. */
  toValue?: (raw: number) => number;
}

/**
 * Records that are simply "the highest value of one column in one match".
 *
 * Every such type the live detectors write MUST be listed: the rebuild wipes
 * them all, and a type that is not restored restarts from zero. That is how
 * 🐴 Троянский конь gave the group a fresh «новый рекорд» on 1, then 3, then 4,
 * then 9 первых смертей over one week (owner, 2026-08-09).
 */
const MATCH_RECORD_SPECS: MatchRecordSpec[] = [
  { recordType: 'kills_match', column: matchRecords.kills },
  { recordType: 'damage_dealt_match', column: matchRecords.damage_dealt },
  { recordType: 'damage_received_match', column: matchRecords.damage_received },
  { recordType: 'deaths_match', column: matchRecords.deaths },
  { recordType: 'headshots_match', column: matchRecords.headshots },
  { recordType: 'legshots_match', column: matchRecords.legshots },
  { recordType: 'died_first_rounds_match', column: matchRecords.died_first_rounds },
  { recordType: 'survived_last_rounds_match', column: matchRecords.survived_last_rounds },
  {
    recordType: 'longest_match_minutes',
    column: matchRecords.game_length_ms,
    toValue: (ms) => Math.round(ms / 60000),
  },
  { recordType: 'longest_match_rounds', column: matchRecords.rounds_played },
];

function computeMatchRecord(
  db: AnyDb,
  { recordType, column, toValue }: MatchRecordSpec,
): AllTimeRecordRow[] {
  const top = db
    .select({
      riot_puuid: matchRecords.riot_puuid,
      match_id: matchRecords.match_id,
      started_at: matchRecords.started_at,
      raw: column,
    })
    .from(matchRecords)
    .where(and(isNotNull(matchRecords.riot_puuid), isNotNull(column)))
    .orderBy(desc(column), ...EARLIEST_ACHIEVEMENT_FIRST)
    .limit(1)
    .get();
  if (!top) return [];
  const value = toValue ? toValue(top.raw) : top.raw;
  if (value <= 0) return [];
  return [toRecordRow(recordType, '', { ...top, value })];
}

function toRecordRow(
  recordType: string,
  weapon: string,
  best: { riot_puuid: string; match_id: string; started_at: number; value: number },
): AllTimeRecordRow {
  return {
    record_type: recordType,
    weapon,
    riot_puuid: best.riot_puuid,
    value: best.value,
    match_id: best.match_id,
    achieved_at: best.started_at,
    prev_value: null,
    prev_puuid: null,
  };
}

function computeWeeklyMvpRecords(db: AnyDb, nowMs: number): WeeklyRecordRow[] {
  const allRows = db
    .select({
      riot_puuid: matchRecords.riot_puuid,
      started_at: matchRecords.started_at,
      is_match_mvp: matchRecords.is_match_mvp,
    })
    .from(matchRecords)
    .where(isNotNull(matchRecords.riot_puuid))
    // Oldest first, so the digest window below advances with a single cursor
    // instead of re-deriving the Kyiv wall clock for every one of the group's
    // thousands of rows.
    .orderBy(asc(matchRecords.started_at))
    .all();

  if (allRows.length === 0) return [];

  // The window the digest has NOT closed yet — the weekly tick owns it. It is
  // the tick that writes `weekly_records` for the running week, and
  // `upsertWeeklyLeader` only ever raises, so a rebuild that pre-fills that row
  // from a partial week leaves the tick unable to beat its own bar: it returns
  // at `!beatenForWeek` and «👑 Король MVP за неделю» is dropped for that week
  // without a trace. This rebuild fires from the 06:30 reconcile whenever a
  // member actually leaves, so any midweek departure could silence the week's
  // crown (owner, 2026-08-09).
  const openWeekEnd = digestWeekEndFor(nowMs);

  const weekMap = new Map<string, Map<string, number>>();
  // A match counts towards the digest window it was PLAYED IN — digest to
  // digest (Sun 19:00 Kyiv; Fri before 2026-10-02, see `lib/kyiv-week.ts`) —
  // not towards its ISO Mon–Sun calendar week. Bucketing by
  // `computeWeekIso(started_at)` moved every Friday-evening and weekend match
  // into the neighbouring row, so the rebuild and the tick summed different
  // matches under the same key: past weeks were rewritten with counts no digest
  // ever announced, and `getAllTimeMaxWeeklyValue` — the bar every future crown
  // has to clear — was raised to values no digest window ever produced.
  let windowEnd = -Infinity;
  let windowIso = '';
  for (const row of allRows) {
    if (row.started_at >= windowEnd) {
      windowEnd = digestWeekEndFor(row.started_at);
      windowIso = computeWeekIso(windowEnd);
    }
    // Sorted ascending: once a row lands in the open window, so does every row
    // after it.
    if (windowEnd >= openWeekEnd) break;
    if (!weekMap.has(windowIso)) weekMap.set(windowIso, new Map());
    const puuidMap = weekMap.get(windowIso)!;
    const prev = puuidMap.get(row.riot_puuid!) ?? 0;
    puuidMap.set(row.riot_puuid!, prev + (row.is_match_mvp ?? 0));
  }

  const records: WeeklyRecordRow[] = [];
  for (const [weekIso, puuidMap] of weekMap.entries()) {
    // Most MVPs, ties to the smallest puuid — the exact rule the live weekly
    // tick uses (`ORDER BY SUM(is_match_mvp) DESC, riot_puuid` in
    // weekly-mvp-record.ts), so a rebuild can never crown a different king than
    // the tick did. The old `count > leaderCount` scan kept whichever tied
    // player the Map happened to hold first, and that order came straight from
    // an unordered SELECT — two rebuilds of the same data disagreed about the
    // same past week. Bare `<` rather than localeCompare, to compare bytes the
    // way SQLite's BINARY collation does.
    const [leader] = [...puuidMap.entries()].sort(
      (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
    );
    if (!leader) continue;
    const [leaderPuuid, leaderCount] = leader;
    if (leaderCount < 1) continue;

    records.push({
      record_type: 'mvp_count_week',
      week_iso: weekIso,
      riot_puuid: leaderPuuid,
      value: leaderCount,
    });
  }
  return records;
}

interface WeaponKillsRow {
  riot_puuid: string;
  match_id: string;
  started_at: number;
  weapon: string;
  kills: number;
}

/**
 * Best single-match kill count per weapon.
 *
 * The counting happens inside SQLite on purpose. `kill_events_compact` holds
 * every kill of the lobby (~30 KB a row, ~500 MB in total by 2026-12); reading
 * the column into JS outgrew the container's 512 MB and the kernel killed the
 * bot mid-rebuild (2026-12-01). Never select that column across the table.
 */
function computeKillsPerWeapon(db: AnyDb): AllTimeRecordRow[] {
  const rows: WeaponKillsRow[] = db.all(sql`
    SELECT riot_puuid, match_id, started_at, weapon, COUNT(*) AS kills
    FROM (
      SELECT
        m.riot_puuid, m.match_id, m.started_at,
        CASE WHEN k.type = 'object' THEN json_extract(k.value, '$.weapon') END AS weapon,
        CASE WHEN k.type = 'object' THEN json_extract(k.value, '$.attacker_puuid') END AS attacker
      FROM match_records m,
        json_each(CASE WHEN json_valid(m.kill_events_compact) THEN m.kill_events_compact ELSE '[]' END) k
      WHERE m.riot_puuid IS NOT NULL
    )
    WHERE attacker = riot_puuid AND weapon IS NOT NULL
    GROUP BY riot_puuid, match_id, weapon
    ORDER BY started_at, riot_puuid, match_id
  `);

  // Oldest match first and a strict `>`, exactly as the live stream saw them
  // (EARLIEST_ACHIEVEMENT_FIRST): a tied weapon stays with whoever got there
  // first. Counts accumulate because one match may name the same weapon both by
  // id and by name.
  const counts = new Map<string, number>();
  const bestByWeapon = new Map<string, WeaponKillsRow & { value: number }>();
  for (const row of rows) {
    if (BACKFILL_EXCLUDED.has(row.weapon)) continue;
    const weapon = backfillCanonicalWeapon(row.weapon);
    const key = `${row.match_id}|${row.riot_puuid}|${weapon}`;
    const value = (counts.get(key) ?? 0) + row.kills;
    counts.set(key, value);
    if (value > (bestByWeapon.get(weapon)?.value ?? 0)) bestByWeapon.set(weapon, { ...row, value });
  }

  return [...bestByWeapon].map(([weapon, best]) => toRecordRow('kills_per_weapon', weapon, best));
}

/**
 * Clear derived records and rebuild all record types from surviving match_records.
 * This re-attributes records to the best remaining member after a purge.
 *
 * All or nothing: a rebuild that throws or is killed midway leaves the previous
 * records in place. It used to clear first and count afterwards, so the
 * 2026-12-01 crash left the weapon records empty and the digest crowned
 * «Sheriff · 7» over a best of 15. Counting stays outside the transaction
 * because it takes seconds and would hold the write lock against a live bot
 * when this runs from `scripts/launch/backfill-records.ts`.
 */
export async function rebuildAllRecords(db: AnyDb, nowMs: number = Date.now()): Promise<void> {
  const allTime = [
    ...MATCH_RECORD_SPECS.flatMap((spec) => computeMatchRecord(db, spec)),
    ...computeKillsPerWeapon(db),
  ];
  const weekly = computeWeeklyMvpRecords(db, nowMs);

  db.transaction((tx: AnyDb) => {
    clearDerivedRecords(tx);
    for (const row of allTime) tx.insert(allTimeRecords).values(row).run();
    for (const row of weekly) tx.insert(weeklyRecords).values(row).run();
  });
}
