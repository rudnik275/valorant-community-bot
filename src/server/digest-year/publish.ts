/**
 * publish.ts — two steps around the owner's approval: the preview stores the
 * text it sent, and publishing posts exactly that stored text. New matches
 * arrive every 15 minutes, so building again would post numbers nobody read.
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

export interface YearDigestIo {
  /** Where the previewed text is kept between the two steps. */
  file: string;
  sendToOwner: (html: string) => Promise<{ message_id: number }>;
  sendToGroup: (html: string) => Promise<{ message_id: number }>;
}

export async function previewYearDigest(html: string, io: YearDigestIo): Promise<number> {
  if (existsSync(`${io.file}.posted`)) throw new Error('already posted to the group');
  const { message_id } = await io.sendToOwner(html);
  writeFileSync(io.file, html);
  return message_id;
}

export async function publishYearDigest(io: YearDigestIo): Promise<number> {
  if (existsSync(`${io.file}.posted`)) throw new Error('already posted to the group');
  if (!existsSync(io.file)) throw new Error('nothing to publish: make a preview first');
  const html = readFileSync(io.file, 'utf8');
  // Marked as posted BEFORE sending: a timeout can hide a message that did
  // arrive, and a second post in the group is worse than checking by hand.
  renameSync(io.file, `${io.file}.posted`);
  try {
    return (await io.sendToGroup(html)).message_id;
  } catch (err) {
    // Telegram answered with a refusal, so nothing was posted.
    if (typeof (err as { error_code?: unknown }).error_code === 'number') renameSync(`${io.file}.posted`, io.file);
    throw err;
  }
}
