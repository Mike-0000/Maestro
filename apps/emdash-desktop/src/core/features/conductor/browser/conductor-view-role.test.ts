import { observable, runInAction } from 'mobx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentTileEntry,
  CanvasStore,
} from '@core/features/canvas/api/browser/stores/canvas-store';
import { DEFAULT_CONDUCTOR_SETTINGS, type ConductorStatus } from '../api/contract';
import {
  CONDUCTOR_COMMAND_CHANNEL,
  CONDUCTOR_DISPLAY_CHANNEL,
  type ConductorViewCommand,
} from '../api/view-relay';
import {
  ConductorStore,
  type ConductorCaptureEvent,
  type ConductorVoicePort,
} from './conductor-store';
import type { Plan } from './plan-store';
import { focusedConversationId, seedWorkbenchView, setCallFocus } from './roster';
import type * as Roster from './roster';
import { fakeViewerHub, type FakeViewerHub } from './view/testing';
import { createConductorCommandHandler } from './view/view-commands';

// One brain runs the conductor; a view shows its display and sends it the developer's input.

const mocks = vi.hoisted(() => ({
  runTurn: vi.fn(),
  sendToAgent: vi.fn(
    async (_entry: unknown, _text: string, _submit: boolean, _options?: unknown) => {}
  ),
  status: null as unknown,
}));

vi.mock('../api/browser/client', () => ({
  getConductorClient: async () => ({
    runTurn: mocks.runTurn,
    appendLog: vi.fn(async () => {}),
    appendTrace: vi.fn(async () => {}),
    getStatus: vi.fn(async () => mocks.status),
    readLog: vi.fn(async () => []),
  }),
}));
vi.mock('@core/features/canvas/contributions/browser/app-stores', () => ({
  getCanvasBrowserHost: () => ({}),
}));
vi.mock('@core/features/browser/api/browser/client', () => ({ getBrowserClient: vi.fn() }));
vi.mock('@core/features/agents/api/browser/client', () => ({ getAgentsClient: vi.fn() }));
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskManagerStore: vi.fn(),
  getTaskStore: vi.fn(),
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectManagerStore: vi.fn(),
}));
vi.mock('@core/primitives/logging/browser/logger', () => ({
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('./spawn', () => ({
  agentMetadata: vi.fn(async () => []),
  resolveProjectId: vi.fn(),
  resolveSpokenProject: vi.fn(() => ({ ok: false, reason: 'No project is open.' })),
  spawnAgentTask: vi.fn(),
  startAgentSession: vi.fn(),
}));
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
  stopAgentSession: vi.fn(async () => {}),
  submitAgentInput: vi.fn(async () => {}),
}));
vi.mock('./roster', async (importOriginal) => ({
  ...(await importOriginal<typeof Roster>()),
  installedProviders: vi.fn(async () => []),
}));

function status(): ConductorStatus {
  return {
    configured: true,
    jevReady: false,
    settings: { ...DEFAULT_CONDUCTOR_SETTINGS, calls: 'spoken', completionFollowUp: false },
  } as unknown as ConductorStatus;
}

function agent(name: string): AgentTileEntry {
  return {
    tileId: `tile-${name}`,
    conversationId: `conv-${name}`,
    taskId: `task-${name}`,
    projectId: 'proj',
    projectName: 'demo',
    taskName: `${name} task`,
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
    workspaceId: `ws-${name}`,
    linesAdded: 0,
    linesDeleted: 0,
    createdAt: null,
    lastInteractedAt: null,
  } as AgentTileEntry;
}

