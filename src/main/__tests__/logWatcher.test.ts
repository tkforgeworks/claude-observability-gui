/**
 * LogWatcher file handling (CGUI-155): one read per start, new lines tailed,
 * and a replaced file read from the beginning. Runs against real files; only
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

const launch = (time: string) => `2026-12-01 ${time} [info] Starting app {\n`;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('LogWatcher', () => {
  let dir: string;
  let file: string;
  let watcher: LogWatcher;
  let seen: string[];

  async function waitForCount(count: number): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (seen.length < count && Date.now() < deadline) await wait(50);
  }

  beforeEach(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cog-logwatcher-'));
    file = path.join(dir, 'main.log');
    fs.writeFileSync(file, launch('09:00:00') + launch('10:00:00'));
    seen = [];
    watcher = new LogWatcher({} as never);
    watcher.on('event', (e: LogEvent) => seen.push(e.timestamp.slice(11)));
    await watcher.start(file);
  });

  afterEach(async () => {
    await watcher.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  test('reads existing content once, then tails what is appended', async () => {
    await wait(2500); // past the poll interval, when the second read used to happen
    expect(seen).toEqual(['09:00:00', '10:00:00']);

    fs.appendFileSync(file, launch('11:00:00'));
    await waitForCount(3);
    expect(seen).toEqual(['09:00:00', '10:00:00', '11:00:00']);
  }, 20_000);

  test('reads a rotated log from its beginning', async () => {
    await wait(1500);
    fs.renameSync(file, path.join(dir, 'main1.log'));
    await wait(2500);
    fs.writeFileSync(file, launch('12:00:00'));
    await waitForCount(3);
    expect(seen).toEqual(['09:00:00', '10:00:00', '12:00:00']);
  }, 20_000);
});
