import { toast } from '@emdash/ui/react/primitives';
import { observable, reaction, runInAction } from 'mobx';
import {
  DEFAULT_APP_BROWSER_SETTINGS,
  type AppBrowserSettings,
} from '@core/features/browser/contributions/settings';
import {
  asAvailableProject,
  getProjectStore,
} from '@core/features/projects/api/browser/stores/project-selectors';
import {
  fetchAppSettingsMeta,
  getAppSettingValueSnapshot,
} from '@core/features/settings/api/browser/app-settings-client';
import { PreviewServerStore } from '@core/features/tasks/api/browser/stores/preview-server-store';
import { taskViewDef } from '@core/features/tasks/contributions/views';
import { getTaskComposition } from '@core/features/workbench/api/browser/task-composition-selectors';
import { getLifecycleScriptsClient } from '@core/features/workspaces/api/browser/client';
import {
  isIsolatedBrowserPartition,
  type BrowserAutomationActor,
  type BrowserEvent,
} from '@core/primitives/browser/api';
import { getNavigation } from '@core/primitives/navigation/browser/navigation-selectors';
import { routeAppBrowserRequest, type AppBrowserRoute } from '../app-browser-route';
import { BackgroundAppBrowsers } from './background-app-browsers';
import { browserSessionStore } from './browser-session-store';
import { browserTabMounts } from './browser-tab-mounts';
import { getBrowserClient } from './client';
import { taskBrowserControl } from './task-browser-control';
import {
  listTaskViewBrowserTabs,
  openAgentTaskViewBrowserTab,
  type TaskViewBrowserTabInfo,
} from './task-view-browser-tabs';

/** A task's place: its project, workspace and task ids. */
export type TaskAppRef = { projectId: string; workspaceId: string; taskId: string };

export type BrowserLease = { until: number; actor: BrowserAutomationActor };

export type TaskAppBrowserOptions = {
  /**
   * Answer agents' open requests from main. Only one owner may: the app-scoped instance does;
   * tests turn it off to exercise the rest alone.
   */
  serveOpenRequests: boolean;
};

type OpenRequest = Extract<BrowserEvent, { type: 'open-request' }>;

/** The task view's browser tab kind (see the browser slice's tab provider). */
const BROWSER_TAB = 'browser';
const APP_START_TIMEOUT_MS = 90_000;
/** How long an agent's request waits for the user's answer (main waits 30 s in total). */
const CONSENT_ANSWER_MS = 25_000;
/** The offer stays up longer; a late "Allow" still hands the tab over for the agent's retry. */
const CONSENT_TOAST_MS = 120_000;

/**
 * Owns the task app browsers agents and the conductor use: browser tabs in each task's own view.
 * It answers agents' open requests (which tab, the developer's consent, a new tab when there is
 * none), runs and stops a task's app, knows its dev servers, tracks who drives each browser, and
 * keeps a bounded set of hidden pages so agents can work in a task whose view is closed
 * (`background`, rendered by `BackgroundAppBrowserHost`).
 *
 * It never moves the developer except where they asked: `showApp` with `reveal`.
 */
export class TaskAppBrowserService {
  /** Control leases models hold, by browser id. */
  readonly leases = observable.map<string, BrowserLease>();
  /** Last model action per browser ("Conductor: click"), by browser id. */
  readonly activity = observable.map<string, string>();
  /** Tasks whose app is starting ("Run app"), by task id. */
  readonly starting = observable.set<string>();
  /** Pages kept for agents while their task view is closed. */
  readonly background: BackgroundAppBrowsers;
  private readonly servers = new Map<string, PreviewServerStore>();
  private readonly disposers: (() => void)[] = [];
  private readonly startTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly leaseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Open consent prompts per task; concurrent agent requests share one prompt. */
  private readonly consents = new Map<string, Promise<boolean>>();
  private unsubscribeEvents: (() => void) | null = null;
  private settings: AppBrowserSettings = DEFAULT_APP_BROWSER_SETTINGS;
  private disposed = false;

  constructor(private readonly options: TaskAppBrowserOptions) {
    this.background = new BackgroundAppBrowsers({
      eligible: (browserId) => {
        const session = browserSessionStore.getSession(browserId);
        return (
          session !== undefined &&
          isIsolatedBrowserPartition(session.partition) &&
          taskBrowserControl.control(browserId) === 'agents'
        );
      },
      tabMounted: (browserId) => browserTabMounts.has(browserId),
      isLeased: (browserId) => this.isLeased(browserId),
      now: () => Date.now(),
    });
  }

  start(): void {
    void this.refreshSettings();
    void this.subscribe();
    this.disposers.push(this.background.start());
  }