/** A canvas whose attention list and focused window can change. */
function fakeCanvas(entries: AgentTileEntry[]) {
  const live = observable(
    { attention: [] as AgentTileEntry[], focusedTileId: null as string | null },
    { attention: observable.ref }
  );
  const canvas = {
    agentEntries: entries,
    visibleAgentEntries: entries,
    get attentionEntries() {
      return live.attention;
    },
    get focusedTileId() {
      return live.focusedTileId;
    },
    browserEntries: [],
    visibleBrowserEntries: [],
    projectOptions: [{ id: 'proj', name: 'demo' }],
    projectFilter: null,
    layoutSettings: { groupPlanAgents: false, speakLayoutConfirmations: false },
    regionEntries: [],
    layoutWindows: [],
    selection: [],
    lastChange: null,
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
    spokenName: (id: string) => entries.find((entry) => entry.conversationId === id)?.taskName,
    formerNamesOf: () => [],
    isOffBoard: () => false,
    waitingSince: () => undefined,
    regionOf: () => null,
    windowName: (id: string) => id,
    entryForTile: (tileId: string) => entries.find((entry) => entry.tileId === tileId),
    insight: () => undefined,
    setInsight: vi.fn(),
    clearInsight: vi.fn(),
    browserForTask: () => undefined,
    claimSpokenName: () => 'Delta',
    releaseSpokenName: vi.fn(),
  } as unknown as CanvasStore;
  return { canvas, live };
}

type Transcript = (
  text: string,
  intent: 'command' | 'dictation',
  interactionId: string
) => Promise<void> | void;

function fakeVoice() {
  let onCapture: ((event: ConductorCaptureEvent) => void) | null = null;
  let onTranscript: Transcript | null = null;
  const voice = {
    muted: false,
    capturing: false,
    say: vi.fn(),
    announce: vi.fn(async () => {}),
    setMuted: vi.fn(),
    setTranscriptHandler: (handler: Transcript) => (onTranscript = handler),
    setTraceHandler: vi.fn(),
    setVocabularyProvider: vi.fn(),
    setCaptureHandler: (handler: (event: ConductorCaptureEvent) => void) => (onCapture = handler),
    setTapGate: vi.fn(),
    speak: vi.fn(async (_text: string, _options?: unknown) => 'ended' as const),
    capture: (event: ConductorCaptureEvent) => onCapture?.(event),
    transcript: (text: string, intent: 'command' | 'dictation', id: string) =>
      onTranscript?.(text, intent, id),
  };
  return voice;
}

type Page = {
  store: ConductorStore;
  canvas: CanvasStore;
  voice: ReturnType<typeof fakeVoice>;
  live: ReturnType<typeof fakeCanvas>['live'];
};

function page(hub: FakeViewerHub, viewerId: string, entries: AgentTileEntry[]): Page {
  const voice = fakeVoice();
  const { canvas, live } = fakeCanvas(entries);
  const link = hub.link(viewerId);
  const store = new ConductorStore(canvas, voice as unknown as ConductorVoicePort, link);
  store.status = status();
  store.activate();
  return { store, canvas, voice, live };
}

/** What `app-stores.ts` does on promotion: brain work, then the views' commands. */
function promote(hub: FakeViewerHub, viewerId: string, brain: Page): () => void {
  hub.grant(viewerId);
  const stop = brain.store.activateBrain();
  const unregister = hub.link(viewerId).onCommand(
    CONDUCTOR_COMMAND_CHANNEL,
    createConductorCommandHandler({
      conductor: brain.store,
      chats: { sessionForCommand: vi.fn() },
    })
  );
  return () => {
    unregister();
    stop();
  };
}

function sentCommands(hub: FakeViewerHub): ConductorViewCommand[] {
  return hub.sent
    .filter((entry) => entry.channel === CONDUCTOR_COMMAND_CHANNEL)
    .map((entry) => entry.payload as ConductorViewCommand);
}

