import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConductorAppTools,
  type AppBrowserPages,
  type AppBrowsers,
  type AppTask,
  type AppToolDeps,
} from './app-tools';

const client = {
  observe: vi.fn(),
  act: vi.fn(),
};

vi.mock('@core/features/browser/api/browser/client', () => ({
  getBrowserClient: async () => client,
}));

const task: AppTask = { taskId: 't1', projectId: 'p1', workspaceId: 'w1', name: 'Atlas' };
const DEV_SERVER = 'http://localhost:5173/';

type AgentEntry = {
  taskId: string;
  status: string;
  completionReport: { appUrls: string[] } | null;
};

function setup(
  options: {
    /** The task's browser tab already handed to agents. */
    agentTab?: boolean;
    /** A tab in the task's view that the developer drives. */
    userTab?: boolean;
    running?: boolean;
    answers?: boolean[];
    agents?: AgentEntry[];
    publicWeb?: boolean;
    followUp?: boolean;
    /** The task has no view to open a tab in (or the app browser is off). */
    noView?: boolean;
  } = {}
) {
  const approvedOrigins = new Set<string>();
  const urls = new Map<string, string>();
  let agentTab: string | null = options.agentTab ? 'b1' : null;
  if (agentTab) urls.set(agentTab, DEV_SERVER);
  if (options.userTab) urls.set('u1', DEV_SERVER);
  const answers = [...(options.answers ?? [])];
  const requestPending = vi.fn(async () => answers.shift() ?? true);
  const browsers = {
    agentBrowserForTask: vi.fn(() => agentTab),
    showApp: vi.fn(async (input: AppTask & { url?: string; reveal: boolean }) => {
      if (options.noView) return null;
      agentTab ??= 'b1';
      urls.set(agentTab, input.url ?? urls.get(agentTab) ?? DEV_SERVER);
      return agentTab;
    }),
    closeApp: vi.fn(() => (agentTab ? 1 : 0)),
    runApp: vi.fn(async () => {}),
    stopApp: vi.fn(async () => {}),
    devServerUrls: vi.fn(() => (options.running ? [DEV_SERVER] : [])),
    appRunning: vi.fn(() => options.running ?? false),
    conductorPublicWebEnabled: vi.fn(async () => options.publicWeb ?? false),
    publicOriginApproved: vi.fn((_browserId: string, origin: string) =>
      approvedOrigins.has(origin)
    ),
    approvePublicOrigin: vi.fn(async (_browserId: string, origin: string) => {
      approvedOrigins.add(origin);
    }),
    background: { keep: vi.fn() },
  };
  const pages = {
    url: vi.fn((browserId: string) => urls.get(browserId)),
    userTab: vi.fn(() => (options.userTab && !agentTab ? 'u1' : null)),
    handOver: vi.fn(async (browserId: string) => {
      agentTab = browserId;
      return true;
    }),
    navigate: vi.fn((browserId: string, url: string) => urls.set(browserId, url)),
  };
  let now = 1_000;
  const deps = {
    roster: { entries: options.agents ?? [] },
    browsers: browsers as unknown as AppBrowsers,
    pages: pages as AppBrowserPages,
    requestPending,
    resolveTask: (agent: string | undefined) =>
      agent === 'Nobody' ? { error: 'No agent called "Nobody".' } : { task },
    actingOnAgentOutput: () => options.followUp ?? false,
  } as unknown as AppToolDeps;
  const tools = new ConductorAppTools(deps, () => now);
  return { tools, browsers, pages, requestPending, advance: (ms: number) => (now += ms) };
}

