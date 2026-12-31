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
  const text = (): string => buildYearDigest(db, WINDOW).replace(/<br>|<\/h\d>/g, '\n').replace(/<[^>]+>/g, '');
  const winnerOf = (title: string): string => text().split(`${title}\n`)[1]!.split('\n').slice(0, 2).join(' | ');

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
    expect(winnerOf('🎯 Прямо в голову')).toMatch(/^Bob#EU \| 27%/);
  });

  it('shares an award between everyone on the same value', () => {
    play('a', { agent: 'Sage' });
    play('b', { agent: 'Sage' });
    expect(winnerOf('🎭 Все роли сразу')).toBe('Ann &lt;3#EU и Bob#EU | 2 разных агента за год');
  });

  it('credits the player of the year only with the lists they really lead', () => {
    play('a', { kills: 500 });
    play('b', { match_id: 'ace' });
    db.exec(`INSERT INTO detected_events (event_type, riot_puuid, match_id, payload_json) VALUES ('ace', 'b', 'ace', '{"rounds":[3,9]}')`);
    expect(winnerOf('👑 Игрок года')).toBe('Ann &lt;3#EU | больше всех убийств (1 500)');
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
    expect(winnerOf('🦉 Сова года')).toBe('Cid#EU | 100% матчей после полуночи');
  });

  it('pairs people on the same side only, and skips draws', () => {
    for (let i = 0; i < 3; i++) { play('a', { match_id: `t${i}` }); play('b', { match_id: `t${i}` }); }
    play('a', { match_id: 'vs' }); play('c', { match_id: 'vs', result: 'loss', team_rounds_won: 7 });
    play('a', { match_id: 'd', result: 'draw' }); play('b', { match_id: 'd', result: 'draw' });
    expect(winnerOf('👯 Неразлучные')).toBe('Ann &lt;3#EU + Bob#EU | 3 матча в одной команде');
  });

  it('measures the climb from the first known rank to the last', () => {
    play('b', { started_at: WINDOW.from, rank_after: 'Unrated' });
    play('b', { started_at: WINDOW.to - 1, rank_after: 'Diamond 2' });
    expect(winnerOf('📈 Рост года')).toBe('Bob#EU | Gold 1 → Diamond 2');
  });

  it('picks the biggest comeback, then the one with more of our people', () => {
    // Lost rounds first, then 13 in a row. No match_comeback events: old matches have none.
    const comeback = (id: string, deficit: number, crew: string[]): void => {
      const rounds = Array.from({ length: deficit + 13 }, (_, r) => ({ r, w: r < deficit ? 'Red' : 'Blue' }));
      for (const p of crew) play(p, { match_id: id, map: 'Haven', rounds_compact: JSON.stringify(rounds), team_rounds_lost: deficit });
    };
    comeback('small', 8, ['a', 'b', 'c']); comeback('solo', 9, ['a']); comeback('crew', 9, ['a', 'c']);
    play('b', { match_id: 'crew', result: 'loss', team_rounds_won: 9, rounds_compact: '[]' });
    expect(winnerOf('🔙 Камбэк года')).toContain('Ann &lt;3#EU, Cid#EU | с 0:9 до 13:9');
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
    expect(section).toContain('Cid#EU · 61 матч\nбольше всех матчей на 🦸 Clove: 60');
    expect(section).toContain('Dan#EU · 12 матчей\nвсе на 🦸 Sova');
    expect(section).toContain('Eve#EU · 1 матч\n31 убийство в лучшем матче');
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

  it('ends with the New Year greeting', () => {
    expect(text()).toMatch(/🎄 С Новым годом!\n.*200 матчей.*2027/s);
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
