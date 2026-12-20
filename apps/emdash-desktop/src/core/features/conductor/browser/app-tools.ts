import type { AgentRosterStore } from '@core/features/agent-roster/api/browser/stores/agent-roster-store';
import { browserSessionStore } from '@core/features/browser/api/browser/browser-session-store';
import { getBrowserClient } from '@core/features/browser/api/browser/client';
import type { TaskAppBrowserService } from '@core/features/browser/api/browser/task-app-browsers';
import { taskBrowserControl } from '@core/features/browser/api/browser/task-browser-control';
import { listTaskViewBrowserTabs } from '@core/features/browser/api/browser/task-view-browser-tabs';
import { isLocalAppUrl } from '@core/primitives/agents/api/completion-report';
import {
  describeBrowserAction,
  describePublicUrlDenial,
  evaluatePublicUrl,
  formatActResult,
  formatAutomationError,
  formatObservation,
  isMutatingBrowserAction,
  parseUseArgs,
  type BrowserAction,
} from '@core/primitives/browser/api';
import type { ConductorToolInput, ToolOutcome } from '../api/tools';
import { endedTurn } from './roster';

/** The task a conductor app tool acts on. */
export type AppTask = {
  readonly taskId: string;
  readonly projectId: string;
  readonly workspaceId: string;
  readonly name: string;
};

/** What the app tools use of the task app browsers. */
export type AppBrowsers = Pick<
  TaskAppBrowserService,
  | 'agentBrowserForTask'
  | 'showApp'
  | 'closeApp'
  | 'runApp'
  | 'stopApp'
  | 'devServerUrls'
  | 'appRunning'
  | 'conductorPublicWebEnabled'
  | 'publicOriginApproved'
  | 'approvePublicOrigin'
> & {
  readonly background: Pick<TaskAppBrowserService['background'], 'keep'>;
};

/** The browser pages the app tools read and hand over; the browser slice's stores by default. */
export type AppBrowserPages = {
  /** The page a browser shows, if it has one. */
  url(browserId: string): string | undefined;
  /** A browser tab in the task's view that is not handed to agents yet (in front first). */
  userTab(projectId: string, taskId: string): string | null;
  /** Hands a tab the developer drives to agents (on the task's isolated profile). */
  handOver(browserId: string, devServerUrls: readonly string[]): Promise<boolean>;
  navigate(browserId: string, url: string): void;
};

const slicePages: AppBrowserPages = {
  url: (browserId) => browserSessionStore.getSession(browserId)?.currentUrl,
  userTab: (projectId, taskId) => {
    const tabs = listTaskViewBrowserTabs(projectId, taskId);
    return (tabs.find((tab) => tab.inFront) ?? tabs[0])?.browserId ?? null;
  },
  handOver: (browserId, devServerUrls) => taskBrowserControl.handOver(browserId, devServerUrls),
  navigate: (browserId, url) => browserSessionStore.requestNavigation(browserId, url),
};

export type AppToolDeps = {
  readonly roster: AgentRosterStore;
  readonly browsers: AppBrowsers;
  readonly pages?: AppBrowserPages;
  requestPending(label: string, kind: 'direct' | 'confirm' | null): Promise<boolean>;
  /** Resolves the tool's `agent` argument (or the focus) to a task with a workspace. */
  resolveTask(agent: string | undefined): { task: AppTask } | { error: string };
  /** The running turn acts on agent output (a completion follow-up), not on the user's words. */
  actingOnAgentOutput?(): boolean;
  /**
   * While an agent's request is decided: the asking agent's task. show_app then opens only that
   * task's app, on its detected dev servers.
   */
  requestScope?(): { taskId: string } | null;
};

/**
 * After the user lets the conductor drive an app once, further actions within this window run
 * without asking again (main's control lease is the visible signal).
 */
const DRIVE_GRACE_MS = 60_000;

/**
 * The conductor's app tools: run, show, observe, and drive a task's app browser, a browser tab in
 * the task's own view. Only show_app takes the developer there; the others work while they are
 * elsewhere (a closed view's tab gets a hidden page).
 */
