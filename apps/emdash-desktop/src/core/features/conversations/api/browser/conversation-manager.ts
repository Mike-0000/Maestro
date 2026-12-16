import type { SerializedHostRef } from '@emdash/core/primitives/host/api';
import type { SessionSummary } from '@emdash/core/runtimes/acp/api/client';
import type { TuiSessionList } from '@emdash/core/runtimes/tui-agents/api';
import type { Disposable } from '@emdash/shared/concurrency';
import { ReplicaLog } from '@emdash/wire/live';
import type { Terminal } from '@xterm/xterm';
import { action, computed, makeObservable, observable, reaction, runInAction } from 'mobx';
import { clientConnectionGeneration } from '@core/features/client-mode/api/browser/observe-client-connected';
// TODO(conversations-extraction): Inject file-link handlers instead of importing task editor plumbing.
import { makeFileLinkHandlers } from '@core/features/editor/api/browser/open-file-in-file-editor';
import { viaMarkdownViewer } from '@core/features/markdown-viewer/api/browser/markdown-link-seam';
import {
  classifyLiveRuntimeObservation,
  type LiveRuntimeObservation,
} from '@core/features/projects/api/browser/live-runtime-observation';
import type { ProjectHostAccess } from '@core/features/projects/api/browser/stores/project-context';
import type { FrontendPtyConnector } from '@core/features/terminals/api/browser/pty/pty';
import { PtySession } from '@core/features/terminals/api/browser/pty/pty-session';
import { createXtermLogSink } from '@core/features/terminals/api/browser/pty/xterm-log-sink';
import {
  type AgentStatus,
  type NotificationType,
  type RunningSubAgent,
} from '@core/primitives/agents/api';
import type { CompletionReport } from '@core/primitives/agents/api/completion-report';
import type { ConductorDecisionMark } from '@core/primitives/agents/api/conductor-decisions';
import { Resource } from '@core/primitives/async-resource/browser/resource';
import {
  type Conversation,
  type ConversationEvent,
  type CreateConversationParams,
} from '@core/primitives/conversations/api';
import { log } from '@core/primitives/logging/browser/logger';
import { makePtySessionId } from '@core/primitives/pty/api';
import { getConversationsClient } from './client';
import { acquireProjectSessionLists } from './project-session-lists';

/** Enter taking this long is a delay someone notices. */
const SLOW_ENTER_MS = 1_000;

/**
 * Supplies measured terminal dimensions for a conversation's PTY spawn.
 * Injected by the workbench composition (which owns the pane layout); may wait
 * briefly for the pane's first measurement. Resolves null when no measurement
 * is available in time, in which case the spawn falls back to the backend
 * default size.
 */
export type ConversationInitialSizeResolver = (
  conversationId?: string
) => Promise<{ cols: number; rows: number } | null>;

export class ConversationManagerStore implements Disposable {
  private _initialSizeResolver: ConversationInitialSizeResolver | null = null;
  private offConversationEvents: (() => void) | null = null;
  private offSessionLists: (() => void) | null = null;
  private lastTuiList: TuiSessionList = {};
  private lastAcpList: Record<string, SessionSummary> = {};
  private readonly _disposeHostReaction: () => void;
  private _hasObservedTuiSessions = false;
  private _hasObservedAcpSessions = false;
  private _disposed = false;
  private _membershipChangesDuringLoad: Set<string> | null = null;
  private readonly _pendingDeletions = new Map<string, { confirmed: boolean }>();
  /** Conversations this renderer asked the host to create (its own tab code opens them). */
  private readonly _createdHere = new Set<string>();

  /** Data layer: plain Conversation records loaded from the main process. */
  readonly list: Resource<Conversation[]>;
  /** Runtime state stores reconciled from successful loads and conversation events. */
  conversations = observable.map<string, ConversationStore>();
  /** Session layer keyed by conversation id — created alongside data, connected lazily. */
  sessions = observable.map<string, PtySession>();
  activeTuiSessionIds = observable.set<string>();
  activeAcpSessionIds = observable.set<string>();

