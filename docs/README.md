# YouTube Comment Viewer Architecture

**YouTube Comment Viewer** (`commentviewer`, v3.3.4) is a single-process Node.js web application for loading, caching, sorting, date-filtering, and graphing large volumes of YouTube comments. It pairs a static vanilla-JavaScript single-page application (bundled with Parcel 2) with an Express 5 + Socket.IO backend that orchestrates YouTube Data API v3 pagination and caches top-level comments in SQLite via `better-sqlite3`.

---

## System Overview

The application uses **Socket.IO as its sole client–server transport**—there are no REST or JSON HTTP endpoints. Express serves the pre-built static bundle from `dist/`, while every user action (video lookup, comment loading, pagination, reply expansion, and statistics generation) flows over a persistent WebSocket/Socket.IO connection.

Each connected client receives its own `Video` controller instance on the server, while long-running YouTube API fetches are coordinated across concurrent viewers via Socket.IO rooms (`video-<id>`) and shared SQLite state (`db.sqlite` and `stats.sqlite`).

```mermaid
flowchart LR
    Browser["Browser SPA (public/ -> dist/)"]
    Express["Express 5 Static Server (index.js)"]
    Socket["Socket.IO Server (index.js)"]
    Video["Per-Socket Video Orchestrator (src/video.js)"]
    GAPI["YouTube Data API v3 Wrapper (src/gapi.js)"]
    YT["YouTube Data API v3"]
    DB["SQLite Cache & Stats (src/database.js)"]
    SQLite["db.sqlite & stats.sqlite"]

    Browser -- "HTTP GET (static assets)" --> Express
    Browser <-- "Socket.IO events" --> Socket
    Socket <--> Video
    Video --> GAPI
    GAPI <-- "HTTPS" --> YT
    Video <--> DB
    DB <--> SQLite
```

---

## Repository Layout

| Path | Role |
| :--- | :--- |
| `index.js` | Application entrypoint: Express static server, Socket.IO connection setup, URL/ID parsing, and `showMore` throttling |
| `package.json` | Dependencies, Parcel targets/static copy config, and Yarn build/run scripts |
| `.parcelrc` | Parcel 2 configuration extending `@parcel/config-default` with `parcel-reporter-static-files-copy` |
| `.eslintrc.json` | ESLint rules (`es2020`, `@babel/eslint-parser`, `gtag` global) |
| `src/video.js` | Per-socket `Video` class: fetch/cache state machine, quota gating, room broadcasting, pagination, replies, and stats |
| `src/database.js` | `Database` class wrapping `db.sqlite` and `stats.sqlite` (`better-sqlite3`), chunked deletion, and scheduled cleanup |
| `src/gapi.js` | `YouTubeAPI` wrapper around `googleapis` (`youtube` v3) |
| `src/logger.js` | Winston logger writing to stdout and monthly rotating files (`logs/cv-YYYY-MM.log`) |
| `src/utils.js` | API comment normalization (`convertComment`) and Pacific/UTC timestamp helpers |
| `public/index.html` | Single-page HTML shell, pre-paint dark-mode script, and unbundled Socket.IO client loader |
| `public/main.js` | Client entrypoint: DOM listeners, Socket.IO event wiring, sorting/filtering controls |
| `public/video.js` | Client-side `Video` controller: metadata display, load progress/ETA, comment & reply rendering |
| `public/graph.js` | `uPlot` time-series chart controller and client-side bucketing (`hour`/`day`/`month`/`year`) |
| `public/graphUtils.js` | Custom `uPlot` hover tooltip plugin and dynamic x-axis label spacing |
| `public/util.js` | HTML template formatters, timezone/DST date utilities, ETA estimator, and CSS variable helpers |
| `public/style.css` | Application styles and `.dark-mode` CSS custom properties |
| `public/bootstrap-purged.min.css` | PurgeCSS-trimmed Bootstrap stylesheet |
| `public/icons.css` & `public/fonts/` | Self-hosted IcoMoon icon font |
| `public/opensearch.xml` | OpenSearch descriptor for browser address-bar integration (`?v={searchTerms}`) |

### Generated & Gitignored Runtime Files

| Path | Purpose |
| :--- | :--- |
| `dist/` | Parcel-built frontend assets served by Express |
| `config.json` | Runtime configuration and YouTube API key (required at startup) |
| `db.sqlite` (+ `-wal`, `-shm`) | Persistent video metadata and top-level comment cache |
| `stats.sqlite` | Completed fetch telemetry used for daily API quota tracking |
| `logs/` | Monthly Winston log files (`cv-YYYY-MM.log`) |
| `debug.txt` | Diagnostic dump appended when a fresh fetch ends with >5% (and >100) missing comments |

