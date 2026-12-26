/**
 * One-time import of rotated and left-behind Claude Desktop logs (CGUI-157).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { runMigrations } from '../db/migrations';
import { importRetainedLogs } from '../services/logHistoryImport';

// Same Electron-ABI guard as the other DB-backed suites: the native binding
// can't load under jest's node runtime after an electron-rebuild. CI installs
// the node prebuild, so these run there.
let sqliteAvailable = true;
try {
  new Database(':memory:').close();
} catch {
  sqliteAvailable = false;
  console.warn(
    '[logHistoryImport.test] better-sqlite3 binding not loadable under node — ' +
    'skipping history import tests. They run in CI.'
  );
}
const describeDb = sqliteAvailable ? describe : describe.skip;

describeDb('importRetainedLogs', () => {
  let db: Database.Database;
  let dir: string;

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    db = new Database(':memory:');
    runMigrations(db);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cog-history-'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  function writeLog(name: string, day: string, messages: string[]): string {
    const file = path.join(dir, name);
    fs.writeFileSync(file, messages.map(m => `${day} ${m}\n`).join(''));
    fs.utimesSync(file, new Date(`${day}T23:00:00`), new Date(`${day}T23:00:00`));
    return file;
  }
  const apps = () => db.prepare('SELECT launched_at, quit_at FROM app_sessions ORDER BY launched_at').all();

  test('imports oldest first, so a session spanning two files is closed', () => {
    const newer = writeLog('main1.log', '2026-12-02', ['10:00:00 [info] beforeQuit: handler fired, going down']);
    const older = writeLog('main2.log', '2026-12-01', ['09:00:00 [info] Starting app {']);
    expect(importRetainedLogs(db, [newer, older])).toBe(2);
    expect(apps()).toEqual([{ launched_at: '2026-12-01T09:00:00', quit_at: '2026-12-02T10:00:00' }]);
  });

  test('imports each file once, even after rotation renames it', () => {
    const file = writeLog('main1.log', '2026-12-01', ['09:00:00 [info] Starting app {']);
    expect(importRetainedLogs(db, [file])).toBe(1);
    const renamed = path.join(dir, 'main2.log');
    fs.renameSync(file, renamed);
    const next = writeLog('main1.log', '2026-12-02', ['09:00:00 [info] Starting app {']);
    expect(importRetainedLogs(db, [renamed, next])).toBe(1);
    expect(importRetainedLogs(db, [renamed, next])).toBe(0);
    expect(apps()).toHaveLength(2);
  });

  test('a missing file does not stop the others', () => {
    const file = writeLog('main1.log', '2026-12-01', ['09:00:00 [info] Starting app {']);
    expect(importRetainedLogs(db, [path.join(dir, 'gone.log'), file])).toBe(1);
  });
});
