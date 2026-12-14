import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentTileEntry,
  CanvasStore,
} from '@core/features/canvas/api/browser/stores/canvas-store';
import { DEFAULT_CONDUCTOR_SETTINGS, type ConductorStatus } from '../api/contract';
import { ConductorStore, type ConductorVoicePort } from './conductor-store';
import type * as Roster from './roster';

// The account tools of the voice conductor: spawn_agent on an account of the agent's own provider
// (Claude, or ChatGPT for Codex), move_agent_account, and agent_diagnostics.

const mocks = vi.hoisted(() => ({
  spawnAgentTask: vi.fn(async () => ({
    taskId: 'task-1',
    conversationId: 'conv-1',
    promptDeferred: false,
    taskName: 'Fix login',
    notes: [] as string[],
  })),
  resolveAccountChoice: vi.fn(),
  describeConversationDiagnostics: vi.fn(async () => 'DIAGNOSTICS'),
  restart: vi.fn(async () => 'Started the conversation on Team (it was on Personal).'),
  conversations: new Map<string, { data: Record<string, unknown> }>(),
}));

vi.mock('../api/browser/client', () => ({
  getConductorClient: async () => ({
    runTurn: vi.fn(),
    appendLog: vi.fn(async () => {}),
    appendTrace: vi.fn(async () => {}),
    getStatus: vi.fn(),
  }),
}));
vi.mock('@core/features/canvas/contributions/browser/app-stores', () => ({
  getCanvasBrowserHost: vi.fn(),
}));
vi.mock('@core/features/browser/api/browser/client', () => ({ getBrowserClient: vi.fn() }));
vi.mock('@core/features/agents/api/browser/client', () => ({ getAgentsClient: vi.fn() }));
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskManagerStore: vi.fn(),
  getTaskStore: vi.fn(),
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectStore: vi.fn(),
  projectData: vi.fn(() => null),
  getProjectManagerStore: vi.fn(() => ({ projects: new Map([['proj', { name: 'Chorus' }]]) })),
}));
vi.mock('@core/primitives/logging/browser/logger', () => ({
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('@core/features/claude-accounts/contributions/browser/conductor-accounts', () => ({
  accountsProviderOf: (providerId: string) =>
    providerId === 'claude' || providerId === 'codex' ? providerId : null,
  resolveAccountChoice: mocks.resolveAccountChoice,
  describeConversationDiagnostics: mocks.describeConversationDiagnostics,
  getClaudeAccountContextLines: () => [],
  getCodexAccountContextLines: () => [],
}));
vi.mock('@core/features/conversations/api/browser/stores/conversation-registry', () => ({
  conversationRegistry: {
    get: () => ({ conversations: mocks.conversations }),
  },
}));
vi.mock('./chat-conductor/agent-port', () => ({
  addChatTab: vi.fn(),
  chatName: () => 'Chat',
  createTaskAgentPort: () => ({ restart: mocks.restart }),
}));
vi.mock('./spawn', () => ({
  agentMetadata: vi.fn(async () => []),
  openProjects: vi.fn(() => [{ id: 'proj', name: 'Chorus' }]),
  resolveProjectId: vi.fn(() => 'proj'),
  resolveProviderId: vi.fn(async (reference: string) => reference.trim().toLowerCase()),
  resolveSpokenProject: vi.fn(() => ({ ok: true, id: 'proj' })),
  spawnAgentTask: mocks.spawnAgentTask,
  startAgentSession: vi.fn(async () => false),
}));
vi.mock('./focus-spawned-agent', () => ({ focusSpawnedAgent: vi.fn(() => () => {}) }));
vi.mock('./roster', async (importOriginal) => ({
  ...(await importOriginal<typeof Roster>()),
  installedProviders: vi.fn(async () => []),
  currentProject: vi.fn(() => null),
  buildContext: vi.fn(() => '(canvas)'),
}));

const team = { id: 'c1', label: 'Team' };
const work = { id: 'a1', label: 'Work' };

function setup() {
  const canvas = {
    agentEntries: [],
    visibleAgentEntries: [],
    claimSpokenName: () => 'Atlas',
    releaseSpokenName: vi.fn(),
  } as unknown as CanvasStore;
  const voice = {
    muted: false,
    say: vi.fn(),
    announce: vi.fn(),
    setMuted: vi.fn(),
    setTranscriptHandler: vi.fn(),
    setTraceHandler: vi.fn(),
    setVocabularyProvider: vi.fn(),
  } as ConductorVoicePort;
  const store = new ConductorStore(canvas, voice);
  store.status = {
    configured: true,
    jevReady: false,
    settings: DEFAULT_CONDUCTOR_SETTINGS,
  } as unknown as ConductorStatus;
  const requestPending = vi.fn(async (_label: string) => true);
  store['requestPending'] = requestPending;
  return { store, requestPending };
}

/** A store whose roster resolves every name to this agent. */
function withAgent(store: ConductorStore, entry: Partial<AgentTileEntry>) {
  const agent = {
    conversationId: 'conv-9',
    taskId: 'task-9',
    providerId: 'codex',
    status: 'idle',
    ...entry,
  } as AgentTileEntry;
  store['resolveEntry'] = vi.fn(() => ({ entry: agent }));
  store['nameOf'] = vi.fn(() => 'Atlas');
  return agent;
}

const spawnInput = { task_name: 'Fix login', prompt: 'Fix the login bug.' };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.conversations.clear();
  mocks.resolveAccountChoice.mockImplementation((provider: string, reference: string) => {
    if (/spare/i.test(reference)) {
      return { ok: false, message: 'The ChatGPT account "Spare" is not signed in.' };
    }
    return { ok: true, account: provider === 'codex' ? team : work };
  });
});

describe('spawn_agent on an account', () => {
  it("starts a codex agent on a ChatGPT account, resolved among Codex's own accounts", async () => {
    const { store, requestPending } = setup();
    const outcome = await store['executeTool']('spawn_agent', {
      ...spawnInput,
      provider: 'codex',
      account: 'team',
    });
    expect(outcome.isError).toBeFalsy();
    expect(mocks.resolveAccountChoice).toHaveBeenCalledWith('codex', 'team');
    expect(mocks.spawnAgentTask).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'codex', codexAccountId: 'c1' })
    );
    expect(mocks.spawnAgentTask).toHaveBeenCalledWith(
      expect.not.objectContaining({ claudeAccountId: expect.anything() })
    );
    expect(requestPending.mock.calls[0]![0]).toContain('using the Team account');
    expect(outcome.content).toContain('It runs on the Team ChatGPT account.');
  });

  it('still takes claude_account, and account wins when both are given', async () => {
    const { store } = setup();
    await store['executeTool']('spawn_agent', {
      ...spawnInput,
      provider: 'claude',
      claude_account: 'work',
    });
    expect(mocks.resolveAccountChoice).toHaveBeenLastCalledWith('claude', 'work');
    expect(mocks.spawnAgentTask).toHaveBeenLastCalledWith(
      expect.objectContaining({ providerId: 'claude', claudeAccountId: 'a1' })
    );
    await store['executeTool']('spawn_agent', {
      ...spawnInput,
      provider: 'claude',
      account: 'the work one',
      claude_account: 'ignored',
    });
    expect(mocks.resolveAccountChoice).toHaveBeenLastCalledWith('claude', 'the work one');
  });

  it("starts an oh-my-pi agent preferring a ChatGPT account of Oh My Pi's own", async () => {
    mocks.resolveAccountChoice.mockImplementation((provider: string) =>
      provider === 'oh-my-pi'
        ? { ok: true, account: { id: 'f'.repeat(64), label: 'Plus' } }
        : { ok: false, message: 'wrong provider' }
    );
    const { store } = setup();
    const outcome = await store['executeTool']('spawn_agent', {
      ...spawnInput,
      provider: 'oh-my-pi',
      account: 'plus',
    });
    expect(outcome.isError).toBeFalsy();
    expect(mocks.resolveAccountChoice).toHaveBeenCalledWith('oh-my-pi', 'plus');
    expect(mocks.spawnAgentTask).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'oh-my-pi', ompAccountId: 'f'.repeat(64) })
    );
    expect(mocks.spawnAgentTask).toHaveBeenCalledWith(
      expect.not.objectContaining({ codexAccountId: expect.anything() })
    );
    expect(outcome.content).toContain('It runs on the Plus ChatGPT account.');
  });

  it('refuses a signed-out account and an account for a provider that has none', async () => {
    const { store } = setup();
    const signedOut = await store['executeTool']('spawn_agent', {
      ...spawnInput,
      provider: 'codex',
      account: 'spare',
    });
    expect(signedOut).toMatchObject({
      isError: true,
      content: 'The ChatGPT account "Spare" is not signed in.',
    });
    const gemini = await store['executeTool']('spawn_agent', {
      ...spawnInput,
      provider: 'gemini',
      account: 'team',
    });
    expect(gemini.isError).toBe(true);
    expect(gemini.content).toContain('only applies to provider "claude"');
    expect(gemini.content).toContain('"oh-my-pi"');
    expect(mocks.spawnAgentTask).not.toHaveBeenCalled();
  });
});