---

## End-to-End Request Lifecycle

1. **Input & Metadata Lookup**: The user submits a YouTube URL, video ID, or linked comment URL (either in the form or via `?v=`). The server extracts the 11-character video ID (and optional `lc=` comment/reply ID), fetches video metadata (`videos.list`), and emits `videoInfo`.
2. **Pre-Load Gating**: The backend runs a 1-result `commentThreads.list` probe (`executeTestComment`) to detect disabled comments, check graph eligibility (`>= 10` comments and video age `>= 1 hour`), and enforce `config.maxLoad` and daily quota ceilings unless the video is already cached. It then emits `commentsInfo`.
3. **Indexing & Caching (`requestAll`)**: When the user clicks **Load all comments**, `Video.handleLoad` decides whether to serve from the 5-minute cache cooldown, resume an interrupted fetch, incrementally append newer comments, or delete and re-fetch from scratch. Progress (`loadStatus`) is broadcast to all sockets in `video-<id>`.
4. **Pagination, Sorting & Filtering**: Once indexing finishes (or cooldown hits), the server queries `db.sqlite` and emits `groupComments`. Subsequent **Show more**, sort (`dateOldest`, `dateNewest`, `likesMost`), page size (`25`–`500`), and date-range changes issue throttled `showMore` requests.
5. **On-Demand Replies & Graphing**: Expanding a comment's replies sends `replyRequest` to fetch replies live from YouTube (replies are not cached in SQLite). Statistics are either bundled with the first batch (`< 100,000` comments) or fetched on demand via `graphRequest`, then bucketed and rendered client-side with `uPlot`.

---

## Local Development & Configuration

### Prerequisites
- **Node.js**: `>= 14.x` declared in `package.json` (dependencies were updated for Node.js 26 compatibility).
- **Yarn**: `1.22.x` (`packageManager` in `package.json`).
- **YouTube Data API v3 Key**: Required in `config.json`.

### Runtime Configuration (`config.json`)

Create a `config.json` file in the repository root (gitignored). Both `src/gapi.js` and `src/video.js` require it at module load time:

| Key | Type | Purpose |
| :--- | :--- | :--- |
| `gapiKey` | `string` | YouTube Data API v3 key passed to `googleapis` |
| `maxLoad` | `number` | Hard ceiling on `commentCount` for uncached videos |
| `dailyThreshold` | `number` | Total comment threads fetched since Pacific midnight before stricter limits kick in |
| `limitAfterThreshold` | `number` | Reduced `commentCount` ceiling applied to uncached videos once `dailyThreshold` is reached |
| `defaultPageSize` | `number` | Number of comments returned in the initial `groupComments` batch |

The HTTP/Socket.IO server listens on `process.env.PORT || 8000`.

### Scripts & Tooling

| Command | Action |
| :--- | :--- |
| `yarn build` | Builds `public/*.html` into `dist/` via Parcel 2 (required before running `yarn start`) |
| `yarn dev` | Starts Parcel watch mode for `public/*.html` |
| `yarn start` | Runs `node index.js` (serves `dist/` and starts Socket.IO + SQLite cleanup scheduler) |
| `yarn purge-bootstrap` | Rebuilds `public/bootstrap-purged.min.css` using `purgecss` against `../bootstrap.min.css` and `public/*` |

ESLint is configured in `.eslintrc.json` (`eslint` and `@babel/eslint-parser` are installed as `devDependencies`), though no lint script is defined in `package.json`.

---

## Documentation Index

- **[Backend Architecture](./backend.md)** — Server entrypoint, per-socket `Video` state machine, quota/cache policies, resilience, YouTube API mapping, and logging.
- **[Database & Storage](./database.md)** — Dual-SQLite schemas (`db.sqlite` & `stats.sqlite`), pragmas, `rowid` tie-breaking, chunked deletion, and scheduled cleanup.
- **[Socket.IO Protocol](./protocol.md)** — Client–server event contracts, payload shapes, throttling/validation, rooms, and sequence flows.
- **[Frontend Architecture](./frontend.md)** — Vanilla ES modules, DOM state, `uPlot` time-series bucketing, DST handling, dark mode, and Parcel 2 build pipeline.
