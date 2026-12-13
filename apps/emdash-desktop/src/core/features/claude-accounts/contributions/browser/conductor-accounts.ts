import type {
  MoveClaudeAccountError,
  MoveCodexAccountError,
} from '@core/features/conversations/api/claude-account-move';
import { getCodexAccountsClient } from '../../api/browser/codex-client';
import type { ClaudeAccount } from '../../api/types';
import type { ConversationAccountFields } from '../../browser/account-model';
import {
  CLAUDE_ACCOUNTS_UI_COPY,
  CODEX_ACCOUNTS_UI_COPY,
  type AccountsUiCopy,
} from '../../browser/accounts-ui-copy';
import type { ClaudeAccountsStore } from '../../browser/claude-accounts-store';
import {
  accountChoice,
  claudeAccountContextLines,
  claudeAccountListLines,
  accountDiagnosticsLines,
  codexDiagnosticsLines,
  fenceDiagnostics,
  type AccountChoice,
} from '../../browser/conductor-accounts';
import {
  conversationAccountId,
  moveClaudeAccountErrorCopy,
} from '../../browser/conversation-move-model';
import { getClaudeAccountsStore } from './app-stores';
import { getCodexAccountsStore } from './codex-app-stores';

/**
 * The conductor's view of the connected accounts of each provider that has them (Claude accounts
 * for Claude Code, ChatGPT accounts for Codex): the context lines with each account's usage, the
 * account a name it passes to spawn_agent means, and an agent's diagnostics.
 */

/** A provider whose agents run on accounts. */
export type AccountsProviderId = 'claude' | 'codex';

function copyFor(providerId: AccountsProviderId): AccountsUiCopy {
  return providerId === 'codex' ? CODEX_ACCOUNTS_UI_COPY : CLAUDE_ACCOUNTS_UI_COPY;
}

function storeFor(providerId: AccountsProviderId): ClaudeAccountsStore {
  return providerId === 'codex' ? getCodexAccountsStore() : getClaudeAccountsStore();
}

/** The accounts provider of an agent provider, or null when its agents run on no account. */
export function accountsProviderOf(providerId: string): AccountsProviderId | null {
  return providerId === 'claude' || providerId === 'codex' ? providerId : null;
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

type ChatConversation = ConversationAccountFields;

/**
 * The account a conversation's agent runs on, by its provider (Claude or Codex), or null when it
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
  error: MoveClaudeAccountError | MoveCodexAccountError,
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

/** How long the Codex diagnostics may take: main asks the Codex CLI, which has 10 s per call. */
const CODEX_DIAGNOSE_TIMEOUT_MS = 30_000;

/**
 * An agent's diagnostics as a tool result, fenced as data. For Codex, main reads the account,
 * its limits, the session's rollout and Codex's log (`codexAccounts.diagnose`). For Claude Code,
 * what the renderer already holds: the account, its usage and the session id. Never throws: a
 * failure is reported inside the result, with what the renderer knows.
 */
export async function describeConversationDiagnostics(
  conversation: DiagnosedConversation,
  agentName: string,
  now: number
): Promise<string> {
  const providerId = accountsProviderOf(conversation.providerId);
  if (providerId === 'codex') {
    try {
      const client = await getCodexAccountsClient();
      const diagnostics = await client.diagnose(
        { conversationId: conversation.conversationId },
        { timeoutMs: CODEX_DIAGNOSE_TIMEOUT_MS }
      );
      return fenceDiagnostics(agentName, 'Codex', codexDiagnosticsLines(diagnostics, now));
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      return fenceDiagnostics(agentName, 'Codex', [
        `Maestro could not read the Codex diagnostics: ${why.replace(/\s+/g, ' ').slice(0, 300)}`,
        ...rendererDiagnosticsLines(conversation, 'codex', now),
      ]);
    }
  }
  if (providerId === 'claude') {
    return fenceDiagnostics(
      agentName,
      'Claude Code',
      rendererDiagnosticsLines(conversation, 'claude', now)
    );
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
