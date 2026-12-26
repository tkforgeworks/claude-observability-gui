/**
 * Replays Claude Desktop log lines through the parser into a database
 * (CGUI-91, CGUI-155). LogWatcher re-reads main.log on every start, so every
 * scenario here has to survive being applied twice.
 */

import Database from 'better-sqlite3';
import { MIGRATIONS, runMigrations } from '../db/migrations';
import { queryTodaySummary } from '../db/queries';
import { applyLogEvent } from '../services/logEventStore';
import { parseLogEvent } from '../services/logLineParser';

// Same Electron-ABI guard as the other DB-backed suites: the native binding
// can't load under jest's node runtime after an electron-rebuild. CI installs
// the node prebuild, so these run there.
let sqliteAvailable = true;
try {
  new Database(':memory:').close();
} catch {
  sqliteAvailable = false;
  console.warn(
    '[logEventStore.test] better-sqlite3 binding not loadable under node — ' +
    'skipping log replay tests. They run in CI.'
  );
}
const describeDb = sqliteAvailable ? describe : describe.skip;

const S = 'local_aaaa-1111';
const line = (time: string, message: string) => `2026-12-01 ${time} [info] ${message}`;
const launch = (time: string) => line(time, 'Starting app {');
const quit = (time: string) => line(time, 'Windows session ending (shutdown) - quitting the app');
const created = (time: string) => line(time, `Starting local session ${S} in C:\\work`);
const state = (time: string, change: string) => line(time, `[Lifecycle] Session ${S}: ${change}`);
const at = (time: string) => `2026-12-01T${time}`;

const FIRST_TURN = [
  created('10:00:00'),
  state('10:00:02', 'initializing → running'),
  line('10:01:00', `[Result] Turn succeeded for session ${S}`),
  state('10:01:02', 'running → idle'),
];

function replay(db: Database.Database, lines: string[]): void {
  for (const l of lines) {
    const event = parseLogEvent(l);
    if (event) applyLogEvent(db, event);
  }
}

const apps = (db: Database.Database) =>
  db.prepare('SELECT launched_at, quit_at, duration_seconds FROM app_sessions ORDER BY launched_at').all();
const sessions = (db: Database.Database) =>
  db.prepare('SELECT session_id, started_at, ended_at, turn_count FROM cowork_sessions ORDER BY session_id').all();
const turns = (db: Database.Database) =>
  db.prepare('SELECT started_at, ended_at FROM cowork_turns ORDER BY started_at, id').all();
const dump = (db: Database.Database) => ({ apps: apps(db), sessions: sessions(db), turns: turns(db) });

describe('parseLogEvent: quits and turn boundaries', () => {
  test.each([
    'beforeQuit: handler fired, going down',
    'beforeQuitForUpdate handler fired, going down for update',
    'Windows session ending (shutdown) - quitting the app',
    'Windows session ending (close-app) - quitting the app',
  ])('recognises "%s" as a quit', (message) => {
    expect(parseLogEvent(line('10:00:00', message))).toMatchObject({
      type: 'app_quit', timestamp: at('10:00:00'),
    });
  });

  test.each([
    ['idle → initializing', 'cowork_turn_started'],
    ['initializing → running', 'cowork_turn_started'],
    ['initializing ΓåÆ running', 'cowork_turn_started'],
    ['running → idle', 'cowork_turn_ended'],
    ['stopping → idle', 'cowork_turn_ended'],
  ])('maps "%s" to %s', (change, type) => {
    expect(parseLogEvent(state('10:00:00', change))).toMatchObject({ type, sessionId: S });
  });

  test('a turn being stopped has not ended yet', () => {
    expect(parseLogEvent(state('10:00:00', 'running → stopping'))).toBeNull();
  });
});

