/**
 * Imports the Claude Desktop logs the watcher doesn't tail: rotated files
 * (main1.log, ...) and logs left behind in locations Desktop has moved away
 * from (CGUI-157). Runs before the active log is read, so it also picks up
 * whatever was rotated out while COG was closed.
 */

import fs from 'fs';
import type Database from 'better-sqlite3';
import { applyLogEvent } from './logEventStore';
import { parseLogEvent } from './logLineParser';

/** meta key holding the JSON list of files already imported. */
const IMPORTED_KEY = 'imported_desktop_logs';

/** Identifies a log by content, not name: rotation renames main1.log to main2.log. */
function fileKey(stat: fs.Stats): string {
  return `${stat.size}:${Math.round(stat.mtimeMs)}`;
}

function readImportedKeys(db: Database.Database): string[] {
  const row = db.prepare<[string], { value: string }>('SELECT value FROM meta WHERE key = ?').get(IMPORTED_KEY);
  if (!row) return [];
  try {
    return JSON.parse(row.value) as string[];
  } catch {
    return []; // Re-importing is harmless: applyLogEvent is safe to replay
  }
}

/**
 * Imports each of `files` that hasn't been imported yet, oldest first.
 * Returns the number of files imported. A file that can't be read is logged
 * and retried on the next start.
 */
export function importRetainedLogs(db: Database.Database, files: string[]): number {
  const imported = new Set(readImportedKeys(db));
  const pending = files
    .flatMap((file) => {
      try {
        const stat = fs.statSync(file);
        return [{ file, key: fileKey(stat), mtimeMs: stat.mtimeMs }];
      } catch {
        return []; // Rotated away since it was listed
      }
    })
    .filter(({ key }) => !imported.has(key))
    .sort((a, b) => a.mtimeMs - b.mtimeMs);

  let count = 0;
  for (const { file, key } of pending) {
    try {
      const lines = fs.readFileSync(file, 'utf-8').split(/\r?\n/);
      let written = 0;
      db.transaction(() => {
        for (const line of lines) {
          const event = parseLogEvent(line);
          if (event && applyLogEvent(db, event) === 'new') written++;
        }
        imported.add(key);
        db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
          .run(IMPORTED_KEY, JSON.stringify([...imported]));
      })();
      count++;
      console.log(`[logHistoryImport] Imported ${file}: ${written} new events`);
    } catch (err) {
      imported.delete(key);
      console.error(`[logHistoryImport] Failed to import ${file}:`, err);
    }
  }
  return count;
}
