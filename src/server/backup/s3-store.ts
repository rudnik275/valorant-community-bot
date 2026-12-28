/** s3-store.ts — Hetzner Object Storage as a BackupStore. Bun-only: not importable from Vitest. */

import type { BackupStore } from './backup.ts';

/**
 * The variables keep the `LITESTREAM_` prefix they had before ADR 0006: the
 * bucket and its key are the same, and renaming them would need a hand-made
 * env deploy with nothing gained.
 */
const ENV = {
  bucket: 'LITESTREAM_S3_BUCKET',
  endpoint: 'LITESTREAM_S3_ENDPOINT',
  accessKeyId: 'LITESTREAM_S3_ACCESS_KEY_ID',
  secretAccessKey: 'LITESTREAM_S3_SECRET_ACCESS_KEY',
} as const;

/** False on a dev machine, where there is nothing to back up to. */
export function isBackupConfigured(): boolean {
  return Object.values(ENV).every((name) => Boolean(process.env[name]));
}

export function makeS3Store(): BackupStore {
  const missing = Object.values(ENV).filter((name) => !process.env[name]);
  if (missing.length > 0) throw new Error(`backup storage is not configured: ${missing.join(', ')}`);
  const client = new Bun.S3Client({
    bucket: process.env[ENV.bucket]!,
    endpoint: process.env[ENV.endpoint]!,
    accessKeyId: process.env[ENV.accessKeyId]!,
    secretAccessKey: process.env[ENV.secretAccessKey]!,
  });

  return {
    put: async (key, filePath) => {
      await client.write(key, Bun.file(filePath));
    },
    get: async (key, filePath) => {
      await Bun.write(filePath, client.file(key));
    },
    list: async (prefix) => {
      const keys: string[] = [];
      for (;;) {
        const startAfter = keys.at(-1);
        const page = await client.list({ prefix, maxKeys: 1000, ...(startAfter ? { startAfter } : {}) });
        const found = (page.contents ?? []).map((object) => object.key);
        keys.push(...found);
        if (!page.isTruncated || found.length === 0) return keys;
      }
    },
    delete: async (key) => {
      await client.delete(key);
    },
  };
}
