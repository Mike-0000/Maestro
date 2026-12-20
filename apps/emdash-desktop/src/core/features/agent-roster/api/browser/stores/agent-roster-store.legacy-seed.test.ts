import { observable, runInAction } from 'mobx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectManagerStore } from '@core/features/projects/api/browser/stores/project-manager';
import type { MementoHandle } from '@core/primitives/mementos/browser';
import {
  agentNamesMemento,
  type AgentNamesState,
  type LegacyCanvasNamesState,
} from '../../../contributions/mementos';
import { AgentRosterStore, type RosterBrainGate } from './agent-roster-store';

/**
 * Names used to live in the canvas board row (`canvas.board`). The roster keeps them in
 * `agents.names`, seeded once from the old row so no agent changes its name on upgrade. Also:
 * the attention queue (who waits for the developer, in which order).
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

/** A memento handle with a stored row (`stored`) or none; the first write stores one. */
function handle<T>(value: T, stored: boolean) {
  const box = observable.box(value, { deep: false });
  const hasRow = observable.box(stored);
  const writes: T[] = [];
  const fake = {
    get value() {
      return box.get();
    },
    get hasStoredValue() {
      return hasRow.get();
    },
    update(next: T | ((current: T) => T)) {
      const written = typeof next === 'function' ? (next as (current: T) => T)(box.get()) : next;
      writes.push(written);
      runInAction(() => {
        box.set(written);
        hasRow.set(true);
      });
    },
    /** Another viewer's write arriving over the wire. */
    receive(next: T) {
      runInAction(() => {
        box.set(next);
        hasRow.set(true);
      });
    },
  };
  return { handle: fake as unknown as MementoHandle<T>, fake, writes };
}

function legacyRow(
  spokenNames: Record<string, string>,
  extra: Partial<LegacyCanvasNamesState> = {}
): LegacyCanvasNamesState {
  // The rest of an old board (tiles, regions...) rides along untouched.
  return { version: '5', spokenNames, tiles: { 'agent:a': {} }, ...extra };
}

const VIEW: RosterBrainGate = { isBrain: false, whenBrain: () => () => {} };

type Agent = { id: string; title?: string; status?: string; seen?: boolean };

function world(agents: readonly Agent[] = []) {
  const tasks = observable.map<string, unknown>();
  const projects = observable.map<string, unknown>();
  projects.set('p1', {
    id: 'p1',
    name: 'chorus',
    context: { get: () => ({ tasks, listLoaded: true }) },
  });
  const conversationsOf = new Map<string, Map<string, { status: string; seen: boolean }>>();
  const add = ({ id, title = 'Atlas', status = 'idle', seen = false }: Agent) =>
    runInAction(() => {
      const conversations = observable.map<string, unknown>();
      conversations.set(id, {
        data: { id, taskId: `t-${id}`, projectId: 'p1', providerId: 'claude', title, type: 'pty' },
        status,
        seen,
      });
      conversationsOf.set(id, conversations as never);
      managers.set(`t-${id}`, {
        conversations,
        list: { data: [] },
        isSessionActive: () => false,
        renameConversation: async () => {},
      });
      tasks.set(`t-${id}`, {
        state: 'provisioned',
        displayName: `task ${id}`,
        workspaceId: 'w1',
        data: { id: `t-${id}`, type: 'task', createdAt: '2026-10-01T10:00:00.000Z' },
      });
    });
  for (const agent of agents) add(agent);
  const setStatus = (id: string, status: string, seen = false) =>
    runInAction(() => {
      const conversation = conversationsOf.get(id)?.get(id);
      if (!conversation) return;
      conversationsOf.get(id)?.set(id, { ...conversation, status, seen });
    });
  const store = new AgentRosterStore({ projects } as unknown as ProjectManagerStore);
  return { store, add, setStatus };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-10T12:00:00.000Z'));
});

afterEach(() => {
  managers.clear();
  vi.useRealTimers();
});

