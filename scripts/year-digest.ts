// The year digest. Posted by hand once a year, after the owner reads it.
//
//   docker exec valorant-bot-app bun run scripts/year-digest.ts             preview to the owner's DM
//   docker exec valorant-bot-app bun run scripts/year-digest.ts --publish   post the previewed text to the group
//
// For another year change the window below; drop `footer` once a year is counted from January.
import { Database } from 'bun:sqlite';
import { Api } from 'grammy';
import { dirname, join } from 'node:path';
import { OWNER_TELEGRAM_ID } from '../src/server/bot/test-commands.ts';
import { buildYearDigest } from '../src/server/digest-year/build.ts';
import { previewYearDigest, publishYearDigest, type YearDigestIo } from '../src/server/digest-year/publish.ts';
import { sendRichMessageHtml } from '../src/server/lib/rich-message.ts';

const WINDOW = {
  year: 2026,
  from: Date.parse('2026-05-01T00:00:00+03:00'),
  to: Date.parse('2027-01-01T00:00:00+02:00'),
  footer: 'Ранкед с мая 2026: раньше бот матчи не считал',
};

const databaseFile = process.env['DATABASE_FILE'] ?? '/app/data/data.db';
const api = new Api(process.env['TELEGRAM_BOT_TOKEN']!);
const io: YearDigestIo = {
  file: join(dirname(databaseFile), `year-digest-${WINDOW.year}.html`),
  sendToOwner: (html) => sendRichMessageHtml(api, OWNER_TELEGRAM_ID, html),
  sendToGroup: (html) => sendRichMessageHtml(api, Number(process.env['TELEGRAM_PRIMARY_CHAT_ID']), html),
};

try {
  if (process.argv.includes('--publish')) {
    console.log(`Posted to the group: message ${await publishYearDigest(io)}`);
  } else {
    const html = buildYearDigest(new Database(databaseFile, { readonly: true }), WINDOW);
    console.log(html.replace(/<br>|<\/h\d>|<\/li>/g, '\n').replace(/<[^>]+>/g, ''));
    console.log(`Preview sent to the owner: message ${await previewYearDigest(html, io)}`);
  }
} catch (err) {
  // Only the message: a raw fetch error carries the request URL with the bot token.
  const e = err as { error_code?: number; description?: string; name?: string; message?: string };
  console.error(`year-digest: ${e.description ?? (e.name === 'HttpError' ? 'network error, check the chat before retrying' : e.message)}`);
  process.exit(1);
}
