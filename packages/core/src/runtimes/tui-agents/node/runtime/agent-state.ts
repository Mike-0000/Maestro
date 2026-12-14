import type { Logger } from '@emdash/shared/logger';
import { peek } from '@emdash/wire/state';
import { endsInQuestion, type TuiAgentState } from '#runtimes/tui-agents/api';
import {
  produceCell,
  type TuiAgentStatesListModel,
  type TuiSessionsListModel,
} from '#runtimes/tui-agents/node/state/live-models';
import type {
  BackgroundWork,
  BackgroundWorkKind,
  CanonicalHookEvent,
  ResolvedTuiProvider,
} from '#services/agent-plugins/api/plugins';
import { defaultHookEventParser } from '#services/agent-plugins/api/plugins/helpers';
import { sameSubAgents, SubAgentSet } from './sub-agents';

const LATE_START_MS = 1_000;
/** Past this, Enter answered a menu and this start belongs to some later prompt. */
const LATE_START_UNRELATED_MS = 5 * 60_000;

/**
 * How long a change to the running sub-agents waits before it is published, so a burst (several
 * started in parallel) goes out as one update. A status change publishes the latest at once.
 */
export const SUB_AGENT_PUBLISH_DELAY_MS = 100;

/** Esc or Ctrl+C on its own: the agent's turn is cut short. */
const INTERRUPT_INPUT = /^(?:\x1b+|\x03+)$/;

/**
 * An interrupted turn reports nothing (Claude sends no Stop after Esc). Its end is read from the
 * terminal instead: no hook since the key, and no output for this long. A working agent redraws
 * its spinner several times a second, so a quiet terminal means it is back at its prompt.
 */
export const TURN_END_QUIET_MS = 2_500;
const TURN_END_POLL_MS = 500;
/** An agent still drawing this long after the key kept working: its own hooks will report. */
const TURN_END_GIVE_UP_MS = 60_000;

/** Claude's notice of a prompt trails it by about six seconds; past this, a notice is new. */
const ANSWERED_PROMPT_NOTICE_MS = 20_000;

const ATTENTION_NOTIFICATION_TYPES = new Set([
  'permission_prompt',
  'idle_prompt',
  'elicitation_dialog',
]);

export type ProviderSessionIdChangedHandler = (
  conversationId: string,
  providerSessionId: string
) => void;

export type AgentStateChangedHandler = (conversationId: string, state: TuiAgentState) => void;

type TrackedBackgroundWork = {
  /** Work the latest stop reported as still in flight. */
  inFlight: readonly BackgroundWork[];
  /**
   * Ids of long-lived work already in flight when the user last opened a turn; they no longer
   * hold completion. Agent work is never acknowledged: it reports back into the conversation.
   */
  acknowledged: ReadonlySet<string>;
};

/** Work a later user turn may stop waiting on; agent work holds until it reports back. */
function isAcknowledgeable(kind: BackgroundWorkKind): boolean {
  return kind !== 'agent';
}

export class TuiAgentStates {
  private readonly backgroundWork = new Map<string, TrackedBackgroundWork>();

  /** When Enter last went to each agent that will report the prompt through a hook. */
  private readonly submittedAt = new Map<string, number>();

  /** The sub-agents running inside each session, for agents whose hooks report them. */
  private readonly subAgents = new Map<string, SubAgentSet>();

  /** Sub-agent changes waiting to be published, per conversation. */
  private readonly subAgentPublishes = new Map<string, ReturnType<typeof setTimeout>>();

  /** When each agent's terminal last printed anything. */
  private readonly lastOutputAt = new Map<string, number>();

  /** Counts each conversation's hook events, so a pending check can tell the agent spoke. */
  private readonly hookCounts = new Map<string, number>();

  /** Turns that input may have ended, waiting for the terminal to go quiet. */
  private readonly turnEndChecks = new Map<string, ReturnType<typeof setTimeout>>();

  /** The latest prompt the provider reported as it appeared, and when it was answered. */
  private readonly promptTimes = new Map<string, { shownAt: number; answeredAt?: number }>();

  constructor(
    private readonly sessions: TuiSessionsListModel,
    private readonly agentStates: TuiAgentStatesListModel,
    private readonly now: () => number,
    private readonly onProviderSessionIdChanged?: ProviderSessionIdChangedHandler,
    private readonly onAgentStateChanged?: AgentStateChangedHandler,
    private readonly logger?: Logger
  ) {}

