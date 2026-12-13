import {
  contributeScopedStore,
  getAppStores,
  scopedStoreToken,
  type AppScopedStoreContribution,
} from '@core/primitives/scoped-stores/browser';
import { getOmpAccountsClient } from '../../api/browser/omp-client';
import { ClaudeAccountsStore } from '../../browser/claude-accounts-store';
import { loadedConversationTitle, showLimitNotice } from './app-stores';

const ompAccountsStoreToken = scopedStoreToken<ClaudeAccountsStore>('ompAccounts.store');

/**
 * Oh My Pi's ChatGPT accounts in the renderer: the same store as Claude's, on the `ompAccounts`
 * domain. Its toast ids are prefixed so they never update a Claude or Codex toast in place.
 */
export const ompAccountsAppStoreContributions: readonly AppScopedStoreContribution[] = [
  contributeScopedStore({
    token: ompAccountsStoreToken,
    create: () =>
      new ClaudeAccountsStore({
        getClient: getOmpAccountsClient,
        notify: (notice) => showLimitNotice({ ...notice, id: `omp:${notice.id}` }),
        conversationTitle: loadedConversationTitle,
      }),
    activate: (store) => store.start(),
    dispose: (store) => store.dispose(),
  }),
];

/** Returns the app-scoped store of Oh My Pi's ChatGPT accounts. */
export function getOmpAccountsStore(): ClaudeAccountsStore {
  return getAppStores().get(ompAccountsStoreToken);
}
