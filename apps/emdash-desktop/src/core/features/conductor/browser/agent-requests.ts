import type { AgentEntry } from '@core/features/agent-roster/api/browser/stores/agent-roster-store';
import type { CompletionReport } from '@core/primitives/agents/api/completion-report';
import { log } from '@core/primitives/logging/browser/logger';
import {
  answeredLine,
  DEVELOPER_PROMPTS_WINDOW_MS,
  isQuestionKind,
  plainText,
  relayedReplyText,
  REQUEST_TURN_ANSWER_CHARS,
  REQUEST_TURN_NOTE_CHARS,
  deniedContextLines,
  requestContextLines,
  requestReplyText,
  DEVELOPER_DIRECTS_MESSAGE,
  validateAgentRequest,
  type AgentRequest,
  type AgentRequestAck,
  type OpenRequestView,
  type RequestAction,
  type RequestOutcome,
  type RequestSender,
  type ValidAgentRequest,
} from '../api/agent-requests';
import { asksToTellDeveloper, speaksRequestOutcome } from '../api/announcements';
import type { ToolOutcome } from '../api/tools';

/** Who a spoken sentence is about, and what it asks of the developer, if anything. */
export type RequestSayContext = {
  readonly conversationId: string;
  readonly requestId: string;
  /** `question`: the agent asked the developer. `request`: a yes or no. `report`: nothing. */
  readonly asks: 'question' | 'request' | 'report';
};

/** How a sentence from the request desk is told. */
export type RequestSayOptions = {
  /** What is shown, when more than is said: a report too long to say whole. */
  readonly shown?: string;
  /** False: shown, and not said (a routine outcome). */
  readonly speak?: boolean;
  /** What it is, for the trace; by default what `about` says, else a request's outcome. */
  readonly source?: 'request' | 'report' | 'failure';
  /** The agent it is about, when no `about` names it. */
  readonly agent?: string;
  /**
   * Said whole, it tells the developer what the agent's next finished turn would: that turn is
   * not announced again a moment later.
   */
  readonly standsForTurn?: boolean;
  /**
   * Called when the sentence is shown, which can be a while after `say`: the developer may be
   * speaking, or hearing the conductor's answer to them.
   */
  readonly onShown?: () => void;
};

/** What the request desk needs from the conductor (kept structural so it tests without one). */
export interface AgentRequestHost {
  /** Whether the developer lets agents send requests at all. */
  enabled(): boolean;
  entryFor(conversationId: string): AgentEntry | undefined;
  sender(entry: AgentEntry): RequestSender;
  /** The agent in Maestro with exactly this Maestro name, whatever its case. */
  agentNamed(name: string): AgentEntry | undefined;
  /** The Maestro names of the agents in Maestro. */
  agentNames(): string[];
  installedProviders(): Promise<readonly { id: string; name: string }[]>;
  /** True when the conductor can take a model turn now: idle, nothing pending or queued. */
  free(): boolean;
  /**
   * Whether the conductor may decide for the developer in this agent's task ("Act on my behalf",
   * or YOLO). False: the developer directs it themselves, and no model answers in their place.
   */
  actsFor(conversationId: string): boolean;
  /** Whether a model is configured to decide requests. */
  canDecide(): boolean;
  /**
   * One fenced model turn over a request. The model settles it through `answer` or leaves it
   * open for the developer; resolves its closing sentence, or '' when it had none.
   */
  decide(open: OpenRequestView): Promise<string>;
  /**
   * Runs one conductor tool exactly as given, in the asking
   * agent's project and aimed at the agent the request named.
   */
  act(
    action: RequestAction,
    context: { from: AgentEntry; targetId?: string }
  ): Promise<ToolOutcome>;
  /** Says a sentence to the developer (and shows it). */
  /**
   * `about` names the agent and request a sentence is about, when it is about exactly one: the
   * conductor can then deliver it as that agent's call, and bind the developer's answer to it.
   */
  say(text: string, about?: RequestSayContext, options?: RequestSayOptions): void;
  /**
   * Types text into a running agent's terminal, once that is safe. `quiet`: the developer is not
   * told while it waits (one agent's message to another is not the conductor's news).
   */
  send(conversationId: string, text: string, options?: { readonly quiet?: boolean }): Promise<void>;
  /**
   * Whether the developer wrote to this agent themselves after `since` (epoch ms): a prompt of
   * their own words, typed in its terminal or chat input. Never what Maestro sent it.
   */
  developerWroteSince(conversationId: string, since: number): boolean;
  /**
   * The prompts the developer wrote to this agent themselves after `since` (epoch ms), oldest
   * first: their own words in its terminal or chat input, never what Maestro sent it.
   */
  developerPromptsSince(
    conversationId: string,
    since: number
  ): readonly { readonly text: string; readonly at: number }[];
  /**
   * Stops a running agent's session without asking the developer (the conversation is kept).
   * Only for agents the asking agent itself started; resolves what happened, in a sentence.
   */
  stop(conversationId: string): Promise<string>;
  /** Traces a request refused on arrival, for the diagnostics. */
  traceRefusal(detail: {
    readonly reason: string;
    readonly agent: string;
    readonly kind: string;
    readonly requestId: string;
    /** Refusals of the same agent left out since the last one traced. */
    readonly suppressed?: number;
  }): void;
  /** Writes one line of what happened to the conductor's turn log, with what was asked. */
  record(entry: {
    said: string;
    tool: string;
    outcome: string;
    reply: string;
    request?: string;
  }): void;
}

type OpenRequest = {
  readonly valid: ValidAgentRequest;
  readonly at: number;
  /** The asking agent's name when it asked, for telling the developer after it has gone. */
  readonly senderName: string;
  /** The agent the request names, resolved by exact name when it was accepted. */
  readonly targetId?: string;
  state: 'queued' | 'deciding' | 'awaiting-developer';
  timer: ReturnType<typeof setTimeout> | null;
  /**
   * The sentence that put it to the developer, and when they could first have seen it: until
   * then (it may wait to be told), `at` is infinitely far off and no yes can answer it.
   */
  asked: { readonly sentence: string; readonly at: number } | null;
  /** How it ended, for the developer, when the model that settled it said nothing. */
  verdict: string;
  /** The whole closing, in place of its sentence and the verdict, when it says what was decided. */
  closing?: string;
  /** How it ended, once it did. */
  ended: RequestOutcome['status'] | null;
};

