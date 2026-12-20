import { action, computed, makeObservable, observable, reaction, runInAction } from 'mobx';
import {
  AGENT_WINDOW_NAMES,
  agentWindowName,
  parseAgentWindowNameSlot,
} from '@core/features/conversations/api/agent-window-names';
import type { ConversationStore } from '@core/features/conversations/api/browser/conversation-manager';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import type { ProjectManagerStore } from '@core/features/projects/api/browser/stores/project-manager';
import { asAvailableProject } from '@core/features/projects/api/browser/stores/project-selectors';
import type { TaskStore } from '@core/features/tasks/api/browser/stores/task-store';
import { taskManagerStoreToken } from '@core/features/tasks/contributions/browser/project-store-tokens';
import type { AgentStatus, NotificationType, RunningSubAgent } from '@core/primitives/agents/api';
import type { CompletionReport } from '@core/primitives/agents/api/completion-report';
import type { ConductorDecisionMark } from '@core/primitives/agents/api/conductor-decisions';
import { log } from '@core/primitives/logging/browser/logger';
import type { MementoHandle } from '@core/primitives/mementos/browser';
import { isProvisioned } from '@core/primitives/task-state/browser/task-state';
import {
  agentNamesMemento,
  type AgentNamesState,
  type LegacyCanvasNamesState,
} from '../../../contributions/mementos';
import {
  assignSpokenName,
  duplicateSpokenNames,
  isLegacySpokenName,
  recentlyRetiredNames,
  retireSpokenNames,
  spokenNameKey,
} from '../../agent-names';
import { spokenProviderLabel } from '../../provider-names';

/** One agent (a conversation in a task) on the roster, derived from live stores. */
export type AgentEntry = {
  readonly conversationId: string;
  readonly taskId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly taskName: string;
  readonly providerId: string;
  readonly conversationTitle: string;
  readonly type: 'pty' | 'acp';
  readonly status: AgentStatus;
  readonly seen: boolean;
  readonly notificationType: NotificationType | null;
  /** Few-word synopsis of what the agent finished (status 'completed' only). */
  readonly completionSummary: string | null;
  /** The agent's final reply, redacted and bounded (status 'completed' only). */
  readonly completionReport: CompletionReport | null;
  /** Subagents the agent is waiting on (status 'working' only); absent for none. */
  readonly backgroundAgents?: number;
  /**
   * The sub-agents running inside the agent's session, with a label each (status 'working' or
   * 'awaiting-input'); absent for none or when the host reports only `backgroundAgents`.
   */
  readonly subAgents?: readonly RunningSubAgent[];
  /**
   * The chat conductor's decision behind this status: needs_you or done with its headline, or
   * quiet; and whether a notification went out. Absent when rules or a verdict set the status.
   */
  readonly conductor?: ConductorDecisionMark;
  /** True when the task workspace is provisioned (its sessions can attach). */
  readonly taskProvisioned: boolean;
  /** True when the host reports a running session for this conversation. */
  readonly sessionActive: boolean;
  readonly workspaceId: string | null;
  readonly linesAdded: number;
  readonly linesDeleted: number;
  /** When the agent's task was created (ISO), for "the latest agent"; null while it is being made. */
  readonly createdAt: string | null;
  /** When the user last sent this agent something (ISO), if ever. */
  readonly lastInteractedAt: string | null;
};

/**
 * Decisions other slices attach to an agent (the conductor's Jev triage): how risky its pending
 * permission request is and how urgently it needs the user. Ephemeral, never persisted.
 */
export type AgentInsight = {
  readonly riskLevel?: 'low' | 'moderate' | 'elevated' | 'high';
  /** 0 (can wait) to 1 (needs the user now). */
  readonly urgency?: number;
  /** The conductor is delivering this agent's call: it is marked, never focused. */
  readonly onLine?: boolean;
};

/**
 * Whether this page runs the automatic writers of the shared names (assigning names, title
 * syncing). Several viewers show one roster; only the brain writes it on its own, so they do not
 * fight. `whenBrain` starts work when the page is or becomes the brain and returns how to stop it.
 */
export interface RosterBrainGate {
  readonly isBrain: boolean;
  whenBrain(start: () => (() => void) | void): () => void;
}

/** A page that is the only viewer: always the brain (tests, and before a gate is given). */
const SOLE_VIEWER: RosterBrainGate = {
  isBrain: true,
  whenBrain: (start) => start() ?? (() => {}),
};

