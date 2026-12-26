/**
 * Query functions for IPC handlers.
 * All functions receive an explicit database connection so they remain
 * pure and testable without global state.
 *
 * Each function is a stub — return types are correct but bodies need implementing.
 * @see src/main/ipc/handlers.ts for how these are wired to IPC channels
 */

import type Database from 'better-sqlite3';
import type {
  CacheEfficiencyData,
  CodeSession,
  CoworkSession,
  CoworkTurn,
  DailyActivity,
  DailyCostData,
  DatabaseStats,
  HeatmapDay,
  ModelMixDay,
  ProjectTimelineRow,
  SessionDensityDay,
  TodaySummary,
  TimelineEntry,
  TurnDurationDay,
  UsagePatternsData,
  UsageSnapshot,
  DateRange,
  ChatConversationCount,
  ChatStats,
  ChatProject,
  ChatMemoryEntry,
  ChatDayCount,
  ProjectAggregate,
  UnpricedModel,
} from '../../shared/ipc-types';
import { getDatabasePath } from './database';
import { calculateCacheSavings, recalculateCost } from '../importers/costCalculator';
import { getPricing } from '../config/pricing';
import * as fs from 'fs';

/**
 * YYYY-MM-DD in the machine's local timezone. All date-grouped analytics
 * bucket by local calendar day, matching SQLite's 'localtime' modifier in
 * the corresponding queries. Never use toISOString() for day keys — it
 * buckets by UTC, which shifts evening sessions onto the next day (CGUI-52).
 */
