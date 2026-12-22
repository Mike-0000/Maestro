import { comparer, observable, reaction, runInAction } from 'mobx';
import type { AgentRosterStore } from '@core/features/agent-roster/api/browser/stores/agent-roster-store';
import {
  getTaskManagerStore,
  getTaskStore,
} from '@core/features/tasks/api/browser/task-state/task-selectors';
import { log } from '@core/primitives/logging/browser/logger';
import { getConductorClient } from '../../api/browser/client';
import type { ConductorStatus } from '../../api/contract';
import { DEFAULT_CONDUCTOR_SETTINGS, MODEL_TURN_CALL } from '../../api/contract';
import { CHAT_DISPLAY_CHANNEL, CHAT_INDEX_CHANNEL, chatIndexSchema } from '../../api/view-relay';
import { buildChatConductorDisplay, createChatMirrorSession } from '../view/chat-mirror-session';
import type { ConductorViewLink } from '../view/view-link';
import { chatName, createTaskAgentPort } from './agent-port';
import { createTaskBrowserPort } from './browser-port';
import { DecisionDesk } from './decision-desk';
import { createTaskFilePort } from './file-port';
import type { FrontConductor, FrontConductorSource } from './front';
import { ChatConductorSession, type ChatConductorPorts, type LegacyThread } from './session';

/**
 * A chat tab that is on screen (a pane's active tab): the chat, its task, whether its pane has
 * focus, and whether it shows the Conductor view or the raw chat.
 */
export type ChatConductorScreen = {
  readonly conversationId: string;
  readonly taskId: string;
  readonly focusedPane: boolean;
  /** The Conductor view is in front; false for the raw chat. */
  readonly conductor: boolean;
};

type PlacedScreen = ChatConductorScreen & { readonly at: number };

/** The conductor in front, as the HUD addresses it. */
export type FrontChatConductor = FrontConductor & { readonly session: ChatConductorSession };

/** What the manager reads of Maestro's conductor: its status, kept current by that store. */
export interface ChatConductorStatusSource {
  readonly status: ConductorStatus | null;
}

/** Of several screens, the one in the focused pane, then the one shown or used last. */
function frontmost(screens: Iterable<PlacedScreen>): PlacedScreen | null {
  let best: PlacedScreen | null = null;
  for (const screen of screens) {
    if (
      !best ||
      (screen.focusedPane !== best.focusedPane ? screen.focusedPane : screen.at > best.at)
    ) {
      best = screen;
    }
  }
  return best;
}

/**
 * The conductors of the app, one session per task: every chat in a task is that conductor's, and
 * the Conductor view of any of its chat tabs shows the same thread.
 *
 * A session costs nothing until the developer first shows a Conductor view of its task: only then
 * does it attach and follow the task's chats. Tasks that had a thread when the app closed are
 * followed again as soon as one of their chats is loaded; no agent is started to do so. Threads
 * from when each chat had its own conductor are adopted by their task's thread as the chats load.
 */
export class ChatConductorManager implements FrontConductorSource {
  private readonly sessions = observable.map<string, ChatConductorSession>([], { deep: false });
  private readonly disposers: (() => void)[] = [];
  /** Tasks with a saved thread that are not followed yet. */
  private readonly waitingTasks = observable.set<string>();
  /** Conversations with an own thread from before, not adopted yet. */
  private readonly legacy = observable.set<string>();
  private disposed = false;
  /** The chat tabs on screen right now, by the place that shows them (a pane). */
  private readonly screens = observable.map<string, PlacedScreen>([], { deep: false });
  private screenClock = 0;
  /** Each task's chat whose tab was on screen last, kept after it leaves the screen. */
  private readonly lastChats = observable.map<string, string>([], { deep: false });
  /** The brain's work runs here (always, without a view link). */
  private brainOn = false;
  private readonly brainDisposers: (() => void)[] = [];

  /**
   * `link`: this page is one of several viewers. Without it the manager runs every conductor
   * itself from `activate()`, as before there were views. With it, it starts as a view: its
   * sessions are copies of the brain's (`createChatMirrorSession`), it follows no saved threads
   * and claims no decisions, until `activateBrain()` runs on this page.
   */
  constructor(
    private readonly roster: AgentRosterStore,
    private readonly conductor: ChatConductorStatusSource,
    private readonly link?: ConductorViewLink
  ) {}

