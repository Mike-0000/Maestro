import { createContext, useContext, type ReactNode } from 'react';
import { getClaudeAccountsStore } from '../contributions/browser/app-stores';
import { getCodexAccountsStore } from '../contributions/browser/codex-app-stores';
import {
  CLAUDE_ACCOUNTS_UI_COPY,
  CODEX_ACCOUNTS_UI_COPY,
  type AccountsUiCopy,
} from './accounts-ui-copy';
import type { ClaudeAccountsStore } from './claude-accounts-store';

/**
 * Whose accounts the shared account screens show: the store to read and act on, and the words.
 * The store is fetched on use, since app stores only exist once the app scope is up.
 */
export type AccountsUi = {
  copy: AccountsUiCopy;
  getStore: () => ClaudeAccountsStore;
};

export const CLAUDE_ACCOUNTS_UI: AccountsUi = {
  copy: CLAUDE_ACCOUNTS_UI_COPY,
  getStore: getClaudeAccountsStore,
};

export const CODEX_ACCOUNTS_UI: AccountsUi = {
  copy: CODEX_ACCOUNTS_UI_COPY,
  getStore: getCodexAccountsStore,
};

/** Claude by default, so every existing mount shows Claude accounts as before. */
export const AccountsUiContext = createContext<AccountsUi>(CLAUDE_ACCOUNTS_UI);

/** The accounts the surrounding screen is about, with the store resolved. */
export function useAccountsUi(): { copy: AccountsUiCopy; store: ClaudeAccountsStore } {
  const ui = useContext(AccountsUiContext);
  return { copy: ui.copy, store: ui.getStore() };
}

/** The accounts of one provider, for code that is handed a provider rather than a context. */
export function accountsUiFor(providerId: AccountsUiCopy['providerId'] | undefined): AccountsUi {
  return providerId === 'codex' ? CODEX_ACCOUNTS_UI : CLAUDE_ACCOUNTS_UI;
}

/** Renders the shared account components for ChatGPT (Codex) accounts. */
export function CodexAccountsUiProvider({ children }: { children: ReactNode }) {
  return (
    <AccountsUiContext.Provider value={CODEX_ACCOUNTS_UI}>{children}</AccountsUiContext.Provider>
  );
}
