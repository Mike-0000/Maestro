import type { SettingsPageTab } from '@core/features/settings/contributions/views';

/**
 * Everything the shared account screens say or send that depends on whose accounts they show:
 * Claude subscriptions for Claude Code, or ChatGPT subscriptions for Codex or Oh My Pi. Pure
 * data, so the account models can take it without React.
 */
export type AccountsUiCopy = {
  /** The agent these accounts run. */
  providerId: 'claude' | 'codex' | 'oh-my-pi';
  /** The CLI's name, as the sign-in dialog and error messages call it. */
  providerName: 'Claude Code' | 'Codex' | 'Oh My Pi';
  /** Where a conversation or task records its account. */
  accountField: 'claudeAccountId' | 'codexAccountId' | 'ompAccountId';
  /** The provider's sign-in method that signs in to a subscription. */
  loginMethodId: string;
  /** The service whose sign-in and limits these are: `Claude` or `ChatGPT`. */
  serviceName: 'Claude' | 'ChatGPT';
  /** `Claude account`: labels the account choice in forms and menus. */
  accountNoun: string;
  settingsTab: Extract<SettingsPageTab, 'claude-accounts' | 'codex-accounts' | 'omp-accounts'>;
  pageTitle: string;
  pageDescription: string;
  addAccountDescription: string;
  addAccountTitle: string;
  /** `Claude usage`: the usage pane's title. */
  usageTitle: string;
  usageModalId: 'claudeUsageModal' | 'codexUsageModal' | 'ompUsageModal';
  /**
   * Who moves a conversation off an account at its limit: Maestro (the default, with the
   * automatic switch setting) or the agent itself (`native`: the switch setting is hidden).
   */
  limitSwitch?: 'maestro' | 'native';
  /** Extra text in the remove confirmation. Absent: the shared wording only. */
  removeConfirm?: string;
  /** Describes the built-in primary account. Absent: the shared wording. */
  primaryDescription?: string;
  /** Explains what choosing an account means, next to the choice. Absent: no hint. */
  accountChoiceHint?: string;
  /**
   * What the sidebar usage indicator calls these accounts, when the service name would not tell
   * them apart from another provider's (Oh My Pi beside Codex). Absent: `serviceName`.
   */
  indicatorName?: string;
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

/**
 * Oh My Pi's copy. Its account choice is a preference: Oh My Pi moves to another signed-in
 * account by itself while the preferred one is at its limit.
 */
export const OMP_ACCOUNTS_UI_COPY: AccountsUiCopy = {
  providerId: 'oh-my-pi',
  providerName: 'Oh My Pi',
  accountField: 'ompAccountId',
  loginMethodId: 'omp-login-openai-codex',
  serviceName: 'ChatGPT',
  accountNoun: 'ChatGPT account',
  settingsTab: 'omp-accounts',
  pageTitle: 'Oh My Pi accounts',
  pageDescription:
    'Choose which ChatGPT subscription Oh My Pi agents prefer. Oh My Pi keeps the sign-ins, and new agents use the default one.',
  addAccountDescription:
    'Sign in to another ChatGPT subscription in Oh My Pi. Your other accounts stay signed in.',
  addAccountTitle: 'Add ChatGPT account',
  usageTitle: 'Oh My Pi usage',
  usageModalId: 'ompUsageModal',
  limitSwitch: 'native',
  removeConfirm:
    'Oh My Pi keeps this sign-in. To sign it out there, run /logout openai-codex in Oh My Pi.',
  primaryDescription: 'Automatic (Oh My Pi chooses)',
  indicatorName: 'Oh My Pi',
  accountChoiceHint: 'Preferred: Oh My Pi uses another account only while this one is at its limit',
};
