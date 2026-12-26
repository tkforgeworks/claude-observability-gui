/**
 * LogWatcher file handling (CGUI-155): one read per start, new lines tailed,
 * and a replaced file read from the beginning. Format health (CGUI-156). Runs against real files; only
 * persistence and the Electron-dependent modules are mocked.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import type { LogEvent } from '../../shared/ipc-types';

jest.mock('../services/unmatchedLogWriter', () => ({ writeUnmatchedLine: jest.fn() }));
jest.mock('../services/logPathDiscovery', () => ({
  getLogPathStatus: jest.fn(),
  discoverLogPath: jest.fn(),
  findRetainedLogs: jest.fn(() => []),
  lastWrittenMs: (file: string) => jest.requireActual('fs').statSync(file).mtimeMs,
}));
jest.mock('../services/logHistoryImport', () => ({ importRetainedLogs: jest.fn() }));
jest.mock('../services/logEventStore', () => ({ applyLogEvent: jest.fn(() => 'new') }));

import { LogWatcher } from '../services/logWatcher';
import { importRetainedLogs } from '../services/logHistoryImport';
import { discoverLogPath, findRetainedLogs, getLogPathStatus } from '../services/logPathDiscovery';
import { writeUnmatchedLine } from '../services/unmatchedLogWriter';

const launch = (time: string) => `2026-12-01 ${time} [info] Starting app {\n`;
const heartbeat = (time: string) =>
  `2026-12-01 ${time} [info] [process-memory] trigger=interval tree_rss_sum=900MB\n`;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('LogWatcher', () => {
  let dir: string;
  let file: string;
  let watcher: LogWatcher;
  let seen: string[];
  let health: boolean[];
  let minutesPassed: number;

  async function waitUntil(done: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !done(); i++) await wait(50);
    expect(done()).toBe(true);
  }
  const waitForCount = (count: number) => waitUntil(() => seen.length >= count);

  /** Appends text as if written `minutes` after the previous append, then waits for it to be read. */
  async function appendAfter(minutes: number, text: string): Promise<void> {
    minutesPassed += minutes;
    const read = jest.spyOn(watcher as unknown as { processLine: () => void }, 'processLine');
    fs.appendFileSync(file, text);
    const lines = text.trimEnd().split('\n').length;
    await waitUntil(() => read.mock.calls.length >= lines);
    read.mockRestore();
  }

  beforeEach(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cog-logwatcher-'));
    file = path.join(dir, 'main.log');
    fs.writeFileSync(file, launch('09:00:00') + launch('10:00:00'));
    seen = [];
    health = [];
    minutesPassed = 0;
    const realNow = Date.now.bind(Date);
    jest.spyOn(Date, 'now').mockImplementation(() => realNow() + minutesPassed * 60_000);
    (writeUnmatchedLine as jest.Mock).mockClear();
    watcher = new LogWatcher({} as never);
    watcher.on('event', (e: LogEvent) => seen.push(e.timestamp.slice(11)));
    watcher.on('healthStatus', (s: { healthy: boolean }) => health.push(s.healthy));
    await watcher.start(file);
    // Changes only show once the 1s poll has a first reading to compare with.
    await wait(1500);
  });

  afterEach(async () => {
    await watcher.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  test('reads existing content once, then tails what is appended', async () => {
    // By now the second read used to have happened.
    expect(seen).toEqual(['09:00:00', '10:00:00']);

    fs.appendFileSync(file, launch('11:00:00'));
    await waitForCount(3);
    expect(seen).toEqual(['09:00:00', '10:00:00', '11:00:00']);
  }, 20_000);

  test('reads a rotated log from its beginning', async () => {
    fs.renameSync(file, path.join(dir, 'main1.log'));
    await wait(2500);
    fs.writeFileSync(file, launch('12:00:00'));
    await waitForCount(3);
    expect(seen).toEqual(['09:00:00', '10:00:00', '12:00:00']);
  }, 20_000);

  test('an idle Desktop that only writes heartbeats stays healthy', async () => {
    await appendAfter(6, heartbeat('10:06:00'));
    await appendAfter(6, heartbeat('10:12:00'));
    await appendAfter(6, heartbeat('10:18:00'));
    expect(writeUnmatchedLine).toHaveBeenCalledTimes(3);
    expect(health).toEqual([]);
  }, 20_000);

  test('multi-line entries between readable lines stay healthy', async () => {
    await appendAfter(6, heartbeat('10:06:00') + '{\n  "a": 1\n}\n');
    await appendAfter(6, heartbeat('10:12:00') + '{\n  "b": 2\n}\n');
    expect(health).toEqual([]);
  }, 20_000);

  test('warns when lines lose the known prefix, and recovers when it returns', async () => {
    await appendAfter(1, '10:01:00.000 INFO Starting app\n');
    expect(health).toEqual([]);
    await appendAfter(3, '10:04:00.000 INFO heartbeat\n');
    expect(health).toEqual([false]);
    await appendAfter(1, heartbeat('10:05:00'));
    expect(health).toEqual([false, true]);
  }, 20_000);
});

