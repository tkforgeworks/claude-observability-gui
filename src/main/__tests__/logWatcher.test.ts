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
jest.mock('../services/logPathDiscovery', () => ({ getLogPathStatus: jest.fn() }));
jest.mock('../services/logEventStore', () => ({ applyLogEvent: jest.fn(() => 'new') }));

import { LogWatcher } from '../services/logWatcher';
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