export function localDateStr(d: Date = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// ---------------------------------------------------------------------------
// Code Sessions
// ---------------------------------------------------------------------------

/**
 * Returns all code sessions within the given date range.
 * Results should be ordered by started_at descending.
 */
export function queryCodeSessions(
  db: Database.Database,
  range: DateRange
): CodeSession[] {
  const stmt = db.prepare(`
    SELECT id, session_id, project_path, model, slug, input_tokens, output_tokens,
           cache_creation_tokens, cache_read_tokens, cost_usd, started_at, ended_at
    FROM code_sessions
    WHERE started_at >= ? AND started_at <= ?
    ORDER BY started_at DESC
  `);
  return stmt.all(range.from, range.to) as CodeSession[];
}

/**
 * Returns code sessions for a specific project within the given date range.
 */
export function queryCodeSessionsByProject(
  db: Database.Database,
  project: string,
  range: DateRange
): CodeSession[] {
  // TODO: implement — filter by project_path = project
  throw new UnsupportedOperationError('queryCodeSessionsByProject');
}

// ---------------------------------------------------------------------------
// Cowork Sessions
// ---------------------------------------------------------------------------

/**
 * Returns a today-summary aggregate for the Today view metric cards.
 * Counts sessions, turns, sums cost_usd, estimates active time from focus events.
 */
export function queryTodaySummary(db: Database.Database): TodaySummary {
  // Rolling 24-hour window from now
  const cutoffDate = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const cutoff = cutoffDate.toISOString();

  // Code sessions active in the last 24h:
  // started in window, OR ended in window, OR still running (ended_at IS NULL) and started before now
  const codeRow = db.prepare<[string, string], { cnt: number }>(`
    SELECT COUNT(*) as cnt
    FROM code_sessions
    WHERE started_at >= ?
       OR (ended_at IS NOT NULL AND ended_at >= ?)
       OR (ended_at IS NULL AND started_at IS NOT NULL)
  `).get(cutoff, cutoff);

  const codeSessionCount = codeRow?.cnt ?? 0;

  // Cost in the window from hourly buckets (CGUI-87): a session row spans its
  // whole lifetime, so summing cost_usd over "active in window" sessions
  // attributed a multi-day session's entire cost to today. Buckets attribute
  // usage to when it happened. The cutoff is floored to the hour so the
  // boundary bucket counts in full (bounded overstatement of < 1 bucket-hour,
  // vs. days of overstatement before).
  const hourCutoffDate = new Date(cutoffDate);
  hourCutoffDate.setUTCMinutes(0, 0, 0);
  const hourCutoff = hourCutoffDate.toISOString();

  const hourCostRow = db.prepare<[string], { total_cost: number | null }>(`
    SELECT SUM(cost_usd) as total_cost
    FROM code_session_hours
    WHERE hour_start >= ?
  `).get(hourCutoff);

  // Legacy fallback: sessions with no hourly rows yet (imported before the
  // CGUI-87 migration and not yet rescanned, or JSONL since deleted) keep the
  // old whole-session attribution rather than vanishing. Self-heals on the
  // next scan for any session whose JSONL still exists.
  const legacyCostRow = db.prepare<[string, string], { total_cost: number | null }>(`
    SELECT SUM(cost_usd) as total_cost
    FROM code_sessions
    WHERE session_id NOT IN (SELECT DISTINCT session_id FROM code_session_hours)
      AND (started_at >= ?
       OR (ended_at IS NOT NULL AND ended_at >= ?)
       OR (ended_at IS NULL AND started_at IS NOT NULL))
  `).get(cutoff, cutoff);

  const hourCost = hourCostRow?.total_cost ?? null;
  const legacyCost = legacyCostRow?.total_cost ?? null;
  const codeCostUsd = hourCost == null && legacyCost == null
    ? null
    : (hourCost ?? 0) + (legacyCost ?? 0);

  // Cowork sessions active in the last 24h. A NULL ended_at means no turn was
  // seen to finish (CGUI-155), not that the session is still running, so it
  // must not count as activity on its own.
  const coworkRow = db.prepare<[string, string], { cnt: number }>(`
    SELECT COUNT(*) as cnt
    FROM cowork_sessions
    WHERE started_at >= ?
       OR ended_at >= ?
  `).get(cutoff, cutoff);

  const coworkSessionCount = coworkRow?.cnt ?? 0;

  // Cowork turns in the last 24h
  const turnRow = db.prepare<[string], { cnt: number; avg_dur: number | null }>(`
    SELECT COUNT(*) as cnt, AVG(duration_seconds) as avg_dur
    FROM cowork_turns
    WHERE started_at >= ?
  `).get(cutoff);

  const coworkTurnCount = turnRow?.cnt ?? 0;
  const avgTurnDurationSeconds = turnRow?.avg_dur ?? null;

  // Active time from focus events in the last 24h
  const focusRow = db.prepare<[string], { total_gap: number | null; last_focus: string | null }>(`
    SELECT SUM(gap_since_last_ms) as total_gap, MAX(focused_at) as last_focus
    FROM app_focus_events
    WHERE focused_at >= ?
  `).get(cutoff);

  const activeTimeSeconds = focusRow?.total_gap != null
    ? Math.round(focusRow.total_gap / 1000)
    : null;
  const lastFocusedAt = focusRow?.last_focus ?? null;

  return {
    sessionCount: codeSessionCount + coworkSessionCount,
    coworkSessionCount,
    codeSessionCount,
    coworkTurnCount,
    avgTurnDurationSeconds,
    codeCostUsd,
    activeTimeSeconds,
    lastFocusedAt,
  };
}

/**
 * Returns timeline entries for the last 24 hours — both code and cowork
 * sessions with turn timestamps for cowork. Used by the Today view timeline.
 */
export function queryTodayTimeline(db: Database.Database): TimelineEntry[] {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  // Code sessions active in the last 24h:
  // started in window, OR ended in window, OR still open but started in window
  const codeRows = db.prepare<[string, string, string], { session_id: string; project_path: string | null; started_at: string; ended_at: string | null }>(`
    SELECT session_id, project_path, started_at, ended_at
    FROM code_sessions
    WHERE started_at >= ?
       OR (ended_at IS NOT NULL AND ended_at >= ?)
       OR (ended_at IS NULL AND started_at >= ?)
  `).all(cutoff, cutoff, cutoff);

  const codeEntries: TimelineEntry[] = codeRows.map(r => ({
    type: 'code',
    sessionId: r.session_id,
    projectPath: r.project_path,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    turnTimestamps: [],
  }));

  // Cowork sessions active in the last 24h
  const coworkRows = db.prepare<[string, string, string], { session_id: string; started_at: string; ended_at: string | null }>(`
    SELECT session_id, started_at, ended_at
    FROM cowork_sessions
    WHERE started_at >= ?
       OR (ended_at IS NOT NULL AND ended_at >= ?)
       OR (ended_at IS NULL AND started_at >= ?)
  `).all(cutoff, cutoff, cutoff);

  // Batch-fetch turns for all cowork sessions
  const turnStmt = db.prepare<[string], { started_at: string }>(`
    SELECT started_at FROM cowork_turns WHERE session_id = ? AND ended_at != '' ORDER BY started_at
  `);

  const coworkEntries: TimelineEntry[] = coworkRows.map(r => ({
    type: 'cowork',
    sessionId: r.session_id,
    projectPath: null,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    turnTimestamps: turnStmt.all(r.session_id).map(t => t.started_at),
  }));

  return [...codeEntries, ...coworkEntries].sort(
    (a, b) => new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime()
  );
}

/**
 * Returns all cowork sessions within the given date range.
 */
export function queryCoworkSessions(
  db: Database.Database,
  range: DateRange
): CoworkSession[] {
  const stmt = db.prepare(`
    SELECT cs.id, cs.session_id, cs.cli_session_id, cs.title, cs.project_path,
           cs.started_at, cs.ended_at, cs.turn_count,
           (SELECT AVG(ct.duration_seconds) FROM cowork_turns ct
            WHERE ct.session_id = cs.session_id
              AND ct.ended_at != '' AND ct.duration_seconds IS NOT NULL
           ) as avg_turn_seconds
    FROM cowork_sessions cs
    WHERE cs.started_at >= ? AND cs.started_at <= ?
    ORDER BY cs.started_at DESC
  `);
  return stmt.all(range.from, range.to) as CoworkSession[];
}

/**
 * Returns all turns for a given cowork session, ordered by started_at.
 */
export function queryCoworkTurns(
  db: Database.Database,
  sessionId: string
): CoworkTurn[] {
  const stmt = db.prepare(`
    SELECT id, session_id, started_at, ended_at, duration_seconds
    FROM cowork_turns
    WHERE session_id = ? AND ended_at != ''
    ORDER BY started_at ASC
  `);
  return stmt.all(sessionId) as CoworkTurn[];
}

/**
 * Whether any Cowork-surface data exists at all — cowork_sessions or
 * app_sessions (both arrive via LogWatcher live collection or a CGUI-49
 * import). Feeds the availability model's 'historical' mode (CGUI-81).
 */
export function queryHasCoworkData(db: Database.Database): boolean {
  const row = db.prepare(`
    SELECT (EXISTS (SELECT 1 FROM cowork_sessions)
         OR EXISTS (SELECT 1 FROM app_sessions)) AS has_data
  `).get() as { has_data: number };
  return row.has_data === 1;
}

// ---------------------------------------------------------------------------
// App Sessions
// ---------------------------------------------------------------------------

/**
 * Inserts an app launch record. Deduplicates using a 5-second window —
 * Claude Desktop emits `Starting app {` twice within ~1 second on startup,
 * so we skip the insert if a launch already exists within 5 seconds.
 */
export function insertAppLaunch(
  db: Database.Database,
  launchedAt: string
): boolean {
  const result = db.prepare(`
    INSERT INTO app_sessions (launched_at)
    SELECT ?
    WHERE NOT EXISTS (
      SELECT 1 FROM app_sessions
      WHERE ABS(julianday(launched_at) - julianday(?)) * 86400 < 5
    )
  `).run(launchedAt, launchedAt);
  return result.changes > 0;
}

/**
 * Inserts an app focus event with dedup (skip if a row within 5s already exists).
 */
export function insertAppFocusEvent(
  db: Database.Database,
  focusedAt: string,
  gapSinceLastMs: number
): boolean {
  const result = db.prepare(`
    INSERT INTO app_focus_events (focused_at, gap_since_last_ms)
    SELECT ?, ?
    WHERE NOT EXISTS (
      SELECT 1 FROM app_focus_events
      WHERE ABS(julianday(focused_at) - julianday(?)) * 86400 < 5
    )
  `).run(focusedAt, gapSinceLastMs, focusedAt);
  return result.changes > 0;
}

/**
 * Records a quit on the app session it belongs to: the latest one launched
 * before it, and only if that session has no quit yet. An older session left
 * open by a crash keeps quit_at NULL, and a quit replayed from the start of
 * the log can't touch a newer launch (CGUI-155).
 *
 * The comparison is strict because an update relaunches within a second or
 * two of the quit, so a launch in the same second is the next session.
 */
export function closeAppSession(
  db: Database.Database,
  quitAt: string
): boolean {
  const result = db.prepare(`
    UPDATE app_sessions
    SET quit_at = ?,
        duration_seconds = CAST(
          (julianday(?) - julianday(launched_at)) * 86400 AS INTEGER
        )
    WHERE quit_at IS NULL
      AND id = (
        SELECT id FROM app_sessions
        WHERE launched_at < ?
        ORDER BY launched_at DESC
        LIMIT 1
      )
  `).run(quitAt, quitAt, quitAt);
  return result.changes > 0;
}

// ---------------------------------------------------------------------------
// Cowork Sessions (log watcher persistence)
// ---------------------------------------------------------------------------

/**
 * Creates a cowork session if it doesn't already exist.
 * Uses INSERT OR IGNORE since session_id has a UNIQUE constraint.
 */
export function upsertCoworkSession(
  db: Database.Database,
  sessionId: string,
  startedAt: string,
  projectPath?: string
): boolean {
  const result = db.prepare(`
    INSERT OR IGNORE INTO cowork_sessions (session_id, started_at, project_path)
    VALUES (?, ?, ?)
  `).run(sessionId, startedAt, projectPath ?? null);
  return result.changes > 0;
}

/**
 * Sets the CLI session ID on an existing cowork session.
 */
export function updateCoworkSessionCliId(
  db: Database.Database,
  sessionId: string,
  cliSessionId: string
): boolean {
  const result = db.prepare(`
    UPDATE cowork_sessions SET cli_session_id = ?
    WHERE session_id = ? AND (cli_session_id IS NULL OR cli_session_id != ?)
  `).run(cliSessionId, sessionId, cliSessionId);
  return result.changes > 0;
}

/** Lifecycle state a session left when its turn started. */
export type TurnStartedFrom = 'idle' | 'initializing';

/** Repeats of a turn's `idle → initializing` line within this are one start. */
const TURN_START_REPEAT_SECONDS = 5;

/** Whether the app was launched after `from`, up to and including `to`. */
function wasAppLaunchedBetween(db: Database.Database, from: string, to: string): boolean {
  return db.prepare(
    'SELECT 1 FROM app_sessions WHERE launched_at > ? AND launched_at <= ? LIMIT 1'
  ).get(from, to) !== undefined;
}

/**
 * Derives a session's turn_count and ended_at from its finished turns. Both
 * are always recomputed, never incremented, so replaying the log can't drift
 * them. A session with no finished turn has no known end (NULL).
 */
function refreshCoworkSessionTotals(db: Database.Database, sessionId: string): void {
  db.prepare(`
    UPDATE cowork_sessions
    SET turn_count = (SELECT COUNT(*) FROM cowork_turns t
                      WHERE t.session_id = cowork_sessions.session_id AND t.ended_at != ''),
        ended_at   = (SELECT MAX(t.ended_at) FROM cowork_turns t
                      WHERE t.session_id = cowork_sessions.session_id AND t.ended_at != '')
    WHERE session_id = ?
  `).run(sessionId);
}

/**
 * Records the start of a cowork turn unless an existing turn already covers
 * it. The turn stays open (ended_at = '', the column is NOT NULL) until
 * completeCoworkTurn or closeOpenCoworkTurns ends it.
 *
 * Two log lines can start a turn (CGUI-91): `idle → initializing`, which a
 * session's first turn doesn't have, and `initializing → running`, which
 * every turn has a few seconds later. Desktop has also written lines twice,
 * up to a second apart, and the whole log is replayed on every start. So a
 * start is judged against the latest turn at or before it, rather than by
 * matching its exact timestamp.
 */
export function insertCoworkTurn(
  db: Database.Database,
  sessionId: string,
  startedAt: string,
  startedFrom: TurnStartedFrom
): boolean {
  const latest = db.prepare<[string, string], { started_at: string; ended_at: string }>(`
    SELECT started_at, ended_at FROM cowork_turns
    WHERE session_id = ? AND started_at <= ?
    ORDER BY started_at DESC, id DESC
    LIMIT 1
  `).get(sessionId, startedAt);

  if (latest) {
    if (latest.started_at === startedAt) return false;
    if (latest.ended_at !== '') {
      if (latest.ended_at > startedAt) return false;
    } else if (!wasAppLaunchedBetween(db, latest.started_at, startedAt)) {
      // Reaching 'running' continues the open turn. Leaving 'idle' means the
      // open turn is over and its end was never logged, unless it's a repeat.
      if (startedFrom === 'initializing') return false;
      const gapMs = new Date(startedAt).getTime() - new Date(latest.started_at).getTime();
      if (gapMs < TURN_START_REPEAT_SECONDS * 1000) return false;
    }
  }

  db.prepare(
    `INSERT INTO cowork_turns (session_id, started_at, ended_at) VALUES (?, ?, '')`
  ).run(sessionId, startedAt);
  return true;
}

/**
 * Ends a session's latest turn started at or before `endedAt`, if it is still
 * open. Earlier turns whose end was never logged stay open: this end isn't
 * theirs. A turn also can't outlive the app process, so an end logged after a
 * relaunch doesn't apply.
 */
function endLatestTurn(db: Database.Database, sessionId: string, endedAt: string): boolean {
  const result = db.prepare(`
    UPDATE cowork_turns
    SET ended_at = @endedAt,
        duration_seconds = CAST(
          (julianday(@endedAt) - julianday(started_at)) * 86400 AS INTEGER
        )
    WHERE ended_at = ''
      AND id = (
        SELECT id FROM cowork_turns
        WHERE session_id = @sessionId AND started_at <= @endedAt
        ORDER BY started_at DESC, id DESC
        LIMIT 1
      )
      -- On replay, the end of a turn that finished in the second this one started
      AND NOT EXISTS (
        SELECT 1 FROM cowork_turns
        WHERE session_id = @sessionId AND ended_at = @endedAt
      )
      AND NOT EXISTS (
        SELECT 1 FROM app_sessions a
        WHERE a.launched_at > cowork_turns.started_at AND a.launched_at <= @endedAt
      )
  `).run({ sessionId, endedAt });
  if (result.changes === 0) return false;
  refreshCoworkSessionTotals(db, sessionId);
  return true;
}

/** Records the end of a session's current turn. No-op if it already ended. */
export function completeCoworkTurn(
  db: Database.Database,
  sessionId: string,
  endedAt: string
): boolean {
  return db.transaction(() => endLatestTurn(db, sessionId, endedAt))();
}

/**
 * Ends the turns that were running when the app quit. Sessions themselves
 * aren't closed: they outlive app restarts, so a session's end only ever
 * comes from its turns (CGUI-155).
 */
export function closeOpenCoworkTurns(
  db: Database.Database,
  quitAt: string
): void {
  db.transaction(() => {
    const open = db.prepare<[string], { session_id: string }>(
      `SELECT DISTINCT session_id FROM cowork_turns WHERE ended_at = '' AND started_at < ?`
    ).all(quitAt);
    for (const { session_id } of open) endLatestTurn(db, session_id, quitAt);
  })();
}

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------

/**
 * Returns daily session counts for the last 7 days (rolling window ending today).
 * Queries code_sessions and cowork_sessions independently, then merges by date
 * to avoid JOIN pitfalls between unrelated tables.
 */
export function queryWeeklyActivity(db: Database.Database): DailyActivity[] {
  const today = localDateStr(); // YYYY-MM-DD, local timezone

  const codeDays = db.prepare<[string, string], { date: string; cnt: number; cost: number | null }>(`
    SELECT DATE(started_at, 'localtime') as date, COUNT(*) as cnt, SUM(cost_usd) as cost
    FROM code_sessions
    WHERE DATE(started_at, 'localtime') >= DATE(?, '-6 days')
      AND DATE(started_at, 'localtime') <= DATE(?)
    GROUP BY DATE(started_at, 'localtime')
  `).all(today, today);

  const coworkDays = db.prepare<[string, string], { date: string; cnt: number; turns: number | null }>(`
    SELECT DATE(started_at, 'localtime') as date, COUNT(*) as cnt, SUM(turn_count) as turns
    FROM cowork_sessions
    WHERE DATE(started_at, 'localtime') >= DATE(?, '-6 days')
      AND DATE(started_at, 'localtime') <= DATE(?)
    GROUP BY DATE(started_at, 'localtime')
  `).all(today, today);

  // Build a map for all 7 days, filling gaps with zeros
  const codeMap = new Map(codeDays.map(r => [r.date, r]));
  const coworkMap = new Map(coworkDays.map(r => [r.date, r]));

  const result: DailyActivity[] = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const dateStr = localDateStr(d);
    const code = codeMap.get(dateStr);
    const cowork = coworkMap.get(dateStr);
    result.push({
      date: dateStr,
      codeCount: code?.cnt ?? 0,
      coworkCount: cowork?.cnt ?? 0,
      codeCost: code?.cost ?? 0,
      coworkTurns: cowork?.turns ?? 0,
    });
  }
  return result;
}

