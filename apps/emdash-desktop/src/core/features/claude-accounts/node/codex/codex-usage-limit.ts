import nodeFs from 'node:fs/promises';
import path from 'node:path';
import type { AgentEvent } from '@core/primitives/agents/api';
import type { LimitSwitchConversation } from '../limit-switch-service';
import { lastLines, normalizeApostrophes, terminalTailLines } from '../usage-limit-text';

/**
 * Recognising that a Codex session stopped because its account ran out of usage.
 *
 * The structured signal comes first: Codex writes every thread to a rollout file
 * (`sessions/YYYY/MM/DD/rollout-<time>-<threadId>.jsonl`), and a turn cut off by the limit ends
 * with a `task_complete` (or `error`) event whose `error.codex_error_info` is
 * `usage_limit_exceeded`, with the message "You’ve hit your usage limit. … try again at …".
 * When the rollout cannot be read, the same message as the last words in the terminal or the
 * chat reply counts.
 */

export const CODEX_USAGE_LIMIT_ERROR = 'usage_limit_exceeded';
/** Apostrophes normalised: Codex writes a curly one. */
export const CODEX_USAGE_LIMIT_PREFIXES: readonly string[] = ["You've hit your usage limit"];

/** Only the end of a rollout is read: the newest turn ended there. */
export const ROLLOUT_TAIL_BYTES = 64 * 1024;
const REPLY_TAIL_LINES = 3;

export type RolloutFs = Pick<typeof nodeFs, 'readdir' | 'open'>;

/** The newest turn's ending, as the rollout records it. */
export type RolloutTurnEnd = {
  status: 'completed' | 'failed' | 'aborted';
  errorCode?: string;
  errorMessage?: string;
  at?: string;
};

/**
 * The usage-limit message the thread's newest turn ended with, or null when it ended otherwise
 * or the rollout cannot be found. `codexHome` is the home whose `sessions` hold the thread: the
 * primary home, which every account shares.
 */
export async function codexLimitLineInRollout(
  threadId: string,
  codexHome: string,
  fs: RolloutFs = nodeFs
): Promise<string | null> {
  const rollout = await findRolloutFile(threadId, codexHome, fs);
  if (!rollout) return null;
  const end = lastTurnEnd(await readTail(fs, rollout, ROLLOUT_TAIL_BYTES));
  if (end?.errorCode !== CODEX_USAGE_LIMIT_ERROR) return null;
  return end.errorMessage ? oneLine(end.errorMessage) : CODEX_USAGE_LIMIT_PREFIXES[0]!;
}

/** The usage-limit line of a chat turn's final reply, or null. Only the last lines count. */
export function codexLimitLineInReply(text: string | null | undefined): string | null {
  if (!text) return null;
  return findLimitLine(lastLines(text, REPLY_TAIL_LINES));
}

/** The usage-limit line near the end of a terminal's raw output, or null. */
export function codexLimitLineInTerminal(raw: string | null | undefined): string | null {
  if (!raw) return null;
  return findLimitLine(terminalTailLines(raw));
}

/**
 * The rollout file of a thread, looked for newest day first. Null when the id is not a thread
 * id or no file matches.
 */
export async function findRolloutFile(
  threadId: string,
  codexHome: string,
  fs: RolloutFs = nodeFs
): Promise<string | null> {
  if (!/^[0-9a-zA-Z-]{8,64}$/.test(threadId)) return null;
  const suffix = `-${threadId}.jsonl`;
  const sessions = path.join(codexHome, 'sessions');
  for (const year of await datedEntries(fs, sessions, /^\d{4}$/)) {
    for (const month of await datedEntries(fs, path.join(sessions, year), /^\d{2}$/)) {
      for (const day of await datedEntries(fs, path.join(sessions, year, month), /^\d{2}$/)) {
        const dir = path.join(sessions, year, month, day);
        const match = (await readdirOrEmpty(fs, dir)).find(
          (name) => name.startsWith('rollout-') && name.endsWith(suffix)
        );
        if (match) return path.join(dir, match);
      }
    }
  }
  return null;
}