async function settle(): Promise<void> {
  for (let round = 0; round < 30; round++) await Promise.resolve();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  setCallFocus(null);
  seedWorkbenchView(() => ({ kind: 'canvas' }));
  mocks.status = status();
  mocks.runTurn.mockResolvedValue({
    success: true,
    data: {
      content: [{ type: 'text', text: 'Okay.' }],
      stopReason: 'end_turn',
      model: 'test',
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0 },
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the conductor display', () => {
  it('round-trips every field the HUD reads from the brain to a view', () => {
    const hub = fakeViewerHub();
    const view = page(hub, 'view', [agent('atlas')]);
    const brain = page(hub, 'brain', [agent('atlas')]);
    const stop = promote(hub, 'brain', brain);
    const plan: Plan = {
      id: 'plan-1',
      goal: 'Split the login work',
      projectId: 'proj',
      projectName: 'demo',
      status: 'proposed',
      createdAt: Date.now(),
      subtasks: [
        {
          title: 'API',
          provider: 'claude',
          prompt: 'Build the API',
          owned_paths: ['api/**'],
          state: 'pending',
          size: 'small',
        },
      ],
    };
    runInAction(() => {
      brain.store.phase = 'thinking';
      brain.store.activity = 'Reading Atlas';
      brain.store.lastUtterance = 'what is atlas doing';
      brain.store.reply = 'Atlas is fixing the login.';
      brain.store.replyAt = Date.now();
      brain.store.error = { kind: 'rate-limited', message: 'Slow down.' };
      brain.store.pending = {
        id: 7,
        label: 'Close Atlas',
        kind: 'confirm',
        startedAt: Date.now(),
        durationMs: 30_000,
        armedAt: Number.POSITIVE_INFINITY,
        held: true,
        detail: 'Closes the window',
      };
      brain.store.investigation = {
        target: 'demo',
        questions: ['Where is login?'],
        step: 'Reading auth.ts',
        startedAt: Date.now(),
      };
      brain.store.lastInvestigation = {
        model: 'scout',
        folderName: 'demo',
        outcomes: [
          {
            status: 'answered',
            question: 'Where is login?',
            answer: 'auth.ts',
            found: 'yes',
            evidence: [],
            durationMs: 10,
            costUsd: 0,
            denied: 0,
          },
        ],
      } as unknown as ConductorStore['lastInvestigation'];
      brain.store.calls.current = {
        call: {
          id: 'call-1',
          conversationId: 'conv-atlas',
          agentName: 'Atlas',
          kind: 'question',
          text: 'Atlas asks: which branch?',
          urgency: 0.5,
          at: Date.now(),
          onShown: () => {},
        },
        state: 'on-line',
        until: Date.now() + 8_000,
        spoken: true,
      };
      brain.store.plans.plan = plan;
    });

    const fields = (store: ConductorStore) => ({
      phase: store.phase,
      busy: store.busy,
      activity: store.activity,
      lastUtterance: store.lastUtterance,
      reply: store.reply,
      replyAt: store.replyAt,
      error: store.error,
      pending: store.pending,
      investigation: store.investigation,
      lastInvestigation: store.lastInvestigation,
      plan: store.plans.plan,
      awaitingApproval: store.plans.awaitingApproval,
      estimatedTokens: store.plans.estimatedTokens,
      callText: store.calls.current?.call.text,
      callState: store.calls.current?.state,
      until: store.calls.current?.until,
      canPickUp: store.calls.canPickUp,
      callOnLine: store.callOnLine,
    });
    expect(hub.published(CONDUCTOR_DISPLAY_CHANNEL, '')).not.toBeNull();
    expect(fields(view.store)).toEqual(fields(brain.store));
    expect(view.store.pending?.armedAt).toBe(Number.POSITIVE_INFINITY);

    // A change on the brain reaches the view; idle again shows idle.
    runInAction(() => {
      brain.store.phase = 'idle';
      brain.store.pending = null;
      brain.store.calls.current = null;
    });
    expect(view.store.busy).toBe(false);
    expect(view.store.pending).toBeNull();
    expect(view.store.calls.canPickUp).toBe(false);
    stop();
    view.store.dispose();
    brain.store.dispose();
  });
});

describe('a view', () => {
  it('installs none of the brain work: an agent that needs attention is not announced there', async () => {
    const hub = fakeViewerHub();
    const view = page(hub, 'view', [agent('atlas')]);
    runInAction(() => (view.live.attention = [agent('atlas')]));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(view.voice.speak).not.toHaveBeenCalled();
    expect(view.voice.announce).not.toHaveBeenCalled();
    expect(view.store.calls.announcements).toEqual([]);
    expect(mocks.runTurn).not.toHaveBeenCalled();
    expect(view.store.isView).toBe(true);
    view.store.dispose();
  });

  it('forwards typed words with its screen and runs no turn itself; the brain answers both', async () => {
    const hub = fakeViewerHub();
    const view = page(hub, 'view', [agent('atlas')]);
    await view.store.handleUtterance('what is going on', 'typed', 'words-1');
    // No brain yet: nothing ran here, and the developer is told.
    expect(mocks.runTurn).not.toHaveBeenCalled();
    expect(view.store.phase).toBe('idle');
    await settle();
    expect(view.store.error?.message).toMatch(/No device is running the conductor/);

    const brain = page(hub, 'brain', [agent('atlas')]);
    const stop = promote(hub, 'brain', brain);
    await view.store.handleUtterance('what is going on', 'typed', 'words-2');
    await settle();
    const command = sentCommands(hub).at(-1);
    expect(command).toMatchObject({
      type: 'utterance',
      text: 'what is going on',
      source: 'typed',
      interactionId: 'words-2',
      screen: { view: { kind: 'canvas' } },
    });
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(mocks.runTurn).toHaveBeenCalledTimes(1);
    expect(brain.store.reply).toBe('Okay.');
    expect(view.store.reply).toBe('Okay.');
    expect(view.store.replyOrigin).toEqual({ viewerId: 'view', speak: false });
    stop();
    view.store.dispose();
    brain.store.dispose();
  });

  it("acts on the sender's agent for 'tell it…', not the agent in front on the brain", async () => {
    const hub = fakeViewerHub();
    const entries = [agent('atlas'), agent('bravo')];
    const view = page(hub, 'view', entries);
    const brain = page(hub, 'brain', entries);
    const stop = promote(hub, 'brain', brain);
    runInAction(() => {
      brain.live.focusedTileId = 'tile-bravo';
      view.live.focusedTileId = 'tile-atlas';
    });
    await view.store.handleUtterance('tell it to rebase', 'typed', 'words-1');
    await settle();
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(mocks.sendToAgent).toHaveBeenCalledTimes(1);
    expect(mocks.sendToAgent.mock.calls[0]?.[0]).toMatchObject({ conversationId: 'conv-atlas' });

    stop();
    view.store.dispose();
    brain.store.dispose();
  });

  it("leaves the brain's own words on the agent in front of the brain", async () => {
    const hub = fakeViewerHub();
    const entries = [agent('atlas'), agent('bravo')];
    const view = page(hub, 'view', entries);
    const brain = page(hub, 'brain', entries);
    const stop = promote(hub, 'brain', brain);
    runInAction(() => {
      brain.live.focusedTileId = 'tile-bravo';
      view.live.focusedTileId = 'tile-atlas';
    });
    await brain.store.handleUtterance('tell it to rebase', 'typed');
    await settle();
    expect(mocks.sendToAgent.mock.calls.at(-1)?.[0]).toMatchObject({
      conversationId: 'conv-bravo',
    });
    stop();
    view.store.dispose();
    brain.store.dispose();
  });

  it('forwards confirm, cancel, calls, plan actions and dismissals without changing its own state', async () => {
    const hub = fakeViewerHub();
    const view = page(hub, 'view', [agent('atlas')]);
    const brain = page(hub, 'brain', [agent('atlas')]);
    hub.grant('brain');
    // The brain's display, without its command handler: what the view sends is only recorded.
    brain.store.activateBrain();
    runInAction(() => {
      brain.store.pending = {
        id: 3,
        label: 'Close Atlas',
        kind: 'confirm',
        startedAt: Date.now(),
        durationMs: 30_000,
        armedAt: Date.now(),
      };
      brain.store.calls.current = {
        call: {
          id: 'call-9',
          conversationId: 'conv-atlas',
          agentName: 'Atlas',
          kind: 'question',
          text: 'Atlas asks',
          urgency: 0.5,
          at: Date.now(),
        },
        state: 'on-line',
        until: null,
        spoken: true,
      };
      brain.store.plans.plan = {
        id: 'plan-2',
        goal: 'g',
        projectId: 'proj',
        projectName: 'demo',
        status: 'proposed',
        createdAt: Date.now(),
        subtasks: [],
      };
      brain.store.investigation = { target: 'demo', questions: [], step: '', startedAt: 1 };
    });
    expect(view.store.pending?.id).toBe(3);

    view.store.confirmPending();
    view.store.cancelPending();
    expect(view.store.pickUpCall()).toBe(true);
    view.store.skipCall();
    await view.store.plans.approve();
    view.store.plans.cancel();
    view.store.cancelInvestigation();
    view.store.dismissError();
    await settle();

    expect(sentCommands(hub)).toEqual([
      { type: 'pending', action: 'confirm', id: 3 },
      { type: 'pending', action: 'cancel', id: 3 },
      { type: 'call', action: 'pickUp', id: 'call-9' },
      { type: 'call', action: 'skip', id: 'call-9' },
      { type: 'plan', action: 'approve', planId: 'plan-2' },
      { type: 'plan', action: 'cancel', planId: 'plan-2' },
      { type: 'investigation', action: 'cancel' },
      { type: 'dismissError' },
    ]);
    // Nothing settled here: the view still shows what the brain has.
    expect(view.store.pending?.id).toBe(3);
    expect(view.store.calls.current?.state).toBe('on-line');
    expect(view.store.plans.plan?.status).toBe('proposed');
    expect(brain.store.pending?.id).toBe(3);
    view.store.dispose();
    brain.store.dispose();
  });

  it('keeps dictation local: it types into the agent in front of the view', async () => {
    const hub = fakeViewerHub();
    const view = page(hub, 'view', [agent('atlas')]);
    runInAction(() => (view.live.focusedTileId = 'tile-atlas'));
    view.voice.capture({
      type: 'start',
      interactionId: 'dict-1',
      origin: 'user',
      intent: 'dictation',
    });
    await view.voice.transcript('run the tests', 'dictation', 'dict-1');
    await settle();
    expect(mocks.sendToAgent).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-atlas' }),
      'run the tests',
      false
    );
    expect(sentCommands(hub)).toEqual([]);
    view.store.dispose();
  });

  it("tells the brain when its microphone opens for Maestro, so the brain's call is picked up by it", async () => {
    const hub = fakeViewerHub();
    const view = page(hub, 'view', [agent('atlas')]);
    view.voice.capture({ type: 'start', interactionId: 'cap-1', origin: 'user' });
    view.voice.capture({ type: 'end', interactionId: 'cap-1', reason: 'empty' });
    await settle();
    expect(sentCommands(hub)).toEqual([
      { type: 'capture', phase: 'start', interactionId: 'cap-1', origin: 'user' },
      { type: 'capture', phase: 'end', interactionId: 'cap-1' },
    ]);
    view.store.dispose();
  });

  it('starts the brain work exactly once when promoted, and drops what it showed of the old brain', async () => {
    const hub = fakeViewerHub();
    const old = page(hub, 'old', [agent('atlas')]);
    const view = page(hub, 'view', [agent('atlas')]);
    hub.grant('old');
    old.store.activateBrain();
    runInAction(() => {
      old.store.phase = 'thinking';
      old.store.pending = {
        id: 1,
        label: 'Close Atlas',
        kind: 'confirm',
        startedAt: Date.now(),
        durationMs: 30_000,
        armedAt: Date.now(),
      };
    });
    expect(view.store.pending?.id).toBe(1);
    old.store.dispose();

    hub.grant('view');
    const stop = view.store.activateBrain();
    const again = view.store.activateBrain();
    expect(view.store.isView).toBe(false);
    expect(view.store.pending).toBeNull();
    expect(view.store.busy).toBe(false);
    // It publishes its own display now.
    expect(hub.published(CONDUCTOR_DISPLAY_CHANNEL, '')).toMatchObject({ phase: 'idle' });
    again();
    expect(view.store.isView).toBe(false);
    stop();
    expect(view.store.isView).toBe(true);
    view.store.dispose();
  });
});

