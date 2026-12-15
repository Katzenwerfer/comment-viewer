# Frontend Architecture

The frontend is a lightweight, framework-free single-page application written in vanilla ES modules under `public/` and bundled into `dist/` by Parcel 2. It uses purged Bootstrap CSS for layout, CSS custom properties for dark mode, `uPlot` for time-series charting, and `socket.io-client` (served dynamically by the backend) for real-time communication.

---

## Module Architecture & Lifecycle

```mermaid
flowchart TD
    HTML["public/index.html"]
    Main["public/main.js (DOM & Socket.IO Coordinator)"]
    Video["public/video.js (Video & Comment Controller)"]
    Graph["public/graph.js (uPlot Chart Controller)"]
    GraphUtils["public/graphUtils.js (Tooltip Plugin & Axis Spacing)"]
    Util["public/util.js (HTML Formatters, Timezone & ETA Helpers)"]
    CSS["public/style.css + bootstrap-purged.min.css + icons.css"]

    HTML --> Main
    HTML --> CSS
    Main --> Video
    Main --> Util
    Video --> Graph
    Video --> Util
    Graph --> GraphUtils
    Graph --> Util
```

### Single-Video-Per-Page-Load Mental Model
- On `DOMContentLoaded`, `public/main.js` connects to Socket.IO and instantiates a single `Video` controller (which in turn constructs `Graph`).
- Submitting a video URL/ID—either via the `#videoForm` input or via the `?v=` query parameter (also integrated with `public/opensearch.xml`)—triggers `idSent`.
- Once `videoInfo` (or `linkedComment`) arrives, `displayVideo()` hides `#intro` permanently for the remainder of the page session and reveals the video card (`#videoColumn`). Users navigate back to `/` (clicking the `<h1>` header link) to inspect a different video.

---

## Comment Rendering, Filtering & Client State

### User Options (`Video.reset`)
Options (`timezone`: `"local"` or `"utc"`, and `showImg`: hide/show thumbnails and profile pictures) are read from the DOM during `Video.reset()`, meaning they are captured when a video loads rather than dynamically re-applied after comments render.

### Progress & ETA (`Video.updateLoadStatus`)
- **Adaptive Percentage Precision**: Uses `Math.max(0, Math.floor(Math.log10(_totalExpected)) - 3)` decimal places so large videos (> 10,000 comments) show smooth `0.1%`+ increments while updating the progress bar and `document.title`.
- **ETA Heuristic**: For videos with `> 1,000` comments, `eta(remaining)` estimates completion time assuming a flat throughput of `450` comments/second (`Math.floor(x / 450)`).

### Sorting, Date Filtering & Pagination (`main.js`, `video.js`)
- **Sorting**: Buttons under `#sortLoaded` switch `video.currentSort` between `dateOldest`, `dateNewest`, and `likesMost`, disabling the active button and issuing a `showMore` request with `commentNum: 0`.
- **Date Filtering**: On the first `groupComments` batch, `main.js` sets `min` and `max` attributes on `#dateMin` / `#dateMax` using `Math.min(videoPublished, items[0].publishedAt)` through today (in UTC or local time). When the user changes a date, `maxDate` is shifted forward 1 day minus 1ms so the selected end date is inclusive.
- **Page Size**: `#pageSizeSelect` lets users switch between `25`, `50`, `100`, and `500` comments per page.
- **Reply Cache**: `Video` keeps `_storedReplies` (map of `commentId -> reply[]`) and `_displayedReplies` (`Set`) for toggling already-loaded replies without re-requesting them. Changing sort order, page size, or date filter (`reset = true`) clears both structures so replies stay consistent with the new list. `handleNewReplies` also reverses replies if the YouTube API returns them newest-first, ensuring chronological display.

---

## Graphing & Time-Series Bucketing (`graph.js`, `graphUtils.js`)

The statistics panel (`#statsColumn`) uses a 3-state machine tracked by `Graph._graphDisplayState`:
- `0` — Unloaded (clicking **Statistics** emits `graphRequest` and animates `"Loading..."`).
- `1` — Loaded and collapsed.
- `2` — Loaded and visible.

For videos with `< 100,000` comments and `_graphAvailable === true`, the server bundles `fullStatsData` into the first `groupComments` event so the graph is ready immediately.

