import { hostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createConversation } from './createConversation';

vi.mock('@core/features/conversations/api/node', () => ({
  conversationWireEvents: { emit: vi.fn() },
}));
vi.mock('@core/features/conversations/api/node/conversation-events', () => ({
  conversationEvents: { _emit: vi.fn() },
}));
vi.mock('@core/services/app-db/node/pokes', () => ({
  appDbPokes: { conversations: { poke: vi.fn() } },
}));
vi.mock('./launch-tui-conversation', () => ({
  launchTuiConversation: vi.fn(async () => ({
    conversation: { id: 'conv-1' },
    outcome: 'started',
  })),
}));

const conversationRow = {
  id: 'conv-1',
  projectId: 'project-1',
  taskId: 'task-1',
  title: 'Chat',
  provider: 'claude-code',
  type: 'acp',
  config: { version: '1', type: 'acp' },
  isInitialConversation: false,
  agentStatus: null,
  agentStatusSeen: 1,
  createdAt: '2026-01-01 00:00:00',
  updatedAt: '2026-01-01 00:00:00',
  providerSessionId: null,
  cwd: '/work/repo',
  workspacePath: '/work/repo',
  idRegime: 'provider-minted',
  lastSessionActivityAt: '2026-01-01T00:00:00.000Z',
  observedStatus: null,
  lastObservedAt: null,
  origin: 'registered',
  location: 'local',
  sshConnectionId: null,
  untrackedAt: null,
};

function fakeDatabase(options: { failInsert?: boolean } = {}) {
  const inserted: unknown[] = [];
  return {
    inserted,
    select: vi.fn(() => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ id: 'other-conv', workspaceId: 'workspace-1' }],
          // Registry purge's tracked-rows check: untrack always ran first, so none remain.
          all: () => [],
        }),
      }),
    })),
    insert: vi.fn(() => ({
      values: (values: unknown) => ({
        onConflictDoUpdate: () => ({
          returning: () => ({
            get: () => {
              if (options.failInsert) throw new Error('constraint violation');
              inserted.push(values);
              return { ...conversationRow, ...(values as object) };
            },
          }),
        }),
      }),
    })),
    delete: vi.fn(() => ({
      where: () => ({ execute: async () => {}, run: () => ({ changes: 1 }) }),
    })),
    update: vi.fn(() => ({
      set: () => ({ where: () => ({ run: () => ({ changes: 1 }) }) }),
    })),
  };
}

const hostConversations = {
  create: vi.fn(async (input: { id: string }) => ({ success: true as const, data: input })),
  delete: vi.fn(async () => ({ success: true as const, data: undefined })),
};
const runtimes = {
  client: vi.fn(async () => ({
    success: true as const,
    data: { conversations: hostConversations },
  })),
} as never;

function dependencies(overrides: Partial<Parameters<typeof createConversation>[1]> = {}) {
  return {
    db: fakeDatabase() as never,
    telemetry: { capture: vi.fn() },
    taskSessions: { getTask: vi.fn() },
    withCompensation: (async ({ action, compensate }) => {
      try {
        return await action();
      } catch (error) {
        await compensate();
        throw error;
      }
    }) as Parameters<typeof createConversation>[1]['withCompensation'],
    runtimes,
    hostIsReachable: vi.fn(() => true),
    workspaceIdentity: {
      resolve: vi.fn(async () => ({ host: LOCAL_HOST_REF, path: '/work/repo' })),
    },
    ...overrides,
  };
}

const baseParams = {
  projectId: 'project-1',
  taskId: 'task-1',
  provider: 'claude-code',
  title: 'Chat',
  type: 'acp' as const,
  id: 'conv-1',
};

