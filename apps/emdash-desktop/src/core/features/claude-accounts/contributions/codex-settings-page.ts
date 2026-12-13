import type { SettingsPageTab } from '@core/features/settings/contributions/views';
import {
  defineSettingsPageContribution,
  type SettingsPageContribution,
} from '@core/primitives/settings/api/page-contribution';
import { CodexAccountsSettingsPage } from '../browser/codex-accounts-settings-page';

export const codexAccountsSettingsPage = defineSettingsPageContribution({
  id: 'codex-accounts',
  label: 'ChatGPT accounts',
  icon: 'users',
  component: CodexAccountsSettingsPage,
} satisfies SettingsPageContribution<SettingsPageTab>);
