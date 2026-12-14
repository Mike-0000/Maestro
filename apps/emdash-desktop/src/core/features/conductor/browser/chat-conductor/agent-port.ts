import { reaction } from 'mobx';
import type {
  AgentTileEntry,
  CanvasStore,
} from '@core/features/canvas/api/browser/stores/canvas-store';
import { spokenProviderLabel } from '@core/features/canvas/api/provider-names';
import { getOmpAccountsClient } from '@core/features/claude-accounts/api/browser/omp-client';
import type {
  OmpSessionTranscript,
  OmpTranscriptMessage,
} from '@core/features/claude-accounts/api/omp-types';
import {
  accountIdFields,
  accountsProvider,
  accountsProviderOf,
  type AccountIdFields,
} from '@core/features/claude-accounts/contributions/browser/accounts-providers';
import {
  describeAccountMoveError,
  describeAccountsForChat,
  describeConversationDiagnostics,
  getConversationAccount,
  moveLimitRefusal,
  resolveAccountChoice,
} from '@core/features/claude-accounts/contributions/browser/conductor-accounts';
import { getConversationsClient } from '@core/features/conversations/api/browser/client';
import { formatConversationTitleForDisplay } from '@core/features/conversations/api/browser/conversation-title-utils';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import { getProjectSshConnectionId } from '@core/features/projects/api/browser/stores/project-selectors';
import {
  getTaskManagerStore,
  getTaskStore,
} from '@core/features/tasks/api/browser/task-state/task-selectors';
import { taskNameCollisionKey } from '@core/features/tasks/api/browser/taskNames';
import { isGeneratedTaskName } from '@core/features/tasks/api/generated-task-name';
import { developerSubmissionsSince } from '@core/features/terminals/api/browser/pty/developer-typing';
import { getTaskComposition } from '@core/features/workbench/api/browser/task-composition-selectors';
import {
  buildCompletionReport,
  terminalTailReport,
  type CompletionReport,
} from '@core/primitives/agents/api/completion-report';
import { log } from '@core/primitives/logging/browser/logger';
import { actionsFromTerminal, actionsFromTranscript } from '../../api/chat-conductor/observer';
import { cleanTaskName } from '../../api/chat-conductor/task-name';
import { startsWithConductorMark, type SubmittedPrompt } from '../../api/chat-conductor/turns';
import { matchInstalledProvider } from '../../api/provider-match';
import {
  answerPermission,
  codexApprovalShown,
  interruptAgent,
  readAgentOutput,
  readFinalChatReply,
  readFinishedTerminal,
  sendToAgent,
  sendToLiveSession,
  stopAgentSession,
} from '../agent-io';
import { deliverPromptWhenReady } from '../deferred-prompt';
import type { DeliveryHold } from '../delivery-lane';
import { entryForConversation, installedProviders } from '../roster';
import { addAgentChat, resolveProviderId, startAgentSession } from '../spawn';
import { showsPermissionPrompt, type AgentSnapshot } from './agent-event';
import { formatChatList } from './chat-list';
import type { ChatInfo, ReceivedPrompts, StartChatInput, TaskAgentPort } from './session';
import { restartChatAgent, stopChatAgent, type SessionControlDeps } from './session-control';

/** How long a stopped session may take to leave the host's session list. */
const STOP_WAIT_MS = 8_000;
const STOP_POLL_MS = 150;

/** "(no output yet)", "(no terminal session)", "(the chat transcript is not available)". */
const NO_OUTPUT_NOTE =
  /^\((?:no output yet|no terminal session|the chat transcript is not available)\)$/;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Terminal rows the observer reads for a terminal agent's latest tool calls. */
const OBSERVE_TERMINAL_LINES = 200;

/** Chat-agent turns read back for the prompts they started with. */
const PROMPT_TURNS_READ = 8;
/** Without a cursor, the prompts of this many latest turns: what the agent is working from. */
const PROMPT_TURNS_FIRST = 2;

/**
 * The user prompts of a chat (ACP) agent's turns after turn `cursor`. Its transcript cannot say
 * who wrote a prompt: the developer in the chat's own input, or Maestro passing words on.
 */
