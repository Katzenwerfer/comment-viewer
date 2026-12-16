# Database & Storage Architecture

All persistence in YouTube Comment Viewer is managed by `Database` in `src/database.js` using synchronous `better-sqlite3`. Storage is split into two separate SQLite files so high-churn comment caching and scheduled deletions never contend with operational telemetry and daily quota accounting.

---

## Dual-Database Architecture

- **`db.sqlite`**: Ephemeral cache storing tracked videos (`videos`) and top-level comments (`comments`). Subject to tiered TTL eviction.
- **`stats.sqlite`**: Append-only operational log (`stats`) recording fetch durations, comment counts, and thread counts per completed load. Queried by `commentThreadsFetchedToday()` to enforce daily quota thresholds.

### Schema & Relationships

```mermaid
erDiagram
    videos {
        TINYTEXT id PK
        INT initialCommentCount
        INT commentCount
        BIGINT retrievedAt
        BIGINT lastUpdated
        BOOL inProgress
        TEXT nextPageToken
    }
    comments {
        TINYTEXT id PK
        TEXT textDisplay
        TEXT authorDisplayName
        TINYTEXT authorProfileImageUrl
        TINYTEXT authorChannelId
        INT likeCount
        BIGINT publishedAt
        BIGINT updatedAt
        SMALLINT totalReplyCount
        TINYTEXT videoId FK
    }
    stats {
        TINYTEXT id
        TINYTEXT title
        INT duration
        BIGINT finishedAt
        INT commentCount
        INT commentThreads
        BOOL isAppending
    }

    videos ||--o{ comments : "videoId"
```

### Table & Index Reference

| Database | Table | Key Columns & Constraints | Indexes |
| :--- | :--- | :--- | :--- |
| `db.sqlite` | `videos` | `id` (PK), `initialCommentCount`, `commentCount`, `retrievedAt`, `lastUpdated`, `inProgress`, `nextPageToken` | Primary Key (`id`) |
| `db.sqlite` | `comments` | `id` (PK), `textDisplay`, `authorDisplayName`, `authorProfileImageUrl`, `authorChannelId`, `likeCount`, `publishedAt`, `updatedAt`, `totalReplyCount`, `videoId` (`FOREIGN KEY(videoId) REFERENCES videos(id) ON DELETE CASCADE`) | `comment_index(videoId, publishedAt, likeCount)` |
| `stats.sqlite` | `stats` | `id`, `title`, `duration`, `finishedAt`, `commentCount`, `commentThreads`, `isAppending` | `stats_index(finishedAt)` |

### Important Modeling Distinction
- **Top-Level Threads Only**: The `comments` table stores **only top-level comment threads** (`commentThreads.list`), never replies. Replies are fetched on demand from the YouTube API.
- **Count Semantics**: `videos.commentCount` stores `_indexedComments`, which sums `1 + totalReplyCount` per thread so progress tracking matches YouTube's user-facing total comment count. Meanwhile, `stats.commentThreads` records actual top-level threads fetched (each page of up to 100 threads = 1 API call).

---

## SQLite Pragmas & Performance Tuning

On startup, `db.sqlite` applies several pragmas tuned for high-throughput batch inserts (`INSERT OR REPLACE` of 100-row API pages) alongside concurrent read pagination:

| Pragma | Value | Purpose |
| :--- | :--- | :--- |
| `journal_mode` | `WAL` | Allows concurrent reads while fetch/cleanup writes proceed |
| `synchronous` | `NORMAL` | Reduces `fsync` overhead in WAL mode for faster batch inserts |
| `secure_delete` | `0` | Avoids zero-filling freed pages during large deletions |
| `cache_size` | `5000` | Increases in-memory page cache for large video queries |
| `journal_size_limit` | `10000000` | Caps WAL/journal file growth at ~10 MB |

---

## Querying, Tie-Breaking & Crash Recovery

### Querying & Tie-Breaking (`getComments`)
- **Composite Index Alignment**: Queries filter on `videoId = ? AND publishedAt >= ? AND publishedAt <= ?`, matching the leading columns of `comment_index`.
- **Deterministic Ordering**: `src/video.js` appends SQLite's implicit `rowid` as a tie-breaker (`publishedAt ASC, rowid DESC` or `likeCount DESC, rowid ASC`). Because pages are fetched newest-first from YouTube, comments sharing the exact same millisecond timestamp are inserted in reverse-chronological API order; sorting by `rowid DESC` on `dateOldest` restores the API's original order.

