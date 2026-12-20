import { describe, expect, it } from 'vitest';
import { callFocus, focusLine, resolveFocus, type FocusSignals, type WorkbenchView } from './focus';

const NAMES: Record<string, string> = { a: 'Atlas', b: 'Bravo', c: 'Cedar' };
const nameOf = (id: string) => NAMES[id] ?? id;

function taskView(
  overrides: Partial<Extract<WorkbenchView, { kind: 'task' }>> = {}
): WorkbenchView {
  return {
    kind: 'task',
    projectId: 'p',
    taskId: 't',
    activeChatId: null,
    visibleChatIds: [],
    ...overrides,
  };
}

function signals(overrides: Partial<FocusSignals> = {}): FocusSignals {
  return { view: taskView(), taskAgentIds: [], ...overrides };
}

describe('resolveFocus in the task view', () => {
  it('is the chat in front', () => {
    expect(
      resolveFocus(
        signals({
          view: taskView({ activeChatId: 'b', visibleChatIds: ['b'] }),
          taskAgentIds: ['b', 'c'],
        }),
        nameOf
      )
    ).toMatchObject({ agentId: 'b', surface: 'task-view' });
  });

  it('falls back to the only chat showing, then to the only agent of the task', () => {
    const split = taskView({ visibleChatIds: ['c'] });
    expect(resolveFocus(signals({ view: split, taskAgentIds: ['b', 'c'] }), nameOf)).toMatchObject({
      agentId: 'c',
      surface: 'task-view',
    });
    expect(resolveFocus(signals({ view: taskView(), taskAgentIds: ['b'] }), nameOf)).toMatchObject({
      agentId: 'b',
      surface: 'task-view',
    });
  });

  it('asks when a file is in front and the task has several agents', () => {
    const focus = resolveFocus(signals({ view: taskView(), taskAgentIds: ['b', 'c'] }), nameOf);
    expect(focus).toMatchObject({ agentId: null, surface: 'task-view' });
    expect(focus.why).toContain('Bravo, Cedar');
  });

  it('asks when two chats show side by side and neither pane is the active one', () => {
    const focus = resolveFocus(
      signals({ view: taskView({ visibleChatIds: ['b', 'c'] }), taskAgentIds: ['b', 'c'] }),
      nameOf
    );
    expect(focus.agentId).toBeNull();
    expect(focus.why).toContain('several chats are showing');
  });

  it('ignores a chat the conductor cannot address', () => {
    expect(
      resolveFocus(
        signals({ view: taskView({ activeChatId: 'x', visibleChatIds: ['x'] }) }),
        nameOf
      )
    ).toMatchObject({ agentId: null, surface: 'task-view' });
  });
});

describe('resolveFocus elsewhere', () => {
  it('is nobody on a view with no agent', () => {
    const view: WorkbenchView = { kind: 'other', viewId: 'settings' };
    const focus = resolveFocus(signals({ view, taskAgentIds: ['a'] }), nameOf);
    expect(focus).toMatchObject({ agentId: null, surface: 'none' });
    expect(focusLine(focus, view, nameOf)).toBe(
      'Focused agent: none (settings view: no agent is in front)'
    );
  });
});

describe('callFocus', () => {
  it('is the caller, or nobody when the caller is gone', () => {
    expect(callFocus('a')).toMatchObject({ agentId: 'a', surface: 'call' });
    expect(callFocus(null)).toMatchObject({ agentId: null, surface: 'call' });
  });
});

describe('focusLine', () => {
  it('names the agent and the surface the reading comes from', () => {
    const view = taskView({ activeChatId: 'b' });
    const focus = resolveFocus(signals({ view, taskAgentIds: ['b'] }), nameOf);
    expect(focusLine(focus, view, nameOf)).toBe(
      'Focused agent: Bravo (task view: its chat is the active tab)'
    );
    expect(focusLine(callFocus('c'), view, nameOf)).toBe(
      'Focused agent: Cedar (call: the developer picked up its call)'
    );
  });
});
