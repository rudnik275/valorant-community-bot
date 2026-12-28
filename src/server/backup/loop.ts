/**
 * loop.ts — nightly backup at 05:00 Kyiv.
 *
 * Before the 06:30 reconcile on purpose: that tick deletes the history of
 * members who left, so last night's copy still has it.
 */

import { Cron } from 'croner';
import logger from '../lib/log.ts';

const BACKUP_CRON = '0 5 * * *';
const BACKUP_TIMEOUT_MS = 10 * 60_000;

export interface BackupLoopDeps {
  /** Runs one backup to the end and resolves with its exit code. */
  runBackupProcess?: () => Promise<number>;
  notifyOwner: (text: string) => Promise<unknown>;
}

async function spawnBackup(): Promise<number> {
  const child = Bun.spawn([process.execPath, 'run', 'src/server/backup/run.ts'], {
    stdout: 'inherit',
    stderr: 'inherit',
    timeout: BACKUP_TIMEOUT_MS,
  });
  return child.exited;
}

/**
 * A failure must reach a person. The previous backup had been logging errors
 * for months and nobody was reading that container's log (2026-12-28).
 */
export async function runBackupTick({ runBackupProcess = spawnBackup, notifyOwner }: BackupLoopDeps): Promise<void> {
  let failure: string | null = null;
  try {
    const exitCode = await runBackupProcess();
    if (exitCode !== 0) failure = `код выхода ${exitCode}`;
  } catch (err) {
    logger.error({ module: 'backup', err }, 'Backup process did not start');
    failure = 'процесс не запустился';
  }
  if (!failure) return;

  try {
    await notifyOwner(
      `⚠️ Ночной бэкап базы не сделан (${failure}). Предыдущие копии на месте. Причина — в логах контейнера valorant-bot-app, строка с "module":"backup".`,
    );
  } catch (err) {
    logger.error({ module: 'backup', err }, 'Could not tell the owner about the failed backup');
  }
}

export function startBackupLoop(deps: BackupLoopDeps): () => void {
  const cronJob = new Cron(BACKUP_CRON, { timezone: 'Europe/Kyiv', protect: true }, () => runBackupTick(deps));
  logger.info({ module: 'backup', cron: BACKUP_CRON, tz: 'Europe/Kyiv' }, 'Backup loop started');
  return () => cronJob.stop();
}