  applyRawHookEvent(
    conversationId: string,
    provider: Pick<ResolvedTuiProvider, 'parseHookEvent'> | null,
    eventType: string,
    body: Record<string, unknown>
  ): void {
    const event =
      provider?.parseHookEvent?.(eventType, body) ?? defaultHookEventParser(eventType, body);
    this.applyCanonicalEvent(conversationId, undefined, event);
  }

  applyCanonicalEvent(
    conversationId: string,
    providerId: string | undefined,
    event: CanonicalHookEvent
  ): void {
    if (event.kind === 'ignore') return;
    this.hookCounts.set(conversationId, (this.hookCounts.get(conversationId) ?? 0) + 1);
    if (event.kind === 'session') {
      // A session-start report: the agent is up, even when it resumed under the same id.
      this.setProviderSessionId(conversationId, event.providerSessionId, this.now());
      return;
    }
    if (event.kind === 'subagent') {
      const set = this.subAgentSet(conversationId);
      const changed =
        event.type === 'start'
          ? set.started(event.subAgent, this.now())
          : set.stopped(event.subAgent.agentId, event.running);
      if (changed) this.scheduleSubAgentsPublish(conversationId);
      return;
    }
    if (event.kind === 'prompt') {
      if (event.type === 'answered') {
        this.answerPrompt(conversationId, 'hook');
        return;
      }
      this.promptTimes.set(conversationId, { shownAt: this.now() });
      this.setStatus(conversationId, {
        providerId,
        source: 'hook',
        status: 'awaiting-input',
        notificationType: event.notificationType,
        message: event.message,
      });
      return;
    }

    if (event.providerSessionId) {
      this.setProviderSessionId(conversationId, event.providerSessionId);
    }

    if (event.type === 'start') {
      this.logLateStart(conversationId);
      this.openTurn(conversationId, providerId, event.initiator ?? 'user');
      this.setStatus(conversationId, {
        providerId,
        source: 'hook',
        status: 'working',
        // Subagents are never acknowledged, so the ones still out stay awaited through any turn.
        backgroundAgents: this.awaitedAgentCount(conversationId),
        title: event.title,
        message: event.message,
        lastAssistantMessage: event.lastAssistantMessage,
      });
      return;
    }

    if (event.type === 'stop') {
      // A turn that ends with background work it is waiting on is paused, not finished: the
      // provider wakes the session when that work settles and reports a further stop.
      const reported = event.backgroundWork ?? [];
      const awaited = this.recordBackgroundWork(conversationId, reported);
      if (this.subAgents.has(conversationId) || event.subAgents?.length) {
        this.subAgentSet(conversationId).turnEnded(event.subAgents ?? [], this.now());
      }
      const awaiting = awaited.length > 0;
      const status = awaiting ? 'working' : 'completed';
      // Warn on purpose: the app's file log drops info by default, and this line is a temporary
      // diagnostic for unexplained completions, to downgrade once they are understood. Ids and
      // kinds only: descriptions and command lines stay out of the shared log.
      this.logger?.warn('TuiAgentStates: stop applied', {
        conversationId,
        providerId,
        ...idsByKind(reported),
        awaited: awaited.map((work) => work.id),
        acknowledged: reported.filter((work) => !awaited.includes(work)).map((work) => work.id),
        status,
      });
      this.setStatus(conversationId, {
        providerId,
        source: 'hook',
        status,
        awaitingBackgroundWork: awaiting || undefined,
        backgroundAgents: countAgents(awaited),
        title: event.title,
        message: event.message,
        lastAssistantMessage: event.lastAssistantMessage,
      });
      return;
    }

    if (event.type === 'error') {
      // An API error ended the turn, and the sub-agents it ran in the foreground with it.
      this.subAgents.get(conversationId)?.interrupted();
      this.setStatus(conversationId, {
        providerId,
        source: 'hook',
        status: 'error',
        title: event.title,
        message: event.message,
        lastAssistantMessage: event.lastAssistantMessage,
      });
      return;
    }

    // The provider's idle reminder fires while it waits on background work too; the user has
    // nothing to answer yet. Permission and elicitation prompts still surface.
    if (event.notificationType === 'idle_prompt' && this.awaitsBackgroundWork(conversationId)) {
      return;
    }
    // The reminder that follows a finished turn adds nothing unless the turn ended on a question.
    // Kept, it would replace 'completed' in the stored state, and a restored snapshot (restart,
    // worker recovery, host reattach) would then read every finished chat as needing input.
    if (event.notificationType === 'idle_prompt' && this.repeatsFinishedTurn(conversationId)) {
      return;
    }
    // The provider announced this prompt when it appeared, and the developer answered it before
    // this delayed notice came: it would put back a prompt that is gone.
    // While that prompt still shows, the notice only repeats it, and less exactly: Claude's notice
    // for a question says permission_prompt.
    if (
      (event.notificationType === 'permission_prompt' ||
        event.notificationType === 'elicitation_dialog') &&
      (this.reportsAnsweredPrompt(conversationId) || this.showsReportedPrompt(conversationId))
    ) {
      return;
    }

    const status =
      event.notificationType && ATTENTION_NOTIFICATION_TYPES.has(event.notificationType)
        ? 'awaiting-input'
        : 'idle';
    this.setStatus(conversationId, {
      providerId,
      source: 'hook',
      status,
      notificationType: event.notificationType,
      title: event.title,
      message: event.message,
      lastAssistantMessage: event.lastAssistantMessage,
    });
  }