const ATTENTION_STATUSES: ReadonlySet<AgentStatus> = new Set([
  'awaiting-input',
  'error',
  'completed',
]);

/** How many earlier names an agent still answers to after renames. */
const FORMER_NAMES_KEPT = 3;
/** How many names of agents that left this session are remembered as gone. */
const DEPARTED_NAMES_KEPT = 30;
/** How long a departed agent's name still means that agent to the conductor. */
const DEPARTED_NAME_TTL_MS = 10 * 60_000;
/** How long an agent must stay gone before its name is free: longer than a refused removal. */
const DEPARTURE_GRACE_MS = 60_000;
/** How often a conversation's host is asked to take the spoken name as title. */
const TITLE_SYNC_ATTEMPTS = 3;

export function needsAttention(entry: Pick<AgentEntry, 'status' | 'seen'>): boolean {
  return ATTENTION_STATUSES.has(entry.status) && !entry.seen;
}

/** Tasks whose agents are on the roster: registered, not an automation run, not archived. */
export function isRosterTask(task: TaskStore): boolean {
  if (task.state === 'unregistered') return false;
  if (task.data.type === 'automation-run') return false;
  return !('archivedAt' in task.data && task.data.archivedAt);
}

export function toAgentEntry(
  projectName: string,
  task: TaskStore,
  conversation: ConversationStore,
  runtime: { sessionActive: boolean }
): AgentEntry {
  const data = conversation.data;
  const workspaceGit = 'workspaceGit' in task.data ? task.data.workspaceGit : undefined;
  return {
    conversationId: data.id,
    taskId: data.taskId,
    projectId: data.projectId,
    projectName,
    taskName: task.displayName,
    providerId: data.providerId,
    conversationTitle: data.title,
    type: data.type === 'acp' ? 'acp' : 'pty',
    status: conversation.status,
    seen: conversation.seen,
    notificationType: conversation.lastNotificationType,
    completionSummary: conversation.completionSummary,
    completionReport: conversation.completionReport,
    ...(conversation.backgroundAgents ? { backgroundAgents: conversation.backgroundAgents } : {}),
    ...(conversation.subAgents?.length ? { subAgents: conversation.subAgents } : {}),
    ...(conversation.conductorDecision ? { conductor: conversation.conductorDecision } : {}),
    taskProvisioned: isProvisioned(task),
    sessionActive: runtime.sessionActive,
    workspaceId: task.workspaceId,
    linesAdded: workspaceGit?.linesAdded ?? 0,
    linesDeleted: workspaceGit?.linesDeleted ?? 0,
    createdAt: 'createdAt' in task.data ? task.data.createdAt : null,
    lastInteractedAt:
      data.lastInteractedAt ??
      ('lastInteractedAt' in task.data ? (task.data.lastInteractedAt ?? null) : null),
  };
}

/** The names part of the old canvas board row. */
function namesFromLegacy(legacy: LegacyCanvasNamesState): AgentNamesState {
  return {
    version: '1',
    spokenNames: { ...legacy.spokenNames },
    retiredSpokenNames: { ...legacy.retiredSpokenNames },
  };
}

export type AttachRosterOptions = {
  /** The old `canvas.board` row, read to seed `agents.names` when that has no row yet. */
  legacy?: MementoHandle<LegacyCanvasNamesState>;
  brain?: RosterBrainGate;
};

/**
 * App-scoped roster of every agent the developer has, and the authority on their spoken names.
 *
 * Entries are derived from live project/task/conversation stores. Spoken names persist in the
 * `agents.names` memento; who waits for the developer and Jev's triage are kept for the session.
 */