/** The newest turn ending among the rollout lines (a tail may start mid-line; that line is skipped). */
export function lastTurnEnd(text: string): RolloutTurnEnd | null {
  const lines = text.split('\n');
  for (let index = lines.length - 1; index >= 0; index--) {
    const end = turnEndOf(lines[index]!);
    if (end) return end;
  }
  return null;
}

function turnEndOf(line: string): RolloutTurnEnd | null {
  // Cheap filter before parsing: only event lines can end a turn.
  if (!line.includes('"event_msg"')) return null;
  let event: Record<string, unknown> | undefined;
  try {
    event = asRecord(JSON.parse(line));
  } catch {
    return null;
  }
  const payload = asRecord(event?.payload);
  const type = payload?.type;
  if (type !== 'task_complete' && type !== 'error' && type !== 'turn_aborted') return null;
  const at = typeof event?.timestamp === 'string' ? event.timestamp : undefined;
  if (type === 'turn_aborted') return { status: 'aborted', ...(at && { at }) };
  // `task_complete` carries its error in `error`; an `error` event is the error itself.
  const error = type === 'error' ? payload : asRecord(payload?.error);
  if (!error) return { status: 'completed', ...(at && { at }) };
  const code = typeof error.codex_error_info === 'string' ? error.codex_error_info : undefined;
  const message = typeof error.message === 'string' ? error.message : undefined;
  return {
    status: 'failed',
    ...(code && { errorCode: code }),
    ...(message && { errorMessage: message }),
    ...(at && { at }),
  };
}

/** The last `bytes` of a file as text. */
export async function readTail(fs: RolloutFs, file: string, bytes: number): Promise<string> {
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } finally {
    await handle.close();
  }
}

function findLimitLine(lines: string[]): string | null {
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = normalizeApostrophes(lines[index]!)
      .replace(/^[^\p{L}]+/u, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (CODEX_USAGE_LIMIT_PREFIXES.some((prefix) => line.startsWith(prefix))) return line;
  }
  return null;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Entries whose names match, newest (highest) first. */
async function datedEntries(fs: RolloutFs, dir: string, pattern: RegExp): Promise<string[]> {
  const names = (await readdirOrEmpty(fs, dir)).filter((name) => pattern.test(name));
  return names.sort().reverse();
}

async function readdirOrEmpty(fs: RolloutFs, dir: string): Promise<string[]> {
  try {
    return await fs.readdir(dir);
  } catch {
    return [];
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export type CodexLimitLineDeps = {
  /** The home whose `sessions` hold every account's rollouts: the primary home. */
  sessionsHome: string;
  /** The Codex thread (session) id of a conversation, or null when none is recorded yet. */
  threadId(conversationId: string): Promise<string | null>;
  terminalTail(conversationId: string): Promise<string | null>;
  lastChatReply(conversationId: string): Promise<string | null>;
  fs?: RolloutFs;
};

/**
 * The `limitLine` check of the Codex limit switch: the rollout first, then the message in the
 * event, the chat reply or the terminal tail.
 */
export function createCodexLimitLine(
  deps: CodexLimitLineDeps
): (conversation: LimitSwitchConversation, event: AgentEvent) => Promise<string | null> {
  return async (conversation, event) => {
    const threadId = await deps.threadId(conversation.conversationId).catch(() => null);
    if (threadId) {
      const fromRollout = await codexLimitLineInRollout(threadId, deps.sessionsHome, deps.fs).catch(
        () => null
      );
      if (fromRollout) return fromRollout;
    }
    const fromEvent =
      codexLimitLineInReply(event.payload.lastAssistantMessage) ??
      codexLimitLineInReply(event.payload.message);
    if (fromEvent) return fromEvent;
    if (conversation.type === 'acp') {
      return codexLimitLineInReply(await deps.lastChatReply(conversation.conversationId));
    }
    return codexLimitLineInTerminal(await deps.terminalTail(conversation.conversationId));
  };
}
