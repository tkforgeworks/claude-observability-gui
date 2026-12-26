/**
 * JSONL Importer for Claude Code session data.
 * Scans ~/.claude/projects/ recursively, parses JSONL files, aggregates
 * session-level token counts, computes cost, and upserts into SQLite.
 *
 * @see §2.2 of architecture doc for full specification
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import readline from 'readline';
import type Database from 'better-sqlite3';
import type { ImportSummary } from '../../shared/ipc-types';
import { calculateRequestCost, TokenCounts } from './costCalculator';
import { getPricing, ModelPricing } from '../config/pricing';
import { loadSettings } from '../config/configStore';

/**
 * Represents a single parsed record line from a JSONL file.
 * Discriminated by the `type` field.
 */
export interface JsonlRecord {
  type: 'assistant' | 'user' | 'system' | 'progress' | 'file-history-snapshot' | 'last-prompt';
  sessionId?: string;
  timestamp?: string;
  requestId?: string;
  cwd?: string;
  slug?: string;
  version?: string;
  message?: {
    model?: string;
    stop_reason?: string | null;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
      /** 'fast' when the request was served in fast mode (CGUI-151) */
      speed?: string;
      cache_creation?: {
        ephemeral_5m_input_tokens?: number;
        ephemeral_1h_input_tokens?: number;
      };
    };
  };
}

/**
 * Session-level aggregated data ready for SQLite insertion.
 */
export interface AggregatedSession {
  sessionId: string;
  projectPath: string | null;
  model: string | null;
  slug: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  cacheCreation1hTokens: number;
  /**
   * Sum of per-request costs, each at the model named in its own record
   * (CGUI-143/144), or null when any request's model is unpriced or the
   * session has no real model. Never derived from the token totals: a
   * prompt-length-tiered model can only be priced request by request, and a
   * session's subagents can run on other models.
   */
  costUsd: number | null;
  /** First request model with no pricing entry, or null (CGUI-144). */
  unpricedModel: string | null;
  startedAt: string | null;
  endedAt: string | null;
  hours: SessionHourBucket[];
}

/**
 * Hour-granular token aggregate within a session (CGUI-87). hourStart is the
 * request timestamp floored to the UTC hour, so window/day-bucketed queries
 * can attribute usage to when it actually happened instead of dumping a
 * session's lifetime totals on one bucket.
 */
export interface SessionHourBucket {
  hourStart: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  cacheCreation1hTokens: number;
  /** Sum of the bucket's per-request costs; null exactly when the session's is. */
  costUsd: number | null;
}

/**
 * Discovered JSONL files grouped by session ID.
 */
export interface SessionFiles {
  mainFile: string;
  subagentFiles: string[];
}

/**
 * Recursively discovers JSONL files and groups them by session ID.
 *
 * Every JSONL at any depth under {sessionId}/subagents/ belongs to that
 * session — both the flat agent-*.jsonl layout and the workflow layout at
 * subagents/workflows/wf_<id>/agent-*.jsonl (CGUI-138). Nothing under a
 * subagents/ directory is ever a session of its own.
 */
export function discoverSessionFiles(projectsDir: string): Map<string, SessionFiles> {
  const sessions = new Map<string, SessionFiles>();

  const scanDir = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        // Collected by the parent session below — never scanned for sessions
        if (entry.name === 'subagents') continue;

        const subFiles = findJsonlFilesRecursive(path.join(fullPath, 'subagents'));
        if (subFiles.length > 0) {
          const sessionId = entry.name;
          const existing = sessions.get(sessionId);
          if (existing) {
            existing.subagentFiles.push(...subFiles);
          } else {
            // Subagent dir exists but we haven't found the main file yet —
            // it will be added when we encounter the .jsonl in the parent dir
            sessions.set(sessionId, { mainFile: '', subagentFiles: subFiles });
          }
        }
        scanDir(fullPath);
      } else if (entry.name.endsWith('.jsonl')) {
        const sessionId = entry.name.replace('.jsonl', '');
        const existing = sessions.get(sessionId);
        if (existing) {
          existing.mainFile = fullPath;
        } else {
          sessions.set(sessionId, { mainFile: fullPath, subagentFiles: [] });
        }
      }
    }
  };

  scanDir(projectsDir);

  // Remove entries that have no main file (orphaned subagent dirs)
  for (const [id, files] of sessions) {
    if (!files.mainFile) {
      sessions.delete(id);
    }
  }

  return sessions;
}

