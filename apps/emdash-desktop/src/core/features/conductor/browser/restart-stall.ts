import { comparer, reaction } from 'mobx';
import type { AgentTileEntry } from '@core/features/canvas/api/browser/stores/canvas-store';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import { log } from '@core/primitives/logging/browser/logger';
import { readTerminalRows, sendToAgent } from './agent-io';

/**
 * Claude Code's notices, on a resumed session, about background agents that the previous process
 * left unfinished (Claude Code 2.1.334). They are posted without starting a turn, so the session
 * sits at its prompt even though the work it was waiting on is gone:
 * - `Background agent "<task>" didn't finish before the previous session ended` (and the same for
 *   several agents, a workflow, or a batch of tasks)
 * - `Background agent "<task>" finished before the previous session ended, but its result was
 *   never reported`
 * - `Background agent "<task>" from the previous session couldn't be restarted: <reason>`
 *
 * "was restarted after the previous session ended" is left out on purpose: that agent runs
 * again and wakes the session itself when it reports.
 */
const RESTART_STALL_NOTICE =
  /didn['’]t finish before the previous session ended|finished before the previous session ended,? but its result was never reported|from the previous session couldn['’]t be restarted/i;

/** What Maestro types into a session stalled by such a notice. */
export const RESTART_STALL_PROMPT = 'Continue working';

/** Rows read from the bottom of the agent's screen. */
const SCREEN_ROWS = 40;
/** Rows above the prompt box that the notice, wrapped over several rows, may start in. */
const NOTICE_ROWS = 12;
/** Claude Code's working line ends "… (12s · esc to interrupt)" while a turn runs. */
const WORKING = /\besc to interrupt\b/i;
/** A rule row of the prompt box: only box-drawing lines and corners. */
const RULE_ROW = /^[\s─━═╭╮╰╯┌┐└┘]*[─━═]{3,}[\s─━═╭╮╰╯┌┐└┘]*$/;
/** The prompt row: `>` or `❯`, inside the box's side borders when it has them. */
const PROMPT_ROW = /^[\s│┃]*[>❯](?:\s|$)/;
/**
 * A row that starts another item of the transcript: a message bullet, the "thinking" star, or a
 * prompt the developer sent. Rows that continue the notice (its wrapped text, `⎿` details) do not.
 */
const ITEM_ROW = /^\s*(?:[⏺●✻✳✽]|[>❯](?:\s|$))/;

/** Index of the prompt row: the last `>` row sitting right under a rule row. */
function promptRow(rows: readonly string[]): number {
  for (let index = rows.length - 1; index > 0; index--) {
    if (PROMPT_ROW.test(rows[index]!) && RULE_ROW.test(rows[index - 1]!)) return index;
  }
  return -1;
}

/**
 * Whether a Claude Code screen shows a session stalled after a restart: idle at its prompt with a
 * restart notice (see `RESTART_STALL_NOTICE`) as the last thing in its transcript. A notice with
 * anything after it (a reply, a prompt the developer sent) or a turn running means it is not.
 */
export function showsRestartStall(screen: readonly string[]): boolean {
  const rows = screen.slice(-SCREEN_ROWS);
  if (rows.some((row) => WORKING.test(row))) return false;
  const prompt = promptRow(rows);
  if (prompt < 0) return false;
  const boxTop = prompt - 1;
  // The notice may wrap over several rows: find the row it starts in, nearest the prompt first.
  let start = -1;
  for (let index = boxTop - 1; index >= Math.max(0, boxTop - NOTICE_ROWS); index--) {
    const text = rows.slice(index, boxTop).join(' ').replace(/\s+/g, ' ');
    if (RESTART_STALL_NOTICE.test(text)) {
      start = index;
      break;
    }
  }
  if (start < 0) return false;
  return !rows.slice(start + 1, boxTop).some((row) => ITEM_ROW.test(row));
}

/**
 * When the screen is checked after a session starts: Claude Code posts the notices once it has
 * loaded the resumed conversation, which can take a while on a busy machine.
 */
export const RESTART_STALL_CHECKS_MS: readonly number[] = [4_000, 10_000, 20_000, 40_000, 75_000];

type WatchedEntry = Pick<
  AgentTileEntry,
  'conversationId' | 'providerId' | 'type' | 'sessionActive' | 'status'