describe('move_agent_account', () => {
  it('moves a codex agent to a ChatGPT account through its task port', async () => {
    const { store, requestPending } = setup();
    withAgent(store, { providerId: 'codex', status: 'working' } as Partial<AgentTileEntry>);
    const outcome = await store['executeTool']('move_agent_account', {
      agent: 'Atlas',
      account: 'Team',
    });
    expect(requestPending.mock.calls[0]![0]).toBe('Move Atlas to the Team ChatGPT account');
    expect(mocks.restart).toHaveBeenCalledWith(
      'conv-9',
      {
        account: 'Team',
        prompt: expect.stringContaining('another ChatGPT account'),
      },
      expect.any(Function)
    );
    expect(outcome.content).toBe('Atlas: Started the conversation on Team (it was on Personal).');
  });

  it('moves an oh-my-pi agent to another ChatGPT account through its task port', async () => {
    const { store, requestPending } = setup();
    withAgent(store, { providerId: 'oh-my-pi' } as Partial<AgentTileEntry>);
    await store['executeTool']('move_agent_account', { agent: 'Atlas', account: 'Plus' });
    expect(requestPending.mock.calls[0]![0]).toBe('Move Atlas to the Plus ChatGPT account');
    expect(mocks.restart).toHaveBeenCalledWith('conv-9', { account: 'Plus' }, expect.any(Function));
  });

  it('still takes claude_account for a Claude agent', async () => {
    const { store, requestPending } = setup();
    withAgent(store, { providerId: 'claude' } as Partial<AgentTileEntry>);
    await store['executeTool']('move_agent_account', { agent: 'Atlas', claude_account: 'Work' });
    expect(requestPending.mock.calls[0]![0]).toBe('Move Atlas to the Work Claude account');
    expect(mocks.restart).toHaveBeenCalledWith('conv-9', { account: 'Work' }, expect.any(Function));
  });

  it('reports the refusal of an account at its limit as an error', async () => {
    // The voice tool moves through the same restartChatAgent as the chat conductor, which
    // refuses the account (see session-control.test.ts); the refusal reaches the model as is.
    const { store } = setup();
    withAgent(store, { providerId: 'claude' } as Partial<AgentTileEntry>);
    const refusal =
      'Work 2 is at 99% of its weekly limit (resets in 17 hr): pick another account or ask the developer. Nothing was changed.';
    mocks.restart.mockRejectedValueOnce(new Error(refusal));
    const outcome = await store['executeTool']('move_agent_account', {
      agent: 'Atlas',
      account: 'Work 2',
    });
    expect(outcome).toMatchObject({ content: refusal, isError: true });
  });

  it('passes despite_limit on to the move (left out otherwise, as above)', async () => {
    const { store } = setup();
    withAgent(store, { providerId: 'claude' } as Partial<AgentTileEntry>);
    await store['executeTool']('move_agent_account', {
      agent: 'Atlas',
      account: 'Work 2',
      despite_limit: true,
    });
    expect(mocks.restart).toHaveBeenLastCalledWith(
      'conv-9',
      { account: 'Work 2', despiteLimit: true },
      expect.any(Function)
    );
  });
});

