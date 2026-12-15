# Socket.IO Protocol

All client–server communication in YouTube Comment Viewer runs over **Socket.IO**. There are no REST API routes; the client loads `/socket.io/socket.io.min.js` directly from the Socket.IO server and keeps a single persistent connection for the lifetime of the page.

On the client (`public/main.js`), Socket.IO is initialized with `reconnectionDelayMax: 30000` and `randomizationFactor: 0`. If the socket disconnects, the UI displays `#reloadAlert` prompting the user to reload the page rather than silently continuing with stale session state.

---

## Interaction Flows

### 1. Standard Video Load, Progress Streaming & Pagination

```mermaid
sequenceDiagram
    participant C as Browser (public/main.js)
    participant S as Server (index.js / src/video.js)
    participant YT as YouTube API (src/gapi.js)
    participant DB as SQLite (db.sqlite)

    C->>S: idSent (URL or video ID)
    S->>YT: videos.list (executeVideo)
    alt Invalid ID / Not Found
        S-->>C: idInvalid
    else Valid Video
        S-->>C: videoInfo { videoObject }
        S->>YT: commentThreads.list maxResults=1 (executeTestComment)
        S-->>C: commentsInfo { num, disabled, max, largeAfterThreshold, graph, error }
    end

    C->>S: requestAll
    S->>DB: checkVideo(videoId)
    Note over S,DB: Joins room "video-&lt;id&gt;" if fetching or resuming
    loop Paginated Fetch (100 threads/page)
        S->>YT: commentThreads.list (executeCommentChunk)
        S->>DB: writeNewComments(...)
        S-->>C: loadStatus (indexed count to room)
    end
    S->>DB: markVideoComplete + getComments (page 0)
    opt isFirstBatch AND graphAvailable AND commentCount < 100000
        S->>DB: getStatistics + getAllDates
    end
    S-->>C: groupComments { reset: true, items, showMore, subCount, totalCount, fullStatsData }

    C->>S: showMore { sort, commentNum, pageSize, minDate, maxDate }
    Note over S: 500ms trailing throttle + pageSize cap
    S->>DB: getComments(...)
    S-->>C: groupComments { reset, items, showMore, subCount, totalCount, fullStatsData: null }
```

### 2. Linked Comment (`lc=`), On-Demand Replies & Graph Request

```mermaid
sequenceDiagram
    participant C as Browser
    participant S as Server
    participant YT as YouTube API
    participant DB as SQLite

    opt URL contains lc=&lt;parentId&gt;[.&lt;replyId&gt;]
        C->>S: idSent (URL with lc=)
        S->>YT: executeSingleComment(parentId)
        opt replyId present
            S->>YT: executeSingleReply(replyId) &amp; executeVideo(videoId)
        end
        S-->>C: linkedComment { parent, hasReply, reply, videoObject }
    end

    C->>S: replyRequest (commentId)
    loop Paginate up to 1000 replies
        S->>YT: comments.list (executeReplies)
    end
    S-->>C: newReplies { items, id: commentId }

    opt Video has >= 100,000 comments (stats not auto-sent)
        C->>S: graphRequest
        S->>DB: getStatistics + getAllDates (chunked)
        S-->>C: statsData [ stats, datesArray ]
    end
```

---

## Event Reference

### Client → Server Events

| Event | Payload | Validation / Throttling | Server Action |
| :--- | :--- | :--- | :--- |
| `idSent` | `string` (URL, video ID, or `lc=` URL) | Truncated to 255 chars; regex-matched for 11-char ID & optional `lc=` | Emits `idInvalid` on mismatch, or invokes `fetchLinkedComment` / `fetchTitle` |
| `requestAll` | *(none)* | Checked against `_commentsEnabled`, `!_commentCountTooLarge`, `!_blockedToday` | Triggers `handleLoad("dateOldest")` to load/resume/serve cached comments |
| `showMore` | `{ sort, commentNum, pageSize, minDate, maxDate }` | **500ms trailing-edge throttle** per socket; `pageSize` reset to `25` if `NaN` or `> 500` | Queries `db.sqlite` via `requestLoadedComments` and emits `groupComments` |
| `replyRequest` | `string` (`commentId`) | None (server caps fetched replies at `1000` and deduplicates) | Calls `getReplies(commentId)` -> `fetchReplies` -> emits `newReplies` |
| `graphRequest` | *(none)* | Requires `_graphAvailable && _loadComplete` | Runs `getStatistics()` and emits `statsData` |

#### `showMore` Sort & Filter Values
- `sort`: `"dateOldest"` (default), `"dateNewest"`, `"likesMost"` (server also supports `"likesLeast"`, though the UI does not expose a button for it).
- `minDate` / `maxDate`: Unix epoch milliseconds (`-1` when no date filter is active, which the server normalizes to `[0, 1e13]`).

### Server → Client Events

| Event | Payload | Target | Client Effect |
| :--- | :--- | :--- | :--- |
| `idInvalid` | *(none)* | Socket | Displays `"Invalid video link or ID."` error message |
| `videoInfo` | `{ videoObject }` | Socket | Resets page, hides `#intro`, renders video metadata (`Video.display`) |
| `commentsInfo` | `{ num, disabled, max, largeAfterThreshold, graph, error }` | Socket | Updates comment count/status, shows `#chooseLoad` if allowed, stores `statsAvailable` |
| `loadStatus` | `number` (`_indexedComments` or `-2`) | Room `video-<id>` (or Socket for `-2`) | Updates progress bar, percentage, tab title, and ETA; `-2` displays async deletion notice |
| `groupComments` | `{ reset, items, showMore, subCount, totalCount, fullStatsData }` | Room `video-<id>` (first batch) or Socket | Initializes date bounds on first batch, clears list if `reset`, appends comments, renders stats if `fullStatsData` present |
| `newReplies` | `{ items, id }` | Socket | Reverses replies if descending, caches in `_storedReplies[id]`, expands reply list |
| `statsData` | `[ { comments, totalLikes }, number[] ]` | Socket | Populates summary stats table and builds/draws `uPlot` graph |
| `linkedComment` | `{ parent, hasReply, reply, videoObject }` | Socket | Calls `displayVideo(videoObject)` (`-1` hides video card) and renders `#linkedColumn` |
| `quotaExceeded` | *(none)* | Socket | Displays quota-reset countdown until next Pacific midnight |
| `resetPage` | *(none)* | *(Wired on client; never emitted)* | Calls `resetPage()` on the client |

---

## Design Trade-offs & Gotchas

- **Stateful Per-Socket Sessions**: Server-side state (`this._id`, `this._loadComplete`, `this._graphAvailable`, `this._commentsEnabled`) lives on the per-connection `Video` instance. If a client briefly disconnects and Socket.IO auto-reconnects to a fresh socket, the new `Video` instance has no active video ID (`!this._id`), causing subsequent `showMore` or `graphRequest` events to silently no-op—which is why the UI shows `#reloadAlert` on `disconnect`.
- **Unused `resetPage` Listener**: `public/main.js` listens for `socket.on("resetPage", resetPage)`, but the server never emits `resetPage` anywhere in `index.js` or `src/video.js`.
- **Implicit Sort Assumption on First Batch**: In `public/main.js`, the first `groupComments` handler assumes `items` are sorted oldest-first so it can derive the date picker's `min` attribute from `items[0].publishedAt`. Changing the initial sort order in `Video.handleLoad` / `fetchAllComments` without updating the client would break initial date bounds.
- **Unbounded `replyRequest` Concurrency**: Unlike `showMore`, `replyRequest` has no per-socket throttle, though each request is individually capped at 1,000 replies.
