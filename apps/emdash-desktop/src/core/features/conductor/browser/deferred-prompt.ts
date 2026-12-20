import type { AgentRosterStore } from '@core/features/agent-roster/api/browser/stores/agent-roster-store';
import { log } from '@core/primitives/logging/browser/logger';
import {
  CodexNotStartedError,
  DeliveryLeftUnsentError,
  sendToAgent,
  sendToLiveSession,
  type SendOptions,
} from './agent-io';
import { DeliveryHeldError } from './delivery-lane';
import { entryForConversation } from './roster';

const POLL_MS = 500;
const TIMEOUT_MS = 120_000;
/** TUIs draw their input box a moment after the process starts; typing earlier gets lost. */
const BOOT_GRACE_MS = 3_500;

/**
 * Failures that leave the prompt typed into the agent, or held for the developer's typing and then
 * given up on. None of them is "the agent did not start": saying so would have the prompt sent again,
 * and the first copy may be waiting in the agent's input.
 */
function reportedAsIs(error: unknown): boolean {
  return (
    error instanceof CodexNotStartedError ||
    error instanceof DeliveryLeftUnsentError ||
    error instanceof DeliveryHeldError
  );
}

/**
 * Types a prompt into an agent whose CLI cannot take one at launch, once its session is running.
 * Resolves false when the agent never started. Rejects with `CodexNotStartedError`,
 * `DeliveryLeftUnsentError` or `DeliveryHeldError` (see `reportedAsIs`), for the caller to say as they are.
 */
export async function deliverPromptWhenReady(
  roster: AgentRosterStore,
  conversationId: string,
  prompt: string,
  submit = true,
  /** The images go with the prompt; see `SendOptions`. */
  options: SendOptions = {}
): Promise<boolean> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    const entry = entryForConversation(roster, conversationId);
    if (entry?.sessionActive) {
      await new Promise((resolve) => setTimeout(resolve, BOOT_GRACE_MS));
      const current = entryForConversation(roster, conversationId) ?? entry;
      try {
        await sendToAgent(current, prompt, submit, options);
        return true;
      } catch (error) {
        log.warn('conductor: deferred prompt failed', { error, conversationId });
        if (reportedAsIs(error)) throw error;
        return false;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  // The session list can trail the host: before giving up, ask the host itself.
  const entry = entryForConversation(roster, conversationId);
  if (!entry) return false;
  try {
    return await sendToLiveSession(entry, prompt, submit, options);
  } catch (error) {
    log.warn('conductor: deferred prompt failed', { error, conversationId });
    if (reportedAsIs(error)) throw error;
    return false;
  }
}