type Watch = { readonly requestId: string; readonly requesterId: string; readonly at: number };

/** Open requests one agent may have at a time. */
export const MAX_OPEN_REQUESTS_PER_AGENT = 3;
/** Requests one agent may send inside the window below, whatever becomes of them. */
export const MAX_REQUESTS_PER_WINDOW = 8;
/**
 * Messages one agent may send straight to others inside the window. They cost no model turn and
 * leave nothing open, so this only stops agents answering each other in a loop.
 */
export const MAX_MESSAGES_PER_WINDOW = 30;
const RATE_WINDOW_MS = 10 * 60_000;
/** How long an open request waits before the agent is told to carry on. */
export const DEVELOPER_ANSWER_MS = 10 * 60_000;
/** A bare yes or no counts only for a question the developer has had this long to take in. */
export const HEARD_MS = 2_000;
/** How long an agent's work for another agent may take before its reply is no longer passed on. */
export const WATCH_MS = 2 * 60 * 60_000;
/** How long an unanswered question is still worth telling the developer about. */
const MISSED_QUESTION_MS = 24 * 60 * 60_000;
const MAX_MISSED_QUESTIONS = 6;
const MAX_WATCHED_AGENTS = 50;
/** How long the developer may still overrule a denied request by approving it. */
export const OVERRULE_MS = 15 * 60_000;
const MAX_DENIED = 20;
const MAX_WATCHES_PER_AGENT = 4;
const MAX_SPAWNED_PER_AGENT = 20;
/** At most one refusal per agent is written to the log and trace in this time. */
export const REFUSAL_NOTE_MS = 60_000;

/** What a second answer_request for the request just settled in the same turn returns. */
export const ALREADY_SETTLED = 'Already settled by your earlier call; say nothing about it.';

const ACCEPTED_TAIL =
  'The answer will arrive in this conversation as a message starting with "[Maestro reply". Finish what you can and end your turn; do not poll.';

const refuse = (message: string): AgentRequestAck => ({ accepted: false, message });

/**
 * True when text typed into this agent would land on a prompt that waits for the developer (a
 * permission request or a dialog), where it could be read as their answer.
 */
export function atBlockingPrompt(
  agent: Pick<AgentEntry, 'type' | 'status' | 'notificationType'>
): boolean {
  return (
    agent.type === 'pty' &&
    agent.status === 'awaiting-input' &&
    (agent.notificationType === 'permission_prompt' ||
      agent.notificationType === 'elicitation_dialog')
  );
}

/**
 * The agents that just finished a turn: completed now, and seen in another state before. An
 * agent that shows up already completed (a reopened window, a reload) finished nothing new.
 */
export function newlyCompleted(
  previous: ReadonlyMap<string, string>,
  current: readonly (readonly [conversationId: string, status: string])[]
): string[] {
  return current.flatMap(([conversationId, status]) => {
    const before = previous.get(conversationId);
    return status === 'completed' && before !== undefined && before !== 'completed'
      ? [conversationId]
      : [];
  });
}

/**
 * Holds the requests agents sent the conductor until they are settled. Every request is checked
 * and accepted or refused the moment it arrives; what happens next depends on who decides its
 * kind. A report is spoken and closed. A question for the developer is spoken and waits for them.
 * A message to another agent in the same project is delivered as written, with no decision.
 * Anything the conductor may decide gets one model turn when the conductor is free, and that turn
 * settles it: the developer is not asked, because they are often away. That holds only where the
 * developer lets the conductor act for them. In a task they direct themselves, a question for the
 * conductor is refused at once and any other request waits for the developer, as it does when no
 * model is configured. Whatever the ending, the asking agent gets one reply typed into its
 * terminal, except for a delivered message, which needs none.
 */
export class AgentRequestDesk {
  private readonly open = new Map<string, OpenRequest>();
  /** Agents whose next final reply goes back to the agents that asked for their work. */
  private readonly watches = new Map<string, Watch[]>();
  /** When each agent's recent requests arrived, accepted or not. */
  private readonly attempts = new Map<string, number[]>();
  /** Requests past the limits whose verdict is still on its way to the agent. */
  private readonly admitting = new Map<string, number>();
  private draining = false;
  /** What agents asked the developer that ran out unanswered, newest per agent, for their return. */
  private readonly missed = new Map<string, { readonly sentence: string; readonly at: number }>();
  /** The request a model turn is deciding right now; that turn may settle no other. */
  private decidingId: string | null = null;
  /** The request the running model turn already settled: a second call for it is not news. */
  private settledInTurn: string | null = null;
  /**
   * Agents each agent started through its approved spawn_agent requests, by the asking agent's
   * conversation: the conductor may stop those, and only those, when answering its question.
   */
  private readonly spawned = new Map<string, string[]>();
  /** When each agent's last refusal was noted, and how many since were left out. */
  private readonly refusalsNoted = new Map<string, { at: number; suppressed: number }>();
  /**
   * Requests denied lately, by id: the developer may still overrule a denial ("approve it after
   * all"), which once could not be undone at all.
   */
  private readonly denied = new Map<string, { readonly open: OpenRequest; readonly at: number }>();

  constructor(
    private readonly host: AgentRequestHost,
    private readonly now: () => number = () => Date.now()
  ) {}

  /** True while a request waits for the developer's answer or yes/no. */
  get awaitingDeveloper(): boolean {
    return [...this.open.values()].some((request) => request.state === 'awaiting-developer');
  }

  /** True while request `id` waits for the developer. */
  awaiting(id: string): boolean {
    return this.find(id)?.state === 'awaiting-developer';
  }

  /**
   * The developer's own answer to one named request: they picked up its call, so there is no
   * guessing which request a yes, a no, or their words are for.
   */
  answerAs(
    id: string,
    decision: 'approve' | 'deny' | 'answer',
    words?: string
  ): Promise<{ outcome: ToolOutcome; spoken: string }> {
    return this.resolve(id, decision, words, false);
  }

