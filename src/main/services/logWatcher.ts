/**
 * Log Watcher service — Tier 1 collection.
 * Tails the Claude Desktop main.log file using chokidar for file watching
 * and fs.createReadStream + readline for line-by-line reading.
 *
 * Each line is parsed via logLineParser. Matched events are emitted as typed
 * LogEvent objects and persisted to SQLite. Unmatched structured lines are
 * written to a rotating debug log file.
 *
 * @see §2.1 of architecture doc for full specification
 * @see CGUI-13 (tailing), CGUI-14 (parsing)
 */

import { EventEmitter } from 'events';
import fs from 'fs';
import readline from 'readline';
import chokidar from 'chokidar';
import type Database from 'better-sqlite3';
import type { LogEvent, LogHealthStatus } from '../../shared/ipc-types';
import { discoverLogPath, findRetainedLogs, getLogPathStatus, lastWrittenMs } from './logPathDiscovery';
import { importRetainedLogs } from './logHistoryImport';
import { parseLogEvent, isStructuredLine } from './logLineParser';
import { writeUnmatchedLine } from './unmatchedLogWriter';
import { applyLogEvent } from './logEventStore';

/**
 * How long unreadable lines must keep arriving, with no structured line in
 * between, before the log format counts as changed. Multi-line entries also
 * lack the timestamp prefix, but they are written in one go; spread over
 * minutes, they mean the prefix itself is gone.
 */
const UNREADABLE_THRESHOLD_MS = 2 * 60_000;

/** How often to check whether Desktop has moved its log. */
const RELOCATION_CHECK_MS = 60_000;

/** How far behind another log the tailed one must be before switching. */
const STALE_LOG_MS = 5 * 60_000;

/** Events emitted by LogWatcher */
export interface LogWatcherEvents {
  event: (logEvent: LogEvent) => void;
  healthStatus: (status: LogHealthStatus) => void;
  error: (err: Error) => void;
  connected: (path: string) => void;
  disconnected: (reason: string) => void;
}

/**
 * LogWatcher monitors the Claude Desktop main.log file and emits typed
 * LogEvent objects as new lines are written. Persists app lifecycle events
 * to SQLite. Unmatched lines go to a rotating debug log.
 */
export class LogWatcher extends EventEmitter {
  private readonly db: Database.Database;
  private logFilePath: string | null = null;
  private watcher: chokidar.FSWatcher | null = null;
  private isWatching: boolean = false;
  private fileOffset: number = 0;
  private reading: boolean = false;
  private relocationTimer: ReturnType<typeof setInterval> | null = null;

  // Log format health (CGUI-156)
  private unreadableSince: number | null = null;
  private healthy: boolean = true;

  constructor(db: Database.Database) {
    super();
    this.db = db;
  }

