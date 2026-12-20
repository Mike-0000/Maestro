import { taskViewDef } from '@core/features/tasks/contributions/views';
import { openTaskConversation } from '@core/features/workbench/api/browser/task-composition-selectors';
import { getNavigation } from '@core/primitives/navigation/browser/navigation-selectors';
import type { AgentEntry } from './stores/agent-roster-store';

export type AgentLocation = Pick<AgentEntry, 'projectId' | 'taskId' | 'conversationId'>;

/**
 * Shows an agent's chat in its own task view. This moves the developer, so only call it for
 * something they asked for ("focus Atlas", the next waiting agent), never on an agent's behalf.
 */
export async function openAgentInTaskView(agent: AgentLocation): Promise<void> {
  getNavigation().navigate(taskViewDef({ projectId: agent.projectId, taskId: agent.taskId }));
  await openTaskConversation(agent.projectId, agent.taskId, agent.conversationId);
}