  constructor(
    private readonly projectId: string,
    private readonly taskId: string,
    preloaded: Conversation[] | undefined,
    private readonly sessionHost: () => SerializedHostRef,
    readonly hostAccess?: ProjectHostAccess
  ) {
    makeObservable<ConversationManagerStore, '_hasObservedAcpSessions' | '_hasObservedTuiSessions'>(
      this,
      {
        conversations: observable,
        sessions: observable,
        activeTuiSessionIds: observable,
        activeAcpSessionIds: observable,
        _hasObservedTuiSessions: observable,
        _hasObservedAcpSessions: observable,
        activeSessionIds: computed,
        taskStatus: computed,
        runtimeObservation: computed,
      }
    );

    const hasPreloaded = preloaded !== undefined;
    this.list = new Resource<Conversation[]>(
      () => this.loadConversations(),
      hasPreloaded ? [] : [{ kind: 'demand' }],
      hasPreloaded ? { init: preloaded } : undefined
    );

    // When preloaded data is available, populate the maps synchronously so
    // they are accessible immediately, including inside an outer MobX action.
    if (preloaded) {
      runInAction(() => {
        for (const conversation of preloaded) {
          this.addConversation(conversation);
        }
      });
    }
    this._disposeHostReaction = reaction(
      () => this.hostAccess?.state,
      (state) => {
        if (state?.kind !== 'ready') return;
        for (const session of this.sessions.values()) session.resumeIfRequested();
      }
    );

    this.offConversationEvents = this.listenToConversationEvents();
    this.offSessionLists = this.listenToProjectSessionLists();
    if (!hasPreloaded) void this.list.load();
  }

  private addConversation(conversation: Conversation): void {
    if (this._disposed || this._pendingDeletions.has(conversation.id)) return;
    this._membershipChangesDuringLoad?.add(conversation.id);
    if (!this.conversations.has(conversation.id)) {
      this.conversations.set(conversation.id, new ConversationStore(conversation));
    }
    if (!this.sessions.has(conversation.id)) {
      this.sessions.set(conversation.id, this.createSession(conversation));
    }
    this.syncActiveSessionMembership(conversation.id);
  }

  private removeConversation(conversationId: string, dispose = true): void {
    this._membershipChangesDuringLoad?.add(conversationId);
    const conversation = this.conversations.get(conversationId);
    const session = this.sessions.get(conversationId);
    this.conversations.delete(conversationId);
    this.sessions.delete(conversationId);
    this.activeTuiSessionIds.delete(conversationId);
    this.activeAcpSessionIds.delete(conversationId);
    if (dispose) {
      conversation?.dispose();
      session?.destroy();
    }
  }

  private async loadConversations(): Promise<Conversation[]> {
    const changed = new Set<string>();
    this._membershipChangesDuringLoad = changed;
    try {
      const data = await (
        await getConversationsClient()
      ).getConversationsForTask({
        projectId: this.projectId,
        taskId: this.taskId,
      });
      if (this._disposed) return data;
      runInAction(() => {
        const present = new Set(data.map((conversation) => conversation.id));
        for (const id of this.conversations.keys()) {
          if (!present.has(id) && !changed.has(id)) this.removeConversation(id);
        }
        for (const conversation of data) {
          if (!changed.has(conversation.id)) this.addConversation(conversation);
        }
      });
      return data;
    } finally {
      this._membershipChangesDuringLoad = null;
    }
  }

  private subscribeConversationEvents(onEvent: (event: ConversationEvent) => void): () => void {
    if (typeof window === 'undefined') return () => {};
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    void getConversationsClient().then(async (client) => {
      const nextUnsubscribe = await client.events.subscribe(
        { taskId: this.taskId },
        {
          onEvent: (event) => {
            if (!disposed) onEvent(event);
          },
          onGap: () => {
            if (!disposed) this.list.invalidate();
          },
        }
      );
      if (disposed) nextUnsubscribe();
      else unsubscribe = nextUnsubscribe;
    });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }

  private listenToConversationEvents(): () => void {
    return this.subscribeConversationEvents((event) => this.applyConversationEvent(event));
  }

  private applyConversationEvent(event: ConversationEvent): void {
    switch (event.type) {
      case 'agent-status-changed':
        this.applyAgentStatusChanged(event);
        return;
      case 'created':
        this.applyConversationCreated(event);
        return;
      case 'changed':
        this.applyConversationChanged(event);
        return;
      case 'deleted':
        this.applyConversationDeleted(event);
        return;
    }
  }

