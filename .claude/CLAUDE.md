# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

COG (Claude Observability GUI) — an Electron desktop app for tracking Claude AI usage across Claude Code and Claude Desktop. Rebranded from "Claude Usage Monitor" at 2.0.0 (CGUI-54): slug `tkforgeworks-cog`, display name `COG`, appId `com.tkforgeworks.cog`.

**Held dependencies:** Electron 41 and react-router 6.x are kept on purpose, with known advisories accepted, because COG app builds are planned to move to Flutter (no timeline decided). The decision, the accepted advisories, the reopen triggers and the `npm audit --omit=dev` Electron gap are in the org record, [`docs/cog-flutter-plan.md`](https://github.com/tkforgeworks/.github/blob/main/docs/cog-flutter-plan.md) (TKFW-94). Read it before triaging a dependency audit or upgrading either package.

## Commands

Scripts live in `package.json`. After `npm install`, always run `npx electron-rebuild` to compile better-sqlite3 for the Electron version.

## Architecture

Three independent compilation targets share types but never import runtime code across boundaries:

```
src/main/        → Electron main process (CommonJS, tsc → dist/main/)
src/preload/     → Context bridge (exposes window.api via contextBridge)
src/renderer/    → React UI (ESNext, webpack → dist/renderer/)
src/shared/      → Type-only definitions (ipc-types.ts, models.ts)
```

### Main process (`src/main/`)

- **Entry:** `main.ts` — sets Windows AppUserModelID (must match `build.appId` in `package.json`), appends `-dev` to userData when not packaged (CGUI-64), acquires the single-instance lock (CGUI-63 — a second same-variant launch quits immediately and the `second-instance` event restores/focuses the existing window, including from tray-hidden; the lock is per-userData-path so dev and installed builds still run side by side), applies launch-on-startup preference, creates BrowserWindow with `assets/icon.ico`, initializes DB, registers IPC handlers, starts JSONL scan timer, LogWatcher, UsageLimitWatcher, tray refresh loop, and chat import staleness notification
- **Launch on startup:** `services/launchOnStartup.ts` — `app.setLoginItemSettings` on Windows/macOS; on Linux a *managed* XDG autostart entry plus a systemd `KillMode=mixed` drop-in (CGUI-78/93/139/140/142). Dense platform gotchas — read the deep dive in `src/main/CLAUDE.md` before touching it.
- **Database:** `db/database.ts` — better-sqlite3 with WAL mode. Schema migrations in `db/migrations/` (versioned, cumulative, never modify existing ones). Queries in `db/queries.ts`
- **Date bucketing (CGUI-52):** all date-grouped analytics bucket by **local** calendar day — `DATE(col, 'localtime')` in SQL, `localDateStr()` in JS. Never bare `DATE(col)` or `toISOString().slice(0, 10)` for day grouping. Test-TZ pinning and the mixed SQL/JS-scaffold rule are in `src/main/CLAUDE.md`.
- **JSONL Importer:** `importers/jsonlImporter.ts` — scans `~/.claude/projects/` on startup and every 5 minutes, prices each request at its own model (CGUI-144), writes `code_sessions` plus hour-granular `code_session_hours` buckets (CGUI-87), and attributes subagent transcripts at any depth to their parent session (CGUI-138).
- **Cost attribution (CGUI-87):** a `code_sessions` row spans the session's whole lifetime, so window- or day-bucketed **cost** queries must sum from `code_session_hours` (with the legacy whole-session fallback), never from `code_sessions.cost_usd` alone.
- **Chat Importer:** `importers/chatImporter.ts` — parses claude.ai export ZIPs (`conversations.json`, `projects.json`, `users.json`) into `chat_conversations` and related tables
- **LogWatcher:** `services/logWatcher.ts` — tails Claude Desktop `main.log` into the Cowork and app-session tables. Platform-gated (CGUI-75): on non-win32 it reports `unsupported-platform`, never an error state; a `logFilePath` settings override bypasses the gate everywhere (read at startup only).
- **Cowork availability (CGUI-81):** `services/coworkAvailability.ts` is the single answer to "is Cowork a thing on this install?" (`cowork:getAvailability` → `{ available, mode: 'live' | 'historical' | 'none', … }`). Renderers consume it only via `useCoworkAvailability()` — no `process.platform` sniffing. Hot paths in main use the cached `isCoworkLiveCapable()`.
- **UsageLimitWatcher:** `services/usageLimitWatcher.ts` — polls cship's `~/.claude/projects/*/cship/*-usage-limits` files (interval must stay ≤ the ~60s file TTL) into `usage_snapshots`; an expired file means "unknown", never 0%.
- **Data Export/Import:** `services/dataExportImport.ts` (CGUI-49) — Settings → General "Moving to a new computer?" zip bundle. Import is insert-only (never overwrites or deletes); only `PORTABLE_SETTINGS_KEYS` travel.
- **IPC Handlers:** `ipc/handlers.ts` — all channels typed via `ElectronApi` interface in `shared/ipc-types.ts`
- **Config:** `config/configStore.ts` (settings + dashboard load/save), `config/pricing.ts` (per-model token rates), `config/defaultSettings.ts` — JSON files in the `COG` subdirectory of userData
- **Legacy migration (CGUI-54):** `services/legacyMigration.ts` — one-time copy of pre-rebrand userData (`claude-usage-monitor[-dev]/ClaudeUsageMonitor`) into the new layout on startup; never overwrites existing files.

The full contracts and gotchas behind each service above live in `src/main/CLAUDE.md`, which loads automatically when working under `src/main/`.

### Preload (`src/preload/`)

Single file that exposes `window.api` via `contextBridge.exposeInMainWorld`. Every IPC channel must be registered here to be accessible from the renderer.

### Renderer (`src/renderer/`)

Views live in `views/` (`TodayView`, `CoworkSessionsView`, `CodeSessionsView`, `TrendsView`, `UsageView`, `HeatmapView`, `ChatHistoryView`, `SettingsView`), shared widgets in `components/common/`, layout in `components/layout/`, every fetch through `hooks/useApi.ts`, and all display formatting through `utils/format.ts`.

Renderer conventions — the Loading/ErrorState/EmptyState triad, null-vs-zero, local-noon day keys, the 656px responsive floor, token hygiene, the Cowork visibility gating stances — live in `src/renderer/CLAUDE.md`, which loads automatically when working under `src/renderer/`. There are no renderer component tests; see Testing below.

### IPC contract

Channel naming: `{domain}:{action}` (e.g., `codeSessions:getAll`, `analytics:getCacheEfficiency`). The `ElectronApi` interface in `shared/ipc-types.ts` is the single source of truth — main process handlers, preload bridge, and renderer consumers all reference it. Adding a new IPC channel requires changes in all three layers (types → query → handler → preload → renderer).

Push events flow main → renderer via `webContents.send()` with corresponding `onXxx` subscription methods in ElectronApi.

### Cost calculation

`src/main/importers/costCalculator.ts` applies per-model pricing from `src/main/config/pricing.ts`. Formula: `(inputTokens/1M * inputRate) + (outputTokens/1M * outputRate) + (cacheRead/1M * cacheReadRate) + (cacheWrite/1M * cacheWriteRate)`. `PRICING_TABLE` in `pricing.ts` is the only source of rates (20 model IDs, each with 5-min and 1-hour cache write rates). Sonnet 5 launched at introductory $2/$10 pricing, but the scheduled 2026-09-01 increase to $3/$15 was cancelled and these are now the standard rates (CGUI-56). Rates last verified against the live pricing page 2026-12-23 (all 20 IDs match; the page's only unlisted rows are retired Opus 4.1/Opus 4/Sonnet 4). **Fast mode (CGUI-151):** requests with `usage.speed: "fast"` are priced at the model's optional `fast` rate set (written out, 2× standard; Fable 5.2, Mythos 5.2, Opus 5.6, Opus 5.5, Opus 5), which takes precedence over `longContext`; a fast request on a model without one is priced at standard rates and logs a warning. **Prompt-length tiers (CGUI-143):** Haiku 5.5 is $0.10/$0.50 for requests whose prompt (uncached input + cache reads + cache writes) is ≤100K tokens and 5× every rate above that, modelled as an optional `longContext` tier on `ModelPricing`. A tier can only be chosen per request, so the importer prices each final chunk with `calculateRequestCost()` inside `aggregateSession()` and sums those into `AggregatedSession.costUsd` and each hour bucket's `costUsd` — never price summed totals with a tiered model. `calculateCost()` on totals (used by `repriceUnpricedSessions()` and `recalculateCost`) and `calculateCacheSavings()` fall back to the base tier, an undercount for long prompts. When a new model releases, add its entry to `PRICING_TABLE` and extend `__tests__/pricing.test.ts`. **Unknown models (CGUI-137):** sessions on a model with no entry are stored with `cost_usd = NULL` (never $0) and drop out of every cost total, so they must stay visible: `codeSessions:getUnpricedModels` (`queryUnpricedModels`) lists them with session counts and `GlobalBanners` shows a dismissible warning naming the models. Since requests are priced at their own model (CGUI-144), one unpriced subagent model leaves the whole session NULL (never a silent partial total); migration v9's `code_sessions.unpriced_model` records which model did it, and `queryUnpricedModels` groups by `COALESCE(unpriced_model, model)` so the banner names that model rather than the parent's. Adding a model's rates needs no data migration: the next scan reprices every session whose JSONL still exists (each upsert rewrites `cost_usd`), and `repriceUnpricedSessions()` runs at startup in `main.ts` for NULL-cost rows whose JSONL Claude Code has already cleaned up — those are repriced from stored token columns, which don't keep the 5m/1h cache-write split, so every cache write is priced at the 5-minute rate (a slight undercount), nor which requests ran in fast mode (priced at standard rates), nor per-request models, so the whole session is priced at `code_sessions.model` — and only once `unpriced_model` (if set) has pricing too; the update clears `unpriced_model`. Tests in `__tests__/unpricedModels.test.ts`. (The `costs:recalculate` channel / `recalculateAllCosts` is still an unimplemented stub — don't route through it.) The Trends Cache Efficiency "estimated savings" figure derives from the same table via `calculateCacheSavings()` in `costCalculator.ts` (tokens × (input − cacheRead) rate; CGUI-109 replaced a SQL `CASE model WHEN …` that knew three models and priced everything else at the Sonnet 4.6 rate) — `queryCacheEfficiency` groups by (project, model) and multiplies in JS, unknown models contribute $0 and log the same warning. **Never put per-model rate literals in SQL**; `PRICING_TABLE` is the only source of rates. Tests in `__tests__/cacheSavings.test.ts`.

## Testing

Jest + ts-jest, test environment: node. `jest.config.js` caps `maxWorkers` at `'50%'`: each worker runs its own ts-jest compiler, and uncapped on a 20-core dev machine jest spawned 19 of them, exhausted RAM + swap, and systemd-oomd killed the whole desktop session (measured at 50%: ~3.3 GB peak for the full suite). Tests live in `src/main/__tests__/`, plus `src/renderer/utils/__tests__/` for pure renderer helpers (no React/DOM). Config: `jest.config.js` uses `tsconfig.test.json`, whose `include` covers `src/main/**` and `src/renderer/utils/**`; `tsconfig.renderer.json` excludes `src/renderer/**/__tests__/**` so jest globals never enter the renderer type-check.

**There are no renderer *component* tests** — `npm test` covers the main process and pure renderer utils only, so it verifies none of the UI. Renderer work is verified by driving the real app with Playwright's `_electron` (install `playwright-core` outside the repo; point `executablePath` at `node_modules/electron/dist/electron.exe` and pass the repo root as the arg). Resize via `app.evaluate(({BrowserWindow}) => ...setSize())` and navigate by setting `window.location.hash`, since the app uses `HashRouter`.

Two things learned the hard way (CGUI-69/71):
- **Screenshot diffing is unreliable here.** The dev database is live — the JSONL importer and usage poller write to it between captures — so a before/after pixel diff mixes real changes with new sessions arriving. For a change that should be visually neutral, compare **computed geometry and styles** instead (box sizes, resolved fonts, paddings, presence of rules), captured against a `git stash`ed build. That's data-independent and still catches layout shifts.
- **`.page` is the scroll container, not the window.** Its `overflow-x` computes to `auto` as a side effect of `overflow-y: auto`, so an overflow scan that skips every `overflow-x: auto` element will silently miss page-level horizontal overflow. Check `.page.scrollWidth - .page.clientWidth` explicitly.

## Data storage

App data lives in a `COG` subdirectory of Electron's userData path (pre-2.0: `ClaudeUsageMonitor` under the old root — migrated by `legacyMigration.ts`). `package.json` has no top-level `productName` (the electron-builder `build.productName` is not read by Electron's runtime), so userData derives from `name` in both modes; `main.ts` appends `-dev` when not packaged (CGUI-64) so dev never touches installed-app data:
- Dev (`npm start`): `%APPDATA%\tkforgeworks-cog-dev\COG\` (Linux: `~/.config/tkforgeworks-cog-dev/COG/`)
- Packaged/installed: `%APPDATA%\tkforgeworks-cog\COG\` (Linux: `~/.config/tkforgeworks-cog/COG/`)

A fresh dev environment starts with an empty DB. Code sessions repopulate automatically on the first JSONL scan; Cowork/LogWatcher history, usage snapshots, chat imports, and settings do not — seed them via Settings → General → data export/import (CGUI-49) or a one-time copy of the `COG` subfolder from the prod path (the dev-variant legacy migration also picks up an old `claude-usage-monitor-dev` dir automatically).

## Packaging

`electron-builder`, configured in `package.json` under `build`. Targets: NSIS for Windows x64, and AppImage + deb for Linux x64 (CGUI-79, final identity as of CGUI-54) — `linux.icon` is `assets/icon.png`, `artifactName` is pinned kebab-case `${name}-...` (the default inherits productName), `linux.executableName` is `tkforgeworks-cog` and the `.desktop` entry sets `StartupWMClass: tkforgeworks-cog` (matches the packaged executable's WM_CLASS; dev windows are class "Electron", so a pinned installed app can't capture them — the Linux analogue of the CGUI-64 AUMID split), `author` carries a maintainer email because deb metadata derivation requires one, and `deb.packageName` is `tkforgeworks-cog` with fpm `Conflicts:`/`Replaces:` on `claude-usage-monitor` so upgrading from a pre-rebrand deb removes the old package instead of installing alongside it (CGUI-54). Windows-specific config:
- **Per-user install** (`perMachine: false`) — no UAC prompt, installs to `%LOCALAPPDATA%\Programs\COG`. NSIS has no Conflicts/Replaces analogue: a pre-rebrand "Claude Usage Monitor" install stays until manually uninstalled (its uninstaller leaves user data alone)
- **Settings preservation on upgrade:** `settings.json`, `dashboard.json`, and `usage.db` live in `%APPDATA%` (Electron userData) and are untouched by NSIS install/upgrade. `deleteAppDataOnUninstall: false` is explicit so uninstalling also leaves user data in place
- **Icon:** wireframe-gear mark with purple→indigo gradient (CGUI-57 interim, replaced again at the 2.0 COG rebrand). `assets/icon.ico` is multi-resolution (16/24/32/48/64/128/256 — the 16/24 layers use heavier strokes for legibility); `assets/icon.svg` is the vector source and `assets/icon.png` a 512px master (org standard, ready for Linux targets in CGUI-61). The sidebar mark is the same geometry inlined as `GearMark` in `Sidebar.tsx` — keep the three in sync if the icon changes. Runtime format selection is `getAppIconPath()` in `src/main/appIcon.ts` (CGUI-76): `.ico` on win32, `.png` elsewhere — `.ico` doesn't decode off Windows, and window + tray both consume the helper
- **Launch on startup:** user-toggleable in Settings → General (platform-neutral label; Linux shows a starts-in-tray hint). Windows/macOS via `app.setLoginItemSettings`, Linux via an XDG autostart `.desktop` entry with `--hidden` (CGUI-78 — see the service bullet above). Default is `false`
- **Taskbar icon:** `app.setAppUserModelId(...)` is called at module load in `main.ts` (Windows-only guard) so the Windows taskbar groups the process under the app identity rather than `electron.exe`. Packaged uses `com.tkforgeworks.cog` — **must match `build.appId` in `package.json`**; if either is changed, update both. Dev uses a `.dev` suffix (CGUI-64): with the shared AUMID, Windows matched dev windows to the installed app's Start Menu shortcut, grouped them onto its taskbar button, and showed the shortcut's old icon instead of the window icon
- **Tray icon:** `src/main/tray.ts` loads the platform icon from `getAppIconPath()` (`.ico` on win32, `.png` elsewhere — CGUI-76) via `nativeImage.createFromPath` and downscales it to 16×16 with `quality: 'best'` for the system tray slot

## Linux support (shipped in 2.0.0)

Linux packages (AppImage + deb) shipped in 2.0.0 under epic **CGUI-74**, alongside the COG rebrand. **CGUI-61** is the master platform-impact inventory — read it before touching platform code. Each child ticket's gotcha is documented on the service it affects in `src/main/CLAUDE.md`.

Conventions for this work:
- **Platform gating, not error states:** Claude Desktop has no Linux build, so on non-win32 the LogWatcher/Cowork surface reports "unsupported platform" (no banner, no dead Retry) rather than "connection lost". The `logFilePath` settings override stays functional everywhere as an escape hatch.
- Windows behavior must be unchanged by Linux work.

## CI / Releases

- **Branching** (org standard, `tkforgeworks/.github/docs/branching-and-release.md`): `main` is the released state; work accumulates on the current release branch `vX.Y.Z/main`, cut from `main`; topic branches `vX.Y.Z/CGUI-N-short-topic` PR **into the release branch**, never into `main` (one exception: the PR that points Dependabot at a new release branch); the release branch reaches `main` via a release PR
- **Protection** (org standard, `tkforgeworks/.github/docs/branch-protection-ruleset.md`): the `main` ruleset is PR-only with required check `typecheck-and-test`, no force-push or deletion, and **no bypass actors** (not even admins). The `release-branches` ruleset blocks force-push and deletion on `v*/main`, with no required check because the release scripts push bump commits there directly. Topic branches are deleted automatically when their PR merges; a finished release branch is deleted by hand
- **Never run `npm version` + `git push --tags` manually** — direct pushes to `main` are rejected by the ruleset and tags are CI-created. Releases cut via the `npm run rc:*` / `release:*` scripts and the tagless `release.yml` pipeline
- **Full pipeline detail** (release.yml job graph, release-notes derivation, RC/stable cadence): see the `releasing` skill (`.claude/skills/releasing/SKILL.md`) — invoke it for any release work. Write commit subjects knowing they become changelog lines (bug fixes must start with `Fix` or `CGUI-N: Fix ...`)
- **Version on a release branch:** `package.json` stays at the **last shipped stable** until an RC is actually cut — don't hand-bump it. Both alternatives break something: any version matching `(rc|alpha|beta)` pushed to a `v*/main` branch is a *release trigger* (`check-release` will build and publish a prerelease), and a hand-set stable like `1.2.1` makes `rc-tag.js` derive its next base from *that* (so `rc:patch` would jump to `1.2.2-rc.1`). A consequence worth knowing: dev builds report the last shipped version until the first RC, since the sidebar reads `app.getVersion()`
- **Builds are unsigned.** Windows SmartScreen will warn users until a code-signing certificate is added. Bypass: *More info → Run anyway*. README Installation section documents this for testers

## Jira

Project key: **CGUI**. Tracked in Jira Cloud.

## Project Rules

**IMPORTANT — follow these rules exactly:**

1. **Always update CLAUDE.md as the last step of any ticket closure.** When wrapping up work on a ticket, review this file **and** `src/main/CLAUDE.md` / `src/renderer/CLAUDE.md` (subtree guidance that loads only when working under those directories) and update any sections that are now stale (new views, new IPC channels, new services, changed architecture, etc.). This keeps future sessions accurately grounded. Subtree-specific detail belongs in the subtree file; the root must stay well under 40,000 characters or Claude Code warns and routing degrades.

2. **Never close a Jira ticket unless specifically requested by the user.** Do not transition tickets to Done, Closed, or any terminal state on your own. The workflow is: move tickets to "In Progress", add detailed "Actions taken" + "Commit" comments, and leave them there. The user closes tickets manually after testing a fresh build.
