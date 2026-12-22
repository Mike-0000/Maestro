import { observable, runInAction } from 'mobx';
import { describe, expect, it, vi } from 'vitest';
import type { AgentRosterStore } from '@core/features/agent-roster/api/browser/stores/agent-roster-store';
import type { ConductorStatus } from '../../api/contract';
import { CHAT_DISPLAY_CHANNEL, CHAT_INDEX_CHANNEL } from '../../api/view-relay';
import { buildChatConductorDisplay } from '../view/chat-mirror-session';
import { fakeViewerHub } from '../view/testing';
import { ChatConductorManager } from './manager';

// Which conductor is in front, and which of its task's chats is on screen.

const client = vi.hoisted(() => ({
  runChatTurn: vi.fn(async () => ({ success: true })),
  listTaskThreads: vi.fn(async (): Promise<string[]> => []),
  claimDecisions: vi.fn(async (_input: { conversationIds: string[] }) => ({ ttlMs: 45_000 })),
  openDecisions: vi.fn(async () => []),
  subscribeDecisions: vi.fn(async () => () => {}),
}));
vi.mock('../../api/browser/client', () => ({
  getConductorClient: async () => ({
    runChatTurn: client.runChatTurn,
    readTaskThread: async () => null,
    listTaskThreads: client.listTaskThreads,
    listChatThreads: async () => [],
    claimDecisions: client.claimDecisions,
    openDecisions: client.openDecisions,
    decisions: { subscribe: client.subscribeDecisions },
  }),
}));
vi.mock('./agent-port', () => ({
  chatName: () => 'Chat',
  createTaskAgentPort: (_roster: unknown, taskId: string) => ({
    chats: () =>
      ['conv-atlas', 'conv-bravo', 'conv-cid']
        .filter((id) => (taskId === 'task-login' ? id !== 'conv-cid' : id === 'conv-cid'))
        .map((id) => ({
          id,
          name: id,
          providerId: 'claude',
          providerLabel: 'Claude',
          status: 'idle',
          running: true,
        })),
    snapshot: () => null,
    watch: () => () => {},
    readOutput: async () => '',
    readTranscript: async () => '',
  }),
}));
const tasks = vi.hoisted(() => ({ projects: new Map<string, Set<string>>() }));
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskManagerStore: (projectId: string) => (tasks.projects.has(projectId) ? {} : undefined),
  getTaskStore: (projectId: string, taskId: string) =>
    tasks.projects.get(projectId)?.has(taskId) ? {} : undefined,
}));
vi.mock('@core/primitives/logging/browser/logger', () => ({
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const ENTRIES = [
  { conversationId: 'conv-atlas', taskId: 'task-login', taskName: 'Fix login' },
  { conversationId: 'conv-bravo', taskId: 'task-login', taskName: 'Fix login' },
  { conversationId: 'conv-cid', taskId: 'task-docs', taskName: 'Docs' },
];

function setup() {
  const conductor = observable(
    { status: { chatConductorReady: true } as unknown as ConductorStatus | null },
    { status: observable.ref }
  );
  const roster = {
    entries: ENTRIES,
    entry: (id: string) => ENTRIES.find((entry) => entry.conversationId === id),
    spokenName: () => 'Agent',
  } as unknown as AgentRosterStore;
  const manager = new ChatConductorManager(roster, conductor);
  const login = manager.session('task-login');
  const docs = manager.session('task-docs');
  const setReady = (ready: boolean) =>
    runInAction(() => {
      conductor.status = { chatConductorReady: ready } as unknown as ConductorStatus;
    });
  return { manager, login, docs, setReady };
}

const screen = (
  conversationId: string,
  taskId: string,
  options: { focusedPane?: boolean; conductor?: boolean } = {}
) => ({
  conversationId,
  taskId,
  focusedPane: options.focusedPane ?? true,
  conductor: options.conductor ?? true,
});

describe('a deleted task', () => {
  it('stops its conductor, while one archived or only unloaded keeps it', () => {
    const entries = observable.array([
      { conversationId: 'conv-atlas', taskId: 'task-login', taskName: 'Fix login', projectId: 'p' },
      { conversationId: 'conv-cid', taskId: 'task-docs', taskName: 'Docs', projectId: 'p' },
    ]);
    const conductor = observable(
      { status: { chatConductorReady: true } as unknown as ConductorStatus | null },
      { status: observable.ref }
    );
    const roster = {
      entries,
      entry: (id: string) => entries.find((entry) => entry.conversationId === id),
      spokenName: () => 'Agent',
    } as unknown as AgentRosterStore;
    const manager = new ChatConductorManager(roster, conductor);
    manager.activate();
    const login = manager.session('task-login');
    const docs = manager.session('task-docs');
    const dispose = vi.spyOn(docs, 'dispose');

    // The project is not loaded: its chats leaving says nothing about the tasks.
    runInAction(() => entries.replace([]));
    expect(manager.peek('task-docs')).toBe(docs);

    // Loaded again: the login task is still there (archived tasks stay too), docs is gone.
    tasks.projects.set('p', new Set(['task-login']));
    runInAction(() =>
      entries.replace([
        {
          conversationId: 'conv-atlas',
          taskId: 'task-login',
          taskName: 'Fix login',
          projectId: 'p',
        },
      ])
    );
    expect(manager.peek('task-login')).toBe(login);
    expect(manager.peek('task-docs')).toBeUndefined();
    expect(dispose).toHaveBeenCalled();
    manager.dispose();
    tasks.projects.clear();
  });
});

describe('a task the developer directs themselves', () => {
  it('is one whose switch is off; a task never opened follows the default', async () => {
    const { manager, login, setReady } = setup();
    // Never opened: the default from settings lets the conductor act.
    expect(manager.developerDirects('conv-atlas')).toBe(false);
    await login.attach();
    expect(manager.developerDirects('conv-atlas')).toBe(false);
    login.setAutonomy(false);
    expect(manager.developerDirects('conv-atlas')).toBe(true);
    expect(manager.developerDirects('conv-bravo')).toBe(true);
    expect(manager.developerDirects('conv-cid')).toBe(false);
    login.setYolo(true);
    expect(manager.developerDirects('conv-atlas')).toBe(false);
    login.setYolo(false);
    login.setAutonomy(false);
    setReady(false);
    expect(manager.developerDirects('conv-atlas')).toBe(false);
    expect(manager.developerDirects('conv-gone')).toBe(false);
  });
});

describe('the chats whose conductor decides what the developer is told', () => {
  it('are the chats of followed tasks, while conductors run and the setting is on', async () => {
    const { manager, login, setReady } = setup();
    expect(manager.decidingChats).toEqual([]);
    await login.attach();
    expect(manager.decidingChats).toEqual(['conv-atlas', 'conv-bravo']);
    setReady(false);
    expect(manager.decidingChats).toEqual([]);
    setReady(true);
    runInAction(() => {
      (manager as unknown as { conductor: { status: ConductorStatus } }).conductor.status = {
        chatConductorReady: true,
        settings: { conductorDecidesAttention: false },
      } as unknown as ConductorStatus;
    });
    expect(manager.decidingChats).toEqual([]);
    manager.dispose();
  });
});

describe('the conductor in front', () => {
  it("is the task's conductor, named for the task, with the chat tab that shows it", () => {
    const { manager, login } = setup();
    expect(manager.front).toBeNull();

    manager.showOnScreen('pane-1', screen('conv-atlas', 'task-login'));
    expect(manager.front?.session).toBe(login);
    expect(manager.front?.name).toBe('Fix login');
    expect(manager.front?.chatId).toBe('conv-atlas');

    // Another chat of the same task: the same conductor, the chat on screen follows.
    manager.showOnScreen('pane-1', screen('conv-bravo', 'task-login'));
    expect(manager.front?.session).toBe(login);
    expect(manager.front?.chatId).toBe('conv-bravo');

    // Switched to Raw: no conductor in front, but the chat on screen is still known.
    manager.showOnScreen('pane-1', screen('conv-bravo', 'task-login', { conductor: false }));
    expect(manager.front).toBeNull();
    expect(manager.chatOnScreen('task-login')).toBe('conv-bravo');

    manager.showOnScreen('pane-1', null);
    expect(manager.chatOnScreen('task-login')).toBeNull();
    manager.dispose();
  });

  it('is nobody while conductors cannot run', () => {
    const { manager, login, setReady } = setup();
    manager.showOnScreen('pane-1', screen('conv-atlas', 'task-login'));
    setReady(false);
    expect(manager.front).toBeNull();
    setReady(true);
    expect(manager.front?.session).toBe(login);
    manager.dispose();
  });

  it('is nobody for a task that has no conductor yet', () => {
    const { manager } = setup();
    manager.showOnScreen('pane-1', screen('conv-x', 'task-other'));
    expect(manager.front).toBeNull();
    manager.dispose();
  });

  it('is the focused pane of two split panes, then the one used last', () => {
    const { manager, login, docs } = setup();
    manager.showOnScreen('pane-1', screen('conv-atlas', 'task-login'));
    manager.showOnScreen('pane-2', screen('conv-cid', 'task-docs', { focusedPane: false }));
    expect(manager.front?.session).toBe(login);

    manager.showOnScreen('pane-1', screen('conv-atlas', 'task-login', { focusedPane: false }));
    manager.showOnScreen('pane-2', screen('conv-cid', 'task-docs'));
    expect(manager.front?.session).toBe(docs);

    manager.showOnScreen('pane-2', screen('conv-cid', 'task-docs', { focusedPane: false }));
    manager.touchScreen('pane-1');
    expect(manager.front?.session).toBe(login);
    manager.touchScreen('pane-2');
    expect(manager.front?.session).toBe(docs);

    manager.showOnScreen('pane-2', null);
    expect(manager.front?.session).toBe(login);
    manager.dispose();
  });

  it("knows each task's chat on screen apart", () => {
    const { manager } = setup();
    manager.showOnScreen('pane-1', screen('conv-bravo', 'task-login', { conductor: false }));
    manager.showOnScreen('pane-2', screen('conv-cid', 'task-docs', { focusedPane: false }));
    expect(manager.chatOnScreen('task-login')).toBe('conv-bravo');
    expect(manager.chatOnScreen('task-docs')).toBe('conv-cid');
    manager.dispose();
  });
});

describe("a task conductor's model call", () => {
  it('waits longer than the default Wire deadline, since the model may take a while', async () => {
    const { manager } = setup();
    const ports = (
      manager as unknown as {
        ports(taskId: string): { runTurn(messages: [], options: { yolo: boolean }): unknown };
      }
    ).ports('task-login');
    await ports.runTurn([], { yolo: false });
    expect(client.runChatTurn).toHaveBeenCalledWith(
      { messages: [], taskId: 'task-login' },
      { timeoutMs: 120_000 }
    );
    manager.dispose();
  });
});

describe('with several viewers', () => {
  function viewer(hub: ReturnType<typeof fakeViewerHub>, viewerId: string) {
    const conductor = observable(
      {
        status: {
          chatConductorReady: true,
          settings: { conductorDecidesAttention: true },
        } as unknown as ConductorStatus | null,
      },
      { status: observable.ref }
    );
    const roster = {
      entries: ENTRIES,
      entry: (id: string) => ENTRIES.find((entry) => entry.conversationId === id),
      spokenName: () => 'Agent',
    } as unknown as AgentRosterStore;
    const manager = new ChatConductorManager(roster, conductor, hub.link(viewerId));
    manager.activate();
    return manager;
  }

  async function settle(): Promise<void> {
    for (let round = 0; round < 20; round++) await Promise.resolve();
  }

  it('a view follows no saved threads, claims no decisions, and shows the brain’s sessions', async () => {
    client.listTaskThreads.mockClear();
    client.claimDecisions.mockClear();
    client.subscribeDecisions.mockClear();
    const hub = fakeViewerHub();
    const view = viewer(hub, 'view');
    await settle();
    expect(client.listTaskThreads).not.toHaveBeenCalled();
    expect(client.subscribeDecisions).not.toHaveBeenCalled();

    const brain = viewer(hub, 'brain');
    hub.grant('brain');
    const stop = brain.activateBrain();
    await settle();
    expect(client.listTaskThreads).toHaveBeenCalledTimes(1);
    expect(client.subscribeDecisions).toHaveBeenCalledTimes(1);

    const real = brain.session('task-login');
    await real.attach();
    real.setYolo(true);
    await settle();
    expect(hub.published(CHAT_INDEX_CHANNEL, '')).toEqual(['task-login']);
    expect(hub.published(CHAT_DISPLAY_CHANNEL, 'task-login')).toMatchObject({
      attached: true,
      yolo: true,
      loaded: true,
    });

    // The view made a copy of it from the index, and it shows the brain's session.
    const copy = view.peek('task-login');
    expect(copy?.mirrored).toBe(true);
    expect(copy?.yolo).toBe(true);
    expect(copy?.loaded).toBe(true);
    expect(copy?.chatIds).toEqual(['conv-atlas', 'conv-bravo']);
    expect(view.decidingChats).toEqual([]);
    const claimsBefore = client.claimDecisions.mock.calls.length;

    // What the developer does in the view reaches the brain's session.
    copy?.send('why did the build fail?');
    await settle();
    expect(hub.sent.at(-1)?.payload).toMatchObject({
      type: 'chat',
      taskId: 'task-login',
      action: 'send',
      text: 'why did the build fail?',
    });
    expect(client.claimDecisions.mock.calls.length).toBe(claimsBefore);
    stop();
    view.dispose();
    brain.dispose();
  });

  it('publishes a chat conductor that structured-clones, entries and status included', async () => {
    const hub = fakeViewerHub();
    const brain = viewer(hub, 'brain');
    hub.grant('brain');
    const stop = brain.activateBrain();
    const real = brain.session('task-login');
    await real.attach();
    runInAction(() => {
      real.status = observable({
        state: 'working',
        headline: 'Fixing login',
      }) as typeof real.status;
      real.entries = [
        observable({
          kind: 'developer',
          id: 'e1',
          at: '2026-12-07T10:00:00Z',
          text: 'why?',
          images: ['a.png'],
        }),
        observable({ kind: 'conductor', id: 'e2', at: '2026-12-07T10:00:01Z', text: 'Because.' }),
      ] as typeof real.entries;
    });
    const cloned = structuredClone(buildChatConductorDisplay(real));
    expect(cloned.status).toEqual({ state: 'working', headline: 'Fixing login' });
    expect(cloned.entries).toHaveLength(2);
    expect(hub.published(CHAT_DISPLAY_CHANNEL, 'task-login')).toMatchObject({
      status: { headline: 'Fixing login' },
      entries: [{ id: 'e1', images: ['a.png'] }, { id: 'e2' }],
    });
    stop();
    brain.dispose();
  });

  it('demotion stops the real conductors without handing their held decisions back', async () => {
    const hub = fakeViewerHub();
    const brain = viewer(hub, 'brain');
    hub.grant('brain');
    const stop = brain.activateBrain();
    const real = brain.session('task-login');
    const dispose = vi.spyOn(real, 'dispose');
    const release = vi.spyOn(
      real as unknown as { releaseDecisions(r: string): void },
      'releaseDecisions'
    );
    hub.grant('other');
    stop();
    expect(dispose).toHaveBeenCalledWith({ handover: true });
    expect(release).not.toHaveBeenCalled();
    expect(brain.peek('task-login')?.mirrored).toBe(true);
    expect(brain.isView).toBe(true);
    brain.dispose();
  });

  it('drops a copy whose conductor left the brain, and runs no command for an unknown task', async () => {
    const hub = fakeViewerHub();
    const view = viewer(hub, 'view');
    const brain = viewer(hub, 'brain');
    hub.grant('brain');
    const stop = brain.activateBrain();
    brain.session('task-login');
    await settle();
    expect(view.peek('task-login')?.mirrored).toBe(true);
    // The brain forgets the task's conductor: the view's copy goes with it.
    (brain as unknown as { forgetTask(taskId: string): void }).forgetTask('task-login');
    await settle();
    expect(view.peek('task-login')).toBeUndefined();
    expect(brain.sessionForCommand('task-unknown')).toBeUndefined();
    expect(brain.peek('task-unknown')).toBeUndefined();
    expect(brain.sessionForCommand('task-docs')?.mirrored).toBe(false);
    stop();
    view.dispose();
    brain.dispose();
  });

  it('promotion swaps the copies for real sessions, once', async () => {
    const hub = fakeViewerHub();
    const view = viewer(hub, 'view');
    const copy = view.session('task-docs');
    expect(copy.mirrored).toBe(true);
    const dispose = vi.spyOn(copy, 'dispose');
    hub.grant('view');
    const stop = view.activateBrain();
    const again = view.activateBrain();
    const real = view.peek('task-docs');
    expect(dispose).toHaveBeenCalled();
    expect(real).toBeDefined();
    expect(real).not.toBe(copy);
    expect(real?.mirrored).toBe(false);
    expect(view.session('task-login').mirrored).toBe(false);
    again();
    stop();
    view.dispose();
  });
});