export class AgentRosterStore {
  private _handle: MementoHandle<AgentNamesState> | undefined;
  private _legacy: MementoHandle<LegacyCanvasNamesState> | undefined;
  private brain: RosterBrainGate = SOLE_VIEWER;
  private _fallbackState: AgentNamesState = agentNamesMemento.default;
  /** Conversations whose spoken names were claimed before they existed, this session. */
  private readonly claimedNames = new Set<string>();
  /** Where each agent was last seen on the roster this session, by conversation id. */
  private readonly seenAgents = new Map<string, { projectId: string; taskId: string }>();
  /** Names agents were renamed from this session, newest first, by conversation id. */
  private readonly formerNames = new Map<string, string[]>();
  /** When each agent seen this session was first found gone, by conversation id. */
  private readonly goneSince = new Map<string, number>();
  /** Names of agents that left the roster this session and when, newest first. */
  private readonly leftNames: { name: string; at: number }[] = [];
  /** Conversations whose leftover titles were looked at this session. */
  private readonly titlesChecked = new Set<string>();
  /** Conversations whose title still has to become their spoken name, by conversation id. */
  private readonly titlesOwed = new Map<
    string,
    {
      /** The spoken name before a rename: a title equal to it follows the rename. */
      previous?: string;
      attempts: number;
      /** The title the first try set out to replace, as a name key. */
      replacing?: string;
      inFlight?: boolean;
    }
  >();
  /** Jev triage per conversation id (risk, urgency). */
  readonly insights = observable.map<string, AgentInsight>();
  /** First time each agent was observed needing attention, by conversation id. */
  private readonly attentionSince = observable.map<string, number>();
  private readonly disposers: (() => void)[] = [];
  private disposed = false;

  constructor(private readonly projectManager: ProjectManagerStore) {
    makeObservable<AgentRosterStore, '_handle' | '_legacy' | '_fallbackState' | 'updateState'>(
      this,
      {
        _handle: observable.ref,
        _legacy: observable.ref,
        _fallbackState: observable.ref,
        state: computed,
        entries: computed,
        attentionEntries: computed,
        projectOptions: computed,
        updateState: action,
        attachMemento: action,
        setInsight: action,
        clearInsight: action,
        setSpokenName: action,
        ensureNames: action,
      }
    );
  }

  dispose(): void {
    this.disposed = true;
    for (const dispose of this.disposers.splice(0)) dispose();
  }

  /**
   * Attached from the renderer bootstrap once mementos are ready. Name keeping starts only then,
   * so names build on stored state rather than the default. When `agents.names` has no row yet,
   * names come from the old canvas board row: read at once on every viewer, and written into
   * `agents.names` by the brain.
   */
  attachMemento(handle: MementoHandle<AgentNamesState>, options: AttachRosterOptions = {}): void {
    if (this._handle) throw new Error('Agent names memento is already attached');
    this._handle = handle;
    this._legacy = options.legacy;
    if (options.brain) this.brain = options.brain;
    if (!this.disposed) this.startTracking();
  }

  /** The stored names: `agents.names`, else the old canvas board's names until they are copied. */
  get state(): AgentNamesState {
    const handle = this._handle;
    if (!handle) return this._fallbackState;
    if (!handle.hasStoredValue && this._legacy?.hasStoredValue) {
      return namesFromLegacy(this._legacy.value);
    }
    return handle.value;
  }

  private updateState(update: (current: AgentNamesState) => AgentNamesState): void {
    // Based on `state`, not the handle's own value: before the first write that is the default,
    // while the names in use may still be the legacy ones.
    const next = update(this.state);
    if (this._handle) this._handle.update(() => next);
    else this._fallbackState = next;
  }

  private startTracking(): void {
    this.disposers.push(
      // Every viewer keeps its own notes on which agents it has seen; the brain does so as part
      // of naming them.
      reaction(
        () => this.entries.map((entry) => entry.conversationId).join('|'),
        () => {
          if (!this.brain.isBrain) this.noteRoster();
        },
        { fireImmediately: true }
      ),
      reaction(
        () =>
          this.entries
            .filter(needsAttention)
            .map((entry) => entry.conversationId)
            .join('|'),
        () => this.trackAttention(),
        { fireImmediately: true }
      ),
      // The automatic writers of the shared names run on the brain only (and once when a page
      // becomes the brain), so viewers never take turns rewriting them.
      this.brain.whenBrain(() => this.startNameKeeping())
    );
  }

  /** The brain's automatic writes to the shared names. Returns how to stop them. */
  private startNameKeeping(): () => void {
    this.copyLegacyNames();
    const dispose = reaction(
      () => this.entries.map((entry) => entry.conversationId).join('|'),
      () => this.ensureNames(),
      { fireImmediately: true }
    );
    return dispose;
  }

  /** Copies the old canvas board's names into `agents.names` once, when that has no row yet. */
  private copyLegacyNames(): void {
    const handle = this._handle;
    const legacy = this._legacy;
    if (!handle || handle.hasStoredValue || !legacy?.hasStoredValue) return;
    const names = namesFromLegacy(legacy.value);
    runInAction(() => handle.update(() => names));
  }