  private listenToProjectSessionLists(): () => void {
    return acquireProjectSessionLists(
      this.projectId,
      this.sessionHost,
      this.hostAccess,
      (lists) => {
        if (lists.hasObservedTui) this.handleTuiSessionListChanged(lists.tui);
        if (lists.hasObservedAcp) this.handleAcpSessionListChanged(lists.acp);
      }
    );
  }

  private handleTuiSessionListChanged(list: TuiSessionList): void {
    runInAction(() => {
      this._hasObservedTuiSessions = true;
      this.lastTuiList = list;
      const active = new Set<string>();
      for (const [conversationId, session] of Object.entries(list)) {
        if (!this.conversations.has(conversationId)) continue;
        if (session.status === 'starting' || session.status === 'running') {
          active.add(conversationId);
        }
      }
      reconcileSet(this.activeTuiSessionIds, active);
    });
  }

  private handleAcpSessionListChanged(list: Record<string, SessionSummary>): void {
    runInAction(() => {
      this._hasObservedAcpSessions = true;
      this.lastAcpList = list;
      const active = new Set<string>();
      for (const [conversationId, session] of Object.entries(list)) {
        if (!this.conversations.has(conversationId)) continue;
        if (session.lifecycle !== 'closed') {
          active.add(conversationId);
        }
      }
      reconcileSet(this.activeAcpSessionIds, active);
    });
  }

  private syncActiveSessionMembership(conversationId: string): void {
    const tui = this.lastTuiList[conversationId];
    if (tui && (tui.status === 'starting' || tui.status === 'running')) {
      this.activeTuiSessionIds.add(conversationId);
    }
    const acp = this.lastAcpList[conversationId];
    if (acp && acp.lifecycle !== 'closed') {
      this.activeAcpSessionIds.add(conversationId);
    }
  }

  private applyAgentStatusChanged(
    payload: Extract<ConversationEvent, { type: 'agent-status-changed' }>
  ): void {
    if (payload.taskId !== this.taskId) return;
    const conversationStore = this.conversations.get(payload.conversationId);
    if (!conversationStore) return;

    conversationStore.applyAgentStatusChanged(payload);
  }

  private applyConversationCreated(event: Extract<ConversationEvent, { type: 'created' }>): void {
    const { conversation } = event;
    if (conversation.taskId !== this.taskId || conversation.projectId !== this.projectId) return;
    runInAction(() => {
      this.addConversation(conversation);
    });
  }

  private applyConversationChanged(event: Extract<ConversationEvent, { type: 'changed' }>): void {
    if (event.taskId !== this.taskId) return;
    const store = this.conversations.get(event.conversationId);
    if (!store) return;
    runInAction(() => {
      Object.assign(store.data, event.changes);
    });
  }

  private applyConversationDeleted(event: Extract<ConversationEvent, { type: 'deleted' }>): void {
    if (event.taskId !== this.taskId || event.projectId !== this.projectId) return;
    const pending = this._pendingDeletions.get(event.conversationId);
    if (pending) pending.confirmed = true;
    runInAction(() => this.removeConversation(event.conversationId));
  }

  get taskStatus(): AgentStatus | null {
    let hasWorking = false;
    let hasUnseenError = false;
    let hasUnseenCompleted = false;
    for (const conversation of this.conversations.values()) {
      if (!conversation.seen && conversation.status === 'awaiting-input') return 'awaiting-input';
      if (conversation.status === 'working') hasWorking = true;
      if (!conversation.seen && conversation.status === 'error') hasUnseenError = true;
      if (!conversation.seen && conversation.status === 'completed') hasUnseenCompleted = true;
    }
    if (hasWorking) return 'working';
    if (hasUnseenError) return 'error';
    if (hasUnseenCompleted) return 'completed';
    return null;
  }

  get activeSessionIds(): Set<string> {
    return new Set([...this.activeTuiSessionIds, ...this.activeAcpSessionIds]);
  }

  get runtimeObservation(): LiveRuntimeObservation<{
    activeTuiSessionIds: string[];
    activeAcpSessionIds: string[];
  }> {
    const observed =
      this._hasObservedTuiSessions || this._hasObservedAcpSessions
        ? {
            activeTuiSessionIds: [...this.activeTuiSessionIds],
            activeAcpSessionIds: [...this.activeAcpSessionIds],
          }
        : undefined;
    return classifyLiveRuntimeObservation(
      this.hostAccess?.state ?? { kind: 'ready', hostGeneration: 0 },
      observed
    );
  }

