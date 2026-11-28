# Orchestrator lessons: claude-observability-gui (COG)

## Standing brief context
- Jest: `npx jest <paths>` for a subset, `npm test` for everything (maxWorkers capped at 50%).
  DB-backed suites auto-skip locally after `electron-rebuild` (Electron ABI); that's expected.
- Type-check: `npm run compile`.
- Never run `npm install`/`npm ci`/`electron-rebuild` in a brief unless that is the task; they
  rewrite the lockfile and the native module build.
- Rates live only in `src/main/config/pricing.ts` `PRICING_TABLE`; never as literals elsewhere.

## Never delegate
- Edits to any CLAUDE.md (global rule).
- Version bumps / `rc:*` / `release:*` scripts.
- Commits, pushes, PRs, Jira writes.

## Tier calibration
| Task shape | Tier | Evidence |
|---|---|---|
| Add a model to PRICING_TABLE + tests, rates given | T1 | T-001 accepted first time (~2 min) |

## Brief gaps found
- Codex read the global CLAUDE.md "Branch first" rule and created `task/T-001` off `origin/main`
  before switching back (T-001). Every brief must say: "The topic branch is already checked out.
  Do not create, switch or fetch branches; the global 'branch first' rule is the orchestrator's,
  not yours."

## User preferences
- Orchestration logs are committed (own final commit on the ticket branch), never put in
  `.git/info/exclude`; see global CLAUDE.md. (2026-11-13)
- In herdr (`HERDR_ENV=1`), delegate to a codex agent in a herdr pane, not in-process
  subagents. (global CLAUDE.md)
