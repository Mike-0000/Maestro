import { toast } from '@emdash/ui/react/primitives';
import { formatConversationTitleForDisplay } from '@core/features/conversations/api/browser/conversation-title-utils';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import { openModal } from '@core/manifests/browser/modal-api';

/**
 * Closing an agent's tab closes the agent: its session is stopped (the process and its memory
 * are released), and the chat leaves Maestro (the tab bar, the canvas, the task's Board and every
 * conductor's list of chats it can address). It is the conversation's Delete. What the agent's
 * provider wrote to disk itself (its own transcript files) stays there.
 */

/** The agent is busy: mid-turn, or stopped on a question it asked. */
function isBusy(status: string | undefined): boolean {
  return status === 'working' || status === 'awaiting-input';
}

/**
 * The veto before a tab close removes the agent: an agent at work, or one waiting on an answer,
 * is only removed once the developer confirms. Resolves true to go on with the close.
 */
export async function confirmCloseAgent(taskId: string, conversationId: string): Promise<boolean> {
  const conversation = conversationRegistry.get(taskId)?.conversations.get(conversationId);
  if (!conversation || !isBusy(conversation.status)) return true;
  const name = formatConversationTitleForDisplay(
    conversation.data.providerId,
    conversation.data.title
  );
  const outcome = await openModal('confirmActionModal', {
    title: `Close ${name}?`,
    description:
      conversation.status === 'working'
        ? `${name} is still working. Closing stops its agent and removes it from Maestro.`
        : `${name} is waiting on an answer. Closing stops its agent and removes it from Maestro.`,
    confirmLabel: 'Close agent',
    variant: 'destructive',
  });
  return outcome.success;
}

/** After the developer closed an agent's tab: stop the agent and remove it from Maestro. */
export function closeAgent(taskId: string, conversationId: string): void {
  const manager = conversationRegistry.get(taskId);
  if (!manager?.conversations.has(conversationId)) return;
  manager.deleteConversation(conversationId).catch((error: unknown) => {
    toast.error('Could not close the agent', {
      description: error instanceof Error ? error.message : String(error),
    });
  });
}
