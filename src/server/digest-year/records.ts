/**
 * records.ts — the two record sections: the funniest single matches and
 * year-long feats. Losing records are welcome here, so being in this section
 * does not count as an award (see `everyoneElse` in build.ts).
 */

import { decodePerRoundAfk } from '../lib/match-codec.ts';
import { renderPlayerName, richMatchLink } from '../publisher/player-render.ts';
import { mapToEmojiHtml } from '../publisher/valorant-emoji.ts';
import type { YearDb, YearWindow } from './build.ts';
import { bump, byValue, count, matchesText, pct, type MatchRow } from './shared.ts';

/** Below these numbers a record is a coincidence, not a story. */
const MIN = { lobby: 6, knives: 2, duel: 10, nemesis: 10, teamkills: 2, sitting: 5, afk: 10, mapMatches: 20, rateMatches: 100 };
/** A longer break than this ends the sitting. */
const MAX_BREAK_MS = 30 * 60_000;
/** Clove's ultimate running out is stored as a self-kill; it is not a blunder. */
const CLOVE_ULTIMATE = 'Not Dead Yet';

interface Context {
  nameOf: Map<string, string>;
  /** `matchId|puuid` → knife kills. */
  knivesInMatch: Map<string, number>;
}

/** The rows sharing the highest value, or [] when it is below `min`. */
function best<T>(items: T[], value: (x: T) => number, min = 1): T[] {
  const top = items.reduce((m, x) => Math.max(m, value(x)), -Infinity);
  return top >= min ? items.filter((x) => value(x) === top) : [];
}

const score = (m: MatchRow): string => `${m.roundsWon}:${m.roundsLost}`;
const link = (m: MatchRow): string =>
  richMatchLink({ url: `https://tracker.gg/valorant/match/${m.matchId}`, mapName: m.map });

export function yearRecords(db: YearDb, window: YearWindow, rows: MatchRow[], ctx: Context): string {
  const section = (title: string, lines: string[]): string => (lines.length > 0 ? `<h3>${title}</h3>${lines.join('<br>')}` : '');
  return section('⚡ Рекорды за матч', matchRecords(rows, ctx))
    + section('🤯 Рекорды за год', yearLongRecords(db, window, rows, ctx));
}

function matchRecords(rows: MatchRow[], { nameOf, knivesInMatch }: Context): string[] {
  const out: string[] = [];
  const names = (ms: MatchRow[]): string => [...new Set(ms.map((m) => nameOf.get(m.puuid)!))].join(', ');
  const kills = (n: number): string => count(n, 'убийство', 'убийства', 'убийств');

  const topKills = best(rows, (m) => m.kills);
  if (topKills[0]) out.push(`💥 ${names(topKills)} · ${kills(topKills[0].kills)}`);

  const [wasted] = best(rows.filter((m) => m.result === 'loss'), (m) => m.kills);
  if (wasted) out.push(`🥲 ${names([wasted])} · ${kills(wasted.kills)} и поражение ${score(wasted)} · ${link(wasted)}`);

  // Fewest kills in a full win; among equals, the one who died more.
  const [passenger] = rows.filter((m) => m.result === 'win' && (m.roundsWon ?? 0) >= 13)
    .sort((a, b) => a.kills - b.kills || b.deaths - a.deaths);
  if (passenger) out.push(`😴 ${names([passenger])} · ${kills(passenger.kills)} и победа ${score(passenger)} · ${link(passenger)}`);

  const magnet = best(rows, (m) => m.deaths);
  if (magnet[0]) out.push(`🧲 ${names(magnet)} · ${count(magnet[0].deaths, 'смерть', 'смерти', 'смертей')} · ${link(magnet[0])}`);

  const [horse] = best(rows, (m) => m.diedFirst);
  if (horse) {
    out.push(`🐴 ${names([horse])} · первая смерть в ${count(horse.diedFirst, 'раунде', 'раундах', 'раундах')} из ${horse.roundsPlayed} · ${link(horse)}`);
  }

  const knives = (m: MatchRow): number => knivesInMatch.get(`${m.matchId}|${m.puuid}`) ?? 0;
  const chefs = best(rows, knives, MIN.knives);
  if (chefs[0]) out.push(`🔪 ${names(chefs)} · ${kills(knives(chefs[0]))} ножом · ${link(chefs[0])}`);

  const [longest] = best(rows, (m) => m.lengthMs);
  if (longest) {
    const crew = rows.filter((m) => m.matchId === longest.matchId);
    out.push(`⏳ ${names(crew)} · ${count(longest.lengthMs / 60_000, 'минута', 'минуты', 'минут')}, ${score(longest)} · ${link(longest)}`);
  }

  const lobbies = new Map<string, MatchRow[]>();
  for (const m of rows) (lobbies.get(m.matchId) ?? lobbies.set(m.matchId, []).get(m.matchId)!).push(m);
  const [party] = best([...lobbies.values()], (crew) => crew.length, MIN.lobby);
  if (party) {
    const winners = party.filter((m) => m.result === 'win');
    const losers = party.filter((m) => m.result === 'loss');
    const sides = winners.length > 0 && losers.length > 0
      ? `${names(winners)} ${score(winners[0]!)} ${names(losers)}` : names(party);
    out.push(`🎪 ${party.length} наших в одном матче: ${sides} · ${link(party[0]!)}`);
  }
  return out;
}

