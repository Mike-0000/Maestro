import { getConversationsClient } from '@core/features/conversations/api/browser/client';
import type {
  MoveClaudeAccountError,
  MoveClaudeAccountInput,
  MoveClaudeAccountResult,
  MoveCodexAccountError,
  MoveOmpAccountError,
} from '@core/features/conversations/api/claude-account-move';
import { getCodexAccountsClient } from '../../api/browser/codex-client';
import { getOmpAccountsClient } from '../../api/browser/omp-client';
import {
  conversationAccountLabel,
  type ConversationAccountFields,
} from '../../browser/account-model';
import {
  CLAUDE_ACCOUNTS_UI_COPY,
  CODEX_ACCOUNTS_UI_COPY,
  OMP_ACCOUNTS_UI_COPY,
  type AccountsUiCopy,
} from '../../browser/accounts-ui-copy';
import type { ClaudeAccountsStore } from '../../browser/claude-accounts-store';
import { codexDiagnosticsLines, ompDiagnosticsLines } from '../../browser/conductor-accounts';
import { getClaudeAccountsStore } from './app-stores';
import { getCodexAccountsStore } from './codex-app-stores';
import { getOmpAccountsStore } from './omp-app-stores';

/**
 * The providers whose agents run on accounts, in one place: Claude Code on Claude accounts, Codex
 * and Oh My Pi on ChatGPT accounts. The conductor and the account helpers look a provider up here
 * instead of branching on its id.
 */

/** A provider whose agents run on accounts. */
export type AccountsProviderId = 'claude' | 'codex' | 'oh-my-pi';

/** Why a move to another account failed, for any provider. */
export type AnyMoveAccountError =
  | MoveClaudeAccountError
  | MoveCodexAccountError
  | MoveOmpAccountError;

export type AccountMoveOutcome =
  | { success: true; data: MoveClaudeAccountResult }
  | { success: false; error: AnyMoveAccountError };

/** Where a conversation or task records its account, by provider. */
export type AccountIdFields = Partial<Record<AccountsUiCopy['accountField'], string>>;

/** How long main may take to diagnose: it asks the provider's CLI, which has 10 to 20 s a call. */
const DIAGNOSE_TIMEOUT_MS = 30_000;

export type AccountsProvider = {
  id: AccountsProviderId;
  copy: AccountsUiCopy;
  getStore(): ClaudeAccountsStore;
  /** Where a conversation records the account: `claudeAccountId`, `codexAccountId`, ... */
  accountField: AccountsUiCopy['accountField'];
  /** What diagnostics call the agent: `Claude Code`, `Codex`, `Oh My Pi`. */
  serviceLabel: AccountsUiCopy['providerName'];
  /** Maestro's own move of a conversation to another account of this provider. */
  move(input: MoveClaudeAccountInput): Promise<AccountMoveOutcome>;
  /**
   * Main's diagnostics of one conversation, as lines. Absent: the renderer's own knowledge is
   * all there is (Claude Code).
   */
  diagnose?(conversationId: string, now: number): Promise<string[]>;
};

const ACCOUNTS_PROVIDERS: Record<AccountsProviderId, AccountsProvider> = {
  claude: {
    id: 'claude',
    copy: CLAUDE_ACCOUNTS_UI_COPY,
    getStore: getClaudeAccountsStore,
    accountField: 'claudeAccountId',
    serviceLabel: 'Claude Code',
    move: async (input) =>
      (await getConversationsClient()).moveClaudeAccount(input, { timeoutMs: 0 }),
  },
  codex: {
    id: 'codex',
    copy: CODEX_ACCOUNTS_UI_COPY,
    getStore: getCodexAccountsStore,
    accountField: 'codexAccountId',
    serviceLabel: 'Codex',
    move: async (input) =>
      (await getConversationsClient()).moveCodexAccount(input, { timeoutMs: 0 }),
    diagnose: async (conversationId, now) => {
      const client = await getCodexAccountsClient();
      const diagnostics = await client.diagnose(
        { conversationId },
        { timeoutMs: DIAGNOSE_TIMEOUT_MS }
      );
      return codexDiagnosticsLines(diagnostics, now);
    },
  },
  'oh-my-pi': {
    id: 'oh-my-pi',
    copy: OMP_ACCOUNTS_UI_COPY,
    getStore: getOmpAccountsStore,
    accountField: 'ompAccountId',
    serviceLabel: 'Oh My Pi',
    move: async (input) => (await getConversationsClient()).moveOmpAccount(input, { timeoutMs: 0 }),
    diagnose: async (conversationId, now) => {
      const client = await getOmpAccountsClient();
      const diagnostics = await client.diagnose(
        { conversationId },
        { timeoutMs: DIAGNOSE_TIMEOUT_MS }
      );
      return ompDiagnosticsLines(diagnostics, now);
    },
  },
};

/** The accounts provider of an agent provider, or null when its agents run on no account. */
export function accountsProviderOf(providerId: string): AccountsProviderId | null {
  return Object.hasOwn(ACCOUNTS_PROVIDERS, providerId) ? (providerId as AccountsProviderId) : null;
}

/** A provider's entry in the registry. */
export function accountsProvider(providerId: AccountsProviderId): AccountsProvider {
  return ACCOUNTS_PROVIDERS[providerId];
}

/** Every provider whose agents run on accounts, Claude first. */
export function accountsProviders(): AccountsProvider[] {
  return Object.values(ACCOUNTS_PROVIDERS);
}

/** The field that records `accountId` for an agent of this provider (`{ codexAccountId }`). */
export function accountIdFields(
  providerId: AccountsProviderId,
  accountId: string
): AccountIdFields {
  return { [ACCOUNTS_PROVIDERS[providerId].accountField]: accountId };
}

/** The recorded account fields of a conversation's data, only those that are set. */
export function recordedAccountFields(data: AccountIdFields | null | undefined): AccountIdFields {
  const fields: AccountIdFields = {};
  for (const provider of accountsProviders()) {
    const value = data?.[provider.accountField];
    if (value) fields[provider.accountField] = value;
  }
  return fields;
}

/** The list the conductor's tool descriptions and errors give: `"claude" (a Claude account), ...` */
export function accountsProvidersPhrase(): string {
  const parts = accountsProviders().map(
    (provider) =>
      `"${provider.id}" (a ${provider.copy.serviceName} account${provider.id === 'oh-my-pi' ? ' through Oh My Pi' : ''})`
  );
  return parts.length > 1
    ? `${parts.slice(0, -1).join(', ')} or ${parts[parts.length - 1]}`
    : (parts[0] ?? '');
}

/**
 * The account an existing conversation runs on (for Oh My Pi, prefers), by name, with the service
 * it belongs to, or null when there is nothing worth showing: an agent without accounts, or only
 * one account. Reads the accounts store, so call it from an observer component.
 */
export function getConversationAccountLabel(
  conversation: ConversationAccountFields
): { label: string; serviceName: AccountsUiCopy['serviceName'] } | null {
  const providerId = accountsProviderOf(conversation.providerId);
  if (!providerId) return null;
  const provider = ACCOUNTS_PROVIDERS[providerId];
  const label = conversationAccountLabel(provider.getStore().state, conversation, provider.copy);
  return label ? { label, serviceName: provider.copy.serviceName } : null;
}
