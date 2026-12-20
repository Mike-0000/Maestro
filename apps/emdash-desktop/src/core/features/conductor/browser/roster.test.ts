import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentEntry,
  AgentRosterStore,
} from '@core/features/agent-roster/api/browser/stores/agent-roster-store';
import type { WorkbenchView } from '../api/focus';
import {
  agentFact,
  buildContext,
  buildRoster,
  currentFocus,
  focusedConversationId,
  seedWorkbenchView,
  titleAlias,
  workingStatus,
} from './roster';

vi.mock('@core/features/agents/api/browser/client', () => ({ getAgentsClient: vi.fn() }));
vi.mock('@core/primitives/logging/browser/logger', () => ({
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('./spawn', () => ({ agentMetadata: vi.fn(async () => []) }));
const tabs = vi.hoisted(() => ({
  byTask: new Map<string, { browserId: string; isolated: boolean; control: string }[]>(),
  urls: new Map<string, string>(),
}));
vi.mock('@core/features/browser/api/browser/task-view-browser-tabs', () => ({
  listTaskViewBrowserTabs: (_projectId: string, taskId: string) => tabs.byTask.get(taskId) ?? [],
}));
vi.mock('@core/features/browser/api/browser/browser-session-store', () => ({
  browserSessionStore: {
    getSession: (id: string) => (tabs.urls.has(id) ? { currentUrl: tabs.urls.get(id) } : undefined),
  },
}));

function agent(id: string, taskId: string, projectId = 'p1'): AgentEntry {
  return {
    conversationId: id,
    taskId,
    projectId,
    projectName: projectId === 'p1' ? 'chorus' : 'website',
    taskName: `task ${taskId}`,
    providerId: 'claude',
    conversationTitle: '',
    type: 'pty',
    status: 'working',
    seen: true,
    notificationType: null,
    sessionActive: true,
    linesAdded: 0,
    linesDeleted: 0,
    createdAt: null,
    lastInteractedAt: null,
  } as unknown as AgentEntry;
}

const NAMES: Record<string, string> = { a: 'Atlas', b: 'Bravo', c: 'Cedar' };

function fakeRoster(
  overrides: Partial<Record<keyof AgentRosterStore, unknown>> = {}
): AgentRosterStore {
  const entries = [agent('a', 't1'), agent('b', 't2', 'p2'), agent('c', 't2', 'p2')];
  return {
    entries,
    entry: (conversationId: string) =>
      entries.find((candidate) => candidate.conversationId === conversationId),
    projectOptions: [
      { id: 'p1', name: 'chorus' },
      { id: 'p2', name: 'website' },
    ],
    spokenName: (id: string) => NAMES[id] ?? id,
    formerNamesOf: () => [],
    departedNames: [],
    waitingSince: () => undefined,
    ...overrides,
  } as unknown as AgentRosterStore;
}

function show(view: WorkbenchView): void {
  seedWorkbenchView(() => view);
}

function taskView(taskId: string, activeChatId: string | null, projectId = 'p2'): WorkbenchView {
  return {
    kind: 'task',
    projectId,
    taskId,
    activeChatId,
    visibleChatIds: activeChatId ? [activeChatId] : [],
  };
}

afterEach(() => {
  show({ kind: 'other', viewId: 'none' });
  tabs.byTask.clear();
  tabs.urls.clear();
});

describe('the focused agent', () => {
  it('follows the view on screen from one turn to the next', () => {
    const roster = fakeRoster();
    expect(focusedConversationId(roster)).toBeNull();

    // The developer opens Bravo's chat in the task view.
    show(taskView('t2', 'b'));
    expect(currentFocus(roster)).toMatchObject({ agentId: 'b', surface: 'task-view' });

    // They switch to Cedar's tab, then to settings.
    show(taskView('t2', 'c'));
    expect(focusedConversationId(roster)).toBe('c');
    show({ kind: 'other', viewId: 'settings' });
    expect(focusedConversationId(roster)).toBeNull();
  });

  it('is not picked between the agents of a task whose view shows a file', () => {
    const roster = fakeRoster();
    show(taskView('t2', null));
    expect(focusedConversationId(roster)).toBeNull();
    show(taskView('t1', null, 'p1'));
    expect(focusedConversationId(roster)).toBe('a');
  });
});

describe('other titles', () => {
  /** A roster whose agents carry the given spoken names and conversation titles. */
  function titled(agents: Record<string, { name: string; title: string }>): AgentRosterStore {
    const entries = Object.entries(agents).map(([id, { title }]) => ({
      ...agent(id, `t-${id}`),
      conversationTitle: title,
    }));
    return fakeRoster({
      entries,
      spokenName: (id: string) => agents[id]?.name ?? id,
    });
  }
  const titles = (roster: AgentRosterStore) =>
    Object.fromEntries(buildRoster(roster).map((entry) => [entry.name, entry.title]));

  it('carries the names an agent was renamed from, and the names of agents that left', () => {
    const roster = fakeRoster({
      // Atlas was called Backend, and before that Bravo, which another agent is called now.
      formerNamesOf: (id: string) => (id === 'a' ? ['Backend', 'bravo'] : []),
      departedNames: ['Zulu'],
    });
    const built = buildRoster(roster);
    expect(built.find((entry) => entry.name === 'Atlas')?.formerly).toEqual(['Backend']);
    expect(built.find((entry) => entry.name === 'Bravo')?.formerly).toBeUndefined();
    expect(built.departed).toEqual(['Zulu']);
    expect(buildContext(roster, [])).toContain('- Atlas (Claude, until just now called "Backend")');
  });

  it('offers a title only when saying it could mean no other agent', () => {
    const roster = titled({
      a: { name: 'Kilo 3', title: 'Vesper 3' },
      // Another agent is really called Atlas 3, and "Atlas" alone means that one.
      b: { name: 'Jasper 3', title: 'Atlas' },
      c: { name: 'Atlas 3', title: 'Atlas 3' },
      // Lima's title is somebody's name, however it is written.
      d: { name: 'Lima', title: 'kilo-3' },
    });
    expect(titles(roster)).toEqual({
      'Kilo 3': 'Vesper 3',
      'Jasper 3': undefined,
      'Atlas 3': undefined,
      Lima: undefined,
    });
  });

  it('drops a title that two agents share', () => {
    const roster = titled({
      a: { name: 'Bravo', title: 'Vesper' },
      b: { name: 'Cedar', title: 'vesper' },
    });
    expect(titles(roster)).toEqual({ Bravo: undefined, Cedar: undefined });
  });

  it('answers to the part of its title before a colon when that names it alone', () => {
    const roster = titled({
      a: { name: 'Sparrow', title: 'LAND: Add social features' },
      b: { name: 'Cedar', title: 'Shop: checkout' },
      c: { name: 'Kilo', title: 'shop: refunds' },
      d: { name: 'Lima', title: 'Cedar: notes' },
    });
    const byName = Object.fromEntries(buildRoster(roster).map((entry) => [entry.name, entry]));
    expect(titleAlias(roster, roster.entries[0]!)).toBe('LAND');
    expect(byName.Sparrow?.formerly).toEqual(['LAND']);
    // Shared by two titles, or another agent's name: no alias.
    expect(titleAlias(roster, roster.entries[1]!)).toBeUndefined();
    expect(titleAlias(roster, roster.entries[2]!)).toBeUndefined();
    expect(titleAlias(roster, roster.entries[3]!)).toBeUndefined();
    expect(byName.Cedar?.formerly).toBeUndefined();
  });

  it('warns the conductor about names that differ only by number', () => {
    const roster = titled({
      a: { name: 'Atlas', title: '' },
      b: { name: 'Atlas 3', title: '' },
      c: { name: 'Bravo', title: '' },
    });
    expect(buildContext(roster, [])).toContain(
      'Names that differ only by number (different agents; ask when the number is unclear): Atlas / Atlas 3'
    );
    expect(buildContext(fakeRoster(), [])).not.toContain('differ only by number');
  });
});

describe('buildContext', () => {
  it('states the focus, its surface, and the project of the view on screen', () => {
    const roster = fakeRoster();
    const nowhere = buildContext(roster, []);
    expect(nowhere).toContain('Focused agent: none (none view: no agent is in front)');
    expect(nowhere).not.toMatch(/roster|desk|region/i);

    show(taskView('t2', 'b'));
    const inTaskView = buildContext(roster, []);
    expect(inTaskView).toContain('Focused agent: Bravo (task view: its chat is the active tab)');
    expect(inTaskView).toContain('- Bravo (Claude, focused)');
    expect(inTaskView).not.toContain('- Atlas (Claude, focused)');
    expect(inTaskView).toContain("website (the focused agent's project)");
    expect(inTaskView).not.toMatch(/roster|desk|region/i);

    show(taskView('t2', null));
    const onFile = buildContext(roster, []);
    expect(onFile).toContain('Focused agent: none (task view:');
    expect(onFile).toContain('Bravo, Cedar');
    expect(onFile).toContain('website (its view is on screen)');
  });

  it("lists each task's app browser tabs, and who may use them", () => {
    tabs.byTask.set('t2', [
      { browserId: 'b1', isolated: true, control: 'agents' },
      { browserId: 'b2', isolated: false, control: 'user' },
    ]);
    tabs.urls.set('b1', 'http://localhost:3000/');
    const context = buildContext(fakeRoster(), []);
    expect(context).toContain('App browsers (tabs in their task views):');
    expect(context).toContain(
      '- task "task t2" (Bravo, Cedar): http://localhost:3000/; agents may use it'
    );
    expect(context).toContain('- task "task t2" (Bravo, Cedar): about:blank; user only');
    tabs.byTask.clear();
    expect(buildContext(fakeRoster(), [])).not.toContain('App browsers');
  });
});

describe('a working agent waiting on subagents', () => {
  it('says how many it is waiting on', () => {
    expect(workingStatus({ backgroundAgents: 6 })).toBe('working, waiting on 6 sub-agents');
    expect(workingStatus({ backgroundAgents: 1 })).toBe('working, waiting on 1 sub-agent');
    expect(workingStatus({})).toBe('working');
  });

  it('reads that way in the per-turn context', () => {
    const roster = fakeRoster();
    expect(agentFact(roster, { ...agent('a', 't1'), backgroundAgents: 6 }).status).toBe(
      'working, waiting on 6 sub-agents'
    );
    expect(agentFact(roster, agent('b', 't2')).status).toBe('working');
  });
});