  /**
   * Whether the host started the conversation's current terminal session by resuming the
   * provider's session (not a fresh start, nor a resume that fell back to one).
   */
  isTuiSessionResumed(conversationId: string): boolean {
    const resume = this.lastTuiList[conversationId]?.resume;
    return resume?.requested === true && resume.outcome !== 'fresh-fallback';
  }

  isSessionActive(conversationId: string): boolean {
    return (
      this.activeTuiSessionIds.has(conversationId) || this.activeAcpSessionIds.has(conversationId)
    );
  }

  /**
   * Injected by the owning composition so PTY spawns can start at the pane's
   * measured size instead of the backend default. Pass null to detach.
   */
  setInitialSizeResolver(resolver: ConversationInitialSizeResolver | null): void {
    this._initialSizeResolver = resolver;
  }

  private async resolveInitialSize(
    conversationId?: string
  ): Promise<{ cols: number; rows: number } | undefined> {
    const resolver = this._initialSizeResolver;
    if (!resolver) return undefined;
    try {
      return (await resolver(conversationId)) ?? undefined;
    } catch {
      return undefined;
    }
  }

  private requireConnection(expected = clientConnectionGeneration()): number {
    if (expected === undefined || expected !== clientConnectionGeneration()) {
      throw new Error('Not sent. Reconnect to the host and try again.');
    }
    return expected;
  }

  async createConversation(params: CreateConversationParams): Promise<Conversation> {
    if (this.hostAccess?.liveAction.kind === 'disabled') {
      throw new Error('Live actions are unavailable for this Project.');
    }
    const generation = this.requireConnection();
    // ACP conversations start lazily and have no PTY, so skip the size wait.
    const initialSize =
      params.type === 'acp'
        ? params.initialSize
        : (params.initialSize ?? (await this.resolveInitialSize()));
    const client = await getConversationsClient();
    this.requireConnection(generation);
    // Before the call: the host's `created` event can arrive before the call returns.
    this._createdHere.add(params.id);
    const result = await client.createConversation({ ...params, initialSize });
    if (!result.success) throw new Error(result.error.type);
    const conversation = result.data;
    runInAction(() => {
      this.addConversation(conversation);
    });
    return conversation;
  }

  /**
   * Whether this renderer created the conversation through {@link createConversation}. Other
   * conversations reached it from the host: made by another renderer (the brain's conductor, a
   * second viewer) or by the host itself.
   */
  wasCreatedHere(conversationId: string): boolean {
    return this._createdHere.has(conversationId);
  }

  async hydrateConversation(conversationId: string): Promise<void> {
    if (this.hostAccess?.liveAction.kind === 'disabled') {
      throw new Error('Live actions are unavailable for this Project.');
    }
    const generation = this.requireConnection();
    // Hydrate is a no-op spawn-wise for ACP conversations; only PTY-backed
    // conversations benefit from waiting on a pane measurement.
    const isPty = this.conversations.get(conversationId)?.data.type !== 'acp';
    const initialSize = isPty ? await this.resolveInitialSize(conversationId) : undefined;
    const client = await getConversationsClient();
    this.requireConnection(generation);
    const result = await client.hydrateConversation({
      projectId: this.projectId,
      taskId: this.taskId,
      conversationId,
      initialSize,
    });
    if (!result.success) throw new Error(result.error.type);
  }

  async dehydrateConversation(conversationId: string): Promise<void> {
    const generation = clientConnectionGeneration();
    if (generation === undefined) return;
    const session = this.sessions.get(conversationId);
    session?.dispose();
    if (this.hostAccess?.liveAction.kind === 'disabled') return;
    const client = await getConversationsClient();
    this.requireConnection(generation);
    const result = await client.dehydrateConversation({
      projectId: this.projectId,
      taskId: this.taskId,
      conversationId,
    });
    if (!result.success) throw new Error(conversationErrorMessage(result.error));
  }

