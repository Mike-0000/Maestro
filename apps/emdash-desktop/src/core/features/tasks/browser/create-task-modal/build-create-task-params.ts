import { nextDefaultConversationTitle } from '@core/features/conversations/api/browser/conversation-title-utils';
import type { InitialConversationState } from '@core/features/tasks/contributions/browser/task-config/initial-conversation-section';
import { extractIssueMentionTargets } from '@core/primitives/issues/api';
import type { TaskConfig } from '@core/primitives/tasks/api';
import type { TaskLifecycleStatus } from '@core/primitives/tasks/api';
import type { PullRequest } from '@core/services/pull-requests/api';
import { buildFinalPrompt } from './initial-conversation-text';
import type { LinkedType } from './use-create-task-state';

function buildInitialQueue(state: InitialConversationState) {
  const text = state.prompt.trim();
  if (!text) return undefined;

  const hiddenContextParts: string[] = [];
  if (state.issueContext?.trim()) {
    hiddenContextParts.push(state.issueContext.trim());
  }

  const targets = extractIssueMentionTargets(state.prompt);
  for (const target of targets) {
    const context = state.issueMentionContexts[target.token];
    if (context?.trim()) hiddenContextParts.push(context.trim());
  }

  const hiddenContext = hiddenContextParts.join('\n\n').trim();
  return [
    {
      text: state.prompt,
      ...(hiddenContext && { hiddenContext }),
    },
  ];
}

export function buildInitialConversation(
  state: InitialConversationState,
  /** The Claude account picked in the form; absent leaves the choice to the default account. */
  claudeAccountId?: string,
  /** The ChatGPT account picked for a Codex conversation; ignored for other agents. */
  codexAccountId?: string,
  /** The preferred ChatGPT account picked for an Oh My Pi conversation; ignored for others. */
  ompAccountId?: string
): NonNullable<TaskConfig['initialConversation']> | undefined {
  const { provider } = state;
  if (!provider) return undefined;
  const type = state.useChatUi ? 'acp' : 'pty';

  return {
    id: crypto.randomUUID(),
    provider,
    title: nextDefaultConversationTitle([]),
    ...(type === 'acp'
      ? { initialQueue: buildInitialQueue(state) }
      : state.initialPromptSupported
        ? { initialPrompt: buildFinalPrompt(state.issueContext, state.prompt) }
        : {}),
    autoApprove: state.autoApprove,
    model: state.model ?? undefined,
    ...(claudeAccountId && { claudeAccountId }),
    ...(codexAccountId && provider === 'codex' && { codexAccountId }),
    ...(ompAccountId && provider === 'oh-my-pi' && { ompAccountId }),
    type,
  };
}

export function deriveInitialStatus(
  linkedType: LinkedType,
  linkedPR: PullRequest | null
): TaskLifecycleStatus | undefined {
  if (linkedType !== 'pr' || !linkedPR) return undefined;
  return linkedPR.status === 'open' && !linkedPR.isDraft ? 'review' : undefined;
}