export class ConductorAppTools {
  private readonly approvedUntil = new Map<string, number>();
  private readonly pages: AppBrowserPages;

  constructor(
    private readonly deps: AppToolDeps,
    private readonly now: () => number = Date.now
  ) {
    this.pages = deps.pages ?? slicePages;
  }

  async startApp(input: ConductorToolInput<'start_app'>): Promise<ToolOutcome> {
    const resolved = this.deps.resolveTask(input.agent);
    if ('error' in resolved) return { content: resolved.error, isError: true };
    const { task } = resolved;
    const running = this.deps.browsers.devServerUrls(task)[0];
    if (running) {
      await this.deps.browsers.showApp({ ...task, url: running, reveal: false });
      return {
        content: `${task.name}'s app is already running at ${running}. It is open in a browser tab in the task's view.`,
      };
    }
    if (!(await this.deps.requestPending(`Run ${task.name}'s app`, 'direct'))) {
      return { content: 'Cancelled by the user.' };
    }
    await this.deps.browsers.runApp(task);
    return {
      content: `Starting ${task.name}'s app with its run script. Its browser opens as a tab in the task's view when the dev server is up; check again with look_at_app in a moment.`,
    };
  }

  async stopApp(input: ConductorToolInput<'stop_app'>): Promise<ToolOutcome> {
    const resolved = this.deps.resolveTask(input.agent);
    if ('error' in resolved) return { content: resolved.error, isError: true };
    const { task } = resolved;
    if (!(await this.deps.requestPending(`Stop ${task.name}'s app`, 'direct'))) {
      return { content: 'Cancelled by the user.' };
    }
    await this.deps.browsers.stopApp(task);
    return { content: `Stopped ${task.name}'s app.` };
  }

  async showApp(input: ConductorToolInput<'show_app'>): Promise<ToolOutcome> {
    const resolved = this.deps.resolveTask(input.agent);
    if ('error' in resolved) return { content: resolved.error, isError: true };
    const { task } = resolved;
    const scope = this.deps.requestScope?.() ?? null;
    if (scope && task.taskId !== scope.taskId) {
      return {
        content:
          "While deciding an agent's request, show_app opens only that agent's own app. Leave other agents' apps alone.",
        isError: true,
      };
    }
    const existing = this.deps.browsers.agentBrowserForTask(task.projectId, task.taskId);
    const existingUrl = existing ? this.pages.url(existing) : undefined;
    const known = existingUrl && existingUrl !== 'about:blank' ? existingUrl : undefined;
    const servers = this.deps.browsers.devServerUrls(task);
    const served = servers[0];
    // An agent's own report is not evidence enough while it is the one asking.
    const reported = scope ? undefined : this.reportedAppUrl(task.taskId);
    let url: string | undefined;
    let publicOrigin: string | undefined;
    if (input.url) {
      const parsed = parseUseArgs(
        { action: 'navigate', url: input.url },
        known ?? served ?? reported
      );
      if (typeof parsed === 'string') return { content: parsed, isError: true };
      if (parsed.kind === 'navigate') url = parsed.url;
      if (scope && url && !servers.some((server) => sameOrigin(url!, server))) {
        return {
          content: `While deciding an agent's request, show_app opens only ${task.name}'s detected dev servers${servers.length ? ` (${servers.join(', ')})` : ' (none is detected yet)'}.`,
          isError: true,
        };
      }
      // Anything else is a public website: off unless enabled, and the user confirms each site.
      if (url && !isLocalAppUrl(url) && !sameOrigin(url, known ?? served)) {
        const admitted = await this.admitPublicUrl(task, url, existing);
        if ('outcome' in admitted) return admitted.outcome;
        publicOrigin = admitted.origin;
      }
    } else if (!known && !served && reported) {
      // No dev server detected (the agent started it itself): use the URL it reported.
      url = reported;
    }
    // A public origin is approved before the browser goes there: main checks every navigation.
    const browserId = await this.deps.browsers.showApp({
      ...task,
      ...(url && !publicOrigin ? { url } : {}),
      reveal: true,
    });
    if (!browserId) {
      return {
        content: `Could not open ${task.name}'s app: the task has no view to open a browser tab in, or the app browser is turned off in Settings, Browser.`,
        isError: true,
      };
    }
    if (publicOrigin && url) {
      await this.deps.browsers.approvePublicOrigin(browserId, publicOrigin);
      this.pages.navigate(browserId, url);
    }
    const page = url ?? this.pages.url(browserId);
    const shown = page && page !== 'about:blank' ? ` at ${page}` : '';
    const running = this.deps.browsers.appRunning(task)
      ? ''
      : ' No dev server is detected yet; start_app runs it.';
    return { content: `Showing ${task.name}'s app${shown} in its task view.${running}` };
  }