  dispose(): void {
    this.disposed = true;
    for (const dispose of this.disposers.splice(0)) dispose();
    this.unsubscribeEvents?.();
    for (const store of this.servers.values()) store.dispose();
    this.servers.clear();
    for (const timer of this.startTimers.values()) clearTimeout(timer);
    for (const timer of this.leaseTimers.values()) clearTimeout(timer);
  }

  // ── Browsers ───────────────────────────────────────────────────────────────

  isLeased(browserId: string): boolean {
    const lease = this.leases.get(browserId);
    return lease !== undefined && lease.until > Date.now();
  }

  /** The task's browser agents may use now (a tab on its isolated profile handed to agents). */
  agentBrowserForTask(projectId: string, taskId: string): string | null {
    return pickAgentReady(listTaskViewBrowserTabs(projectId, taskId))?.browserId ?? null;
  }

  /**
   * Shows the task's app in an agent-ready browser tab in its own view: the one it has, else a new
   * one beside the chat, on `url` or the task's dev server. `reveal` takes the developer to the
   * task view with the tab in front; only pass it when they asked to see the app. Without it the
   * tab gets a hidden page while the view is closed. Its browser id, or null when the task has
   * no view to open it in or main refused it.
   */
  async showApp(input: TaskAppRef & { url?: string; reveal: boolean }): Promise<string | null> {
    const existing = this.agentBrowserForTask(input.projectId, input.taskId);
    let browserId = existing;
    if (existing) {
      const shown = browserSessionStore.getSession(existing)?.currentUrl;
      const blank = !shown || shown === 'about:blank';
      const target = input.url ?? (blank ? this.devServerUrls(input)[0] : undefined);
      if (target && target !== shown) browserSessionStore.requestNavigation(existing, target);
    } else {
      browserId = await openAgentTaskViewBrowserTab(
        input.projectId,
        input.taskId,
        input.url ?? this.devServerUrls(input)[0]
      );
    }
    if (!browserId) return null;
    if (input.reveal) this.reveal(input, browserId);
    else this.background.keep(browserId);
    return browserId;
  }

  /** Closes the task's agent-driven browser tabs. Returns how many were closed. */
  closeApp(input: { projectId: string; taskId: string }): number {
    const layout = getTaskComposition(input.projectId, input.taskId)?.paneLayout;
    if (!layout) return 0;
    let closed = 0;
    for (const group of layout.groups) {
      for (const entry of [...group.pane.entries.values()]) {
        if (entry.kind !== BROWSER_TAB) continue;
        const browserId = (entry.state as { browserId?: unknown }).browserId;
        if (typeof browserId !== 'string') continue;
        if (taskBrowserControl.control(browserId) !== 'agents') continue;
        this.background.release(browserId);
        group.pane.closeTab(entry.tabId);
        closed += 1;
      }
    }
    return closed;
  }

  async stopLease(browserId: string): Promise<void> {
    runInAction(() => this.leases.delete(browserId));
    const client = await getBrowserClient();
    await client.stopLease({ browserId });
  }

  /** Whether the conductor may open public websites at all (the setting, read fresh). */
  async conductorPublicWebEnabled(): Promise<boolean> {
    await this.refreshSettings();
    const { enabled, conductorControl, conductorPublicWeb } = this.settings;
    return enabled && conductorControl && conductorPublicWeb;
  }

  publicOriginApproved(browserId: string, origin: string): boolean {
    return taskBrowserControl.publicOriginApproved(browserId, origin);
  }

  /** Records the developer's approval of a public origin for this browser and tells main. */
  async approvePublicOrigin(browserId: string, origin: string): Promise<boolean> {
    return taskBrowserControl.approvePublicOrigin(browserId, origin);
  }

  /** Takes the developer to the task view with the browser's tab in front. */
  private reveal(task: { projectId: string; taskId: string }, browserId: string): void {
    getNavigation().navigate(taskViewDef({ projectId: task.projectId, taskId: task.taskId }));
    const layout = getTaskComposition(task.projectId, task.taskId)?.paneLayout;
    for (const group of layout?.groups ?? []) {
      for (const entry of group.pane.entries.values()) {
        if (entry.kind !== BROWSER_TAB) continue;
        if ((entry.state as { browserId?: unknown }).browserId !== browserId) continue;
        layout?.setActiveGroup(group.paneId);
        group.pane.setActiveTab(entry.tabId);
        return;
      }
    }
  }

  // ── Dev servers ────────────────────────────────────────────────────────────

  /** Dev-server URLs for a workspace; starts watching it on first use. */
  devServerUrls(input: { projectId: string; workspaceId: string }): string[] {
    return this.serverStore(input).urls;
  }

