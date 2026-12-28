import { describe, it, expect, vi } from 'vitest';
import { runBackupTick } from './loop.ts';

vi.mock('../lib/log.ts', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

describe('runBackupTick', () => {
  it('stays quiet when the backup succeeds', async () => {
    const notifyOwner = vi.fn();
    await runBackupTick({ runBackupProcess: async () => 0, notifyOwner });
    expect(notifyOwner).not.toHaveBeenCalled();
  });

  it.each([
    ['exits with an error', async () => 1],
    ['does not start', async () => { throw new Error('spawn failed'); }],
  ])('tells the owner when the backup %s', async (_name, runBackupProcess) => {
    const notifyOwner = vi.fn().mockResolvedValue(undefined);
    await runBackupTick({ runBackupProcess, notifyOwner });
    expect(notifyOwner).toHaveBeenCalledOnce();
    expect(notifyOwner.mock.calls[0]![0]).toContain('бэкап базы не сделан');
  });

  it('survives Telegram being down as well', async () => {
    const notifyOwner = vi.fn().mockRejectedValue(new Error('network'));
    await expect(runBackupTick({ runBackupProcess: async () => 1, notifyOwner })).resolves.toBeUndefined();
  });
});
