import { observable, runInAction } from 'mobx';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectManagerStore } from '@core/features/projects/api/browser/stores/project-manager';
import type { MementoHandle } from '@core/primitives/mementos/browser';
import { canvasBoardMemento, type CanvasBoardState } from '../../../contributions/mementos';
import { CanvasStore, type CanvasBrainGate } from './canvas-store';

/**
 * Several viewers show one board. Only the brain writes it on its own (placement, names, desk
 * repairs, title syncing); a view writes it only when the developer does something there.
 */
const managers = vi.hoisted(() => new Map<string, unknown>());

vi.mock('@core/features/conversations/api/browser/stores/conversation-registry', () => ({
  conversationRegistry: { get: (taskId: string) => managers.get(taskId) },
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  asAvailableProject: (project: { context?: unknown } | undefined) => project?.context ?? null,
}));
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskManagerStore: () => undefined,
}));
vi.mock('@core/primitives/logging/browser/logger', () => ({
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

/** A brain gate driven by the test, shaped like the viewers' brain role. */
function gate() {
  const state = observable.box(false);
  const starts: (() => (() => void) | void)[] = [];
  const stops: ((() => void) | void)[] = [];
  const brain: CanvasBrainGate & { promote(): void } = {
    get isBrain() {
      return state.get();
    },
    whenBrain(start) {
      starts.push(start);
      if (state.get()) stops.push(start());
      return () => {};
    },
    promote() {
      runInAction(() => state.set(true));
      for (const start of starts) stops.push(start());
    },
  };
  return brain;
}

function memento(initial: CanvasBoardState) {
  const box = observable.box(initial, { deep: false });
  const writes: CanvasBoardState[] = [];
  const handle = {
    get value() {
      return box.get();
    },
    update(next: CanvasBoardState | ((current: CanvasBoardState) => CanvasBoardState)) {
      const value = typeof next === 'function' ? next(box.get()) : next;
      writes.push(value);
      runInAction(() => box.set(value));
    },
  } as unknown as MementoHandle<CanvasBoardState>;
  return { handle, writes };
}

/** One project with one task whose single agent has the title `title`. */
function world(brain: CanvasBrainGate) {
  const tasks = observable.map<string, unknown>();
  const projects = observable.map<string, unknown>();
  const taskManager = { tasks, listLoaded: true };
  projects.set('p1', { id: 'p1', name: 'chorus', context: { get: () => taskManager } });
  const store = new CanvasStore({ projects } as unknown as ProjectManagerStore);
  const board = memento(canvasBoardMemento.default);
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
  store.attachMemento(board.handle, { brain });
  return { store, board, renames, addAgent };
}

describe('CanvasStore on several viewers', () => {
  it('places and names nothing in a view', () => {
    const brain = gate();
    const { store, board, renames, addAgent } = world(brain);
    addAgent('c2', 'Claude (2)');

    expect(board.writes).toHaveLength(0);
    expect(renames).toHaveLength(0);
    expect(store.state.tiles).toEqual({});
    expect(store.state.spokenNames).toEqual({});
  });

  it('catches up once when the page becomes the brain, then keeps the board itself', () => {
    const brain = gate();
    const { store, board, renames, addAgent } = world(brain);

    brain.promote();

    expect(Object.keys(store.state.tiles)).toEqual(['agent:c1']);
    expect(store.state.spokenNames.c1).toBeTruthy();
    expect(renames.map(([id]) => id)).toEqual(['c1']);
    const writesAfterPromotion = board.writes.length;
    expect(writesAfterPromotion).toBeGreaterThan(0);

    addAgent('c2', 'Claude (2)');
    expect(Object.keys(store.state.tiles).sort()).toEqual(['agent:c1', 'agent:c2']);
    expect(board.writes.length).toBeGreaterThan(writesAfterPromotion);
  });

  it('still writes what the developer does in a view', () => {
    const brain = gate();
    const { store, board } = world(brain);

    store.setTileRect('agent:c1', { x: 10, y: 20 });

    expect(board.writes).toHaveLength(1);
    expect(store.state.tiles['agent:c1']).toMatchObject({ x: 10, y: 20 });
  });

  it('behaves as the only viewer when no gate is given', () => {
    const tasks = observable.map<string, unknown>();
    const store = new CanvasStore({
      projects: observable.map([['p1', { context: { get: () => ({ tasks, listLoaded: true }) } }]]),
    } as unknown as ProjectManagerStore);
    const board = memento(canvasBoardMemento.default);
    store.attachMemento(board.handle);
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

    expect(Object.keys(store.state.tiles)).toEqual(['agent:c9']);
  });
});
