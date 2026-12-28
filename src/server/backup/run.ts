/**
 * run.ts — make one backup now. The nightly loop starts this as a separate
 * process: SQLite and gzip work for tens of seconds, and inside the bot they
 * would freeze every handler.
 *
 *   docker exec valorant-bot-app bun run src/server/backup/run.ts
 */

import { Database } from 'bun:sqlite';
import logger from '../lib/log.ts';
import { runBackup } from './backup.ts';
import { makeS3Store } from './s3-store.ts';

try {
  const startedAt = Date.now();
  const result = await runBackup({
    livePath: process.env['DATABASE_FILE'] ?? './data/data.db',
    store: makeS3Store(),
    openDatabase: (path) => new Database(path, { create: true }),
  });
  logger.info({ module: 'backup', ms: Date.now() - startedAt, ...result }, 'Backup stored and verified');
  process.exit(0);
} catch (err) {
  logger.error({ module: 'backup', err }, 'Backup failed');
  process.exit(1);
}