  appRunning(input: { projectId: string; workspaceId: string }): boolean {
    return this.serverStore(input).servers.length > 0;
  }

  private serverStore(input: { projectId: string; workspaceId: string }): PreviewServerStore {
    let store = this.servers.get(input.workspaceId);
    if (!store) {
      const project = asAvailableProject(getProjectStore(input.projectId));
      store = new PreviewServerStore({
        projectId: input.projectId,
        workspaceId: input.workspaceId,
        ...(project ? { hostAccess: project.host } : {}),
      });
      store.start();
      this.servers.set(input.workspaceId, store);
    }
    return store;
  }

  /**
   * "Run app": starts the task's run script and, once its server is up, opens the app in a
   * browser tab in the task view (when that setting is on). Never moves the developer.
   */
  async runApp(input: TaskAppRef): Promise<void> {
    const existing = this.devServerUrls(input)[0];
    if (existing) {
      await this.showApp({ ...input, url: existing, reveal: false });
      return;
    }
    const client = await getLifecycleScriptsClient();
    const result = await client.start({
      workspaceId: input.workspaceId,
      script: 'run',
      provenance: 'manual',
    });
    if (!result.success) {
      const message = 'message' in result.error ? result.error.message : String(result.error.type);
      toast.error('Could not run the app', {
        description: `${message}. Add a run script in the project's .emdash.json or settings.`,
      });
      return;
    }
    runInAction(() => this.starting.add(input.taskId));
    await this.refreshSettings();
    const store = this.serverStore(input);
    const dispose = reaction(
      () => store.urls[0],
      (url) => {
        if (!url) return;
        finish();
        if (this.settings.autoOpenOnRun) void this.showApp({ ...input, url, reveal: false });
      }
    );
    const finish = () => {
      dispose();
      clearTimeout(this.startTimers.get(input.taskId));
      this.startTimers.delete(input.taskId);
      runInAction(() => this.starting.delete(input.taskId));
    };
    this.startTimers.set(
      input.taskId,
      setTimeout(() => {
        finish();
        toast('The app has not opened a port yet', {
          description: 'Check the run script output in the task view.',
        });
      }, APP_START_TIMEOUT_MS)
    );
  }

  async stopApp(input: TaskAppRef): Promise<void> {
    const client = await getLifecycleScriptsClient();
    const result = await client.stop({ workspaceId: input.workspaceId, script: 'run' });
    if (!result.success) {
      // Not started by the run script (a terminal-started server): stop what was detected.
      const store = this.serverStore(input);
      await Promise.all(store.servers.map((server) => store.stop(server.id).catch(() => {})));
    }
    runInAction(() => this.starting.delete(input.taskId));
  }

  // ── Main-process events ────────────────────────────────────────────────────

  private async refreshSettings(): Promise<void> {
    const snapshot = getAppSettingValueSnapshot('canvasBrowser');
    if (snapshot) {
      this.settings = snapshot;
      return;
    }
    const meta = await fetchAppSettingsMeta('canvasBrowser').catch(() => undefined);
    if (meta) this.settings = meta.value;
  }

  private async subscribe(): Promise<void> {
    const client = await getBrowserClient();
    const unsubscribe = await client.events.subscribe(undefined, {
      onEvent: (event) => this.handleEvent(event),
      onGap: () => {},
    });
    if (this.disposed) unsubscribe();
    else this.unsubscribeEvents = unsubscribe;
  }

  /** Handles one event from main; public for tests. */
  handleEvent(event: BrowserEvent): void {
    if (event.type === 'automation') {
      runInAction(() => {
        if (event.leaseUntil) {
          this.leases.set(event.browserId, { until: event.leaseUntil, actor: event.actor });
          this.scheduleLeaseExpiry(event.browserId, event.leaseUntil);
        } else if (event.action === 'lease') {
          this.leases.delete(event.browserId);
        }
        this.activity.set(
          event.browserId,
          `${actorName(event.actor)}: ${event.action}${event.ok ? '' : ' (failed)'}`
        );
      });
      this.background.touch(event.browserId);
      return;
    }
    if (event.type === 'open-request' && this.options.serveOpenRequests) {
      void this.handleOpenRequest(event);
    }
  }

  private scheduleLeaseExpiry(browserId: string, until: number): void {
    clearTimeout(this.leaseTimers.get(browserId));
    this.leaseTimers.set(
      browserId,
      setTimeout(
        () => {
          this.leaseTimers.delete(browserId);
          const lease = this.leases.get(browserId);
          if (lease && lease.until <= Date.now()) runInAction(() => this.leases.delete(browserId));
        },
        Math.max(0, until - Date.now()) + 50
      )
    );
  }

