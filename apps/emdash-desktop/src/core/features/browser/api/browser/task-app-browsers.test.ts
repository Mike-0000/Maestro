import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserEvent } from '@core/primitives/browser/api';
import type { TaskViewBrowserTabInfo } from './task-view-browser-tabs';

const h = vi.hoisted(() => {
  const state = {
    tabs: [] as TaskViewBrowserTabInfo[],
    onScreen: false,
    settings: {
      enabled: true,
      autoOpenOnRun: true,
      conductorControl: true,
      conductorPublicWeb: false,
      agentControl: true,
      sendPageContentToModel: true,
    },
    devServers: ['http://localhost:5173'],
    nextTabId: 'new-tab' as string | null,
  };
  return {
    state,
    acks: [] as unknown[],
    navigate: vi.fn(),
    openTab: vi.fn(async () => state.nextTabId),
    handOver: vi.fn(async () => true),
    requestNavigation: vi.fn(),
    toast: vi.fn(),
  };
});

vi.mock('@emdash/ui/react/primitives', () => ({
  toast: Object.assign(h.toast, { error: vi.fn() }),
}));
vi.mock('./client', () => ({
  getBrowserClient: async () => ({
    ackOpenRequest: async (input: unknown) => {
      h.acks.push(input);
      return { success: true };
    },
    events: { subscribe: async () => () => {} },
    stopLease: async () => ({ success: true }),
  }),
}));
vi.mock('./task-view-browser-tabs', () => ({
  listTaskViewBrowserTabs: () => h.state.tabs,
  openAgentTaskViewBrowserTab: h.openTab,
}));
vi.mock('./task-browser-control', () => ({
  taskBrowserControl: {
    control: () => 'agents',
    handOver: h.handOver,
    publicOriginApproved: () => false,
    approvePublicOrigin: async () => true,
  },
}));
vi.mock('./browser-session-store', () => ({
  browserSessionStore: {
    getSession: (browserId: string) => ({
      browserId,
      partition: 'persist:emdash-browser-isolated-per-task',
      currentUrl: 'about:blank',
      projectId: 'p1',
      workspaceId: 'w1',
      taskId: 't1',
    }),
    requestNavigation: h.requestNavigation,
  },
}));
vi.mock('@core/primitives/navigation/browser/navigation-selectors', () => ({
  getNavigation: () => ({
    get currentRef() {
      return h.state.onScreen
        ? { viewId: 'task', params: { projectId: 'p1', taskId: 't1' } }
        : { viewId: 'home', params: {} };
    },
    navigate: h.navigate,
  }),
}));
vi.mock('@core/features/tasks/contributions/views', () => ({
  taskViewDef: Object.assign((params: unknown) => ({ viewId: 'task', params }), { id: 'task' }),
}));
vi.mock('@core/features/settings/api/browser/app-settings-client', () => ({
  getAppSettingValueSnapshot: () => h.state.settings,
  fetchAppSettingsMeta: async () => ({ value: h.state.settings }),
}));
vi.mock('@core/features/tasks/api/browser/stores/preview-server-store', () => ({
  PreviewServerStore: class {
    get urls() {
      return h.state.devServers;
    }
    servers = [];
    start() {}
    dispose() {}
  },
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  asAvailableProject: () => null,
  getProjectStore: () => undefined,
}));
vi.mock('@core/features/workbench/api/browser/task-composition-selectors', () => ({
  getTaskComposition: () => undefined,
}));
vi.mock('@core/features/workspaces/api/browser/client', () => ({
  getLifecycleScriptsClient: async () => ({}),
}));

const { TaskAppBrowserService } = await import('./task-app-browsers');

type OpenRequest = Extract<BrowserEvent, { type: 'open-request' }>;

function request(overrides: Partial<OpenRequest> = {}): OpenRequest {
  return {
    type: 'open-request',
    requestId: 'r1',
    browserId: null,
    projectId: 'p1',
    workspaceId: 'w1',
    taskId: 't1',
    url: null,
    actor: { kind: 'agent', name: 'Atlas' },
    access: 'control',
    ...overrides,
  } as OpenRequest;
}

const developerTab: TaskViewBrowserTabInfo = {
  browserId: 'dev-tab',
  isolated: false,
  control: 'user',
  inFront: true,
};
const agentTab: TaskViewBrowserTabInfo = {
  browserId: 'agent-tab',
  isolated: true,
  control: 'agents',
  inFront: false,
};