describe('speech from the brain', () => {
  async function routed() {
    const hub = fakeViewerHub();
    const view = page(hub, 'view', [agent('atlas')]);
    const brain = page(hub, 'brain', [agent('atlas')]);
    const stop = promote(hub, 'brain', brain);
    return { hub, view, brain, stop };
  }

  it('lets the sender voice the reply to its own spoken words; the brain stays silent', async () => {
    const { hub, view, brain, stop } = await routed();
    hub.setActive('brain');
    await view.store.handleUtterance('what is going on', 'voice', 'spoken-1');
    await settle();
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(hub.notices).toContainEqual({
      to: 'view',
      notice: { type: 'say', text: 'Okay.', kind: 'speak' },
    });
    expect(view.voice.speak).toHaveBeenCalledWith('Okay.');
    expect(brain.voice.speak).not.toHaveBeenCalled();
    expect(brain.voice.say).not.toHaveBeenCalled();
    stop();
    view.store.dispose();
    brain.store.dispose();
  });

  it('plays announcements on the viewer in use, and only shows them on the brain', async () => {
    const { hub, view, brain, stop } = await routed();
    hub.setActive('view');
    const notify = (store: ConductorStore, text: string) =>
      (store as unknown as { notify(text: string): void }).notify(text);
    notify(brain.store, 'Atlas finished.');
    await settle();
    expect(brain.store.reply).toBe('Atlas finished.');
    expect(hub.notices).toContainEqual({
      to: 'view',
      notice: { type: 'say', text: 'Atlas finished.', kind: 'announce' },
    });
    expect(view.voice.announce).toHaveBeenCalledWith('Atlas finished.');
    expect(brain.voice.speak).not.toHaveBeenCalled();
    expect(brain.voice.announce).not.toHaveBeenCalled();

    // The brain in use says its own news.
    hub.setActive('brain');
    notify(brain.store, 'Bravo finished.');
    await settle();
    expect(brain.voice.speak).toHaveBeenCalledWith('Bravo finished.', expect.anything());
    stop();
    view.store.dispose();
    brain.store.dispose();
  });
});

