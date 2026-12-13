import { claudeAccountLabelModal } from '../browser/claude-account-label-modal';
import { claudeUsageModal } from '../browser/claude-usage-modal';
import { codexUsageModal } from '../browser/codex-usage-modal';

export const claudeAccountsBrowserContributions = {
  modalDefs: [claudeAccountLabelModal, claudeUsageModal, codexUsageModal],
} as const;
