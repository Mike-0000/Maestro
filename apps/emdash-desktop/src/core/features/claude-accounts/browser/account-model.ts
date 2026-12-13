import {
  MAX_CLAUDE_ACCOUNT_LABEL_LENGTH,
  PRIMARY_CLAUDE_ACCOUNT_ID,
  type ClaudeAccount,
  type ClaudeAccountsError,
  type ClaudeAccountsState,
  type ClaudeAccountUsage,
} from '../api/types';
import { CLAUDE_ACCOUNTS_UI_COPY, type AccountsUiCopy } from './accounts-ui-copy';

/** The provider Claude accounts belong to. */
export const CLAUDE_PROVIDER_ID = 'claude';

/** The sign-in method the Claude Code CLI offers for a subscription. */
export const CLAUDE_LOGIN_METHOD_ID = 'claude-login';

/** Readable copy for every way an account change can fail. */
export function claudeAccountsErrorMessage(
  error: ClaudeAccountsError,
  copy: Pick<AccountsUiCopy, 'providerName'> = CLAUDE_ACCOUNTS_UI_COPY
): string {
  switch (error.type) {
    case 'not-found':
      return 'That account no longer exists.';
    case 'primary-immutable':
      return "The primary account can't be renamed or removed.";
    case 'invalid-label':
      return `Give the account a name of up to ${MAX_CLAUDE_ACCOUNT_LABEL_LENGTH} characters.`;
    case 'cli-unavailable':
      return `${copy.providerName} didn't answer. Check that it is installed, then try again.`;
    case 'folder-failed':
      return "Maestro couldn't update this account's folder. Close any agents using it, then try again.";
  }
}

/** Why a label can't be used, or null when it can. Mirrors what the backend accepts. */
export function accountLabelProblem(
  label: string,
  others: readonly Pick<ClaudeAccount, 'label'>[] = []
): string | null {
  const clean = label.trim();
  if (!clean) return 'Give the account a name.';
  if (clean.length > MAX_CLAUDE_ACCOUNT_LABEL_LENGTH) {
    return `Use at most ${MAX_CLAUDE_ACCOUNT_LABEL_LENGTH} characters.`;
  }
  const lower = clean.toLowerCase();
  if (others.some((other) => other.label.trim().toLowerCase() === lower)) {
    return 'Another account already has this name.';
  }
  return null;
}

