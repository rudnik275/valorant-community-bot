# Back up only what cannot be fetched again, once a night

**Status:** accepted (2026-12-28)

## Context

Litestream streamed every change of the whole database to object storage. By
December 2026 that had stopped being a good trade:

- The database reached 600 MB, 513 MB of it `kill_events_compact`: every kill
  of all ten players, stored once per community member in the match.
- Compaction kept failing with `too many open files`. 566,179 change files
  (3.1 GB) had piled up on the VPS, and the sidecar held 1 GB of memory. The
  errors went to a log nobody reads.

The owner asked to back up only what matters (2026-12-28).

## Decision

- The bot makes one backup a night, at 05:00 Kyiv, before the 06:30 reconcile
  that purges members who left. It runs as a separate process.
- The copy has the live schema and every table, with two reductions:
  - `kill_events_compact` keeps only the player's own kills. Records, aces and
    knives need nothing else once a match has been processed.
  - `match_rosters` is created empty. It is read only while a match event is
    being rendered.
- Tables are copied by default, so a new table is backed up without anyone
  remembering to add it. Leaving one out is the deliberate act.
- Each backup is downloaded back, opened and compared with the copy before old
  ones are pruned. The newest 30 are kept.
- A failed backup sends the owner a DM.
- Litestream is removed.

## Consequences

- One backup is about 10 MB instead of 158 MB.
- Up to a day of data can be lost instead of seconds. Accepted for a
  friend-group bot: the scanner refills each player's last ~10 matches, and a
  nick entered that day is entered again.
- A new detector that needs other players' kills from OLD matches would not
  find them after a restore. Extend the copy first.
- The storage variables keep their `LITESTREAM_S3_` names. Renaming them would
  need a hand-made env deploy with nothing gained.
