---
trigger: model_decision
description: Backend Node.js, Socket.IO, YouTube Data API, and SQLite invariants for index.js and src/
---

# Backend & Database Rules

## Single-Process & Event-Loop Invariants
- Active fetch tracking (`_videosInProgress`, `_videosInDeletion` in `src/database.js`) and Socket.IO progress rooms (`video-<id>` in `src/video.js`) live in process memory. Do not introduce multi-process assumptions without external coordination.
- Never run unbounded synchronous deletions or large data transformations on the main thread:
  - Keep async chunked deletion (`CHUNK_SIZE = 1500` with `50ms` yield in `deleteVideoChunks`) for large videos (`> 100,000` comments or scheduled cleanup).
  - Keep `makeGraphArray` chunked (10,000 rows per `setTimeout(..., 0)` tick).

## SQLite (`db.sqlite` & `stats.sqlite`)
- `PRAGMA foreign_keys` is **not** enabled on `db.sqlite`. Calling `deleteVideo()` will not cascade-delete rows in `comments` unless `foreign_keys` is explicitly enabled or child rows are deleted first.
- Replies are never persisted in SQLite; `comments` stores top-level comment threads only, while `videos.commentCount` tracks total indexed comments including `totalReplyCount`.
- `getComments` in `src/database.js` interpolates `sortBy`, `limit`, and `offset` into SQL strings—preserve strict allowlist mapping in `src/video.js` and `Number()` coercion before modifying queries.

## Quota, Timezones & Protocol Contracts
- Quota tracking (`commentThreadsFetchedToday()`) and Winston logs use Pacific Time (`America/Los_Angeles`) to match YouTube Data API quota resets.
- The client's first `groupComments` handler assumes the initial batch is sorted `dateOldest` to derive date-filter bounds from `items[0].publishedAt`—do not change the initial sort order without updating `public/main.js`.
- Known caveats to account for when refactoring:
  - `Video` opens a per-socket `fs.createWriteStream('debug.txt', { flags: 'a' })` that is never closed on disconnect.
  - `showMore` guards `NaN` and `pageSize > 500`, but does not clamp `pageSize <= 0`.
