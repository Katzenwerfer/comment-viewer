---
trigger: model_decision
description: Frontend vanilla ES module, uPlot graphing, styling, and Parcel 2 build invariants for public/
---

# Frontend & Build Rules

## Parcel 2 & Transport Constraints
- Keep `public/index.html`'s `document.write` loader for `/socket.io/socket.io.min.js` so Parcel does not attempt to resolve or bundle the server-hosted Socket.IO client script.
- Keep the inline pre-paint script in `public/index.html` (`localStorage.getItem('dark')`) before `<body>` so dark mode applies without a light flash.
- Express serves `dist/`, not `public/`—always rebuild with `yarn build` (or run `yarn dev` alongside `yarn start`) to test frontend changes.

## Lifecycle, Graphing & Timezones
- The UI follows a single-video-per-page-load model (`#intro` hides on `displayVideo`, and `firstBatchReceived` in `public/main.js` is not cleared by `resetPage()`).
- Preserve the `wholeHourOffset` UTC hour shifting/flooring workaround in `public/util.js` (`shiftDate`, `floorDate`); switching blindly to local Date setters reintroduces DST "fall back" duplicate/skipped hour bugs.
- Changing sort order, page size, or date filters resets `_storedReplies` and `_displayedReplies` in `public/video.js`—keep reply caches synchronized with comment list resets.

## Security & Analytics Caveats
- `public/util.js` and `public/video.js` build comment DOM via raw HTML string concatenation (`innerHTML` / `insertAdjacentHTML`), trusting YouTube's `textDisplay` HTML sanitization.
- Frontend modules call `gtag(...)` directly without existence checks; if removing the Google Analytics snippet from `public/index.html`, retain a `window.gtag` no-op stub or guard all calls.
