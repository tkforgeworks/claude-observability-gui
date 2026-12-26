import type Database from 'better-sqlite3';

/**
 * Migration definition. Each migration is a sequential version number
 * and a SQL string that may contain multiple semicolon-separated statements.
 */
export interface Migration {
  version: number;
  sql: string;
}

/**
 * All schema migrations in version order.
 *
 * Migration v1 creates the initial schema (all tables from §3 of architecture doc).
 * Every subsequent schema change is a new numbered migration appended here.
 * Do NOT modify existing migrations — add new ones.
 */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    sql: `
      -- -----------------------------------------------------------------------
      -- v1: Initial schema — all tables per §3 of architecture doc
      -- -----------------------------------------------------------------------

      CREATE TABLE IF NOT EXISTS meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '0');

      -- One row per Claude Desktop application launch
      CREATE TABLE IF NOT EXISTS app_sessions (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        launched_at      TEXT NOT NULL,
        quit_at          TEXT,
        duration_seconds INTEGER,
        synced_to_influx INTEGER DEFAULT 0
      );

      -- One row per Cowork session
      CREATE TABLE IF NOT EXISTS cowork_sessions (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id       TEXT UNIQUE NOT NULL,
        cli_session_id   TEXT,
        title            TEXT,
        started_at       TEXT NOT NULL,
        ended_at         TEXT,
        turn_count       INTEGER DEFAULT 0,
        synced_to_influx INTEGER DEFAULT 0
      );

      -- One row per completed Cowork turn
      CREATE TABLE IF NOT EXISTS cowork_turns (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id       TEXT NOT NULL,
        started_at       TEXT NOT NULL,
        ended_at         TEXT NOT NULL,
        duration_seconds INTEGER,
        synced_to_influx INTEGER DEFAULT 0,
        FOREIGN KEY (session_id) REFERENCES cowork_sessions (session_id)
      );

      -- One row per Claude Code session, sourced from JSONL files
      CREATE TABLE IF NOT EXISTS code_sessions (
        id                     INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id             TEXT UNIQUE NOT NULL,
        project_path           TEXT,
        model                  TEXT,
        input_tokens           INTEGER,
        output_tokens          INTEGER,
        cache_creation_tokens  INTEGER,
        cache_read_tokens      INTEGER,
        cost_usd               REAL,
        started_at             TEXT,
        ended_at               TEXT,
        synced_to_influx       INTEGER DEFAULT 0
      );

      -- One row per Desktop chat conversation, sourced from claude.ai export
      CREATE TABLE IF NOT EXISTS chat_conversations (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT UNIQUE NOT NULL,
        title           TEXT,
        message_count   INTEGER,
        created_at      TEXT,
        updated_at      TEXT,
        imported_at     TEXT
      );

      -- One row per SkillsPlugin heartbeat (window focus event)
      CREATE TABLE IF NOT EXISTS app_focus_events (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        focused_at        TEXT NOT NULL,
        gap_since_last_ms INTEGER
      );

      -- Indexes for common query patterns
      CREATE INDEX IF NOT EXISTS idx_code_sessions_started_at     ON code_sessions (started_at);
      CREATE INDEX IF NOT EXISTS idx_code_sessions_project_path   ON code_sessions (project_path);
      CREATE INDEX IF NOT EXISTS idx_cowork_sessions_started_at   ON cowork_sessions (started_at);
      CREATE INDEX IF NOT EXISTS idx_cowork_turns_session_id      ON cowork_turns (session_id);
      CREATE INDEX IF NOT EXISTS idx_app_focus_events_focused_at  ON app_focus_events (focused_at);

      -- Sync pending indexes
      CREATE INDEX IF NOT EXISTS idx_code_sessions_unsynced       ON code_sessions (synced_to_influx) WHERE synced_to_influx = 0;
      CREATE INDEX IF NOT EXISTS idx_cowork_sessions_unsynced     ON cowork_sessions (synced_to_influx) WHERE synced_to_influx = 0;
      CREATE INDEX IF NOT EXISTS idx_cowork_turns_unsynced        ON cowork_turns (synced_to_influx) WHERE synced_to_influx = 0;
      CREATE INDEX IF NOT EXISTS idx_app_sessions_unsynced        ON app_sessions (synced_to_influx) WHERE synced_to_influx = 0;
    `,
  },
  {
    version: 2,
    sql: `ALTER TABLE code_sessions ADD COLUMN slug TEXT;`,
  },
  {
    version: 3,
    sql: `ALTER TABLE cowork_sessions ADD COLUMN project_path TEXT;`,
  },
  {
    version: 4,
    sql: `
      -- -----------------------------------------------------------------------
      -- v4: Projects and memories tables for claude.ai export import
      -- -----------------------------------------------------------------------

      CREATE TABLE IF NOT EXISTS chat_projects (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id      TEXT UNIQUE NOT NULL,
        name            TEXT,
        description     TEXT,
        is_private      INTEGER DEFAULT 0,
        doc_count       INTEGER DEFAULT 0,
        created_at      TEXT,
        updated_at      TEXT,
        imported_at     TEXT
      );

      CREATE TABLE IF NOT EXISTS chat_memories (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        account_uuid    TEXT NOT NULL,
        type            TEXT NOT NULL,
        project_id      TEXT,
        content_length  INTEGER DEFAULT 0,
        imported_at     TEXT,
        UNIQUE(account_uuid, type, project_id)
      );

      CREATE INDEX IF NOT EXISTS idx_chat_projects_created_at ON chat_projects (created_at);
      CREATE INDEX IF NOT EXISTS idx_chat_memories_account     ON chat_memories (account_uuid);
    `,
  },
  {
    version: 5,
    sql: `
      -- -----------------------------------------------------------------------
      -- v5: Fix chat_memories NULL project_id causing duplicate rows.
      -- Replace NULLs with empty string so UNIQUE constraint works, then
      -- deduplicate keeping the most recent import per group.
      -- -----------------------------------------------------------------------

      -- Remove duplicate NULL-project_id rows first, keeping only the highest id
      DELETE FROM chat_memories
      WHERE project_id IS NULL
        AND id NOT IN (
          SELECT MAX(id) FROM chat_memories WHERE project_id IS NULL GROUP BY account_uuid, type
        );

      -- Now convert remaining NULLs to empty string
      UPDATE chat_memories SET project_id = '' WHERE project_id IS NULL;
    `,
  },
  {
    version: 6,
    sql: `
      CREATE TABLE IF NOT EXISTS usage_snapshots (
        id                    INTEGER PRIMARY KEY AUTOINCREMENT,
        captured_at           TEXT NOT NULL,
        five_hour_pct         REAL NOT NULL,
        seven_day_pct         REAL NOT NULL,
        five_hour_resets_at   TEXT,
        seven_day_resets_at   TEXT,
        source_file           TEXT,
        expires_at            INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_usage_snapshots_captured_at
        ON usage_snapshots (captured_at);
    `,
  },
  {
    version: 7,
    sql: `
      -- -----------------------------------------------------------------------
      -- v7: Remove snapshots captured from already-expired usage-limits files.
      -- The watcher used to zero out percentages from stale source files,
      -- recording 0/0 when the real state was "unknown". Expired-at-capture
      -- rows are junk data. CAST is required: strftime returns TEXT, and in
      -- SQLite an INTEGER always compares less than any TEXT value.
      -- -----------------------------------------------------------------------

      DELETE FROM usage_snapshots
      WHERE expires_at IS NOT NULL
        AND CAST(strftime('%s', captured_at) AS INTEGER) > expires_at;
    `,
  },
  {
    version: 8,
    sql: `
      -- -----------------------------------------------------------------------
      -- v8 (CGUI-87): Per-hour usage buckets for code sessions.
      -- A code_sessions row spans a session's whole lifetime, so any
      -- window/day-bucketed query summing cost_usd attributes a multi-day
      -- session's entire cost to one bucket. This table holds hour-granular
      -- token/cost aggregates derived from per-request JSONL timestamps at
      -- import time; the importer replaces a session's rows on every upsert,
      -- so a rescan (including the first one after this migration) populates
      -- it for every session whose JSONL files still exist.
      -- hour_start is UTC ISO — hour buckets aggregate to local days via
      -- DATE(hour_start, 'localtime') and to rolling windows by comparison.
      -- -----------------------------------------------------------------------

      CREATE TABLE IF NOT EXISTS code_session_hours (
        id                     INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id             TEXT NOT NULL,
        hour_start             TEXT NOT NULL,
        input_tokens           INTEGER DEFAULT 0,
        output_tokens          INTEGER DEFAULT 0,
        cache_creation_tokens  INTEGER DEFAULT 0,
        cache_read_tokens      INTEGER DEFAULT 0,
        cost_usd               REAL,
        UNIQUE(session_id, hour_start)
      );

      CREATE INDEX IF NOT EXISTS idx_code_session_hours_hour_start
        ON code_session_hours (hour_start);
    `,
  },
  {
    version: 9,
    sql: `
      -- -----------------------------------------------------------------------
      -- v9 (CGUI-144): The model that left a Code session unpriced.
      -- Requests are now priced at their own model, so a session can be
      -- unpriced because one subagent ran on a model with no pricing entry
      -- while code_sessions.model (the first real model) is priced. The
      -- unpriced-models banner reads COALESCE(unpriced_model, model) so it
      -- names the model that's actually missing. NULL on every priced row and
      -- on pre-v9 rows, which a rescan fills in for sessions whose JSONL
      -- still exists.
      -- -----------------------------------------------------------------------

      ALTER TABLE code_sessions ADD COLUMN unpriced_model TEXT;
    `,
  },
  {
    version: 10,
    sql: `
      -- -----------------------------------------------------------------------
      -- v10 (CGUI-155): Repair app and Cowork end times.
      -- Quits replayed from the start of main.log used to close whatever was
      -- open, so ends landed before their start or days after it. Ends that
      -- can't be right go back to unknown (NULL, or '' for turns, whose column
      -- is NOT NULL); replaying a log that still has the real one fills it in.
      -- -----------------------------------------------------------------------

      -- A quit before the launch, or after a later launch, isn't this session's.
      UPDATE app_sessions
      SET quit_at = NULL, duration_seconds = NULL
      WHERE quit_at < launched_at
         OR EXISTS (SELECT 1 FROM app_sessions n
                    WHERE n.launched_at > app_sessions.launched_at
                      AND n.launched_at < app_sessions.quit_at);

      -- One turn recorded twice because Desktop wrote its start line twice.
      DELETE FROM cowork_turns
      WHERE EXISTS (SELECT 1 FROM cowork_turns p
                    WHERE p.session_id = cowork_turns.session_id
                      AND p.ended_at = cowork_turns.ended_at
                      AND (p.started_at < cowork_turns.started_at
                           OR (p.started_at = cowork_turns.started_at AND p.id < cowork_turns.id))
                      AND (julianday(cowork_turns.started_at) - julianday(p.started_at)) * 86400 < 5);

      -- A turn can't end before it starts, or outlast the session's next turn
      -- or the app process it ran in.
      UPDATE cowork_turns
      SET ended_at = '', duration_seconds = NULL
      WHERE ended_at != ''
        AND (ended_at < started_at
             OR EXISTS (SELECT 1 FROM cowork_turns n
                        WHERE n.session_id = cowork_turns.session_id
                          AND n.started_at > cowork_turns.started_at
                          AND n.started_at < cowork_turns.ended_at)
             OR EXISTS (SELECT 1 FROM app_sessions a
                        WHERE a.launched_at > cowork_turns.started_at
                          AND a.launched_at < cowork_turns.ended_at));

      -- Session totals come from finished turns only. An end with no finished
      -- turn behind it was an app quit, which says nothing about the session.
      UPDATE cowork_sessions
      SET turn_count = (SELECT COUNT(*) FROM cowork_turns t
                        WHERE t.session_id = cowork_sessions.session_id AND t.ended_at != ''),
          ended_at   = (SELECT MAX(t.ended_at) FROM cowork_turns t
                        WHERE t.session_id = cowork_sessions.session_id AND t.ended_at != '');
    `,
  },
];

