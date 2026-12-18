import type { SettingsPageTab } from '@core/features/settings/contributions/views';
import {
  defineSettingsPageContribution,
  type SettingsPageContribution,
} from '@core/primitives/settings/api/page-contribution';
import { MediaSettingsPage } from '../browser/settings/media-settings-page';

export const mediaSettingsPage = defineSettingsPageContribution({
  id: 'media',
  label: 'Media generation',
  icon: 'image',
  component: MediaSettingsPage,
} satisfies SettingsPageContribution<SettingsPageTab>);