### Crash-Recovery Tracking (`_videosInProgress` & `_videosInDeletion`)
`Database` maintains two in-memory `Set`s (`_videosInProgress` and `_videosInDeletion`) alongside the persisted `videos.inProgress` column:
- If `row.inProgress` is `true` **and** `actuallyInProgress` (`_videosInProgress.has(videoId)`) is `true`, another active socket is currently fetching the video; new viewers simply join the `video-<id>` room.
- If `row.inProgress` is `true` **but** `actuallyInProgress` is `false`, the previous server process crashed or timed out mid-fetch. `Video.handleLoad` inspects `row.nextPageToken` to either resume where it left off or restart the fetch.

---

## Chunked Deletion & Scheduled Cleanup

Deleting hundreds of thousands of rows in a single synchronous `better-sqlite3` statement freezes the Node.js event loop and stalls all WebSocket connections.

### Async Chunked Deletion (`deleteVideoChunks`)
Large deletions (triggered by scheduled cleanup or re-fetching a video with `> 100,000` cached comments) loop in small batches:
- Marks the video in `_videosInDeletion` and sets `inProgress = true, nextPageToken = null`.
- Runs `DELETE FROM comments WHERE videoId = ? LIMIT 1500` (`CHUNK_SIZE = 1500`), yielding `50ms` (`await timer(50)`) between chunks so pending Socket.IO events can run.
- Records full-chunk durations in `cleanupChunkTimes` for diagnostic logging, then deletes the parent `videos` row and removes the ID from `_videosInDeletion`.

### Scheduled Cleanup (`scheduleCleanup` / `cleanup`)
`Database` schedules cleanup automatically for **Tuesday, Thursday, and Saturday at 09:00 UTC** via `getNextUTCTimestamp`. Cleanup runs tiered retention passes using `cleanUpSet(age, commentCount, includeStrays)`:

| Retention Tier | Max Age (`lastUpdated`) | `commentCount` Ceiling | Extra Conditions (`includeStrays`) |
| :--- | :--- | :--- | :--- |
| Small / Strays | `2 days` | `< 10,000` | `OR inProgress = true OR commentCount IS NULL` |
| Medium | `2 days` | `< 100,000` | — |
| Large | `5 days` | `< 1,000,000` | — |
| Very Large | `7 days` | `< 10,000,000` | — |

After finishing all four tiers, `cleanup()` logs total deleted comments, chunk count, and average chunk duration, then schedules the next run.

---

## Design Trade-offs & Gotchas

- **`PRAGMA foreign_keys` Is Not Enabled**: Although `comments` defines `FOREIGN KEY(videoId) REFERENCES videos(id) ON DELETE CASCADE`, `Database` never executes `PRAGMA foreign_keys = ON`. Consequently, synchronous `deleteVideo(videoId)` (used when re-fetching videos with `<= 100,000` comments) deletes from `videos` without cascading to `comments`, leaving orphaned comment rows unless `foreign_keys` is turned on or `comments` are deleted explicitly.
- **`DELETE ... LIMIT` Build Requirement**: `deleteVideoChunks` depends on SQLite being compiled with `SQLITE_ENABLE_UPDATE_DELETE_LIMIT` (enabled in `better-sqlite3`'s prebuilt SQLite binaries).
- **Replies Are Never Cached**: Storing replies would multiply database size and API quota consumption; expanding replies always hits `comments.list` live.
- **No Full-Text Search (Historical Decision)**: SQLite FTS4/FTS5 virtual tables were intentionally removed in v3.3.0 (see `CHANGELOG.md`) because search queries blocked the main thread for up to 30 seconds and caused `SQLITE_CORRUPT_VTAB` errors at scale, as well as slowing down cleanup.
- **SQL String Interpolation in `getComments`**: `sortBy`, `limit`, and `offset` are interpolated directly into the SQL string in `src/database.js`. This is safe today only because `src/video.js` maps `sort` from a fixed set of string branches and `index.js`/`Number()` coerces `limit` and `offset`. Preserve strict allowlisting/coercion if modifying query paths.
