import type { SettingsPageTab } from '@core/features/settings/contributions/views';

/**
 * Everything the shared account screens say or send that depends on whose accounts they show:
 * Claude subscriptions for Claude Code, or ChatGPT subscriptions for Codex. Pure data, so the
 * account models can take it without React.
 */
export type AccountsUiCopy = {
  /** The agent these accounts run. */
  providerId: 'claude' | 'codex';
  /** The CLI's name, as the sign-in dialog and error messages call it. */
  providerName: 'Claude Code' | 'Codex';
  /** Where a conversation or task records its account. */
  accountField: 'claudeAccountId' | 'codexAccountId';
  /** The provider's sign-in method that signs in to a subscription. */
  loginMethodId: string;
  /** The service whose sign-in and limits these are: `Claude` or `ChatGPT`. */
  serviceName: 'Claude' | 'ChatGPT';
  /** `Claude account`: labels the account choice in forms and menus. */
  accountNoun: string;
  settingsTab: Extract<SettingsPageTab, 'claude-accounts' | 'codex-accounts'>;
  pageTitle: string;
  pageDescription: string;
  addAccountDescription: string;
  addAccountTitle: string;
  /** `Claude usage`: the usage pane's title. */
  usageTitle: string;
  usageModalId: 'claudeUsageModal' | 'codexUsageModal';
};

export const CLAUDE_ACCOUNTS_UI_COPY: AccountsUiCopy = {
  providerId: 'claude',
  providerName: 'Claude Code',
  accountField: 'claudeAccountId',
  loginMethodId: 'claude-login',
  serviceName: 'Claude',
  accountNoun: 'Claude account',
  settingsTab: 'claude-accounts',
  pageTitle: 'Claude accounts',
  pageDescription:
    'Run agents on more than one Claude subscription. Each account keeps its own sign-in, and new agents use the default one.',
  addAccountDescription:
    'Sign in to another Claude subscription. Your other accounts stay signed in.',
  addAccountTitle: 'Add Claude account',
  usageTitle: 'Claude usage',
  usageModalId: 'claudeUsageModal',
};

export const CODEX_ACCOUNTS_UI_COPY: AccountsUiCopy = {
  providerId: 'codex',
  providerName: 'Codex',
  accountField: 'codexAccountId',
  loginMethodId: 'codex-login',
  serviceName: 'ChatGPT',
  accountNoun: 'ChatGPT account',
  settingsTab: 'codex-accounts',
  pageTitle: 'ChatGPT accounts',
  pageDescription:
    'Run Codex agents on more than one ChatGPT subscription. Each account keeps its own sign-in, and new agents use the default one.',
  addAccountDescription:
    'Sign in to another ChatGPT subscription. Your other accounts stay signed in.',
  addAccountTitle: 'Add ChatGPT account',
  usageTitle: 'ChatGPT usage',
  usageModalId: 'codexUsageModal',
};