/**
 * Runs all pending migrations against the given database connection.
 *
 * Reads current schema_version from the meta table, then executes all
 * migrations with version > current in a single transaction. Updates
 * schema_version after each successful migration. Rolls back everything
 * if any migration fails.
 *
 * @see §3 "Schema Migration System" in architecture doc
 */
export function runMigrations(db: Database.Database): void {
  // Ensure the meta table and initial schema_version row exist before reading
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '0');
  `);

  const getVersion = db.prepare<[], { value: string }>(
    `SELECT value FROM meta WHERE key = 'schema_version'`
  );
  const setVersion = db.prepare<[string], void>(
    `UPDATE meta SET value = ? WHERE key = 'schema_version'`
  );

  const currentVersionRow = getVersion.get();
  const currentVersion = currentVersionRow ? parseInt(currentVersionRow.value, 10) : 0;

  const pending = MIGRATIONS.filter((m) => m.version > currentVersion);

  if (pending.length === 0) {
    console.log(`[migrations] Schema is up to date at version ${currentVersion}`);
    return;
  }

  console.log(
    `[migrations] Running ${pending.length} pending migration(s) from v${currentVersion}`
  );

  const runAll = db.transaction(() => {
    for (const migration of pending) {
      console.log(`[migrations] Applying migration v${migration.version}`);
      db.exec(migration.sql);
      setVersion.run(String(migration.version));
    }
  });

  runAll();

  const finalVersion = pending[pending.length - 1].version;
  console.log(`[migrations] Schema updated to version ${finalVersion}`);
}