  // ── Derived entries ────────────────────────────────────────────────────────

  /** Every agent on the roster, by conversation id. */
  get entries(): AgentEntry[] {
    const entries: AgentEntry[] = [];
    for (const project of this.projectManager.projects.values()) {
      const context = asAvailableProject(project);
      if (!context) continue;
      const tasks = context.get(taskManagerStoreToken).tasks;
      for (const task of tasks.values()) {
        if (!isRosterTask(task)) continue;
        const manager = conversationRegistry.get(task.data.id);
        if (!manager) continue;
        for (const conversation of manager.conversations.values()) {
          entries.push(
            toAgentEntry(project.name ?? 'Project', task, conversation, {
              sessionActive: manager.isSessionActive(conversation.data.id),
            })
          );
        }
      }
    }
    entries.sort((a, b) => a.conversationId.localeCompare(b.conversationId));
    return entries;
  }

  entry(conversationId: string): AgentEntry | undefined {
    return this.entries.find((entry) => entry.conversationId === conversationId);
  }

  /**
   * Per-conversation lookup, so an observer of one agent does not subscribe to every agent in
   * `entries` (status/git churn on one task would otherwise re-render them all).
   */
  entryForConversation(
    projectId: string,
    taskId: string,
    conversationId: string
  ): AgentEntry | undefined {
    const project = this.projectManager.projects.get(projectId);
    const context = asAvailableProject(project);
    if (!project || !context) return undefined;
    const task = context.get(taskManagerStoreToken).tasks.get(taskId);
    if (!task || !isRosterTask(task)) return undefined;
    const manager = conversationRegistry.get(taskId);
    const conversation = manager?.conversations.get(conversationId);
    if (!manager || !conversation) return undefined;
    return toAgentEntry(project.name ?? 'Project', task, conversation, {
      sessionActive: manager.isSessionActive(conversationId),
    });
  }

  get projectOptions(): { id: string; name: string }[] {
    const options: { id: string; name: string }[] = [];
    for (const project of this.projectManager.projects.values()) {
      if (asAvailableProject(project)) options.push({ id: project.id, name: project.name ?? '' });
    }
    return options;
  }

  // ── Attention and insights ─────────────────────────────────────────────────

  /** Agents needing the developer: most urgent first (Jev triage), then oldest first. */
  get attentionEntries(): AgentEntry[] {
    const urgency = (entry: AgentEntry) => this.insights.get(entry.conversationId)?.urgency ?? 0;
    const since = (entry: AgentEntry) => this.attentionSince.get(entry.conversationId) ?? 0;
    return this.entries
      .filter(needsAttention)
      .sort((a, b) => urgency(b) - urgency(a) || since(a) - since(b));
  }

  /**
   * The agent to show next for "next agent that needs you": the first waiting one other than
   * `current` (the one just shown), else the first. Undefined when none waits.
   */
  nextWaitingAgent(current?: string | null): AgentEntry | undefined {
    const waiting = this.attentionEntries;
    return waiting.find((entry) => entry.conversationId !== current) ?? waiting[0];
  }

  /** When an agent started waiting for the developer (epoch ms), if it is waiting now. */
  waitingSince(conversationId: string): number | undefined {
    return this.attentionSince.get(conversationId);
  }

  insight(conversationId: string): AgentInsight | undefined {
    return this.insights.get(conversationId);
  }

  setInsight(conversationId: string, insight: AgentInsight): void {
    this.insights.set(conversationId, { ...this.insights.get(conversationId), ...insight });
  }

  clearInsight(conversationId: string): void {
    this.insights.delete(conversationId);
  }

  private trackAttention(): void {
    const waiting = new Set(
      this.entries.filter(needsAttention).map((entry) => entry.conversationId)
    );
    runInAction(() => {
      for (const id of [...this.attentionSince.keys()]) {
        if (!waiting.has(id)) this.attentionSince.delete(id);
      }
      for (const id of waiting) {
        if (!this.attentionSince.has(id)) this.attentionSince.set(id, Date.now());
      }
    });
  }

  // ── Spoken names ───────────────────────────────────────────────────────────

  spokenName(conversationId: string): string {
    return this.state.spokenNames[conversationId] ?? 'Agent';
  }