  /**
   * An agent (via main) wants its task's browser. `observe` only uses a tab that exists, so it
   * can be read. `control` uses the task's tab, handed to agents with the developer's consent
   * when they drive it, or opens a new agent tab beside the chat. Either way the developer stays
   * where they are; a tab whose view is closed gets a hidden page.
   */
  async handleOpenRequest(event: OpenRequest): Promise<void> {
    await this.refreshSettings();
    const client = await getBrowserClient();
    const ack = (browserId: string | null, denial?: 'disabled' | 'declined' | 'consent-pending') =>
      client.ackOpenRequest({
        requestId: event.requestId,
        browserId,
        ...(denial ? { denial } : {}),
      });
    if (!this.settings.enabled) {
      await ack(null, 'disabled');
      return;
    }
    const route = routeAppBrowserRequest({
      access: event.access,
      requestedBrowserId: event.browserId ?? null,
      taskViewTabs: listTaskViewBrowserTabs(event.projectId, event.taskId),
      taskViewOnScreen: taskViewOnScreen(event.projectId, event.taskId),
    });
    if (route.kind === 'none') {
      await ack(null);
      return;
    }
    if (route.kind === 'new-task-tab') {
      const url = event.url ?? this.devServerUrls(event)[0];
      const browserId = await openAgentTaskViewBrowserTab(event.projectId, event.taskId, url);
      if (browserId) this.background.keep(browserId);
      await ack(browserId);
      return;
    }
    await this.serveTab(event, route, ack);
  }

  /** Serves a request from an existing tab, handed over with the developer's consent if needed. */
  private async serveTab(
    event: OpenRequest,
    route: Extract<AppBrowserRoute, { kind: 'task-tab' }>,
    ack: (browserId: string | null, denial?: 'declined' | 'consent-pending') => Promise<unknown>
  ): Promise<void> {
    const { browserId } = route;
    if (route.handOver) {
      const answer = await withTimeout(
        this.askToShare(event.taskId, event.actor, {
          title: `${actorName(event.actor)} wants to use the browser beside its chat`,
          description: route.isolate
            ? "It is on your own browser profile, so it moves to this task's isolated profile first and opens the task's app there (your page and logins stay behind). Take it back any time."
            : "Agents can already see it. Allow clicking and typing on this task's app? Take it back any time.",
          allow: () => taskBrowserControl.handOver(browserId, this.devServerUrls(event)),
        }),
        CONSENT_ANSWER_MS
      );
      if (answer !== true) {
        await ack(null, answer === false ? 'declined' : 'consent-pending');
        return;
      }
    }
    if (event.url && event.access === 'control') {
      browserSessionStore.requestNavigation(browserId, event.url);
    }
    // Only an agent-driven page on the isolated profile is ever hidden (see `background`).
    this.background.keep(browserId);
    await ack(browserId);
  }

  /**
   * Asks the user to let agents drive a browser they control (one prompt per task at a time).
   * Resolves true once `allow` handed it over.
   */
  private askToShare(
    taskId: string,
    actor: BrowserAutomationActor,
    prompt: { title: string; description: string; allow: () => Promise<boolean> }
  ): Promise<boolean> {
    const pending = this.consents.get(taskId);
    if (pending) return pending;
    const answer = new Promise<boolean>((resolve) => {
      toast(prompt.title, {
        id: `app-browser-consent-${taskId}`,
        description: prompt.description,
        duration: CONSENT_TOAST_MS,
        action: {
          label: 'Let agents drive',
          onClick: () => {
            void prompt.allow().then(resolve, () => resolve(false));
          },
        },
      });
    });
    const tracked = answer.finally(() => this.consents.delete(taskId));
    this.consents.set(taskId, tracked);
    setTimeout(() => this.consents.delete(taskId), CONSENT_TOAST_MS);
    return tracked;
  }
}

/** The agent-ready tab the developer most likely uses: in front first. */
function pickAgentReady(tabs: readonly TaskViewBrowserTabInfo[]): TaskViewBrowserTabInfo | null {
  const ready = tabs.filter((tab) => tab.isolated && tab.control === 'agents');
  return ready.find((tab) => tab.inFront) ?? ready[0] ?? null;
}

/** The developer is in this task's view right now. */
export function taskViewOnScreen(projectId: string, taskId: string): boolean {
  const ref = getNavigation().currentRef;
  const params = ref.params as { projectId?: string; taskId?: string };
  return (
    ref.viewId === taskViewDef.id && params.projectId === projectId && params.taskId === taskId
  );
}

/** Resolves with the promise's value, or `null` if it has not settled in time. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    void promise.then((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

export function actorName(actor: BrowserAutomationActor): string {
  return actor.kind === 'conductor' ? 'Conductor' : (actor.name ?? 'Agent');
}