  /** This page shows the brain's conductors and sends them the developer's input. */
  get isView(): boolean {
    return this.link !== undefined && !this.brainOn;
  }

  /** Conductors can run a turn: the setting is on and a key is set. */
  get ready(): boolean {
    return this.conductor.status?.chatConductorReady ?? false;
  }

  /** Whether the developer turned conductors off (as opposed to a missing key). */
  get enabled(): boolean {
    return (
      this.conductor.status?.settings?.chatConductors ?? DEFAULT_CONDUCTOR_SETTINGS.chatConductors
    );
  }

  /**
   * The conductor the developer is looking at, whose thread the HUD's typed box and voice
   * commands reach: its task's session, named for the task, with the chat whose tab shows it.
   * Null when no Conductor view is on screen (a Raw view, another view) or
   * conductors cannot run.
   */
  get front(): FrontChatConductor | null {
    if (!this.ready) return null;
    const best = frontmost([...this.screens.values()].filter((screen) => screen.conductor));
    const session = best ? this.sessions.get(best.taskId) : undefined;
    if (!best || !session) return null;
    const entry = this.roster.entries.find(
      (candidate) => candidate.conversationId === best.conversationId
    );
    return {
      session,
      name: entry?.taskName ?? this.roster.spokenName(best.conversationId),
      chatId: best.conversationId,
    };
  }

  /** The task's chat whose tab is on screen (Conductor view or raw), if any. */
  chatOnScreen(taskId: string): string | null {
    const best = frontmost([...this.screens.values()].filter((screen) => screen.taskId === taskId));
    return best?.conversationId ?? null;
  }

  /**
   * A place that can show a chat tab (a pane) says what it shows now: `null` when no chat tab of
   * it is on screen, or the place is gone.
   */
  showOnScreen(screenId: string, screen: ChatConductorScreen | null): void {
    const current = this.screens.get(screenId);
    runInAction(() => {
      if (!screen) {
        this.screens.delete(screenId);
        return;
      }
      if (this.lastChats.get(screen.taskId) !== screen.conversationId) {
        this.lastChats.set(screen.taskId, screen.conversationId);
      }
      if (
        current?.conversationId === screen.conversationId &&
        current.taskId === screen.taskId &&
        current.focusedPane === screen.focusedPane &&
        current.conductor === screen.conductor
      ) {
        return;
      }
      this.screens.set(screenId, { ...screen, at: ++this.screenClock });
    });
  }

  /** The task's chat whose tab was on screen last, even when none is now. */
  lastChatOnScreen(taskId: string): string | null {
    return this.lastChats.get(taskId) ?? null;
  }

  /** The developer worked in that place's Conductor view: of two on screen, it is in front. */
  touchScreen(screenId: string): void {
    const current = this.screens.get(screenId);
    if (!current || current.at === this.screenClock) return;
    runInAction(() => this.screens.set(screenId, { ...current, at: ++this.screenClock }));
  }

  /** The conductor of a task, created on first use. It does nothing until attached. */
  session(taskId: string): ChatConductorSession {
    const existing = this.sessions.get(taskId);
    if (existing) return existing;
    const link = this.link;
    const session =
      link && this.isView
        ? createChatMirrorSession(taskId, this.ports(taskId), link)
        : new ChatConductorSession(taskId, this.ports(taskId));
    runInAction(() => this.sessions.set(taskId, session));
    void session.load();
    return session;
  }

  /**
   * The conductor a view's command is for (brain only): the existing one, or a new one for a task
   * in the roster; undefined for a task this page does not know.
   */
  sessionForCommand(taskId: string): ChatConductorSession | undefined {
    const existing = this.sessions.get(taskId);
    if (existing) return existing;
    if (!this.roster.entries.some((entry) => entry.taskId === taskId)) return undefined;
    return this.session(taskId);
  }

  /** The conductor of a task if one exists, without creating it. */
  peek(taskId: string): ChatConductorSession | undefined {
    return this.sessions.get(taskId);
  }

