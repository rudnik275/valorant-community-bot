/**
 * records.ts — the "Рекорды года" section: the funniest single matches and
 * year-long feats. Losing records are welcome here, so being in this section
 * does not count as an award (see `everyoneElse` in build.ts).
 */

import { decodePerRoundAfk } from '../lib/match-codec.ts';
import { renderPlayerName, richMatchLink } from '../publisher/player-render.ts';
import type { YearDb, YearWindow } from './build.ts';
import { bump, byValue, count, matchesText, pct, type MatchRow } from './shared.ts';

/** Below these numbers a record is a coincidence, not a story. */
const MIN = { lobby: 6, knives: 2, duel: 10, nemesis: 10, teamkills: 2, sitting: 5, afk: 10, abilityKills: 50, mapMatches: 20, rateMatches: 100 };
/** A longer break than this ends the sitting. */
const MAX_BREAK_MS = 30 * 60_000;
/** Clove's ultimate running out is stored as a self-kill; it is not a blunder. */
const CLOVE_ULTIMATE = 'Not Dead Yet';

interface Context {
  nameOf: Map<string, string>;
  /** puuid → weapon or ability → kills of enemies. */
  weaponsOf: Map<string, Map<string, number>>;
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
  const section = (title: string, lines: string[]): string =>
    lines.length > 0 ? `<h3>${title}</h3><ul>${lines.map((l) => `<li>${l}</li>`).join('')}</ul>` : '';
  const html = section('⚡ За один матч', matchRecords(rows, ctx))
    + section('📆 За весь год', yearLongRecords(db, window, rows, ctx));
  return html && `<h2>🤯 Рекорды года</h2>${html}`;
}

function matchRecords(rows: MatchRow[], { nameOf, knivesInMatch }: Context): string[] {
  const out: string[] = [];
  const names = (ms: MatchRow[]): string => [...new Set(ms.map((m) => nameOf.get(m.puuid)!))].join(', ');
  const kills = (n: number): string => count(n, 'убийство', 'убийства', 'убийств');

  const topKills = best(rows, (m) => m.kills);
  if (topKills[0]) out.push(`💥 Рубка года: ${kills(topKills[0].kills)} за матч<br>${names(topKills)}`);

  const [wasted] = best(rows.filter((m) => m.result === 'loss'), (m) => m.kills);
  if (wasted) out.push(`🥲 Всё зря: ${kills(wasted.kills)} и поражение ${score(wasted)}<br>${names([wasted])} · ${link(wasted)}`);

  // Fewest kills in a full win; among equals, the one who died more.
  const [passenger] = rows.filter((m) => m.result === 'win' && (m.roundsWon ?? 0) >= 13)
    .sort((a, b) => a.kills - b.kills || b.deaths - a.deaths);
  if (passenger) out.push(`😴 Пассажир года: ${kills(passenger.kills)} и победа ${score(passenger)}<br>${names([passenger])} · ${link(passenger)}`);

  const magnet = best(rows, (m) => m.deaths);
  if (magnet[0]) out.push(`🧲 Магнит для пуль: ${count(magnet[0].deaths, 'смерть', 'смерти', 'смертей')} за матч<br>${names(magnet)} · ${link(magnet[0])}`);

  const [horse] = best(rows, (m) => m.diedFirst);
  if (horse) {
    out.push(`🐴 Троянский конь: первая смерть в ${count(horse.diedFirst, 'раунде', 'раундах', 'раундах')} из ${horse.roundsPlayed}<br>${names([horse])} · ${link(horse)}`);
  }

  const knives = (m: MatchRow): number => knivesInMatch.get(`${m.matchId}|${m.puuid}`) ?? 0;
  const chefs = best(rows, knives, MIN.knives);
  if (chefs[0]) out.push(`🔪 Ножевых дел мастер: ${kills(knives(chefs[0]))} ножом за матч<br>${names(chefs)} · ${link(chefs[0])}`);

  const [longest] = best(rows, (m) => m.lengthMs);
  if (longest) {
    const crew = rows.filter((m) => m.matchId === longest.matchId);
    out.push(`⏳ Самый долгий матч: ${count(longest.lengthMs / 60_000, 'минута', 'минуты', 'минут')}, ${score(longest)}<br>${names(crew)} · ${link(longest)}`);
  }

  const lobbies = new Map<string, MatchRow[]>();
  for (const m of rows) (lobbies.get(m.matchId) ?? lobbies.set(m.matchId, []).get(m.matchId)!).push(m);
  const [party] = best([...lobbies.values()], (crew) => crew.length, MIN.lobby);
  if (party) {
    const winners = party.filter((m) => m.result === 'win');
    const losers = party.filter((m) => m.result === 'loss');
    const sides = winners.length > 0 && losers.length > 0
      ? `${names(winners)} ${score(winners[0]!)} ${names(losers)}` : names(party);
    out.push(`🎪 Полный дом: ${party.length} наших в одном матче<br>${sides} · ${link(party[0]!)}`);
  }
  return out;
}

interface DeathRow {
  victim: string; attacker: string; own: number; n: number; matches: number;
  /** Self-kills other than Clove's ultimate, in matches the victim has a row for. */
  blunders: number;
}

