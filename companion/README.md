# YouTube Comment Viewer Companion Userscript

A self-contained companion userscript (`comment-viewer-companion.user.js`) for [commentviewer.com](https://commentviewer.com/) that offloads comment fetching to your browser when the server hits `maxLoad`, daily threshold limits, or `quotaExceeded`—with **zero modifications** required on the server or live site.

## How It Works

1. **Passive by default:** Normal video loads continue through `commentviewer.com` and its server cache untouched.
2. **Automatic fallback detection:** When the server rejects a video due to comment limits or daily YouTube API quota exhaustion, the userscript injects a **Load comments locally (via Companion)** button onto the page.
3. **Optional forced local mode (Options box):** Two session-only checkboxes are added to the **Options** card on the home page:
   - **Force local comments:** Lets the server fetch video metadata and comment count as usual, then switches the **Load all comments** button to **Load all comments (via Companion)** so comments load locally instead of from the server.
   - **Also bypass server for video info** *(enabled when **Force local comments** is checked)*: Skips the server completely on submit, scraping video metadata locally before showing **Load all comments (via Companion)**.
4. **Direct browser loading:** Local loads scrape YouTube's internal InnerTube endpoints (`/watch` and `/youtubei/v1/next`) directly from your browser via `GM_xmlhttpRequest` (bypassing CORS), and render comments seamlessly inside the existing UI.

## Installation

1. Install a userscript manager in your browser:
   - **Violentmonkey** (Chrome, Firefox, Edge)
   - **Tampermonkey** (Chrome, Firefox, Edge, Safari)
2. Open [`comment-viewer-companion.user.js`](./comment-viewer-companion.user.js) (Raw view on GitHub) and click **Install**.
3. Visit or reload [commentviewer.com](https://commentviewer.com/).

## Local Development (`localhost`)

By default, the userscript only includes `@match https://commentviewer.com/*` so it never injects into unrelated local servers for end-users.

To test against a local development server without modifying the script:
- **Violentmonkey:** Open the script's **Settings** tab -> **User matches** -> add `http://localhost:*/*` (or `http://127.0.0.1:*/*`).
- **Tampermonkey:** Open the script's **Settings** tab -> **Includes/Excludes** -> **User matches** -> add `http://localhost:*/*`.

## Limitations & Caveats (InnerTube vs. Data API v3)

Because local fallback scrapes YouTube's web InnerTube endpoints rather than YouTube Data API v3:
- **Approximate dates:** YouTube returns relative strings (e.g., `"2 years ago"`, `"5 months ago (edited)"`) instead of exact timestamps. Consequently, the **date-range filter** and **statistics graph** are hidden in local mode.
- **Approximate likes:** Popular comments display rounded counts (e.g., `~1.4K`), which are used for approximate `Likes` sorting.
- **Reply order:** Replies are shown in the order YouTube returns them and may not be sorted chronologically by date.
- **Slower pagination & early stop:** InnerTube returns ~20 top-level comments per request (vs. 100 on Data API v3). Use **Stop & view loaded comments** at any time during a large scrape to halt early and browse everything fetched so far.
- **Linked comments (`?lc=`):** Highlighting a specific linked comment is skipped in local mode.
- **In-memory only:** Locally loaded comments are held in memory for the current tab session and cleared on page reload.

## Security & Privacy

- **Strict endpoint allowlist:** `ytFetch` only permits `GET https://www.youtube.com/watch?...` and `POST https://www.youtube.com/youtubei/v1/next...`, stripping sensitive headers (`Cookie`, `Origin`, `Referer`).
- **Anonymous requests:** `GM_xmlhttpRequest` runs with `anonymous: true` so your logged-in YouTube session cookies are never attached.
- **XSS protection:** Plain-text comment bodies, author names, and relative timestamps from InnerTube are HTML-escaped before rendering.