  activate(): void {
    // A deleted task's conductor stops (main deletes its thread); an archived one stays.
    this.disposers.push(
      reaction(
        () => [...this.sessions.keys()].filter((taskId) => this.taskDeleted(taskId)),
        (deleted) => {
          for (const taskId of deleted) this.forgetTask(taskId);
        }
      )
    );
    const link = this.link;
    if (!link) {
      this.activateBrain();
      return;
    }
    // A view shows a copy of each conductor the brain runs, so subtitles and marks match.
    const index = link.mirror(CHAT_INDEX_CHANNEL, '', (value) => chatIndexSchema.parse(value));
    let listed = new Set<string>();
    this.disposers.push(
      () => index.dispose(),
      reaction(
        () => (this.isView ? index.value : null),
        (taskIds) => {
          const now = new Set(taskIds ?? []);
          // A copy of a conductor the brain stopped running goes too.
          for (const taskId of listed) {
            const session = this.sessions.get(taskId);
            if (now.has(taskId) || !session?.mirrored) continue;
            session.dispose();
            runInAction(() => this.sessions.delete(taskId));
          }
          listed = now;
          for (const taskId of now) this.session(taskId);
        },
        { fireImmediately: true }
      )
    );
  }

  /**
   * The conductors' work: following saved threads, deciding held events, and (with a view link)
   * publishing every session for the views. Runs once this page is the brain; a view's copies
   * are swapped for real sessions first. Returns how to stop it for a handover.
   */
  activateBrain(): () => void {
    if (this.brainOn || this.disposed) return () => {};
    this.brainOn = true;
    // The copies showed the old brain's conductors: each becomes a real one here, so a view of
    // it on screen carries on (the brain's saved thread is read again).
    const mirrored = [...this.sessions.entries()].filter(([, session]) => session.mirrored);
    for (const [, session] of mirrored) session.dispose();
    runInAction(() => {
      for (const [taskId] of mirrored) this.sessions.delete(taskId);
    });
    for (const [taskId] of mirrored) this.session(taskId);
    void this.followSavedThreads();
    this.decisions.start();
    const link = this.link;
    if (link) this.publishSessions(link);
    return () => this.stopBrain();
  }

  /** Publishes each session, and the list of them, while this page is the brain. */
  private publishSessions(link: ConductorViewLink): void {
    const publishers = new Map<string, () => void>();
    const stopPublishers = () => {
      for (const stop of publishers.values()) stop();
      publishers.clear();
    };
    this.brainDisposers.push(
      reaction(
        () => ({ taskIds: [...this.sessions.keys()].sort(), epoch: link.epoch }),
        ({ taskIds }) => {
          link.publish(CHAT_INDEX_CHANNEL, '', taskIds);
          for (const [taskId, stop] of publishers) {
            if (taskIds.includes(taskId)) continue;
            stop();
            publishers.delete(taskId);
            link.publish(CHAT_DISPLAY_CHANNEL, taskId, null);
          }
          for (const taskId of taskIds) {
            const session = this.sessions.get(taskId);
            if (!session || publishers.has(taskId)) continue;
            publishers.set(
              taskId,
              reaction(
                () => ({ display: buildChatConductorDisplay(session), epoch: link.epoch }),
                ({ display }) => link.publish(CHAT_DISPLAY_CHANNEL, taskId, display),
                { fireImmediately: true, equals: comparer.structural }
              )
            );
          }
        },
        { fireImmediately: true, equals: comparer.structural }
      ),
      stopPublishers
    );
  }

  /**
   * Stops the brain's work for a handover: the decision desk gives nothing back (the new brain's
   * claim replaces it), and the page reloads as a view right after.
   */
  private stopBrain(): void {
    if (!this.brainOn) return;
    this.decisions.dispose({ handover: true });
    for (const dispose of this.brainDisposers.splice(0).reverse()) dispose();
    this.brainOn = false;
    if (this.disposed) return;
    // Nothing of the brain's may run on here: each real conductor stops (keeping its held
    // decisions for the new brain) and a copy of the new brain's takes its place.
    const real = [...this.sessions.entries()].filter(([, session]) => !session.mirrored);
    for (const [, session] of real) session.dispose({ handover: true });
    runInAction(() => {
      for (const [taskId] of real) this.sessions.delete(taskId);
    });
    for (const [taskId] of real) this.session(taskId);
  }

  /** Where each followed task lives, as last seen, to tell a deleted task from one not loaded. */
  private readonly taskProjects = new Map<string, string>();