  async closeApp(input: ConductorToolInput<'close_app'>): Promise<ToolOutcome> {
    const resolved = this.deps.resolveTask(input.agent);
    if ('error' in resolved) return { content: resolved.error, isError: true };
    const closed = this.deps.browsers.closeApp(resolved.task);
    if (closed === 0) return { content: `${resolved.task.name} has no app browser open.` };
    return { content: `Closed ${resolved.task.name}'s app browser.` };
  }

  async lookAtApp(input: ConductorToolInput<'look_at_app'>): Promise<ToolOutcome> {
    const target = await this.controllable(input.agent, { mutating: false });
    if ('outcome' in target) return target.outcome;
    const client = await getBrowserClient();
    const result = await client.observe({
      browserId: target.browserId,
      mode: input.mode,
      includeConsole: input.include_console ?? false,
    });
    if (!result.success) return { content: formatAutomationError(result.error), isError: true };
    const { image, ...rest } = result.data;
    return {
      content: formatObservation(rest),
      ...(image ? { images: [image] } : {}),
    };
  }

  async useApp(input: ConductorToolInput<'use_app'>): Promise<ToolOutcome> {
    const { agent, ...args } = input;
    const target = await this.controllable(agent, { mutating: true });
    if ('outcome' in target) return target.outcome;
    const action = parseUseArgs(args, this.pages.url(target.browserId) ?? 'about:blank');
    if (typeof action === 'string') return { content: action, isError: true };
    if (action.kind === 'navigate' && this.leavesTheApp(target.task, action.url)) {
      const admitted = await this.admitPublicUrl(target.task, action.url, target.browserId);
      if ('outcome' in admitted) return admitted.outcome;
      await this.deps.browsers.approvePublicOrigin(target.browserId, admitted.origin);
    }
    const approved = await this.approveDrive(target.browserId, target.task, action);
    if (!approved) return { content: 'Cancelled by the user.' };
    const client = await getBrowserClient();
    const result = await client.act({ browserId: target.browserId, action });
    if (!result.success) return { content: formatAutomationError(result.error), isError: true };
    return { content: formatActResult(action, result.data) };
  }

  /** A local app URL that one of the task's agents reported in its latest final reply. */
  private reportedAppUrl(taskId: string): string | undefined {
    for (const entry of this.deps.roster.entries) {
      if (entry.taskId !== taskId || !endedTurn(entry)) continue;
      const url = entry.completionReport?.appUrls[0];
      if (url) return url;
    }
    return undefined;
  }

  /** A public https URL outside the task's own app; main judges every other URL. */
  private leavesTheApp(task: AppTask, url: string): boolean {
    if (!evaluatePublicUrl(url).ok) return false;
    return !this.deps.browsers.devServerUrls(task).some((served) => sameOrigin(url, served));
  }

