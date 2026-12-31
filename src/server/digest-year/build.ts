/**
 * build.ts — the year digest: one Rich Message with the group's year in numbers
 * followed by the year's awards and records, a line for everyone the awards left out, and
 * the New Year greeting.
 *
 * Posted by hand once a year through `scripts/year-digest.ts`, after the owner
 * has read a preview. Every winner is picked from the data at build time, so
 * the code names nobody.
 *
 * Clutches are left out on purpose: Riot's clutch flag has only been stored
 * since October 2026 (#385), so a yearly count would be wrong for 2026.
 */

import { imageTag, type YearImage } from './images.ts';
import { yearRecords } from './records.ts';
import { bump, byValue, count, dayText, dec, kyiv, matchesOf, matchesText, MONTHS, num, pct, sum, type MatchRow } from './shared.ts';
import { readOccurrences } from '../digest/ace-knife.ts';
import { decodeRounds } from '../lib/match-codec.ts';
import { findDeficit, type Deficit } from '../publisher/detectors/match-comeback.ts';
import { renderPlayerName, richMatchLink } from '../publisher/player-render.ts';
import { RANK_LABEL_TO_ID } from '../publisher/rank-emoji.ts';
import { agentToEmojiHtml, mapToEmojiHtml, weaponToEmojiHtml } from '../publisher/valorant-emoji.ts';

/** The part of a SQLite driver this module needs; bun:sqlite and better-sqlite3 both fit. */
export interface YearDb {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}

export interface YearWindow {
  year: number;
  /** Start of the counted period, ms. */
  from: number;
  /** End of the counted period (exclusive), ms. */
  to: number;
  /** Set when counting did not start in January; shown in the footer. */
  footer?: string;
  /** Pictures sent along with the post; a missing one is simply left out. */
  images?: YearImage[];
}

/** Percentages and averages only compete from this many matches up. */
const MIN_MATCHES = 100;
const MIN_DUO_MATCHES = 60;
const MIN_MAP_RESULTS = 200;
/** Personal facts: below these numbers a "most of all" would be about nothing. */
const MIN_AGENT_MATCHES = 50;
const MIN_WEAPON_KILLS = 100;
const MIN_WIN_STREAK = 5;
const MIN_KNIVES = 5;
const MIN_SHARE_MATCHES = 10;
/** How many people may get the same kind of fact, so the section does not repeat itself. */
const MAX_SAME_FACT = 5;

interface PlayerYear {
  puuid: string; nameHtml: string; matches: number;
  kills: number; deaths: number; assists: number; mvp: number; hours: number;
  headShare: number; legShare: number; nightShare: number; morningShare: number;
  agents: Map<string, number>; days: Map<string, number>;
  lossStreak: number; winStreak: number; maxKills: number; maxAssists: number; firstRank: string | null; lastRank: string | null;
  aces: number; knives: number;
}

/** Everyone on the best value, or [] when nobody qualifies. Ties share the award. */
function leaders(players: PlayerYear[], value: (p: PlayerYear) => number, minMatches = 1): PlayerYear[] {
  const rows = players.filter((p) => p.matches >= minMatches).map((p) => ({ p, v: value(p) }));
  const best = Math.max(...rows.map((r) => r.v));
  return best > 0 ? rows.filter((r) => r.v === best).map((r) => r.p) : [];
}

function summarise(puuid: string, nameHtml: string, rows: MatchRow[], aces: number, knives: number): PlayerYear {
  const agents = new Map<string, number>();
  const days = new Map<string, number>();
  let night = 0, morning = 0, losses = 0, lossStreak = 0, wins = 0, winStreak = 0;
  for (const m of rows) {
    const { day, hour } = kyiv(m.startedAt);
    bump(agents, m.agent);
    bump(days, day);
    if (hour < 5) night++;
    if (hour >= 6 && hour < 12) morning++;
    losses = m.result === 'loss' ? losses + 1 : 0;
    lossStreak = Math.max(lossStreak, losses);
    wins = m.result === 'win' ? wins + 1 : 0;
    winStreak = Math.max(winStreak, wins);
  }
  const hits = sum(rows, (m) => m.head + m.body + m.legs) || 1;
  const ranks = rows.map((m) => m.rankAfter).filter((r): r is string => (RANK_LABEL_TO_ID[r ?? ''] ?? 0) > 0);
  return {
    puuid, nameHtml, matches: rows.length, agents, days, lossStreak, winStreak, aces, knives,
    maxKills: Math.max(...rows.map((m) => m.kills)), maxAssists: Math.max(...rows.map((m) => m.assists)),
    kills: sum(rows, (m) => m.kills), deaths: sum(rows, (m) => m.deaths), assists: sum(rows, (m) => m.assists),
    mvp: sum(rows, (m) => m.mvp), hours: sum(rows, (m) => m.lengthMs) / 3_600_000,
    headShare: sum(rows, (m) => m.head) / hits, legShare: sum(rows, (m) => m.legs) / hits,
    nightShare: night / rows.length, morningShare: morning / rows.length,
    firstRank: ranks[0] ?? null, lastRank: ranks.at(-1) ?? null,
  };
}