  /** The task's project is loaded and the task is gone from it: deleted, not unloaded. */
  private taskDeleted(taskId: string): boolean {
    const entry = this.roster.entries.find((candidate) => candidate.taskId === taskId);
    if (entry) {
      this.taskProjects.set(taskId, entry.projectId);
      return false;
    }
    const projectId = this.taskProjects.get(taskId);
    if (!projectId || !getTaskManagerStore(projectId)) return false;
    return getTaskStore(projectId, taskId) === undefined;
  }

  private forgetTask(taskId: string): void {
    const session = this.sessions.get(taskId);
    if (!session) return;
    session.dispose();
    this.taskProjects.delete(taskId);
    runInAction(() => this.sessions.delete(taskId));
  }

  /**
   * The conversations whose conductor decides what the developer is told of their events: every
   * chat of a task whose conductor follows it, while conductors can run and the setting is on.
   */
  get decidingChats(): string[] {
    const on =
      this.conductor.status?.settings?.conductorDecidesAttention ??
      DEFAULT_CONDUCTOR_SETTINGS.conductorDecidesAttention;
    if (!this.ready || !on) return [];
    return (
      [...this.sessions.values()]
        // A view's copies decide nothing: the brain's sessions do.
        .filter((session) => !session.mirrored && session.attached && session.loaded)
        .flatMap((session) => session.chatIds)
    );
  }

  actsFor(conversationId: string): boolean {
    if (!this.ready) return false;
    const entry = this.roster.entries.find(
      (candidate) => candidate.conversationId === conversationId
    );
    const session = entry ? this.sessions.get(entry.taskId) : undefined;
    return Boolean(
      session &&
      !session.mirrored &&
      session.attached &&
      session.loaded &&
      session.autonomy &&
      session.chatIds.includes(conversationId)
    );
  }

  developerDirects(conversationId: string): boolean {
    if (!this.ready) return false;
    const entry = this.roster.entries.find(
      (candidate) => candidate.conversationId === conversationId
    );
    if (!entry) return false;
    const session = this.sessions.get(entry.taskId);
    // Until a task's saved switch is read it counts as off: nobody decides on a guess.
    if (session?.attached) return !session.loaded || !session.autonomy;
    if (this.waitingTasks.has(entry.taskId)) return true;
    // Never opened: it would start with the default from settings.
    const settings = this.conductor.status?.settings ?? DEFAULT_CONDUCTOR_SETTINGS;
    return !(
      (settings.chatConductorAutonomy ?? DEFAULT_CONDUCTOR_SETTINGS.chatConductorAutonomy) ||
      (settings.chatConductorYolo ?? DEFAULT_CONDUCTOR_SETTINGS.chatConductorYolo)
    );
  }

  private readonly decisions = new DecisionDesk({
    claimable: () => this.decidingChats,
    sessionFor: (conversationId) => {
      const entry = this.roster.entries.find(
        (candidate) => candidate.conversationId === conversationId
      );
      return entry ? (this.sessions.get(entry.taskId) ?? null) : null;
    },
    sessions: () => this.sessions.values(),
    claim: async (conversationIds) =>
      (await getConductorClient()).claimDecisions({ conversationIds: [...conversationIds] }),
    ack: async (holdId) => (await getConductorClient()).ackDecision({ holdId }),
    resolve: async (holdId, conversationId, decision) =>
      (await getConductorClient()).resolveDecision({ holdId, conversationId, decision }),
    open: async () => (await getConductorClient()).openDecisions(),
    subscribe: async (onEvent) =>
      (await getConductorClient()).decisions.subscribe(undefined, { onEvent }),
    warn: (message, data) => log.warn(message, data),
  });

  dispose(): void {
    this.disposed = true;
    // A real shutdown: held decisions go back to main's rules.
    this.decisions.dispose();
    for (const dispose of this.brainDisposers.splice(0)) dispose();
    for (const dispose of this.disposers.splice(0)) dispose();
    for (const session of this.sessions.values()) session.dispose();
    runInAction(() => {
      this.sessions.clear();
      this.screens.clear();
      this.lastChats.clear();
    });
  }