describe('the only page (no view link)', () => {
  it('runs the brain work from activate, as before there were views', async () => {
    const voice = fakeVoice();
    const { canvas, live } = fakeCanvas([agent('atlas')]);
    const store = new ConductorStore(canvas, voice as unknown as ConductorVoicePort);
    store.status = status();
    store.activate();
    expect(store.isView).toBe(false);
    await store.handleUtterance('what is going on', 'typed');
    await settle();
    expect(mocks.runTurn).toHaveBeenCalledTimes(1);
    expect(live.attention).toEqual([]);
    store.dispose();
  });
});

/** A model turn that waits until the test lets it answer. */
function slowTurn(): () => void {
  let answer: () => void = () => {};
  mocks.runTurn.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = () =>
          resolve({
            success: true,
            data: {
              content: [{ type: 'text', text: 'Done.' }],
              stopReason: 'end_turn',
              model: 'test',
              usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0 },
            },
          });
      })
  );
  return () => answer();
}

type Internals = {
  turnRemote: unknown;
  hearUtterance(text: string, source: string, id: string, call: null): Promise<void>;
  hearUtteranceNow(...args: unknown[]): Promise<void>;
  onOwnScreen<T>(work: () => Promise<T>): Promise<T>;
  freeForCall(): boolean;
  pendingSeq: number;
  sawOtherBrain: boolean;
  turnCancelled: boolean;
};
const internals = (store: ConductorStore) => store as unknown as Internals;

