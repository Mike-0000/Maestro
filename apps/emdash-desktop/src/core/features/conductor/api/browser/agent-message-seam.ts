/**
 * How another slice types a Maestro-authored message into a running agent. The conductor seeds it
 * on the brain page (the one page that runs the conductor's autonomous work); every other page
 * leaves it undefined, so a message is delivered once and only by the brain.
 */

/** The task (and project) a message is meant for; checked against the conversation when given. */
export type AgentMessageTarget = { readonly taskId?: string; readonly projectId?: string };

/** Types a Maestro-authored message into a running agent. Rejects with a reason sentence. */
export type AgentMessenger = (
  conversationId: string,
  text: string,
  target?: AgentMessageTarget
) => Promise<void>;

let messenger: AgentMessenger | undefined;

export function seedAgentMessenger(next: AgentMessenger | undefined): void {
  messenger = next;
}

/** Undefined on a page that is not the brain: such a page must not deliver. */
export function agentMessenger(): AgentMessenger | undefined {
  return messenger;
}
