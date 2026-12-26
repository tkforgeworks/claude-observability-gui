/**
 * Persists parsed Claude Desktop log events to SQLite.
 *
 * Applying the same log again, whole or from any earlier point, must leave
 * the database unchanged: LogWatcher re-reads main.log on every start. Each
 * event is therefore matched to a row by its timestamp, never to "whatever is
 * open right now" (CGUI-155).
 */

import type Database from 'better-sqlite3';
import type { LogEvent } from '../../shared/ipc-types';
import {
  insertAppLaunch,
  closeAppSession,
  closeOpenCoworkTurns,
  upsertCoworkSession,
  updateCoworkSessionCliId,
  insertCoworkTurn,
  completeCoworkTurn,
  insertAppFocusEvent,
  type TurnStartedFrom,
} from '../db/queries';

/**
 * Returns 'new' if a row was written, 'deduped' if the event was already
 * recorded, or 'skipped' for event types with no DB action.
 */
export function applyLogEvent(
  db: Database.Database,
  event: LogEvent
): 'new' | 'deduped' | 'skipped' {
  try {
    switch (event.type) {
      case 'app_launch':
        return insertAppLaunch(db, event.timestamp) ? 'new' : 'deduped';
      case 'app_quit':
        closeOpenCoworkTurns(db, event.timestamp);
        return closeAppSession(db, event.timestamp) ? 'new' : 'deduped';
      case 'cowork_session_created':
        return upsertCoworkSession(
          db, event.sessionId!, event.timestamp,
          event.data?.projectPath as string | undefined
        ) ? 'new' : 'deduped';
      case 'cowork_session_cli_mapped':
        return updateCoworkSessionCliId(
          db,
          event.sessionId!,
          event.data!.cliSessionId as string
        ) ? 'new' : 'deduped';
      case 'cowork_turn_started':
        return insertCoworkTurn(
          db, event.sessionId!, event.timestamp, event.data!.from as TurnStartedFrom
        ) ? 'new' : 'deduped';
      case 'cowork_turn_ended':
        return completeCoworkTurn(db, event.sessionId!, event.timestamp) ? 'new' : 'deduped';
      case 'app_focus':
        return insertAppFocusEvent(
          db, event.timestamp, event.data!.gapSinceLastMs as number
        ) ? 'new' : 'deduped';
      // cowork_turn_completed ([Result] Turn succeeded) is logged but
      // we use turn_ended (running/stopping → idle) for timing since it fires after cleanup
    }
  } catch (err) {
    console.error(`[logEventStore] Failed to persist ${event.type}:`, err);
  }
  return 'skipped';
}
