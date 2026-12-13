import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import type { TuiSessionState } from '@emdash/core/runtimes/tui-agents/api';
import { ok } from '@emdash/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  createCodexAccountMoveRuntime,
  createOmpAccountMoveRuntime,
  RESUME_QUIET_MS,
  RESUME_SETTLE_MS,
  RESUME_TIMEOUT_MS,
  waitForTerminalSession,
} from './claude-account-move-runtime';

const hostClient = vi.hoisted(() => vi.fn());
vi.mock('./host-mutation', () => ({ resolveConversationHostClient: hostClient }));
vi.mock('@core/features/conversations/api/node/registry', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createConversationRegistry: () => ({ refresh: () => {} }),
}));

function state(overrides: Partial<TuiSessionState> = {}): TuiSessionState {
  return {
    conversationId: 'c1',
    providerId: 'claude',
    sessionId: 'session-1',
    status: 'running',
    cols: 80,
    rows: 24,
    resume: { requested: true, outcome: 'resumed' },
    startedAt: 0,
    ...overrides,
  };
}

/** A clock that advances only when the waiter sleeps, and a session that changes over time. */
function run(timeline: (elapsed: number) => TuiSessionState | undefined, resuming = true) {
  let now = 0;
  return waitForTerminalSession(async () => timeline(now), resuming, {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  }).then((result) => ({ result, elapsed: now }));
}

describe('waitForTerminalSession', () => {
  it('waits past the fallback window and for quiet output before calling it resumed', async () => {
    const { result, elapsed } = await run((now) =>
      state({ lastOutputAt: Math.min(now, RESUME_SETTLE_MS + 500) })
    );

    expect(result.success).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(RESUME_SETTLE_MS + 500 + RESUME_QUIET_MS);
  });

  it('fails when the runtime replaced the resumed session with a fresh one', async () => {
    const { result } = await run((now) =>
      now < 3_000
        ? state()
        : state({ resume: { requested: true, outcome: 'fresh-fallback', reason: 'exited' } })
    );

    expect(result).toEqual({
      success: false,
      error: 'Claude Code could not find the saved session under the new account',
    });
  });

  it('does not treat a first start as a failed resume', async () => {
    const { result } = await run(
      () => state({ resume: { requested: true, outcome: 'fresh-fallback' } }),
      false
    );

    expect(result.success).toBe(true);
  });

  it('fails when the session exited, or never came up in time', async () => {
    expect((await run(() => state({ status: 'exited' }))).result.success).toBe(false);
    const missing = await run(() => undefined);
    expect(missing.result.success).toBe(false);
    expect(missing.elapsed).toBeGreaterThanOrEqual(RESUME_TIMEOUT_MS);
  });

  it('accepts a session that is still drawing at the timeout but running', async () => {
    const { result } = await run((now) => state({ lastOutputAt: now }));

    expect(result.success).toBe(true);
  });
});

describe('createCodexAccountMoveRuntime', () => {
  const launch = {
    accountId: 'codex-1',
    configDir: '/data/codex-accounts/codex-1',
    sqliteHome: '/home/user/.codex',
  };

  function harness() {
    const row = {
      projectId: 'p1',
      taskId: 't1',
      provider: 'codex',
      type: 'acp',
      config: { version: '1', type: 'acp', claudeAccountId: 'stale-claude' },
      sessionId: 'thread-1',
      location: 'local',
      sshConnectionId: null,
      taskType: 'task',
    };
    const db = {
      select: vi.fn(() => ({
        from: () => ({ leftJoin: () => ({ where: () => ({ limit: async () => [row] }) }) }),
      })),
    };
    const updateConfig = vi.fn(async ({ config }: { config: Record<string, unknown> }) =>
      ok({ config, updatedAt: 1 })
    );
    hostClient.mockResolvedValue({ row, host: LOCAL_HOST_REF, client: { updateConfig } });
    const acpInput = {
      conversationId: 'c1',
      providerId: 'codex',
      cwd: '/work',
      sessionId: 'thread-1',
    };
    const terminate = vi.fn(async () => ok());
    const attach = vi.fn(async () => ok());
    const loadHistory = vi.fn(async () => ok({ turns: [], unavailable: false }));
    const acp = {
      sessions: {
        state: () => ({
          snapshot: async () => ({ data: { c1: { suspended: false, lifecycle: 'ready' } } }),
        }),
      },
      terminate,
      attach,
      loadHistory,
    };
    const prepare = vi.fn(async () => {});
    const resolveTarget = vi.fn(async () => ({ acpInput, codexAccount: launch }));
    const mover = createCodexAccountMoveRuntime({
      db: db as never,
      runtimes: { client: async () => ok({ acp }) } as never,
      hostIsReachable: () => true,
      projects: { requireAttached: () => ok({}) } as never,
      taskSessions: { getTask: () => undefined } as never,
      resolveTarget: resolveTarget as never,
      codexAccounts: {
        prepare,
        list: async () => ({
          accounts: [
            { id: 'primary', label: 'primary', kind: 'primary', loggedIn: true },
            { id: 'codex-1', label: 'work', kind: 'extra', loggedIn: true },
          ],
          defaultAccountId: 'primary',
        }),
        resolveAccountId: async (explicit) => explicit ?? 'primary',
      },
      getProviderConfig: async () => undefined,
      logger: { info: vi.fn(), warn: vi.fn() },
    });
    return { mover, updateConfig, prepare, terminate, attach, loadHistory, acpInput };
  }

  it('records the ChatGPT account and resumes the chat session under it', async () => {
    const h = harness();

    const result = await h.mover.move({
      conversationId: 'c1',
      accountId: 'codex-1',
      reason: 'manual',
    });

    expect(result).toEqual(
      ok({
        conversationId: 'c1',
        fromAccountId: 'primary',
        toAccountId: 'codex-1',
        restarted: true,
        followUpSent: false,
      })
    );
    // Only the Codex field changes; a Claude field is left as it was.
    expect(h.updateConfig).toHaveBeenCalledWith({
      conversationId: 'c1',
      config: {
        version: '1',
        type: 'acp',
        claudeAccountId: 'stale-claude',
        codexAccountId: 'codex-1',
      },
    });
    expect(h.prepare).toHaveBeenCalledWith(launch);
    expect(h.terminate).toHaveBeenCalledWith({ conversationId: 'c1' });
    expect(h.attach).toHaveBeenCalledWith(h.acpInput);
    expect(h.loadHistory).toHaveBeenCalledWith({ conversationId: 'c1', limit: 1 });
  });
});

