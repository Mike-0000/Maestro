import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@core/primitives/agents/api';
import {
  codexLimitLineInReply,
  codexLimitLineInRollout,
  codexLimitLineInTerminal,
  createCodexLimitLine,
  findRolloutFile,
  lastTurnEnd,
} from './codex-usage-limit';

const THREAD = '01a26c46-1370-7e50-906e-43e592cd9eed';
const LIMIT_MESSAGE =
  'You’ve hit your usage limit. Upgrade to Pro or try again at Dec 19th, 2026 7:47 PM.';

let home: string;

const event = (payload: Record<string, unknown>, timestamp = '2026-12-12T10:00:00.000Z') =>
  JSON.stringify({ timestamp, type: 'event_msg', payload });
const limitEnd = event({
  type: 'task_complete',
  turn_id: 't2',
  last_agent_message: null,
  error: { message: LIMIT_MESSAGE, codex_error_info: 'usage_limit_exceeded' },
});
const normalEnd = event({ type: 'task_complete', turn_id: 't1', last_agent_message: 'done' });

async function writeRollout(day: string, lines: string[], thread = THREAD): Promise<string> {
  const dir = path.join(home, 'sessions', ...day.split('/'));
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `rollout-${day.replace(/\//g, '-')}T10-00-00-${thread}.jsonl`);
  await writeFile(file, `${lines.join('\n')}\n`);
  return file;
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'codex-rollout-'));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('codexLimitLineInRollout', () => {
  it('finds the limit error the newest turn ended with', async () => {
    await writeRollout('2026/12/12', [normalEnd, event({ type: 'task_started' }), limitEnd]);
    expect(await codexLimitLineInRollout(THREAD, home)).toBe(LIMIT_MESSAGE);
  });

  it('ignores a limit error of an earlier turn', async () => {
    await writeRollout('2026/12/12', [limitEnd, event({ type: 'task_started' }), normalEnd]);
    expect(await codexLimitLineInRollout(THREAD, home)).toBeNull();
  });

  it('reads only the end of a long rollout', async () => {
    const filler = event({ type: 'item_completed', item: { text: 'x'.repeat(2_000) } });
    await writeRollout('2026/12/12', [...Array.from({ length: 100 }, () => filler), limitEnd]);
    expect(await codexLimitLineInRollout(THREAD, home)).toBe(LIMIT_MESSAGE);
  });

  it('returns null when there is no rollout for the thread', async () => {
    await writeRollout('2026/12/12', [limitEnd], '99999999-0000-0000-0000-000000000000');
    expect(await codexLimitLineInRollout(THREAD, home)).toBeNull();
    expect(await codexLimitLineInRollout('../../etc', home)).toBeNull();
  });
});

describe('findRolloutFile', () => {
  it('looks in the newest day first', async () => {
    await writeRollout('2025/01/03', [normalEnd]);
    const newest = await writeRollout('2026/12/12', [normalEnd]);
    expect(await findRolloutFile(THREAD, home)).toBe(newest);
  });
});

describe('lastTurnEnd', () => {
  it('reads completed, failed and aborted turns, and skips a cut-off first line', () => {
    expect(lastTurnEnd(`partial line"}\n${normalEnd}`)).toEqual({
      status: 'completed',
      at: '2026-12-12T10:00:00.000Z',
    });
    expect(lastTurnEnd(limitEnd)).toMatchObject({
      status: 'failed',
      errorCode: 'usage_limit_exceeded',
    });
    expect(lastTurnEnd(event({ type: 'turn_aborted' }))).toMatchObject({ status: 'aborted' });
    expect(
      lastTurnEnd(event({ type: 'error', message: 'stream lost', codex_error_info: 'other' }))
    ).toMatchObject({ status: 'failed', errorCode: 'other', errorMessage: 'stream lost' });
    expect(lastTurnEnd('')).toBeNull();
  });
});

describe('text matchers', () => {
  it('finds the message in a reply and in a terminal, with either apostrophe', () => {
    expect(codexLimitLineInReply(`Working on it.\n■ ${LIMIT_MESSAGE}`)).toBe(
      LIMIT_MESSAGE.replace('’', "'")
    );
    expect(
      codexLimitLineInTerminal(
        `\u001b[31m■ You've hit your usage limit. Try again later.\u001b[39m\r\n› `
      )
    ).toBe("You've hit your usage limit. Try again later.");
    expect(codexLimitLineInReply('You have used 90% of your limit')).toBeNull();
    expect(codexLimitLineInTerminal(null)).toBeNull();
  });
});

describe('createCodexLimitLine', () => {
  const conversation = {
    conversationId: 'c1',
    projectId: 'p1',
    taskId: 't1',
    type: 'pty' as const,
    accountId: 'primary',
  };
  const stop: AgentEvent = {
    type: 'stop',
    providerId: 'codex',
    conversationId: 'c1',
    projectId: 'p1',
    taskId: 't1',
    timestamp: 0,
    payload: {},
  };

  it('prefers the rollout, then falls back to the screen', async () => {
    await writeRollout('2026/12/12', [limitEnd]);
    const terminalTail = vi.fn(async () => "You've hit your usage limit. later");
    const check = createCodexLimitLine({
      sessionsHome: home,
      threadId: async () => THREAD,
      terminalTail,
      lastChatReply: async () => null,
    });
    expect(await check(conversation, stop)).toBe(LIMIT_MESSAGE);
    expect(terminalTail).not.toHaveBeenCalled();

    const noThread = createCodexLimitLine({
      sessionsHome: home,
      threadId: async () => null,
      terminalTail,
      lastChatReply: async () => null,
    });
    expect(await noThread(conversation, stop)).toBe("You've hit your usage limit. later");
  });

  it('reads the chat reply for a chat conversation', async () => {
    const check = createCodexLimitLine({
      sessionsHome: home,
      threadId: async () => null,
      terminalTail: async () => null,
      lastChatReply: async () => LIMIT_MESSAGE,
    });
    expect(await check({ ...conversation, type: 'acp' }, stop)).toBe(
      LIMIT_MESSAGE.replace('’', "'")
    );
  });
});