  /** Gives every agent a spoken name the first time it is seen (the brain runs this). */
  ensureNames(): void {
    const state = this.state;
    const entries = this.entries;
    const unnamed = entries.filter((entry) => {
      const name = state.spokenNames[entry.conversationId];
      return !name || isLegacySpokenName(name, spokenProviderLabel(entry.providerId));
    });
    // Two agents under one name cannot be told apart by voice: all but one get a new name.
    const renamed = new Set(
      duplicateSpokenNames(
        entries.flatMap((entry) => {
          const name = state.spokenNames[entry.conversationId];
          if (!name || unnamed.includes(entry)) return [];
          const settled = this.seenAgents.has(entry.conversationId);
          return [{ id: entry.conversationId, name, createdAt: entry.createdAt, settled }];
        })
      )
    );
    const duplicates = entries.filter((entry) => renamed.has(entry.conversationId));
    const departed = [...this.departedConversationIds()].filter((id) => state.spokenNames[id]);
    this.forgetDeparted(departed);
    // An agent whose title is a name (its own, from before it was archived) takes it back before
    // the others are given the first free ones.
    const named = (entry: AgentEntry) => parseAgentWindowNameSlot(entry.conversationTitle) !== null;
    const arriving = [
      ...unnamed.filter(named),
      ...unnamed.filter((entry) => !named(entry)),
      ...duplicates,
    ];
    this.noteRoster();
    if (unnamed.length === 0 && duplicates.length === 0 && departed.length === 0) {
      this.syncTitles([]);
      return;
    }

    this.updateState((current) => {
      const spokenNames = { ...current.spokenNames };
      // The names of agents known to be gone are free again, here and in later sessions, but
      // are kept from newcomers for a while: requests and commands still name the old agent.
      const now = Date.now();
      let retired = retireSpokenNames(
        current.retiredSpokenNames,
        departed.flatMap((id) => {
          const name = spokenNames[id];
          return name ? [{ conversationId: id, name }] : [];
        }),
        now
      );
      for (const id of departed) delete spokenNames[id];
      for (const entry of arriving) delete spokenNames[entry.conversationId];
      for (const entry of arriving) {
        spokenNames[entry.conversationId] = assignSpokenName(
          entry.conversationTitle,
          Object.values(spokenNames),
          recentlyRetiredNames(retired, now, entry.conversationId)
        );
      }
      // An agent back from the archive holds a name again: its old record is done.
      const back = new Set(arriving.map((entry) => entry.conversationId));
      retired = Object.fromEntries(
        Object.entries(retired).filter(([, record]) => !back.has(record.conversationId))
      );
      return { ...current, spokenNames, retiredSpokenNames: retired };
    });
    this.syncTitles(arriving);
  }

  /** Notes the agents on the roster now: seen this session, their claimed names taken up. */
  private noteRoster(): void {
    for (const entry of this.entries) {
      // An agent that exists holds its name by existing; the claim made for it has done its job.
      this.claimedNames.delete(entry.conversationId);
      this.seenAgents.set(entry.conversationId, {
        projectId: entry.projectId,
        taskId: entry.taskId,
      });
    }
  }

  /**
   * Reserves a spoken name for an agent that is about to be created, so agents spawned together
   * get distinct names before they exist. Use the result as the conversation title.
   */
  claimSpokenName(conversationId: string): string {
    const existing = this.state.spokenNames[conversationId];
    if (existing) return existing;
    const departed = this.departedConversationIds();
    this.forgetDeparted([...departed]);
    const entries = Object.entries(this.state.spokenNames);
    const kept = entries.filter(([id]) => !departed.has(id));
    const now = Date.now();
    const retired = retireSpokenNames(
      this.state.retiredSpokenNames,
      entries
        .filter(([id]) => departed.has(id))
        .map(([id, name]) => ({ conversationId: id, name })),
      now
    );
    const name = assignSpokenName(
      undefined,
      kept.map(([, taken]) => taken),
      recentlyRetiredNames(retired, now)
    );
    this.claimedNames.add(conversationId);
    this.updateState((current) => ({
      ...current,
      spokenNames: { ...Object.fromEntries(kept), [conversationId]: name },
      retiredSpokenNames: retired,
    }));
    return name;
  }

  /**
   * Names a new agent's default title should not take while others are free, in the order they
   * may be reused: names of agents that left recently (oldest first), then names agents on the
   * roster hold in any task.
   */
  namesToAvoid(): string[] {
    const retired = recentlyRetiredNames(this.state.retiredSpokenNames, Date.now());
    // Every stored name, not only the provably kept ones: this is read while rendering, and
    // telling which agents are gone records departures. Avoiding a stale name costs nothing.
    return [...retired, ...Object.values(this.state.spokenNames)];
  }