interface Duo { puuids: [string, string]; matches: number; winShare: number }

/** Pairs who finished a match on the same side. Draws are skipped: they do not tell the sides apart. */
function duos(rows: MatchRow[]): Duo[] {
  const sides = new Map<string, MatchRow[]>();
  for (const m of rows) {
    if (m.result === 'draw') continue;
    const key = `${m.matchId}|${m.result}|${m.roundsWon}`;
    sides.set(key, [...(sides.get(key) ?? []), m]);
  }
  const pairs = new Map<string, { puuids: [string, string]; matches: number; wins: number }>();
  for (const side of sides.values()) {
    const team = [...side].sort((a, b) => a.puuid.localeCompare(b.puuid));
    team.forEach((a, i) => team.slice(i + 1).forEach((b) => {
      const key = `${a.puuid}|${b.puuid}`;
      const pair = pairs.get(key) ?? { puuids: [a.puuid, b.puuid], matches: 0, wins: 0 };
      pair.matches++;
      if (a.result === 'win') pair.wins++;
      pairs.set(key, pair);
    }));
  }
  return [...pairs.values()].map((p) => ({ puuids: p.puuids, matches: p.matches, winShare: p.wins / p.matches }));
}

export function buildYearDigest(db: YearDb, window: YearWindow): string {
  const users = db.prepare('SELECT riot_puuid puuid, riot_name name, riot_tag tag FROM users WHERE riot_puuid IS NOT NULL')
    .all() as Array<{ puuid: string; name: string | null; tag: string | null }>;
  // Tags only tell namesakes apart; everyone else reads better without one.
  const nameOf = new Map(users.map((u) => [u.puuid, renderPlayerName({
    name: u.name ?? '', tag: u.tag ?? '', isCommunity: true, hideTag: users.filter((x) => x.name === u.name).length === 1,
  })]));

  const rows = (db.prepare(`
    SELECT riot_puuid puuid, match_id matchId, started_at startedAt, map, agent, kills, deaths, assists, result,
           coalesce(headshots, 0) head, coalesce(bodyshots, 0) body, coalesce(legshots, 0) legs,
           coalesce(is_match_mvp, 0) mvp, coalesce(game_length_ms, 0) lengthMs, team_rounds_won roundsWon,
           team_rounds_lost roundsLost, rounds_played roundsPlayed, coalesce(died_first_rounds, 0) diedFirst, per_round_afk_compact afk, rank_after rankAfter, rounds_compact rounds
    FROM match_records WHERE started_at >= ? AND started_at < ? ORDER BY started_at`)
    .all(window.from, window.to) as MatchRow[]).filter((m) => nameOf.has(m.puuid));
  if (rows.length === 0) throw new Error('no matches in the window');

  const events = (db.prepare(`
    SELECT e.event_type type, e.riot_puuid puuid, e.match_id matchId, e.payload_json payload
    FROM detected_events e JOIN match_records m ON m.match_id = e.match_id AND m.riot_puuid = e.riot_puuid
    WHERE e.event_type IN ('ace', 'knife_kill') AND m.started_at >= ? AND m.started_at < ?`)
    .all(window.from, window.to) as Array<{ type: string; puuid: string; matchId: string; payload: string }>);
  const aces = new Map<string, number>();
  const knives = new Map<string, number>();
  const knivesInMatch = new Map<string, number>();
  for (const e of events) {
    if (e.type === 'ace') bump(aces, e.puuid, readOccurrences('ace', e.payload));
    if (e.type === 'knife_kill') {
      const n = readOccurrences('knife_kill', e.payload);
      bump(knives, e.puuid, n);
      bump(knivesInMatch, `${e.matchId}|${e.puuid}`, n);
    }
  }

  // Counted inside SQLite: the kill blobs are ~30 KB per row and must not all be loaded at once.
  const weaponRows = db.prepare(`
    SELECT m.riot_puuid puuid, json_extract(k.value, '$.weapon') weapon, count(*) n
    FROM match_records m, json_each(m.kill_events_compact) k
    WHERE m.started_at >= ? AND m.started_at < ? AND json_extract(k.value, '$.attacker_puuid') = m.riot_puuid
      AND json_extract(k.value, '$.attacker_team') <> json_extract(k.value, '$.victim_team')
    GROUP BY 1, 2`).all(window.from, window.to) as Array<{ puuid: string; weapon: string; n: number }>;
  const weapons = new Map<string, number>();
  const weaponsOf = new Map<string, Map<string, number>>();
  for (const w of weaponRows) {
    bump(weapons, w.weapon, w.n);
    bump(weaponsOf.get(w.puuid) ?? weaponsOf.set(w.puuid, new Map()).get(w.puuid)!, w.weapon, w.n);
  }

  const perPlayer = new Map<string, MatchRow[]>();
  for (const m of rows) (perPlayer.get(m.puuid) ?? perPlayer.set(m.puuid, []).get(m.puuid)!).push(m);
  const players = [...perPlayer].map(([puuid, ms]) =>
    summarise(puuid, nameOf.get(puuid)!, ms, aces.get(puuid) ?? 0, knives.get(puuid) ?? 0));

  const pairs = duos(rows);
  const prizes = awards(rows, players, pairs, nameOf);
  const image = (name: YearImage): string => (window.images?.includes(name) ? imageTag(name) : '');
  return `<h2>🎆 Наш ${window.year}</h2>` + image('cover') + groupYear(rows, players, weapons)
    + image('awards') + '<h3>🏆 Премия года</h3>' + prizes.lines.join('<br>')
    + image('records') + yearRecords(db, window, rows, { nameOf, knivesInMatch })
    + everyoneElse(players, prizes.named, pairs, weaponsOf, nameOf)
    + image('greeting') + greeting(window.year, new Set(rows.map((m) => m.matchId)).size)
    + `<footer>${window.footer ? `${window.footer}. ` : ''}Премии за проценты и K/D: от ${MIN_MATCHES} матчей</footer>`;
}

