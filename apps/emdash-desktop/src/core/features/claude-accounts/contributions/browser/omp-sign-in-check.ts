import { claudeAccountsErrorMessage, isPendingAccount } from '../../browser/account-model';
import { OMP_ACCOUNTS_UI_COPY } from '../../browser/accounts-ui-copy';
import { getOmpAccountsStore } from './omp-app-stores';
import type { ClaudeSignInCheck } from './sign-in-check';

/**
 * Asks Oh My Pi whether an account is signed in now, for the sign-in dialog once
 * `omp login openai-codex` has exited. The ask also syncs Oh My Pi's sign-ins, which binds a
 * new one to the account it was added as: that account was pending, so it is gone afterwards
 * (bound under its Oh My Pi id), and that counts as signed in.
 */
export async function checkOmpAccountSignIn(accountId: string): Promise<ClaudeSignInCheck> {
  const store = getOmpAccountsStore();
  try {
    const result = await store.refreshIdentity(accountId);
    if (!result.success) {
      if (result.error.type === 'not-found' && isPendingAccount({ id: accountId })) {
        await store.reload();
        return { kind: 'signed-in' };
      }
      return {
        kind: 'failed',
        message: claudeAccountsErrorMessage(result.error, OMP_ACCOUNTS_UI_COPY),
      };
    }
    return result.data.loggedIn
      ? { kind: 'signed-in', email: result.data.email }
      : { kind: 'not-signed-in' };
  } catch {
    return { kind: 'failed', message: 'Something went wrong. Try again.' };
  }
}