function yearLongRecords(db: YearDb, window: YearWindow, rows: MatchRow[], { nameOf, weaponsOf }: Context): string[] {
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
    out.push(`⚔️ Вендетта года: ${count(duel.for + duel.against, 'убийство', 'убийства', 'убийств')} друг друга<br>${name(duel.a)} ${duel.for}:${duel.against} ${name(duel.b)}`);
  }

  const [nemesis] = best(deaths.filter((d) => !d.own && !nameOf.has(d.attacker)), (d) => d.n, MIN.nemesis);
  const [enemy] = nemesis ? db.prepare(`SELECT name, tag FROM match_rosters WHERE riot_puuid = ? AND name <> '' ORDER BY inserted_at DESC LIMIT 1`)
    .all(nemesis.attacker) as Array<{ name: string; tag: string | null }> : [];
  if (nemesis && enemy) {
    const who = renderPlayerName({ name: enemy.name, tag: enemy.tag ?? '', isCommunity: false });
    out.push(`👹 Заклятый враг: ${who}, ${count(nemesis.n, 'убийство', 'убийства', 'убийств')} за ${matchesText(nemesis.matches)}<br>${name(nemesis.victim)}`);
  }

  const [friendlyFire] = best(deaths.filter((d) => d.own && d.attacker !== d.victim && nameOf.has(d.attacker)), (d) => d.n, MIN.teamkills);
  if (friendlyFire) {
    out.push(`🫠 Бей своих: ${count(friendlyFire.n, 'тимкилл', 'тимкилла', 'тимкиллов')} по одному и тому же тиммейту<br>${name(friendlyFire.attacker)} → ${name(friendlyFire.victim)}`);
  }

  const players = new Map<string, MatchRow[]>();
  for (const m of rows) (players.get(m.puuid) ?? players.set(m.puuid, []).get(m.puuid)!).push(m);
  const regulars = [...players].filter(([, ms]) => ms.length >= MIN.rateMatches);

  const [clumsy] = best(regulars.map(([puuid, ms]) => {
    const n = deaths.filter((d) => d.victim === puuid && d.attacker === puuid).reduce((s, d) => s + d.blunders, 0);
    return { puuid, n, rate: n / ms.length };
  }), (x) => x.rate, Number.MIN_VALUE);
  if (clumsy) {
    out.push(`🧨 Сам себе враг: ${count(clumsy.n, 'смерть', 'смерти', 'смертей')} без помощи соперника<br>${name(clumsy.puuid)}`);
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
    out.push(`🪑 За один присест: ${matchesText(sitting.matches)} за ${count((sitting.to - sitting.from) / 3_600_000, 'час', 'часа', 'часов')}, перерывы не дольше получаса<br>${name(sitting.puuid)}`);
  }

  const [coaster] = best(regulars.map(([puuid, ms]) => {
    const ranks = ms.map((m) => m.rankAfter).filter((r) => r && r !== 'Unrated');
    const n = ranks.filter((r, i) => i > 0 && r !== ranks[i - 1]).length;
    return { puuid, n, matches: ms.length, rate: n / ms.length };
  }), (x) => x.rate, Number.MIN_VALUE);
  if (coaster) {
    out.push(`🎢 Американские горки: ранг менялся ${count(coaster.n, 'раз', 'раза', 'раз')} за ${matchesText(coaster.matches)}<br>${name(coaster.puuid)}`);
  }

  const afk = [...players].map(([puuid, ms]) => ({
    puuid, n: ms.reduce((s, m) => s + [...decodePerRoundAfk(m.afk).values()].filter((away) => away.has(puuid)).length, 0),
  }));
  const tea = best(afk, (x) => x.n, MIN.afk);
  if (tea[0]) out.push(`☕ Чай сам себя не нальёт: ${count(tea[0].n, 'раунд', 'раунда', 'раундов')} в АФК<br>${names(tea.map((x) => x.puuid))}`);

  const ability = (key: string, title: string, by: string): void => {
    const kills = (puuid: string): number => weaponsOf.get(puuid)?.get(key) ?? 0;
    const top = best([...players.keys()], kills, MIN.abilityKills);
    if (top[0]) out.push(`${title}: ${count(kills(top[0]), 'убийство', 'убийства', 'убийств')} ${by}<br>${names(top)}`);
  };
  ability('TURRET', '🤖 Турель за старшего', 'турелью Killjoy');
  ability('Showstopper', '🚀 Ракета в подарок', 'ультой Raze');

  const onMap = [...players].flatMap(([puuid, ms]) => byValue(ms.reduce((acc, m) => { bump(acc, m.map); return acc; }, new Map<string, number>()))
    .filter(([, n]) => n >= MIN.mapMatches)
    .map(([map, n]) => {
      const wins = ms.filter((m) => m.map === map && m.result === 'win').length;
      return { puuid, map, n, wins, share: wins / n };
    }));
  if (onMap.length > 1) {
    const sorted = onMap.sort((a, b) => b.share - a.share || b.n - a.n);
    const line = (title: string, x: (typeof onMap)[number]): string =>
      `${title}: ${pct(x.share)} побед на ${x.map}, ${x.wins} из ${x.n}<br>${name(x.puuid)}`;
    out.push(line('🏡 Дома и стены помогают', sorted[0]!), line('🪦 Личное проклятие', sorted.at(-1)!));
  }
  return out;
}