  private async followSavedThreads(): Promise<void> {
    let tasks: string[];
    let chats: string[];
    try {
      const client = await getConductorClient();
      [tasks, chats] = await Promise.all([client.listTaskThreads(), client.listChatThreads()]);
    } catch (error) {
      log.warn('task conductor: saved threads could not be listed', { error });
      return;
    }
    if (this.disposed || (tasks.length === 0 && chats.length === 0)) return;
    runInAction(() => {
      for (const taskId of tasks) this.waitingTasks.add(taskId);
      for (const conversationId of chats) this.legacy.add(conversationId);
    });
    // Chats load with their task and project; a task is followed when one of its chats shows up,
    // and a chat's own thread goes into its task's thread then.
    const dispose = reaction(
      () => {
        if (this.waitingTasks.size === 0 && this.legacy.size === 0) return [];
        return this.roster.entries
          .filter(
            (entry) => this.waitingTasks.has(entry.taskId) || this.legacy.has(entry.conversationId)
          )
          .map((entry) => [entry.taskId, entry.conversationId] as const);
      },
      (loaded, _previous, self) => {
        const tasksToFollow = new Set<string>();
        for (const [taskId, conversationId] of loaded) {
          this.waitingTasks.delete(taskId);
          this.legacy.delete(conversationId);
          tasksToFollow.add(taskId);
        }
        for (const taskId of tasksToFollow) {
          const session = this.session(taskId);
          void session.adoptLoadedChats().then(() => session.attach());
        }
        if (this.waitingTasks.size === 0 && this.legacy.size === 0) self.dispose();
      },
      { fireImmediately: true }
    );
    this.disposers.push(dispose);
  }

  /** The own threads of the task's loaded chats, except those already adopted. */
  private async readLegacy(taskId: string, adopted: readonly string[]): Promise<LegacyThread[]> {
    const chats = this.roster.entries.filter(
      (entry) => entry.taskId === taskId && !adopted.includes(entry.conversationId)
    );
    if (chats.length === 0) return [];
    const client = await getConductorClient();
    const saved = new Set(await client.listChatThreads());
    const found: LegacyThread[] = [];
    for (const entry of chats) {
      if (!saved.has(entry.conversationId)) continue;
      const thread = await client.readChatThread({ conversationId: entry.conversationId });
      if (thread) found.push({ thread, name: chatName(entry) });
    }
    return found;
  }

  private ports(taskId: string): ChatConductorPorts {
    return {
      runTurn: async (messages, { yolo }) =>
        (await getConductorClient()).runChatTurn(
          { messages, taskId, ...(yolo ? { yolo } : {}) },
          MODEL_TURN_CALL
        ),
      readThread: async () => (await getConductorClient()).readTaskThread({ taskId }),
      saveThread: async (thread) => (await getConductorClient()).saveTaskThread(thread),
      deleteThread: async () => (await getConductorClient()).deleteTaskThread({ taskId }),
      readLegacy: (adopted) => this.readLegacy(taskId, adopted),
      deleteLegacy: async (conversationIds) => {
        const client = await getConductorClient();
        await Promise.all(
          conversationIds.map((conversationId) => client.deleteChatThread({ conversationId }))
        );
      },
      agent: createTaskAgentPort(this.roster, taskId),
      browsers: createTaskBrowserPort(this.roster, taskId),
      files: createTaskFilePort(this.roster, taskId),
      chatOnScreen: () => this.chatOnScreen(taskId),
      ready: () => this.ready,
      defaultAutonomy: () =>
        this.conductor.status?.settings?.chatConductorAutonomy ??
        DEFAULT_CONDUCTOR_SETTINGS.chatConductorAutonomy,
      defaultYolo: () =>
        this.conductor.status?.settings?.chatConductorYolo ??
        DEFAULT_CONDUCTOR_SETTINGS.chatConductorYolo,
      now: () => new Date(),
      newId: () => crypto.randomUUID(),
      warn: (message, data) => log.warn(message, data),
      resolveDecision: (holdId, conversationId, decision) => {
        void getConductorClient()
          .then((client) => client.resolveDecision({ holdId, conversationId, decision }))
          .catch((error: unknown) =>
            log.warn('task conductor: decision could not be sent', { error, holdId })
          );
      },
      announceCompletions: () =>
        this.conductor.status?.settings?.announceCompletions ??
        DEFAULT_CONDUCTOR_SETTINGS.announceCompletions,
    };
  }
}