  markInputSubmitted(
    conversationId: string,
    provider: Pick<ResolvedTuiProvider, 'hooks'> | null,
    data: string
  ): void {
    if (INTERRUPT_INPUT.test(data)) {
      if (this.subAgents.get(conversationId)?.interrupted()) {
        this.scheduleSubAgentsPublish(conversationId);
      }
      if (reportsStop(provider) && this.inTurn(conversationId)) {
        // Esc on a prompt dismisses it: its delayed notice must not bring it back.
        if (blockedOn(this.current(conversationId))) this.markPromptAnswered(conversationId);
        this.checkTurnEnded(conversationId);
      }
    }
    if (!data.includes('\r')) return;
    // Enter confirms the option a permission prompt has selected, and the prompt raises no hook
    // when answered. Questions are left to their own hook: one can ask several in a row.
    if (
      reportsStop(provider) &&
      blockedOn(this.current(conversationId)) === 'permission_prompt' &&
      this.answerPrompt(conversationId, 'input')
    ) {
      // A refusal ends the turn without a hook: the same quiet check as an interrupt.
      this.checkTurnEnded(conversationId);
    }
    if (provider?.hooks.kind !== 'none' && provider?.hooks.supportedEvents.includes('start')) {
      this.submittedAt.set(conversationId, this.now());
      return;
    }
    this.setStatus(conversationId, { status: 'working', source: 'input' });
  }

  private markPromptAnswered(conversationId: string): void {
    const prompt = this.promptTimes.get(conversationId);
    if (prompt) prompt.answeredAt = this.now();
  }

  /** True when the last prompt the provider reported has just been answered. */
  private reportsAnsweredPrompt(conversationId: string): boolean {
    const prompt = this.promptTimes.get(conversationId);
    if (prompt?.answeredAt === undefined) return false;
    return this.now() - prompt.answeredAt < ANSWERED_PROMPT_NOTICE_MS;
  }

  /** True while a prompt the provider reported is showing, unanswered. */
  private showsReportedPrompt(conversationId: string): boolean {
    const prompt = this.promptTimes.get(conversationId);
    return (
      prompt !== undefined &&
      prompt.answeredAt === undefined &&
      blockedOn(this.current(conversationId)) !== undefined
    );
  }

  /** Records that the agent's terminal printed something. */
  markOutput(conversationId: string): void {
    this.lastOutputAt.set(conversationId, this.now());
  }

  /** True while a turn runs or blocks on a prompt, rather than waiting on background work. */
  private inTurn(conversationId: string): boolean {
    const state = this.current(conversationId);
    if (state?.status === 'working') return !this.awaitsBackgroundWork(conversationId);
    return blockedOn(state) !== undefined;
  }