describe('createOmpAccountMoveRuntime', () => {
  const plus = 'a'.repeat(64);
  const launch = { accountId: plus, overlayPath: '/data/omp-accounts/overlays/aaaa.yml' };

  function harness() {
    const row = {
      projectId: 'p1',
      taskId: 't1',
      provider: 'oh-my-pi',
      type: 'acp',
      config: { version: '1', type: 'acp', codexAccountId: 'stale-codex' },
      sessionId: 'omp-session-1',
      location: 'local',
      sshConnectionId: null,
      taskType: 'task',
    };
    const db = {
      select: vi.fn(() => ({
        from: () => ({ leftJoin: () => ({ where: () => ({ limit: async () => [row] }) }) }),
      })),
    };
    const updateConfig = vi.fn(async ({ config }: { config: Record<string, unknown> }) =>
      ok({ config, updatedAt: 1 })
    );
    hostClient.mockResolvedValue({ row, host: LOCAL_HOST_REF, client: { updateConfig } });
    const acpInput = {
      conversationId: 'c1',
      providerId: 'oh-my-pi',
      cwd: '/work',
      sessionId: 'omp-session-1',
    };
    const terminate = vi.fn(async () => ok());
    const attach = vi.fn(async () => ok());
    const loadHistory = vi.fn(async () => ok({ turns: [], unavailable: false }));
    const acp = {
      sessions: {
        state: () => ({
          snapshot: async () => ({ data: { c1: { suspended: false, lifecycle: 'ready' } } }),
        }),
      },
      terminate,
      attach,
      loadHistory,
    };
    const prepare = vi.fn(async () => {});
    const resolveTarget = vi.fn(async () => ({ acpInput, ompAccount: launch }));
    const mover = createOmpAccountMoveRuntime({
      db: db as never,
      runtimes: { client: async () => ok({ acp }) } as never,
      hostIsReachable: () => true,
      projects: { requireAttached: () => ok({}) } as never,
      taskSessions: { getTask: () => undefined } as never,
      resolveTarget: resolveTarget as never,
      ompAccounts: {
        prepare,
        list: async () => ({
          accounts: [
            { id: 'primary', label: 'Automatic', kind: 'primary', loggedIn: true },
            { id: plus, label: 'plus', kind: 'extra', loggedIn: true },
          ],
          defaultAccountId: 'primary',
        }),
        resolveAccountId: async (explicit) => explicit ?? 'primary',
      },
      getProviderConfig: async () => undefined,
      logger: { info: vi.fn(), warn: vi.fn() },
    });
    return { mover, updateConfig, prepare, terminate, attach, loadHistory, acpInput };
  }

  it('records the preferred account and reloads the same chat session with its overlay', async () => {
    const h = harness();

    const result = await h.mover.move({ conversationId: 'c1', accountId: plus, reason: 'manual' });

    expect(result).toEqual(
      ok({
        conversationId: 'c1',
        fromAccountId: 'primary',
        toAccountId: plus,
        restarted: true,
        followUpSent: false,
      })
    );
    expect(h.updateConfig).toHaveBeenCalledWith({
      conversationId: 'c1',
      config: { version: '1', type: 'acp', codexAccountId: 'stale-codex', ompAccountId: plus },
    });
    expect(h.prepare).toHaveBeenCalledWith(launch);
    expect(h.terminate).toHaveBeenCalledWith({ conversationId: 'c1' });
    expect(h.attach).toHaveBeenCalledWith(h.acpInput);
    expect(h.loadHistory).toHaveBeenCalledWith({ conversationId: 'c1', limit: 1 });
  });
});