beforeEach(() => {
  h.state.tabs = [];
  h.state.onScreen = false;
  h.state.settings.enabled = true;
  h.state.nextTabId = 'new-tab';
  h.acks.length = 0;
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('TaskAppBrowserService open requests', () => {
  it('opens an agent tab for a task whose view is closed, with a hidden page, and stays put', async () => {
    const service = new TaskAppBrowserService({ serveOpenRequests: true });
    await service.handleOpenRequest(request());

    expect(h.openTab).toHaveBeenCalledWith('p1', 't1', 'http://localhost:5173');
    expect(h.acks).toEqual([{ requestId: 'r1', browserId: 'new-tab' }]);
    expect(service.background.pages).toEqual(['new-tab']);
    expect(h.navigate).not.toHaveBeenCalled();
    service.dispose();
  });

  it("reuses the task's agent tab while the developer is elsewhere, without asking", async () => {
    h.state.tabs = [developerTab, agentTab];
    const service = new TaskAppBrowserService({ serveOpenRequests: true });
    await service.handleOpenRequest(request({ url: 'http://localhost:5173/login' }));

    expect(h.openTab).not.toHaveBeenCalled();
    expect(h.toast).not.toHaveBeenCalled();
    expect(h.requestNavigation).toHaveBeenCalledWith('agent-tab', 'http://localhost:5173/login');
    expect(h.acks).toEqual([{ requestId: 'r1', browserId: 'agent-tab' }]);
    expect(service.background.isKept('agent-tab')).toBe(true);
    service.dispose();
  });

  it("asks before handing over the developer's own tab, and serves it once allowed", async () => {
    h.state.tabs = [developerTab];
    h.state.onScreen = true;
    const service = new TaskAppBrowserService({ serveOpenRequests: true });
    const served = service.handleOpenRequest(request());
    await vi.waitFor(() => expect(h.toast).toHaveBeenCalledTimes(1));
    const [title, options] = h.toast.mock.calls[0] as unknown as [
      string,
      { id: string; action: { onClick: () => void } },
    ];
    expect(title).toBe('Atlas wants to use the browser beside its chat');
    expect(options.id).toBe('app-browser-consent-t1');
    options.action.onClick();
    await served;

    expect(h.handOver).toHaveBeenCalledWith('dev-tab', ['http://localhost:5173']);
    expect(h.acks).toEqual([{ requestId: 'r1', browserId: 'dev-tab' }]);
    service.dispose();
  });

  it('answers "consent pending" when the developer does not answer in time', async () => {
    vi.useFakeTimers();
    h.state.tabs = [developerTab];
    h.state.onScreen = true;
    const service = new TaskAppBrowserService({ serveOpenRequests: true });
    const served = service.handleOpenRequest(request());
    await vi.advanceTimersByTimeAsync(30_000);
    await served;

    expect(h.handOver).not.toHaveBeenCalled();
    expect(h.acks).toEqual([{ requestId: 'r1', browserId: null, denial: 'consent-pending' }]);
    service.dispose();
  });

  it('only watches what exists, and refuses when the app browser is off', async () => {
    const service = new TaskAppBrowserService({ serveOpenRequests: true });
    await service.handleOpenRequest(request({ access: 'observe' }));
    expect(h.acks).toEqual([{ requestId: 'r1', browserId: null }]);
    expect(h.openTab).not.toHaveBeenCalled();

    h.state.settings.enabled = false;
    await service.handleOpenRequest(request({ requestId: 'r2' }));
    expect(h.acks.at(-1)).toEqual({ requestId: 'r2', browserId: null, denial: 'disabled' });
    service.dispose();
  });

  it('leaves open requests to their other owner while serving them is off', async () => {
    const service = new TaskAppBrowserService({ serveOpenRequests: false });
    service.handleEvent(request());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.acks).toEqual([]);
    expect(h.openTab).not.toHaveBeenCalled();
    service.dispose();
  });
});

describe('TaskAppBrowserService.showApp', () => {
  it('opens the app beside the chat without moving the developer', async () => {
    const service = new TaskAppBrowserService({ serveOpenRequests: false });
    const browserId = await service.showApp({
      projectId: 'p1',
      workspaceId: 'w1',
      taskId: 't1',
      reveal: false,
    });
    expect(browserId).toBe('new-tab');
    expect(h.navigate).not.toHaveBeenCalled();
    expect(service.background.isKept('new-tab')).toBe(true);
    service.dispose();
  });

  it('takes the developer to the task view when they asked to see it', async () => {
    h.state.tabs = [agentTab];
    const service = new TaskAppBrowserService({ serveOpenRequests: false });
    const browserId = await service.showApp({
      projectId: 'p1',
      workspaceId: 'w1',
      taskId: 't1',
      reveal: true,
    });
    expect(browserId).toBe('agent-tab');
    expect(h.openTab).not.toHaveBeenCalled();
    // A blank tab moves to the dev server.
    expect(h.requestNavigation).toHaveBeenCalledWith('agent-tab', 'http://localhost:5173');
    expect(h.navigate).toHaveBeenCalledWith({
      viewId: 'task',
      params: { projectId: 'p1', taskId: 't1' },
    });
    service.dispose();
  });

  it('reports a task with no view to open the app in', async () => {
    h.state.nextTabId = null;
    const service = new TaskAppBrowserService({ serveOpenRequests: false });
    await expect(
      service.showApp({ projectId: 'p1', workspaceId: 'w1', taskId: 't1', reveal: false })
    ).resolves.toBeNull();
    expect(service.background.kept).toEqual([]);
    service.dispose();
  });
});
