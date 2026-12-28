# Restore the database from a nightly backup

What is in a backup and why: [ADR 0006](../adr/0006-nightly-slim-backup.md).

Every command runs on the VPS in `/opt/valorant-bot`.

## Steps

1. Stop the bot. A running bot would keep writing to the file being replaced.

   ```
   docker compose stop app
   ```

2. See which backups exist. Without `--apply` nothing changes.

   ```
   docker compose run --rm --no-deps app bun run scripts/restore-backup.ts
   ```

3. Restore the newest one, or name one from the list.

   ```
   docker compose run --rm --no-deps app bun run scripts/restore-backup.ts --apply
   docker compose run --rm --no-deps app bun run scripts/restore-backup.ts --apply valorant-bot/backups/2026-12-29T03-00-00Z.db.gz
   ```

   The script checks the download before touching the current database, and keeps the current one next to it as `data.db.before-restore-<timestamp>`.

4. Start the bot and check that it is healthy.

   ```
   docker compose up -d app
   docker logs -f valorant-bot-app
   ```

## What will be missing

- Everything written after the backup, at most a day. The scanner brings back each player's last ~10 matches by itself. Someone who entered their nick that day enters it again.
- Other people's kills in past matches, and past match rosters. Nothing in the bot reads them after the match has been processed.

## Rehearse without touching the live database

```
docker exec -e DATABASE_FILE=/tmp/drill.db valorant-bot-app bun run scripts/restore-backup.ts --apply
docker exec valorant-bot-app rm -f /tmp/drill.db
```

## Troubleshooting

| Symptom | Action |
|---|---|
| `backup storage is not configured` | `/opt/valorant-bot/.env` lacks one of the `LITESTREAM_S3_*` values. Run `scripts/deploy-env.sh`. |
| `AccessDenied` | Wrong key. The 1Password item is `hetzner-s3-backups` (vault `SlotRanker`), not `hetzner-s3`, which belongs to a different bucket. |
| `backup is corrupt` or a gzip error | Restore an older one from the list. |
| `No backups in the bucket` | First deploy, or the wrong bucket in `LITESTREAM_S3_BUCKET`. |
