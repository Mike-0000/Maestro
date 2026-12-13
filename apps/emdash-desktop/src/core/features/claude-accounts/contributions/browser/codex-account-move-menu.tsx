import type { ComponentProps } from 'react';
import { CodexAccountsUiProvider } from '../../browser/accounts-ui';
import { ClaudeAccountMoveSubmenu } from './claude-account-move-menu';

/**
 * "Continue on another account" for a Codex conversation: the same submenu over the ChatGPT
 * accounts, moving through `conversations.moveCodexAccount`. Renders nothing for other agents.
 */
export function CodexAccountMoveSubmenu(props: ComponentProps<typeof ClaudeAccountMoveSubmenu>) {
  return (
    <CodexAccountsUiProvider>
      <ClaudeAccountMoveSubmenu {...props} />
    </CodexAccountsUiProvider>
  );
}