function findJsonlFilesRecursive(dir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...findJsonlFilesRecursive(fullPath));
    } else if (entry.name.endsWith('.jsonl')) {
      files.push(fullPath);
    }
  }
  return files;
}

export class JsonlImporter {
  private readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
  }

  /**
   * Entry point: scans the Claude Code projects directory for JSONL files,
   * parses and aggregates each session, deduplicates against SQLite, and
   * upserts records.
   */
  async scan(): Promise<ImportSummary> {
    const startTime = Date.now();
    let newRecords = 0;
    let updatedRecords = 0;
    let skippedRecords = 0;
    let errorCount = 0;

    const settings = loadSettings();
    const projectsDir = settings.claudeCodeDataPath ?? path.join(os.homedir(), '.claude', 'projects');

    if (!fs.existsSync(projectsDir)) {
      console.warn(`[jsonlImporter] Projects directory not found: ${projectsDir}`);
      return {
        newRecords: 0,
        updatedRecords: 0,
        skippedRecords: 0,
        errorCount: 1,
        scanDurationMs: Date.now() - startTime,
        scannedAt: new Date().toISOString(),
      };
    }

    // Discover all JSONL files grouped by session
    const sessionGroups = discoverSessionFiles(projectsDir);
    this.removeSubagentSessions(sessionGroups);
    console.log(`[jsonlImporter] Session scan starting - ${new Date(Date.now())}`);
    console.log(`[jsonlImporter] Found ${sessionGroups.size} session(s) to process`);

    const upsert = this.db.prepare(`
      INSERT INTO code_sessions (session_id, project_path, model, slug, input_tokens, output_tokens,
        cache_creation_tokens, cache_read_tokens, cost_usd, unpriced_model, started_at, ended_at)
      VALUES (@sessionId, @projectPath, @model, @slug, @inputTokens, @outputTokens,
        @cacheCreationTokens, @cacheReadTokens, @costUsd, @unpricedModel, @startedAt, @endedAt)
      ON CONFLICT(session_id) DO UPDATE SET
        project_path = excluded.project_path,
        model = excluded.model,
        slug = excluded.slug,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        cache_creation_tokens = excluded.cache_creation_tokens,
        cache_read_tokens = excluded.cache_read_tokens,
        cost_usd = excluded.cost_usd,
        unpriced_model = excluded.unpriced_model,
        started_at = excluded.started_at,
        ended_at = excluded.ended_at,
        synced_to_influx = 0
    `);

    const checkExists = this.db.prepare<[string], { id: number; input_tokens: number | null; output_tokens: number | null }>(
      `SELECT id, input_tokens, output_tokens FROM code_sessions WHERE session_id = ?`
    );

    // Hourly usage buckets (CGUI-87): replaced wholesale per session on every
    // upsert, so a rescan repopulates them from the JSONL ground truth.
    const deleteHours = this.db.prepare<[string], void>(
      `DELETE FROM code_session_hours WHERE session_id = ?`
    );
    const insertHour = this.db.prepare(`
      INSERT INTO code_session_hours (session_id, hour_start, input_tokens, output_tokens,
        cache_creation_tokens, cache_read_tokens, cost_usd)
      VALUES (@sessionId, @hourStart, @inputTokens, @outputTokens,
        @cacheCreationTokens, @cacheReadTokens, @costUsd)
    `);

    const writeSession = this.db.transaction((
      sessionParams: Record<string, unknown>,
      hourParams: Record<string, unknown>[]
    ) => {
      upsert.run(sessionParams);
      deleteHours.run(sessionParams.sessionId as string);
      for (const h of hourParams) insertHour.run(h);
    });

    for (const [sessionId, files] of sessionGroups) {
      try {
        // Parse main file
        const mainRecords = await this.parseFile(files.mainFile);

        // Parse subagent files
        const subagentRecords: JsonlRecord[][] = [];
        for (const subFile of files.subagentFiles) {
          try {
            subagentRecords.push(await this.parseFile(subFile));
          } catch (err) {
            console.error(`[jsonlImporter] Failed to parse subagent file ${subFile}:`, err);
            errorCount++;
          }
        }

        // Aggregate
        const session = this.aggregateSession(sessionId, mainRecords, subagentRecords);
        if (!session) {
          skippedRecords++;
          continue;
        }

        // Costs were priced per request during aggregation (CGUI-143), so
        // session and hour costs both come from the same per-request sums
        const costUsd = session.costUsd;
        const hourRows = session.hours.map(h => {
          return {
            sessionId: session.sessionId,
            hourStart: h.hourStart,
            inputTokens: h.inputTokens,
            outputTokens: h.outputTokens,
            cacheCreationTokens: h.cacheCreationTokens,
            cacheReadTokens: h.cacheReadTokens,
            costUsd: h.costUsd,
          };
        });

        // Check if already exists for counting new vs updated
        const existing = checkExists.get(sessionId);

        writeSession({
          sessionId: session.sessionId,
          projectPath: session.projectPath,
          model: session.model,
          slug: session.slug,
          inputTokens: session.inputTokens,
          outputTokens: session.outputTokens,
          cacheCreationTokens: session.cacheCreationTokens,
          cacheReadTokens: session.cacheReadTokens,
          costUsd,
          unpricedModel: session.unpricedModel,
          startedAt: session.startedAt,
          endedAt: session.endedAt,
        }, hourRows);

        if (existing) {
          if (existing.input_tokens !== session.inputTokens || existing.output_tokens !== session.outputTokens) {
            updatedRecords++;
          } else {
            skippedRecords++;
          }
        } else {
          newRecords++;
        }
      } catch (err) {
        console.error(`[jsonlImporter] Failed to process session ${sessionId}:`, err);
        errorCount++;
      }
    }

    const summary: ImportSummary = {
      newRecords,
      updatedRecords,
      skippedRecords,
      errorCount,
      scanDurationMs: Date.now() - startTime,
      scannedAt: new Date().toISOString(),
    };

    console.log(
      `[jsonlImporter] Scan complete: ${newRecords} new, ${updatedRecords} updated, ${skippedRecords} skipped, ${errorCount} errors (${summary.scanDurationMs}ms)`
    );
    console.log(`[jsonlImporter] Session scan complete - ${new Date(Date.now())}`);

    return summary;
  }

  /**
   * Deletes rows that earlier scans imported from subagent transcripts as
   * sessions of their own — workflow agents at subagents/workflows/wf_<id>/
   * weren't recognised as subagents before CGUI-138. The importer only
   * upserts, so a rescan alone would leave them behind. Only IDs whose parent
   * session was discovered are removed: that parent is re-aggregated in the
   * same scan, so their usage moves to it rather than disappearing.
   */
  private removeSubagentSessions(sessionGroups: Map<string, SessionFiles>): void {
    const ids: string[] = [];
    for (const files of sessionGroups.values()) {
      for (const f of files.subagentFiles) ids.push(path.basename(f, '.jsonl'));
    }
    if (ids.length === 0) return;

    const deleteSession = this.db.prepare<[string]>(`DELETE FROM code_sessions WHERE session_id = ?`);
    const deleteHours = this.db.prepare<[string]>(`DELETE FROM code_session_hours WHERE session_id = ?`);
    const removed = this.db.transaction(() => {
      let n = 0;
      for (const id of ids) {
        if (sessionGroups.has(id)) continue;
        deleteHours.run(id);
        n += deleteSession.run(id).changes;
      }
      return n;
    })();
    if (removed > 0) {
      console.log(`[jsonlImporter] Removed ${removed} subagent transcript(s) previously imported as sessions`);
    }
  }

  /**
   * Reads and parses all lines from a single JSONL file.
   * Skips malformed lines with a warning.
   */
  async parseFile(filePath: string): Promise<JsonlRecord[]> {
    const records: JsonlRecord[] = [];
    const input = fs.createReadStream(filePath, { encoding: 'utf-8' });
    const rl = readline.createInterface({ input, crlfDelay: Infinity });

    let lineNum = 0;
    for await (const line of rl) {
      lineNum++;
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as JsonlRecord;
        if (!parsed.type) {
          console.warn(`[jsonlImporter] ${filePath}:${lineNum} - missing 'type' field, skipping`);
          continue;
        }
        records.push(parsed);
      } catch {
        console.warn(`[jsonlImporter] ${filePath}:${lineNum} - malformed JSON, skipping`);
      }
    }

    return records;
  }

  /**
   * Aggregates all records from a session's JSONL files into a single
   * AggregatedSession with summed token counts.
   *
   * Key rules:
   * - Only process assistant records with stop_reason set (final chunk per requestId)
   * - Sum token counts across all final chunks
   * - Include subagent token usage in parent session totals
   * - Model taken from first assistant record with a real (non-'<synthetic>') model
   * - started_at = earliest timestamp, ended_at = latest timestamp
   */
  aggregateSession(
    sessionId: string,
    records: JsonlRecord[],
    subagentRecords: JsonlRecord[][]
  ): AggregatedSession | null {
    // Merge all records for timestamp/cwd/slug extraction
    const allRecords = [...records];
    for (const sub of subagentRecords) {
      allRecords.push(...sub);
    }

    if (allRecords.length === 0) return null;

    // Collect all assistant records (main + subagents) for token aggregation
    const allAssistant = allRecords.filter(r => r.type === 'assistant');

    // Deduplicate by requestId — keep only the record with stop_reason set
    const byRequestId = new Map<string, JsonlRecord>();
    const noRequestId: JsonlRecord[] = [];

    for (const rec of allAssistant) {
      if (!rec.requestId) {
        // Records without requestId — include if they have usage data
        if (rec.message?.usage) {
          noRequestId.push(rec);
        }
        continue;
      }

      const existing = byRequestId.get(rec.requestId);
      if (!existing) {
        byRequestId.set(rec.requestId, rec);
      } else if (rec.message?.stop_reason) {
        // This is the final chunk — replace
        byRequestId.set(rec.requestId, rec);
      }
    }

    const finalChunks = [...byRequestId.values(), ...noRequestId].filter(
      r => r.message?.stop_reason && r.message?.usage
    );

    // Model from first assistant record with a real model field.
    // Claude Code injects locally-generated error records (e.g. a 401 before
    // /login) with model '<synthetic>' — never a session's actual model, so
    // they must not win the derivation (CGUI-58).
    let model: string | null = null;
    for (const rec of allAssistant) {
      if (rec.message?.model && rec.message.model !== '<synthetic>') {
        model = rec.message.model;
        break;
      }
    }

    // Each request is priced on its own, at the model in its own record
    // (CGUI-143/144): a prompt-length-tiered model (Haiku 5.5) picks its tier
    // per request, and subagents often run on a different model than the
    // session's first one. A request with no real model (absent or
    // '<synthetic>') is priced at the session's model. If any request's model
    // is unpriced, the whole session is left unpriced (never a silent partial
    // total — CGUI-137) and that model is recorded for the banner, with one
    // warning per model per session.
    const pricingByModel = new Map<string, ModelPricing | null>();
    let unpricedModel: string | null = null;
    const requestPricing = (rec: JsonlRecord): ModelPricing | null => {
      const own = rec.message?.model;
      const reqModel = own && own !== '<synthetic>' ? own : model;
      if (!reqModel) return null;
      if (!pricingByModel.has(reqModel)) {
        const p = getPricing(reqModel);
        if (!p) {
          console.warn(`[costCalculator] Unrecognised model: ${reqModel}`);
          unpricedModel ??= reqModel;
        }
        pricingByModel.set(reqModel, p);
      }
      return pricingByModel.get(reqModel) ?? null;
    };
    const chunkPricing = new Map(finalChunks.map(rec => [rec, requestPricing(rec)]));
    const priced = model !== null && unpricedModel === null;
    const noFastRates = new Set<string>();
    for (const rec of finalChunks) {
      if (rec.message?.usage?.speed === 'fast' && chunkPricing.get(rec)?.fast === undefined) {
        noFastRates.add(rec.message.model ?? String(model));
      }
    }
    for (const m of noFastRates) {
      console.warn(`[costCalculator] No fast-mode rates for ${m}, pricing at standard rates`);
    }
    const requestCost = (rec: JsonlRecord, t: TokenCounts): number => {
      const p = chunkPricing.get(rec);
      const speed = rec.message?.usage?.speed === 'fast' ? 'fast' : 'standard';
      return priced && p ? calculateRequestCost(p, t, speed) : 0;
    };

    // Sum tokens
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheCreationTokens = 0;
    let cacheReadTokens = 0;
    let cacheCreation1hTokens = 0;
    let costUsd = 0;

    for (const rec of finalChunks) {
      const t = requestTokens(rec);
      inputTokens += t.inputTokens;
      outputTokens += t.outputTokens;
      cacheCreationTokens += t.cacheCreationTokens;
      cacheReadTokens += t.cacheReadTokens;
      cacheCreation1hTokens += t.cacheCreation1hTokens ?? 0;
      costUsd += requestCost(rec, t);
    }

    // Project path from cwd (most common value)
    const cwdCounts = new Map<string, number>();
    for (const rec of allRecords) {
      if (rec.cwd) {
        cwdCounts.set(rec.cwd, (cwdCounts.get(rec.cwd) ?? 0) + 1);
      }
    }
    let projectPath: string | null = null;
    let maxCount = 0;
    for (const [cwd, count] of cwdCounts) {
      if (count > maxCount) {
        projectPath = cwd;
        maxCount = count;
      }
    }

    // Slug from any record that has it (usually on progress records)
    let slug: string | null = null;
    for (const rec of allRecords) {
      if (rec.slug) {
        slug = rec.slug;
        break;
      }
    }

    // Timestamps — earliest and latest across ALL record types
    let startedAt: string | null = null;
    let endedAt: string | null = null;
    for (const rec of allRecords) {
      if (!rec.timestamp) continue;
      if (!startedAt || rec.timestamp < startedAt) startedAt = rec.timestamp;
      if (!endedAt || rec.timestamp > endedAt) endedAt = rec.timestamp;
    }

    // Skip sessions with no token data at all
    if (inputTokens === 0 && outputTokens === 0 && cacheCreationTokens === 0 && cacheReadTokens === 0) {
      return null;
    }

    // Hourly buckets (CGUI-87): same final chunks, grouped by request
    // timestamp floored to the UTC hour. A chunk without its own timestamp
    // falls back to the session start so bucket totals still sum to the
    // session totals.
    const hourMap = new Map<string, SessionHourBucket>();
    for (const rec of finalChunks) {
      const ts = rec.timestamp ?? startedAt;
      if (!ts) continue;
      const d = new Date(ts);
      if (isNaN(d.getTime())) continue;
      d.setUTCMinutes(0, 0, 0);
      const hourStart = d.toISOString();
      let bucket = hourMap.get(hourStart);
      if (!bucket) {
        bucket = {
          hourStart,
          inputTokens: 0,
          outputTokens: 0,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          cacheCreation1hTokens: 0,
          costUsd: priced ? 0 : null,
        };
        hourMap.set(hourStart, bucket);
      }
      const t = requestTokens(rec);
      bucket.inputTokens += t.inputTokens;
      bucket.outputTokens += t.outputTokens;
      bucket.cacheCreationTokens += t.cacheCreationTokens;
      bucket.cacheReadTokens += t.cacheReadTokens;
      bucket.cacheCreation1hTokens += t.cacheCreation1hTokens ?? 0;
      if (bucket.costUsd !== null) bucket.costUsd += requestCost(rec, t);
    }
    const hours = [...hourMap.values()].sort((a, b) => (a.hourStart < b.hourStart ? -1 : 1));

    return {
      sessionId,
      projectPath,
      model,
      slug,
      inputTokens,
      outputTokens,
      cacheCreationTokens,
      cacheReadTokens,
      cacheCreation1hTokens,
      costUsd: priced ? costUsd : null,
      unpricedModel,
      startedAt,
      endedAt,
      hours,
    };
  }
}

/** One final chunk's usage as TokenCounts (missing fields count as 0). */
function requestTokens(rec: JsonlRecord): TokenCounts {
  const u = rec.message!.usage!;
  return {
    inputTokens: u.input_tokens ?? 0,
    outputTokens: u.output_tokens ?? 0,
    cacheCreationTokens: u.cache_creation_input_tokens ?? 0,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheCreation1hTokens: u.cache_creation?.ephemeral_1h_input_tokens ?? 0,
  };
}
