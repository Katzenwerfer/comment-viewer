---
trigger: always_on
---

# Repository Guidelines (`comment-viewer`)

## Architecture Documentation
- Read [docs/README.md](../../docs/README.md) first for the system map, `config.json` schema, and links to subsystem docs (`backend.md`, `database.md`, `protocol.md`, `frontend.md`).
- When modifying Socket.IO events, SQLite schemas/indexes, `config.json` keys, or Yarn scripts, update the corresponding files in `docs/` in the same change.

## Git & Runtime Artifacts
- Match the repository's commit message style: short, lowercase, imperative subjects (e.g., `add ...`, `fix ...`). Never push unless explicitly requested.
- When merging feature branches, always use `--no-ff` (no fast-forward) to preserve branch history.
- After merging a feature branch into `companion-userscript`, delete the merged feature branch locally (`git branch -d <branch>`) and on `origin` if pushed (`git push origin --delete <branch>`). Never delete `companion-userscript` (the main fork branch), `docs`, or `master`.
- Never commit runtime or build artifacts: `config.json`, `*.sqlite*`, `logs/`, `debug.txt`, or `dist/` (all gitignored).

## Verification
- This project has no automated test suite configured in `package.json`.
- This dev environment has **Deno** (`deno lint`, `deno eval`) and does **not** have Node.js/Yarn/npm installed—use Deno for local static linting and syntax checks (`globalThis` over `window` to satisfy `deno lint`'s `no-window` rule).
- When Node.js/Yarn is available (e.g., CI or deployment), editing `public/` requires `yarn build` (Parcel 2) to rebuild `dist/` (which Express serves).
- Respect `.eslintrc.json` rules (`es2020`, `prefer-const`, `no-unused-vars`, `gtag` global) when editing JavaScript files.

## Plan Artifacts
- When `/plan` is invoked while Plan Mode's read-only hook blocks `write_file`, use a plan-only handoff to write `implementation_plan.md` (without modifying repo files) so the user can review and approve the artifact before execution.
