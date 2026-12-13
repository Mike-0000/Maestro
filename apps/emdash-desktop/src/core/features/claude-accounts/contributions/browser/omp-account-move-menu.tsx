import type { ComponentProps } from 'react';
import { OmpAccountsUiProvider } from '../../browser/accounts-ui';
import { ClaudeAccountMoveSubmenu } from './claude-account-move-menu';

/**
 * "Continue on another account" for an Oh My Pi conversation: the same submenu over Oh My Pi's
 * ChatGPT accounts, moving through `conversations.moveOmpAccount`. Renders nothing for other
 * agents.
 */
export function OmpAccountMoveSubmenu(props: ComponentProps<typeof ClaudeAccountMoveSubmenu>) {
  return (
    <OmpAccountsUiProvider>
      <ClaudeAccountMoveSubmenu {...props} />
    </OmpAccountsUiProvider>
  );
}