  /**
   * Checks a request and tells the asking agent's tool call the verdict through `acknowledge`.
   * An accepted request is taken on only when that verdict was delivered: a tool call that
   * stopped waiting told its agent nothing happened.
   */
  async receive(
    request: AgentRequest,
    acknowledge: (ack: AgentRequestAck) => Promise<boolean>
  ): Promise<void> {
    // Nothing is awaited before the limits are counted, so requests sent at once cannot all
    // slip under them.
    const admitted = this.admit(request);
    if ('ack' in admitted) {
      this.noteRefused(request, admitted.ack.message);
      await acknowledge(admitted.ack).catch(() => false);
      return;
    }
    const { valid, targetId, slot, direct } = admitted;
    const from = request.from.conversationId;
    try {
      const unavailable = await this.missingProvider(valid);
      const ack = unavailable
        ? refuse(unavailable)
        : { accepted: true, message: this.acceptedText(valid, direct) };
      if (unavailable) this.noteRefused(request, unavailable);
      const delivered = await acknowledge(ack).catch(() => false);
      if (delivered && ack.accepted) {
        if (direct && targetId) this.passOn(valid, targetId);
        else this.accept(valid, targetId);
      }
      // Maestro's own refusal, or a verdict the agent never got, does not count against it.
      else this.refund(windowKey(from, direct), slot);
    } finally {
      const left = (this.admitting.get(from) ?? 1) - 1;
      if (left > 0) this.admitting.set(from, left);
      else this.admitting.delete(from);
    }
  }

  /**
   * A refusal on arrival goes to the turn log and the trace: refused requests, a rate limit
   * above all, once left no mark anywhere.
   */
  private noteRefused(request: AgentRequest, reason: string): void {
    // An agent in a loop is refused again and again: its first refusal is noted, then at most
    // one a minute, which counts the ones left out.
    const from = request.from.conversationId;
    const last = this.refusalsNoted.get(from);
    if (last && this.now() - last.at < REFUSAL_NOTE_MS) {
      last.suppressed += 1;
      return;
    }
    this.refusalsNoted.delete(from);
    this.refusalsNoted.set(from, { at: this.now(), suppressed: 0 });
    while (this.refusalsNoted.size > MAX_WATCHED_AGENTS) {
      const oldest = this.refusalsNoted.keys().next().value;
      if (oldest === undefined) break;
      this.refusalsNoted.delete(oldest);
    }
    const skipped = last?.suppressed ?? 0;
    const noted = skipped
      ? `${reason} (${skipped} more refused request${skipped === 1 ? '' : 's'} from this agent not logged.)`
      : reason;
    const entry = this.host.entryFor(from);
    const agent = entry ? this.host.sender(entry).name : from;
    const kind = plainText(request.kind).slice(0, 40);
    this.host.record({
      said: `[request ${request.id}] ${agent}: ${kind}`,
      tool: 'agent_request',
      outcome: 'refused',
      reply: noted,
    });
    this.host.traceRefusal({
      reason,
      agent,
      kind,
      requestId: request.id,
      ...(skipped ? { suppressed: skipped } : {}),
    });
  }

  /** Gives back the window slot a request took. */
  private refund(key: string, slot: number): void {
    const attempts = this.attempts.get(key);
    const at = attempts?.indexOf(slot) ?? -1;
    if (!attempts || at < 0) return;
    attempts.splice(at, 1);
    if (attempts.length === 0) this.attempts.delete(key);
  }

  private admit(
    request: AgentRequest
  ):
    | { ack: AgentRequestAck }
    | { valid: ValidAgentRequest; targetId?: string; slot: number; direct: boolean } {
    if (!this.host.enabled()) {
      return {
        ack: refuse(
          'Requests from agents are turned off in Maestro (Settings, Voice and Conductor).'
        ),
      };
    }
    const validated = validateAgentRequest(request);
    if (!validated.ok) return { ack: refuse(validated.error) };
    const valid = validated.value;
    const from = request.from.conversationId;
    const asking = this.host.entryFor(from);
    if (!asking) {
      return {
        ack: refuse(
          'Maestro does not list this conversation among its agents, so the conductor cannot answer it.'
        ),
      };
    }
    if (this.open.has(request.id)) {
      return { ack: refuse(`Request ${request.id} is already open.`) };
    }
    // Checked before the limits: a refusal that is no fault of the agent's uses up nothing.
    if (valid.spec.decidedBy === 'conductor' && !valid.spec.action && !this.host.actsFor(from)) {
      return { ack: refuse(DEVELOPER_DIRECTS_MESSAGE) };
    }
    const named = valid.spec.target?.(valid.payload);
    const target = named ? this.host.agentNamed(named) : undefined;
    if (named && !target) {
      const names = this.host.agentNames();
      return {
        ack: refuse(
          `No agent named "${named}" is in Maestro. ${names.length > 0 ? `Agents: ${names.join(', ')}.` : 'There are no other agents.'}`
        ),
      };
    }
    if (target?.conversationId === from) {
      return { ack: refuse(`"${named}" is you. Name another agent.`) };
    }
    // Another project is another trust boundary: a message there is still decided on.
    const direct = valid.spec.direct === true && target?.projectId === asking.projectId;
    const mine = [...this.open.values()].filter(
      (other) => other.valid.request.from.conversationId === from
    );
    const pending = this.admitting.get(from) ?? 0;
    if (
      !direct &&
      valid.spec.decidedBy !== 'nobody' &&
      mine.length + pending >= MAX_OPEN_REQUESTS_PER_AGENT
    ) {
      return {
        ack: refuse(
          `You already have ${mine.length + pending} open requests${mine.length > 0 ? ` (${mine.map((other) => other.valid.request.id).join(', ')})` : ''}. Wait for their answers.`
        ),
      };
    }
    const cutoff = this.now() - RATE_WINDOW_MS;
    const key = windowKey(from, direct);
    const recent = (this.attempts.get(key) ?? []).filter((at) => at > cutoff);
    if (recent.length >= (direct ? MAX_MESSAGES_PER_WINDOW : MAX_REQUESTS_PER_WINDOW)) {
      this.attempts.set(key, recent);
      return {
        ack: refuse('Too many requests in a short time. Wait a few minutes before asking again.'),
      };
    }
    const slot = this.now();
    this.attempts.set(key, [...recent, slot]);
    this.admitting.set(from, pending + 1);
    return { valid, slot, direct, ...(target ? { targetId: target.conversationId } : {}) };
  }