  /**
   * The developer answered the prompt the agent was blocked on: it goes on working, or back to
   * waiting on its background work. Returns false when no prompt was showing.
   */
  private answerPrompt(conversationId: string, source: 'hook' | 'input'): boolean {
    const state = this.current(conversationId);
    if (blockedOn(state) === undefined) return false;
    this.markPromptAnswered(conversationId);
    const awaiting = this.awaitsBackgroundWork(conversationId);
    this.setStatus(conversationId, {
      providerId: state?.providerId,
      source,
      status: 'working',
      awaitingBackgroundWork: awaiting || undefined,
      backgroundAgents: this.awaitedAgentCount(conversationId),
    });
    return true;
  }

  /**
   * Input may have ended the turn without a hook (an interrupt). Once the terminal stays quiet
   * and no hook came, the agent is back at its prompt: idle, not finished, since nobody waits
   * on a turn the developer cut short. Any hook in the meantime means the agent went on.
   */
  private checkTurnEnded(conversationId: string): void {
    this.cancelTurnEndCheck(conversationId);
    const armedAt = this.now();
    const hooks = this.hookCounts.get(conversationId) ?? 0;
    const poll = () => {
      this.turnEndChecks.delete(conversationId);
      if ((this.hookCounts.get(conversationId) ?? 0) !== hooks) return;
      if (!this.inTurn(conversationId)) return;
      const now = this.now();
      const lastOutput = Math.max(this.lastOutputAt.get(conversationId) ?? armedAt, armedAt);
      if (now - lastOutput >= TURN_END_QUIET_MS) {
        this.subAgents.get(conversationId)?.interrupted();
        this.setStatus(conversationId, { status: 'idle', source: 'input' });
        return;
      }
      if (now - armedAt >= TURN_END_GIVE_UP_MS) return;
      this.scheduleTurnEndPoll(conversationId, poll);
    };
    this.scheduleTurnEndPoll(conversationId, poll);
  }

  private scheduleTurnEndPoll(conversationId: string, poll: () => void): void {
    const timer = setTimeout(poll, TURN_END_POLL_MS);
    timer.unref?.();
    this.turnEndChecks.set(conversationId, timer);
  }

