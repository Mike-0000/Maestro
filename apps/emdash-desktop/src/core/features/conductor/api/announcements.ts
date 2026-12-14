import type { AgentStatus, NotificationType } from '@core/primitives/agents/api/agent-events';
import { spokenAppUrl } from '@core/primitives/agents/api/completion-report';
import { finishedSentence, waitingSentence, withOffer } from './announcement-wording';
import type { AnnounceSource } from './calls';

/** One agent in a batch of attention events, already resolved to its spoken name. */
export type AnnouncedAgent = {
  readonly name: string;
  readonly status: AgentStatus;
  readonly notificationType: NotificationType | null;
  readonly taskName: string;
  readonly completionSummary: string | null;
  /** A local app URL the finished agent reported in its final reply. */
  readonly appUrl?: string | null;
  readonly riskLevel?: 'low' | 'moderate' | 'elevated' | 'high' | null;
};

/**
 * Which finished agents are announced. all: every finished agent is spoken and sounds. attention_only:
 * only those that need the developer are; one that finished with nothing for them shows on the HUD,
 * with no speech and no notification sound. Waiting agents are always announced.
 */
export const completionAnnouncementModes = ['all', 'attention_only'] as const;
export type CompletionAnnouncementMode = (typeof completionAnnouncementModes)[number];

/** More agents than this at once collapse into a count. */
export const MAX_NAMED_ANNOUNCEMENTS = 3;

/**
 * The spoken text for a batch of agents that need the user, work first (see
 * `announcement-wording.ts`). One waiting agent is led by its task ("Login fix needs permission,
 * on Atlas."); several share one short sentence ("Atlas needs permission, Bravo needs you.").
 * Each finished agent gets its own sentence ("TTS research is finished. Kilo researched…").
 * `offer` ends a batch where exactly one agent finished with "Want to see it?".
 */
export function announcementText(
  agents: readonly AnnouncedAgent[],
  options: { readonly offer?: boolean } = {}
): string | null {
  if (agents.length === 0) return null;
  if (agents.length > MAX_NAMED_ANNOUNCEMENTS) return `${agents.length} agents need you.`;
  const waitingAgents = agents
    .filter((agent) => agent.status !== 'completed')
    .map((agent) => ({
      name: agent.name,
      taskName: agent.taskName,
      phrase: attentionPhrase(agent),
      suffix:
        agent.riskLevel === 'high'
          ? ' for something risky'
          : agent.riskLevel === 'low'
            ? ', low risk'
            : '',
    }));
  const waiting =
    waitingAgents.length === 1
      ? [waitingSentence(waitingAgents[0]!)]
      : waitingAgents.length > 1
        ? [
            `${waitingAgents.map((agent) => `${agent.name} ${agent.phrase}${agent.suffix}`).join(', ')}.`,
          ]
        : [];
  const finished = agents
    .filter((agent) => agent.status === 'completed')
    .map((agent) => {
      const sentence = finishedSentence(agent);
      return agent.appUrl
        ? `${sentence} It reported the app at ${spokenAppUrl(agent.appUrl)}.`
        : sentence;
    });
  return withOffer([...waiting, ...finished].join(' '), finished.length, options.offer ?? false);
}

export function attentionPhrase(entry: {
  readonly status: AgentStatus;
  readonly notificationType: NotificationType | null;
}): string {
  switch (entry.status) {
    case 'awaiting-input':
      return entry.notificationType === 'permission_prompt' ? 'needs permission' : 'needs you';
    case 'completed':
      return 'is done';
    case 'error':
      return 'hit an error';
    default:
      return 'is ready';
  }
}

/** What an announced agent looked like, enough to tell whether that still holds. */
type AnnouncedState = {
  readonly conversationId: string;
  readonly status: AgentStatus;
  readonly notificationType: NotificationType | null;
  readonly seen: boolean;
};

/**
 * The announced agents that still need the developer as they did when they were announced: not
 * looked at since, in the same state, and waiting on the same kind of prompt. An agent that no
 * longer "needs permission" is not said to.
 */
export function stillAnnounced<Entry extends AnnouncedState>(
  announced: readonly Entry[],
  current: readonly AnnouncedState[]
): Entry[] {
  return announced.filter((entry) => {
    const now = current.find((other) => other.conversationId === entry.conversationId);
    return (
      now !== undefined &&
      // Looked at since it was announced (one already seen then stays as it was).
      (!now.seen || entry.seen) &&
      now.status === entry.status &&
      now.notificationType === entry.notificationType
    );
  });
}

/** What a batch of attention events is, for the trace. */
export function batchSource(
  agents: readonly Pick<AnnouncedState, 'status' | 'notificationType'>[]
): AnnounceSource {
  if (agents.length > 0 && agents.every((agent) => agent.status === 'completed')) {
    return 'completion';
  }
  if (
    agents.length > 0 &&
    agents.every(
      (agent) => agent.status === 'awaiting-input' && agent.notificationType === 'idle_prompt'
    )
  ) {
    return 'idle';
  }
  return 'attention';
}

