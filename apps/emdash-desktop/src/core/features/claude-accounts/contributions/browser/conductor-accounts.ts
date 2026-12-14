import type { MoveClaudeAccountError } from '@core/features/conversations/api/claude-account-move';
import type { ClaudeAccount, ClaudeAccountUsage } from '../../api/types';
import type { ConversationAccountFields } from '../../browser/account-model';
import type { AccountsUiCopy } from '../../browser/accounts-ui-copy';
import type { ClaudeAccountsStore } from '../../browser/claude-accounts-store';
import {
  accountChoice,
  claudeAccountContextLines,
  claudeAccountListLines,
  accountDiagnosticsLines,
  fenceDiagnostics,
  type AccountChoice,
} from '../../browser/conductor-accounts';
import {
  conversationAccountId,
  moveClaudeAccountErrorCopy,
} from '../../browser/conversation-move-model';
import { formatResetsIn, formatUsagePercent } from '../../browser/usage-model';
import {
  accountsProvider,
  accountsProviderOf,
  type AccountsProviderId,
  type AnyMoveAccountError,
} from './accounts-providers';

/**
 * The conductor's view of the connected accounts of each provider that has them (Claude accounts
 * for Claude Code, ChatGPT accounts for Codex and Oh My Pi): the context lines with each account's
 * usage, the account a name it passes to spawn_agent means, and an agent's diagnostics.
 */

function copyFor(providerId: AccountsProviderId): AccountsUiCopy {
  return accountsProvider(providerId).copy;
}

function storeFor(providerId: AccountsProviderId): ClaudeAccountsStore {
  return accountsProvider(providerId).getStore();
}

/**
 * Lines for the conductor's per-turn context; empty with a single account. Uses the usage the
 * store already holds and asks for newer figures in the background, so a turn never waits.
 */
export function getClaudeAccountContextLines(now: number): string[] {
  return accountContextLines('claude', now);
}

/** The same for the ChatGPT accounts a new Codex agent can run on. */
export function getCodexAccountContextLines(now: number): string[] {
  return accountContextLines('codex', now);
}

/** The same for the ChatGPT accounts a new Oh My Pi agent can prefer. */
export function getOmpAccountContextLines(now: number): string[] {
  return accountContextLines('oh-my-pi', now);
}

function accountContextLines(providerId: AccountsProviderId, now: number): string[] {
  try {
    const store = storeFor(providerId);
    if (store.hasMultipleAccounts) store.refreshUsageIfStale();
    return claudeAccountContextLines(store.state, store.usage, now, copyFor(providerId));
  } catch {
    // The store is not up (early startup, or a test without app stores): say nothing.
    return [];
  }
}

export type ClaudeAccountChoice = AccountChoice;

/** The signed-in account of a provider a reference means, or why none can be used. */
export function resolveAccountChoice(
  providerId: AccountsProviderId,
  reference: string
): AccountChoice {
  const store = storeFor(providerId);
  return accountChoice(store.state, store.usage, reference, copyFor(providerId));
}

/** The signed-in Claude account a reference from the conductor means, or why none can be used. */
export function resolveClaudeAccountChoice(reference: string): ClaudeAccountChoice {
  return resolveAccountChoice('claude', reference);
}

/** The signed-in ChatGPT account a reference from the conductor means, or why none can be used. */
export function resolveCodexAccountChoice(reference: string): AccountChoice {
  return resolveAccountChoice('codex', reference);
}

/** A usage window this full leaves no room for a chat moved onto the account. */
export const MOVE_BLOCK_PERCENT = 98;

/**
 * Why a chat may not be moved onto an account for its usage: one of its windows (5-hour or
 * weekly) is at or past MOVE_BLOCK_PERCENT and has not reset yet. Null when it has room, and
 * when usage is unknown (a move is then allowed).
 */
export function accountLimitRefusal(
  label: string,
  usage: ClaudeAccountUsage | undefined,
  now: number
): string | null {
  const snapshot = usage?.snapshot;
  if (!snapshot) return null;
  const full = [
    { name: '5-hour', window: snapshot.fiveHour },
    { name: 'weekly', window: snapshot.sevenDay },
  ]
    .flatMap(({ name, window }) => {
      if (!window || window.usedPercent < MOVE_BLOCK_PERCENT) return [];
      // A window whose reset has passed is a new, empty one by now.
      const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
      // Old figures with no reset time may describe a window long over: as good as unknown.
      if (Number.isNaN(resetsAt)) return usage?.status === 'stale' ? [] : [{ name, window }];
      return resetsAt > now ? [{ name, window }] : [];
    })
    // The fullest window is the one to name.
    .sort((a, b) => b.window.usedPercent - a.window.usedPercent)[0];
  if (!full) return null;
  const resets = formatResetsIn(full.window.resetsAt, now);
  return `${label} is at ${formatUsagePercent(full.window.usedPercent)} of its ${full.name} limit${resets ? ` (${resets})` : ''}: pick another account or ask the developer.`;
}

/**
 * {@link accountLimitRefusal} for an account of a provider, from the usage its store holds (the
 * figures list_accounts shows); asks for newer figures in the background. Null when the store
 * is not up.
 */