async function chatAgentPrompts(
  conversationId: string,
  cursor: number | null
): Promise<ReceivedPrompts> {
  const client = await getConversationsClient();
  const result = await client.acp.loadHistory({ conversationId, limit: PROMPT_TURNS_READ });
  if (!result.success || result.data.unavailable) {
    return {
      prompts: [],
      cursor,
      unreadable: 'the chat transcript is not available while its session is asleep',
    };
  }
  const turns = [...result.data.turns].sort((a, b) => a.seq - b.seq);
  const fresh =
    cursor === null ? turns.slice(-PROMPT_TURNS_FIRST) : turns.filter((turn) => turn.seq > cursor);
  const prompts = fresh
    .filter((turn) => turn.initiator === 'user')
    .flatMap((turn) => {
      const text = turn.items
        .flatMap((item) =>
          item.kind === 'message' && item.role === 'user' && typeof item.text === 'string'
            ? [item.text]
            : []
        )
        .join('\n')
        .trim();
      return text ? [{ text, by: 'relayed' as const }] : [];
    });
  return { prompts, cursor: turns.at(-1)?.seq ?? cursor };
}

/** Oh My Pi's provider id. */
const OMP_PROVIDER_ID = 'oh-my-pi';
/** Messages of an Oh My Pi session file `read_chat` shows: its latest. */
const OMP_TRANSCRIPT_MESSAGES = 200;
/** Messages read back from an Oh My Pi session file for the prompts in them. */
const OMP_PROMPT_MESSAGES = 50;
/**
 * Oh My Pi writes a prompt to its session file a moment after it is submitted: prompts this much
 * older than the cursor are read again, and the ones already seen are known by their entry id.
 */
const OMP_PROMPT_GRACE_MS = 2 * 60_000;
/** A submission Maestro saw the keys of and a session prompt this close together are one. */
const OMP_SAME_PROMPT_MS = 60_000;
/** Submissions remembered per chat, to know their prompt when the session file shows it later. */
const OMP_TYPED_KEPT = 30;

/** What a chat's earlier prompt reads remembered, so a session prompt is never told twice. */
export type OmpPromptMemory = {
  /** Session entry ids of user messages already read. */
  readonly seen: Set<string>;
  /** Submissions seen from the developer's keys: their text (null when unread) and time. */
  typed: { text: string | null; at: number }[];
};

export function newOmpPromptMemory(): OmpPromptMemory {
  return { seen: new Set(), typed: [] };
}