/** Host-first additional-conversation creation (spec §6.2-6.3). */
describe('createConversation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('registers the host record before the client row, with the workspace path frozen', async () => {
    const deps = dependencies();
    const conversation = await createConversation(
      { ...baseParams, initialQueue: [{ text: 'hello' }] },
      deps
    );

    expect(conversation.id).toBe('conv-1');
    expect(hostConversations.create).toHaveBeenCalledTimes(1);
    const hostInput = hostConversations.create.mock.calls[0][0] as Record<string, unknown>;
    expect(hostInput).toMatchObject({
      conversationId: 'conv-1',
      cwd: '/work/repo',
      workspacePath: '/work/repo',
      idRegime: 'provider-minted',
      config: expect.objectContaining({ initialQueue: [{ text: 'hello' }] }),
    });
    const db = deps.db as unknown as ReturnType<typeof fakeDatabase>;
    expect(hostConversations.create.mock.invocationCallOrder[0]).toBeLessThan(
      db.insert.mock.invocationCallOrder[0]
    );
    expect(db.inserted[0]).toMatchObject({ cwd: '/work/repo', workspacePath: '/work/repo' });
  });

  it('stores provider-native ACP configuration defaults', async () => {
    await createConversation(
      {
        ...baseParams,
        model: 'sonnet',
        modeId: 'agent-full-access',
        effort: 'high',
        collaborationMode: 'plan',
      },
      dependencies()
    );

    expect(hostConversations.create).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          model: 'sonnet',
          modeId: 'agent-full-access',
          effort: 'high',
          collaborationMode: 'plan',
        }),
      })
    );
  });

  it('refuses creation against an unreachable remote host before touching the host or DB', async () => {
    const deps = dependencies({
      hostIsReachable: vi.fn(() => false),
      workspaceIdentity: {
        resolve: vi.fn(async () => ({ host: hostRef('remote', 'conn-1'), path: '/work/repo' })),
      },
    });

    await expect(createConversation(baseParams, deps)).rejects.toThrow(
      'The workspace host is offline'
    );
    expect(hostConversations.create).not.toHaveBeenCalled();
    expect((deps.db as unknown as ReturnType<typeof fakeDatabase>).insert).not.toHaveBeenCalled();
  });

  it('compensates with a direct host delete when the client insert fails', async () => {
    const deps = dependencies({ db: fakeDatabase({ failInsert: true }) as never });

    await expect(createConversation(baseParams, deps)).rejects.toThrow('constraint violation');
    expect(hostConversations.create).toHaveBeenCalledTimes(1);
    expect(hostConversations.delete).toHaveBeenCalledWith({ conversationId: 'conv-1' });
  });

  it('fails without a client insert when host registration fails', async () => {
    hostConversations.create.mockResolvedValueOnce({
      success: false,
      error: { type: 'immutable-field-mismatch', message: 'id reuse' },
    } as never);
    const deps = dependencies();

    await expect(createConversation(baseParams, deps)).rejects.toThrow('id reuse');
    expect((deps.db as unknown as ReturnType<typeof fakeDatabase>).insert).not.toHaveBeenCalled();
    expect(hostConversations.delete).not.toHaveBeenCalled();
  });

  it('rolls back both the client row and the host record when the PTY launch fails', async () => {
    const { launchTuiConversation } = await import('./launch-tui-conversation');
    vi.mocked(launchTuiConversation).mockRejectedValueOnce(new Error('spawn failed'));
    const deps = dependencies();

    await expect(createConversation({ ...baseParams, type: 'pty' as const }, deps)).rejects.toThrow(
      'spawn failed'
    );
    expect((deps.db as unknown as ReturnType<typeof fakeDatabase>).delete).toHaveBeenCalled();
    expect(hostConversations.delete).toHaveBeenCalledWith({ conversationId: 'conv-1' });
  });

  describe('Claude accounts', () => {
    const claudeParams = { ...baseParams, provider: 'claude' };
    const hostConfig = () =>
      (hostConversations.create.mock.calls[0][0] as unknown as { config: Record<string, unknown> })
        .config;

    it('records the default account on a Claude conversation created without a choice', async () => {
      const resolveClaudeAccountId = vi.fn(async () => 'account-1');

      const conversation = await createConversation(
        claudeParams,
        dependencies({ resolveClaudeAccountId })
      );

      expect(resolveClaudeAccountId).toHaveBeenCalledWith(undefined);
      expect(hostConfig()).toMatchObject({ claudeAccountId: 'account-1' });
      expect(conversation.claudeAccountId).toBe('account-1');
    });

    it('passes an explicit choice to the resolver, for terminal conversations too', async () => {
      const resolveClaudeAccountId = vi.fn(async (explicit?: string) => explicit ?? 'primary');

      await createConversation(
        { ...claudeParams, type: 'pty' as const, claudeAccountId: 'account-2' },
        dependencies({ resolveClaudeAccountId })
      );

      expect(resolveClaudeAccountId).toHaveBeenCalledWith('account-2');
      expect(hostConfig()).toMatchObject({ type: 'pty', claudeAccountId: 'account-2' });
    });

    it('records nothing for other providers', async () => {
      const resolveClaudeAccountId = vi.fn(async () => 'account-1');

      await createConversation(
        { ...baseParams, provider: 'codex', claudeAccountId: 'account-1' },
        dependencies({ resolveClaudeAccountId })
      );

      expect(resolveClaudeAccountId).not.toHaveBeenCalled();
      expect(hostConfig()).not.toHaveProperty('claudeAccountId');
    });

    it('records the ChatGPT account on a Codex conversation, and only there', async () => {
      const resolveCodexAccountId = vi.fn(async (explicit?: string) => explicit ?? 'codex-1');
      const resolveClaudeAccountId = vi.fn(async () => 'account-1');

      await createConversation(
        { ...baseParams, provider: 'codex', type: 'pty' as const, codexAccountId: 'codex-2' },
        dependencies({ resolveCodexAccountId, resolveClaudeAccountId })
      );

      expect(resolveCodexAccountId).toHaveBeenCalledWith('codex-2');
      expect(resolveClaudeAccountId).not.toHaveBeenCalled();
      expect(hostConfig()).toMatchObject({ type: 'pty', codexAccountId: 'codex-2' });
      expect(hostConfig()).not.toHaveProperty('claudeAccountId');
    });

    it('returns the ChatGPT account on a new Codex chat conversation', async () => {
      const resolveCodexAccountId = vi.fn(async () => 'codex-1');

      const conversation = await createConversation(
        { ...baseParams, provider: 'codex' },
        dependencies({ resolveCodexAccountId })
      );

      expect(resolveCodexAccountId).toHaveBeenCalledWith(undefined);
      expect(hostConfig()).toMatchObject({ type: 'acp', codexAccountId: 'codex-1' });
      expect(conversation.codexAccountId).toBe('codex-1');
    });

    it('records no ChatGPT account on a Claude conversation', async () => {
      const resolveCodexAccountId = vi.fn(async () => 'codex-1');

      await createConversation(
        { ...claudeParams, codexAccountId: 'codex-1' },
        dependencies({ resolveCodexAccountId })
      );

      expect(resolveCodexAccountId).not.toHaveBeenCalled();
      expect(hostConfig()).not.toHaveProperty('codexAccountId');
    });

    it('records the preferred account on an Oh My Pi conversation, and only there', async () => {
      const resolveOmpAccountId = vi.fn(async (explicit?: string) => explicit ?? 'primary');
      const resolveCodexAccountId = vi.fn(async () => 'codex-1');

      await createConversation(
        { ...baseParams, provider: 'oh-my-pi', type: 'pty' as const, ompAccountId: 'plus-hash' },
        dependencies({ resolveOmpAccountId, resolveCodexAccountId })
      );

      expect(resolveOmpAccountId).toHaveBeenCalledWith('plus-hash');
      expect(resolveCodexAccountId).not.toHaveBeenCalled();
      expect(hostConfig()).toMatchObject({ type: 'pty', ompAccountId: 'plus-hash' });
      expect(hostConfig()).not.toHaveProperty('codexAccountId');
    });

    it('records the default (Automatic) on a new Oh My Pi chat conversation', async () => {
      const resolveOmpAccountId = vi.fn(async () => 'primary');

      const conversation = await createConversation(
        { ...baseParams, provider: 'oh-my-pi' },
        dependencies({ resolveOmpAccountId })
      );

      expect(resolveOmpAccountId).toHaveBeenCalledWith(undefined);
      expect(hostConfig()).toMatchObject({ type: 'acp', ompAccountId: 'primary' });
      expect(conversation.ompAccountId).toBe('primary');
    });

    it('records no Oh My Pi account on other providers', async () => {
      const resolveOmpAccountId = vi.fn(async () => 'plus-hash');

      await createConversation(
        { ...baseParams, provider: 'codex', ompAccountId: 'plus-hash' },
        dependencies({ resolveOmpAccountId })
      );

      expect(resolveOmpAccountId).not.toHaveBeenCalled();
      expect(hostConfig()).not.toHaveProperty('ompAccountId');
    });
  });
});