### Client-Side Aggregation & Interval Switching
The server sends only raw comment timestamps (`datesArray`) and aggregate totals (`comments`, `totalLikes`). `Graph.buildDataArray(interval)` buckets those timestamps client-side into `"hour"`, `"day"`, `"month"`, or `"year"` series and caches each computed dataset in `this._datasets[interval]`:
- **Default Interval**: Chosen from domain length (`<= 2 days` -> `hour`, `> 2 days` -> `day`, `> 3 years` -> `month`). Intervals producing fewer than 2 points are disabled in `#intervalSelect`.
- **Zoom Preservation**: Dragging on the `uPlot` canvas zooms the x-axis. Switching intervals clamps the previous zoom window (`scales.x.min` / `max`) to the new dataset bounds and guards against cases where the old left bound exceeds the new right bound.

### DST Workarounds & `uPlot` Plugins
- **DST "Fall Back" Handling (`util.js`)**: In `shiftDate` and `floorDate`, when the user's timezone has a whole-hour UTC offset (`new Date().getTimezoneOffset() % 60 === 0`), hourly increments and flooring operate on UTC hours (`setUTCHours` / `setUTCMinutes`) rather than local hours. This prevents JavaScript from skipping or merging the repeated 1:00–2:00 AM hour during DST fall-back transitions (with a fallback to local methods for half-hour timezones such as IST `GMT+5:30`).
- **Tooltip & Axis Spacing (`graphUtils.js`)**: `tooltipPlugin` mounts a floating `#tooltip` inside `.u-over` and flips it left if it would overflow the viewport edge. `calcAxisSpace` enforces minimum pixel spacing per interval (`360` days for `year`, `28` days for `month`, `23` hours for `day`, `59` minutes for `hour`, minimum `50px`) so labels stay aligned to whole time units.
- **Responsive & Theme Redraw**: Window resize and dark-mode toggle events call `video.handleWindowResize()`, resizing the active `uPlot` instance. CSS custom properties (`--grid-color`, `--text-color`, `--stroke-color`) are read via `getCssProperty()` when drawing.

---

## Styling, Dark Mode & Build Pipeline

- **CSS & Icons**: `public/bootstrap-purged.min.css` is generated from Bootstrap using `purgecss` (`yarn purge-bootstrap`). Custom styles and `.dark-mode` CSS variables live in `public/style.css`, and icons are served locally via `public/icons.css` and `public/fonts/` (IcoMoon).
- **Pre-Paint Dark Mode**: An inline script in `public/index.html` checks `localStorage.getItem('dark') === "true"` before `<body>` parses, adding `.dark-mode` to `<html>` to avoid a light-mode flash.
- **Parcel 2 Bundling**: `yarn build` (`parcel build public/*.html`) outputs to `dist/` with `sourceMap: false` (configured in `package.json`), and `.parcelrc` uses `parcel-reporter-static-files-copy` to copy `public/favicon.ico` to `dist/`.
- **Unbundled Socket.IO Client**: `public/index.html` injects `<script defer src="/socket.io/socket.io.min.js">` via `document.write` specifically to prevent Parcel from trying to resolve or bundle the server-hosted `/socket.io/...` path.

---

## Design Trade-offs & Gotchas

- **Raw HTML Interpolation**: `formatComment` and `formatTitle` in `public/util.js` construct HTML strings via template literals and inject them with `innerHTML` / `insertAdjacentHTML`. Comment text (`item.snippet || item.textDisplay`) is rendered directly as HTML, trusting YouTube's server-side `textDisplay` sanitization.
- **`firstBatchReceived` Is Never Reset**: In `public/main.js`, `resetPage()` clears DOM containers and calls `video.reset()`, but does **not** reset `firstBatchReceived` back to `false`. This reinforces the single-video-per-page-load lifecycle (if multi-video navigation without reload is added later, `firstBatchReceived` must be reset).
- **Hardcoded Production URLs & Analytics**: `public/index.html` and `public/opensearch.xml` contain hardcoded `https://commentviewer.com/` metadata/OpenSearch URLs and Google Analytics tag `G-R2EW2TYZ93`. Multiple frontend modules call `gtag(...)` directly without guarding for `typeof gtag === 'function'`, so stripping the Google tag snippet from `index.html` requires providing a `window.gtag` no-op stub (or removing the calls).
- **No Automated Test Suite**: Neither frontend nor backend has automated unit or integration tests configured in `package.json`.