function comparablePrompt(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Shorter prompts are the same only when equal: a typed "y" is not "yes, ship it". */
const SAME_PROMPT_PREFIX_MIN = 20;

/** The same prompt, however the keys and the session file each cut or spaced it. */
function samePrompt(a: string, b: string): boolean {
  const left = comparablePrompt(a).slice(0, 60);
  const right = comparablePrompt(b).slice(0, 60);
  if (left.length === 0 || right.length === 0) return false;
  if (left.length < SAME_PROMPT_PREFIX_MIN || right.length < SAME_PROMPT_PREFIX_MIN) {
    return comparablePrompt(a) === comparablePrompt(b);
  }
  return left.startsWith(right) || right.startsWith(left);
}

function messageTime(message: OmpTranscriptMessage, fallback: number): number {
  const at = message.at ? Date.parse(message.at) : NaN;
  return Number.isFinite(at) ? at : fallback;
}

/**
 * An Oh My Pi chat's prompts since the last read: the developer's submissions Maestro saw the keys
 * of (`developer`), and the user messages in its session file that were not among them
 * (`relayed`: typed in another window, before the app started, or passed on for the developer).
 * Maestro's own messages and agents' messages are left out; a submission whose text the keys could
 * not tell takes it from the session file. `first`: no earlier read, so only the latest
 * {@link PROMPT_TURNS_FIRST} session prompts.
 */
export function mergeOmpPrompts(
  typed: readonly { text: string | null; at: number }[],
  messages: readonly OmpTranscriptMessage[],
  memory: OmpPromptMemory,
  first: boolean
): SubmittedPrompt[] {
  const prompts: Array<{ text: string | null; by: SubmittedPrompt['by']; at: number }> = typed.map(
    (submission) => ({ text: submission.text, by: 'developer', at: submission.at })
  );
  const earlierTyped = memory.typed;
  memory.typed = [...earlierTyped, ...typed].slice(-OMP_TYPED_KEPT);

  let fresh = messages.filter(
    (message): message is Extract<OmpTranscriptMessage, { role: 'user' }> =>
      message.role === 'user' && (message.id === null || !memory.seen.has(message.id))
  );
  for (const message of fresh) if (message.id !== null) memory.seen.add(message.id);
  fresh = fresh.filter((message) => message.from === 'user');
  if (first) fresh = fresh.slice(-PROMPT_TURNS_FIRST);

  const now = Date.now();
  for (const message of fresh) {
    const at = messageTime(message, now);
    if (prompts.some((prompt) => prompt.text !== null && samePrompt(prompt.text, message.text))) {
      continue;
    }
    const unread = prompts.find(
      (prompt) =>
        prompt.by === 'developer' &&
        prompt.text === null &&
        Math.abs(prompt.at - at) <= OMP_SAME_PROMPT_MS
    );
    if (unread) {
      unread.text = message.text;
      continue;
    }
    const toldBefore = earlierTyped.some((submission) =>
      submission.text === null
        ? Math.abs(submission.at - at) <= OMP_SAME_PROMPT_MS
        : samePrompt(submission.text, message.text)
    );
    if (toldBefore) continue;
    prompts.push({ text: message.text, by: 'relayed', at });
  }
  return prompts
    .sort((a, b) => a.at - b.at)
    .map((prompt) => ({ text: prompt.text, by: prompt.by }));
}

/**
 * What every line of a message starts with in an Oh My Pi transcript. Plain ASCII: a line of
 * box-drawing characters alone is dropped as terminal art (`cleanTerminalOutput`).
 */
const OMP_QUOTE = '  | ';

/** An Oh My Pi session's messages as the lines `read_chat` numbers, oldest first. */
export function formatOmpTranscript(transcript: OmpSessionTranscript): string {
  const blocks = transcript.messages.map((message) => {
    const who =
      message.role === 'assistant'
        ? 'The agent'
        : startsWithConductorMark(message.text)
          ? 'Sent to the agent by you'
          : message.from === 'maestro'
            ? 'Sent to the agent by Maestro'
            : message.from === 'agent'
              ? 'Sent to the agent by another agent'
              : message.subAgent
                ? `Typed into its sub-agent "${message.subAgent}" (by the developer, or passed on for them)`
                : 'Sent to the agent (by the developer, or passed on for them)';
    // Every line of a message is quoted, so only the headers start a line: a message cannot
    // write a header of its own and pass for someone else's.
    const body = message.text
      .split('\n')
      .map((line) => `${OMP_QUOTE}${line}`)
      .join('\n');
    return `${who}${message.at ? ` at ${message.at}` : ''}:\n${body}`;
  });
  const head = transcript.truncated
    ? ['(From its Oh My Pi session file; earlier messages are not shown.)']
    : ['(From its Oh My Pi session file.)'];
  return [...head, ...blocks].join('\n\n');
}

/** Whether a chat is an Oh My Pi terminal agent whose session file is on this computer. */
function readsOmpSessionFile(entry: AgentTileEntry): boolean {
  return (
    entry.providerId === OMP_PROVIDER_ID &&
    entry.type !== 'acp' &&
    !getProjectSshConnectionId(entry.projectId)
  );
}

/**
 * The latest messages of an Oh My Pi chat's root session file; null when it is not a local Oh My
 * Pi terminal agent or nothing could be read. Other Oh My Pi chats of the task are excluded, so
 * finding the session by folder and start time never takes another chat's.
 */
async function readOmpSession(
  entry: AgentTileEntry,
  options: { since?: number; limit: number }
): Promise<OmpSessionTranscript | null> {
  if (!readsOmpSessionFile(entry)) return null;
  const conversations = conversationRegistry.get(entry.taskId)?.conversations;
  const data = conversations?.get(entry.conversationId)?.data;
  const cwd = getTaskStore(entry.projectId, entry.taskId)?.workspacePath ?? undefined;
  const exclude = [...(conversations?.values() ?? [])].flatMap((conversation) =>
    conversation.data.id !== entry.conversationId &&
    conversation.data.providerId === OMP_PROVIDER_ID &&
    conversation.data.sessionId
      ? [conversation.data.sessionId]
      : []
  );
  try {
    const client = await getOmpAccountsClient();
    const result = await client.sessionTranscript({
      ...(data?.sessionId ? { sessionId: data.sessionId } : {}),
      ...(cwd ? { cwd } : {}),
      ...(entry.createdAt ? { startedAt: entry.createdAt } : {}),
      ...(exclude.length > 0 ? { exclude: exclude.slice(0, 50) } : {}),
      ...(options.since !== undefined ? { since: new Date(options.since).toISOString() } : {}),
      limit: options.limit,
    });
    return result.sessionFile ? result : null;
  } catch (error) {
    log.warn('task conductor: Oh My Pi session file not read', {
      conversationId: entry.conversationId,
      error: errorMessage(error),
    });
    return null;
  }
}

function snapshotOf(entry: AgentTileEntry): AgentSnapshot {
  return {
    status: entry.status,
    report: entry.completionReport,
    notification: entry.notificationType,
    conductor: entry.conductor ?? null,
  };
}

function sameSnapshot(a: AgentSnapshot | null, b: AgentSnapshot | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.status === b.status &&
    a.report === b.report &&
    a.notification === b.notification &&
    a.conductor === b.conductor
  );
}