function groupYear(rows: MatchRow[], players: PlayerYear[], weapons: Map<string, number>): string {
  const months = new Map<string, Set<string>>();
  const days = new Map<string, Set<string>>();
  const maps = new Map<string, Set<string>>();
  const mapResults = new Map<string, { n: number; wins: number }>();
  const agents = new Map<string, number>();
  const add = (m: Map<string, Set<string>>, key: string, id: string): void =>
    void (m.get(key) ?? m.set(key, new Set()).get(key)!).add(id);
  for (const m of rows) {
    const { day } = kyiv(m.startedAt);
    add(months, day.slice(0, 7), m.matchId);
    add(days, day, m.matchId);
    add(maps, m.map, m.matchId);
    bump(agents, m.agent);
    const r = mapResults.get(m.map) ?? { n: 0, wins: 0 };
    mapResults.set(m.map, { n: r.n + 1, wins: r.wins + (m.result === 'win' ? 1 : 0) });
  }
  const sizes = (m: Map<string, Set<string>>): Array<[string, number]> => byValue(new Map([...m].map(([k, s]) => [k, s.size])));

  const byMonth = [...months].sort().map(([month, ids]) => ({ name: MONTHS[Number(month.slice(5)) - 1]!, n: ids.size }));
  const busiest = Math.max(...byMonth.map((m) => m.n));
  const chart = byMonth.map((m) => '▁▂▃▄▅▆▇█'[Math.max(0, Math.round((8 * m.n) / busiest) - 1)]).join('');
  const [hotDay, hotDayMatches] = sizes(days)[0]!;
  const [topMap] = sizes(maps)[0]!;
  const [topAgent] = byValue(agents)[0]!;
  const [topWeapon] = byValue(weapons)[0] ?? [''];
  const rated = [...mapResults].filter(([, r]) => r.n >= MIN_MAP_RESULTS)
    .map(([map, r]) => ({ map, share: r.wins / r.n })).sort((a, b) => b.share - a.share);
  const mapLine = (emoji: string, r: { map: string; share: number }): string => `${emoji} ${mapToEmojiHtml(r.map)} ${r.map} · ${pct(r.share)} побед`;
  const favourites = [`${mapToEmojiHtml(topMap)} ${topMap}`, `${agentToEmojiHtml(topAgent)} ${topAgent}`,
    ...(topWeapon ? [`${weaponToEmojiHtml(topWeapon)} ${topWeapon}`] : [])];

  return [
    `🎮 <b>${matchesText(new Set(rows.map((m) => m.matchId)).size)}</b>, ${count(sum(players, (p) => p.hours) / 24, 'сутки', 'суток', 'суток')} в игре`,
    `💀 <b>${count(sum(rows, (m) => m.kills), 'убийство', 'убийства', 'убийств')}</b>`,
    `🃏 <b>${count(sum(players, (p) => p.aces), 'эйс', 'эйса', 'эйсов')}</b> и 🔪 <b>${num(sum(players, (p) => p.knives))}</b> ножом`,
    ...(byMonth.length > 1 ? [`📅 ${byMonth[0]!.name} <code>${chart}</code> ${byMonth.at(-1)!.name}`] : []),
    `🔥 ${dayText(hotDay)} · ${matchesText(hotDayMatches)} за день`,
    `❤️ ${favourites.join(', ')}`,
    ...(rated.length > 1 ? [mapLine('🍀', rated[0]!), mapLine('☠️', rated.at(-1)!)] : []),
  ].join('<br>');
}