export function moveLimitRefusal(
  providerId: AccountsProviderId,
  account: { id: string; label: string },
  now: number
): string | null {
  let usage: ClaudeAccountUsage | undefined;
  try {
    const store = storeFor(providerId);
    store.refreshUsageIfStale();
    usage = store.usage.get(account.id);
  } catch {
    return null;
  }
  return accountLimitRefusal(account.label, usage, now);
}

type ChatConversation = ConversationAccountFields;

/**
 * The account a conversation's agent runs on (for Oh My Pi, prefers), by its provider, or null when it
 * runs on none (another agent) or the accounts are not loaded.
 */
export function getConversationAccount(conversation: ChatConversation): ClaudeAccount | null {
  const providerId = accountsProviderOf(conversation.providerId);
  if (!providerId) return null;
  const store = storeFor(providerId);
  const state = store.state;
  if (!state) return null;
  return store.account(conversationAccountId(state, conversation, copyFor(providerId))) ?? null;
}

/** The Claude account a conversation's agent runs on; null for another agent. */
export function getConversationClaudeAccount(conversation: ChatConversation): ClaudeAccount | null {
  return conversation.providerId === 'claude' ? getConversationAccount(conversation) : null;
}

/**
 * The accounts of the chat's provider with their usage, for a chat's conductor, marking the one
 * its agent runs on: ChatGPT accounts for a Codex chat, Claude accounts otherwise. Uses the usage
 * the store already holds and asks for newer figures in the background.
 */
export function describeAccountsForChat(conversation: ChatConversation, now: number): string {
  const providerId = accountsProviderOf(conversation.providerId) ?? 'claude';
  const store = storeFor(providerId);
  store.refreshUsageIfStale();
  const current = getConversationAccount(conversation);
  return claudeAccountListLines(
    store.state,
    store.usage,
    now,
    current?.id ?? null,
    copyFor(providerId)
  ).join('\n');
}

/** The Claude accounts for a chat's conductor (see `describeAccountsForChat`). */
export function describeClaudeAccountsForChat(conversation: ChatConversation, now: number): string {
  return describeAccountsForChat(
    conversation.providerId === 'claude' ? conversation : { providerId: conversation.providerId },
    now
  );
}

/** Why a move to another account failed, in a sentence or two, as the move menu words it. */
export function describeAccountMoveError(
  error: AnyMoveAccountError,
  accounts: { target: string; previous: string },
  providerId: AccountsProviderId = 'claude'
): string {
  const copy = moveClaudeAccountErrorCopy(error, accounts, copyFor(providerId));
  return copy.description ? `${copy.title}. ${copy.description}` : `${copy.title}.`;
}

/** Why a move to another Claude account failed (see `describeAccountMoveError`). */
export function describeClaudeAccountMoveError(
  error: MoveClaudeAccountError,
  accounts: { target: string; previous: string }
): string {
  return describeAccountMoveError(error, accounts, 'claude');
}

/** What diagnostics need to know of a conversation, from the renderer's conversation store. */
export type DiagnosedConversation = ConversationAccountFields & {
  conversationId: string;
  sessionId?: string;
  model?: string;
};

/**
 * An agent's diagnostics as a tool result, fenced as data. For Codex and Oh My Pi, main reads the
 * account, its limits and the session's own records (`codexAccounts.diagnose`,
 * `ompAccounts.diagnose`). For Claude Code, what the renderer already holds: the account, its
 * usage and the session id. Never throws: a failure is reported inside the result, with what the
 * renderer knows.
 */
export async function describeConversationDiagnostics(
  conversation: DiagnosedConversation,
  agentName: string,
  now: number
): Promise<string> {
  const providerId = accountsProviderOf(conversation.providerId);
  if (providerId) {
    const provider = accountsProvider(providerId);
    const label = provider.serviceLabel;
    if (!provider.diagnose) {
      return fenceDiagnostics(
        agentName,
        label,
        rendererDiagnosticsLines(conversation, providerId, now)
      );
    }
    try {
      return fenceDiagnostics(
        agentName,
        label,
        await provider.diagnose(conversation.conversationId, now)
      );
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      return fenceDiagnostics(agentName, label, [
        `Maestro could not read the ${label} diagnostics: ${why.replace(/\s+/g, ' ').slice(0, 300)}`,
        ...rendererDiagnosticsLines(conversation, providerId, now),
      ]);
    }
  }
  return fenceDiagnostics(agentName, conversation.providerId, [
    `This agent runs on no Maestro account (${conversation.providerId}).`,
    `Session: ${conversation.sessionId ? `id ${conversation.sessionId}` : 'none recorded yet'}${conversation.model ? `, model ${conversation.model}` : ''}.`,
    "Maestro keeps no turn errors or CLI logs for this agent: read_agent shows the agent's own output.",
  ]);
}

/** The account, its usage and the session, from the store the renderer already holds. */
function rendererDiagnosticsLines(
  conversation: DiagnosedConversation,
  providerId: AccountsProviderId,
  now: number
): string[] {
  let account: ClaudeAccount | null = null;
  let store: ClaudeAccountsStore | null = null;
  try {
    store = storeFor(providerId);
    store.refreshUsageIfStale();
    account = getConversationAccount(conversation);
  } catch {
    // The store is not up: the account is reported unknown.
  }
  return accountDiagnosticsLines(
    {
      account,
      usage: account ? store?.usage.get(account.id) : undefined,
      sessionId: conversation.sessionId ?? null,
      model: conversation.model ?? null,
    },
    now,
    copyFor(providerId)
  );
}