  async deleteConversation(conversationId: string): Promise<void> {
    const store = this.conversations.get(conversationId);
    const session = this.sessions.get(conversationId);
    if (!store) return;
    const generation = this.requireConnection();
    const pending = { confirmed: false };
    this._pendingDeletions.set(conversationId, pending);
    // Retain the original stores until the command settles so failure can roll back.
    runInAction(() => this.removeConversation(conversationId, false));
    let restored = false;

    try {
      const client = await getConversationsClient();
      this.requireConnection(generation);
      await client.deleteConversation({
        projectId: this.projectId,
        taskId: this.taskId,
        conversationId,
      });
    } catch (err) {
      if (!pending.confirmed && !this._disposed) {
        runInAction(() => {
          this.conversations.set(conversationId, store);
          if (session) this.sessions.set(conversationId, session);
        });
        restored = true;
      }
      throw err;
    } finally {
      this._pendingDeletions.delete(conversationId);
      this._membershipChangesDuringLoad?.add(conversationId);
      if (!restored) {
        store.dispose();
        session?.destroy();
      }
    }
  }

  async killSession(conversationId: string): Promise<void> {
    const conversation = this.conversations.get(conversationId);
    if (!conversation) return;
    if (this.hostAccess?.liveAction.kind === 'disabled') {
      throw new Error('Live actions are unavailable for this Project.');
    }
    const generation = this.requireConnection();
    const client = await getConversationsClient();
    this.requireConnection(generation);
    const result =
      conversation.data.type === 'acp'
        ? await client.acp.terminate({ conversationId })
        : await client.tui.kill({ conversationId });
    if (!result.success) {
      throw new Error(
        conversationErrorMessage(result.error, `Failed to kill session '${conversationId}'`)
      );
    }
    runInAction(() => {
      this.activeAcpSessionIds.delete(conversationId);
      this.activeTuiSessionIds.delete(conversationId);
    });
  }

  async renameConversation(conversationId: string, name: string): Promise<void> {
    const store = this.conversations.get(conversationId);
    if (!store) return;

    const generation = this.requireConnection();
    const previousTitle = store.data.title;

    runInAction(() => {
      store.data.title = name;
    });

    try {
      const client = await getConversationsClient();
      this.requireConnection(generation);
      await client.renameConversation({
        conversationId,
        name,
      });
    } catch (err) {
      runInAction(() => {
        store.data.title = previousTitle;
      });
      throw err;
    }
  }

  dispose(): void {
    this._disposed = true;
    this.list.dispose();
    this._disposeHostReaction();
    this.offConversationEvents?.();
    this.offConversationEvents = null;
    this.offSessionLists?.();
    this.offSessionLists = null;
    for (const session of this.sessions.values()) {
      session.destroy();
    }
  }

  private createSession(conversation: Conversation): PtySession {
    const editor = makeFileLinkHandlers(conversation.projectId, conversation.taskId, {
      target: 'right',
    });
    // A Markdown file the agent names opens in the read-only viewer, in the view on screen.
    const source = {
      projectId: conversation.projectId,
      taskId: conversation.taskId,
      conversationId: conversation.id,
    };
    const handlers = {
      onOpenFile: viaMarkdownViewer(source, editor.onOpenFile),
      onOpenExternal: viaMarkdownViewer(source, editor.onOpenExternal),
    };
    const connector =
      conversation.type === 'acp'
        ? createNoopConnector()
        : createTuiAgentsConnector(conversation.id, () => {
            const state = this.hostAccess?.state;
            return !state ? 0 : state.kind === 'ready' ? state.hostGeneration : undefined;
          });
    return new PtySession(
      makePtySessionId(conversation.projectId, conversation.taskId, conversation.id),
      undefined,
      handlers.onOpenFile,
      handlers.onOpenExternal,
      connector,
      () => this.hostAccess?.liveAction.kind !== 'disabled'
    );
  }
}

function conversationErrorMessage(
  error: { type: string; message?: string },
  fallback = `Conversation operation failed: ${error.type}`
): string {
  return error.message ?? fallback;
}

function createNoopConnector(): FrontendPtyConnector {
  return {
    connect() {
      return () => {};
    },
  };
}