describe('agent_diagnostics', () => {
  it("diagnoses the agent from its conversation's provider, accounts and session", async () => {
    const { store } = setup();
    withAgent(store, { providerId: 'codex' } as Partial<AgentTileEntry>);
    mocks.conversations.set('conv-9', {
      data: { codexAccountId: 'c1', sessionId: 'thread-9', model: 'gpt-5.5-codex' },
    });
    const outcome = await store['executeTool']('agent_diagnostics', { agent: 'Atlas' });
    expect(outcome).toEqual({ content: 'DIAGNOSTICS' });
    expect(mocks.describeConversationDiagnostics).toHaveBeenCalledWith(
      {
        conversationId: 'conv-9',
        providerId: 'codex',
        codexAccountId: 'c1',
        sessionId: 'thread-9',
        model: 'gpt-5.5-codex',
      },
      'Atlas',
      expect.any(Number)
    );
  });

  it("passes an oh-my-pi agent's preferred account to the diagnostics", async () => {
    const { store } = setup();
    withAgent(store, { providerId: 'oh-my-pi' } as Partial<AgentTileEntry>);
    mocks.conversations.set('conv-9', { data: { ompAccountId: 'f'.repeat(64) } });
    await store['executeTool']('agent_diagnostics', { agent: 'Atlas' });
    expect(mocks.describeConversationDiagnostics).toHaveBeenCalledWith(
      { conversationId: 'conv-9', providerId: 'oh-my-pi', ompAccountId: 'f'.repeat(64) },
      'Atlas',
      expect.any(Number)
    );
  });

  it('reports an agent it cannot find', async () => {
    const { store } = setup();
    store['resolveEntry'] = vi.fn(() => ({ error: 'No agent is called Zed.' }));
    const outcome = await store['executeTool']('agent_diagnostics', { agent: 'Zed' });
    expect(outcome).toEqual({ content: 'No agent is called Zed.', isError: true });
    expect(mocks.describeConversationDiagnostics).not.toHaveBeenCalled();
  });
});
