import {
  conversationAccountLabel,
  conversationSignInAccount,
  type ConversationAccountFields,
} from '../../browser/account-model';
import { CODEX_ACCOUNTS_UI_COPY } from '../../browser/accounts-ui-copy';
import { getClaudeAccountsStore } from './app-stores';
import { getCodexAccountsStore } from './codex-app-stores';

/**
 * The Claude account an existing conversation runs under, by name, or null when there is
 * nothing worth showing: another agent, or only one account. Reads the accounts store, so call
 * it from an observer component.
 */
export function getConversationClaudeAccountLabel(conversation: {
  providerId: string;
  claudeAccountId?: string;
}): string | null {
  return conversationAccountLabel(getClaudeAccountsStore().state, conversation);
}

/** The same for the ChatGPT account of a Codex conversation. */
export function getConversationCodexAccountLabel(
  conversation: ConversationAccountFields
): string | null {
  return conversationAccountLabel(
    getCodexAccountsStore().state,
    conversation,
    CODEX_ACCOUNTS_UI_COPY
  );
}

/**
 * The extra Claude account to sign in to when this conversation asks for a sign-in, or
 * undefined when the normal provider sign-in is right (another agent, another machine, or the
 * primary account). Pass the result to the sign-in dialog as `claudeAccount`.
 */
export function getConversationSignInAccount(
  conversation: { providerId: string; claudeAccountId?: string },
  options: { remote: boolean }
): { id: string; label: string } | undefined {
  return conversationSignInAccount(
    () => getClaudeAccountsStore().state,
    conversation,
    options.remote
  );
}

/**
 * The same for the ChatGPT account of a Codex conversation. Pass the result to the sign-in
 * dialog as `codexAccount`.
 */
export function getConversationCodexSignInAccount(
  conversation: ConversationAccountFields,
  options: { remote: boolean }
): { id: string; label: string } | undefined {
  return conversationSignInAccount(
    () => getCodexAccountsStore().state,
    conversation,
    options.remote,
    CODEX_ACCOUNTS_UI_COPY
  );
}
