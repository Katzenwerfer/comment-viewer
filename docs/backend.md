# Backend Architecture

The backend is a single-process Node.js application built around Express 5, Socket.IO, `googleapis`, `better-sqlite3`, and Winston. It has two core responsibilities: protecting YouTube Data API v3 quota through aggressive caching and gating, and streaming fetch progress/paginated comment slices to connected clients without blocking the Node.js event loop.

---

## Server & Connection Lifecycle (`index.js`)

`App` initializes the YouTube API client (`YouTubeAPI`), sets up Express static file serving from `dist/` (with `extensions: ['html']`), binds Socket.IO to the HTTP server, initializes `Database` (which also schedules background cleanup), and listens on `process.env.PORT || 8000`.

When a client connects, `index.js` allocates a **per-socket `Video` instance** and attaches event handlers:

- **Input Parsing (`idSent`)**: Truncates the input to 255 characters and extracts an 11-character video ID using `/(?:v=|youtu\.be\/|shorts\/|live\/)([\w-]{11})/`, falling back to trailing 11 characters (`/([\w-]{11})$/`). If a `lc=` parameter is present (`linkedMatch`), it checks for a `.` separating parent comment ID and reply ID, routing to `fetchLinkedComment`; otherwise it calls `fetchTitle`.
- **Pagination Throttling (`showMore`)**: Enforces a **500ms trailing-edge throttle** per socket. Rapid sort/filter/pagination requests clear any pending `queueTimeout` and reschedule a single execution once `unThrottleTimestamp` passes. Client-supplied `pageSize` is coerced via `Number(pageSize)` and reset to `25` if `isNaN(pageSize)` or `pageSize > 500`.

---

## Video Loading & Caching State Machine (`src/video.js`)

When a client emits `requestAll`, `Video.handleLoad("dateOldest")` verifies that comments are enabled and not blocked by quota limits, then routes the request through a database-backed state machine:

```mermaid
flowchart TD
    Start["handleLoad('dateOldest')"] --> CheckDB{"Row in db.sqlite?"}
    CheckDB -- "No" --> AddNew["addVideo + fresh fetch"]
    CheckDB -- "Yes" --> InDel{"inDeletion?"}
    InDel -- "Yes" --> EmitDel["Emit loadStatus: -2"]
    InDel -- "No" --> InProg{"row.inProgress?"}

    InProg -- "Yes" --> JoinRoom["Join room video-&lt;id&gt;"]
    JoinRoom --> ActInProg{"actuallyInProgress?"}
    ActInProg -- "Yes (another socket fetching)" --> WaitBroadcast["Wait for room loadStatus &amp; groupComments"]
    ActInProg -- "No (crashed/orphaned)" --> HasToken{"row.nextPageToken?"}
    HasToken -- "Yes" --> Resume["reAddVideo + resume fetchAllComments"]
    HasToken -- "No" --> ReFetch["reFetchVideo"]

    InProg -- "No" --> Cooldown{"lastUpdated <= 5 min?"}
    Cooldown -- "Yes" --> ServeCache["Mark _loadComplete + serve cached page"]
    Cooldown -- "No" --> ShouldRe{"shouldReFetch? (count > 2x initial OR age > 6 mo)"}
    ShouldRe -- "Yes" --> ReFetch
    ShouldRe -- "No" --> Append["reAddVideo + incremental append from newest"]

    ReFetch --> LargeDel{"row.commentCount > 100k?"}
    LargeDel -- "Yes" --> ChunkDel["deleteVideoChunks (async) + emit loadStatus: -2"]
    LargeDel -- "No" --> SyncDel["deleteVideo + addVideo + fresh fetch"]
```

### Key Lifecycle Rules
- **5-Minute Cooldown**: Requests within 5 minutes of `lastUpdated` skip the YouTube API completely and immediately serve page 0 from `db.sqlite`.
- **Full Re-fetch Thresholds (`shouldReFetch`)**: Triggered if `initialCommentCount * 2 < currentCommentCount` or `retrievedAt` is older than 6 months (`6 * 30 days`). Videos with `> 100,000` cached comments are deleted asynchronously in chunks while clients receive `loadStatus: -2` ("try again in a minute") rather than blocking the server.
- **Incremental Append**: For cached videos outside the cooldown and re-fetch rules, `Video` loads the most recent stored comment (`getLastComment`), fetches newest comment threads first, and halts pagination as soon as it encounters `_lastComment.id` or a comment older than `_lastComment.publishedAt`.

---

## Quota Protection & Pre-Load Gating

Before allowing a user to trigger a full comment fetch, `fetchTitle` triggers `fetchTestComment` (`commentThreads.list` with `maxResults: 1`):