describe('seeding agents.names from the old canvas board', () => {
  it('keeps the names from the old row when agents.names has none, and the brain copies them', () => {
    const { store } = world([
      { id: 'a', title: 'Atlas' },
      { id: 'b', title: 'Atlas' },
    ]);
    const names = handle<AgentNamesState>(agentNamesMemento.default, false);
    const legacy = handle(legacyRow({ a: 'Backend', b: 'Cedar' }), true);
    store.attachMemento(names.handle, { legacy: legacy.handle });

    expect(store.spokenName('a')).toBe('Backend');
    expect(store.spokenName('b')).toBe('Cedar');
    expect(names.writes[0]).toEqual({
      version: '1',
      spokenNames: { a: 'Backend', b: 'Cedar' },
      retiredSpokenNames: {},
    });
    // The old row is only ever read.
    expect(legacy.writes).toEqual([]);
    store.dispose();
  });

  it('carries the retired names over too', () => {
    const { store } = world();
    const names = handle<AgentNamesState>(agentNamesMemento.default, false);
    const retired = { Tango: { at: Date.now() - 1_000, conversationId: 'gone' } };
    const legacy = handle(legacyRow({}, { retiredSpokenNames: retired }), true);
    store.attachMemento(names.handle, { legacy: legacy.handle });

    expect(store.state.retiredSpokenNames).toEqual(retired);
    expect(store.claimSpokenName('new')).toBe('Atlas');
    expect(store.namesToAvoid()).toEqual(['Tango', 'Atlas']);
    store.dispose();
  });

  it('prefers agents.names once it has a row, whatever the old row says', () => {
    const { store } = world([{ id: 'a' }]);
    const names = handle<AgentNamesState>(
      { version: '1', spokenNames: { a: 'Delta' }, retiredSpokenNames: {} },
      true
    );
    const legacy = handle(legacyRow({ a: 'Backend' }), true);
    store.attachMemento(names.handle, { legacy: legacy.handle });

    expect(store.spokenName('a')).toBe('Delta');
    expect(names.writes).toEqual([]);
    store.dispose();
  });

  it('lets a viewer read the old names until the brain has copied them', () => {
    const { store } = world([{ id: 'a' }]);
    const names = handle<AgentNamesState>(agentNamesMemento.default, false);
    const legacy = handle(legacyRow({ a: 'Backend' }), true);
    store.attachMemento(names.handle, { legacy: legacy.handle, brain: VIEW });

    expect(store.spokenName('a')).toBe('Backend');
    expect(names.writes).toEqual([]);
    // The brain's copy arrives (and it has renamed meanwhile).
    names.fake.receive({ version: '1', spokenNames: { a: 'Frontend' }, retiredSpokenNames: {} });
    expect(store.spokenName('a')).toBe('Frontend');
    store.dispose();
  });

  it('builds on the old names when a view renames before the brain copied them', () => {
    const { store } = world([{ id: 'a' }, { id: 'b' }]);
    const names = handle<AgentNamesState>(agentNamesMemento.default, false);
    const legacy = handle(legacyRow({ a: 'Backend', b: 'Cedar' }), true);
    store.attachMemento(names.handle, { legacy: legacy.handle, brain: VIEW });

    expect(store.setSpokenName('a', 'Cedar')).toBe(false);
    expect(store.setSpokenName('a', 'Frontend')).toBe(true);
    expect(names.writes.at(-1)?.spokenNames).toEqual({ a: 'Frontend', b: 'Cedar' });
    store.dispose();
  });

  it('starts from no names, without throwing, when the old row could not be read', () => {
    const { store } = world([{ id: 'a', title: 'Claude (1)' }]);
    const names = handle<AgentNamesState>(agentNamesMemento.default, false);
    // A stored row that fails to parse comes back as the definition's default.
    const corrupt = handle<LegacyCanvasNamesState>({ version: '5' }, true);
    expect(() => store.attachMemento(names.handle, { legacy: corrupt.handle })).not.toThrow();

    expect(store.state.spokenNames).toEqual({ a: 'Atlas' });
    store.dispose();
  });

  it('names agents afresh when there is no old row either', () => {
    const { store } = world([{ id: 'a', title: 'Cedar' }]);
    const names = handle<AgentNamesState>(agentNamesMemento.default, false);
    const legacy = handle<LegacyCanvasNamesState>({ version: '5' }, false);
    store.attachMemento(names.handle, { legacy: legacy.handle });

    expect(store.state.spokenNames).toEqual({ a: 'Cedar' });
    store.dispose();
  });
});

describe('the attention queue', () => {
  it('lists waiting agents oldest first, most urgent before that', () => {
    const { store, add, setStatus } = world([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
    const names = handle<AgentNamesState>(agentNamesMemento.default, true);
    store.attachMemento(names.handle);

    setStatus('b', 'awaiting-input');
    vi.advanceTimersByTime(1_000);
    setStatus('a', 'completed');
    vi.advanceTimersByTime(1_000);
    setStatus('c', 'error');
    // Seen agents and working ones do not wait.
    add({ id: 'd', status: 'completed', seen: true });
    add({ id: 'e', status: 'working' });

    const order = () => store.attentionEntries.map((entry) => entry.conversationId);
    expect(order()).toEqual(['b', 'a', 'c']);
    expect(store.waitingSince('b')).toBe(new Date('2026-10-10T12:00:00.000Z').getTime());
    expect(store.waitingSince('e')).toBeUndefined();

    store.setInsight('c', { urgency: 0.9 });
    expect(order()).toEqual(['c', 'b', 'a']);
    store.clearInsight('c');
    expect(order()).toEqual(['b', 'a', 'c']);

    // Answered: it leaves the queue and its clock restarts if it waits again.
    setStatus('b', 'working');
    expect(order()).toEqual(['a', 'c']);
    expect(store.waitingSince('b')).toBeUndefined();
    store.dispose();
  });

  it('steps past the agent just shown', () => {
    const { store, setStatus } = world([{ id: 'a' }, { id: 'b' }]);
    store.attachMemento(handle<AgentNamesState>(agentNamesMemento.default, true).handle);
    expect(store.nextWaitingAgent()).toBeUndefined();

    setStatus('a', 'awaiting-input');
    vi.advanceTimersByTime(1_000);
    setStatus('b', 'awaiting-input');
    expect(store.nextWaitingAgent()?.conversationId).toBe('a');
    expect(store.nextWaitingAgent('a')?.conversationId).toBe('b');
    // Only one waits: it comes up again.
    setStatus('b', 'working');
    expect(store.nextWaitingAgent('a')?.conversationId).toBe('a');
    store.dispose();
  });
});