  /** Why the provider a request needs cannot be used, or null. */
  private async missingProvider(valid: ValidAgentRequest): Promise<string | null> {
    const provider = valid.spec.provider?.(valid.payload).toLowerCase();
    if (!provider) return null;
    const installed = await this.host.installedProviders().catch(() => []);
    // An empty list means detection failed, not that nothing is installed.
    if (installed.length === 0 || installed.some((candidate) => candidate.id === provider)) {
      return null;
    }
    return `Provider "${provider}" is not installed. Installed: ${installed.map((candidate) => `${candidate.id} (${candidate.name})`).join(', ')}.`;
  }

  /** Whether only the developer can settle a request of this kind from this agent. */
  private forDeveloper(valid: ValidAgentRequest): boolean {
    return (
      valid.spec.decidedBy === 'developer' ||
      (valid.spec.decidedBy === 'conductor' &&
        !this.host.actsFor(valid.request.from.conversationId))
    );
  }

  private acceptedText(valid: ValidAgentRequest, direct: boolean): string {
    const { id } = valid.request;
    if (direct) {
      const replies = valid.spec.reportBack?.(valid.payload)
        ? ' Its final reply will arrive in this conversation.'
        : '';
      return `Message ${id} is on its way straight to that agent. You hear back only if it cannot be delivered.${replies} Carry on; do not poll.`;
    }
    if (valid.spec.decidedBy === 'nobody') {
      return `Request ${id}: the conductor is telling the developer. No reply follows.`;
    }
    return this.forDeveloper(valid)
      ? `Request ${id} accepted: the conductor is asking the developer. ${ACCEPTED_TAIL}`
      : `Request ${id} accepted: the conductor will decide it. ${ACCEPTED_TAIL}`;
  }

  /**
   * Delivers one agent's message to another as written: no model turn, nothing said to the
   * developer, and nothing left open. The asking agent hears of it again only when it fails.
   */
  private passOn(valid: ValidAgentRequest, targetId: string): void {
    const { request, spec, payload } = valid;
    const from = request.from.conversationId;
    const entry = this.host.entryFor(from);
    const target = this.host.entryFor(targetId);
    if (!entry) return;
    const sender = this.host.sender(entry);
    const targetName = target ? this.host.sender(target).name : undefined;
    const action = spec.action?.(payload, {
      sender,
      id: request.id,
      ...(targetName ? { target: targetName } : {}),
    });
    const note = (outcome: string, reply: string) =>
      this.host.record({
        said: `[request ${request.id}] ${sender.name}: ${request.kind}`,
        tool: 'agent_request',
        outcome,
        reply,
        request: spec.body(payload, targetName),
      });
    void this.host
      .send(targetId, String(action?.input.text ?? ''), { quiet: true })
      .then(() => {
        if (spec.reportBack?.(payload)) {
          this.watch(targetId, { requestId: request.id, requesterId: from, at: this.now() });
        }
        note('delivered', `Delivered to ${targetName ?? 'the agent'} as written.`);
      })
      .catch((error: unknown) => {
        note('undelivered', reason(error));
        this.tell(request, sender.name, { status: 'undelivered', detail: reason(error) });
      });
  }

  private accept(valid: ValidAgentRequest, targetId?: string): void {
    const { request, spec } = valid;
    const entry = this.host.entryFor(request.from.conversationId);
    if (!entry) return;
    const sender = this.host.sender(entry);
    const said = `[request ${request.id}] ${sender.name}: ${request.kind}`;
    const body = spec.body(valid.payload);
    if (spec.decidedBy === 'nobody') {
      const spoken = spec.spoken(sender.name, valid.payload);
      const shown = spec.shown?.(sender.name, valid.payload) ?? spoken;
      const status = (valid.payload as { readonly status?: unknown }).status;
      this.host.say(
        spoken,
        { conversationId: request.from.conversationId, requestId: request.id, asks: 'report' },
        {
          ...(shown !== spoken ? { shown } : {}),
          // A finished or stuck agent's whole report is what its turn's end would say again.
          ...(shown === spoken && (status === 'done' || status === 'blocked')
            ? { standsForTurn: true }
            : {}),
        }
      );
      this.host.record({
        said,
        tool: 'agent_request',
        outcome: 'spoken',
        reply: shown,
        request: body,
      });
      return;
    }
    const open: OpenRequest = {
      valid,
      at: this.now(),
      senderName: sender.name,
      ...(targetId ? { targetId } : {}),
      state: 'queued',
      timer: null,
      asked: null,
      verdict: '',
      ended: null,
    };
    this.open.set(request.id, open);
    this.arm(open);
    if (this.forDeveloper(valid)) {
      const target = targetId ? this.host.entryFor(targetId) : undefined;
      const asks = spec.spoken(
        sender.name,
        valid.payload,
        target ? this.host.sender(target).name : undefined
      );
      const spoken = spec.action ? `${asks} Say yes to allow it, or no.` : asks;
      this.ask(open, spoken);
      this.host.record({
        said,
        tool: 'agent_request',
        outcome: 'asked the developer',
        reply: spoken,
        request: body,
      });
      return;
    }
    void this.drain();
  }

