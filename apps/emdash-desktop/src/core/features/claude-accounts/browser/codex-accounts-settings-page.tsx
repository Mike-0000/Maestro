import { CodexAccountsUiProvider } from './accounts-ui';
import { ClaudeAccountsSettingsPage } from './claude-accounts-settings-page';

/** Settings > ChatGPT accounts: the Claude accounts page, for Codex's ChatGPT accounts. */
export function CodexAccountsSettingsPage() {
  return (
    <CodexAccountsUiProvider>
      <ClaudeAccountsSettingsPage />
    </CodexAccountsUiProvider>
  );
}
