---
trigger: model_decision
description: Companion userscript/extension invariants for companion/ (read-only live site, InnerTube scraping, DOM hooking, and Deno linting)
---

# Companion Userscript & Extension Rules

## Read-Only Live Site Constraint
- Treat the live `commentviewer.com` server and frontend (`index.js`, `src/`, `public/`, `dist/`, `package.json`) as a read-only snapshot when working on `companion/` features—do not modify server or frontend files.
- Ship only `@match https://commentviewer.com/*` in published `.user.js` files. Never commit `http://localhost:*/*` or `http://127.0.0.1:*/*` `@match` lines (document local testing via Violentmonkey/Tampermonkey's per-script **User matches** setting instead).

## Security & InnerTube Invariants
- Enforce a strict URL/method allowlist on `GM_xmlhttpRequest` (`GET https://www.youtube.com/watch?...`, `GET https://www.youtube.com/post/...`, `POST https://www.youtube.com/youtubei/v1/next...`, and `POST https://www.youtube.com/youtubei/v1/browse...`), strip `Cookie`/`Origin`/`Referer` headers, and always pass `anonymous: true`.
- InnerTube `commentEntityPayload` returns raw plain text (unlike Data API v3's pre-sanitized HTML). Always HTML-escape comment bodies, author names, and relative timestamps before injecting into the live site's DOM.
- Stay passive by default for videos (fallback + explicit opt-in Options checkboxes): guard local-mode DOM interceptors (`Sort`, `Show more`, `Page size`, `Load replies`) behind `if (!localMode) return;` and only intercept video submit/load buttons when the companion checkboxes are checked. Community Post URLs/IDs and `?p=` / `?lb=` deep links are intercepted automatically (leaving `?v=` strictly for videos so `main.js` never fires a redundant Socket.IO request).
- Guard InnerTube comment & reply scraping against schema/state edge cases:
  - Keep top-level pagination abort state (`_aborted`) separate from on-demand `fetchReplies` calls (`ignoreAbort: true`).
  - Index both `commentEntityPayload` (`commentKey`) and `commentSurfaceEntityPayload` (`commentSurfaceKey`) in `buildEntityMap` so comment GIF/image attachments (`commentImageAttachmentViewModel`) resolve for top-level comments and replies; validate extracted attachment URLs as `https://` and HTML-escape them before rendering.
  - Inspect both `onResponseReceivedEndpoints` and `onResponseReceivedActions`, and route each continuation to its declared endpoint (`/youtubei/v1/browse` vs `/youtubei/v1/next`).
  - In `fetchReplies`, recursively traverse `commentRepliesRenderer.contents` and `subThreads` (supporting `commentThreadRenderer`, wrapped `commentViewModel.commentViewModel`, flat `commentViewModel`, and legacy `commentRenderer`) and enqueue *all* nested `continuationCommand` tokens (not just the first) so threaded replies aren't truncated.
  - Parse compact counts from natural-language labels by matching the first compact number token (`/(\d[\d,.]*\s*[KMB]?)\b/i`) rather than stripping non-`KMB` letters (which turns `"1 comment"` into `"1m"`).
  - On `/post/<ID>` pages, probe and cache the first comments continuation (`_prefetchedNewest`) when `ytInitialData` omits the comment count so `#commentInfo` and progress ETA populate from `commentsHeaderRenderer`.
- Preserve YouTube's reply order (InnerTube has no exact reply timestamps) and keep the in-page local-mode disclaimer and `companion/README.md` caveats in sync.

## Verification
- Lint and syntax-check with Deno: `deno lint companion/comment-viewer-companion.user.js` and `deno eval "new Function(await Deno.readTextFile('companion/comment-viewer-companion.user.js'))"`.
- Prefer `globalThis` over `window` so `deno lint` passes with zero warnings.
