/**
 * Platform gating for Claude Desktop log discovery (CGUI-75).
 *
 * On platforms without Claude Desktop, getLogPathStatus must report
 * 'unsupported-platform' (an expected state the renderer keeps banner-free),
 * never 'not-found' (an error state) — while a settings override keeps
 * working everywhere as the escape hatch.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

jest.mock('../config/configStore', () => ({
  loadSettings: jest.fn(),
}));

import { loadSettings } from '../config/configStore';
import { discoverLogPath, findRetainedLogs, getLogPathStatus } from '../services/logPathDiscovery';

const mockLoadSettings = loadSettings as jest.Mock;

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform });
}

afterEach(() => {
  Object.defineProperty(process, 'platform', realPlatform);
  jest.clearAllMocks();
});

describe('getLogPathStatus on non-Windows platforms', () => {
  beforeEach(() => setPlatform('linux'));

  it('reports unsupported-platform instead of not-found when no override is set', () => {
    mockLoadSettings.mockReturnValue({ logFilePath: null });
    discoverLogPath();

    expect(getLogPathStatus()).toEqual({
      path: null,
      source: 'unsupported-platform',
      valid: false,
    });
  });

  it('still honours a settings override pointing at a real file', () => {
    const tmpLog = path.join(os.tmpdir(), `cgui75-test-${process.pid}.log`);
    fs.writeFileSync(tmpLog, 'log line\n');
    try {
      mockLoadSettings.mockReturnValue({ logFilePath: tmpLog });

      expect(getLogPathStatus()).toEqual({
        path: tmpLog,
        source: 'settings-override',
        valid: true,
      });
    } finally {
      fs.unlinkSync(tmpLog);
    }
  });

  it('skips MSIX auto-discovery entirely', () => {
    mockLoadSettings.mockReturnValue({ logFilePath: null });
    expect(discoverLogPath()).toBeNull();
  });
});

describe('getLogPathStatus on Windows', () => {
  beforeEach(() => setPlatform('win32'));

  it('reports not-found (not unsupported) when discovery finds nothing', () => {
    mockLoadSettings.mockReturnValue({ logFilePath: null });
    // No LOCALAPPDATA in the test env → discovery yields nothing
    delete process.env.LOCALAPPDATA;
    discoverLogPath();

    expect(getLogPathStatus()).toEqual({
      path: null,
      source: 'not-found',
      valid: false,
    });
  });

  describe('with logs in several known locations (CGUI-157)', () => {
    const CURRENT = ['Claude', 'Logs'];
    const MOVED = ['Claude-Data', 'claude_abc123', 'logs'];
    const LEGACY = ['Packages', 'Claude_abc123', 'LocalCache', 'Roaming', 'Claude', 'logs'];
    const realLocalAppData = process.env.LOCALAPPDATA;
    let root: string;

    function writeLog(dir: string[], name: string, writtenAt: string): string {
      const file = path.join(root, ...dir, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'log line\n');
      fs.utimesSync(file, new Date(writtenAt), new Date(writtenAt));
      return file;
    }

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'cog-discovery-'));
      process.env.LOCALAPPDATA = root;
      mockLoadSettings.mockReturnValue({ logFilePath: null });
    });

    afterEach(() => {
      if (realLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = realLocalAppData;
      fs.rmSync(root, { recursive: true, force: true });
    });

    it.each([
      ['the current location', CURRENT, [MOVED, LEGACY]],
      ['the moved user-data location', MOVED, [CURRENT, LEGACY]],
      ['the original MSIX location', LEGACY, [CURRENT, MOVED]],
    ])('picks %s when it was written last', (_name, newest, older) => {
      older.forEach(dir => writeLog(dir, 'main.log', '2026-08-20T00:00:00Z'));
      const expected = writeLog(newest, 'main.log', '2026-12-01T00:00:00Z');
      discoverLogPath();
      expect(getLogPathStatus()).toEqual({ path: expected, source: 'auto-discovered', valid: true });
    });

    it('never tails a rotated log, even a newer one', () => {
      const active = writeLog(CURRENT, 'main.log', '2026-12-01T00:00:00Z');
      writeLog(CURRENT, 'main1.log', '2026-12-02T00:00:00Z');
      expect(discoverLogPath()).toBe(active);
    });

    it('lists rotated logs from every location, but not main-window.log', () => {
      const expected = [
        writeLog(CURRENT, 'main.log', '2026-12-01T00:00:00Z'),
        writeLog(CURRENT, 'main1.log', '2026-11-01T00:00:00Z'),
        writeLog(MOVED, 'main2.log', '2026-08-01T00:00:00Z'),
      ];
      writeLog(CURRENT, 'main-window.log', '2026-12-01T00:00:00Z');
      expect(findRetainedLogs().sort()).toEqual(expected.sort());
    });

    it('reports not-found when no location exists', () => {
      expect(discoverLogPath()).toBeNull();
      expect(getLogPathStatus().source).toBe('not-found');
    });

    it('keeps the settings override first', () => {
      const override = writeLog(['elsewhere'], 'main.log', '2026-01-01T00:00:00Z');
      writeLog(CURRENT, 'main.log', '2026-12-01T00:00:00Z');
      mockLoadSettings.mockReturnValue({ logFilePath: override });
      discoverLogPath();
      expect(getLogPathStatus()).toEqual({ path: override, source: 'settings-override', valid: true });
    });
  });
});