  /** Frees a name claimed for an agent that was never created. */
  releaseSpokenName(conversationId: string): void {
    this.claimedNames.delete(conversationId);
    if (!this.state.spokenNames[conversationId]) return;
    this.updateState((current) => {
      const spokenNames = { ...current.spokenNames };
      delete spokenNames[conversationId];
      return { ...current, spokenNames };
    });
  }

  /**
   * Renames an agent. Returns false, changing nothing, when the name is empty or another agent
   * already goes by it: two agents under one name could not be addressed by voice.
   */
  setSpokenName(conversationId: string, name: string): boolean {
    const trimmed = name.trim().replace(/\s+/g, ' ');
    const key = spokenNameKey(trimmed);
    if (!key) return false;
    // A stored name is somebody's until its agent is known to be gone, loaded yet or not.
    const taken = this.keptSpokenNames().some(
      ([id, other]) => id !== conversationId && spokenNameKey(other) === key
    );
    if (taken) return false;
    const previous = this.state.spokenNames[conversationId];
    this.updateState((current) => ({
      ...current,
      spokenNames: { ...current.spokenNames, [conversationId]: trimmed },
    }));
    if (previous && spokenNameKey(previous) !== key) {
      this.rememberFormerName(conversationId, previous);
    }
    const entry = this.entry(conversationId);
    if (entry) {
      this.titlesOwed.set(conversationId, { previous, attempts: 0 });
      this.syncTitle(entry, trimmed);
    }
    return true;
  }

  /**
   * The renames that would drop the number from every name whose word no other agent uses
   * ("Atlas 3" to "Atlas"): for names numbered back when an archived agent's name was never
   * handed out again. A word an agent that has not loaded may hold is left alone.
   */
  simplifiableNames(): { conversationId: string; from: string; to: string }[] {
    const words = AGENT_WINDOW_NAMES.length;
    const wordOf = (name: string) => {
      const slot = parseAgentWindowNameSlot(name);
      return slot === null ? null : slot % words;
    };
    const kept = this.keptSpokenNames();
    const planned: { conversationId: string; from: string; to: string }[] = [];
    for (const entry of this.entries) {
      const conversationId = entry.conversationId;
      const from = this.state.spokenNames[conversationId];
      const slot = from ? parseAgentWindowNameSlot(from) : null;
      if (!from || slot === null || slot < words) continue;
      const shared = kept.some(
        ([id, other]) => id !== conversationId && wordOf(other) === slot % words
      );
      if (!shared) planned.push({ conversationId, from, to: agentWindowName(slot % words) });
    }
    return planned;
  }

  /**
   * Makes the renames of `simplifiableNames`, or just `planned` when the developer was shown
   * those, and returns the ones that took. Never automatic.
   */
  simplifySpokenNames(
    planned: readonly {
      conversationId: string;
      from: string;
      to: string;
    }[] = this.simplifiableNames()
  ): { from: string; to: string }[] {
    return planned
      .filter(
        ({ conversationId, from, to }) =>
          this.state.spokenNames[conversationId] === from && this.setSpokenName(conversationId, to)
      )
      .map(({ from, to }) => ({ from, to }));
  }

  /** Names this agent was renamed from this session, newest first: it still answers to them. */
  formerNamesOf(conversationId: string): readonly string[] {
    return this.formerNames.get(conversationId) ?? [];
  }

  /** Names of agents that left the roster in the last few minutes (archived, deleted). */
  get departedNames(): readonly string[] {
    const since = Date.now() - DEPARTED_NAME_TTL_MS;
    return this.leftNames.filter((left) => left.at >= since).map((left) => left.name);
  }

  private rememberFormerName(conversationId: string, name: string): void {
    const key = spokenNameKey(name);
    if (!key) return;
    const others = this.formerNamesOf(conversationId).filter(
      (former) => spokenNameKey(former) !== key
    );
    this.formerNames.set(conversationId, [name, ...others].slice(0, FORMER_NAMES_KEPT));
  }

  /** Drops the session's notes on agents whose names have been freed. */
  private forgetDeparted(conversationIds: readonly string[]): void {
    for (const id of conversationIds) {
      this.seenAgents.delete(id);
      this.goneSince.delete(id);
      this.formerNames.delete(id);
      this.titlesChecked.delete(id);
      this.titlesOwed.delete(id);
    }
  }