>;

export interface RestartStallWatcherDeps<Entry extends WatchedEntry> {
  /** The agents on the canvas now; observable, so the watcher sees sessions start and stop. */
  entries(): readonly Entry[];
  /** The bottom rows of the agent's terminal, or null when it cannot be read. */
  readScreen(entry: Entry): Promise<string[] | null>;
  /** Types and submits the prompt into the agent. */
  send(entry: Entry, text: string): Promise<void>;
  setTimer?(callback: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

/** Claude Code terminal agents are the ones that post the notices. */
function watched(entry: WatchedEntry): boolean {
  return entry.type === 'pty' && entry.providerId === 'claude' && entry.sessionActive;
}

/**
 * Watches Claude Code terminal agents for a session left stalled by a restart (see
 * `showsRestartStall`), and types "Continue working" into it so the work goes on without the
 * developer. Each session start (a resume after Maestro restarted, or any later start) is checked
 * a few times over its first minute and prompted at most once. Returns a function that stops it.
 */
export function startRestartStallWatcher<Entry extends WatchedEntry>(
  deps: RestartStallWatcherDeps<Entry>
): () => void {
  const setTimer = deps.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer =
    deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  /** Pending checks of each watched session start, by conversation. */
  const watches = new Map<string, { timers: unknown[]; done: boolean }>();

  const current = (conversationId: string) =>
    deps.entries().find((entry) => entry.conversationId === conversationId);

  const stop = (conversationId: string) => {
    const watch = watches.get(conversationId);
    if (!watch) return;
    watch.done = true;
    for (const timer of watch.timers) clearTimer(timer);
    watches.delete(conversationId);
  };

  const check = async (conversationId: string, watch: { done: boolean }) => {
    const entry = current(conversationId);
    if (watch.done || !entry || !watched(entry) || entry.status === 'awaiting-input') return;
    const screen = await deps.readScreen(entry).catch(() => null);
    if (watch.done || !screen || !showsRestartStall(screen)) return;
    // One prompt per session start: whatever happens next is a normal turn.
    stop(conversationId);
    log.info('conductor: prompting an agent stalled by a restart', { conversationId });
    await deps.send(entry, RESTART_STALL_PROMPT).catch((error: unknown) =>
      log.warn('conductor: prompting an agent stalled by a restart failed', {
        conversationId,
        error,
      })
    );
  };

  const begin = (conversationId: string) => {
    stop(conversationId);
    const watch = { timers: [] as unknown[], done: false };
    watches.set(conversationId, watch);
    watch.timers = RESTART_STALL_CHECKS_MS.map((ms, index) =>
      setTimer(() => {
        void check(conversationId, watch).finally(() => {
          if (index === RESTART_STALL_CHECKS_MS.length - 1 && watches.get(conversationId) === watch)
            watches.delete(conversationId);
        });
      }, ms)
    );
  };

  // Sessions already running when Maestro starts were resumed (or reattached) by it.
  let active = new Set(
    deps
      .entries()
      .filter(watched)
      .map((entry) => entry.conversationId)
  );
  for (const conversationId of active) begin(conversationId);

  const dispose = reaction(
    () =>
      deps
        .entries()
        .filter(watched)
        .map((entry) => entry.conversationId),
    (ids) => {
      const next = new Set(ids);
      for (const conversationId of next) if (!active.has(conversationId)) begin(conversationId);
      for (const conversationId of active) if (!next.has(conversationId)) stop(conversationId);
      active = next;
    },
    { equals: comparer.structural }
  );

  return () => {
    dispose();
    for (const conversationId of [...watches.keys()]) stop(conversationId);
  };
}

/** The watcher over the canvas's agents, typing through the conductor's delivery lane. */
export function startCanvasRestartStallWatcher(canvas: {
  readonly agentEntries: readonly AgentTileEntry[];
}): () => void {
  return startRestartStallWatcher<AgentTileEntry>({
    entries: () => canvas.agentEntries,
    // Only a resumed session can carry the notices: fresh starts are not read at all.
    readScreen: async (entry) =>
      conversationRegistry.get(entry.taskId)?.isTuiSessionResumed(entry.conversationId)
        ? readTerminalRows(entry, SCREEN_ROWS)
        : null,
    send: (entry, text) => sendToAgent(entry, text),
  });
}
