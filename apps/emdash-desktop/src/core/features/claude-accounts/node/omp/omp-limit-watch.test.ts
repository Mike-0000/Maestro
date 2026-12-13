import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@core/primitives/agents/api';
import {
  createOmpSessionLimitCheck,
  OMP_ALL_ACCOUNTS_LIMIT_MESSAGE,
  OMP_LIMIT_NOTICE_COOLDOWN_MS,
  OmpLimitWatch,
  type OmpLimitWatchDeps,
  type OmpWatchedConversation,
} from './omp-limit-watch';

const CONVERSATION: OmpWatchedConversation = {
  conversationId: 'c1',
  projectId: 'p1',
  taskId: 't1',
  accountId: 'primary',
  sessionId: 'session-1',
  local: true,
};

function event(type: AgentEvent['type'], providerId = 'oh-my-pi'): AgentEvent {
  return {
    type,
    providerId,
    projectId: 'p1',
    taskId: 't1',
    conversationId: 'c1',
    timestamp: 0,
    payload: {},
  };
}

function watch(overrides: Partial<OmpLimitWatchDeps> = {}) {
  let now = 0;
  const emit = vi.fn();
  const limitReached = vi.fn(async () => true);
  const instance = new OmpLimitWatch({
    describe: async () => CONVERSATION,
    limitReached,
    emit,
    logger: { info: vi.fn(), warn: vi.fn() },
    now: () => now,
    ...overrides,
  });
  return { instance, emit, limitReached, advance: (ms: number) => (now += ms) };
}

describe('OmpLimitWatch', () => {
  it('reports a turn that failed with every account at its limit, once per cooldown', async () => {
    const { instance, emit, advance } = watch();
    instance.handleAgentEvent(event('stop'));
    await instance.idle();
    expect(emit).toHaveBeenCalledWith({
      type: 'limit-unhandled',
      conversationId: 'c1',
      projectId: 'p1',
      taskId: 't1',
      accountId: 'primary',
      reason: 'no-eligible-account',
      message: OMP_ALL_ACCOUNTS_LIMIT_MESSAGE,
    });
    instance.handleAgentEvent(event('error'));
    await instance.idle();
    expect(emit).toHaveBeenCalledTimes(1);
    advance(OMP_LIMIT_NOTICE_COOLDOWN_MS);
    instance.handleAgentEvent(event('stop'));
    await instance.idle();
    expect(emit).toHaveBeenCalledTimes(2);
  });

  it('ignores other providers, other events, remote conversations and other stops', async () => {
    const { instance, emit, limitReached } = watch();
    instance.handleAgentEvent(event('stop', 'codex'));
    instance.handleAgentEvent(event('start'));
    instance.handleAgentEvent(event('notification'));
    await instance.idle();
    expect(limitReached).not.toHaveBeenCalled();

    const remote = watch({ describe: async () => ({ ...CONVERSATION, local: false }) });
    remote.instance.handleAgentEvent(event('stop'));
    await remote.instance.idle();
    expect(remote.limitReached).not.toHaveBeenCalled();

    const ordinary = watch({ limitReached: async () => false });
    ordinary.instance.handleAgentEvent(event('stop'));
    await ordinary.instance.idle();
    expect(ordinary.emit).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });
});

describe('createOmpSessionLimitCheck', () => {
  it('reads the session file for the limit error', async () => {
    const agentDir = await mkdtemp(path.join(tmpdir(), 'omp-limit-'));
    try {
      const file = path.join(
        agentDir,
        'sessions',
        '--x--',
        '2026-12-12T10-00-00-000Z_session-1.jsonl'
      );
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(
        file,
        `${JSON.stringify({
          type: 'message',
          timestamp: '2026-12-12T10:00:00.000Z',
          message: {
            role: 'assistant',
            stopReason: 'error',
            errorMessage: 'Codex error event: x (code=usage_limit_reached)',
          },
        })}\n`
      );
      const check = createOmpSessionLimitCheck({ agentDir: async () => agentDir });
      expect(await check(CONVERSATION)).toBe(true);
      expect(await check({ ...CONVERSATION, sessionId: 'other-1' })).toBe(false);
      expect(await check({ ...CONVERSATION, sessionId: null })).toBe(false);
    } finally {
      await rm(agentDir, { recursive: true, force: true });
    }
  });
});