  /**
   * Starts watching the log file. Uses the path from logPathDiscovery
   * (CGUI-12) unless an explicit path is provided. An auto-discovered log is
   * followed if Desktop moves it, also when none was found yet (CGUI-157).
   */
  async start(logFilePath?: string): Promise<void> {
    if (this.isWatching) {
      console.log('[logWatcher] Already watching, ignoring start()');
      return;
    }

    // Resolve the log file path
    let autoDiscovered = false;
    if (logFilePath) {
      this.logFilePath = logFilePath;
    } else {
      const status = getLogPathStatus();
      if (!status.valid || !status.path) {
        // Unsupported platform is an expected state, not a connection loss:
        // stay silent so no renderer banner fires (CGUI-75). A settings
        // override still takes the normal path above this branch.
        if (status.source === 'unsupported-platform') {
          console.log('[logWatcher] Claude Desktop integration not available on this platform — watcher not started');
          return;
        }
        if (status.source !== 'settings-override') this.followRelocations();
        const reason = status.source === 'not-found'
          ? 'Claude Desktop log not found — is Claude Desktop installed?'
          : `Log path invalid: ${status.path}`;
        console.warn(`[logWatcher] ${reason}`);
        this.emit('disconnected', reason);
        return;
      }
      this.logFilePath = status.path;
      autoDiscovered = status.source === 'auto-discovered';
    }
    if (autoDiscovered) this.followRelocations();

    // Verify the file exists
    if (!fs.existsSync(this.logFilePath)) {
      const reason = `Log file does not exist: ${this.logFilePath}`;
      console.warn(`[logWatcher] ${reason}`);
      this.emit('disconnected', reason);
      return;
    }

    // History first, so the active log is applied last. Only for discovered
    // logs: an override means exactly that file.
    if (autoDiscovered) {
      const active = this.logFilePath;
      importRetainedLogs(this.db, findRetainedLogs().filter(file => file !== active));
    }

    // Backfill: read entire file from the beginning to catch events that
    // occurred while the monitor was closed (FR-1.10). No offset is persisted:
    // applyLogEvent is safe to replay, so restarts re-read it all. Synchronous
    // so the offset is correct before chokidar starts.
    this.backfill(this.logFilePath);

    // Start chokidar watcher — use polling because fs.watch does not
    // receive change notifications for files inside MSIX package directories
    this.watcher = chokidar.watch(this.logFilePath, {
      persistent: true,
      // The initial 'add' would look like a rotation and re-read the whole
      // file straight after the backfill (CGUI-155).
      ignoreInitial: true,
      usePolling: true,
      interval: 1000,
    });

    this.watcher.on('change', (filePath) => {
      this.readNewLines(filePath);
    });

    this.watcher.on('unlink', () => {
      // File was deleted — likely log rotation
      console.log('[logWatcher] Log file removed (rotation detected), waiting for new file...');
    });

    this.watcher.on('add', (filePath) => {
      // New file appeared at the same path — rotation complete
      console.log('[logWatcher] New log file detected after rotation, resetting offset to 0');
      this.fileOffset = 0;
      this.readNewLines(filePath);
    });

    this.watcher.on('error', (err) => {
      console.error('[logWatcher] Chokidar error:', err);
      this.emit('error', err);
    });

    this.isWatching = true;
    console.log(`[logWatcher] Connected — tailing ${this.logFilePath}`);
    this.emit('connected', this.logFilePath);
  }

  private followRelocations(): void {
    this.relocationTimer ??= setInterval(() => {
      this.checkRelocation().catch(err => console.error('[logWatcher] Relocation check failed:', err));
    }, RELOCATION_CHECK_MS);
  }

  /**
   * Switches to another known log once Desktop is clearly writing there
   * instead. Desktop leaves the old file behind when it moves, so a frozen log
   * otherwise looks just like an idle one.
   */
  private async checkRelocation(): Promise<void> {
    const newest = discoverLogPath();
    if (!newest) return;
    if (this.isWatching) {
      if (newest === this.logFilePath) return;
      const currentMs = this.logFilePath ? lastWrittenMs(this.logFilePath) : null;
      const newestMs = lastWrittenMs(newest);
      if (newestMs === null || (currentMs !== null && newestMs - currentMs < STALE_LOG_MS)) return;
      console.log(`[logWatcher] Claude Desktop now logs to ${newest}, switching`);
      await this.detach();
      if (!this.relocationTimer) return; // stop() was called meanwhile
    }
    await this.start();
  }

  /**
   * Synchronously reads the entire log file and processes all lines.
   * Called once on startup before chokidar begins watching. Uses
   * readFileSync to ensure the offset is set correctly before tail mode.
   */
  private backfill(filePath: string): void {
    try {
      const stat = fs.statSync(filePath);
      console.log(`[logWatcher] Starting backfill of ${filePath} (${stat.size} bytes)`);

      const content = fs.readFileSync(filePath, 'utf-8');
      const lines = content.split(/\r?\n/);
      let matched = 0;
      let persisted = 0;

      for (const line of lines) {
        if (!line.trim()) continue;
        const event = parseLogEvent(line);
        if (event) {
          matched++;
          if (applyLogEvent(this.db, event) === 'new') persisted++;
          this.emit('event', event);
        }
      }

      this.fileOffset = stat.size;
      console.log(`[logWatcher] Backfill complete: ${matched} events parsed, ${persisted} persisted to DB`);
    } catch (err) {
      console.error('[logWatcher] Backfill failed:', err);
      // Fall back to tail-only mode
      try {
        this.fileOffset = fs.statSync(filePath).size;
      } catch {
        this.fileOffset = 0;
      }
    }
  }