  /**
   * The gate for sending a task's browser to a public website: never on agent output alone, only
   * with the setting on, only for https hosts on the public internet, and only after the user
   * confirmed that origin for this browser. Main enforces the same approval on every navigation.
   */
  private async admitPublicUrl(
    task: AppTask,
    url: string,
    browserId: string | null
  ): Promise<{ origin: string } | { outcome: ToolOutcome }> {
    const refuse = (content: string) => ({ outcome: { content, isError: true } });
    if (this.deps.actingOnAgentOutput?.()) {
      return refuse(
        `Not opening ${url}: an agent's reply cannot send the browser to a public website. Offer it to the user; open it when they ask.`
      );
    }
    const decision = evaluatePublicUrl(url);
    if (!decision.ok)
      return refuse(`Not opening it: ${describePublicUrlDenial(decision.reason, url)}`);
    if (!(await this.deps.browsers.conductorPublicWebEnabled())) {
      return refuse(
        `Not opening ${url}: public websites are turned off. The user can turn on "Conductor can open public websites" in Settings, Browser. Do not retry until they have.`
      );
    }
    const { origin } = decision;
    if (browserId && this.deps.browsers.publicOriginApproved(browserId, origin)) return { origin };
    const label = `Open the public website ${origin} in ${task.name}'s app browser`;
    if (!(await this.deps.requestPending(label, 'confirm'))) {
      return {
        outcome: { content: `The user did not allow ${origin}. Do not retry.`, cancelled: true },
      };
    }
    return { origin };
  }

  /** Forgets approvals (the user stopped the lease or took the app back). */
  revoke(browserId: string): void {
    this.approvedUntil.delete(browserId);
  }

  /**
   * The task's browser, ready for the conductor: its agent tab, a tab the developer hands over
   * when they confirm, or a new agent tab on the running app. Observation never hands control
   * over by itself. The tab gets a page even while its view is closed.
   */
  private async controllable(
    agent: string | undefined,
    options: { mutating: boolean }
  ): Promise<{ browserId: string; task: AppTask } | { outcome: ToolOutcome }> {
    const resolved = this.deps.resolveTask(agent);
    if ('error' in resolved) return { outcome: { content: resolved.error, isError: true } };
    const { task } = resolved;
    let browserId = this.deps.browsers.agentBrowserForTask(task.projectId, task.taskId);
    if (!browserId) {
      const userTab = this.pages.userTab(task.projectId, task.taskId);
      if (userTab) {
        const label = options.mutating
          ? `Let the conductor use ${task.name}'s app`
          : `Let the conductor see ${task.name}'s app`;
        if (!(await this.deps.requestPending(label, 'confirm'))) {
          return {
            outcome: {
              content:
                "The user keeps this app to themselves. Do not retry; they can hand the task's browser tab to agents.",
            },
          };
        }
        const handed = await this.pages.handOver(userTab, this.deps.browsers.devServerUrls(task));
        if (!handed) {
          return {
            outcome: {
              content: 'Could not hand the app to agents (browser control may be off in Settings).',
              isError: true,
            },
          };
        }
        // Confirming control counts as approving this action.
        this.approvedUntil.set(userTab, this.now() + DRIVE_GRACE_MS);
        browserId = this.deps.browsers.agentBrowserForTask(task.projectId, task.taskId) ?? userTab;
      } else {
        if (!this.deps.browsers.appRunning(task)) {
          return {
            outcome: {
              content: `${task.name} has no app browser and no running dev server. Use start_app first.`,
              isError: true,
            },
          };
        }
        browserId = await this.deps.browsers.showApp({ ...task, reveal: false });
        if (!browserId) {
          return {
            outcome: {
              content: `Could not open ${task.name}'s app: the task has no view to open a browser tab in, or the app browser is turned off in Settings, Browser.`,
              isError: true,
            },
          };
        }
      }
    }
    this.deps.browsers.background.keep(browserId);
    return { browserId, task };
  }

  private async approveDrive(
    browserId: string,
    task: AppTask,
    action: BrowserAction
  ): Promise<boolean> {
    if (!isMutatingBrowserAction(action)) return true;
    const now = this.now();
    if ((this.approvedUntil.get(browserId) ?? 0) > now) {
      this.approvedUntil.set(browserId, now + DRIVE_GRACE_MS);
      return true;
    }
    const label = `${task.name}'s app: ${describeBrowserAction(action)}`;
    if (!(await this.deps.requestPending(label, 'direct'))) return false;
    this.approvedUntil.set(browserId, this.now() + DRIVE_GRACE_MS);
    return true;
  }
}

function sameOrigin(url: string, base: string | undefined): boolean {
  if (!base) return false;
  try {
    return new URL(url).origin === new URL(base).origin;
  } catch {
    return false;
  }
}
