import { openModal } from '@core/manifests/browser/modal-api';
import { CODEX_ACCOUNTS_UI_COPY } from '../../browser/accounts-ui-copy';
import { getCodexAccountsStore } from './codex-app-stores';
import { switchDefaultAccount } from './command-actions';

/** Opens the ChatGPT usage pane as a dialog, from wherever the user is. */
export function showCodexUsage(): void {
  void openModal('codexUsageModal');
}

/** Whether "Switch ChatGPT Account" has anything to switch between. */
export function canSwitchCodexAccount(): boolean {
  return getCodexAccountsStore().hasMultipleAccounts;
}

/**
 * Makes `accountId` the ChatGPT account new Codex agents use; without one, moves to the next
 * signed-in account. Says what happened in a toast.
 */
export async function switchCodexAccount(accountId?: string): Promise<void> {
  await switchDefaultAccount(getCodexAccountsStore(), CODEX_ACCOUNTS_UI_COPY, accountId);
}
