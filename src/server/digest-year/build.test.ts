import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildYearDigest } from './build.ts';
import { previewYearDigest, publishYearDigest, type YearDigestIo } from './publish.ts';

const WINDOW = { year: 2026, from: Date.parse('2026-05-01T00:00:00+03:00'), to: Date.parse('2027-01-01T00:00:00+02:00'), footer: 'с мая' };
const at = (iso: string): number => Date.parse(iso);

describe('buildYearDigest', () => {
  let db: Database.Database;
  let seq = 0;

  function play(puuid: string, over: Record<string, unknown> = {}): void {
    const row = {
      riot_puuid: puuid, match_id: `m${++seq}`, started_at: at('2026-06-10T18:00:00+03:00') + seq * 86_400_000 / 4, map: 'Ascent', agent: 'Jett',
      kills: 10, deaths: 10, assists: 2, result: 'win', rounds_played: 20, headshots: 20, bodyshots: 70, legshots: 10,
      is_match_mvp: 0, game_length_ms: 1_800_000, team_rounds_won: 13, team_rounds_lost: 7, rank_after: 'Gold 1', kill_events_compact: '[]', ...over,
    };
    db.prepare(`INSERT INTO match_records (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(() => '?').join()})`).run(...Object.values(row));
  }
  const text = (): string => buildYearDigest(db, WINDOW).replace(/<br>|<\/?h\d>|<\/?blockquote>|<footer>/g, '\n').replace(/<[^>]+>/g, '');
  /** What follows the emoji on its line. */
  const line = (emoji: string): string => text().split('\n').find((l) => l.startsWith(`${emoji} `))!.slice(emoji.length + 1);

  beforeEach(() => {
    seq = 0;
    db = new Database(':memory:');
    migrate(drizzle(db), { migrationsFolder: join(process.cwd(), 'drizzle') });
    db.exec(`INSERT INTO users (telegram_id, riot_puuid, riot_name, riot_tag) VALUES (1, 'a', 'Ann <3', 'EU'), (2, 'b', 'Bob', 'EU'), (3, 'c', 'Cid', 'EU')`);
    for (let i = 0; i < 100; i++) play('a');
    for (let i = 0; i < 100; i++) play('b', { headshots: 30, result: 'loss', team_rounds_won: 7 });
  });
  afterEach(() => db.close());

  it('gives rate awards only to people with 100+ matches', () => {
    play('c', { headshots: 100, bodyshots: 0, legshots: 0 });
    expect(line('🎯')).toMatch(/^Bob · 27% в голову/);
  });

  it('shares an award between everyone on the same value', () => {
    play('a', { agent: 'Sage' });
    play('b', { agent: 'Sage' });
    expect(line('🎭')).toBe('Ann &lt;3 и Bob · по 2 разных агента');
  });

  it('credits the player of the year only with the lists they really lead', () => {
    play('a', { kills: 500 });
    play('b', { match_id: 'ace' });
    db.exec(`INSERT INTO detected_events (event_type, riot_puuid, match_id, payload_json) VALUES ('ace', 'b', 'ace', '{"rounds":[3,9]}')`);
    expect(line('👑')).toBe('Ann &lt;3 · игрок года, больше всех убийств');
    expect(text()).toContain('2 эйса');
  });

  it('ignores matches outside the window', () => {
    play('c', { started_at: at('2026-04-30T23:59:00+03:00'), kills: 9999 });
    play('c', { started_at: at('2027-01-01T00:01:00+02:00'), kills: 9999 });
    expect(text()).toContain('200 матчей');
    expect(text()).not.toContain('Cid');
  });

  it('counts night and morning by Kyiv time, summer included', () => {
    for (let i = 0; i < 100; i++) play('c', { started_at: at('2026-07-01T00:30:00+03:00') + i * 86_400_000 });
    expect(line('🦉')).toBe('Cid · сова года, 100% матчей ночью');
  });

  it('pairs people on the same side only, and skips draws', () => {
    for (let i = 0; i < 3; i++) { play('a', { match_id: `t${i}` }); play('b', { match_id: `t${i}` }); }
    play('a', { match_id: 'vs' }); play('c', { match_id: 'vs', result: 'loss', team_rounds_won: 7 });
    play('a', { match_id: 'd', result: 'draw' }); play('b', { match_id: 'd', result: 'draw' });
    expect(line('👯')).toBe('Ann &lt;3 + Bob · 3 матча вместе');
  });

  it('measures the climb from the first known rank to the last', () => {
    play('b', { started_at: WINDOW.from, rank_after: 'Unrated' });
    play('b', { started_at: WINDOW.to - 1, rank_after: 'Diamond 2' });
    expect(line('📈')).toBe('Bob · рост года, Gold 1 → Diamond 2');
  });

  it('picks the biggest comeback, then the one with more of our people', () => {
    // Lost rounds first, then 13 in a row. No match_comeback events: old matches have none.
    const comeback = (id: string, deficit: number, crew: string[]): void => {
      const rounds = Array.from({ length: deficit + 13 }, (_, r) => ({ r, w: r < deficit ? 'Red' : 'Blue' }));
      for (const p of crew) play(p, { match_id: id, map: 'Haven', rounds_compact: JSON.stringify(rounds), team_rounds_lost: deficit });
    };
    comeback('small', 8, ['a', 'b', 'c']); comeback('solo', 9, ['a']); comeback('crew', 9, ['a', 'c']);
    play('b', { match_id: 'crew', result: 'loss', team_rounds_won: 9, rounds_compact: '[]' });
    expect(line('🔙')).toContain('Ann &lt;3, Cid · камбэк года, с 0:9 до 13:9');
    expect(buildYearDigest(db, WINDOW)).toContain('/match/crew');
  });

  /** Leaves no shared awards behind: Ann alone has the busiest day and the most agents. */
  function annTakesTheSharedAwards(): void {
    for (const agent of ['Sage', 'Omen', 'Viper', 'Yoru', 'Iso', 'Neon']) play('a', { agent, started_at: at('2026-05-05T18:00:00+03:00') });
  }

  it('gives everyone without an award their own line with their strongest fact', () => {
    annTakesTheSharedAwards();
    for (let i = 0; i < 60; i++) play('c', { agent: 'Clove', result: i % 2 ? 'win' : 'loss' });
    // Only Dan stays on one agent all year.
    play('b', { agent: 'Sage', result: 'loss' }); play('c', { agent: 'Sage', result: 'loss' });
    db.exec(`INSERT INTO users (telegram_id, riot_puuid, riot_name, riot_tag) VALUES (4, 'd', 'Dan', 'EU'), (5, 'e', 'Eve', 'EU')`);
    for (let i = 0; i < 12; i++) play('d', { agent: 'Sova', kills: 5, result: i % 2 ? 'win' : 'loss' });
    play('e', { kills: 31 });
    const section = text().split('🌟 Без кого год был бы не тот\n')[1]!;
    expect(section).toContain('Cid · 60 матчей на 🦸 Clove, больше всех');
    expect(section).toContain('Dan · все 12 матчей на 🦸 Sova');
    expect(section).toContain('Eve · 31 убийство за матч');
    // Everyone has 2 assists: a shared first place is not "больше всех".
    expect(section).not.toContain('ассист');
    // Ann and Bob already have awards.
    expect(section).not.toMatch(/Ann|Bob/);
  });

  it('names every player somewhere in the post', () => {
    db.exec(`INSERT INTO users (telegram_id, riot_puuid, riot_name, riot_tag) VALUES (4, 'd', 'Dan', 'EU')`);
    annTakesTheSharedAwards();
    play('c', { kills: 0 }); play('d');
    expect(text()).toContain('Без кого год был бы не тот');
    for (const name of ['Ann', 'Bob', 'Cid', 'Dan']) expect(text()).toContain(name);
  });

  it('leaves the section out when the awards already name everyone', () => {
    expect(text()).not.toContain('Без кого год был бы не тот');
  });

  describe('records', () => {
    const kill = (attacker: string, victim: string, over: Record<string, unknown> = {}): object =>
      ({ round: 1, attacker_puuid: attacker, victim_puuid: victim, attacker_team: 'Red', victim_team: 'Blue', weapon: 'Vandal', ...over });
    const kills = (...k: object[]): { kill_events_compact: string } => ({ kill_events_compact: JSON.stringify(k) });

    it('names everyone who shares the kill record, and the best game that was still lost', () => {
      play('a', { kills: 42 }); play('b', { kills: 42, result: 'loss', team_rounds_won: 11, team_rounds_lost: 13 });
      expect(line('💥')).toBe('Ann &lt;3, Bob · 42 убийства');
      expect(line('🥲')).toMatch(/^Bob · 42 убийства и поражение 11:13 · /);
    });

    it('takes the passenger of the year from finished wins only', () => {
      play('c', { kills: 0, team_rounds_won: 4 }); play('b', { kills: 1, result: 'win' });
      expect(line('😴')).toMatch(/^Bob · 1 убийство и победа 13:7 · /);
    });

    it('counts a duel both ways, and leaves team kills out of it', () => {
      const a = Array.from({ length: 7 }, () => kill('a', 'b'));
      const b = Array.from({ length: 5 }, () => kill('b', 'a'));
      const own = Array.from({ length: 3 }, () => kill('b', 'a', { victim_team: 'Red' }));
      play('a', { match_id: 'duel', ...kills(...a, ...b, ...own) }); play('b', { match_id: 'duel', ...kills(...a, ...b, ...own) });
      expect(line('⚔️')).toBe('Ann &lt;3 7:5 Bob · вендетта года');
      expect(line('🫠')).toBe('Bob → Ann &lt;3 · 3 тимкилла');
    });

    it('counts duels from matches stored only for one of the two', () => {
      play('a', kills(...Array.from({ length: 8 }, () => kill('a', 'c')), ...Array.from({ length: 4 }, () => kill('c', 'a'))));
      expect(line('⚔️')).toBe('Ann &lt;3 8:4 Cid · вендетта года');
    });

    it('names the stranger who killed one of us most', () => {
      db.exec(`INSERT INTO match_rosters (match_id, riot_puuid, team, name, tag, inserted_at) VALUES ('x', 'zz', 'Red', '<Zed>', 'EU', 1)`);
      play('b', kills(...Array.from({ length: 6 }, () => kill('zz', 'b')))); play('b', kills(...Array.from({ length: 5 }, () => kill('zz', 'b'))));
      expect(line('👹')).toBe('Bob · 11 смертей от одного и того же &lt;Zed&gt;');
    });

    it('does not blame Clove for her ultimate running out', () => {
      play('a', kills(kill('a', 'a', { weapon: 'Not Dead Yet', victim_team: 'Red' }), kill('a', 'a', { weapon: 'Not Dead Yet', victim_team: 'Red' })));
      play('b', kills(kill('b', 'b', { weapon: '', victim_team: 'Red' })));
      expect(line('🧨')).toBe('Bob · 1 смерть без помощи врага');
    });

    it('ends a sitting at a break longer than half an hour', () => {
      const start = at('2026-12-01T10:00:00+02:00');
      for (let i = 0; i < 6; i++) play('c', { started_at: start + i * 3_600_000 });
      play('c', { started_at: start + 6 * 3_600_000 + 60_000 });
      expect(line('🪑')).toBe('Cid · 6 матчей за 5 часов почти без пауз');
    });

    it('shows who played whom when more than a team of ours met', () => {
      db.exec(`INSERT INTO users (telegram_id, riot_puuid, riot_name, riot_tag) VALUES (4, 'd', 'Dan', 'EU'), (5, 'e', 'Eve', 'EU'), (6, 'f', 'Fay', 'EU')`);
      for (const p of ['a', 'b']) play(p, { match_id: 'party' });
      for (const p of ['c', 'd', 'e', 'f']) play(p, { match_id: 'party', result: 'loss', team_rounds_won: 7, team_rounds_lost: 13 });
      expect(line('🎪')).toMatch(/^6 наших в одном матче: Ann &lt;3, Bob 13:7 Cid, Dan, Eve, Fay · /);
    });

    it('counts AFK rounds of the player, not of the whole lobby', () => {
      const away = Object.fromEntries(Array.from({ length: 12 }, (_, r) => [r, r < 11 ? ['c', 'zz'] : ['zz']]));
      play('c', { per_round_afk_compact: JSON.stringify(away) });
      expect(line('☕')).toBe('Cid · 11 раундов в АФК');
    });

    it('does not take the personal line away from someone who only has a record', () => {
      annTakesTheSharedAwards();
      play('c', { deaths: 40 });
      expect(line('🧲')).toMatch(/^Cid · 40 смертей · /);
      expect(text().split('Без кого год был бы не тот')[1]).toContain('Cid · ');
    });
  });

  it('keeps the tag only for namesakes', () => {
    db.exec(`INSERT INTO users (telegram_id, riot_puuid, riot_name, riot_tag) VALUES (4, 'd', 'Bob', 'RU')`);
    play('d');
    expect(text()).toContain('Bob#EU');
    expect(text()).toContain('Bob#RU');
    expect(text()).not.toContain('Cid#EU');
  });

  it('ends with the New Year greeting', () => {
    expect(text()).toMatch(/🎄 С Новым годом!\n+Спасибо за эти 200 матчей.*2027/s);
  });

  it('shows only the pictures it is given', () => {
    const html = buildYearDigest(db, { ...WINDOW, images: ['cover', 'greeting'] });
    expect(html.match(/<img [^>]*>/g)).toEqual(['<img src="tg://photo?id=cover"/>', '<img src="tg://photo?id=greeting"/>']);
    expect(buildYearDigest(db, WINDOW)).not.toContain('<img');
  });

  it('is valid Rich HTML: no raw newlines, no link around an icon', () => {
    const html = buildYearDigest(db, WINDOW);
    expect(html).not.toMatch(/\n|undefined|NaN|Infinity/);
    expect(html).not.toMatch(/<a href="[^"]*"><tg-emoji/);
  });
});

