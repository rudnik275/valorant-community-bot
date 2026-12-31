/** Where the year digest keeps its pictures, and which of them exist. */

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const YEAR_IMAGES = ['cover', 'awards', 'records', 'greeting'] as const;
export type YearImage = (typeof YEAR_IMAGES)[number];

export const yearDigestDir = (): string => dirname(process.env['DATABASE_FILE'] ?? '/app/data/data.db');

export const yearImageFile = (year: number, name: YearImage): string =>
  join(yearDigestDir(), `year-digest-${year}-${name}.jpg`);

export const existingYearImages = (year: number): YearImage[] =>
  YEAR_IMAGES.filter((name) => existsSync(yearImageFile(year, name)));

/** Rich HTML for a picture sent along with the message under this id. */
export const imageTag = (name: YearImage): string => `<img src="tg://photo?id=${name}"/>`;
