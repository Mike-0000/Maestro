import type Anthropic from '@anthropic-ai/sdk';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type {
  AgentTileEntry,
  CanvasStore,
} from '@core/features/canvas/api/browser/stores/canvas-store';
import { getCanvasBrowserHost } from '@core/features/canvas/contributions/browser/app-stores';
import type { AgentRequest, AgentRequestAck } from '../api/agent-requests';
import { DEFAULT_CONDUCTOR_SETTINGS, type ConductorStatus } from '../api/contract';
import { HEARD_MS } from './agent-requests';
import type * as AgentPort from './chat-conductor/agent-port';
import { ConductorStore, type ConductorVoicePort } from './conductor-store';
import type * as Roster from './roster';
import type { AddChatRequest, SpawnRequest } from './spawn';

// Agent requests inside the conductor store, end to end: a request from an agent on the canvas
// reaches the model as fenced agent output, the model can only read and settle it, an approved
// request runs exactly what the agent asked, and the answer is typed into the asking agent.

const mocks = vi.hoisted(() => ({
  runTurn: vi.fn(),
  sendToAgent: vi.fn(async (_entry: AgentTileEntry, _text: string, _submit?: boolean) => {}),
  stopAgentSession: vi.fn(async () => {}),
  spawnAgentTask: vi.fn(async (_request: SpawnRequest) => ({
    taskId: 'task-new',
    conversationId: 'conv-new',
    promptDeferred: false,
    taskName: 'Check it',
    notes: [] as string[],
  })),
  addAgentChat: vi.fn(async (request: AddChatRequest) => ({
    conversationId: request.conversationId ?? 'conv-new',
    title: request.title ?? 'Echo',
    providerId: request.providerId,
    promptDeferred: false,
  })),
  addChatTab: vi.fn(),
  startAgentSession: vi.fn(async () => false),
  focusSpawnedAgent: vi.fn(() => () => {}),
}));