/** One line per award: emoji, who, what for. */
function awards(
  rows: MatchRow[],
  players: PlayerYear[],
  pairs: Duo[],
  nameOf: Map<string, string>,
): { lines: string[]; named: Set<string> } {
  const lines: string[] = [];
  const named = new Set<string>();
  const award = (emoji: string, puuids: string[], separator: string, why: string): void => {
    puuids.forEach((p) => named.add(p));
    lines.push(`${emoji} ${puuids.map((p) => nameOf.get(p)!).join(separator)} · ${why}`);
  };
  const give = (emoji: string, winners: PlayerYear[], why: (p: PlayerYear) => string): void => {
    if (winners.length > 0) award(emoji, winners.map((p) => p.puuid), ' и ', why(winners[0]!));
  };
  const kd = (p: PlayerYear): number => p.kills / Math.max(1, p.deaths);
  const topAgentOf = (p: PlayerYear): [string, number] => byValue(p.agents)[0]!;
  const topDayOf = (p: PlayerYear): [string, number] => byValue(p.days)[0]!;
  const climb = (p: PlayerYear): number =>
    (RANK_LABEL_TO_ID[p.lastRank ?? ''] ?? 0) - (RANK_LABEL_TO_ID[p.firstRank ?? ''] ?? 0);

  give('👑', leaders(players, (p) => p.kills), (p) => {
    const leads = [
      'убийств',
      ...(leaders(players, (x) => x.aces).includes(p) ? ['эйсов'] : []),
      ...(leaders(players, (x) => x.knives).includes(p) ? ['ножей'] : []),
      ...(leaders(players, (x) => x.mvp).includes(p) ? ['MVP'] : []),
    ];
    return `игрок года, больше всех ${leads.length > 1 ? `${leads.slice(0, -1).join(', ')} и ${leads.at(-1)}` : leads[0]}`;
  });
  give('🕹', leaders(players, (p) => p.matches), (p) => `${matchesText(p.matches)}, ${count(p.hours / 24, 'сутки', 'суток', 'суток')} в игре`);
  give('🎯', leaders(players, (p) => p.headShare, MIN_MATCHES), (p) =>
    `${pct(p.headShare)} в голову${leaders(players, kd, MIN_MATCHES).includes(p) ? `, лучший K/D ${dec(kd(p), 2)}` : ''}`);
  give('🦵', leaders(players, (p) => p.legShare, MIN_MATCHES), (p) => `гроза коленей, ${pct(p.legShare)} в ноги`);
  give('🤝', leaders(players, (p) => p.assists / p.matches, MIN_MATCHES), (p) => `${dec(p.assists / p.matches, 1)} ассиста за матч`);
  give('📈', leaders(players, climb, MIN_MATCHES), (p) => `рост года, ${p.firstRank} → ${p.lastRank}`);
  const universal = leaders(players, (p) => p.agents.size);
  give('🎭', universal, (p) => `${universal.length > 1 ? 'по ' : ''}${count(p.agents.size, 'разный агент', 'разных агента', 'разных агентов')}`);
  give('💍', leaders(players, (p) => topAgentOf(p)[1] / p.matches, MIN_MATCHES), (p) => {
    const [agent, n] = topAgentOf(p);
    return `однолюб, ${pct(n / p.matches)} матчей на ${agentToEmojiHtml(agent)} ${agent}`;
  });
  give('🦉', leaders(players, (p) => p.nightShare, MIN_MATCHES), (p) => `сова года, ${pct(p.nightShare)} матчей ночью`);
  give('🌅', leaders(players, (p) => p.morningShare, MIN_MATCHES), (p) => `жаворонок года, ${pct(p.morningShare)} матчей до полудня`);
  give('🏃', leaders(players, (p) => topDayOf(p)[1]), (p) => {
    const [day, n] = topDayOf(p);
    return `марафон, ${matchesText(n)} за ${dayText(day)}`;
  });
  give('🧱', leaders(players, (p) => p.lossStreak), (p) => `${count(p.lossStreak, 'поражение', 'поражения', 'поражений')} подряд, и всё ещё с нами`);

  const closest = [...pairs].sort((a, b) => b.matches - a.matches)[0];
  if (closest) award('👯', closest.puuids, ' + ', `${matchesText(closest.matches)} вместе`);
  const regular = pairs.filter((d) => d.matches >= MIN_DUO_MATCHES).sort((a, b) => b.winShare - a.winShare);
  if (regular.length > 1) {
    for (const [emoji, d] of [['💚', regular[0]!], ['💔', regular.at(-1)!]] as const) {
      award(emoji, d.puuids, ' + ', `${pct(d.winShare)} побед за ${matchesText(d.matches)}`);
    }
  }

  // Read from the rounds, not from match_comeback events: the oldest matches have none.
  // Same deficit: the match with more of our people in it wins.
  const comebacks = new Map<string, { match: MatchRow; deficit: Deficit; crew: string[] }>();
  for (const m of rows) {
    if (m.result !== 'win' || !m.rounds) continue;
    const seen = comebacks.get(m.matchId);
    if (seen) { seen.crew.push(m.puuid); continue; }
    const rounds = decodeRounds(m.rounds).filter((r): r is typeof r & { w: string } => Boolean(r.w));
    const deficit = findDeficit(rounds, m.roundsWon);
    if (deficit && deficit.maxDeficit > 0) comebacks.set(m.matchId, { match: m, deficit, crew: [m.puuid] });
  }
  const best = [...comebacks.values()]
    .sort((a, b) => b.deficit.maxDeficit - a.deficit.maxDeficit || b.crew.length - a.crew.length)[0];
  if (best) {
    const { displayedPoint: low, playerScore, opponentScore } = best.deficit;
    award('🔙', best.crew, ', ', `камбэк года, с ${low.player}:${low.opponent} до ${playerScore}:${opponentScore} · `
      + richMatchLink({ url: `https://tracker.gg/valorant/match/${best.match.matchId}`, mapName: best.match.map }));
  }
  return { lines, named };
}

