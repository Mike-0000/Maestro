import nodeFs from 'node:fs/promises';
import path from 'node:path';

/**
 * Recognising a turn Claude Code wrapped up early because the account ran out of usage.
 *
 * At a limit, Claude Code (seen from 2.1.337) often grants a short grace allowance instead of
 * cutting the turn off: it tells the agent to finish up, and the turn then ends like any other,
 * with an ordinary reply and a normal `Stop`. No "You've hit your limit" message is written. What
 * marks it is a row in the session transcript, written when the allowance starts:
 * `{"type":"user","isMeta":true,"usageLimitNote":"wrap_up",…}`. A later row with
 * `"usageLimitNote":"release"` says the limit no longer applies.
 *
 * The notice Claude Code prints ("Usage limit reached · set to continue automatically at …")
 * comes just after `Stop`, so reading the screen at that moment can miss it; the row cannot be.
 */

/** Stands for the limit message, which a wrapped-up turn does not have. */
export const WRAPPED_UP_LIMIT_LINE = 'Usage limit reached (turn wrapped up on the grace allowance)';

/**
 * How much of a transcript's end is read. The row is written before the agent's last steps, and
 * those can hold large tool results.
 */
export const TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;

export type TranscriptFs = Pick<typeof nodeFs, 'readdir' | 'stat' | 'open'>;

/**
 * The limit line of a session whose newest usage-limit row says to wrap up, or null.
 * `claudeDir` is the primary `~/.claude`, whose `projects` every account shares.
 */
export async function wrappedUpLimitLine(
  sessionId: string,
  claudeDir: string,
  fs: TranscriptFs = nodeFs
): Promise<string | null> {
  const transcript = await findTranscript(sessionId, claudeDir, fs);
  if (!transcript) return null;
  const note = lastUsageLimitNote(await readTail(transcript, fs));
  return note === 'wrap_up' ? WRAPPED_UP_LIMIT_LINE : null;
}

/** `projects/<folder>/<sessionId>.jsonl`, the most recently written if several. */
async function findTranscript(
  sessionId: string,
  claudeDir: string,
  fs: TranscriptFs
): Promise<string | null> {
  if (!/^[0-9a-zA-Z-]{8,64}$/.test(sessionId)) return null;
  const projects = path.join(claudeDir, 'projects');
  const folders = await fs.readdir(projects).catch(() => []);
  let newest: { file: string; mtimeMs: number } | null = null;
  for (const folder of folders) {
    const file = path.join(projects, folder, `${sessionId}.jsonl`);
    const stats = await fs.stat(file).catch(() => null);
    if (stats?.isFile() && (!newest || stats.mtimeMs > newest.mtimeMs)) {
      newest = { file, mtimeMs: stats.mtimeMs };
    }
  }
  return newest?.file ?? null;
}

/** The newest `usageLimitNote` among transcript lines (a tail may start in the middle of one). */
export function lastUsageLimitNote(text: string): string | null {
  const lines = text.split('\n');
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!;
    // Cheap filter before parsing. Only a field of the row itself counts: the same words quoted
    // in a message or a tool result do not.
    if (!line.includes('"usageLimitNote"')) continue;
    try {
      const row = JSON.parse(line) as { usageLimitNote?: unknown } | null;
      if (typeof row?.usageLimitNote === 'string') return row.usageLimitNote;
    } catch {
      // The line the tail cut through.
    }
  }
  return null;
}

async function readTail(file: string, fs: TranscriptFs): Promise<string> {
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, TRANSCRIPT_TAIL_BYTES);
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, size - length);
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}
