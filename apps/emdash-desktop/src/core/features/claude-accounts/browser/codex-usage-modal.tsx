import { defineModal } from '@core/primitives/modals/react';
import { CodexAccountsUiProvider } from './accounts-ui';
import { ClaudeUsageModal } from './claude-usage-modal';

/** The usage pane for ChatGPT accounts as a dialog: what "Show ChatGPT Usage" opens. */
export function CodexUsageModal() {
  return (
    <CodexAccountsUiProvider>
      <ClaudeUsageModal />
    </CodexAccountsUiProvider>
  );
}

export const codexUsageModal = defineModal<void>()({
  id: 'codexUsageModal',
  component: CodexUsageModal,
  size: 'sm',
});