/**
 * One line for each person the awards did not name, so everybody finds
 * themselves in the post. Each gets the fact they stand highest with in the
 * whole group; a fact that is only personal ranks below a real top-3 place.
 */
function everyoneElse(
  players: PlayerYear[],
  named: Set<string>,
  pairs: Duo[],
  weaponsOf: Map<string, Map<string, number>>,
  nameOf: Map<string, string>,
): string {
  const rest = players.filter((p) => !named.has(p.puuid)).sort((a, b) => b.matches - a.matches);
  if (rest.length === 0) return '';

  const facts: Array<{ kind: string; p: PlayerYear; rank: number; value: number; text: string }> = [];
  const PERSONAL = 3;
  const compete = (kind: string, min: number, value: (p: PlayerYear) => number, text: (p: PlayerYear, place: number, alone: boolean) => string | null, handicap = 0): void => {
    for (const p of rest) {
      const v = value(p);
      if (v < min) continue;
      const place = 1 + players.filter((x) => value(x) > v).length;
      const sharing = players.filter((x) => value(x) === v).length - 1;
      const line = text(p, place, sharing === 0);
      if (line) facts.push({ kind, p, rank: place + sharing + handicap, value: v, text: line });
    }
  };
  /** The fact with its top-3 place; null further down or on a shared place. */
  const top3 = (place: number, alone: boolean, fact: string): string | null =>
    alone && place <= 3 ? `${fact}, ${['больше всех', 'второе место', 'третье место'][place - 1]}` : null;
  const killsText = (n: number): string => count(n, 'убийство', 'убийства', 'убийств');

  for (const agent of new Set(players.flatMap((p) => [...p.agents.keys()]))) {
    compete('agent', MIN_AGENT_MATCHES, (p) => p.agents.get(agent) ?? 0, (p, place, alone) =>
      top3(place, alone, `${matchesText(p.agents.get(agent)!)} на ${agentToEmojiHtml(agent)} ${agent}`));
  }
  // Abilities and unknown ids have no weapon icon; the knife has its own line.
  for (const weapon of new Set([...weaponsOf.values()].flatMap((w) => [...w.keys()]))) {
    const icon = weaponToEmojiHtml(weapon);
    if (!icon || weapon === 'Knife') continue;
    const kills = (p: PlayerYear): number => weaponsOf.get(p.puuid)?.get(weapon) ?? 0;
    compete('weapon', MIN_WEAPON_KILLS, kills, (p, place, alone) => top3(place, alone, `${killsText(kills(p))} из ${icon} ${weapon}`));
  }
  compete('knives', MIN_KNIVES, (p) => p.knives, (p, place, alone) => top3(place, alone, `🔪 ${killsText(p.knives)} ножом`));
  compete('aces', 1, (p) => p.aces, (p, place, alone) => top3(place, alone, `🃏 ${count(p.aces, 'эйс', 'эйса', 'эйсов')}`));
  compete('assists', 1, (p) => p.maxAssists, (p, place, alone) =>
    place === 1 && alone ? `${count(p.maxAssists, 'ассист', 'ассиста', 'ассистов')} за матч, больше всех` : null);
  compete('streak', MIN_WIN_STREAK, (p) => p.winStreak, (p, place) =>
    `${count(p.winStreak, 'победа', 'победы', 'побед')} подряд${place === 1 ? ', лучшая серия года' : ''}`);
  const bestMatch = (p: PlayerYear): string => `${killsText(p.maxKills)} за матч`;
  compete('kills', 1, (p) => p.maxKills, bestMatch);

  const enough = (p: PlayerYear, n: number): number => (p.matches >= MIN_SHARE_MATCHES ? n / p.matches : 0);
  compete('knife-rate', Number.MIN_VALUE, (p) => (p.knives >= MIN_KNIVES ? enough(p, p.knives) : 0), (p) =>
    `🔪 ${killsText(p.knives)} ножом за ${matchesText(p.matches)}`, PERSONAL);
  /** "все 30 матчей" or "25 из 36 матчей". */
  const part = (n: number, p: PlayerYear): string => (n === p.matches ? `все ${matchesText(n)}` : `${num(n)} из ${matchesOf(p.matches)}`);
  compete('main', Number.MIN_VALUE, (p) => enough(p, byValue(p.agents)[0]![1]), (p) => {
    const [agent, n] = byValue(p.agents)[0]!;
    return `${part(n, p)} на ${agentToEmojiHtml(agent)} ${agent}`;
  }, PERSONAL);
  const mateOf = new Map<string, { puuid: string; matches: number }>();
  for (const { puuids: [a, b], matches } of pairs) {
    for (const [me, mate] of [[a, b], [b, a]] as const) {
      if (matches > (mateOf.get(me)?.matches ?? 0)) mateOf.set(me, { puuid: mate, matches });
    }
  }
  compete('mate', Number.MIN_VALUE, (p) => enough(p, mateOf.get(p.puuid)?.matches ?? 0), (p) => {
    const mate = mateOf.get(p.puuid)!;
    return `${part(mate.matches, p)} вместе с ${nameOf.get(mate.puuid)}`;
  }, PERSONAL);

  const chosen = new Map<string, string>();
  const used = new Map<string, number>();
  for (const f of facts.sort((a, b) => a.rank - b.rank || b.value - a.value)) {
    if (chosen.has(f.p.puuid) || (used.get(f.kind) ?? 0) >= MAX_SAME_FACT) continue;
    chosen.set(f.p.puuid, f.text);
    bump(used, f.kind);
  }
  return '<h3>🌟 Без кого год был бы не тот</h3>'
    + rest.map((p) => `${p.nameHtml} · ${chosen.get(p.puuid) ?? bestMatch(p)}`).join('<br>');
}

function greeting(year: number, matches: number): string {
  return `<h3>🎄 С Новым годом!</h3><blockquote>${[
    `Спасибо за эти ${matchesText(matches)}.`,
    `Пусть в ${year + 1} хедшоты залетают сами, тиммейты не ливают, а ранг растёт быстрее, чем горит стул.`,
    'Здоровья, мира и побольше вечеров, когда все в сборе 🥂',
  ].join('<br>')}</blockquote>`;
}