describe('preview and publish', () => {
  let dir: string;
  let io: YearDigestIo;
  let group: string[];
  let owner: string[];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'year-digest-'));
    group = []; owner = [];
    io = {
      file: join(dir, 'y.html'),
      sendToOwner: async (h) => ({ message_id: owner.push(h) }),
      sendToGroup: async (h) => ({ message_id: group.push(h) }),
    };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('posts exactly the last previewed text, once', async () => {
    await previewYearDigest('first', io);
    await previewYearDigest('second', io);
    expect(group).toEqual([]);
    await publishYearDigest(io);
    expect(group).toEqual(['second']);
    await expect(publishYearDigest(io)).rejects.toThrow('already posted');
    await expect(previewYearDigest('third', io)).rejects.toThrow('already posted');
    expect(group).toHaveLength(1);
  });

  it('refuses to post without a preview', async () => {
    await expect(publishYearDigest(io)).rejects.toThrow('make a preview first');
    expect(group).toEqual([]);
  });

  it('can be retried after Telegram refuses, but not after an unclear network error', async () => {
    await previewYearDigest('text', io);
    io.sendToGroup = async () => { throw Object.assign(new Error('bad'), { error_code: 400 }); };
    await expect(publishYearDigest(io)).rejects.toThrow('bad');
    expect(existsSync(io.file)).toBe(true);
    io.sendToGroup = async () => { throw new Error('timeout'); };
    await expect(publishYearDigest(io)).rejects.toThrow('timeout');
    await expect(publishYearDigest(io)).rejects.toThrow('already posted');
  });
});