1. **Disabled / Special Streams**: Detects `commentsDisabled` on non-live videos and skips `commentsInfo` for upcoming/live streams reporting `0` comments.
2. **Graph Eligibility (`_graphAvailable`)**: Enabled when `_commentCount >= 10` and the video was published at least 1 hour ago (ensuring at least two hourly data points).
3. **Hard Limit (`config.maxLoad`)**: Blocks uncached videos whose `commentCount > config.maxLoad`. Already-cached videos bypass this check.
4. **Daily Quota Soft Ceiling**: Queries `stats.sqlite` (`commentThreadsFetchedToday()`) for comment threads fetched since the last Pacific midnight (matching YouTube's quota reset timezone). Once `commentThreadsToday >= config.dailyThreshold`, uncached videos with `commentCount >= config.limitAfterThreshold` are blocked for the rest of the Pacific day (`_blockedToday`).

---

## Comment Fetching, Resilience & Room Broadcasting

`fetchAllComments` walks `commentThreads.list` (`order: "time"`, `maxResults: 100`) recursively via `setTimeout(..., 0)`:

- **30-Second API Timeout**: Wraps each API call in `Promise.race` with a 30-second timeout; timing out aborts the in-progress lock (`abortVideo`) so future requests can resume from `nextPageToken`.
- **Pinned Comment Handling**: YouTube always places a pinned comment first regardless of `order: "time"`. When `items[0].publishedAt < items[1].publishedAt` during an incremental append and `items[0]` precedes `_lastComment.publishedAt`, it is shifted out before the stop-condition loop and still written to SQLite (updating its like count) without prematurely halting the append.
- **Retry & Diagnostic Policy**:
  - **Empty Page Anomaly**: If `items.length === 0`, `nextPageToken === undefined`, and `_indexedComments < _commentCount`, retries up to `MAX_CONSECUTIVE_ERRORS` (`3`) times after `100ms`.
  - **API Errors**: Retries up to `10` consecutive times after `100ms`, except `quotaExceeded`, which aborts the video immediately and emits `quotaExceeded` to the client.
  - **Premature End Logging**: On fresh fetches missing `> 5%` (and `> 100`) expected comments, writes full pagination diagnostics and the last API JSON response to `debug.txt`.
- **Room Broadcasting**: Sockets loading or watching the same video join room `video-<id>`. Every chunk writes to `db.sqlite` and emits `loadStatus` (`_indexedComments`, which counts `1 + totalReplyCount`). Upon completion, `markVideoComplete` records telemetry in `stats.sqlite`, broadcasts the initial `groupComments` batch to `video-<id>`, and removes all sockets from the room after 1 second.

---

## Linked Comments, Replies & Statistics Assembly

- **Linked Comments (`fetchLinkedComment`)**: Queries `executeSingleComment(parentId)`. If `snippet.videoId` is undefined (e.g., YouTube Discussion tab comments), passes `videoObject = -1` so the frontend renders the comment without a video card. When a reply ID is present, fetches the reply (`executeSingleReply`) and video metadata in parallel. Falls back to `fetchTitle` if the parent comment is not found.
- **On-Demand Replies (`fetchReplies`)**: Replies are **never stored in SQLite**. Clicking "Load replies" paginates `comments.list` (`maxResults: 100`), deduplicates reply IDs with a `Set`, and stops if `nextPageToken` repeats, duplicates appear, or `replies.length >= 1000`.
- **Statistics (`getStatistics`, `makeGraphArray`)**: For videos with `< 100,000` comments and `_graphAvailable === true`, statistics (`comments`, `totalLikes`, and all `publishedAt` timestamps) are bundled into the first `groupComments` payload (`fullStatsData`). Larger videos defer this work until the user requests `graphRequest`. `makeGraphArray` copies `publishedAt` timestamps in 10,000-row chunks separated by `setTimeout(..., 0)` to keep the event loop responsive.

---

## YouTube API Wrapper & Logging

### YouTube Data API v3 Usage (`src/gapi.js`)

| Method | YouTube Endpoint | `part` & Parameters | Purpose |
| :--- | :--- | :--- | :--- |
| `executeVideo` | `videos.list` | `snippet,statistics,liveStreamingDetails` | Video metadata, counts, and live/premiere times |
| `executeTestComment` | `commentThreads.list` | `id` (`maxResults: 1`) | Probe whether comments are enabled |
| `executeCommentChunk` | `commentThreads.list` | `snippet` (`order: time`, `maxResults: 100`) | Paginated top-level comment fetch |
| `executeReplies` | `comments.list` | `snippet` (`maxResults: 100`, `parentId`) | On-demand reply pagination |
| `executeSingleComment` | `commentThreads.list` | `snippet` (`id`) | Linked top-level comment lookup |
| `executeSingleReply` | `comments.list` | `snippet` (`id`) | Linked reply lookup |

### Logging & Time Utilities (`src/logger.js`, `src/utils.js`)
Winston writes formatted logs to both stdout and monthly rotated files (`logs/cv-YYYY-MM.log`). All log timestamps and daily quota calculations use **Pacific Time (`America/Los_Angeles`)** via `printTimestamp` and `getLastPacificMidnight` to align directly with YouTube Data API quota resets.

---

## Design Trade-offs & Gotchas

- **Single-Process State**: Active fetches (`_videosInProgress`), active deletions (`_videosInDeletion`), and Socket.IO progress rooms (`video-<id>`) live in process memory. Running multiple Node processes or clustering without external coordination will cause duplicate YouTube API fetches and missed room broadcasts.
- **`debug.txt` Write Stream Lifecycle**: Each `Video` instance opens `fs.createWriteStream('debug.txt', { flags: 'a' })` in its constructor and never calls `.end()` or `.close()` on socket disconnect, which can leak file descriptors under high connection churn.
- **Dead/Placeholder Methods in `gapi.js`**: `executeMinReplies` and `quotaExceeded()` exist in `src/gapi.js` as unused/no-op stubs.
- **`showMore` `pageSize` Lower Bound**: `index.js` guards `isNaN(pageSize)` and `pageSize > 500`, but does not clamp `pageSize <= 0`.
- **Pacific Midnight DST Edge Case**: As noted in `src/utils.js`, `getLastPacificMidnight()` subtracts the current Pacific hour from UTC hours and can be off by one hour after 2:00 AM on DST transition days.