function heldWhile(hold: DeliveryHold): string {
  if (hold.reason === 'unsent-text')
    return "until the text in the agent's input is sent or cleared";
  return hold.reason === 'prompt'
    ? "until the agent's prompt is answered"
    : "while the developer types in the agent's terminal";
}

/** The name a chat goes by: its window title, as the task view shows it. */
export function chatName(entry: AgentTileEntry): string {
  return formatConversationTitleForDisplay(entry.providerId, entry.conversationTitle);
}

/**
 * A new chat's tab in the task view, behind the tab the developer is on: it is there to switch
 * to, and what they are looking at stays in front.
 */
export function addChatTab(projectId: string, taskId: string, conversationId: string): void {
  const layout = getTaskComposition(projectId, taskId)?.paneLayout;
  if (!layout) return;
  const pane = layout.focusedPane;
  const front = pane.activeTabId;
  layout.open('conversation', { conversationId }, { preview: false });
  if (front && pane.activeTabId !== front) pane.setActiveTab(front);
}

/**
 * A task's chats for its conductor, on the conductor's own agent IO: the same delivery lane,
 * session start and spawn path Maestro's conductor uses, so a prompt typed for the developer
 * behaves the same whoever sends it. Every action names its chat by conversation id.
 */
export function createTaskAgentPort(canvas: CanvasStore, taskId: string): TaskAgentPort {
  const entries = () => canvas.agentEntries.filter((entry) => entry.taskId === taskId);
  const find = (chatId: string) => {
    const entry = entryForConversation(canvas, chatId);
    return entry?.taskId === taskId ? entry : undefined;
  };
  /** Per Oh My Pi chat, what its prompt reads remembered. */
  const ompPrompts = new Map<string, OmpPromptMemory>();
  const need = (chatId: string): AgentTileEntry => {
    const entry = find(chatId);
    if (!entry) throw new Error('This chat is not loaded, so its agent cannot be reached.');
    return entry;
  };

  /**
   * The conversation's provider, recorded accounts and session, as the accounts slice reads them.
   */
  const conversationOf = (entry: AgentTileEntry) => {
    const data = conversationRegistry
      .get(entry.taskId)
      ?.conversations.get(entry.conversationId)?.data;
    return {
      conversationId: entry.conversationId,
      providerId: entry.providerId,
      ...(data?.claudeAccountId ? { claudeAccountId: data.claudeAccountId } : {}),
      ...(data?.codexAccountId ? { codexAccountId: data.codexAccountId } : {}),
      ...(data?.ompAccountId ? { ompAccountId: data.ompAccountId } : {}),
      ...(data?.sessionId ? { sessionId: data.sessionId } : {}),
      ...(data?.model ? { model: data.model } : {}),
    };
  };
  const control = (entry: AgentTileEntry): SessionControlDeps => {
    const chatId = entry.conversationId;
    return {
      kind: entry.type,
      agentLabel: spokenProviderLabel(entry.providerId),
      running: () => find(chatId)?.sessionActive ?? false,
      stop: () => stopAgentSession(entry),
      stopped: async () => {
        // The session list follows the host by subscription, a moment behind the stop itself.
        const deadline = Date.now() + STOP_WAIT_MS;
        while (find(chatId)?.sessionActive) {
          if (Date.now() >= deadline) return false;
          await new Promise((resolve) => setTimeout(resolve, STOP_POLL_MS));
        }
        return true;
      },
      start: () => startAgentSession(entry.projectId, entry.taskId, chatId),
      deliver: async (prompt) => {
        if (entry.type !== 'acp') return deliverPromptWhenReady(canvas, chatId, prompt);
        await sendToAgent(find(chatId) ?? entry, prompt, true);
        return true;
      },
      // The accounts of the agent's own provider: Claude accounts, or ChatGPT accounts for Codex
      // and Oh My Pi.
      currentAccount: () => getConversationAccount(conversationOf(entry)),
      resolveAccount: (reference) =>
        resolveAccountChoice(accountsProviderOf(entry.providerId) ?? 'claude', reference),
      limitRefusal: (account) =>
        moveLimitRefusal(accountsProviderOf(entry.providerId) ?? 'claude', account, Date.now()),
      move: async (accountId, followUpPrompt) => {
        const move = {
          conversationId: chatId,
          accountId,
          ...(followUpPrompt ? { followUpPrompt } : {}),
        };
        return accountsProvider(accountsProviderOf(entry.providerId) ?? 'claude').move(move);
      },
      describeMoveError: (error, target, previous) =>
        describeAccountMoveError(
          error,
          { target, previous },
          accountsProviderOf(entry.providerId) ?? 'claude'
        ),
    };
  };

  return {
    chats(): ChatInfo[] {
      return entries().map((entry) => ({
        id: entry.conversationId,
        name: chatName(entry),
        providerId: entry.providerId,
        providerLabel: spokenProviderLabel(entry.providerId),
        status: entry.status,
        running: entry.type === 'acp' || entry.sessionActive,
      }));
    },

    snapshot(chatId) {
      const entry = find(chatId);
      return entry ? snapshotOf(entry) : null;
    },

    watch(onChange) {
      // The canvas entries follow the live conversation stores, and survive a task being reloaded.
      let previous = new Map(entries().map((entry) => [entry.conversationId, snapshotOf(entry)]));
      return reaction(
        () => new Map(entries().map((entry) => [entry.conversationId, snapshotOf(entry)])),
        (next) => {
          const before = previous;
          previous = next;
          for (const [chatId, snapshot] of next) {
            if (!sameSnapshot(before.get(chatId) ?? null, snapshot)) onChange(chatId, snapshot);
          }
          for (const chatId of before.keys()) if (!next.has(chatId)) onChange(chatId, null);
        }
      );
    },

    facts() {
      const [first] = entries();
      return {
        taskName: first?.taskName ?? 'unknown',
        projectName: first?.projectName ?? 'unknown',
        taskNamePlaceholder: first ? isGeneratedTaskName(first.taskName) : false,
      };
    },

    async renameTask(wanted) {
      const [first] = entries();
      const task = first ? getTaskStore(first.projectId, taskId) : undefined;
      if (!first || !task || task.state === 'unregistered') {
        throw new Error('The task is not loaded, so it cannot be renamed.');
      }
      const name = cleanTaskName(wanted);
      if (!name) throw new Error('That name has nothing left once quotes and symbols are removed.');
      if (name === task.data.name) return `The task is already named "${name}".`;
      const key = taskNameCollisionKey(name);
      const clash = [...(getTaskManagerStore(first.projectId)?.tasks.values() ?? [])].some(
        (other) =>
          other.state !== 'unregistered' &&
          other.data.id !== taskId &&
          taskNameCollisionKey(other.data.name) === key
      );
      if (clash) {
        throw new Error(`Another task in this project is already named "${name}": pick another.`);
      }
      const result = await task.rename(name);
      if (!result.success) throw new Error('The task was not found, so it was not renamed.');
      return `Named the task "${name}".`;
    },

    async readOutput(chatId, lines) {
      const output = await readAgentOutput(need(chatId), lines);
      // `readAgentOutput` answers with a parenthesized note when it has no output to give.
      return NO_OUTPUT_NOTE.test(output.trim()) ? '' : output;
    },

    async readTranscript(chatId) {
      const entry = need(chatId);
      // An Oh My Pi agent's session file holds its whole conversation, which its terminal often
      // does not: its latest messages, else the terminal as for any agent.
      const omp = await readOmpSession(entry, { limit: OMP_TRANSCRIPT_MESSAGES });
      if (omp && omp.messages.length > 0) return formatOmpTranscript(omp);
      // Every line there is: the whole chat transcript, or all of the terminal's scrollback.
      const output = await readAgentOutput(entry, Number.MAX_SAFE_INTEGER);
      return NO_OUTPUT_NOTE.test(output.trim()) ? '' : output;
    },

    async finishedReport(chatId): Promise<CompletionReport | null> {
      const entry = find(chatId);
      if (!entry) return null;
      if (entry.completionReport) return entry.completionReport;
      return entry.type === 'acp'
        ? buildCompletionReport(await readFinalChatReply(entry).catch(() => null))
        : terminalTailReport(await readFinishedTerminal(entry).catch(() => null));
    },

    async send(chatId, message, onLateFailure, images) {
      const entry = need(chatId);
      // A send held for the developer's typing can wait minutes: the turn does not wait with it.
      let onHold: (hold: DeliveryHold) => void = () => {};
      const heldNow = new Promise<DeliveryHold>((resolve) => (onHold = resolve));
      const options = {
        onHold: (hold: DeliveryHold) => onHold(hold),
        ...(images && images.length > 0 ? { images } : {}),
      };
      // The session list can call a live agent stopped; its host knows, so ask it before starting.
      const sending =
        entry.type === 'acp' || entry.sessionActive
          ? sendToAgent(entry, message, true, options).then(() => true)
          : sendToLiveSession(entry, message, true, options);
      const first = await Promise.race([sending, heldNow]);
      if (typeof first === 'object') {
        void sending.then(
          (typed) => {
            if (!typed) onLateFailure('The agent did not get the prompt: it is not running.');
          },
          (error: unknown) =>
            onLateFailure(`The agent did not get the prompt: ${errorMessage(error)}`)
        );
        return `Held ${heldWhile(first)}; it is typed once that clears. The thread shows the developer if it cannot be delivered.`;
      }
      if (first) return 'Sent to the agent.';
      const started = await startAgentSession(entry.projectId, entry.taskId, chatId);
      if (!started) throw new Error('The agent was not running and could not be started.');
      const delivered = await deliverPromptWhenReady(
        canvas,
        chatId,
        message,
        true,
        images && images.length > 0 ? { images } : {}
      );
      if (!delivered) throw new Error('The agent was started, but it did not take the prompt.');
      return 'The agent was not running: it was started, then sent the prompt.';
    },

    async interrupt(chatId) {
      const entry = need(chatId);
      if (entry.type !== 'acp' && !entry.sessionActive) {
        return 'The agent is not running, so there is nothing to interrupt.';
      }
      await interruptAgent(entry);
      return 'Interrupted the agent.';
    },

    async answerPrompt(chatId, decision, held) {
      const entry = need(chatId);
      // Answering presses a key in the terminal: only when a permission prompt is what it shows.
      // One main holds for this conductor is on screen though its state says nothing of it yet.
      // Codex draws its dialog only after the hook returns: until then a key would miss it.
      const notDrawn = held && (await codexApprovalShown(entry)) === false;
      if ((!held && !showsPermissionPrompt(snapshotOf(entry))) || notDrawn) {
        throw new Error(
          "Maestro can't see a permission prompt on this agent's screen right now (it may not be drawn yet), so nothing was pressed. This does not mean anyone answered it."
        );
      }
      await answerPermission(entry, decision);
      return decision === 'allow'
        ? 'Allowed the permission prompt.'
        : 'Denied the permission prompt.';
    },

    promptOnScreen(chatId) {
      return codexApprovalShown(need(chatId));
    },

    async startChat(input: StartChatInput, onLateFailure) {
      const [first] = entries();
      if (!first) throw new Error('This task has no chat loaded, so no chat can be added to it.');
      const installed = await installedProviders().catch(() => []);
      // Detection that found nothing failed; the reference is then resolved among all providers.
      const match = installed.length > 0 ? matchInstalledProvider(input.provider, installed) : null;
      if (installed.length > 0 && !match) {
        throw new Error(
          `Provider "${input.provider}" is not installed. Installed: ${installed.map((provider) => provider.id).join(', ')}.`
        );
      }
      const providerId = match?.id ?? (await resolveProviderId(input.provider));
      // An account of the new agent's own provider: Claude, or ChatGPT for Codex and Oh My Pi.
      let accountIds: AccountIdFields = {};
      if (input.account) {
        const accounts = accountsProviderOf(providerId);
        if (!accounts) {
          throw new Error(
            `Only Claude Code, Codex and Oh My Pi agents run on an account, and "${providerId}" is none of them. Leave account out.`
          );
        }
        const choice = resolveAccountChoice(accounts, input.account);
        if (!choice.ok) throw new Error(choice.message);
        accountIds = accountIdFields(accounts, choice.account.id);
      }
      const result = await addAgentChat({
        projectId: first.projectId,
        taskId,
        providerId,
        prompt: input.prompt,
        ...(input.name ? { title: input.name } : {}),
        ...accountIds,
      });
      addChatTab(first.projectId, taskId, result.conversationId);
      const label = spokenProviderLabel(result.providerId);
      const failed = (why: string) => {
        log.warn('task conductor: started chat did not come up', {
          conversationId: result.conversationId,
        });
        onLateFailure(`The ${label} chat "${result.title}" ${why}`);
      };
      if (result.promptDeferred) {
        // Its provider takes no prompt at start: the brief is typed in once the agent is up.
        void startAgentSession(first.projectId, taskId, result.conversationId)
          .then(async (started) => {
            if (!started) return failed('did not start. Open its tab to see why.');
            const delivered = await deliverPromptWhenReady(
              canvas,
              result.conversationId,
              input.prompt
            );
            if (!delivered) failed('started, but did not take its prompt.');
          })
          .catch((error: unknown) => failed(`could not be started: ${errorMessage(error)}`));
      }
      return {
        chatId: result.conversationId,
        name: result.title,
        result: `Started the chat "${result.title}" in this task with a ${label} agent; it is starting with the prompt. Its events reach you like the other chats'. The thread shows the developer if it does not come up.`,
      };
    },

    restart(chatId, input, onLateFailure) {
      return restartChatAgent(control(need(chatId)), input, onLateFailure);
    },

    stop(chatId) {
      return stopChatAgent(control(need(chatId)));
    },

    listAccounts(chatId) {
      return describeAccountsForChat(conversationOf(need(chatId)), Date.now());
    },

    diagnose(chatId) {
      const entry = need(chatId);
      return describeConversationDiagnostics(conversationOf(entry), chatName(entry), Date.now());
    },

    chatDeleted(chatId) {
      // The task's chats are still loaded but this one is gone from them: deleted or moved.
      const manager = conversationRegistry.get(taskId);
      return manager !== undefined && !manager.conversations.has(chatId);
    },

    async receivedPrompts(chatId, cursor) {
      const entry = need(chatId);
      if (entry.type === 'acp') return chatAgentPrompts(chatId, cursor);
      // A terminal agent: what the developer submitted with their own keys in this window. The
      // conductor's and Maestro's sends never go through the keys, so these are the developer's.
      const now = Date.now();
      const submitted = developerSubmissionsSince(chatId, cursor ?? 0).filter(
        (submission) => submission.at <= now
      );
      if (readsOmpSessionFile(entry)) {
        // Oh My Pi records every prompt in its session file, whoever typed it and wherever: what
        // the keys here did not show is added from there.
        let memory = ompPrompts.get(chatId);
        if (!memory) ompPrompts.set(chatId, (memory = newOmpPromptMemory()));
        const session = await readOmpSession(entry, {
          ...(cursor !== null ? { since: cursor - OMP_PROMPT_GRACE_MS } : {}),
          limit: OMP_PROMPT_MESSAGES,
        });
        return {
          prompts: mergeOmpPrompts(submitted, session?.messages ?? [], memory, cursor === null),
          cursor: now,
        };
      }
      return {
        prompts: submitted.map((submission) => ({ text: submission.text, by: 'developer' })),
        cursor: now,
      };
    },

    async recentActions(chatId) {
      const entry = find(chatId);
      if (!entry) return [];
      if (entry.type !== 'acp') {
        const screen = await readAgentOutput(entry, OBSERVE_TERMINAL_LINES);
        return NO_OUTPUT_NOTE.test(screen.trim()) ? [] : actionsFromTerminal(screen);
      }
      const client = await getConversationsClient();
      const result = await client.acp.loadHistory({ conversationId: chatId, limit: 1 });
      if (!result.success || result.data.unavailable) return [];
      return result.data.turns.flatMap((turn) => actionsFromTranscript(turn.items, turn.id));
    },

    taskFolder() {
      const [first] = entries();
      return first ? (getTaskStore(first.projectId, taskId)?.workspacePath ?? null) : null;
    },

    listChats() {
      return formatChatList(
        entries().map((entry) => ({
          title: chatName(entry),
          provider: spokenProviderLabel(entry.providerId),
          status: entry.status,
          running: entry.type === 'acp' || entry.sessionActive,
          report: entry.completionReport?.text ?? null,
        }))
      );
    },
  };
}
