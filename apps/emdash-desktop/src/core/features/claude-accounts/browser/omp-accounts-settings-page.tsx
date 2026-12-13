import { OmpAccountsUiProvider } from './accounts-ui';
import { ClaudeAccountsSettingsPage } from './claude-accounts-settings-page';

/** Settings > Oh My Pi accounts: the Claude accounts page, for Oh My Pi's ChatGPT accounts. */
export function OmpAccountsSettingsPage() {
  return (
    <OmpAccountsUiProvider>
      <ClaudeAccountsSettingsPage />
    </OmpAccountsUiProvider>
  );
}
