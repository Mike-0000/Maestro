import { openModal } from '@core/manifests/browser/modal-api';
import { OMP_ACCOUNTS_UI_COPY } from '../../browser/accounts-ui-copy';
import { switchDefaultAccount } from './command-actions';
import { getOmpAccountsStore } from './omp-app-stores';

/** Opens Oh My Pi's usage pane as a dialog, from wherever the user is. */
export function showOmpUsage(): void {
  void openModal('ompUsageModal');
}

/** Whether "Switch Oh My Pi Account" has anything to switch between. */
export function canSwitchOmpAccount(): boolean {
  return getOmpAccountsStore().hasMultipleAccounts;
}

/**
 * Makes `accountId` the ChatGPT account new Oh My Pi agents prefer; without one, moves to the
 * next signed-in account. Says what happened in a toast.
 */
export async function switchOmpAccount(accountId?: string): Promise<void> {
  await switchDefaultAccount(getOmpAccountsStore(), OMP_ACCOUNTS_UI_COPY, accountId);
}
