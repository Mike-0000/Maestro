import path from 'node:path';
import Database from 'better-sqlite3';

/** A warning or error Codex logged for a thread. The body is raw: callers redact it. */
export type CodexLogLine = { ts: number; level: string; target: string; body: string };

/** Codex's log database in a SQLite home. */
export const CODEX_LOG_DB = 'logs_2.sqlite';
const BUSY_TIMEOUT_MS = 2_000;

/**
 * The newest WARN and ERROR lines Codex logged for one thread, newest first. Opens the database
 * read-only (it belongs to Codex, which may be writing it) and never creates it. Kept apart
 * from the diagnostics so tests of those never load the native SQLite module.
 */
export function readCodexLogLines(
  sqliteHome: string,
  threadId: string,
  limit: number
): CodexLogLine[] {
  if (limit <= 0) return [];
  const db = new Database(path.join(sqliteHome, CODEX_LOG_DB), {
    readonly: true,
    fileMustExist: true,
    timeout: BUSY_TIMEOUT_MS,
  });
  try {
    const rows = db
      .prepare(
        `SELECT ts, level, target, feedback_log_body AS body FROM logs
         WHERE level IN ('WARN', 'ERROR') AND thread_id = ?
         ORDER BY id DESC LIMIT ?`
      )
      .all(threadId, limit) as Array<{
      ts: unknown;
      level: unknown;
      target: unknown;
      body: unknown;
    }>;
    return rows.map((row) => ({
      ts: typeof row.ts === 'number' ? row.ts : Number(row.ts) || 0,
      level: String(row.level ?? ''),
      target: String(row.target ?? ''),
      body: typeof row.body === 'string' ? row.body : '',
    }));
  } finally {
    db.close();
  }
}
