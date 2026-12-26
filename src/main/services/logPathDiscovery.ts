/**
 * Auto-discovery of Claude Desktop's main.log on Windows.
 *
 * Desktop has moved its logs more than once (CGUI-157), and can leave the old
 * file behind, frozen. Known locations under %LOCALAPPDATA%:
 *   Claude\Logs\                                        since Aug 2026
 *   Claude-Data\claude_<hash>\logs\                     older logs, moved Nov 2026
 *   Packages\Claude_<hash>\LocalCache\Roaming\Claude\logs\   original MSIX location
 *
 * The most recently written main.log wins, not the first that exists. The
 * settings override (logFilePath) takes priority over all of them.
 *
 * @see CGUI-12
 */

import fs from 'fs';
import path from 'path';
import type { LogPathStatus } from '../../shared/ipc-types';
import { loadSettings } from '../config/configStore';

/** main.log and its rotated copies (main1.log, ...), but not main-window.log. */
const LOG_FILE_RE = /^main\d*\.log$/;

let cachedAutoPath: string | null = null;

/** Subdirectories of `parent` whose name starts with `prefix`, joined with `subpath`. */
function matchingDirs(parent: string, prefix: string, subpath: string): string[] {
  try {
    return fs.readdirSync(parent, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.toLowerCase().startsWith(prefix))
      .map(entry => path.join(parent, entry.name, subpath));
  } catch {
    return []; // Location doesn't exist on this install
  }
}

/** Every retained Desktop log in the known locations, rotated copies included. */
export function findRetainedLogs(): string[] {
  // Claude Desktop only exists on Windows/macOS, and these locations are
  // Windows-only. Skip quietly on other platforms (CGUI-75).
  const localAppData = process.env.LOCALAPPDATA;
  if (process.platform !== 'win32' || !localAppData) return [];

  const dirs = [
    path.join(localAppData, 'Claude', 'Logs'),
    ...matchingDirs(path.join(localAppData, 'Claude-Data'), 'claude_', 'logs'),
    ...matchingDirs(path.join(localAppData, 'Packages'), 'claude_', path.join('LocalCache', 'Roaming', 'Claude', 'logs')),
  ];
  return dirs.flatMap((dir) => {
    try {
      return fs.readdirSync(dir).filter(name => LOG_FILE_RE.test(name)).map(name => path.join(dir, name));
    } catch {
      return [];
    }
  });
}

/** Last write time in ms, or null if the file is gone. */
export function lastWrittenMs(filePath: string): number | null {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Finds the most recently written main.log in the known locations and caches
 * it for getLogPathStatus(). Safe to call repeatedly: re-scans every time.
 */
export function discoverLogPath(): string | null {
  let newest: { file: string; writtenMs: number } | null = null;
  for (const file of findRetainedLogs()) {
    if (path.basename(file) !== 'main.log') continue;
    const writtenMs = lastWrittenMs(file);
    if (writtenMs !== null && (!newest || writtenMs > newest.writtenMs)) newest = { file, writtenMs };
  }

  const found = newest?.file ?? null;
  if (found !== cachedAutoPath) console.log(`[logPathDiscovery] Claude Desktop log: ${found ?? 'not found'}`);
  cachedAutoPath = found;
  return found;
}

/**
 * Returns the effective log path and its status.
 *
 * Priority:
 *   1. Settings override (logFilePath) — if set, validate it exists
 *   2. Auto-discovered path — from the last discoverLogPath()
 *   3. Not found
 */
export function getLogPathStatus(): LogPathStatus {
  const settings = loadSettings();

  // Settings override takes priority
  if (settings.logFilePath) {
    const valid = fs.existsSync(settings.logFilePath);
    return {
      path: settings.logFilePath,
      source: 'settings-override',
      valid,
    };
  }

  // No override on a platform without Claude Desktop: report unsupported,
  // not "not found" — the renderer must not treat this as an error (CGUI-75)
  if (process.platform !== 'win32') {
    return {
      path: null,
      source: 'unsupported-platform',
      valid: false,
    };
  }

  // Auto-discovered path
  if (cachedAutoPath) {
    const valid = fs.existsSync(cachedAutoPath);
    return {
      path: cachedAutoPath,
      source: 'auto-discovered',
      valid,
    };
  }

  return {
    path: null,
    source: 'not-found',
    valid: false,
  };
}

/**
 * Returns the cached auto-discovered path (or null).
 * Does NOT re-run discovery — call discoverLogPath() first.
 */
export function getCachedLogPath(): string | null {
  return cachedAutoPath;
}
