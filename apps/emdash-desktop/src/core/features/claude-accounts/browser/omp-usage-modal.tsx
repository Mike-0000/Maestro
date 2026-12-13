import { defineModal } from '@core/primitives/modals/react';
import { OmpAccountsUiProvider } from './accounts-ui';
import { ClaudeUsageModal } from './claude-usage-modal';

/** The usage pane for Oh My Pi's ChatGPT accounts as a dialog: what "Show Oh My Pi Usage" opens. */
export function OmpUsageModal() {
  return (
    <OmpAccountsUiProvider>
      <ClaudeUsageModal />
    </OmpAccountsUiProvider>
  );
}

export const ompUsageModal = defineModal<void>()({
  id: 'ompUsageModal',
  component: OmpUsageModal,
  size: 'sm',
});
