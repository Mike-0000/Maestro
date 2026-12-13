import {
  contributeScopedStore,
  getAppStores,
  scopedStoreToken,
  type AppScopedStoreContribution,
} from '@core/primitives/scoped-stores/browser';
import { getCodexAccountsClient } from '../../api/browser/codex-client';
import { ClaudeAccountsStore } from '../../browser/claude-accounts-store';
import { loadedConversationTitle, showLimitNotice } from './app-stores';

const codexAccountsStoreToken = scopedStoreToken<ClaudeAccountsStore>('codexAccounts.store');

/**
 * ChatGPT (Codex) accounts in the renderer: the same store as Claude's, on the `codexAccounts`
 * domain. Its toast ids are prefixed so they never update a Claude toast in place.
 */
export const codexAccountsAppStoreContributions: readonly AppScopedStoreContribution[] = [
  contributeScopedStore({
    token: codexAccountsStoreToken,
    create: () =>
      new ClaudeAccountsStore({
        getClient: getCodexAccountsClient,
        notify: (notice) => showLimitNotice({ ...notice, id: `codex:${notice.id}` }),
        conversationTitle: loadedConversationTitle,
      }),
    activate: (store) => store.start(),
    dispose: (store) => store.dispose(),
  }),
];

/** Returns the app-scoped store of ChatGPT (Codex) accounts. */
export function getCodexAccountsStore(): ClaudeAccountsStore {
  return getAppStores().get(codexAccountsStoreToken);
}