  /**
   * Reads new bytes from the log file starting at the last known offset,
   * splits into lines, parses each, and routes to the appropriate handler.
   */
  private readNewLines(filePath: string): void {
    if (this.reading) return; // Prevent overlapping reads
    this.reading = true;

    const source = this.watcher;
    let currentSize: number;
    try {
      const stat = fs.statSync(filePath);
      currentSize = stat.size;
    } catch {
      this.reading = false;
      return; // File may have been deleted during rotation
    }

    // File was truncated or rotated — reset to beginning
    if (currentSize < this.fileOffset) {
      console.log(`[logWatcher] File size shrank (${this.fileOffset} → ${currentSize}), resetting offset`);
      this.fileOffset = 0;
    }

    // Nothing new to read
    if (currentSize === this.fileOffset) {
      this.reading = false;
      return;
    }

    const stream = fs.createReadStream(filePath, {
      start: this.fileOffset,
      end: currentSize - 1,
      encoding: 'utf-8',
    });

    const rl = readline.createInterface({
      input: stream,
      crlfDelay: Infinity,
    });

    rl.on('line', (line: string) => {
      if (!line.trim()) return;
      this.processLine(line);
    });

    rl.on('close', () => {
      // A read still finishing after a switch must not move the new log's offset
      if (this.watcher === source) this.fileOffset = currentSize;
      this.reading = false;
    });

    rl.on('error', (err) => {
      console.error('[logWatcher] Readline error:', err);
      this.reading = false;
    });
  }

  /**
   * Processes a single line: parse, persist if matched, or write to
   * unmatched log if it's a structured line that didn't match.
   */
  private processLine(line: string): void {
    const structured = isStructuredLine(line);
    this.updateHealth(structured);

    const event = parseLogEvent(line);

    if (event) {
      console.log(`[logWatcher:parsed] ${event.type} @ ${event.timestamp}`);
      applyLogEvent(this.db, event);
      this.emit('event', event);
      return;
    }

    // Only log structured lines (with timestamp prefix) to unmatched file.
    // Multi-line continuations (JSON bodies etc.) are silently dropped.
    if (structured) {
      writeUnmatchedLine(line);
    }
  }

  /**
   * Tracks whether the log can still be read, from each newly tailed line.
   * Any structured line proves it can, whether or not it is an event COG
   * tracks: an idle Desktop still writes a heartbeat about every minute.
   * Emits healthStatus when the state changes.
   */
  private updateHealth(structured: boolean): void {
    if (structured) {
      this.unreadableSince = null;
      this.setHealthy(true);
      return;
    }
    const now = Date.now();
    this.unreadableSince ??= now;
    if (now - this.unreadableSince >= UNREADABLE_THRESHOLD_MS) this.setHealthy(false);
  }

  private setHealthy(healthy: boolean): void {
    if (healthy === this.healthy) return;
    this.healthy = healthy;
    console.log(`[logWatcher] Health status changed: ${healthy ? 'OK' : 'WARNING'}`);
    const status: LogHealthStatus = { healthy };
    this.emit('healthStatus', status);
  }

  /** Stops tailing the current log. */
  private async detach(): Promise<void> {
    const watcher = this.watcher;
    this.watcher = null;
    this.isWatching = false;
    this.unreadableSince = null;
    this.fileOffset = 0;
    this.logFilePath = null;
    await watcher?.close();
  }

  /**
   * Stops the file watcher and cleans up.
   */
  async stop(): Promise<void> {
    if (this.relocationTimer) {
      clearInterval(this.relocationTimer);
      this.relocationTimer = null;
    }
    await this.detach();
    console.log('[logWatcher] Stopped');
    this.emit('disconnected', 'stopped');
  }

  /**
   * Returns whether the watcher is currently active.
   */
  get watching(): boolean {
    return this.isWatching;
  }
}
