---
trigger: model_decision
description: Companion userscript/extension invariants for companion/ (read-only live site, InnerTube scraping, DOM hooking, and Deno linting)
---

# Companion Userscript & Extension Rules

## Read-Only Live Site Constraint
- Treat the live `commentviewer.com` server and frontend (`index.js`, `src/`, `public/`, `dist/`, `package.json`) as a read-only snapshot when working on `companion/` features—do not modify server or frontend files.
- Ship only `@match https://commentviewer.com/*` in published `.user.js` files. Never commit `http://localhost:*/*` or `http://127.0.0.1:*/*` `@match` lines (document local testing via Violentmonkey/Tampermonkey's per-script **User matches** setting instead).

## Security & InnerTube Invariants
- Enforce a strict URL/method allowlist on `GM_xmlhttpRequest` (`GET https://www.youtube.com/watch?...` and `POST https://www.youtube.com/youtubei/v1/next...`), strip `Cookie`/`Origin`/`Referer` headers, and always pass `anonymous: true`.
- InnerTube `commentEntityPayload` returns raw plain text (unlike Data API v3's pre-sanitized HTML). Always HTML-escape comment bodies, author names, and relative timestamps before injecting into the live site's DOM.
- Keep fallback-only behavior: guard all capture-phase DOM event interceptors (`Sort`, `Show more`, `Page size`, `Load replies`) behind `if (!localMode) return;` so normal server loads remain untouched.

## Verification
- Lint and syntax-check with Deno: `deno lint companion/comment-viewer-companion.user.js` and `deno eval "new Function(await Deno.readTextFile('companion/comment-viewer-companion.user.js'))"`.
- Prefer `globalThis` over `window` so `deno lint` passes with zero warnings.
