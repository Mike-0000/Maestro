import {
  conversationAccountLabel,
  conversationSignInAccount,
  type ConversationAccountFields,
} from '../../browser/account-model';
import { OMP_ACCOUNTS_UI_COPY } from '../../browser/accounts-ui-copy';
import { getOmpAccountsStore } from './omp-app-stores';

/**
 * The ChatGPT account an Oh My Pi conversation prefers, by name, or null when there is nothing
 * worth showing: another agent, or only one account. Reads the accounts store, so call it from
 * an observer component.
 */
export function getConversationOmpAccountLabel(
  conversation: ConversationAccountFields
): string | null {
  return conversationAccountLabel(getOmpAccountsStore().state, conversation, OMP_ACCOUNTS_UI_COPY);
}

/**
 * The extra ChatGPT account an Oh My Pi conversation's sign-in prompt is about, or undefined
 * for the normal sign-in. Pass the result to the sign-in dialog as `ompAccount`.
 */
export function getConversationOmpSignInAccount(
  conversation: ConversationAccountFields,
  options: { remote: boolean }
): { id: string; label: string } | undefined {
  return conversationSignInAccount(
    () => getOmpAccountsStore().state,
    conversation,
    options.remote,
    OMP_ACCOUNTS_UI_COPY
  );
}
