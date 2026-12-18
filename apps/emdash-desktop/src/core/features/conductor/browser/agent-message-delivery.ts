import type {
  AgentTileEntry,
  CanvasStore,
} from '@core/features/canvas/api/browser/stores/canvas-store';
import { log } from '@core/primitives/logging/browser/logger';
import { plainText } from '../api/agent-requests';
import type { AgentMessenger } from '../api/browser/agent-message-seam';
import { sendToAgent } from './agent-io';
import { atBlockingPrompt } from './agent-requests';
import { entryForConversation } from './roster';

/** How long a message waits while its agent sits at a prompt that needs the developer. */
export const AGENT_MESSAGE_WAIT_MS = 10 * 60_000;
export const AGENT_MESSAGE_POLL_MS = 2_000;

export type AgentMessengerDeps = {
  readonly send?: (entry: AgentTileEntry, text: string) => Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly waitMs?: number;
  readonly pollMs?: number;
};

/**
 * Types Maestro-authored messages (media review feedback, finished jobs) into an agent on the
 * canvas, the way the conductor sends its replies but without its spoken notices. It never starts
 * a stopped agent, and it waits while the agent sits at a permission prompt or dialog, where typed
 * text could be read as the developer's answer. Rejects with a sentence that says why the message
 * was not delivered.
 */
export function createAgentMessenger(
  canvas: CanvasStore,
  deps: AgentMessengerDeps = {}
): AgentMessenger {
  const send = deps.send ?? ((entry, text) => sendToAgent(entry, text, true));
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const waitMs = deps.waitMs ?? AGENT_MESSAGE_WAIT_MS;
  const pollMs = deps.pollMs ?? AGENT_MESSAGE_POLL_MS;

  return async (conversationId, text, target) => {
    const deadline = now() + waitMs;
    for (;;) {
      const entry = entryForConversation(canvas, conversationId);
      if (!entry) throw new Error('The agent is no longer on the canvas.');
      if (
        (target?.taskId !== undefined && entry.taskId !== target.taskId) ||
        (target?.projectId !== undefined && entry.projectId !== target.projectId)
      ) {
        throw new Error('That conversation does not belong to this task.');
      }
      if (entry.type !== 'acp' && !entry.sessionActive) {
        throw new Error('The agent is not running.');
      }
      if (!atBlockingPrompt(entry)) {
        try {
          await send(entry, plainText(text));
        } catch (error) {
          // DeliveryLeftUnsentError and CodexNotStartedError: the text is in the agent's input,
          // waiting for Enter. Reporting it undelivered would invite a resend, and the agent
          // would get it twice, so it counts as delivered.
          if (wasPasted(error)) {
            log.info('Agent message left in the input box', {
              conversationId,
              reason: error.message,
            });
            return;
          }
          // DeliveryHeldError and the rest already say why in a sentence.
          throw new Error(
            error instanceof Error && error.message
              ? error.message
              : 'The message could not be typed into the agent.'
          );
        }
        return;
      }
      if (now() >= deadline) {
        throw new Error('The agent stayed at a prompt that needs the developer.');
      }
      await sleep(pollMs);
    }
  };
}

/** The errors of `sendToAgent` that leave the text in the agent's input carry `pasted: true`. */
function wasPasted(error: unknown): error is Error {
  return error instanceof Error && (error as { pasted?: unknown }).pasted === true;
}