/** Words that make what became of an agent's request worth saying aloud, whatever its kind. */
const CONSEQUENTIAL =
  /\b(?:publish\w*|upload\w*|push\w*|releas\w*|delet\w*|pay|pays|paid|paying|payments?|purchas\w*|buy|buys|buying|bought)\b/i;

/**
 * Whether the conductor says aloud how it settled an agent's request, or only shows it. Said:
 * a new agent, a denial, a failure, no decision, and anything that publishes, uploads, pushes,
 * releases, deletes or pays, which can arrive as a plain question to the conductor. Shown: a
 * routine message passed between agents, and a routine answer.
 */
export function speaksRequestOutcome(outcome: {
  readonly kind: string;
  /** How it ended; null when it closed without a verdict. */
  readonly status: string | null;
  /** The request and what was said about it. */
  readonly words: string;
  /** What the agent asked, alone: one that asks to tell the developer something is said. */
  readonly request?: string;
}): boolean {
  if (outcome.status !== 'approved' && outcome.status !== 'answered') return true;
  if (outcome.kind === 'spawn_agent') return true;
  if (outcome.request !== undefined && asksToTellDeveloper(outcome.request)) return true;
  return CONSEQUENTIAL.test(outcome.words);
}

/** A request meant for the developer's ears: to notify them, or that something is blocked. */
const FOR_THE_DEVELOPER =
  /\b(?:notify|tell|inform|let)\b[^.]{0,20}\bdeveloper\b|\bshut ?down\b|\bblocked\b/i;

/**
 * Whether an agent's request asks for the developer to be told something ("Please notify the
 * developer…") or says it is blocked. Sent as a question to the conductor, it was once only shown,
 * so the developer never heard it: such a question is said, with the answer after it.
 */
export function asksToTellDeveloper(request: string): boolean {
  return FOR_THE_DEVELOPER.test(request);
}

/** How many announced agent states are remembered across restarts. */
export const ANNOUNCED_KEYS_MAX = 200;

/** Where the remembered keys are kept between restarts; null keeps them for this session only. */
export type AnnouncedStorage = {
  read(): string | null;
  write(value: string): void;
};

/** The state of an agent that an announcement told: who, and what it is waiting in. */
export function announcedKey(entry: {
  readonly conversationId: string;
  readonly status: string;
  readonly notificationType: string | null;
}): string {
  return `${entry.conversationId}|${entry.status}|${entry.notificationType ?? ''}`;
}

/**
 * The agent states already announced, kept across restarts. After a restart the canvas loads its
 * agents after the conductor started, so an agent that finished long ago looked newly finished
 * and was announced again on every start. A state stays known while the agent stays in it; once
 * it moves to any other state, the next announcement of that state is news again.
 *
 * Every window of the app shares the storage, so each change reads what is stored first and
 * writes back the merge: one window never drops the keys another just added.
 */
export class AnnouncedLedger {
  /** This session's copy, used when there is no storage or it cannot be read. */
  private keys: string[];

  constructor(private readonly storage: AnnouncedStorage | null) {
    this.keys = readKeys(storage) ?? [];
  }

  has(key: string): boolean {
    return this.current().includes(key);
  }

  add(key: string): void {
    this.change((keys) => {
      const next = keys.filter((other) => other !== key);
      next.push(key);
      return next.slice(-ANNOUNCED_KEYS_MAX);
    });
  }

  /**
   * The agent is now in state `key`: what it was announced in before, in any other state, is
   * forgotten, so that state is news when it comes back (a permission prompt, interrupted, then
   * the same kind of prompt again).
   */
  keepOnly(conversationId: string, key: string): void {
    const prefix = `${conversationId}|`;
    if (!this.current().some((other) => other.startsWith(prefix) && other !== key)) return;
    this.change((keys) => keys.filter((other) => !other.startsWith(prefix) || other === key));
  }

  private current(): string[] {
    const stored = readKeys(this.storage);
    if (stored) this.keys = stored;
    return this.keys;
  }

  private change(apply: (keys: string[]) => string[]): void {
    this.keys = apply(this.current());
    try {
      this.storage?.write(JSON.stringify(this.keys));
    } catch {
      // Storage full or unavailable: the keys still hold for this session.
    }
  }
}

/** The stored keys; null when there is no storage or what it holds cannot be read. */
function readKeys(storage: AnnouncedStorage | null): string[] | null {
  if (!storage) return null;
  try {
    const raw = storage.read();
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((key): key is string => typeof key === 'string').slice(-ANNOUNCED_KEYS_MAX)
      : null;
  } catch {
    return null;
  }
}

/** A plan's notice that something did not start or did not arrive (`plan-store`'s wording). */
const PLAN_FAILURE = /\b(?:failed to start|didn't start|did not get its|failed)\b/i;

/** What a plan's notice is, for the queue: a failure is told even while calls are held. */
export function planNoticeSource(text: string): AnnounceSource {
  return PLAN_FAILURE.test(text) ? 'failure' : 'other';
}