describe('ConductorAppTools', () => {
  beforeEach(() => {
    client.observe.mockReset();
    client.act.mockReset();
  });

  it('opens an already running app in the background instead of starting it again', async () => {
    const { tools, browsers, requestPending } = setup({ running: true });
    const outcome = await tools.startApp({});
    expect(outcome.content).toContain('already running');
    expect(browsers.showApp).toHaveBeenCalledWith({ ...task, url: DEV_SERVER, reveal: false });
    expect(browsers.runApp).not.toHaveBeenCalled();
    expect(requestPending).not.toHaveBeenCalled();
  });

  it('starts the app, and respects a turn that does not allow it', async () => {
    const started = setup();
    await started.tools.startApp({ agent: 'Atlas' });
    expect(started.requestPending).toHaveBeenCalledWith("Run Atlas's app", 'direct');
    expect(started.browsers.runApp).toHaveBeenCalledWith(task);

    const cancelled = setup({ answers: [false] });
    expect((await cancelled.tools.startApp({})).content).toBe('Cancelled by the user.');
    expect(cancelled.browsers.runApp).not.toHaveBeenCalled();
  });

  it('reports resolution errors', async () => {
    const { tools } = setup();
    expect(await tools.showApp({ agent: 'Nobody' })).toMatchObject({ isError: true });
  });

  it('takes the developer to the app only for show_app', async () => {
    const { tools, browsers } = setup({ running: true });
    const outcome = await tools.showApp({});
    expect(browsers.showApp).toHaveBeenCalledWith({ ...task, reveal: true });
    expect(outcome.content).toBe(`Showing Atlas's app at ${DEV_SERVER} in its task view.`);
  });

  it('says so when the task has no view to open the app in', async () => {
    const { tools } = setup({ running: true, noView: true });
    const outcome = await tools.showApp({});
    expect(outcome).toMatchObject({ isError: true });
    expect(outcome.content).toContain('no view to open a browser tab in');
  });

  it('closes the app browser, and says when there was none', async () => {
    expect((await setup({ agentTab: true }).tools.closeApp({})).content).toBe(
      "Closed Atlas's app browser."
    );
    expect((await setup().tools.closeApp({})).content).toBe('Atlas has no app browser open.');
  });

  it('asks before handing a user-controlled tab to the conductor', async () => {
    const declined = setup({ userTab: true, answers: [false] });
    const outcome = await declined.tools.lookAtApp({ mode: 'outline' });
    expect(declined.requestPending).toHaveBeenCalledWith(
      "Let the conductor see Atlas's app",
      'confirm'
    );
    expect(outcome.content).toContain('keeps this app');
    expect(declined.pages.handOver).not.toHaveBeenCalled();
    expect(client.observe).not.toHaveBeenCalled();

    client.observe.mockResolvedValue({ success: true, data: { url: DEV_SERVER, title: 'App' } });
    const allowed = setup({ userTab: true, running: true });
    await allowed.tools.lookAtApp({ mode: 'outline' });
    expect(allowed.pages.handOver).toHaveBeenCalledWith('u1', [DEV_SERVER]);
    expect(client.observe).toHaveBeenCalledWith(expect.objectContaining({ browserId: 'u1' }));
  });

  it('opens a background tab on the running app, and keeps its page while the view is closed', async () => {
    client.observe.mockResolvedValue({ success: true, data: { url: DEV_SERVER, title: 'App' } });
    const { tools, browsers, requestPending } = setup({ running: true });
    await tools.lookAtApp({ mode: 'outline' });
    expect(browsers.showApp).toHaveBeenCalledWith({ ...task, reveal: false });
    expect(browsers.background.keep).toHaveBeenCalledWith('b1');
    expect(requestPending).not.toHaveBeenCalled();
    expect(client.observe).toHaveBeenCalledWith(expect.objectContaining({ browserId: 'b1' }));
  });

  it('returns screenshots as images, separate from the text', async () => {
    client.observe.mockResolvedValue({
      success: true,
      data: {
        url: DEV_SERVER,
        title: 'App',
        image: { mediaType: 'image/jpeg', data: 'AAAA', width: 10, height: 10 },
      },
    });
    const { tools } = setup({ agentTab: true });
    const outcome = await tools.lookAtApp({ mode: 'screenshot' });
    expect(outcome.images).toEqual([
      { mediaType: 'image/jpeg', data: 'AAAA', width: 10, height: 10 },
    ]);
    expect(outcome.content).toContain(DEV_SERVER);
    expect(outcome.content).not.toContain('AAAA');
  });

  it('asks for the first action, then drives without asking during the grace window', async () => {
    client.act.mockResolvedValue({
      success: true,
      data: { url: 'http://localhost:5173/settings', title: 'App', changed: true },
    });
    const { tools, requestPending, advance } = setup({ agentTab: true });
    await tools.useApp({ action: 'navigate', url: '/settings' });
    expect(requestPending).toHaveBeenCalledTimes(1);
    expect(client.act).toHaveBeenCalledWith({
      browserId: 'b1',
      action: { kind: 'navigate', url: 'http://localhost:5173/settings' },
    });
    advance(30_000);
    await tools.useApp({ action: 'click', ref: 'e2' });
    expect(requestPending).toHaveBeenCalledTimes(1);
    advance(61_000);
    await tools.useApp({ action: 'click', ref: 'e2' });
    expect(requestPending).toHaveBeenCalledTimes(2);
  });

  it('does not act when the action is not allowed or input is invalid', async () => {
    const { tools } = setup({ agentTab: true, answers: [false] });
    expect((await tools.useApp({ action: 'reload' })).content).toBe('Cancelled by the user.');
    expect(await tools.useApp({ action: 'click' })).toMatchObject({ isError: true });
    expect(client.act).not.toHaveBeenCalled();
  });

  it('opens the local URL a finished agent reported when no dev server is detected', async () => {
    const { tools, browsers } = setup({
      agents: [
        {
          taskId: 't1',
          status: 'completed',
          completionReport: { appUrls: ['http://localhost:3000/'] },
        },
      ],
    });
    const outcome = await tools.showApp({ agent: 'Atlas' });
    expect(browsers.showApp).toHaveBeenCalledWith({
      ...task,
      url: 'http://localhost:3000/',
      reveal: true,
    });
    expect(outcome.content).toContain('http://localhost:3000/');
  });

  it('prefers a detected dev server over a reported URL', async () => {
    const { tools, browsers } = setup({
      running: true,
      agents: [
        {
          taskId: 't1',
          status: 'completed',
          completionReport: { appUrls: ['http://localhost:3000/'] },
        },
      ],
    });
    await tools.showApp({});
    expect(browsers.showApp).toHaveBeenCalledWith({ ...task, reveal: true });
  });

  it('opens local and relative URLs without asking', async () => {
    const local = setup();
    expect(await local.tools.showApp({ url: 'http://127.0.0.1:8080/admin' })).not.toMatchObject({
      isError: true,
    });
    expect(local.browsers.showApp).toHaveBeenCalledWith({
      ...task,
      url: 'http://127.0.0.1:8080/admin',
      reveal: true,
    });
    expect(local.requestPending).not.toHaveBeenCalled();

    const relative = setup({ running: true });
    await relative.tools.showApp({ url: '/settings' });
    expect(relative.browsers.showApp).toHaveBeenCalledWith({
      ...task,
      url: 'http://localhost:5173/settings',
      reveal: true,
    });
  });

  it('refuses public websites while the setting is off, without asking', async () => {
    const { tools, browsers, requestPending } = setup({ running: true });
    const outcome = await tools.showApp({ url: 'https://example.com/docs' });
    expect(outcome).toMatchObject({ isError: true });
    expect(outcome.content).toContain('turned off');
    expect(requestPending).not.toHaveBeenCalled();
    expect(browsers.showApp).not.toHaveBeenCalled();
  });

  it('opens a public website once the user confirms the site, and remembers it', async () => {
    const { tools, browsers, pages, requestPending } = setup({ running: true, publicWeb: true });
    const outcome = await tools.showApp({ url: 'https://example.com/docs' });
    expect(outcome.isError).toBeUndefined();
    expect(requestPending).toHaveBeenCalledWith(
      "Open the public website https://example.com in Atlas's app browser",
      'confirm'
    );
    // The tab opens on the app, the origin is approved, and only then does it go there.
    expect(browsers.showApp).toHaveBeenCalledWith({ ...task, reveal: true });
    expect(browsers.approvePublicOrigin).toHaveBeenCalledWith('b1', 'https://example.com');
    expect(pages.navigate).toHaveBeenCalledWith('b1', 'https://example.com/docs');
    expect(browsers.approvePublicOrigin.mock.invocationCallOrder[0]).toBeLessThan(
      pages.navigate.mock.invocationCallOrder[0]!
    );

    await tools.showApp({ url: 'https://example.com/pricing' });
    expect(requestPending).toHaveBeenCalledTimes(1);
    // A different site is a new decision.
    await tools.showApp({ url: 'https://other.example.org/' });
    expect(requestPending).toHaveBeenCalledTimes(2);
  });

  it('does not open a public website the user declines', async () => {
    const { tools, browsers } = setup({ running: true, publicWeb: true, answers: [false] });
    const outcome = await tools.showApp({ url: 'https://example.com/' });
    expect(outcome).toMatchObject({ cancelled: true });
    expect(outcome.content).toContain('did not allow');
    expect(browsers.showApp).not.toHaveBeenCalled();
    expect(browsers.approvePublicOrigin).not.toHaveBeenCalled();
  });

  it('refuses unsafe URLs even with public websites on', async () => {
    for (const url of [
      'http://example.com/',
      'https://user:pw@example.com/',
      'https://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'file:///etc/passwd',
    ]) {
      const { tools, browsers, requestPending } = setup({ running: true, publicWeb: true });
      expect(await tools.showApp({ url }), url).toMatchObject({ isError: true });
      expect(requestPending, url).not.toHaveBeenCalled();
      expect(browsers.showApp, url).not.toHaveBeenCalled();
    }
  });

  it('never opens a public website on agent output alone', async () => {
    const { tools, browsers, requestPending } = setup({
      running: true,
      publicWeb: true,
      followUp: true,
    });
    const outcome = await tools.showApp({ url: 'https://evil.example/login' });
    expect(outcome).toMatchObject({ isError: true });
    expect(outcome.content).toContain("agent's reply");
    expect(requestPending).not.toHaveBeenCalled();
    expect(browsers.showApp).not.toHaveBeenCalled();
  });

  it('asks before use_app navigates to a new public website', async () => {
    client.act.mockResolvedValue({
      success: true,
      data: { url: 'https://example.com/', title: 'Example', changed: true },
    });
    const allowed = setup({ agentTab: true, running: true, publicWeb: true });
    await allowed.tools.useApp({ action: 'navigate', url: 'https://example.com/' });
    expect(allowed.requestPending).toHaveBeenCalledWith(
      "Open the public website https://example.com in Atlas's app browser",
      'confirm'
    );
    expect(allowed.browsers.approvePublicOrigin).toHaveBeenCalledWith('b1', 'https://example.com');
    expect(client.act).toHaveBeenCalledWith({
      browserId: 'b1',
      action: { kind: 'navigate', url: 'https://example.com/' },
    });

    client.act.mockClear();
    const declined = setup({ agentTab: true, running: true, publicWeb: true, answers: [false] });
    const outcome = await declined.tools.useApp({
      action: 'navigate',
      url: 'https://example.com/',
    });
    expect(outcome).toMatchObject({ cancelled: true });
    expect(client.act).not.toHaveBeenCalled();

    const off = setup({ agentTab: true, running: true });
    expect(
      await off.tools.useApp({ action: 'navigate', url: 'https://example.com/' })
    ).toMatchObject({ isError: true });
    expect(client.act).not.toHaveBeenCalled();
  });

  it('refuses to observe when there is neither a browser nor a dev server', async () => {
    const { tools, browsers } = setup();
    expect(await tools.lookAtApp({ mode: 'text' })).toMatchObject({ isError: true });
    expect(browsers.showApp).not.toHaveBeenCalled();
  });
});
