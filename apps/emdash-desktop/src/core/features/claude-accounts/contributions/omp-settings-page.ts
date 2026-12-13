import type { SettingsPageTab } from '@core/features/settings/contributions/views';
import {
  defineSettingsPageContribution,
  type SettingsPageContribution,
} from '@core/primitives/settings/api/page-contribution';
import { OmpAccountsSettingsPage } from '../browser/omp-accounts-settings-page';

export const ompAccountsSettingsPage = defineSettingsPageContribution({
  id: 'omp-accounts',
  label: 'Oh My Pi accounts',
  icon: 'users',
  component: OmpAccountsSettingsPage,
} satisfies SettingsPageContribution<SettingsPageTab>);