  private cancelTurnEndCheck(conversationId: string): void {
    const timer = this.turnEndChecks.get(conversationId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.turnEndChecks.delete(conversationId);
  }

  /**
   * How long the agent took to report a prompt after Enter was written to it. Time spent here is
   * inside the agent and its hooks, not on Maestro's way to the terminal.
   */
  private logLateStart(conversationId: string): void {
    const submittedAt = this.submittedAt.get(conversationId);
    if (submittedAt === undefined) return;
    this.submittedAt.delete(conversationId);
    const elapsedMs = this.now() - submittedAt;
    if (elapsedMs >= LATE_START_MS && elapsedMs < LATE_START_UNRELATED_MS) {
      this.logger?.warn('TuiAgentStates: agent reported the submitted prompt late', {
        conversationId,
        elapsedMs,
      });
    }
  }

  markInitialPromptSubmitted(
    conversationId: string,
    providerId: string,
    provider: Pick<ResolvedTuiProvider, 'hooks'> | null,
    initialPrompt: string | undefined
  ): void {
    if (!initialPrompt?.trim()) return;
    if (provider?.hooks.kind !== 'none' && provider?.hooks.supportedEvents.includes('start'))
      return;
    this.setStatus(conversationId, { providerId, status: 'working', source: 'input' });
  }

  /** `reportedAt`: when the agent reported its session as started (a session-start hook). */
  setProviderSessionId(
    conversationId: string,
    providerSessionId: string,
    reportedAt?: number
  ): void {
    let changed = false;
    produceCell(this.sessions.states.list, (draft) => {
      const session = draft[conversationId];
      if (!session) return;
      if (reportedAt !== undefined) session.sessionReportedAt = reportedAt;
      if (session.sessionId === providerSessionId) return;
      session.sessionId = providerSessionId;
      changed = true;
    });
    if (changed) this.onProviderSessionIdChanged?.(conversationId, providerSessionId);
  }

  resetToIdle(conversationId: string): void {
    this.backgroundWork.delete(conversationId);
    this.dropSubAgents(conversationId);
    this.forgetTerminal(conversationId);
    this.setStatus(conversationId, { status: 'idle' });
  }

  clear(conversationId: string): void {
    this.backgroundWork.delete(conversationId);
    this.dropSubAgents(conversationId);
    this.forgetTerminal(conversationId);
    produceCell(this.agentStates.states.list, (draft) => {
      delete draft[conversationId];
    });
  }

  current(conversationId: string): TuiAgentState | undefined {
    return peek(this.agentStates.states.list)[conversationId];
  }

  /** A state saved before a restart; the sub-agents it lists are not known to still run. */
  restore(state: TuiAgentState): void {
    const { subAgents: _stale, ...restored } = state;
    produceCell(this.agentStates.states.list, (draft) => {
      draft[state.conversationId] = restored;
    });
  }

  private forgetTerminal(conversationId: string): void {
    this.cancelTurnEndCheck(conversationId);
    this.promptTimes.delete(conversationId);
    this.lastOutputAt.delete(conversationId);
    this.hookCounts.delete(conversationId);
  }

  private subAgentSet(conversationId: string): SubAgentSet {
    let set = this.subAgents.get(conversationId);
    if (!set) {
      set = new SubAgentSet();
      this.subAgents.set(conversationId, set);
    }
    return set;
  }

  private subAgentList(conversationId: string): TuiAgentState['subAgents'] {
    const set = this.subAgents.get(conversationId);
    const list = set?.list();
    if (set && !list) this.subAgents.delete(conversationId);
    return list;
  }

  private dropSubAgents(conversationId: string): void {
    this.subAgents.delete(conversationId);
    this.cancelSubAgentsPublish(conversationId);
  }

  private scheduleSubAgentsPublish(conversationId: string): void {
    if (this.subAgentPublishes.has(conversationId)) return;
    const timer = setTimeout(() => {
      this.subAgentPublishes.delete(conversationId);
      this.publishSubAgents(conversationId);
    }, SUB_AGENT_PUBLISH_DELAY_MS);
    timer.unref?.();
    this.subAgentPublishes.set(conversationId, timer);
  }

  private cancelSubAgentsPublish(conversationId: string): void {
    const timer = this.subAgentPublishes.get(conversationId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.subAgentPublishes.delete(conversationId);
  }

  /**
   * Publishes the running sub-agents alone: the agent's status, its message and `updatedAt` stay
   * as they were. Nothing is persisted for it: a restored state drops its sub-agents anyway.
   */
  private publishSubAgents(conversationId: string): void {
    const subAgents = this.subAgentList(conversationId);
    produceCell(this.agentStates.states.list, (draft) => {
      const previous = draft[conversationId];
      if (sameSubAgents(previous?.subAgents, subAgents)) return;
      if (!previous) {
        // A sub-agent runs, so the agent is working, though no prompt was reported yet.
        draft[conversationId] = {
          conversationId,
          status: 'working',
          source: 'hook',
          subAgents,
          updatedAt: this.now(),
        };
        return;
      }
      const { subAgents: _previous, ...rest } = previous;
      draft[conversationId] = subAgents ? { ...rest, subAgents } : rest;
    });
  }

  /**
   * A user-opened turn acknowledges the long-lived work already running: that work (a dev
   * server, a build the user asked about mid-flight) must not hold back this turn's completion.
   * Agent work stays awaited, and a background wake-up acknowledges nothing.
   */
  private openTurn(
    conversationId: string,
    providerId: string | undefined,
    initiator: 'user' | 'background'
  ): void {
    const work = this.backgroundWork.get(conversationId);
    if (!work) return;
    let { acknowledged } = work;
    if (initiator === 'user') {
      acknowledged = new Set(
        work.inFlight.filter((item) => isAcknowledgeable(item.kind)).map((item) => item.id)
      );
      this.backgroundWork.set(conversationId, { ...work, acknowledged });
    }
    // Warn on purpose, like the stop line: a temporary diagnostic the default file log keeps.
    this.logger?.warn('TuiAgentStates: turn opened with background work in flight', {
      conversationId,
      providerId,
      initiator,
      awaited: work.inFlight.filter((item) => !acknowledged.has(item.id)).map((item) => item.id),
      acknowledged: [...acknowledged],
    });
  }

  /** Records the in-flight work a stop reported; returns the part that is still awaited. */
  private recordBackgroundWork(
    conversationId: string,
    inFlight: readonly BackgroundWork[]
  ): BackgroundWork[] {
    const acknowledged = this.backgroundWork.get(conversationId)?.acknowledged ?? new Set<string>();
    if (inFlight.length === 0 && acknowledged.size === 0) {
      this.backgroundWork.delete(conversationId);
      return [];
    }
    this.backgroundWork.set(conversationId, { inFlight, acknowledged });
    return inFlight.filter((work) => !acknowledged.has(work.id));
  }

  /** How many in-flight subagents the conversation is waiting on; undefined for none. */
  private awaitedAgentCount(conversationId: string): number | undefined {
    const work = this.backgroundWork.get(conversationId);
    if (!work) return undefined;
    return countAgents(work.inFlight.filter((item) => !work.acknowledged.has(item.id)));
  }

  /**
   * True when the agent's last turn finished without asking the developer anything, or was cut
   * short by the developer, who is at its prompt already.
   */
  private repeatsFinishedTurn(conversationId: string): boolean {
    const state = this.current(conversationId);
    if (state?.status === 'idle' && state.source === 'input') return true;
    return state?.status === 'completed' && !endsInQuestion(state.lastAssistantMessage ?? '');
  }

  /**
   * The tracked ids outlive an interleaved permission prompt, which replaces the state; the
   * state's own flag covers a restored session, whose tracked ids did not survive the restart.
   */
  private awaitsBackgroundWork(conversationId: string): boolean {
    const work = this.backgroundWork.get(conversationId);
    if (!work) return this.current(conversationId)?.awaitingBackgroundWork === true;
    return work.inFlight.some((item) => !work.acknowledged.has(item.id));
  }

  private setStatus(
    conversationId: string,
    patch: Omit<Partial<TuiAgentState>, 'conversationId' | 'updatedAt'>
  ): void {
    // The state carries the latest sub-agents from here on: nothing is left to publish later.
    this.cancelSubAgentsPublish(conversationId);
    const subAgents = this.subAgentList(conversationId);
    let changedState: TuiAgentState | undefined;
    produceCell(this.agentStates.states.list, (draft) => {
      const previous = draft[conversationId];
      const next: TuiAgentState = {
        conversationId,
        providerId: patch.providerId ?? previous?.providerId,
        status: patch.status ?? previous?.status ?? 'idle',
        source: patch.source ?? previous?.source,
        notificationType: patch.notificationType,
        title: patch.title,
        message: patch.message,
        lastAssistantMessage: patch.lastAssistantMessage,
        awaitingBackgroundWork: patch.awaitingBackgroundWork,
        backgroundAgents: patch.backgroundAgents,
        subAgents,
        updatedAt: this.now(),
      };
      if (!subAgents) delete next.subAgents;

      if (
        previous &&
        previous.providerId === next.providerId &&
        previous.status === next.status &&
        previous.source === next.source &&
        previous.notificationType === next.notificationType &&
        previous.title === next.title &&
        previous.message === next.message &&
        previous.lastAssistantMessage === next.lastAssistantMessage &&
        previous.awaitingBackgroundWork === next.awaitingBackgroundWork &&
        previous.backgroundAgents === next.backgroundAgents &&
        sameSubAgents(previous.subAgents, next.subAgents)
      ) {
        return;
      }

      draft[conversationId] = next;
      changedState = next;
    });
    if (changedState) this.onAgentStateChanged?.(conversationId, changedState);
  }
}

/** The prompt a state shows the agent blocked on, if any. */
function blockedOn(
  state: TuiAgentState | undefined
): 'permission_prompt' | 'elicitation_dialog' | undefined {
  if (state?.status !== 'awaiting-input') return undefined;
  const type = state.notificationType;
  return type === 'permission_prompt' || type === 'elicitation_dialog' ? type : undefined;
}

/** True for an agent whose hooks report the end of each turn. */
function reportsStop(provider: Pick<ResolvedTuiProvider, 'hooks'> | null): boolean {
  return (
    provider?.hooks.kind !== 'none' && provider?.hooks.supportedEvents.includes('stop') === true
  );
}

function idsByKind(work: readonly BackgroundWork[]): Record<string, string[]> {
  const ids = { agents: [] as string[], processes: [] as string[], wakeups: [] as string[] };
  for (const item of work) {
    if (item.kind === 'agent') ids.agents.push(item.id);
    else if (item.kind === 'wakeup') ids.wakeups.push(item.id);
    else ids.processes.push(item.id);
  }
  return ids;
}

function countAgents(work: readonly BackgroundWork[]): number | undefined {
  const count = work.filter((item) => item.kind === 'agent').length;
  return count > 0 ? count : undefined;
}
