import { observable, runInAction } from 'mobx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrainRole } from '@core/features/viewers/api/browser/brain-role';
import { EMPTY_VIEWERS_STATE } from '@core/features/viewers/api/schemas';
import {
  RESTART_STALL_CHECKS_MS,
  RESTART_STALL_PROMPT,
  showsRestartStall,
  startRestartStallWatcher,
} from './restart-stall';
import { startWhenBrain } from './view/brain-work';

vi.mock('./agent-io', () => ({
  readTerminalRows: vi.fn(async () => null),
  sendToAgent: vi.fn(async () => {}),
}));

vi.mock('@core/features/conversations/api/browser/stores/conversation-registry', () => ({
  conversationRegistry: { get: () => undefined },
}));

vi.mock('@core/primitives/logging/browser/logger', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const RULE = '─'.repeat(60);
const FOOTER = [RULE, '> ', RULE, '  ? for shortcuts'];

function screen(...transcript: string[]): string[] {
  return [
    '⏺ Done: the analytics API is in place; the dashboard UI is next.',
    '',
    ...transcript,
    '',
    ...FOOTER,
  ];
}

describe('showsRestartStall', () => {
  it('sees a session left at its prompt by an unfinished background agent', () => {
    expect(
      showsRestartStall(
        screen(
          '⏺ Background agent "Admin analytics dashboard UI" didn\'t finish before the previous session ended'
        )
      )
    ).toBe(true);
  });

  it('sees the notice wrapped over several rows, with its details', () => {
    expect(
      showsRestartStall(
        screen(
          "⏺ 2 background agents didn't finish before the previous",
          '  session ended: "Admin analytics dashboard UI" (a1b2), "API tests"',
          '  (c3d4).',
          '  ⎿  They were running when the previous Claude Code process exited.'
        )
      )
    ).toBe(true);
  });

  it('sees the other notices that leave the session waiting on nothing', () => {
    expect(
      showsRestartStall(
        screen(
          '⏺ Background agent "API tests" finished before the previous session ended, but its result was never reported'
        )
      )
    ).toBe(true);
    expect(
      showsRestartStall(
        screen(
          '⏺ Background agent "API tests" from the previous session couldn\'t be restarted: transcript missing'
        )
      )
    ).toBe(true);
  });

  it('sees the older prompt box with side borders', () => {
    expect(
      showsRestartStall([
        '⏺ Background agent "API tests" didn\'t finish before the previous session ended',
        '',
        `╭${RULE}╮`,
        '│ >                                                          │',
        `╰${RULE}╯`,
      ])
    ).toBe(true);
  });

  it('leaves alone an agent that was restarted and will report by itself', () => {
    expect(
      showsRestartStall(
        screen('⏺ Background agent "API tests" was restarted after the previous session ended')
      )
    ).toBe(false);
  });

  it('leaves alone a notice that something came after', () => {
    expect(
      showsRestartStall(
        screen(
          '⏺ Background agent "API tests" didn\'t finish before the previous session ended',
          '',
          '> Continue working',
          '',
          '⏺ Picking the API tests back up.'
        )
      )
    ).toBe(false);
  });

  it('leaves alone a session that is working', () => {
    expect(
      showsRestartStall([
        '⏺ Background agent "API tests" didn\'t finish before the previous session ended',
        '',
        '✻ Thinking… (3s · esc to interrupt)',
        '',
        ...FOOTER,
      ])
    ).toBe(false);
  });

  it('leaves alone a screen without the notice or without a prompt', () => {
    expect(showsRestartStall(screen('⏺ All tests pass.'))).toBe(false);
    expect(
      showsRestartStall([
        '⏺ Background agent "API tests" didn\'t finish before the previous session ended',
        'Do you want to proceed?',
        '❯ 1. Yes',
      ])
    ).toBe(false);
    expect(showsRestartStall([])).toBe(false);
  });

  it('leaves alone a notice scrolled far above the prompt', () => {
    const filler = Array.from({ length: 14 }, (_, index) => `  line ${index} of a long reply`);
    expect(
      showsRestartStall(
        screen(
          '⏺ Background agent "API tests" didn\'t finish before the previous session ended',
          ...filler
        )
      )
    ).toBe(false);
  });
});

type Entry = {
  conversationId: string;
  providerId: string;
  type: 'pty' | 'acp';
  sessionActive: boolean;
  status: 'idle' | 'working' | 'awaiting-input' | 'completed' | 'error';
};

const STALLED = screen(
  '⏺ Background agent "Admin analytics dashboard UI" didn\'t finish before the previous session ended'
);

describe('startRestartStallWatcher', () => {
  let entries: Entry[];
  let screens: Map<string, string[] | null>;
  let send: ReturnType<typeof vi.fn>;
  let stop: (() => void) | undefined;

  const entry = (overrides: Partial<Entry> = {}): Entry => ({
    conversationId: 'c1',
    providerId: 'claude',
    type: 'pty',
    sessionActive: true,
    status: 'working',
    ...overrides,
  });

  const start = (initial: Entry[]) => {
    entries = observable.array(initial, { deep: false });
    stop = startRestartStallWatcher<Entry>({
      entries: () => entries,
      readScreen: async (watched) => screens.get(watched.conversationId) ?? null,
      send: send as unknown as (entry: Entry, text: string) => Promise<void>,
    });
  };

  const replace = (next: Entry[]) => runInAction(() => entries.splice(0, entries.length, ...next));

  beforeEach(() => {
    vi.useFakeTimers();
    screens = new Map();
    send = vi.fn(async () => {});
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    vi.useRealTimers();
  });

  it('tells a session resumed into the stall to continue, once', async () => {
    screens.set('c1', STALLED);
    start([entry()]);
    await vi.advanceTimersByTimeAsync(RESTART_STALL_CHECKS_MS.at(-1)!);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'c1' }),
      RESTART_STALL_PROMPT
    );
    expect(RESTART_STALL_PROMPT).toBe('Continue working');
  });

  it('waits for the notice to appear within the checks after a start', async () => {
    start([entry({ sessionActive: false })]);
    replace([entry()]);
    await vi.advanceTimersByTimeAsync(RESTART_STALL_CHECKS_MS[1]!);
    expect(send).not.toHaveBeenCalled();
    screens.set('c1', STALLED);
    await vi.advanceTimersByTimeAsync(RESTART_STALL_CHECKS_MS.at(-1)!);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('checks again after the next session start', async () => {
    screens.set('c1', STALLED);
    start([entry()]);
    await vi.advanceTimersByTimeAsync(RESTART_STALL_CHECKS_MS.at(-1)!);
    replace([entry({ sessionActive: false })]);
    replace([entry()]);
    await vi.advanceTimersByTimeAsync(RESTART_STALL_CHECKS_MS[0]!);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('stops checking a session that ended', async () => {
    start([entry()]);
    replace([entry({ sessionActive: false })]);
    screens.set('c1', STALLED);
    await vi.advanceTimersByTimeAsync(RESTART_STALL_CHECKS_MS.at(-1)!);
    expect(send).not.toHaveBeenCalled();
  });

  it('leaves alone chat agents, other providers, and agents asking for permission', async () => {
    for (const id of ['acp', 'codex', 'asking']) screens.set(id, STALLED);
    start([
      entry({ conversationId: 'acp', type: 'acp' }),
      entry({ conversationId: 'codex', providerId: 'codex' }),
      entry({ conversationId: 'asking', status: 'awaiting-input' }),
    ]);
    await vi.advanceTimersByTimeAsync(RESTART_STALL_CHECKS_MS.at(-1)!);
    expect(send).not.toHaveBeenCalled();
  });

  it('does nothing after it is stopped', async () => {
    screens.set('c1', STALLED);
    start([entry()]);
    stop?.();
    stop = undefined;
    await vi.advanceTimersByTimeAsync(RESTART_STALL_CHECKS_MS.at(-1)!);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('with several viewers', () => {
  afterEach(() => vi.useRealTimers());

  it('is not started on a view, and starts once when the page becomes the brain', async () => {
    vi.useFakeTimers();
    const send = vi.fn(async () => {});
    const entries = observable.array<Entry>(
      [
        {
          conversationId: 'c1',
          providerId: 'claude',
          type: 'pty',
          sessionActive: true,
          status: 'working',
        },
      ],
      { deep: false }
    );
    const role = new BrainRole({ viewerId: 'me', released: async () => {}, reload: vi.fn() });
    const start = vi.fn(() =>
      startRestartStallWatcher<Entry>({
        entries: () => entries,
        readScreen: async () => STALLED,
        send,
      })
    );
    const unregister = startWhenBrain((work) => role.whenBrain(work), [start]);
    role.applyState({ ...EMPTY_VIEWERS_STATE, epoch: 1, holder: 'other' });
    await vi.advanceTimersByTimeAsync(RESTART_STALL_CHECKS_MS.at(-1)!);
    expect(start).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    role.applyState({ ...EMPTY_VIEWERS_STATE, epoch: 2, holder: 'me' });
    role.applyState({ ...EMPTY_VIEWERS_STATE, epoch: 2, holder: 'me' });
    await vi.advanceTimersByTimeAsync(RESTART_STALL_CHECKS_MS.at(-1)!);
    expect(start).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    unregister();
  });
});