describe('review fixes', () => {
  it('says news on the brain while no viewer has had input', async () => {
    const hub = fakeViewerHub();
    const view = page(hub, 'view', [agent('atlas')]);
    const brain = page(hub, 'brain', [agent('atlas')]);
    const stop = promote(hub, 'brain', brain);
    hub.setActive(null);
    (brain.store as unknown as { notify(text: string): void }).notify('Atlas finished.');
    await settle();
    expect(hub.notices).toEqual([]);
    expect(brain.voice.speak).toHaveBeenCalledWith('Atlas finished.', expect.anything());
    expect(view.voice.announce).not.toHaveBeenCalled();
    stop();
    view.store.dispose();
    brain.store.dispose();
  });

  it("reads the brain's own words and its agents' requests on the brain's screen during a view's turn", async () => {
    const hub = fakeViewerHub();
    const entries = [agent('atlas'), agent('bravo')];
    const brain = page(hub, 'brain', entries);
    const stop = promote(hub, 'brain', brain);
    runInAction(() => (brain.live.focusedTileId = 'tile-bravo'));
    const store = internals(brain.store);
    // A view's turn is running, with Atlas in front of the view.
    store.turnRemote = {
      viewerId: 'view',
      speak: false,
      screen: {
        view: { kind: 'canvas' },
        focus: { agentId: 'conv-atlas', surface: 'canvas', why: 'focused' },
      },
    };
    expect(focusedConversationId(brain.canvas)).toBe('conv-atlas');

    let parsedFocus: string | null = null;
    vi.spyOn(store, 'hearUtteranceNow').mockImplementation(async () => {
      parsedFocus = focusedConversationId(brain.canvas);
    });
    await store.hearUtterance('tell it to rebase', 'typed', 'own-words', null);
    expect(parsedFocus).toBe('conv-bravo');

    const ownFocus = await store.onOwnScreen(async () => {
      await Promise.resolve();
      return focusedConversationId(brain.canvas);
    });
    expect(ownFocus).toBe('conv-bravo');
    // The view's turn still reads the view's screen.
    expect(focusedConversationId(brain.canvas)).toBe('conv-atlas');
    store.turnRemote = null;
    stop();
    brain.store.dispose();
  });

  it('stops what the brain had in flight when it is demoted, and acts on nothing after', async () => {
    const hub = fakeViewerHub();
    const brain = page(hub, 'brain', [agent('atlas')]);
    hub.grant('brain');
    const stop = brain.store.activateBrain();
    const answer = slowTurn();
    void brain.store.handleUtterance('what is going on', 'typed');
    await settle();
    expect(brain.store.busy).toBe(true);
    runInAction(() => {
      brain.store.pending = {
        id: 1,
        label: 'Close Atlas',
        kind: 'confirm',
        startedAt: Date.now(),
        durationMs: 30_000,
        armedAt: Date.now(),
      };
    });
    const halt = vi.spyOn(brain.store.plans, 'halt');
    stop();
    expect(internals(brain.store).turnCancelled).toBe(true);
    expect(brain.store.pending).toBeNull();
    expect(halt).toHaveBeenCalledTimes(1);
    expect(brain.store.isView).toBe(true);
    expect(internals(brain.store).freeForCall()).toBe(false);
    answer();
    await settle();
    expect(mocks.sendToAgent).not.toHaveBeenCalled();
    brain.store.dispose();
  });

  it('numbers pending actions from the clock, so a new brain reuses no old id', () => {
    const hub = fakeViewerHub();
    const brain = page(hub, 'brain', [agent('atlas')]);
    expect(internals(brain.store).pendingSeq).toBeGreaterThanOrEqual(Date.now() * 1_000 - 1);
    brain.store.dispose();
  });

  it('shows nothing actionable on a view once the brain display is gone', () => {
    const hub = fakeViewerHub();
    const view = page(hub, 'view', [agent('atlas')]);
    const brain = page(hub, 'brain', [agent('atlas')]);
    hub.grant('brain');
    brain.store.activateBrain();
    runInAction(() => {
      brain.store.phase = 'thinking';
      brain.store.pending = {
        id: 2,
        label: 'Close Atlas',
        kind: 'confirm',
        startedAt: Date.now(),
        durationMs: 30_000,
        armedAt: Date.now(),
      };
      brain.store.calls.current = {
        call: {
          id: 'call-1',
          conversationId: 'conv-atlas',
          agentName: 'Atlas',
          kind: 'question',
          text: 'Atlas asks',
          urgency: 0.5,
          at: Date.now(),
        },
        state: 'on-line',
        until: null,
        spoken: true,
      };
    });
    expect(view.store.pending?.id).toBe(2);
    brain.store.dispose();
    // The lease moves on and the host drops what the old brain published.
    hub.grant(null);
    expect(view.store.pending).toBeNull();
    expect(view.store.busy).toBe(false);
    expect(view.store.calls.current).toBeNull();
    expect(view.store.calls.canPickUp).toBe(false);
    view.store.dispose();
  });

  it('takes over from another brain only when that brain is live', () => {
    const hub = fakeViewerHub();
    const old = page(hub, 'old', [agent('atlas')]);
    hub.grant('old');
    old.store.activateBrain();
    // The old brain went, and what it published is still kept.
    runInAction(() => (hub.state.holder = null));
    const fresh = page(hub, 'fresh', [agent('atlas')]);
    expect(internals(fresh.store).sawOtherBrain).toBe(false);
    runInAction(() => (hub.state.holder = 'old'));
    const later = page(hub, 'later', [agent('atlas')]);
    expect(internals(later.store).sawOtherBrain).toBe(true);
    old.store.dispose();
    fresh.store.dispose();
    later.store.dispose();
  });

  it('tells the developer nothing when a background command finds no brain', async () => {
    const hub = fakeViewerHub();
    const view = page(hub, 'view', [agent('atlas')]);
    view.voice.capture({ type: 'start', interactionId: 'cap-1', origin: 'user' });
    await settle();
    expect(sentCommands(hub)).toHaveLength(1);
    expect(view.store.error).toBeNull();
    view.store.confirmPending();
    view.store.dismissError();
    await settle();
    expect(view.store.error?.message).toMatch(/No device is running the conductor/);
    view.store.dispose();
  });
});