/**
 * Returns daily heatmap data for the last `days` days (default 365),
 * with cowork session counts and code token breakdowns.
 * Used by the Usage Heatmap view (CGUI-23).
 */
export function queryHeatmapData(
  db: Database.Database,
  days: number = 365
): HeatmapDay[] {
  const today = localDateStr();
  const daysBack = `'-${days - 1} days'`;

  const codeDays = db.prepare<[string, string], {
    date: string; cnt: number;
    input_tok: number | null; output_tok: number | null;
    cache_read_tok: number | null; cache_create_tok: number | null;
  }>(`
    SELECT DATE(started_at, 'localtime') as date, COUNT(*) as cnt,
           SUM(COALESCE(input_tokens, 0)) as input_tok,
           SUM(COALESCE(output_tokens, 0)) as output_tok,
           SUM(COALESCE(cache_read_tokens, 0)) as cache_read_tok,
           SUM(COALESCE(cache_creation_tokens, 0)) as cache_create_tok
    FROM code_sessions
    WHERE DATE(started_at, 'localtime') >= DATE(?, ${daysBack})
      AND DATE(started_at, 'localtime') <= DATE(?)
    GROUP BY DATE(started_at, 'localtime')
  `).all(today, today);

  const coworkDays = db.prepare<[string, string], { date: string; cnt: number }>(`
    SELECT DATE(started_at, 'localtime') as date, COUNT(*) as cnt
    FROM cowork_sessions
    WHERE DATE(started_at, 'localtime') >= DATE(?, ${daysBack})
      AND DATE(started_at, 'localtime') <= DATE(?)
    GROUP BY DATE(started_at, 'localtime')
  `).all(today, today);

  const codeMap = new Map(codeDays.map(r => [r.date, r]));
  const coworkMap = new Map(coworkDays.map(r => [r.date, r]));

  const result: HeatmapDay[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const dateStr = localDateStr(d);
    const code = codeMap.get(dateStr);
    const cowork = coworkMap.get(dateStr);
    result.push({
      date: dateStr,
      coworkCount: cowork?.cnt ?? 0,
      codeCount: code?.cnt ?? 0,
      inputTokens: code?.input_tok ?? 0,
      outputTokens: code?.output_tok ?? 0,
      cacheReadTokens: code?.cache_read_tok ?? 0,
      cacheCreationTokens: code?.cache_create_tok ?? 0,
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Cache Efficiency
// ---------------------------------------------------------------------------

/**
 * Returns per-project cache efficiency ratios for the last `days` days.
 *
 * - efficiencyPct: cache_read / (cache_read + input) — how much of the input
 *   context was served from cache.
 * - reuseRatio: cache_read / cache_write — how many times each cached byte
 *   was reused (higher = better ROI on cache writes).
 * - estimatedSavingsUsd: cost saved by reading from cache instead of paying
 *   the full input rate. Computed per-session using model-specific pricing,
 *   then summed per project.
 *
 * Top 10 projects by reuse ratio.
 */
export function queryCacheEfficiency(
  db: Database.Database,
  days: number = 30
): CacheEfficiencyData[] {
  const today = localDateStr();
  const daysBack = `'-${days - 1} days'`;

  // Aggregate token totals per project
  const rows = db.prepare<[string, string], {
    project_path: string | null;
    cache_read: number;
    cache_write: number;
    input: number;
    cnt: number;
  }>(`
    SELECT project_path,
           SUM(COALESCE(cache_read_tokens, 0)) as cache_read,
           SUM(COALESCE(cache_creation_tokens, 0)) as cache_write,
           SUM(COALESCE(input_tokens, 0)) as input,
           COUNT(*) as cnt
    FROM code_sessions
    WHERE DATE(started_at, 'localtime') >= DATE(?, ${daysBack})
      AND DATE(started_at, 'localtime') <= DATE(?)
    GROUP BY project_path
    HAVING (cache_read + input) > 0
    ORDER BY CASE WHEN cache_write > 0
               THEN CAST(cache_read AS REAL) / cache_write
               ELSE 0 END DESC
  `).all(today, today);

  // Savings = cache_read_tokens × (inputRate − cacheReadRate) per model.
  // Rates come from PRICING_TABLE via calculateCacheSavings (CGUI-109) —
  // the previous SQL CASE expression hardcoded three models and silently
  // priced every other one (Fable 5.1's 0.025× cache reads included) at the
  // Sonnet 4.6 rate. Grouping by (project, model) keeps the JS side to one
  // multiply per distinct pair.
  const savingsRows = db.prepare<[string, string], {
    project_path: string | null;
    model: string | null;
    cache_read: number;
  }>(`
    SELECT project_path, model,
           SUM(COALESCE(cache_read_tokens, 0)) as cache_read
    FROM code_sessions
    WHERE DATE(started_at, 'localtime') >= DATE(?, ${daysBack})
      AND DATE(started_at, 'localtime') <= DATE(?)
    GROUP BY project_path, model
  `).all(today, today);

  const savingsMap = new Map<string | null, number>();
  for (const r of savingsRows) {
    if (r.cache_read <= 0) continue;
    // Unknown (or NULL) model → zero savings, never another model's rate.
    const saved = r.model ? calculateCacheSavings(r.model, r.cache_read) : null;
    savingsMap.set(r.project_path, (savingsMap.get(r.project_path) ?? 0) + (saved ?? 0));
  }

  return rows.map(r => {
    const denominator = r.cache_read + r.input;
    return {
      project: formatProjectPath(r.project_path),
      efficiencyPct: Math.round((r.cache_read / denominator) * 10000) / 100,
      reuseRatio: r.cache_write > 0
        ? Math.round((r.cache_read / r.cache_write) * 100) / 100
        : 0,
      cacheReadTokens: r.cache_read,
      cacheWriteTokens: r.cache_write,
      inputTokens: r.input,
      estimatedSavingsUsd: Math.round((savingsMap.get(r.project_path) ?? 0) * 100) / 100,
      sessionCount: r.cnt,
    };
  });
}

function formatProjectPath(p: string | null): string {
  if (!p) return '(unknown)';
  const parts = p.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length <= 2 ? parts.join('/') : parts.slice(-2).join('/');
}

// ---------------------------------------------------------------------------
// Turn Duration Trend
// ---------------------------------------------------------------------------

/**
 * Returns daily average Cowork turn duration for the last `days` days.
 * Only includes completed turns (ended_at != '' and duration_seconds > 0).
 * Days with no turns are included with zero values so the chart has no gaps.
 */
export function queryTurnDurationTrend(
  db: Database.Database,
  days: number = 30
): TurnDurationDay[] {
  const today = localDateStr();
  const daysBack = `'-${days - 1} days'`;

  const rows = db.prepare<[string, string], {
    date: string;
    avg_dur: number;
    cnt: number;
  }>(`
    SELECT DATE(started_at, 'localtime') as date,
           AVG(duration_seconds) as avg_dur,
           COUNT(*) as cnt
    FROM cowork_turns
    WHERE ended_at != ''
      AND duration_seconds > 0
      AND DATE(started_at, 'localtime') >= DATE(?, ${daysBack})
      AND DATE(started_at, 'localtime') <= DATE(?)
    GROUP BY DATE(started_at, 'localtime')
    ORDER BY date ASC
  `).all(today, today);

  const dataMap = new Map(rows.map(r => [r.date, r]));

  const result: TurnDurationDay[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const dateStr = localDateStr(d);
    const row = dataMap.get(dateStr);
    result.push({
      date: dateStr,
      avgDurationSeconds: row ? Math.round(row.avg_dur) : 0,
      turnCount: row?.cnt ?? 0,
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Daily Costs
// ---------------------------------------------------------------------------

/**
 * Returns daily cost totals for the last `days` days from code_sessions.
 * Fetches `days + 7` extra days so the caller can compute a "prior 7d"
 * comparison window. Days with no sessions are filled with zero.
 */
export function queryDailyCosts(
  db: Database.Database,
  days: number = 30
): DailyCostData[] {
  const totalDays = days + 7; // extra week for prior-period comparison
  const today = localDateStr();
  const daysBack = `'-${totalDays - 1} days'`;

  // Session counts stay keyed by start day (a session "belongs" to the day it
  // started); cost comes from hourly buckets (CGUI-87) so a multi-day session
  // spreads its spend over the days it was actually used instead of dumping
  // its lifetime total on the start day.
  const countRows = db.prepare<[string, string], {
    date: string;
    cnt: number;
  }>(`
    SELECT DATE(started_at, 'localtime') as date,
           COUNT(*) as cnt
    FROM code_sessions
    WHERE DATE(started_at, 'localtime') >= DATE(?, ${daysBack})
      AND DATE(started_at, 'localtime') <= DATE(?)
    GROUP BY DATE(started_at, 'localtime')
  `).all(today, today);

  const hourCostRows = db.prepare<[string, string], {
    date: string;
    cost: number;
  }>(`
    SELECT DATE(hour_start, 'localtime') as date,
           SUM(COALESCE(cost_usd, 0)) as cost
    FROM code_session_hours
    WHERE DATE(hour_start, 'localtime') >= DATE(?, ${daysBack})
      AND DATE(hour_start, 'localtime') <= DATE(?)
    GROUP BY DATE(hour_start, 'localtime')
  `).all(today, today);

  // Legacy fallback, same rationale as queryTodaySummary: sessions without
  // hourly rows keep whole-cost-on-start-day attribution until a rescan
  // provides better data.
  const legacyCostRows = db.prepare<[string, string], {
    date: string;
    cost: number;
  }>(`
    SELECT DATE(started_at, 'localtime') as date,
           SUM(COALESCE(cost_usd, 0)) as cost
    FROM code_sessions
    WHERE session_id NOT IN (SELECT DISTINCT session_id FROM code_session_hours)
      AND DATE(started_at, 'localtime') >= DATE(?, ${daysBack})
      AND DATE(started_at, 'localtime') <= DATE(?)
    GROUP BY DATE(started_at, 'localtime')
  `).all(today, today);

  const countMap = new Map(countRows.map(r => [r.date, r.cnt]));
  const costMap = new Map<string, number>();
  for (const r of [...hourCostRows, ...legacyCostRows]) {
    costMap.set(r.date, (costMap.get(r.date) ?? 0) + r.cost);
  }

  const result: DailyCostData[] = [];
  for (let i = totalDays - 1; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const dateStr = localDateStr(d);
    const cost = costMap.get(dateStr);
    result.push({
      date: dateStr,
      costUsd: cost != null ? Math.round(cost * 10000) / 10000 : 0,
      sessionCount: countMap.get(dateStr) ?? 0,
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Session Density
// ---------------------------------------------------------------------------

/**
 * Returns daily session density (sessions per active hour) for the last
 * `days` days. Active hours = time span between first and last session
 * start on that day (across both code and cowork). Days with < 1 hour
 * of span get density = sessionCount (assume 1 hour minimum).
 */
export function querySessionDensity(
  db: Database.Database,
  days: number = 30
): SessionDensityDay[] {
  const today = localDateStr();
  const daysBack = `'-${days - 1} days'`;

  // Combine code and cowork session timestamps, then compute span per day
  const rows = db.prepare<[string, string, string, string], {
    date: string;
    cnt: number;
    earliest: string;
    latest: string;
  }>(`
    SELECT date, COUNT(*) as cnt, MIN(started_at) as earliest, MAX(started_at) as latest
    FROM (
      SELECT DATE(started_at, 'localtime') as date, started_at FROM code_sessions
      WHERE DATE(started_at, 'localtime') >= DATE(?, ${daysBack}) AND DATE(started_at, 'localtime') <= DATE(?)
      UNION ALL
      SELECT DATE(started_at, 'localtime') as date, started_at FROM cowork_sessions
      WHERE DATE(started_at, 'localtime') >= DATE(?, ${daysBack}) AND DATE(started_at, 'localtime') <= DATE(?)
    )
    GROUP BY date
    ORDER BY date ASC
  `).all(today, today, today, today);

  const dataMap = new Map(rows.map(r => {
    const spanMs = new Date(r.latest).getTime() - new Date(r.earliest).getTime();
    const activeHours = Math.max(1, spanMs / (1000 * 60 * 60));
    return [r.date, {
      sessionCount: r.cnt,
      activeHours: Math.round(activeHours * 100) / 100,
      density: Math.round((r.cnt / activeHours) * 100) / 100,
    }];
  }));

  const result: SessionDensityDay[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const dateStr = localDateStr(d);
    const row = dataMap.get(dateStr);
    result.push({
      date: dateStr,
      sessionCount: row?.sessionCount ?? 0,
      activeHours: row?.activeHours ?? 0,
      density: row?.density ?? 0,
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Model Mix
// ---------------------------------------------------------------------------

/**
 * Returns daily model usage breakdown for code sessions over the last
 * `days` days. Each day has dynamic keys for each model name with the
 * session count as the value. Also returns the distinct model list so
 * the renderer knows which series to render.
 */
export function queryModelMix(
  db: Database.Database,
  days: number = 30
): { days: ModelMixDay[]; models: string[] } {
  const today = localDateStr();
  const daysBack = `'-${days - 1} days'`;

  const rows = db.prepare<[string, string], {
    date: string;
    model: string | null;
    cnt: number;
  }>(`
    SELECT DATE(started_at, 'localtime') as date,
           COALESCE(model, 'unknown') as model,
           COUNT(*) as cnt
    FROM code_sessions
    WHERE DATE(started_at, 'localtime') >= DATE(?, ${daysBack})
      AND DATE(started_at, 'localtime') <= DATE(?)
    GROUP BY DATE(started_at, 'localtime'), model
    ORDER BY date ASC
  `).all(today, today);

  // Collect all distinct models
  const modelSet = new Set<string>();
  const dayMap = new Map<string, Record<string, number>>();

  for (const r of rows) {
    modelSet.add(r.model ?? 'unknown');
    const entry = dayMap.get(r.date) ?? {};
    entry[r.model ?? 'unknown'] = r.cnt;
    dayMap.set(r.date, entry);
  }

  const models = Array.from(modelSet).sort();

  // Fill all days, zero-fill missing models
  const result: ModelMixDay[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const dateStr = localDateStr(d);
    const entry = dayMap.get(dateStr) ?? {};
    const day: ModelMixDay = { date: dateStr };
    for (const m of models) {
      day[m] = entry[m] ?? 0;
    }
    result.push(day);
  }

  return { days: result, models };
}

// ---------------------------------------------------------------------------
// Project Timeline
// ---------------------------------------------------------------------------

/**
 * Returns per-project active dates for the last `days` days.
 * Each project gets a list of dates it had at least one code session.
 * Also returns the full date range array for the renderer to lay out columns.
 * Sorted by session count descending. Pagination handled by renderer.
 */
export function queryProjectTimeline(
  db: Database.Database,
  days: number = 30
): { rows: ProjectTimelineRow[]; dateRange: string[] } {
  const today = localDateStr();
  const daysBack = `'-${days - 1} days'`;

  const rows = db.prepare<[string, string], {
    project_path: string | null;
    date: string;
  }>(`
    SELECT project_path, DATE(started_at, 'localtime') as date
    FROM code_sessions
    WHERE DATE(started_at, 'localtime') >= DATE(?, ${daysBack})
      AND DATE(started_at, 'localtime') <= DATE(?)
    GROUP BY project_path, DATE(started_at, 'localtime')
    ORDER BY project_path, date
  `).all(today, today);

  // Group by project
  const projectMap = new Map<string, Set<string>>();
  const countMap = new Map<string, number>();
  for (const r of rows) {
    const key = formatProjectPath(r.project_path);
    if (!projectMap.has(key)) projectMap.set(key, new Set());
    projectMap.get(key)!.add(r.date);
    countMap.set(key, (countMap.get(key) ?? 0) + 1);
  }

  // Sort by session count descending
  const sorted = Array.from(projectMap.entries())
    .sort((a, b) => (countMap.get(b[0]) ?? 0) - (countMap.get(a[0]) ?? 0));

  const projectRows: ProjectTimelineRow[] = sorted.map(([project, dates]) => ({
    project,
    activeDates: Array.from(dates).sort(),
  }));

  // Full date range
  const dateRange: string[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    dateRange.push(localDateStr(d));
  }

  return { rows: projectRows, dateRange };
}

// ---------------------------------------------------------------------------
// Usage Patterns
// ---------------------------------------------------------------------------

/**
 * Computes usage pattern statistics for the last `days` days.
 * Combines code and cowork sessions for hourly/daily distribution,
 * streaks, and averages.
 */
export function queryUsagePatterns(
  db: Database.Database,
  days: number = 30
): UsagePatternsData {
  const today = localDateStr();
  const daysBack = `'-${days - 1} days'`;

  // All session timestamps and costs within range. `day` is the LOCAL
  // calendar day (CGUI-110): the streak/active-day scaffold below is keyed on
  // localDateStr(), so the active set must be too — a UTC slice of started_at
  // put evening sessions on the next day and broke streaks on days that had
  // activity (the CGUI-52 bug class).
  const sessions = db.prepare<[string, string, string, string], {
    started_at: string;
    day: string;
    cost: number;
  }>(`
    SELECT started_at, DATE(started_at, 'localtime') as day, COALESCE(cost_usd, 0) as cost FROM code_sessions
    WHERE DATE(started_at, 'localtime') >= DATE(?, ${daysBack}) AND DATE(started_at, 'localtime') <= DATE(?)
    UNION ALL
    SELECT started_at, DATE(started_at, 'localtime') as day, 0 as cost FROM cowork_sessions
    WHERE DATE(started_at, 'localtime') >= DATE(?, ${daysBack}) AND DATE(started_at, 'localtime') <= DATE(?)
  `).all(today, today, today, today);

  // Hourly distribution (0-23)
  const hourly = new Array(24).fill(0);
  // Daily distribution (0=Sun..6=Sat)
  const daily = new Array(7).fill(0);
  // Dates with activity
  const activeDateSet = new Set<string>();
  let totalCost = 0;

  for (const s of sessions) {
    const d = new Date(s.started_at);
    hourly[d.getHours()]++;
    daily[d.getDay()]++;
    activeDateSet.add(s.day);
    totalCost += s.cost;
  }

  const totalSessions = sessions.length;
  const totalActiveDays = activeDateSet.size;

  // Peak hour and day
  const peakHour = hourly.indexOf(Math.max(...hourly));
  const peakDay = daily.indexOf(Math.max(...daily));

  // Averages
  const avgSessionsPerDay = totalActiveDays > 0
    ? Math.round((totalSessions / totalActiveDays) * 10) / 10
    : 0;
  const avgCostPerDay = totalActiveDays > 0
    ? Math.round((totalCost / totalActiveDays) * 100) / 100
    : 0;

  // Streaks — consecutive calendar days with sessions
  const activeDates = Array.from(activeDateSet).sort();
  let currentStreak = 0;
  let longestStreak = 0;
  let streak = 0;

  // Build full date list and check consecutiveness
  const allDates: string[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    allDates.push(localDateStr(d));
  }

  for (const dateStr of allDates) {
    if (activeDateSet.has(dateStr)) {
      streak++;
      longestStreak = Math.max(longestStreak, streak);
    } else {
      streak = 0;
    }
  }

  // Current streak: count backwards from today (or yesterday if today has no data yet)
  currentStreak = 0;
  for (let i = allDates.length - 1; i >= 0; i--) {
    if (activeDateSet.has(allDates[i])) {
      currentStreak++;
    } else {
      break;
    }
  }

  return {
    hourlyDistribution: hourly,
    dailyDistribution: daily,
    peakHour,
    peakDay,
    currentStreak,
    longestStreak,
    avgSessionsPerDay,
    avgCostPerDay,
    totalSessions,
    totalActiveDays,
  };
}

// ---------------------------------------------------------------------------
// Table counts
// ---------------------------------------------------------------------------

/**
 * Returns row counts for each data table (for Settings > Data display).
 */
/** Bookkeeping, not user data — never shown in the Settings row counts. */
const INTERNAL_TABLES = new Set(['meta']);

/**
 * Every user-data table in the schema, discovered from sqlite_master rather
 * than hardcoded. The old fixed lists silently omitted usage_snapshots and
 * code_session_hours (CGUI-70 for the Data tab counts, CGUI-111 for Clear
 * Database), and every future table would have been invisible/unclearable
 * until someone remembered to add it by hand. Table names come from the
 * schema, not user input, so interpolating them into SQL is safe.
 */
export function listDataTables(db: Database.Database): string[] {
  return (db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    .all() as { name: string }[])
    .map(r => r.name)
    .filter(name => !INTERNAL_TABLES.has(name));
}

/**
 * Empties every user-data table (Settings → Data → Clear Database). The meta
 * table (schema_version, watcher offsets) is left alone. Foreign-key checks
 * are deferred to commit so the alphabetical sqlite_master order works
 * regardless of parent/child relationships (cowork_sessions sorts before
 * cowork_turns).
 */
export function clearAllData(db: Database.Database): string[] {
  const tables = listDataTables(db);
  db.transaction(() => {
    // Only meaningful inside a transaction; resets automatically at commit.
    db.pragma('defer_foreign_keys = ON');
    for (const table of tables) {
      db.exec(`DELETE FROM "${table}"`);
    }
  })();
  return tables;
}

export function queryTableCounts(db: Database.Database): Record<string, number> {
  const tables = listDataTables(db);

  const counts: Record<string, number> = {};
  for (const table of tables) {
    // Table names come from sqlite_master, not user input, so the
    // interpolation here can't carry anything the schema didn't already name.
    const row = db.prepare(`SELECT COUNT(*) as cnt FROM "${table}"`).get() as { cnt: number };
    counts[table] = row.cnt;
  }
  return counts;
}

/**
 * Returns database path, total file size, and oldest record per table.
 */
export function queryDatabaseStats(db: Database.Database): DatabaseStats {
  const dbPath = getDatabasePath();

  // Sum sizes of .db, .db-wal, .db-shm
  let sizeBytes = 0;
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      sizeBytes += fs.statSync(dbPath + suffix).size;
    } catch { /* file may not exist */ }
  }

  // Stays explicit: unlike the row counts, each table needs its own date
  // column named, so there's nothing to discover. Tables absent here simply
  // have no "oldest record" to show.
  const dateColumns: Record<string, string> = {
    app_sessions: 'launched_at',
    code_sessions: 'started_at',
    cowork_sessions: 'started_at',
    cowork_turns: 'started_at',
    chat_conversations: 'created_at',
    app_focus_events: 'focused_at',
    usage_snapshots: 'captured_at',
  };

  const oldestRecords: Record<string, string | null> = {};
  for (const [table, col] of Object.entries(dateColumns)) {
    const row = db.prepare(`SELECT MIN(${col}) as oldest FROM ${table}`).get() as { oldest: string | null };
    oldestRecords[table] = row.oldest;
  }

  // Read the mode rather than hardcoding it: the Settings Data tab used to
  // print a literal "WAL", which would keep claiming WAL even if the pragma
  // failed to apply at startup (CGUI-70).
  const journalRow = db.pragma('journal_mode', { simple: true });
  const journalMode = String(journalRow ?? 'unknown').toUpperCase();

  return { path: dbPath, sizeBytes, oldestRecords, journalMode };
}

// ---------------------------------------------------------------------------
// Cost recalculation
// ---------------------------------------------------------------------------

/**
 * Recomputes cost_usd for every row in code_sessions using the current pricing table.
 * Executes updates in a single transaction.
 * @see §2.4 "Cost recomputation" in architecture doc
 */
export function recalculateAllCosts(db: Database.Database): void {
  // TODO: implement
  // 1. Read all rows from code_sessions (id, model, input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens)
  // 2. For each row, call costCalculator.calculateCost(...)
  // 3. Batch UPDATE in a single transaction
  throw new UnsupportedOperationError('recalculateAllCosts');
}

/**
 * Prices sessions stored with a NULL cost whose model has since been added to
 * the pricing table (CGUI-137), in both code_sessions and code_session_hours.
 *
 * Sessions whose JSONL still exists are repriced exactly by the next scan
 * (every upsert rewrites cost_usd); this covers the ones Claude Code has
 * already cleaned up. Stored rows don't keep the 5m/1h cache-write split, so
 * every cache write is priced at the 5-minute rate, nor which requests ran in
 * fast mode, so those are priced at standard rates — a slight undercount
 * rather than leaving the session out of totals entirely. They don't keep
 * per-request models either (CGUI-144), so the whole session is priced at its
 * first model: a session left unpriced by a subagent's model is only repriced
 * once that model has pricing, and then at the parent's rates.
 *
 * Returns the number of sessions repriced.
 */
export function repriceUnpricedSessions(db: Database.Database): number {
  type Row = {
    model: string;
    input_tokens: number | null;
    output_tokens: number | null;
    cache_creation_tokens: number | null;
    cache_read_tokens: number | null;
  };

  const sessions = db.prepare<[], Row & { session_id: string; unpriced_model: string | null }>(`
    SELECT session_id, model, unpriced_model, input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens
    FROM code_sessions
    WHERE cost_usd IS NULL AND model IS NOT NULL
  `).all().filter((r) =>
    getPricing(r.model) !== null &&
    (r.unpriced_model === null || getPricing(r.unpriced_model) !== null)
  );

  if (sessions.length === 0) return 0;

  const hoursFor = db.prepare<[string], Row & { id: number }>(`
    SELECT h.id, s.model, h.input_tokens, h.output_tokens, h.cache_creation_tokens, h.cache_read_tokens
    FROM code_session_hours h
    JOIN code_sessions s ON s.session_id = h.session_id
    WHERE h.session_id = ? AND h.cost_usd IS NULL
  `);
  const updateSession = db.prepare(
    `UPDATE code_sessions SET cost_usd = ?, unpriced_model = NULL WHERE session_id = ?`
  );
  const updateHour = db.prepare(`UPDATE code_session_hours SET cost_usd = ? WHERE id = ?`);

  const price = (r: Row) => recalculateCost(
    r.model, r.input_tokens, r.output_tokens, r.cache_creation_tokens, r.cache_read_tokens
  );

  db.transaction(() => {
    for (const s of sessions) {
      updateSession.run(price(s), s.session_id);
      for (const h of hoursFor.all(s.session_id)) updateHour.run(price(h), h.id);
    }
  })();

  return sessions.length;
}

/**
 * Models that have Code sessions but no pricing entry (CGUI-137). Their
 * sessions are stored with a NULL cost and drop out of every total, so the
 * renderer surfaces them instead of letting spend under-report silently.
 * Names unpriced_model when set (CGUI-144: a subagent's model left the
 * session unpriced), else the session's own model (pre-v9 rows included).
 */
export function queryUnpricedModels(db: Database.Database): UnpricedModel[] {
  const rows = db.prepare<[], { model: string; sessionCount: number }>(`
    SELECT COALESCE(unpriced_model, model) AS model, COUNT(*) AS sessionCount
    FROM code_sessions
    WHERE cost_usd IS NULL AND COALESCE(unpriced_model, model) IS NOT NULL
    GROUP BY COALESCE(unpriced_model, model)
    ORDER BY sessionCount DESC
  `).all();
  return rows.filter((r) => getPricing(r.model) === null);
}

// ---------------------------------------------------------------------------
// Sync helpers
// ---------------------------------------------------------------------------

/**
 * Counts unsynced rows per table for the SyncStatus response.
 */
export function queryUnsyncedCounts(db: Database.Database): {
  app_sessions: number;
  cowork_sessions: number;
  cowork_turns: number;
  code_sessions: number;
  chat_conversations: number;
} {
  // TODO: implement — SELECT COUNT(*) FROM <table> WHERE synced_to_influx = 0 for each table
  throw new UnsupportedOperationError('queryUnsyncedCounts');
}

// ---------------------------------------------------------------------------
// Chat History
// ---------------------------------------------------------------------------

/**
 * Returns conversation counts grouped by week or month.
 * Week periods start on Monday (ISO week). Month periods are first of month.
 */
export function queryChatConversationCounts(
  db: Database.Database,
  groupBy: 'week' | 'month'
): ChatConversationCount[] {
  const dateTrunc =
    groupBy === 'week'
      ? "date(created_at, 'localtime', 'weekday 1', '-7 days')"
      : "date(created_at, 'localtime', 'start of month')";

  const stmt = db.prepare(`
    SELECT ${dateTrunc} AS period, COUNT(*) AS count
    FROM chat_conversations
    WHERE created_at IS NOT NULL
    GROUP BY period
    ORDER BY period ASC
  `);

  return stmt.all() as ChatConversationCount[];
}

/**
 * Returns aggregate stats across all imported chat data.
 */
export function queryChatStats(db: Database.Database): ChatStats {
  const conv = db.prepare(`
    SELECT COUNT(*) AS total, COALESCE(AVG(message_count), 0) AS avg_msgs
    FROM chat_conversations
  `).get() as { total: number; avg_msgs: number };

  const proj = db.prepare(`
    SELECT COUNT(*) AS total FROM chat_projects
  `).get() as { total: number };

  const mem = db.prepare(`
    SELECT COALESCE(SUM(content_length), 0) AS total_bytes FROM chat_memories
  `).get() as { total_bytes: number };

  return {
    totalConversations: conv.total,
    totalProjects: proj.total,
    avgMessagesPerConversation: Math.round(conv.avg_msgs * 10) / 10,
    totalMemoryBytes: mem.total_bytes,
  };
}

/**
 * Returns all imported projects with lifespan in days.
 */
export function queryChatProjects(db: Database.Database): ChatProject[] {
  const stmt = db.prepare(`
    SELECT project_id, name, description, is_private, doc_count, created_at, updated_at,
           MAX(1, CAST(ROUND(julianday(updated_at) - julianday(created_at)) AS INTEGER)) AS lifespan_days
    FROM chat_projects
    ORDER BY updated_at DESC
  `);
  return stmt.all() as ChatProject[];
}

/**
 * Returns all memory entries with project name joined where applicable.
 */
export function queryChatMemories(db: Database.Database): ChatMemoryEntry[] {
  const stmt = db.prepare(`
    SELECT m.type,
           CASE WHEN m.project_id = '' THEN NULL ELSE m.project_id END AS project_id,
           p.name AS project_name,
           m.content_length
    FROM chat_memories m
    LEFT JOIN chat_projects p ON m.project_id != '' AND m.project_id = p.project_id
    ORDER BY m.content_length DESC
  `);
  return stmt.all() as ChatMemoryEntry[];
}

/**
 * Returns daily conversation counts for heatmap display.
 */
export function queryChatConversationHeatmap(
  db: Database.Database,
  days: number
): ChatDayCount[] {
  const stmt = db.prepare(`
    SELECT date(created_at, 'localtime') AS date, COUNT(*) AS count
    FROM chat_conversations
    WHERE date(created_at, 'localtime') >= date('now', 'localtime', '-' || ? || ' days')
    GROUP BY date(created_at, 'localtime')
    ORDER BY date ASC
  `);
  return stmt.all(days) as ChatDayCount[];
}

/**
 * Returns daily project activity counts for heatmap display.
 * Counts projects whose updated_at falls on each day.
 */
export function queryChatProjectHeatmap(
  db: Database.Database,
  days: number
): ChatDayCount[] {
  const stmt = db.prepare(`
    SELECT date(updated_at, 'localtime') AS date, COUNT(*) AS count
    FROM chat_projects
    WHERE date(updated_at, 'localtime') >= date('now', 'localtime', '-' || ? || ' days')
    GROUP BY date(updated_at, 'localtime')
    ORDER BY date ASC
  `);
  return stmt.all(days) as ChatDayCount[];
}

// ---------------------------------------------------------------------------
// Project Aggregates
// ---------------------------------------------------------------------------

/**
 * Project-key expression (CGUI-89): the key decides which sessions roll up
 * into one project row. Case semantics follow the *path's* origin, not the
 * host platform, because a DB can hold both (CGUI-49 bundles imported from a
 * Windows machine carry `C:\...` paths): POSIX absolute paths (leading `/`)
 * key exactly, so case-distinct Linux directories stay distinct projects;
 * anything else (drive-letter, UNC) is case-folded as before, since Windows
 * filesystems are case-insensitive.
 */
export function projectKeySql(col: string): string {
  return `CASE WHEN ${col} LIKE '/%' THEN ${col} ELSE LOWER(${col}) END`;
}

/**
 * Returns per-project aggregates combining code_sessions and cowork_sessions
 * by project_path (case-insensitive for Windows-style paths, exact for POSIX
 * paths — see projectKeySql). Includes cost, token totals, session counts,
 * date range, active days, and model breakdown.
 */
export function queryProjectAggregates(
  db: Database.Database,
  days: number
): ProjectAggregate[] {
  const today = localDateStr();
  const daysBack = `'-${days - 1} days'`;

  // Code session aggregates per project key (see projectKeySql)
  const codeRows = db.prepare<[string, string], {
    project_key: string;
    project_path: string;
    total_cost: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    session_count: number;
    first_seen: string;
    last_active: string;
    active_days: number;
  }>(`
    SELECT ${projectKeySql('project_path')} AS project_key,
           project_path,
           SUM(COALESCE(cost_usd, 0)) AS total_cost,
           SUM(COALESCE(input_tokens, 0)) AS input_tokens,
           SUM(COALESCE(output_tokens, 0)) AS output_tokens,
           SUM(COALESCE(cache_read_tokens, 0)) AS cache_read_tokens,
           SUM(COALESCE(cache_creation_tokens, 0)) AS cache_write_tokens,
           COUNT(*) AS session_count,
           MIN(started_at) AS first_seen,
           MAX(COALESCE(ended_at, started_at)) AS last_active,
           COUNT(DISTINCT DATE(started_at, 'localtime')) AS active_days
    FROM code_sessions
    WHERE project_path IS NOT NULL
      AND DATE(started_at, 'localtime') >= DATE(?, ${daysBack})
      AND DATE(started_at, 'localtime') <= DATE(?)
    GROUP BY project_key
  `).all(today, today);

  // Cowork session aggregates per project key (see projectKeySql)
  const coworkRows = db.prepare<[string, string], {
    project_key: string;
    project_path: string;
    session_count: number;
    turn_count: number;
    first_seen: string;
    last_active: string;
    active_days: number;
  }>(`
    SELECT ${projectKeySql('cs.project_path')} AS project_key,
           cs.project_path AS project_path,
           COUNT(DISTINCT cs.session_id) AS session_count,
           COUNT(ct.id) AS turn_count,
           MIN(cs.started_at) AS first_seen,
           MAX(COALESCE(cs.ended_at, cs.started_at)) AS last_active,
           COUNT(DISTINCT DATE(cs.started_at, 'localtime')) AS active_days
    FROM cowork_sessions cs
    LEFT JOIN cowork_turns ct ON ct.session_id = cs.session_id
    WHERE cs.project_path IS NOT NULL
      AND DATE(cs.started_at, 'localtime') >= DATE(?, ${daysBack})
      AND DATE(cs.started_at, 'localtime') <= DATE(?)
    GROUP BY project_key
  `).all(today, today);

  // Model breakdown per project from code_sessions
  const modelRows = db.prepare<[string, string], {
    project_key: string;
    model: string;
    cnt: number;
  }>(`
    SELECT ${projectKeySql('project_path')} AS project_key,
           COALESCE(model, 'unknown') AS model,
           COUNT(*) AS cnt
    FROM code_sessions
    WHERE project_path IS NOT NULL
      AND DATE(started_at, 'localtime') >= DATE(?, ${daysBack})
      AND DATE(started_at, 'localtime') <= DATE(?)
    GROUP BY project_key, model
  `).all(today, today);

  const modelMap = new Map<string, Record<string, number>>();
  for (const r of modelRows) {
    if (!modelMap.has(r.project_key)) modelMap.set(r.project_key, {});
    modelMap.get(r.project_key)![r.model] = r.cnt;
  }

  const coworkMap = new Map(coworkRows.map(r => [r.project_key, r]));

  // Merge code + cowork data
  const projectKeys = new Set<string>();
  const codeMap = new Map(codeRows.map(r => { projectKeys.add(r.project_key); return [r.project_key, r]; }));
  for (const r of coworkRows) projectKeys.add(r.project_key);

  const results: ProjectAggregate[] = [];
  for (const key of projectKeys) {
    const code = codeMap.get(key);
    const cowork = coworkMap.get(key);

    const projectPath = code?.project_path ?? cowork?.project_path ?? key;
    const firstSeen = [code?.first_seen, cowork?.first_seen].filter(Boolean).sort()[0] ?? '';
    const lastActive = [code?.last_active, cowork?.last_active].filter(Boolean).sort().reverse()[0] ?? '';

    results.push({
      projectPath,
      displayName: formatProjectPath(projectPath),
      totalCostUsd: Math.round((code?.total_cost ?? 0) * 10000) / 10000,
      inputTokens: code?.input_tokens ?? 0,
      outputTokens: code?.output_tokens ?? 0,
      cacheReadTokens: code?.cache_read_tokens ?? 0,
      cacheWriteTokens: code?.cache_write_tokens ?? 0,
      codeSessionCount: code?.session_count ?? 0,
      coworkSessionCount: cowork?.session_count ?? 0,
      coworkTurnCount: cowork?.turn_count ?? 0,
      firstSeenAt: firstSeen,
      lastActiveAt: lastActive,
      activeDays: Math.max(code?.active_days ?? 0, cowork?.active_days ?? 0),
      models: modelMap.get(key) ?? {},
    });
  }

  results.sort((a, b) => (b.lastActiveAt > a.lastActiveAt ? 1 : -1));
  return results;
}

// ---------------------------------------------------------------------------
// Usage Snapshots
// ---------------------------------------------------------------------------

interface UsageSnapshotRow {
  id: number;
  captured_at: string;
  five_hour_pct: number;
  seven_day_pct: number;
  five_hour_resets_at: string | null;
  seven_day_resets_at: string | null;
}

export function insertUsageSnapshot(
  db: Database.Database,
  snapshot: Omit<UsageSnapshot, 'id'> & { source_file?: string; expires_at?: number }
): void {
  db.prepare(`
    INSERT INTO usage_snapshots (captured_at, five_hour_pct, seven_day_pct, five_hour_resets_at, seven_day_resets_at, source_file, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    snapshot.captured_at,
    snapshot.five_hour_pct,
    snapshot.seven_day_pct,
    snapshot.five_hour_resets_at,
    snapshot.seven_day_resets_at,
    snapshot.source_file ?? null,
    snapshot.expires_at ?? null
  );
}

export function queryLatestUsageSnapshot(db: Database.Database): UsageSnapshot | null {
  const row = db.prepare<[], UsageSnapshotRow>(`
    SELECT id, captured_at, five_hour_pct, seven_day_pct, five_hour_resets_at, seven_day_resets_at
    FROM usage_snapshots
    ORDER BY captured_at DESC
    LIMIT 1
  `).get();
  return row ?? null;
}

export function queryUsageSnapshots(db: Database.Database, hours: number): UsageSnapshot[] {
  return db.prepare<[string], UsageSnapshotRow>(`
    SELECT id, captured_at, five_hour_pct, seven_day_pct, five_hour_resets_at, seven_day_resets_at
    FROM usage_snapshots
    WHERE captured_at >= datetime('now', '-' || ? || ' hours')
    ORDER BY captured_at ASC
  `).all(String(hours)) as UsageSnapshot[];
}

export function queryUsageSnapshotRange(db: Database.Database, range: DateRange): UsageSnapshot[] {
  return db.prepare<[string, string], UsageSnapshotRow>(`
    SELECT id, captured_at, five_hour_pct, seven_day_pct, five_hour_resets_at, seven_day_resets_at
    FROM usage_snapshots
    WHERE captured_at >= ? AND captured_at <= ?
    ORDER BY captured_at ASC
  `).all(range.from, range.to) as UsageSnapshot[];
}

export function pruneOldUsageSnapshots(db: Database.Database, retentionDays: number): number {
  const result = db.prepare(`
    DELETE FROM usage_snapshots
    WHERE captured_at < datetime('now', '-' || ? || ' days')
  `).run(String(retentionDays));
  return result.changes;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

class UnsupportedOperationError extends Error {
  constructor(functionName: string) {
    super(`Not yet implemented: ${functionName}`);
    this.name = 'UnsupportedOperationError';
  }
}
