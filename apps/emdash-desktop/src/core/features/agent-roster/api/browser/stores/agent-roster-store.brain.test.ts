import { observable, runInAction } from 'mobx';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectManagerStore } from '@core/features/projects/api/browser/stores/project-manager';
import type { MementoHandle } from '@core/primitives/mementos/browser';
import { agentNamesMemento, type AgentNamesState } from '../../../contributions/mementos';
import { AgentRosterStore, type RosterBrainGate } from './agent-roster-store';

/**
 * Several viewers show one roster. Only the brain writes the names on its own (naming, title
 * syncing); a view writes them only when the developer does something there.
 */
const managers = vi.hoisted(() => new Map<string, unknown>());

vi.mock('@core/features/conversations/api/browser/stores/conversation-registry', () => ({
  conversationRegistry: { get: (taskId: string) => managers.get(taskId) },
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  asAvailableProject: (project: { context?: unknown } | undefined) => project?.context ?? null,
}));
vi.mock('@core/primitives/logging/browser/logger', () => ({
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

/** A brain gate driven by the test, shaped like the viewers' brain role. */
function gate() {
  const state = observable.box(false);
  const starts: (() => (() => void) | void)[] = [];
  const brain: RosterBrainGate & { promote(): void } = {
    get isBrain() {
      return state.get();
    },
    whenBrain(start) {
      starts.push(start);
      if (state.get()) start();
      return () => {};
    },
    promote() {
      runInAction(() => state.set(true));
      for (const start of starts) start();
    },
  };
  return brain;
}

function memento(initial: AgentNamesState) {
  const box = observable.box(initial, { deep: false });
  const writes: AgentNamesState[] = [];
  const handle = {
    get value() {
      return box.get();
    },
    hasStoredValue: false,
    update(next: AgentNamesState | ((current: AgentNamesState) => AgentNamesState)) {
      const value = typeof next === 'function' ? next(box.get()) : next;
      writes.push(value);
      runInAction(() => box.set(value));
    },
  } as unknown as MementoHandle<AgentNamesState>;
  return { handle, writes };
}

/** One project with one task whose single agent has the title `title`. */
function world(brain: RosterBrainGate) {
  const tasks = observable.map<string, unknown>();
  const projects = observable.map<string, unknown>();
  const taskManager = { tasks, listLoaded: true };
  projects.set('p1', { id: 'p1', name: 'chorus', context: { get: () => taskManager } });
  const store = new AgentRosterStore({ projects } as unknown as ProjectManagerStore);
  const names = memento(agentNamesMemento.default);
  const renames: [string, string][] = [];
  const addAgent = (id: string, title: string) =>
    runInAction(() => {
      const conversations = observable.map<string, unknown>();
      conversations.set(id, {
        data: { id, taskId: `t-${id}`, projectId: 'p1', providerId: 'claude', title, type: 'pty' },
        status: 'idle',
      });
      managers.set(`t-${id}`, {
        conversations,
        list: { data: [] },
        isSessionActive: () => false,
        renameConversation: async (conversationId: string, name: string) => {
          renames.push([conversationId, name]);
        },
      });
      tasks.set(`t-${id}`, {
        state: 'provisioned',
        displayName: `task ${id}`,
        workspaceId: 'w1',
        data: {
          id: `t-${id}`,
          type: 'task',
          createdAt: '2026-10-01T10:00:00.000Z',
          archivedAt: null,
        },
      });
    });
  addAgent('c1', 'Claude (1)');
  store.attachMemento(names.handle, { brain });
  return { store, names, renames, addAgent };
}

describe('AgentRosterStore on several viewers', () => {
  it('names nothing in a view', () => {
    const brain = gate();
    const { store, names, renames, addAgent } = world(brain);
    addAgent('c2', 'Claude (2)');

    expect(names.writes).toHaveLength(0);
    expect(renames).toHaveLength(0);
    expect(store.state.spokenNames).toEqual({});
    // A view still lists every agent.
    expect(store.entries.map((entry) => entry.conversationId)).toEqual(['c1', 'c2']);
  });

  it('catches up once when the page becomes the brain, then keeps the names itself', () => {
    const brain = gate();
    const { store, names, renames, addAgent } = world(brain);

    brain.promote();

    expect(store.state.spokenNames.c1).toBe('Atlas');
    expect(renames).toEqual([['c1', 'Atlas']]);
    const writesAfterPromotion = names.writes.length;
    expect(writesAfterPromotion).toBeGreaterThan(0);

    addAgent('c2', 'Claude (2)');
    expect(store.state.spokenNames).toEqual({ c1: 'Atlas', c2: 'Bravo' });
    expect(names.writes.length).toBeGreaterThan(writesAfterPromotion);
  });

  it('still writes a rename the developer makes in a view', () => {
    const brain = gate();
    const { store, names } = world(brain);

    expect(store.setSpokenName('c1', 'Backend')).toBe(true);

    expect(names.writes).toHaveLength(1);
    expect(store.spokenName('c1')).toBe('Backend');
  });

  it('behaves as the only viewer when no gate is given', () => {
    const tasks = observable.map<string, unknown>();
    const store = new AgentRosterStore({
      projects: observable.map([['p1', { context: { get: () => ({ tasks, listLoaded: true }) } }]]),
    } as unknown as ProjectManagerStore);
    const names = memento(agentNamesMemento.default);
    store.attachMemento(names.handle);
    runInAction(() => {
      const conversations = observable.map<string, unknown>();
      conversations.set('c9', {
        data: { id: 'c9', taskId: 't-c9', projectId: 'p1', providerId: 'claude', title: 'x' },
        status: 'idle',
      });
      managers.set('t-c9', {
        conversations,
        list: { data: [] },
        isSessionActive: () => false,
        renameConversation: async () => {},
      });
      tasks.set('t-c9', {
        state: 'provisioned',
        displayName: 'task',
        workspaceId: 'w1',
        data: { id: 't-c9', type: 'task', createdAt: '2026-10-01T10:00:00.000Z', archivedAt: null },
      });
    });

    expect(store.state.spokenNames).toEqual({ c9: 'Atlas' });
  });
});
