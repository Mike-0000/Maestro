import { claudeAccountsErrorMessage } from '../../browser/account-model';
import {
  CLAUDE_ACCOUNTS_UI_COPY,
  CODEX_ACCOUNTS_UI_COPY,
  type AccountsUiCopy,
} from '../../browser/accounts-ui-copy';
import type { ClaudeAccountsStore } from '../../browser/claude-accounts-store';
import { getClaudeAccountsStore } from './app-stores';
import { getCodexAccountsStore } from './codex-app-stores';

export type ClaudeSignInCheck =
  | { kind: 'signed-in'; email?: string }
  | { kind: 'not-signed-in' }
  /** The CLI could not be asked; `message` says why in plain words. */
  | { kind: 'failed'; message: string };

async function checkAccountSignIn(
  store: ClaudeAccountsStore,
  copy: AccountsUiCopy,
  accountId: string
): Promise<ClaudeSignInCheck> {
  try {
    const result = await store.refreshIdentity(accountId);
    if (!result.success) {
      return { kind: 'failed', message: claudeAccountsErrorMessage(result.error, copy) };
    }
    return result.data.loggedIn
      ? { kind: 'signed-in', email: result.data.email }
      : { kind: 'not-signed-in' };
  } catch {
    return { kind: 'failed', message: 'Something went wrong. Try again.' };
  }
}

/**
 * Asks Claude Code whether an account is signed in now, and records the answer. For the
 * sign-in dialog, once the sign-in command has exited.
 */
export function checkClaudeAccountSignIn(accountId: string): Promise<ClaudeSignInCheck> {
  return checkAccountSignIn(getClaudeAccountsStore(), CLAUDE_ACCOUNTS_UI_COPY, accountId);
}

/** The same check for a ChatGPT account, asked of Codex. */
export function checkCodexAccountSignIn(accountId: string): Promise<ClaudeSignInCheck> {
  return checkAccountSignIn(getCodexAccountsStore(), CODEX_ACCOUNTS_UI_COPY, accountId);
}
