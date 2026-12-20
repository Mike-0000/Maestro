import { getAgentRosterStore } from '../../contributions/browser/app-stores';
import { openAgentInTaskView } from './open-agent';
import type { AgentEntry, AgentRosterStore } from './stores/agent-roster-store';

/** The agent the last call showed, so pressing again moves on while it still waits. */
let lastShown: string | null = null;

/**
 * "Next agent that needs you": opens the chat of the agent that has waited longest (most urgent
 * first) in its task view. Resolves with that agent, or null when nobody waits.
 */
export async function openNextWaitingAgent(
  roster: AgentRosterStore = getAgentRosterStore()
): Promise<AgentEntry | null> {
  const next = roster.nextWaitingAgent(lastShown);
  if (!next) return null;
  lastShown = next.conversationId;
  await openAgentInTaskView(next);
  return next;
}