describeDb('applying log events', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
  });

  afterEach(() => {
    db.close();
  });

  /** Applies the log, then checks a second pass changes nothing. */
  function replayTwice(lines: string[]): void {
    replay(db, lines);
    const first = dump(db);
    replay(db, lines);
    expect(dump(db)).toEqual(first);
  }

  test('a single-turn session records exactly one turn', () => {
    replayTwice(FIRST_TURN);
    expect(turns(db)).toEqual([{ started_at: at('10:00:02'), ended_at: at('10:01:02') }]);
    expect(sessions(db)).toEqual([
      { session_id: S, started_at: at('10:00:00'), ended_at: at('10:01:02'), turn_count: 1 },
    ]);
  });

  test('a later turn logs two start lines but is recorded once, from the first', () => {
    replayTwice([
      ...FIRST_TURN,
      state('10:05:00', 'idle → initializing'),
      state('10:05:09', 'initializing → running'),
      state('10:06:00', 'running → idle'),
    ]);
    expect(turns(db)).toEqual([
      { started_at: at('10:00:02'), ended_at: at('10:01:02') },
      { started_at: at('10:05:00'), ended_at: at('10:06:00') },
    ]);
    expect(sessions(db)).toMatchObject([{ turn_count: 2, ended_at: at('10:06:00') }]);
  });

  test('lines Desktop wrote twice, a second apart, do not add turns', () => {
    replayTwice([
      created('10:00:00'), created('10:00:01'),
      state('10:00:02', 'initializing → running'), state('10:00:03', 'initializing → running'),
      state('10:01:00', 'running → idle'), state('10:01:01', 'running → idle'),
      state('10:05:00', 'idle → initializing'), state('10:05:01', 'idle → initializing'),
      state('10:05:02', 'initializing → running'), state('10:05:03', 'initializing → running'),
      state('10:06:00', 'running → idle'), state('10:06:01', 'running → idle'),
    ]);
    expect(turns(db)).toEqual([
      { started_at: at('10:00:02'), ended_at: at('10:01:00') },
      { started_at: at('10:05:00'), ended_at: at('10:06:00') },
    ]);
  });

  test('a stopped turn ends when it returns to idle', () => {
    replayTwice([
      created('10:00:00'),
      state('10:00:02', 'initializing → running'),
      state('10:00:30', 'running → stopping'),
      state('10:00:31', 'stopping → idle'),
    ]);
    expect(turns(db)).toEqual([{ started_at: at('10:00:02'), ended_at: at('10:00:31') }]);
  });

  test('a turn whose end was never logged does not take the next turn\'s end', () => {
    replayTwice([
      launch('09:00:00'),
      created('10:00:00'),
      state('10:00:02', 'initializing → running'),
      launch('11:00:00'),
      state('11:05:00', 'idle → initializing'),
      state('11:05:01', 'initializing → running'),
      state('11:06:00', 'running → idle'),
      quit('12:00:00'),
    ]);
    expect(turns(db)).toEqual([
      { started_at: at('10:00:02'), ended_at: '' },
      { started_at: at('11:05:00'), ended_at: at('11:06:00') },
    ]);
    expect(sessions(db)).toMatchObject([{ turn_count: 1, ended_at: at('11:06:00') }]);
  });

  test('a quit ends the running turn but not an idle session', () => {
    replayTwice([
      launch('09:00:00'),
      ...FIRST_TURN,
      quit('12:00:00'),
      launch('13:00:00'),
      state('13:05:00', 'idle → initializing'),
      quit('13:06:00'),
    ]);
    expect(turns(db)).toEqual([
      { started_at: at('10:00:02'), ended_at: at('10:01:02') },
      { started_at: at('13:05:00'), ended_at: at('13:06:00') },
    ]);
    expect(sessions(db)).toMatchObject([{ turn_count: 2, ended_at: at('13:06:00') }]);
  });

  test('a session with no finished turn has no end', () => {
    replayTwice([launch('09:00:00'), created('10:00:00'), quit('12:00:00')]);
    expect(sessions(db)).toMatchObject([{ turn_count: 0, ended_at: null }]);
  });

  test('a replayed quit never closes a later launch', () => {
    replayTwice([launch('09:00:00'), quit('10:00:00'), launch('11:00:00')]);
    expect(apps(db)).toEqual([
      { launched_at: at('09:00:00'), quit_at: at('10:00:00'), duration_seconds: expect.any(Number) },
      { launched_at: at('11:00:00'), quit_at: null, duration_seconds: null },
    ]);
  });

  test('a session that crashed is not closed by the next session\'s quit', () => {
    replayTwice([launch('09:00:00'), launch('11:00:00'), quit('12:00:00')]);
    expect(apps(db)).toMatchObject([{ quit_at: null }, { quit_at: at('12:00:00') }]);
  });

  test('several quit lines in one shutdown keep the first, even with a relaunch in the same second', () => {
    replayTwice([
      launch('09:00:00'),
      line('10:00:00', 'beforeQuitForUpdate handler fired, going down for update'),
      line('10:00:01', 'Windows session ending (close-app) - quitting the app'),
      launch('10:00:01'),
    ]);
    expect(apps(db)).toMatchObject([{ quit_at: at('10:00:00') }, { quit_at: null }]);
  });

  test('stopping COG mid-turn and replaying gives the same result as one pass', () => {
    const log = [
      launch('09:00:00'),
      ...FIRST_TURN,
      state('10:05:00', 'idle → initializing'),
      state('10:05:09', 'initializing → running'),
      state('10:06:00', 'running → idle'),
      quit('12:00:00'),
    ];
    replay(db, log);
    const onePass = dump(db);

    for (let cut = 1; cut < log.length; cut++) {
      const other = new Database(':memory:');
      runMigrations(other);
      replay(other, log.slice(0, cut));
      replay(other, log);
      expect(dump(other)).toEqual(onePass);
      other.close();
    }
  });
});