/** `max` -> `Max`, `max_20x` -> `Max 20x`. Null when the plan is unknown. */
export function formatClaudePlan(plan: string | null | undefined): string | null {
  const words = (plan ?? '')
    .trim()
    .split(/[\s_-]+/)
    .filter(Boolean);
  if (words.length === 0) return null;
  return words
    .map((word) => (/^\d/.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(' ');
}

/**
 * Whether an account has a sign-in. The stored identity can lag behind (it is only refreshed on
 * request), so a usage answer that got past the sign-in check counts as well.
 */
export function isAccountSignedIn(
  account: Pick<ClaudeAccount, 'loggedIn'>,
  usage?: Pick<ClaudeAccountUsage, 'snapshot' | 'reason'>
): boolean {
  if (usage?.reason === 'not-logged-in') return false;
  if (account.loggedIn) return true;
  return usage !== undefined && (usage.snapshot !== null || usage.reason !== undefined);
}

/** The line under an account's name: who it is signed in as, and on which plan. */
export function accountIdentityLine(
  account: Pick<ClaudeAccount, 'email' | 'plan'>,
  signedIn: boolean
): string {
  if (!signedIn) return 'Not signed in';
  const plan = formatClaudePlan(account.plan);
  const parts = [account.email, plan ? `${plan} plan` : null].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : 'Signed in';
}

/**
 * The prefix of an Oh My Pi account added in Maestro whose sign-in has not been matched to an
 * Oh My Pi credential yet. Such an account is never offered as a choice.
 */
export const PENDING_ACCOUNT_ID_PREFIX = 'pending-';

/** Whether an account is a sign-in still waiting to be matched (Oh My Pi only). */
export function isPendingAccount(account: Pick<ClaudeAccount, 'id'>): boolean {
  return account.id.startsWith(PENDING_ACCOUNT_ID_PREFIX);
}

/** The accounts a form or menu offers as a choice: every account except pending sign-ins. */
export function choosableAccounts<T extends Pick<ClaudeAccount, 'id'>>(
  accounts: readonly T[]
): T[] {
  return accounts.filter((account) => !isPendingAccount(account));
}

/**
 * Whether any real account beyond the built-in primary one is signed in: not the primary
 * (for Oh My Pi, Automatic) and not a pending sign-in. Oh My Pi's usage indicator waits for one.
 */
export function hasExtraSignIn<T extends Pick<ClaudeAccount, 'id' | 'kind'>>(
  accounts: readonly T[],
  isSignedIn: (account: T) => boolean
): boolean {
  return accounts.some(
    (account) => account.kind !== 'primary' && !isPendingAccount(account) && isSignedIn(account)
  );
}

/**
 * An account's name as a choice shows it. The built-in primary account reads as the copy's
 * `primaryDescription` when it has one (Oh My Pi: "Automatic (Oh My Pi chooses)").
 */
export function accountChoiceName(
  account: Pick<ClaudeAccount, 'kind' | 'label'>,
  copy: Pick<AccountsUiCopy, 'primaryDescription'> = CLAUDE_ACCOUNTS_UI_COPY
): string {
  return account.kind === 'primary' && copy.primaryDescription
    ? copy.primaryDescription
    : account.label;
}

/** How an account reads in a compact picker: its name, marked when it is the default. */
export function accountOptionLabel(
  account: Pick<ClaudeAccount, 'id' | 'kind' | 'label'>,
  defaultAccountId: string,
  copy: Pick<AccountsUiCopy, 'primaryDescription'> = CLAUDE_ACCOUNTS_UI_COPY
): string {
  const name = accountChoiceName(account, copy);
  return account.id === defaultAccountId ? `${name} (default)` : name;
}

/**
 * The account "switch" moves the default to: the next signed-in account after the current
 * default, wrapping around. Null when there is no other signed-in account.
 */
export function nextDefaultAccountId(
  state: ClaudeAccountsState,
  isSignedIn: (account: ClaudeAccount) => boolean
): string | null {
  const { accounts, defaultAccountId } = state;
  const start = accounts.findIndex((account) => account.id === defaultAccountId);
  for (let step = 1; step < accounts.length; step++) {
    const candidate = accounts[(Math.max(start, 0) + step) % accounts.length];
    if (candidate && candidate.id !== defaultAccountId && isSignedIn(candidate)) {
      return candidate.id;
    }
  }
  return null;
}

export type AccountPickerInput = {
  /** The agent chosen for the new conversation. */
  providerId: string | null | undefined;
  /** True when the conversation runs on another machine, which keeps its own sign-in. */
  remote: boolean;
  state: ClaudeAccountsState | null;
  /** What the user picked in this form, if anything. */
  chosenId: string | null;
  /** Whose accounts these are; Claude when omitted. */
  copy?: Pick<AccountsUiCopy, 'providerId'>;
};

export type AccountPickerState = {
  /** Show the picker: Claude Code on this computer, with more than one account. */
  visible: boolean;
  /** The account the picker shows. */
  value: string;
  /** What to send as `claudeAccountId`; undefined lets the backend use the default. */
  claudeAccountId: string | undefined;
};

/** Decides whether a new-agent form offers an account choice, and what it sends. */
export function resolveAccountPicker(input: AccountPickerInput): AccountPickerState {
  const accounts = choosableAccounts(input.state?.accounts ?? []);
  const defaultId = input.state?.defaultAccountId ?? PRIMARY_CLAUDE_ACCOUNT_ID;
  const providerId = (input.copy ?? CLAUDE_ACCOUNTS_UI_COPY).providerId;
  const visible = input.providerId === providerId && !input.remote && accounts.length > 1;
  const chosen =
    input.chosenId !== null && accounts.some((account) => account.id === input.chosenId)
      ? input.chosenId
      : null;
  const value = chosen ?? defaultId;
  return { visible, value, claudeAccountId: visible ? value : undefined };
}

/** The account fields a conversation may carry: one per provider with accounts. */
export type ConversationAccountFields = {
  providerId: string;
  claudeAccountId?: string;
  codexAccountId?: string;
  ompAccountId?: string;
};

/**
 * The name of the account an existing conversation runs under, or null when there is nothing
 * worth showing (another agent, or only one account). A conversation without a recorded account
 * predates accounts and stays on the primary one; a removed account falls back to the default.
 */
export function conversationAccountLabel(
  state: ClaudeAccountsState | null,
  conversation: ConversationAccountFields,
  copy: Pick<AccountsUiCopy, 'providerId' | 'accountField'> = CLAUDE_ACCOUNTS_UI_COPY
): string | null {
  if (!state || state.accounts.length < 2) return null;
  if (conversation.providerId !== copy.providerId) return null;
  const { accounts, defaultAccountId } = state;
  const recorded = conversation[copy.accountField] ?? PRIMARY_CLAUDE_ACCOUNT_ID;
  const account =
    accounts.find((candidate) => candidate.id === recorded) ??
    accounts.find((candidate) => candidate.id === defaultAccountId);
  return account?.label ?? null;
}

/**
 * The extra account a conversation's sign-in prompt should sign in to, or undefined when the
 * normal provider sign-in is right: another agent, another machine, or a conversation on the
 * primary account (none recorded, or `primary`). A recorded account that was removed runs on
 * the default account, so that is the one to sign in to. `getState` is only read once the
 * conversation is known to name an extra account.
 */
export function conversationSignInAccount(
  getState: () => ClaudeAccountsState | null,
  conversation: ConversationAccountFields,
  remote: boolean,
  copy: Pick<AccountsUiCopy, 'providerId' | 'accountField'> = CLAUDE_ACCOUNTS_UI_COPY
): { id: string; label: string } | undefined {
  if (conversation.providerId !== copy.providerId || remote) return undefined;
  const recorded = conversation[copy.accountField];
  if (!recorded || recorded === PRIMARY_CLAUDE_ACCOUNT_ID) return undefined;
  const state = getState();
  if (!state) return undefined;
  const account =
    state.accounts.find((candidate) => candidate.id === recorded) ??
    state.accounts.find((candidate) => candidate.id === state.defaultAccountId);
  if (!account || account.kind === 'primary') return undefined;
  return { id: account.id, label: account.label };
}
