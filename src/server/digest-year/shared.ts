/** Row type, dates and Russian number wording shared by the year digest sections. */

export interface MatchRow {
  puuid: string; matchId: string; startedAt: number; map: string; agent: string;
  kills: number; deaths: number; assists: number; result: string;
  head: number; body: number; legs: number; mvp: number; lengthMs: number;
  roundsWon: number | null; roundsLost: number | null; roundsPlayed: number;
  diedFirst: number; afk: string | null; rankAfter: string | null; rounds: string | null;
}

export const MONTHS = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
export const MONTHS_GENITIVE = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];

const kyivParts = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
});

export function kyiv(ms: number): { day: string; hour: number } {
  const p = Object.fromEntries(kyivParts.formatToParts(ms).map((x) => [x.type, x.value]));
  return { day: `${p['year']}-${p['month']}-${p['day']}`, hour: Number(p['hour']) };
}

export const num = (n: number): string => Math.floor(n).toLocaleString('ru-RU').replace(/\s/g, ' ');
export const dec = (n: number, digits: number): string => n.toFixed(digits).replace('.', ',');
export const pct = (share: number): string => `${Math.round(100 * share)}%`;

export function count(n: number, one: string, few: string, many: string): string {
  const whole = Math.floor(n);
  const tens = whole % 100;
  const units = whole % 10;
  const word = tens > 10 && tens < 20 ? many : units === 1 ? one : units > 1 && units < 5 ? few : many;
  return `${num(whole)} ${word}`;
}
/** Genitive, for "25 из 36 матчей". */
export const matchesOf = (n: number): string => count(n, 'матча', 'матчей', 'матчей');
export const matchesText = (n: number): string => count(n, 'матч', 'матча', 'матчей');

export const bump = <K>(m: Map<K, number>, key: K, by = 1): void => void m.set(key, (m.get(key) ?? 0) + by);
export const byValue = <K>(m: Map<K, number>): Array<[K, number]> => [...m].sort((a, b) => b[1] - a[1]);
export const sum = <T>(items: T[], f: (x: T) => number): number => items.reduce((s, x) => s + f(x), 0);
export const dayText = (day: string): string => `${Number(day.slice(8))} ${MONTHS_GENITIVE[Number(day.slice(5, 7)) - 1]}`;