describe('LogWatcher following a discovered log (CGUI-157)', () => {
  let dir: string;
  let oldLog: string;
  let newLog: string;
  let watcher: LogWatcher;
  let seen: string[];
  const checkRelocation = () =>
    (watcher as unknown as { checkRelocation: () => Promise<void> }).checkRelocation();

  function discovered(file: string | null): void {
    (discoverLogPath as jest.Mock).mockReturnValue(file);
    (getLogPathStatus as jest.Mock).mockReturnValue(
      file ? { path: file, source: 'auto-discovered', valid: true } : { path: null, source: 'not-found', valid: false }
    );
  }
  function writeLog(file: string, time: string, minutesAgo: number): void {
    fs.writeFileSync(file, launch(time));
    const at = new Date(Date.now() - minutesAgo * 60_000);
    fs.utimesSync(file, at, at);
  }

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cog-relocate-'));
    oldLog = path.join(dir, 'old.log');
    newLog = path.join(dir, 'new.log');
    seen = [];
    watcher = new LogWatcher({} as never);
    watcher.on('event', (e: LogEvent) => seen.push(e.timestamp.slice(11)));
    (importRetainedLogs as jest.Mock).mockClear();
  });

  afterEach(async () => {
    await watcher.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  test('switches when the tailed log is frozen and another is being written', async () => {
    writeLog(oldLog, '09:00:00', 30);
    discovered(oldLog);
    await watcher.start();
    writeLog(newLog, '10:00:00', 0);
    discovered(newLog);
    await checkRelocation();
    expect(seen).toEqual(['09:00:00', '10:00:00']);
    expect(watcher.watching).toBe(true);
  });

  test('stays put while both logs are fresh', async () => {
    writeLog(oldLog, '09:00:00', 1);
    discovered(oldLog);
    await watcher.start();
    writeLog(newLog, '10:00:00', 0);
    discovered(newLog);
    await checkRelocation();
    expect(seen).toEqual(['09:00:00']);
  });

  test('connects once a log appears after none was found', async () => {
    discovered(null);
    await watcher.start();
    expect(watcher.watching).toBe(false);
    writeLog(newLog, '10:00:00', 0);
    discovered(newLog);
    await checkRelocation();
    expect(watcher.watching).toBe(true);
  });

  test('imports the other retained logs, but not for a settings override', async () => {
    writeLog(oldLog, '09:00:00', 30);
    writeLog(newLog, '10:00:00', 0);
    (findRetainedLogs as jest.Mock).mockReturnValue([oldLog, newLog]);
    discovered(newLog);
    await watcher.start();
    expect(importRetainedLogs).toHaveBeenCalledWith(expect.anything(), [oldLog]);
    await watcher.stop();

    (importRetainedLogs as jest.Mock).mockClear();
    (getLogPathStatus as jest.Mock).mockReturnValue({ path: newLog, source: 'settings-override', valid: true });
    await watcher.start();
    expect(importRetainedLogs).not.toHaveBeenCalled();
  });
});