function createTuiAgentsConnector(
  conversationId: string,
  generation: () => number | undefined
): FrontendPtyConnector {
  let logBinding: ReplicaLog | null = null;
  let clientPromise: ReturnType<typeof getConversationsClient> | null = null;
  const client = () => {
    clientPromise ??= getConversationsClient();
    return clientPromise;
  };
  return {
    async connect(terminal: Terminal) {
      const runtime = await client();
      logBinding = new ReplicaLog(runtime.tui.output.handle({ conversationId }), {
        store: createXtermLogSink(terminal, { label: `conversation ${conversationId}` }),
      });
      await logBinding.ready;
      return () => {
        void logBinding?.dispose();
        logBinding = null;
      };
    },
    async mirror(terminal: Terminal) {
      const runtime = await client();
      // Its own replica of the output log: the retained snapshot replays, then it follows live.
      const binding = new ReplicaLog(runtime.tui.output.handle({ conversationId }), {
        store: createXtermLogSink(terminal, { label: `conversation ${conversationId} (mirror)` }),
      });
      await binding.ready;
      return () => {
        void binding.dispose();
      };
    },
    sendInput(data: string) {
      const sentGeneration = generation();
      const owner = clientConnectionGeneration();
      if (sentGeneration === undefined || owner === undefined) return;
      const pressedAt = Date.now();
      void client()
        .then(async (runtime) => {
          if (generation() !== sentGeneration || clientConnectionGeneration() !== owner) return;
          const result = await runtime.tui.sendInput(
            { conversationId, data },
            { requireConnected: true }
          );
          const elapsedMs = Date.now() - pressedAt;
          // Read against the main process's own timing: the gap is the trip between the two.
          if (data.includes('\r') && elapsedMs >= SLOW_ENTER_MS) {
            log.warn('ConversationManagerStore: Enter took long to reach the agent', {
              conversationId,
              elapsedMs,
            });
          }
          if (!result.success) {
            log.warn('ConversationManagerStore: TUI input failed', {
              conversationId,
              error: result.error,
            });
          }
        })
        .catch((error) => {
          log.warn('ConversationManagerStore: failed to send TUI input', {
            conversationId,
            error,
          });
        });
    },
    resize(cols: number, rows: number) {
      const owner = clientConnectionGeneration();
      const sentGeneration = generation();
      if (owner === undefined || sentGeneration === undefined) return;
      void client()
        .then(async (runtime) => {
          if (clientConnectionGeneration() !== owner || generation() !== sentGeneration) return;
          await runtime.tui.resize({ conversationId, cols, rows }, { requireConnected: true });
        })
        .catch((error) => {
          log.warn('ConversationManagerStore: failed to resize TUI', { conversationId, error });
        });
    },
  };
}

const NO_SUB_AGENTS: readonly RunningSubAgent[] = Object.freeze([]);

/** Sub-agents can run while the agent works, and while it asks something mid-turn. */
function runsSubAgents(status: AgentStatus): boolean {
  return status === 'working' || status === 'awaiting-input';
}

function sameSubAgents(a: readonly RunningSubAgent[], b: readonly RunningSubAgent[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (item, index) =>
        item.id === b[index]?.id &&
        item.label === b[index]?.label &&
        item.agentType === b[index]?.agentType &&
        item.startedAt === b[index]?.startedAt
    )
  );
}

export class ConversationStore {
  data: Conversation;
  status: AgentStatus;
  seen: boolean;
  lastNotificationType: NotificationType | null = null;
  /** What the agent did in the turn it last ended, in a few words; null once it moves on. */
  completionSummary: string | null = null;
  /** That turn's final reply, redacted and bounded; null once the agent moves on. */
  completionReport: CompletionReport | null = null;
  /** Subagents the agent is waiting on while working; null for none or once it stops working. */
  backgroundAgents: number | null = null;
  /**
   * The sub-agents running inside the agent's session, oldest first, with a label each: empty for
   * none, once the agent stops working, and for hosts that report only `backgroundAgents`. The
   * array is replaced only when what it shows changed, and is never mutated.
   */
  subAgents: readonly RunningSubAgent[] = NO_SUB_AGENTS;
  /**
   * The chat conductor's decision behind the current status (needs you, done, or nothing for the
   * developer), with its headline; null when rules or a verdict set it, or once the agent moves on.
   */
  conductorDecision: ConductorDecisionMark | null = null;