  /** Decides queued requests one at a time while the conductor is free. */
  async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      if (!this.host.enabled()) this.closeAll();
      for (;;) {
        const next = [...this.open.values()].find((request) => request.state === 'queued');
        if (!next || !this.host.free()) return;
        await this.decide(next);
      }
    } finally {
      this.draining = false;
    }
  }

  private async decide(open: OpenRequest): Promise<void> {
    const view = this.view(open);
    if (!view) {
      this.close(open);
      return;
    }
    let closing = '';
    if (this.host.canDecide()) {
      open.state = 'deciding';
      this.decidingId = view.id;
      this.settledInTurn = null;
      closing = await this.host
        .decide(view)
        .catch((error: unknown) => {
          log.warn('conductor: deciding an agent request failed', { error, id: view.id });
          return '';
        })
        .finally(() => {
          this.decidingId = null;
          this.settledInTurn = null;
        });
    }
    const from = open.valid.request.from.conversationId;
    // A question said short is shown whole.
    const shown = open.valid.spec.shown?.(view.sender.name, open.valid.payload) ?? view.spoken;
    if (this.open.get(view.id) !== open) {
      // Settled in the turn: the model's sentence says how, or the fixed one does. A routine
      // one is shown and not said; the decision is the same either way.
      const sentence = closing || open.closing || `${view.spoken} ${open.verdict}`.trim();
      const speak = speaksRequestOutcome({
        kind: view.kind,
        status: open.ended,
        words: `${view.body} ${sentence}`,
        request: view.body,
      });
      // An agent that asked for the developer to be told is heard asking, then the answer: the
      // answer alone once left the developer with no idea what was asked.
      const withQuestion = speak && open.ended === 'answered' && asksToTellDeveloper(view.body);
      this.host.say(withQuestion ? `${view.spoken} ${sentence}` : sentence, undefined, {
        source: 'request',
        agent: from,
        ...(withQuestion && shown !== view.spoken ? { shown: `${shown} ${sentence}` } : {}),
        ...(speak ? {} : { speak: false }),
      });
      return;
    }
    if (!this.host.canDecide()) {
      // No model to decide it, so only the developer can, and they answer what they see.
      this.ask(
        open,
        open.valid.spec.action
          ? `${view.spoken} Say yes to allow it, or no.`
          : `${shown} What should I tell it?`
      );
      return;
    }
    // The turn failed or ended without a decision. The developer may be away, so the agent is
    // not left waiting for them: it is told nothing was done and carries on.
    this.settle(open, { status: 'undecided' });
    const undecided = 'I could not decide it, so nothing was done.';
    this.host.say(`${view.spoken} ${undecided}`, undefined, {
      source: 'request',
      agent: from,
      ...(shown !== view.spoken ? { shown: `${shown} ${undecided}` } : {}),
    });
  }

  /**
   * Settles an open request for the conductor's `answer_request` tool. Approving runs the kind's
   * action exactly as the agent asked for it. `inRequestTurn` says the call comes from the model
   * turn that is deciding a request, which may settle only that one.
   */
  async answer(
    id: string,
    decision: 'approve' | 'deny' | 'answer',
    message: string | undefined,
    inRequestTurn: boolean,
    stopAgents?: readonly string[]
  ): Promise<ToolOutcome> {
    // The model sometimes settles its request twice in one round. The second call changes
    // nothing, and must not read as a failure it then explains to the developer.
    if (inRequestTurn && this.settledInTurn !== null && !this.find(id)) {
      const wanted = id.trim().toLowerCase();
      const settled = this.settledInTurn.trim().toLowerCase();
      if (wanted === settled || `r-${wanted}` === settled) {
        return { content: ALREADY_SETTLED };
      }
    }
    return (await this.resolve(id, decision, message, inRequestTurn, stopAgents)).outcome;
  }

  /**
   * A spoken yes or no with nothing else pending. It settles a request only when the request's
   * question is the last thing the conductor said and has stood long enough to be heard; a yes
   * meant for something else must never answer an agent. Null when it does not apply; otherwise
   * what to say back.
   */
  async answerLatest(
    decision: 'approve' | 'deny',
    words: string,
    lastReply: string,
    /** When the developer began to say the words; they are an answer only if that was after. */
    saidAt: number = this.now()
  ): Promise<{ outcome: ToolOutcome; spoken: string } | null> {
    // Only a question the developer has been shown: one still waiting to be told is not it.
    const latest = [...this.open.values()]
      .filter(
        (request) =>
          request.state === 'awaiting-developer' && Number.isFinite(request.asked?.at ?? NaN)
      )
      .sort((a, b) => (a.asked?.at ?? 0) - (b.asked?.at ?? 0))
      .at(-1);
    if (!latest?.asked) return null;
    const said = Math.min(saidAt, this.now());
    if (latest.asked.sentence !== lastReply || said - latest.asked.at < HEARD_MS) {
      return null;
    }
    const question = !latest.valid.spec.action;
    return this.resolve(
      latest.valid.request.id,
      question ? 'answer' : decision,
      question ? words : undefined,
      false
    );
  }

  private async resolve(
    id: string,
    decision: 'approve' | 'deny' | 'answer',
    message: string | undefined,
    inRequestTurn: boolean,
    stopAgents?: readonly string[]
  ): Promise<{ outcome: ToolOutcome; spoken: string }> {
    const refused = (content: string) => ({
      outcome: { content, isError: true },
      spoken: content,
    });
    const overruled = !inRequestTurn && decision === 'approve' ? this.reopenDenied(id) : null;
    if (overruled) {
      const words = plainText(message ?? '').trim();
      return this.resolve(
        overruled,
        'approve',
        words || 'The developer overruled the earlier denial: go ahead.',
        false
      );
    }
    const open = this.find(id);
    if (!open) {
      const ids = [...this.open.keys()];
      return refused(
        `No open request "${id}". ${ids.length > 0 ? `Open: ${ids.join(', ')}.` : 'No requests are open.'}`
      );
    }
    const { request, spec, payload } = open.valid;
    if (inRequestTurn && request.id !== this.decidingId) {
      return refused(
        `Only ${this.decidingId ?? 'the request being decided'} can be settled in this turn; ${request.id} waits for the developer.`
      );
    }
    if (!inRequestTurn && open.state !== 'awaiting-developer') {
      return refused(`${request.id} has not been put to the developer yet.`);
    }
    // Still waiting to be told: whatever the developer said, they have not heard this question.
    if (!inRequestTurn && !told(open)) {
      return refused(`${request.id} has not been told to the developer yet.`);
    }
    const entry = this.host.entryFor(request.from.conversationId);
    if (!entry) {
      this.close(open);
      return refused('The agent that asked is no longer in Maestro.');
    }
    const sender = this.host.sender(entry);
    const by = inRequestTurn ? 'conductor' : 'developer';
    const words = plainText(message ?? '').trim();
    const asksConductor = spec.decidedBy === 'conductor' && !spec.action;
    // A model deciding on agent output gets one short line to the agent, not a channel; a
    // question put to it gets room for an answer the agent can act on.
    const note = inRequestTurn
      ? words.slice(0, asksConductor ? REQUEST_TURN_ANSWER_CHARS : REQUEST_TURN_NOTE_CHARS)
      : words;

    const stopping = (stopAgents ?? []).map((name) => plainText(name).trim()).filter(Boolean);
    if (stopping.length > 0 && spec.action) {
      return refused(
        `stop_agents only goes with an answer to a question; ${request.id} is a ${request.kind} request.`
      );
    }

    if (asksConductor) {
      // An approval of a question once read as done ("Approved. Relay the note to LAND") while
      // nothing was sent: a question takes an answer and nothing else.
      if (decision !== 'answer') {
        return refused(
          `\`${request.id}\` is a question: use answer, with your answer as message. Approving or denying it does nothing.`
        );
      }
      if (!note) {
        return refused(`${request.id} is a question: use answer, with the answer as message.`);
      }
      const stops = this.stoppable(request.from.conversationId, stopping);
      if (!stops.ok) return refused(stops.error);
      open.verdict = 'I answered it.';
      open.closing = answeredLine(sender.name, note);
      // Off the open list before anything is stopped: a second answer cannot settle it again.
      this.close(open);
      const stopped = await this.stopAll(stops.ids);
      this.reply(open, {
        status: 'answered',
        by,
        detail: stopped ? `${note}\n\n(${stopped})` : note,
      });
      return {
        outcome: {
          content: `Passed the answer to ${sender.name}.${stopped ? ` ${stopped}` : ''}`,
        },
        spoken: `Told ${sender.name}.`,
      };
    }
    if (spec.decidedBy === 'developer') {
      if (decision !== 'answer' || !note) {
        return refused(
          `${request.id} is a question for the developer: use answer, with their own words.`
        );
      }
      const stops = this.stoppable(request.from.conversationId, stopping);
      if (!stops.ok) return refused(stops.error);
      this.close(open);
      const stopped = await this.stopAll(stops.ids);
      this.reply(open, { status: 'answered', detail: stopped ? `${note}\n\n(${stopped})` : note });
      return {
        outcome: {
          content: `Passed the developer's answer to ${sender.name}.${stopped ? ` ${stopped}` : ''}`,
        },
        spoken: `Told ${sender.name}.`,
      };
    }
    if (decision === 'answer') {
      return refused(`${request.id} is a ${request.kind} request: approve or deny it.`);
    }
    if (decision === 'deny') {
      open.verdict = 'I said no.';
      this.settle(open, { status: 'denied', by, detail: note });
      this.rememberDenied(open);
      return {
        outcome: { content: `Denied ${request.id}; ${sender.name} is being told.` },
        spoken: `Told ${sender.name} no.`,
      };
    }
    const target = open.targetId ? this.host.entryFor(open.targetId) : undefined;
    if (open.targetId && !target) {
      open.verdict = 'The agent it named is gone.';
      this.settle(open, { status: 'failed', detail: 'The agent you named is no longer there.' });
      return refused('The agent the request named is no longer in Maestro.');
    }
    const action = spec.action?.(payload, {
      sender,
      id: request.id,
      ...(target ? { target: this.host.sender(target).name } : {}),
    });
    if (!action) {
      open.verdict = 'I approved it.';
      this.settle(open, { status: 'approved', by, detail: note });
      return {
        outcome: { content: `Approved ${request.id}; ${sender.name} is being told.` },
        spoken: `Told ${sender.name} yes.`,
      };
    }
    // Off the open list first: a second answer while the action runs must not run it twice.
    this.close(open);
    const result = await this.host
      .act(action, { from: entry, ...(open.targetId ? { targetId: open.targetId } : {}) })
      .catch(
        (error: unknown): ToolOutcome => ({
          content: error instanceof Error ? error.message : String(error),
          isError: true,
        })
      );
    if (result.cancelled) {
      open.verdict = 'It was cancelled.';
      this.reply(open, { status: 'cancelled' });
      return {
        outcome: {
          content: `The developer cancelled it; ${sender.name} is being told.`,
          cancelled: true,
        },
        spoken: `Cancelled. ${sender.name} is being told.`,
      };
    }
    if (result.isError) {
      open.verdict = 'I approved it, but it failed.';
      this.reply(open, { status: 'failed', detail: result.content });
      return {
        outcome: {
          content: `It failed: ${result.content} ${sender.name} is being told.`,
          isError: true,
        },
        spoken: `That failed: ${result.content}`,
      };
    }
    if (action.tool === 'spawn_agent' && result.subject) {
      this.noteSpawned(request.from.conversationId, result.subject.conversationId);
    }
    const watching = Boolean(spec.reportBack?.(payload) && result.subject);
    if (watching && result.subject) {
      this.watch(result.subject.conversationId, {
        requestId: request.id,
        requesterId: request.from.conversationId,
        at: this.now(),
      });
    }
    const detail = [
      result.content,
      note,
      watching ? "That agent's final reply will be passed back to you when it finishes." : '',
    ]
      .filter(Boolean)
      .join(' ');
    open.verdict = 'I approved it.';
    this.reply(open, { status: 'approved', by, detail });
    return {
      outcome: {
        content: `Approved ${request.id}: ${result.content} ${sender.name} is being told.`,
      },
      spoken: `Approved for ${sender.name}.`,
    };
  }

  /** The developer wrote to this agent themselves: its open questions are answered. */
  noteDeveloperSend(conversationId: string): void {
    this.missed.delete(conversationId);
    for (const open of [...this.open.values()]) {
      if (
        open.valid.request.from.conversationId === conversationId &&
        open.valid.spec.decidedBy === 'developer'
      ) {
        this.close(open);
      }
    }
  }

  /**
   * One sentence for the developer's return: what agents asked that nobody answered. Each is told
   * once, and only while its agent is still in Maestro. Null when there is nothing to tell.
   */
  takeMissed(): string | null {
    const cutoff = this.now() - MISSED_QUESTION_MS;
    const sentences = [...this.missed]
      .filter(
        ([conversationId, missed]) => missed.at > cutoff && this.host.entryFor(conversationId)
      )
      .map(([, missed]) => missed.sentence);
    this.missed.clear();
    if (sentences.length === 0) return null;
    const lead =
      sentences.length === 1
        ? 'One question went unanswered while you were away.'
        : `${sentences.length} questions went unanswered while you were away.`;
    return `${lead} ${sentences.join(' ')}`;
  }

  /** Whether this agent's next final reply is owed to an agent that asked for its work. */
  watching(conversationId: string): boolean {
    return this.watches.has(conversationId);
  }

  /** An agent finished a turn: when its work was asked for by other agents, pass the reply on. */
  relayFinished(entry: AgentEntry, report: CompletionReport | null): void {
    const watches = this.watches.get(entry.conversationId);
    if (!watches) return;
    this.watches.delete(entry.conversationId);
    if (!this.host.enabled()) return;
    const from = this.host.sender(entry);
    for (const watch of watches) {
      if (this.now() - watch.at > WATCH_MS) continue;
      const requester = this.host.entryFor(watch.requesterId);
      if (!requester) continue;
      void this.host
        .send(watch.requesterId, relayedReplyText(watch.requestId, from, report))
        .catch((error: unknown) => {
          log.warn('conductor: passing a reply back failed', { error, id: watch.requestId });
          this.host.say(
            `${this.host.sender(requester).name} did not get ${from.name}'s reply: ${reason(error)}`,
            undefined,
            { source: 'failure' }
          );
        });
    }
  }

  /** Open requests for the conductor's context block. */
  contextLines(): string[] {
    const views = [...this.open.values()].flatMap((open) => this.view(open) ?? []);
    const lines = requestContextLines(views, this.now());
    const denied = this.recentlyDenied().flatMap(({ open, at }) => {
      const view = this.view(open);
      return view ? [{ ...view, at }] : [];
    });
    return [...lines, ...deniedContextLines(denied, this.now())];
  }

  private rememberDenied(open: OpenRequest): void {
    // Only a request whose approval runs an action can be approved again later.
    if (!open.valid.spec.action) return;
    this.denied.set(open.valid.request.id, { open, at: this.now() });
    for (const [id, entry] of this.denied) {
      if (this.now() - entry.at > OVERRULE_MS || this.denied.size > MAX_DENIED) {
        this.denied.delete(id);
      }
    }
  }

  private recentlyDenied(): { readonly open: OpenRequest; readonly at: number }[] {
    return [...this.denied.values()].filter((entry) => this.now() - entry.at <= OVERRULE_MS);
  }

  /**
   * Puts a request denied in the last few minutes back on the open list, waiting for the
   * developer, so their approval runs it as if it had never been denied. Returns its id, or null
   * when no such request is known.
   */
  private reopenDenied(id: string): string | null {
    if (this.find(id)) return null;
    const wanted = id.trim().toLowerCase();
    const key = this.denied.has(wanted) ? wanted : `r-${wanted}`;
    const entry = this.denied.get(key);
    this.denied.delete(key);
    if (!entry || this.now() - entry.at > OVERRULE_MS) return null;
    const { open } = entry;
    if (!this.host.entryFor(open.valid.request.from.conversationId)) return null;
    open.state = 'awaiting-developer';
    open.asked = open.asked ?? { sentence: '', at: entry.at };
    open.timer = null;
    this.open.set(key, open);
    return key;
  }

  dispose(): void {
    for (const open of this.open.values()) {
      if (open.timer) clearTimeout(open.timer);
    }
    this.open.clear();
    this.denied.clear();
    this.watches.clear();
    this.spawned.clear();
  }

  private view(open: OpenRequest): OpenRequestView | null {
    const { request, kind, spec, payload } = open.valid;
    const entry = this.host.entryFor(request.from.conversationId);
    if (!entry) return null;
    const sender = this.host.sender(entry);
    const target = open.targetId ? this.host.entryFor(open.targetId) : undefined;
    const targetName = target ? this.host.sender(target).name : undefined;
    const developerPrompts = this.host.developerPromptsSince(
      request.from.conversationId,
      this.now() - DEVELOPER_PROMPTS_WINDOW_MS
    );
    const stoppable = isQuestionKind(kind)
      ? this.spawnedBy(request.from.conversationId).map((agent) => this.host.sender(agent).name)
      : [];
    return {
      id: request.id,
      kind,
      sender,
      senderConversationId: request.from.conversationId,
      at: open.at,
      awaitingDeveloper: open.state === 'awaiting-developer',
      ...(open.state === 'awaiting-developer' && !told(open) ? { told: false } : {}),
      spoken: spec.spoken(sender.name, payload, targetName),
      body: spec.body(payload, targetName),
      ...(request.reason ? { reason: request.reason } : {}),
      ...(developerPrompts.length > 0 ? { developerPrompts } : {}),
      ...(stoppable.length > 0 ? { stoppable } : {}),
    };
  }

  private find(id: string): OpenRequest | undefined {
    const wanted = id.trim().toLowerCase();
    return this.open.get(wanted) ?? this.open.get(`r-${wanted}`);
  }

  /** Puts a request to the developer with `sentence` and starts its wait over. */
  private ask(open: OpenRequest, sentence: string): void {
    open.state = 'awaiting-developer';
    // Answerable from when it is shown, not from when it is handed over to be told.
    const asked = { sentence, at: Number.POSITIVE_INFINITY };
    open.asked = asked;
    this.arm(open);
    this.host.say(
      sentence,
      {
        conversationId: open.valid.request.from.conversationId,
        requestId: open.valid.request.id,
        asks: open.valid.spec.action ? 'request' : 'question',
      },
      {
        onShown: () => {
          if (open.asked === asked || open.asked?.sentence === sentence) {
            open.asked = { sentence, at: this.now() };
          }
        },
      }
    );
  }

  /** No request stays open forever: unanswered, the agent is told to carry on. */
  private arm(open: OpenRequest): void {
    if (open.timer) clearTimeout(open.timer);
    open.timer = setTimeout(() => {
      if (this.open.get(open.valid.request.id) !== open) return;
      // A decision in progress ends by settling the request or by asking, which re-arms it.
      if (open.state === 'deciding') {
        this.arm(open);
        return;
      }
      const from = open.valid.request.from.conversationId;
      // The developer wrote to the agent since it asked, and that went unnoticed: they answered
      // it there. Closed quietly: no reply that they did not answer, nothing told as missed.
      if (
        open.valid.spec.decidedBy === 'developer' &&
        this.host.developerWroteSince(from, open.at)
      ) {
        this.close(open);
        return;
      }
      if (open.asked) {
        // Re-inserted so the newest question is told last.
        this.missed.delete(from);
        this.missed.set(from, { sentence: open.asked.sentence, at: this.now() });
        while (this.missed.size > MAX_MISSED_QUESTIONS) {
          const oldest = this.missed.keys().next().value;
          if (oldest === undefined) break;
          this.missed.delete(oldest);
        }
      }
      this.settle(open, { status: 'expired' });
    }, DEVELOPER_ANSWER_MS);
  }

  /** The developer turned agent requests off: nothing that is still open will be carried out. */
  private closeAll(): void {
    for (const open of [...this.open.values()]) {
      if (open.state === 'deciding') continue;
      this.settle(open, {
        status: 'denied',
        by: 'developer',
        detail: 'Requests from agents were turned off.',
      });
    }
    this.watches.clear();
  }

  private settle(open: OpenRequest, outcome: RequestOutcome): void {
    this.close(open);
    this.reply(open, outcome);
  }

  private close(open: OpenRequest): void {
    if (open.timer) clearTimeout(open.timer);
    open.timer = null;
    this.open.delete(open.valid.request.id);
    if (open.valid.request.id === this.decidingId) this.settledInTurn = this.decidingId;
  }

  private reply(open: OpenRequest, outcome: RequestOutcome): void {
    open.ended = outcome.status;
    this.tell(open.valid.request, open.senderName, outcome);
  }

  /** Types how a request ended into the agent that sent it. */
  private tell(request: AgentRequest, senderName: string, outcome: RequestOutcome): void {
    void this.host
      .send(request.from.conversationId, requestReplyText(request, outcome))
      .catch((error: unknown) => {
        log.warn('conductor: replying to an agent request failed', { error, id: request.id });
        // Said even when the agent has left Maestro: that is often why it did not arrive.
        const entry = this.host.entryFor(request.from.conversationId);
        const name = entry ? this.host.sender(entry).name : senderName;
        this.host.say(`${name} did not get my answer to its request: ${reason(error)}`, undefined, {
          source: 'failure',
          agent: request.from.conversationId,
        });
      });
  }

  private noteSpawned(requesterId: string, conversationId: string): void {
    const started = [...(this.spawned.get(requesterId) ?? []), conversationId].slice(
      -MAX_SPAWNED_PER_AGENT
    );
    this.spawned.delete(requesterId);
    this.spawned.set(requesterId, started);
    while (this.spawned.size > MAX_WATCHED_AGENTS) {
      const oldest = this.spawned.keys().next().value;
      if (oldest === undefined) break;
      this.spawned.delete(oldest);
    }
  }

  /** The agents this agent started through its own spawn_agent requests, still in Maestro. */
  private spawnedBy(requesterId: string): AgentEntry[] {
    return (this.spawned.get(requesterId) ?? []).flatMap(
      (conversationId) => this.host.entryFor(conversationId) ?? []
    );
  }

  /**
   * The agents named in stop_agents, when every one of them was started by this agent's own
   * approved spawn_agent request. Any other agent refuses the whole call: nothing is stopped.
   */
  private stoppable(
    requesterId: string,
    names: readonly string[]
  ): { ok: true; ids: string[] } | { ok: false; error: string } {
    if (names.length === 0) return { ok: true, ids: [] };
    const own = this.spawnedBy(requesterId);
    const ids: string[] = [];
    const others: string[] = [];
    for (const name of names) {
      const entry = this.host.agentNamed(name);
      if (entry && own.some((candidate) => candidate.conversationId === entry.conversationId)) {
        if (!ids.includes(entry.conversationId)) ids.push(entry.conversationId);
      } else {
        others.push(name);
      }
    }
    if (others.length === 0) return { ok: true, ids };
    const allowed = own.map((entry) => this.host.sender(entry).name);
    return {
      ok: false,
      error: `Nothing was stopped and the request is still open: stop_agents may name only agents this agent started through its own spawn_agent requests, and ${others.map((name) => `"${name}"`).join(', ')} ${others.length === 1 ? 'is' : 'are'} not one. ${allowed.length > 0 ? `It started: ${allowed.join(', ')}.` : 'It started none that are still in Maestro.'} Answer without stop_agents, or name only those.`,
    };
  }

  /** Stops each agent; one sentence of what happened, or '' for none. */
  private async stopAll(ids: readonly string[]): Promise<string> {
    const results: string[] = [];
    for (const id of ids) {
      results.push(
        await this.host.stop(id).catch((error: unknown) => `Stopping failed: ${reason(error)}`)
      );
    }
    return results.join(' ');
  }

  private watch(conversationId: string, watch: Watch): void {
    const watches = [...(this.watches.get(conversationId) ?? []), watch].slice(
      -MAX_WATCHES_PER_AGENT
    );
    this.watches.delete(conversationId);
    this.watches.set(conversationId, watches);
    while (this.watches.size > MAX_WATCHED_AGENTS) {
      const oldest = this.watches.keys().next().value;
      if (oldest === undefined) break;
      this.watches.delete(oldest);
    }
  }
}

/** Messages that go straight to an agent are counted apart from requests to the conductor. */
function windowKey(from: string, direct: boolean): string {
  return direct ? `${from}:messages` : from;
}

/** The developer could have heard the question by now (see `ask`). */
function told(open: OpenRequest): boolean {
  return Number.isFinite(open.asked?.at ?? 0);
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