describe('what the brain publishes', () => {
  it('structured-clones with every optional field set from live observable state', () => {
    const hub = fakeViewerHub();
    const brain = page(hub, 'brain', [agent('atlas')]);
    hub.grant('brain');
    const stop = brain.store.activateBrain();
    const call = (id: string) => ({
      id,
      conversationId: 'conv-atlas',
      agentName: 'Atlas',
      kind: 'question' as const,
      text: 'Atlas asks: which branch?',
      urgency: 0.5,
      at: Date.now(),
      onShown: () => {},
    });
    runInAction(() => {
      brain.store.phase = 'acting';
      brain.store.activity = 'Sending';
      brain.store.reply = 'Sent.';
      brain.store.replyAt = Date.now();
      brain.store.replyOrigin = { viewerId: 'view', speak: true };
      brain.store.error = { kind: 'rate-limited', message: 'Slow down.' };
      brain.store.pending = {
        id: 9,
        label: 'Close Atlas',
        kind: 'confirm',
        startedAt: Date.now(),
        durationMs: 30_000,
        armedAt: Number.POSITIVE_INFINITY,
        held: true,
        detail: 'Closes the window',
      };
      brain.store.investigation = {
        target: 'demo',
        questions: ['Where is login?'],
        step: 'Reading auth.ts',
        startedAt: Date.now(),
      };
      brain.store.lastInvestigation = {
        model: 'scout',
        folderName: 'demo',
        outcomes: [
          {
            status: 'answered',
            question: 'Where is login?',
            answer: 'auth.ts',
            found: 'yes',
            evidence: [{ path: 'auth.ts', lines: '1-4', why: 'defines login' }],
            durationMs: 10,
            costUsd: 0,
            denied: 0,
          },
        ],
      } as unknown as ConductorStore['lastInvestigation'];
      brain.store.calls.current = {
        call: call('call-1'),
        state: 'on-line',
        until: Date.now() + 8_000,
        spoken: true,
      };
      brain.store.calls.waiting.push(call('call-2'));
      brain.store.plans.plan = {
        id: 'plan-1',
        goal: 'Split the login work',
        projectId: 'proj',
        projectName: 'demo',
        status: 'proposed',
        createdAt: Date.now(),
        subtasks: [
          {
            title: 'API',
            provider: 'claude',
            prompt: 'Build the API',
            owned_paths: ['api/**'],
            state: 'pending',
            size: 'small',
          },
        ],
      };
    });
    const display = (brain.store as unknown as { buildDisplay(): unknown }).buildDisplay();
    const cloned = structuredClone(display) as Record<string, unknown>;
    expect(cloned).toMatchObject({
      error: { message: 'Slow down.' },
      replyOrigin: { viewerId: 'view', speak: true },
      pending: { id: 9, armedAt: null },
      investigation: { questions: ['Where is login?'] },
      calls: { current: { call: { id: 'call-1' } }, waiting: [{ id: 'call-2' }] },
      plan: { plan: { id: 'plan-1', status: 'proposed' } },
    });
    // It went through the (cloning) relay, and the published value parses for the views.
    expect(hub.published(CONDUCTOR_DISPLAY_CHANNEL, '')).toMatchObject({
      error: { message: 'Slow down.' },
      plan: { plan: { id: 'plan-1' } },
    });
    stop();
    brain.store.dispose();
  });
});
