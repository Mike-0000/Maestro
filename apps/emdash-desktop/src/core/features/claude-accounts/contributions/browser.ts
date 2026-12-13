import { claudeAccountLabelModal } from '../browser/claude-account-label-modal';
import { claudeUsageModal } from '../browser/claude-usage-modal';
import { codexUsageModal } from '../browser/codex-usage-modal';
import { ompUsageModal } from '../browser/omp-usage-modal';

export const claudeAccountsBrowserContributions = {
  modalDefs: [claudeAccountLabelModal, claudeUsageModal, codexUsageModal, ompUsageModal],
} as const;
