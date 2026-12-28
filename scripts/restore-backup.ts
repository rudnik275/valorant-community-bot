// Restore the database from a nightly backup (ADR 0006). Runbook: docs/runbook/restore-backup.md
//
// The bot must be stopped. Run on the VPS, in /opt/valorant-bot:
//   docker compose run --rm --no-deps app bun run scripts/restore-backup.ts                  # list backups, change nothing
//   docker compose run --rm --no-deps app bun run scripts/restore-backup.ts --apply          # restore the newest
//   docker compose run --rm --no-deps app bun run scripts/restore-backup.ts --apply <key>    # restore a given one

import { Database } from 'bun:sqlite';
import { listBackups, restoreBackup } from '../src/server/backup/backup.ts';
import { makeS3Store } from '../src/server/backup/s3-store.ts';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const requested = args.find((arg) => !arg.startsWith('--'));
const livePath = process.env['DATABASE_FILE'] ?? './data/data.db';

const store = makeS3Store();
const keys = await listBackups(store);
if (keys.length === 0) {
  console.log('No backups in the bucket. On a first deploy that is expected: just start the app.');
  process.exit(0);
}

const key = requested ?? keys.at(-1)!;
if (!keys.includes(key)) {
  console.error(`No such backup: ${key}`);
  process.exit(1);
}

if (!apply) {
  console.log(keys.join('\n'));
  console.log(`\nNothing changed. --apply would replace ${livePath} with ${key}`);
  process.exit(0);
}

const { counts, previous } = await restoreBackup({
  key,
  livePath,
  store,
  openDatabase: (path) => new Database(path, { create: true }),
});
console.log(`Restored ${key} → ${livePath}`);
console.log(`Users: ${counts['users']}, matches: ${counts['match_records']}`);
if (previous) console.log(`The previous database is kept at ${previous}`);