  constructor(conversation: Conversation) {
    this.data = conversation;
    this.status = conversation.agentStatus ?? 'idle';
    this.seen = conversation.agentStatusSeen ?? true;
    makeObservable(this, {
      data: observable,
      status: observable,
      seen: observable,
      lastNotificationType: observable,
      completionSummary: observable,
      completionReport: observable.ref,
      backgroundAgents: observable,
      subAgents: observable.ref,
      conductorDecision: observable.ref,
      setStatus: action,
      setSubAgents: action,
      applyAgentStatusChanged: action,
      setAwaitingInput: action,
      setWorking: action,
      clearWorking: action,
      markSeen: action,
      isInitialConversation: computed,
      indicatorStatus: computed,
    });
  }

  get isInitialConversation(): boolean {
    return this.data.isInitialConversation === true;
  }

  get indicatorStatus(): AgentStatus | null {
    if (this.status === 'working') return 'working';
    if (this.seen) return null;
    if (this.status === 'awaiting-input') return 'awaiting-input';
    if (this.status === 'error') return 'error';
    if (this.status === 'completed') return 'completed';
    return null;
  }

  setStatus(status: AgentStatus) {
    this.status = status;
    this.seen = status === 'idle' || status === 'working';
    if (status !== 'awaiting-input') {
      this.lastNotificationType = null;
    }
    if (status !== 'completed') {
      this.completionSummary = null;
      this.completionReport = null;
    }
    if (status !== 'working') this.backgroundAgents = null;
    if (!runsSubAgents(status)) this.subAgents = NO_SUB_AGENTS;
    this.conductorDecision = null;
  }

  /** Takes the status the main process published for this conversation. */
  applyAgentStatusChanged(payload: Extract<ConversationEvent, { type: 'agent-status-changed' }>) {
    this.status = payload.status;
    this.seen = payload.seen;
    // The prompt an awaiting-input stands for; a permission prompt lets the conductor answer it.
    this.lastNotificationType =
      payload.status === 'awaiting-input' ? (payload.notificationType ?? null) : null;
    // 'awaiting-input' carries them when the turn ended on something the developer must answer.
    const turnEnded = payload.status === 'completed' || payload.status === 'awaiting-input';
    this.completionSummary = turnEnded ? (payload.completionSummary ?? null) : null;
    this.completionReport = turnEnded ? (payload.completionReport ?? null) : null;
    this.backgroundAgents =
      payload.status === 'working' ? (payload.backgroundAgents ?? null) : null;
    // A host that does not name its sub-agents sends none: the count above stands for them.
    this.setSubAgents(
      runsSubAgents(payload.status) ? (payload.subAgents ?? NO_SUB_AGENTS) : NO_SUB_AGENTS
    );
    this.conductorDecision = payload.conductor ?? null;
  }

  setSubAgents(subAgents: readonly RunningSubAgent[]) {
    if (sameSubAgents(this.subAgents, subAgents)) return;
    this.subAgents = subAgents.length > 0 ? Object.freeze([...subAgents]) : NO_SUB_AGENTS;
  }

  setAwaitingInput(notificationType: NotificationType) {
    this.lastNotificationType = notificationType;
    this.setStatus('awaiting-input');
  }

  setWorking() {
    if (this.status === 'awaiting-input' && this.lastNotificationType === 'permission_prompt') {
      return;
    }
    this.lastNotificationType = null;
    this.setStatus('working');
  }

  clearWorking() {
    if (this.status === 'working' || this.status === 'awaiting-input') {
      this.setStatus('idle');
    }
  }

  markSeen() {
    const generation = clientConnectionGeneration();
    if (generation === undefined) return;
    this.seen = true;
    void getConversationsClient()
      .then(async (client) => {
        if (generation !== clientConnectionGeneration()) return;
        await client.markConversationSeen({ conversationId: this.data.id });
      })
      .catch((error) => {
        log.warn('ConversationStore: failed to mark conversation seen', { error });
      });
  }

  dispose() {
    // Session is managed by ConversationManagerStore.sessions — nothing to do here.
  }
}

/**
 * Brings an observable set to `next` without touching unchanged members. Session lists republish on
 * every activity tick (e.g. each keystroke's `lastInputAt`); clearing and refilling would notify
 * every observer — canvas tiles, panels, terminals — even though membership rarely changes.
 */
function reconcileSet(target: Set<string>, next: ReadonlySet<string>): void {
  for (const id of [...target]) {
    if (!next.has(id)) target.delete(id);
  }
  for (const id of next) target.add(id);
}