describeDb('Today summary with unknown Cowork ends (CGUI-155)', () => {
  test('an old session with no end does not count as active today', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const insert = db.prepare('INSERT INTO cowork_sessions (session_id, started_at) VALUES (?, ?)');
    insert.run('old', new Date(Date.now() - 30 * 86_400_000).toISOString());
    insert.run('recent', new Date(Date.now() - 3_600_000).toISOString());
    expect(queryTodaySummary(db).coworkSessionCount).toBe(1);
    db.close();
  });
});

describeDb('migration v10: repair of end times (CGUI-155)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    for (const m of MIGRATIONS.filter(x => x.version < 10)) db.exec(m.sql);
    db.prepare(`UPDATE meta SET value = '9' WHERE key = 'schema_version'`).run();
  });

  afterEach(() => {
    db.close();
  });

  const app = (launched: string, quitAt: string) =>
    db.prepare('INSERT INTO app_sessions (launched_at, quit_at, duration_seconds) VALUES (?, ?, 1)').run(launched, quitAt);
  const session = (id: string, ended: string, count: number) =>
    db.prepare('INSERT INTO cowork_sessions (session_id, started_at, ended_at, turn_count) VALUES (?, ?, ?, ?)')
      .run(id, at('09:30:00'), ended, count);
  const turn = (id: string, started: string, ended: string) =>
    db.prepare('INSERT INTO cowork_turns (session_id, started_at, ended_at, duration_seconds) VALUES (?, ?, ?, 1)')
      .run(id, at(started), at(ended));

  test('clears impossible app quits and keeps plausible ones', () => {
    app(at('09:00:00'), at('08:00:00')); // before the launch
    app(at('10:00:00'), at('12:30:00')); // after the next launch
    app(at('12:00:00'), at('13:00:00'));
    runMigrations(db);
    expect(apps(db)).toEqual([
      { launched_at: at('09:00:00'), quit_at: null, duration_seconds: null },
      { launched_at: at('10:00:00'), quit_at: null, duration_seconds: null },
      { launched_at: at('12:00:00'), quit_at: at('13:00:00'), duration_seconds: 1 },
    ]);
  });

  test('reopens impossible turns, drops doubled ones and derives session totals', () => {
    session('s', at('23:00:00'), 7);
    turn('s', '10:00:00', '09:00:00'); // ends before it starts
    turn('s', '11:00:00', '12:05:00'); // outlasts the next turn
    turn('s', '12:00:00', '12:05:00');
    turn('s', '12:00:01', '12:05:00'); // start line logged twice
    session('no-turns', at('20:00:00'), 0);
    runMigrations(db);
    expect(turns(db)).toEqual([
      { started_at: at('10:00:00'), ended_at: '' },
      { started_at: at('11:00:00'), ended_at: '' },
      { started_at: at('12:00:00'), ended_at: at('12:05:00') },
    ]);
    expect(sessions(db)).toMatchObject([
      { session_id: 'no-turns', turn_count: 0, ended_at: null },
      { session_id: 's', turn_count: 1, ended_at: at('12:05:00') },
    ]);
  });
});