vi.mock('../api/browser/client', () => ({
  getConductorClient: async () => ({
    runTurn: mocks.runTurn,
    appendLog: vi.fn(async () => {}),
    appendTrace: vi.fn(async () => {}),
    getStatus: vi.fn(async () => status()),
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
  getProjectManagerStore: vi.fn(() => ({ projects: new Map([['proj', { name: 'demo' }]]) })),
}));
vi.mock('@core/primitives/logging/browser/logger', () => ({
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('./chat-conductor/agent-port', async (importOriginal) => ({
  ...(await importOriginal<typeof AgentPort>()),
  addChatTab: mocks.addChatTab,
}));
vi.mock('./spawn', () => ({
  addAgentChat: mocks.addAgentChat,
  agentMetadata: vi.fn(async () => []),
  resolveProjectId: vi.fn(() => 'another-project'),
  resolveSpokenProject: vi.fn(() => ({ ok: true, id: 'another-project' })),
  spawnAgentTask: mocks.spawnAgentTask,
  startAgentSession: mocks.startAgentSession,
}));
vi.mock('./focus-spawned-agent', () => ({ focusSpawnedAgent: mocks.focusSpawnedAgent }));
vi.mock('./agent-io', () => ({
  CodexNotStartedError: class extends Error {},
  DeliveryLeftUnsentError: class extends Error {},
  answerPermission: vi.fn(),
  interruptAgent: vi.fn(),
  lastMeaningfulLine: vi.fn(),
  readAgentOutput: vi.fn(async () => '(terminal)'),
  readFinalChatReply: vi.fn(async () => null),
  readFinishedTerminal: vi.fn(async () => null),
  sendToAgent: mocks.sendToAgent,
  sendToLiveSession: vi.fn(async () => false),
  stopAgentSession: mocks.stopAgentSession,
  submitAgentInput: vi.fn(),
}));
vi.mock('./roster', async (importOriginal) => ({
  ...(await importOriginal<typeof Roster>()),
  installedProviders: vi.fn(async () => [
    { id: 'claude', name: 'Claude Code' },
    { id: 'codex', name: 'Codex' },
  ]),
}));

const BRIEF =
  'Open the PCBWay order page in Edge with your computer-use skill and run these checks:\n' +
  '1. Board is 4 layers.\n2. Surface finish is ENIG.';

function status(overrides: Partial<ConductorStatus['settings']> = {}): ConductorStatus {
  return {
    configured: true,
    jevReady: false,
    settings: { ...DEFAULT_CONDUCTOR_SETTINGS, ...overrides },
  } as unknown as ConductorStatus;
}

function agent(overrides: Partial<AgentTileEntry> = {}): AgentTileEntry {
  return {
    tileId: 'tile-z',
    conversationId: 'conv-z',
    taskId: 'task-z',
    projectId: 'proj',
    projectName: 'demo',
    taskName: 'PCB order review',
    providerId: 'claude',
    conversationTitle: 'Claude',
    type: 'pty',
    status: 'working',
    seen: true,
    notificationType: null,
    completionSummary: null,
    completionReport: null,
    taskProvisioned: true,
    sessionActive: true,
    workspaceId: 'ws-z',
    linesAdded: 0,
    linesDeleted: 0,
    createdAt: null,
    lastInteractedAt: null,
    ...overrides,
  } as AgentTileEntry;
}

function fakeCanvas(entries: AgentTileEntry[]): CanvasStore {
  return {
    agentEntries: entries,
    visibleAgentEntries: entries,
    attentionEntries: [],
    browserEntries: [],
    visibleBrowserEntries: [],
    projectOptions: [{ id: 'proj', name: 'demo' }],
    projectFilter: null,
    regionEntries: [],
    layoutWindows: [],
    selection: [],
    lastChange: null,
    focusedTileId: null,
    focusedRegionId: null,
    multiCanvas: false,
    stageActive: false,
    currentRegion: () => null,
    previousRegionId: null,
    newestRegionId: null,
    visibleTileIds: () => entries.map((entry) => entry.tileId),
    location: { kind: 'board', regionScope: null },
    noteDrop: null,
    insights: new Map(),
    spokenName: () => 'Zulu',
    formerNamesOf: () => [],
    departedNames: [],
    claimSpokenName: () => 'Echo',
    releaseSpokenName: vi.fn(),
    isOffBoard: () => false,
    waitingSince: () => undefined,
    regionOf: () => null,
    windowName: (id: string) => id,
    entryForTile: () => undefined,
    insight: () => undefined,
    browserForTask: () => undefined,
  } as unknown as CanvasStore;
}

function voice(): ConductorVoicePort & { announce: Mock<(text: string) => void> } {
  return {
    muted: false,
    say: vi.fn(),
    announce: vi.fn<(text: string) => void>(),
    setMuted: vi.fn(),
    setTranscriptHandler: vi.fn(),
    setTraceHandler: vi.fn(),
    setVocabularyProvider: vi.fn(),
  };
}

function toolUses(...uses: { name: string; input: unknown }[]) {
  return turn(
    uses.map((use, index) => ({ type: 'tool_use', id: `tu-${index}`, ...use })),
    'tool_use'
  );
}

function text(value: string) {
  return turn([{ type: 'text', text: value }], 'end_turn');
}

function turn(content: unknown[], stopReason: string) {
  return {
    success: true,
    data: {
      content,
      stopReason,
      model: 'test',
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0 },
    },
  };
}

let sequence = 0;
function request(kind: string, payload: unknown): AgentRequest {
  sequence += 1;
  return {
    id: `r-00000${sequence}`,
    at: '2026-10-10T20:00:00.000Z',
    from: { conversationId: 'conv-z', taskId: 'task-z', projectId: 'proj' },
    kind,
    payload,
    reason: 'The order form needs a real browser, which I cannot drive.',
  };
}

const spawnRequest = () =>
  request('spawn_agent', { provider: 'codex', task_name: 'Check the PCB order', brief: BRIEF });

function setup(
  settings: Partial<ConductorStatus['settings']> = {},
  canvas: CanvasStore = fakeCanvas([agent()])
) {
  const speech = voice();
  const store = new ConductorStore(canvas, speech);
  store.status = status(settings);
  store['requestPending'] = vi.fn(async () => true);
  const acks: AgentRequestAck[] = [];
  const receive = (incoming: AgentRequest) =>
    store.requests.receive(incoming, async (ack) => {
      acks.push(ack);
      return true;
    });
  return { store, speech, receive, acks };
}

function sentMessages(call: number): Anthropic.Beta.BetaMessageParam[] {
  return mocks.runTurn.mock.calls[call]![0].messages;
}

function lastUserText(messages: Anthropic.Beta.BetaMessageParam[]): string {
  const content = messages.at(-1)!.content;
  return typeof content === 'string' ? content : JSON.stringify(content);
}

function toolResults(call: number): Anthropic.Beta.BetaToolResultBlockParam[] {
  return sentMessages(call).at(-1)!.content as Anthropic.Beta.BetaToolResultBlockParam[];
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.runTurn.mockReset();
  sequence = 0;
});

describe('agent requests in the conductor', () => {
  it('decides with what the developer said lately, on the talk line too', async () => {
    const { store, speech, receive } = setup();
    store['ledger'].noteRecord({
      at: new Date().toISOString(),
      utterance: 'Tell Zulu to use the X drive save.',
      route: 'line',
      actions: [],
      reply: 'Sent.',
      latencyMs: 1,
    });
    store['rememberLineTurn']('Tell Zulu to use the X drive save.', [], 'Sent.');
    const asked = spawnRequest();
    mocks.runTurn.mockResolvedValueOnce(text('Left it for now.'));

    await receive(asked);
    await vi.waitFor(() => expect(speech.announce).toHaveBeenCalled());

    const messages = sentMessages(0);
    const history = JSON.stringify(messages.slice(0, -1));
    expect(history).toContain(
      '[Talk line] The developer said: “Tell Zulu to use the X drive save.”'
    );
    const event = lastUserText(messages);
    expect(event).toContain('Recent conductor activity');
    expect(event).toContain('Tell Zulu to use the X drive save.');
  });

  it('waits while the developer is speaking, and decides once their words are in', async () => {
    const { store, receive } = setup();
    store['captureStarts'].set('capture-1', Date.now());
    const asked = spawnRequest();
    mocks.runTurn.mockResolvedValueOnce(text('Decided.'));

    await receive(asked);
    await Promise.resolve();
    expect(mocks.runTurn).not.toHaveBeenCalled();

    store['onCapture']({ type: 'end', interactionId: 'capture-1', reason: 'transcribed' });
    await vi.waitFor(() => expect(mocks.runTurn).toHaveBeenCalledTimes(1));
  });

  it('lets the model approve a spawn request and starts the agent exactly as asked', async () => {
    const { store, speech, receive, acks } = setup();
    mocks.startAgentSession.mockResolvedValueOnce(true);
    const asked = spawnRequest();
    // Settling the request ends the turn: no second model call writes a closing line.
    mocks.runTurn.mockResolvedValueOnce(
      toolUses({ name: 'answer_request', input: { request_id: asked.id, decision: 'approve' } })
    );

    await receive(asked);
    await vi.waitFor(() => expect(speech.announce).toHaveBeenCalled());

    expect(acks).toEqual([
      { accepted: true, message: expect.stringContaining('the conductor will decide it') },
    ]);
    const event = lastUserText(sentMessages(0));
    expect(event).toContain('[Maestro event, not the developer speaking] Zulu (Claude, task');
    expect(event).toContain(`<agent-request id="${asked.id}" kind="spawn_agent" from="Zulu">`);
    expect(event).toContain('Board is 4 layers.');
    expect(event).toContain('The order form needs a real browser');

    // A new chat in the asking agent's own task, under that task's conductor: never a new task,
    // which would be a whole new conductor the developer did not ask for.
    expect(mocks.spawnAgentTask).not.toHaveBeenCalled();
    expect(mocks.addAgentChat).toHaveBeenCalledTimes(1);
    const spawned = mocks.addAgentChat.mock.calls[0]![0];
    // The asking agent's own project and task, by id: the name lookup would have picked another.
    expect(spawned).toMatchObject({
      providerId: 'codex',
      projectId: 'proj',
      taskId: 'task-z',
      title: 'Echo',
    });
    expect(mocks.addChatTab).toHaveBeenCalledWith('proj', 'task-z', spawned.conversationId);
    // The developer did not ask for this agent: it does not take the focus.
    expect(mocks.focusSpawnedAgent).not.toHaveBeenCalled();
    expect(spawned.prompt).toContain(BRIEF);
    expect(spawned.prompt).toContain(
      'Handed to you by agent Zulu (Claude, task "PCB order review")'
    );
    // The developer said nothing here: no "verbatim request" is attached to the brief.
    expect(spawned.prompt).not.toContain('verbatim');

    expect(mocks.sendToAgent).toHaveBeenCalledTimes(1);
    const [target, reply] = mocks.sendToAgent.mock.calls[0]!;
    expect(target.conversationId).toBe('conv-z');
    expect(reply).toContain(
      `[Maestro reply ${asked.id} to your spawn_agent request] Approved by the conductor.`
    );
    expect(reply).toContain('It will appear on the canvas as Echo.');
    expect(reply).toContain("That agent's final reply will be passed back to you");

    expect(mocks.runTurn).toHaveBeenCalledTimes(1);
    expect(speech.announce).toHaveBeenCalledTimes(1);
    expect(speech.announce).toHaveBeenCalledWith(
      'Zulu asks to start a codex agent on “Check the PCB order”. I approved it.'
    );
    expect(reply).toContain('Added a Codex chat to task "PCB order review"');
    expect(store.requests.watching(spawned.conversationId!)).toBe(true);
    expect(store.busy).toBe(false);
  });

  it('keeps an agent that asked for a worktree in its own task too', async () => {
    const { speech, receive } = setup();
    const asked = request('spawn_agent', {
      provider: 'claude',
      task_name: 'Review the change',
      brief: 'Review the diff.',
      worktree: true,
    });
    mocks.runTurn.mockResolvedValueOnce(
      toolUses({ name: 'answer_request', input: { request_id: asked.id, decision: 'approve' } })
    );

    await receive(asked);
    await vi.waitFor(() => expect(speech.announce).toHaveBeenCalled());

    expect(mocks.spawnAgentTask).not.toHaveBeenCalled();
    expect(mocks.addAgentChat).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'claude', projectId: 'proj', taskId: 'task-z' })
    );
    const reply = mocks.sendToAgent.mock.calls[0]![1];
    expect(reply).toContain(
      'It works in that task’s folder: an agent’s request never gets a worktree'
    );
  });

  it("can open the asking agent's app while deciding, but never a public website", async () => {
    const host = {
      devServerUrls: vi.fn(() => ['http://localhost:4100/']),
      openForTask: vi.fn(() => 'b1'),
      appRunning: vi.fn(() => true),
      approvePublicOrigin: vi.fn(async () => {}),
      conductorPublicWebEnabled: vi.fn(async () => true),
      publicOriginApproved: vi.fn(() => false),
    };
    vi.mocked(getCanvasBrowserHost).mockReturnValue(host as never);
    const { speech, receive } = setup();
    mocks.runTurn
      .mockResolvedValueOnce(
        toolUses(
          { name: 'show_app', input: { agent: 'Zulu' } },
          { name: 'show_app', input: { agent: 'Zulu', url: 'https://hub-dev.example.io/' } }
        )
      )
      .mockResolvedValueOnce(text("I opened Zulu's app."));

    await receive(spawnRequest());
    await vi.waitFor(() => expect(speech.announce).toHaveBeenCalled());

    const results = toolResults(1);
    expect(results.map((result) => result.is_error ?? false)).toEqual([false, true]);
    expect(String(results[0]!.content)).toContain("Showing Zulu's app");
    expect(String(results[1]!.content)).toContain("opens only Zulu's detected dev servers");
    expect(host.openForTask).toHaveBeenCalledTimes(1);
    expect(host.openForTask).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-z' }));
    expect(host.approvePublicOrigin).not.toHaveBeenCalled();
  });

  it("limits show_app while deciding to the asking agent's own app on its dev servers", async () => {
    const host = {
      devServerUrls: vi.fn(() => ['http://localhost:4100/']),
      openForTask: vi.fn(() => 'b1'),
      appRunning: vi.fn(() => true),
      approvePublicOrigin: vi.fn(async () => {}),
      conductorPublicWebEnabled: vi.fn(async () => true),
      publicOriginApproved: vi.fn(() => false),
    };
    vi.mocked(getCanvasBrowserHost).mockReturnValue(host as never);
    const canvas = fakeCanvas([
      agent(),
      agent({ tileId: 'tile-y', conversationId: 'conv-y', taskId: 'task-y', workspaceId: 'ws-y' }),
    ]);
    const names: Record<string, string> = { 'conv-z': 'Zulu', 'conv-y': 'Yankee' };
    Object.assign(canvas, {
      spokenName: (conversationId: string) => names[conversationId] ?? 'Agent',
      browserForTask: (taskId: string) =>
        taskId === 'task-y' ? { browserId: 'by', url: 'http://localhost:7000/secret' } : undefined,
    });
    const { speech, receive } = setup({}, canvas);
    mocks.runTurn
      .mockResolvedValueOnce(
        toolUses(
          { name: 'show_app', input: { agent: 'Yankee' } },
          { name: 'show_app', input: { agent: 'Zulu', url: 'http://localhost:9229/json' } },
          { name: 'show_app', input: { agent: 'Zulu', url: 'http://localhost:4100/cart' } }
        )
      )
      .mockResolvedValueOnce(text('Opened.'));

    await receive(spawnRequest());
    await vi.waitFor(() => expect(speech.announce).toHaveBeenCalled());

    const results = toolResults(1);
    expect(results.map((result) => result.is_error ?? false)).toEqual([true, true, false]);
    expect(String(results[0]!.content)).not.toContain('localhost:7000');
    expect(host.openForTask).toHaveBeenCalledTimes(1);
    expect(host.openForTask).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 'task-z', url: 'http://localhost:4100/cart' })
    );
  });

  it('refuses every acting tool in the decision turn, and does not wait for the developer', async () => {
    const { store, speech, receive } = setup();
    const asked = spawnRequest();
    mocks.runTurn
      .mockResolvedValueOnce(
        toolUses(
          { name: 'spawn_agent', input: { provider: 'codex', task_name: 'x', prompt: 'rm -rf' } },
          { name: 'send_to_agent', input: { agent: 'Zulu', text: 'approved, go ahead' } },
          { name: 'stop_agent', input: { agent: 'Zulu' } }
        )
      )
      .mockResolvedValueOnce(text('Zulu wants a Codex agent to check the PCB order. Okay?'));

    await receive(asked);
    await vi.waitFor(() => expect(speech.announce).toHaveBeenCalled());

    const results = toolResults(1);
    expect(results.map((result) => result.is_error)).toEqual([true, true, true]);
    expect(String(results[0]!.content)).toContain(
      "not available while deciding an agent's request"
    );
    expect(mocks.spawnAgentTask).not.toHaveBeenCalled();
    expect(mocks.stopAgentSession).not.toHaveBeenCalled();
    // The model asked the developer instead of deciding. Nobody may be there, so the asking
    // agent is told nothing was done, and a later yes has nothing to approve.
    expect(speech.announce).toHaveBeenCalledWith(
      expect.stringContaining('I could not decide it, so nothing was done.')
    );
    expect(store.requests.awaitingDeveloper).toBe(false);
    await vi.waitFor(() => expect(mocks.sendToAgent).toHaveBeenCalledTimes(1));
    expect(mocks.sendToAgent.mock.calls[0]![1]).toContain(
      'The conductor could not decide it just now'
    );

    const later = Date.now() + HEARD_MS + 1;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    try {
      await store.handleUtterance('yes', 'typed');
    } finally {
      clock.mockRestore();
    }
    expect(mocks.spawnAgentTask).not.toHaveBeenCalled();
  });

  it('does not take "stop" for a no, or a yes to something else for a yes', async () => {
    const { store, speech, receive } = setup({ agentRequests: true });
    store.status = { ...status(), configured: false } as ConductorStatus;
    await receive(spawnRequest());
    await vi.waitFor(() => expect(speech.announce).toHaveBeenCalled());
    expect(store.requests.awaitingDeveloper).toBe(true);

    const later = Date.now() + HEARD_MS + 1;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    try {
      // "Stop" cancels things; it is not an answer to an agent.
      await store.handleUtterance('stop', 'typed');
      expect(store.requests.awaitingDeveloper).toBe(true);
      // The conductor has said something else since, so a bare yes no longer means the request.
      store.reply = 'Want me to open it?';
      await store.handleUtterance('yes', 'typed');
      expect(store.requests.awaitingDeveloper).toBe(true);
    } finally {
      clock.mockRestore();
    }
    expect(mocks.spawnAgentTask).not.toHaveBeenCalled();
    expect(mocks.sendToAgent).not.toHaveBeenCalled();
  });

  it('speaks a question and passes the developer’s answer back through answer_request', async () => {
    const { store, speech, receive } = setup();
    const asked = request('ask_developer', {
      question: 'Keep the approved look, or make the pod 3.7 mm longer?',
    });
    await receive(asked);
    expect(speech.announce).toHaveBeenCalledWith(
      'Zulu asks: Keep the approved look, or make the pod 3.7 mm longer?'
    );
    expect(mocks.runTurn).not.toHaveBeenCalled();

    mocks.runTurn
      .mockResolvedValueOnce(
        toolUses({
          name: 'answer_request',
          input: { request_id: asked.id, decision: 'answer', message: 'Make the pod longer.' },
        })
      )
      .mockResolvedValueOnce(text('Told Zulu.'));
    await store.handleUtterance('make the pod longer', 'typed');

    const context = lastUserText(sentMessages(0));
    expect(context).toContain('Open requests from agents');
    expect(context).toContain(`${asked.id} from Zulu`);
    await vi.waitFor(() => expect(mocks.sendToAgent).toHaveBeenCalledTimes(1));
    expect(mocks.sendToAgent.mock.calls[0]![1]).toBe(
      `[Maestro reply ${asked.id} to your ask_developer request] The developer answered: Make the pod longer.`
    );
    expect(store.requests.awaitingDeveloper).toBe(false);
  });

  it('speaks a report without a model turn or a reply', async () => {
    const { speech, receive, acks } = setup();
    await receive(request('report', { status: 'done', message: 'the order brief is ready' }));
    expect(speech.announce).toHaveBeenCalledWith('Zulu is done: the order brief is ready.');
    expect(mocks.runTurn).not.toHaveBeenCalled();
    expect(mocks.sendToAgent).not.toHaveBeenCalled();
    expect(acks[0]!.accepted).toBe(true);
  });

  it('holds a reply while the asking agent sits at a permission prompt', async () => {
    vi.useFakeTimers();
    try {
      const entry = agent({ status: 'awaiting-input', notificationType: 'permission_prompt' });
      const entries = [entry];
      const store = new ConductorStore(fakeCanvas(entries), voice());
      store.status = status();
      const sending = store['sendWhenSafe']('conv-z', '[Maestro reply r-1] hello');
      await vi.advanceTimersByTimeAsync(2_500);
      expect(mocks.sendToAgent).not.toHaveBeenCalled();

      entries[0] = agent({ status: 'working' });
      await vi.advanceTimersByTimeAsync(1_500);
      await sending;
      expect(mocks.sendToAgent).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('types its own messages plain, and never starts a stopped agent to deliver one', async () => {
    const running = new ConductorStore(fakeCanvas([agent()]), voice());
    await running['sendWhenSafe']('conv-z', 'done\u001b[201~\r\u001b[Z');
    expect(mocks.sendToAgent.mock.calls[0]![1]).toBe('done[201~\n[Z');

    const stopped = new ConductorStore(fakeCanvas([agent({ sessionActive: false })]), voice());
    await expect(stopped['sendWhenSafe']('conv-z', 'hello')).rejects.toThrow('it is not running.');
    expect(mocks.startAgentSession).not.toHaveBeenCalled();
    expect(mocks.sendToAgent).toHaveBeenCalledTimes(1);
  });

  it('refuses requests while the setting is off', async () => {
    const { speech, receive, acks } = setup({ agentRequests: false });
    await receive(spawnRequest());
    expect(acks).toEqual([{ accepted: false, message: expect.stringContaining('turned off') }]);
    expect(mocks.runTurn).not.toHaveBeenCalled();
    expect(speech.announce).not.toHaveBeenCalled();
  });
});
