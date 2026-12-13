import type { ReactElement } from 'react';
import { CodexAccountsUiProvider } from '../../browser/accounts-ui';
import { ClaudeUsageIndicator } from './claude-usage-indicator';

/**
 * The always-there entry to ChatGPT usage, like Claude's: the ChatGPT account new Codex agents
 * use and its windows. Renders nothing until a ChatGPT sign-in exists or there is more than one
 * account.
 */
export function CodexUsageIndicator({ trigger }: { trigger: ReactElement }) {
  return (
    <CodexAccountsUiProvider>
      <ClaudeUsageIndicator trigger={trigger} />
    </CodexAccountsUiProvider>
  );
}