  /**
   * Brings conversation titles in step with spoken names. An agent just named or renamed gets
   * its name as title. A title from before is looked at once a session and only changed when it
   * misleads, so two computers that know one conversation by different names do not take turns
   * retitling it.
   */
  private syncTitles(named: readonly AgentEntry[]): void {
    for (const entry of named) {
      this.titlesOwed.set(entry.conversationId, { attempts: 0 });
    }
    const entries = this.entries;
    // Whether a title misleads depends on who else is here: judged once everyone is.
    const complete = this.rosterComplete();
    for (const entry of entries) {
      const id = entry.conversationId;
      const name = this.state.spokenNames[id];
      if (!name) continue;
      if (complete && !this.titlesChecked.has(id)) {
        this.titlesChecked.add(id);
        if (!this.titlesOwed.has(id) && this.titleMisleads(entry, entries)) {
          this.titlesOwed.set(id, { attempts: 0 });
        }
      }
      if (this.titlesOwed.has(id)) this.syncTitle(entry, name);
    }
  }

  /**
   * True when an agent's default title would send the developer to a different agent: it is
   * another agent's name ("Atlas" here, an agent called Atlas there), the word of another
   * agent's numbered name ("Atlas" beside Atlas 3), or a title several agents share.
   */
  private titleMisleads(entry: AgentEntry, entries: readonly AgentEntry[]): boolean {
    const title = entry.conversationTitle.trim();
    const key = spokenNameKey(title);
    if (!key) return true;
    const words = AGENT_WINDOW_NAMES.length;
    const slot = parseAgentWindowNameSlot(title);
    return entries.some((other) => {
      if (other.conversationId === entry.conversationId) return false;
      const name = this.state.spokenNames[other.conversationId] ?? '';
      if (spokenNameKey(name) === key) return true;
      const otherSlot = parseAgentWindowNameSlot(name);
      if (slot !== null && slot < words && otherSlot !== null && otherSlot % words === slot) {
        return true;
      }
      return spokenNameKey(other.conversationTitle) === key;
    });
  }

  /**
   * Gives an agent's conversation its spoken name as its title, so the task view, other devices,
   * and a later session all show the name the developer says. Only a default title or the
   * agent's previous name is replaced; a title someone wrote stays, as a second name. The title
   * it replaces keeps working as a name for the rest of the session. A host that is offline
   * refuses: the title stays owed and is tried again when the roster next changes.
   */
  private syncTitle(entry: AgentEntry, name: string): void {
    const id = entry.conversationId;
    const owed = this.titlesOwed.get(id);
    // While the host is being asked the title already shows the name: wait for its answer.
    if (!owed || owed.inFlight) return;
    const title = entry.conversationTitle.trim();
    const titleKey = spokenNameKey(title);
    // Retitled by hand since the first try: that title is the developer's now.
    if (owed.replacing !== undefined && owed.replacing !== titleKey) {
      this.titlesOwed.delete(id);
      return;
    }
    const isDefault =
      !title ||
      parseAgentWindowNameSlot(title) !== null ||
      (title.toLowerCase().startsWith(`${entry.providerId.toLowerCase()} (`) &&
        /^\(\d+\)$/.test(title.slice(entry.providerId.length + 1)));
    const wasName = owed.previous !== undefined && titleKey === spokenNameKey(owed.previous);
    const manager = conversationRegistry.get(entry.taskId);
    if (titleKey === spokenNameKey(name) || (!isDefault && !wasName) || !manager) {
      this.titlesOwed.delete(id);
      return;
    }
    if (owed.attempts >= TITLE_SYNC_ATTEMPTS) return;
    if (owed.attempts === 0) {
      owed.replacing = titleKey;
      if (title) this.rememberFormerName(id, title);
    }
    owed.attempts += 1;
    owed.inFlight = true;
    void manager.renameConversation(id, name).then(
      () => {
        if (this.titlesOwed.get(id) === owed) this.titlesOwed.delete(id);
      },
      (error: unknown) => {
        owed.inFlight = false;
        log.warn('agent-roster: could not give a conversation its spoken name as title', {
          error,
        });
      }
    );
  }