interface DeathRow {
  victim: string; attacker: string; own: number; n: number; matches: number;
  /** Self-kills other than Clove's ultimate, in matches the victim has a row for. */
  blunders: number;
}

function yearLongRecords(db: YearDb, window: YearWindow, rows: MatchRow[], { nameOf }: Context): string[] {
  const out: string[] = [];
  const name = (puuid: string): string => nameOf.get(puuid)!;
  const names = (puuids: string[]): string => puuids.map(name).join(', ');

  // One row per match, not the victim's own row: matches played before someone
  // joined the group are stored only for the others, and their duels still count.
  const deaths = (db.prepare(`
    SELECT json_extract(k.value, '$.victim_puuid') victim, json_extract(k.value, '$.attacker_puuid') attacker,
           json_extract(k.value, '$.attacker_team') = json_extract(k.value, '$.victim_team') own,
           count(*) n, count(DISTINCT m.match_id) matches,
           sum(json_extract(k.value, '$.attacker_puuid') = json_extract(k.value, '$.victim_puuid')
               AND json_extract(k.value, '$.weapon') <> '${CLOVE_ULTIMATE}'
               AND EXISTS (SELECT 1 FROM match_records o WHERE o.match_id = m.match_id AND o.riot_puuid = json_extract(k.value, '$.victim_puuid'))) blunders
    FROM match_records m, json_each(m.kill_events_compact) k
    WHERE m.rowid IN (SELECT min(rowid) FROM match_records WHERE started_at >= ? AND started_at < ? GROUP BY match_id)
      AND json_extract(k.value, '$.victim_puuid') IN (SELECT riot_puuid FROM users)
    GROUP BY 1, 2, 3`).all(window.from, window.to) as DeathRow[]).filter((d) => nameOf.has(d.victim) && d.attacker);

  const killed = new Map(deaths.filter((d) => !d.own).map((d) => [`${d.attacker}|${d.victim}`, d.n]));
  const duels = deaths.filter((d) => !d.own && nameOf.has(d.attacker)).map((d) => {
    const back = killed.get(`${d.victim}|${d.attacker}`) ?? 0;
    return { a: d.attacker, b: d.victim, for: d.n, against: back };
  }).filter((d) => d.for > d.against || (d.for === d.against && d.a < d.b));
  const [duel] = best(duels, (d) => d.for + d.against, MIN.duel);
  if (duel) {
    out.push(`⚔️ ${name(duel.a)} ${duel.for}:${duel.against} ${name(duel.b)} · вендетта года`);
  }

  const [nemesis] = best(deaths.filter((d) => !d.own && !nameOf.has(d.attacker)), (d) => d.n, MIN.nemesis);
  const [enemy] = nemesis ? db.prepare(`SELECT name, tag FROM match_rosters WHERE riot_puuid = ? AND name <> '' ORDER BY inserted_at DESC LIMIT 1`)
    .all(nemesis.attacker) as Array<{ name: string; tag: string | null }> : [];
  if (nemesis && enemy) {
    const who = renderPlayerName({ name: enemy.name, tag: enemy.tag ?? '', isCommunity: false, hideTag: true });
    out.push(`👹 ${name(nemesis.victim)} · ${count(nemesis.n, 'смерть', 'смерти', 'смертей')} от одного и того же ${who}`);
  }

  const [friendlyFire] = best(deaths.filter((d) => d.own && d.attacker !== d.victim && nameOf.has(d.attacker)), (d) => d.n, MIN.teamkills);
  if (friendlyFire) {
    out.push(`🫠 ${name(friendlyFire.attacker)} → ${name(friendlyFire.victim)} · ${count(friendlyFire.n, 'тимкилл', 'тимкилла', 'тимкиллов')}`);
  }

  const players = new Map<string, MatchRow[]>();
  for (const m of rows) (players.get(m.puuid) ?? players.set(m.puuid, []).get(m.puuid)!).push(m);
  const regulars = [...players].filter(([, ms]) => ms.length >= MIN.rateMatches);

  const [clumsy] = best(regulars.map(([puuid, ms]) => {
    const n = deaths.filter((d) => d.victim === puuid && d.attacker === puuid).reduce((s, d) => s + d.blunders, 0);
    return { puuid, n, rate: n / ms.length };
  }), (x) => x.rate, Number.MIN_VALUE);
  if (clumsy) {
    out.push(`🧨 ${name(clumsy.puuid)} · ${count(clumsy.n, 'смерть', 'смерти', 'смертей')} без помощи врага`);
  }

  const sittings = [...players].flatMap(([puuid, ms]) => {
    const all: Array<{ puuid: string; matches: number; from: number; to: number }> = [];
    for (const m of ms) {
      const last = all.at(-1);
      const end = m.startedAt + m.lengthMs;
      if (last && m.startedAt - last.to <= MAX_BREAK_MS) { last.matches++; last.to = end; } else all.push({ puuid, matches: 1, from: m.startedAt, to: end });
    }
    return all;
  });
  const [sitting] = best(sittings.filter((x) => x.matches >= MIN.sitting), (x) => x.to - x.from);
  if (sitting) {
    out.push(`🪑 ${name(sitting.puuid)} · ${matchesText(sitting.matches)} за ${count((sitting.to - sitting.from) / 3_600_000, 'час', 'часа', 'часов')} почти без пауз`);
  }

  const [coaster] = best(regulars.map(([puuid, ms]) => {
    const ranks = ms.map((m) => m.rankAfter).filter((r) => r && r !== 'Unrated');
    const n = ranks.filter((r, i) => i > 0 && r !== ranks[i - 1]).length;
    return { puuid, n, matches: ms.length, rate: n / ms.length };
  }), (x) => x.rate, Number.MIN_VALUE);
  if (coaster) {
    out.push(`🎢 ${name(coaster.puuid)} · ${count(coaster.n, 'смена', 'смены', 'смен')} ранга за ${matchesText(coaster.matches)}`);
  }

  const afk = [...players].map(([puuid, ms]) => ({
    puuid, n: ms.reduce((s, m) => s + [...decodePerRoundAfk(m.afk).values()].filter((away) => away.has(puuid)).length, 0),
  }));
  const tea = best(afk, (x) => x.n, MIN.afk);
  if (tea[0]) out.push(`☕ ${names(tea.map((x) => x.puuid))} · ${count(tea[0].n, 'раунд', 'раунда', 'раундов')} в АФК`);

  const onMap = [...players].flatMap(([puuid, ms]) => byValue(ms.reduce((acc, m) => { bump(acc, m.map); return acc; }, new Map<string, number>()))
    .filter(([, n]) => n >= MIN.mapMatches)
    .map(([map, n]) => {
      const wins = ms.filter((m) => m.map === map && m.result === 'win').length;
      return { puuid, map, n, wins, share: wins / n };
    }));
  if (onMap.length > 1) {
    const sorted = onMap.sort((a, b) => b.share - a.share || b.n - a.n);
    const line = (emoji: string, x: (typeof onMap)[number]): string =>
      `${emoji} ${name(x.puuid)} · ${pct(x.share)} побед на ${mapToEmojiHtml(x.map)} ${x.map}, ${x.wins} из ${x.n}`;
    out.push(line('🏡', sorted[0]!), line('🪦', sorted.at(-1)!));
  }
  return out;
}
