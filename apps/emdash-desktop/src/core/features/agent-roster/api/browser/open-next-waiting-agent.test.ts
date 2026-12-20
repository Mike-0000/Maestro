import { describe, expect, it, vi } from 'vitest';
import type { AgentEntry, AgentRosterStore } from './stores/agent-roster-store';

const h = vi.hoisted(() => ({
  navigate: vi.fn(),
  openTaskConversation: vi.fn(async () => {}),
}));

vi.mock('@core/primitives/navigation/browser/navigation-selectors', () => ({
  getNavigation: () => ({ navigate: h.navigate }),
}));
vi.mock('@core/features/workbench/api/browser/task-composition-selectors', () => ({
  openTaskConversation: h.openTaskConversation,
}));
vi.mock('@core/features/tasks/contributions/views', () => ({
  taskViewDef: Object.assign((params: unknown) => ({ viewId: 'task', params }), { id: 'task' }),
}));
vi.mock('../../contributions/browser/app-stores', () => ({
  getAgentRosterStore: () => {
    throw new Error('the test passes its own roster');
  },
}));

const { openNextWaitingAgent } = await import('./open-next-waiting-agent');

function roster(waiting: string[]): AgentRosterStore {
  const entries = waiting.map(
    (id) => ({ conversationId: id, projectId: 'p1', taskId: `t-${id}` }) as AgentEntry
  );
  return {
    nextWaitingAgent: (current?: string | null) =>
      entries.find((entry) => entry.conversationId !== current) ?? entries[0],
  } as unknown as AgentRosterStore;
}

describe('openNextWaitingAgent', () => {
  it("opens the waiting agent's chat in its task view, then the next one", async () => {
    const store = roster(['a', 'b']);
    await expect(openNextWaitingAgent(store)).resolves.toMatchObject({ conversationId: 'a' });
    expect(h.navigate).toHaveBeenCalledWith({
      viewId: 'task',
      params: { projectId: 'p1', taskId: 't-a' },
    });
    expect(h.openTaskConversation).toHaveBeenCalledWith('p1', 't-a', 'a');

    await expect(openNextWaitingAgent(store)).resolves.toMatchObject({ conversationId: 'b' });
    expect(h.openTaskConversation).toHaveBeenLastCalledWith('p1', 't-b', 'b');
  });

  it('does nothing when nobody waits', async () => {
    h.navigate.mockClear();
    await expect(openNextWaitingAgent(roster([]))).resolves.toBeNull();
    expect(h.navigate).not.toHaveBeenCalled();
  });
});