  /**
   * Stored names that are still somebody's: `[conversationId, name]`. A rename is the
   * developer's own act, so it need not wait out the minute that guards against a removal being
   * undone: the name of an agent that is provably gone is free to it at once.
   */
  private keptSpokenNames(): [string, string][] {
    const departed = this.departedConversationIds(Date.now(), 0);
    return Object.entries(this.state.spokenNames).filter(([id]) => !departed.has(id));
  }

  /**
   * Conversations whose stored names are free again because their agents are known to be gone:
   * archived, deleted, or in a project that was removed. Then names stay short ("Bravo") instead
   * of counting up for ever ("Bravo 3"). An agent that is only not loaded yet (the app is
   * starting, a project is reconnecting) gives no such proof and keeps its name, so a name is
   * never handed to a second agent behind the back of the first.
   */
  private departedConversationIds(now = Date.now(), grace = DEPARTURE_GRACE_MS): Set<string> {
    const live = new Set(this.entries.map((entry) => entry.conversationId));
    const gone = new Set<string>();
    // An agent that was here this session is gone once that can be shown and has lasted: a
    // removal its host refuses is rolled back, and must not cost the agent its name.
    for (const [id, where] of this.seenAgents) {
      if (live.has(id)) {
        this.goneSince.delete(id);
        continue;
      }
      // Not provable right now (its project is reloading): neither freed nor timed afresh.
      if (!this.hasLeft(id, where)) continue;
      const since = this.goneSince.get(id) ?? now;
      if (!this.goneSince.has(id)) {
        this.goneSince.set(id, now);
        const name = this.state.spokenNames[id];
        if (name) {
          const key = spokenNameKey(name);
          const others = this.leftNames.filter((left) => spokenNameKey(left.name) !== key);
          this.leftNames.splice(0, this.leftNames.length, { name, at: now }, ...others);
          this.leftNames.length = Math.min(this.leftNames.length, DEPARTED_NAMES_KEPT);
        }
      }
      if (now - since >= grace) gone.add(id);
    }
    // An agent from an earlier session, not seen in this one. Archived tasks stay loaded with
    // their conversations, which is proof on its own.
    for (const project of this.projectManager.projects.values()) {
      const context = asAvailableProject(project);
      if (!context) continue;
      for (const task of context.get(taskManagerStoreToken).tasks.values()) {
        if (task.state === 'unregistered' || isRosterTask(task)) continue;
        const manager = conversationRegistry.get(task.data.id);
        for (const id of manager?.conversations.keys() ?? []) {
          if (!this.seenAgents.has(id)) gone.add(id);
        }
      }
    }
    // With everything loaded, a name kept for an agent that is nowhere is kept for nobody.
    if (this.rosterComplete()) {
      for (const id of Object.keys(this.state.spokenNames)) {
        if (!this.claimedNames.has(id) && !this.seenAgents.has(id)) gone.add(id);
      }
    }
    for (const id of live) gone.delete(id);
    return gone;
  }

  /**
   * True when every project, task list, and conversation list has loaded, so the roster holds
   * every agent there is. False whenever that cannot be shown: while the app starts, while a
   * project is hydrating or failed to, or while a list is still on its way.
   */
  private rosterComplete(): boolean {
    const projects = [...this.projectManager.projects.values()];
    if (projects.length === 0) return false;
    for (const project of projects) {
      const context = asAvailableProject(project);
      if (!context) return false;
      const taskManager = context.get(taskManagerStoreToken);
      if (!taskManager.listLoaded) return false;
      for (const task of taskManager.tasks.values()) {
        if (!isRosterTask(task)) continue;
        const conversations = conversationRegistry.get(task.data.id);
        if (!conversations || conversations.list.data === null) return false;
      }
    }
    return true;
  }

  /** True when an agent seen on the roster earlier is provably gone, not just unloaded. */
  private hasLeft(conversationId: string, where: { projectId: string; taskId: string }): boolean {
    const projects = this.projectManager.projects;
    const project = projects.get(where.projectId);
    // The project was here this session and is not any more: removed from the app.
    if (!project) return true;
    const context = asAvailableProject(project);
    if (!context) return false;
    const taskManager = context.get(taskManagerStoreToken);
    const task = taskManager.tasks.get(where.taskId);
    // A missing task was deleted, as long as the list it is missing from has loaded.
    if (!task) return taskManager.listLoaded;
    if (task.state === 'unregistered') return false;
    if (!isRosterTask(task)) return true;
    const manager = conversationRegistry.get(where.taskId);
    return !!manager && manager.list.data !== null && !manager.conversations.has(conversationId);
  }
}
