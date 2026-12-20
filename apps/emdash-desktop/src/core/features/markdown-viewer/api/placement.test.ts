import { describe, expect, it } from 'vitest';
import { placeMarkdown, placementMessage } from './placement';

const source = { projectId: 'p1', taskId: 't1' };

describe('placeMarkdown', () => {
  it("opens beside the agent in its own task's view", () => {
    expect(placeMarkdown({ kind: 'task', projectId: 'p1', taskId: 't1' }, source)).toEqual({
      surface: 'task',
      projectId: 'p1',
      taskId: 't1',
      navigate: false,
    });
  });

  it("never opens in another task's view: the file goes to its own task", () => {
    const other = { kind: 'task', projectId: 'p2', taskId: 't9' } as const;
    // An agent presenting it leaves the developer where they are.
    expect(placeMarkdown(other, source, { reveal: false })).toEqual({
      surface: 'task',
      projectId: 'p1',
      taskId: 't1',
      navigate: false,
      elsewhere: true,
    });
    // The developer asking for it is taken there.
    expect(placeMarkdown(other, source)).toEqual({
      surface: 'task',
      projectId: 'p1',
      taskId: 't1',
      navigate: true,
    });
  });

  it("goes to the agent's task view from a view that holds no agent windows", () => {
    expect(placeMarkdown({ kind: 'other' }, source)).toEqual({
      surface: 'task',
      projectId: 'p1',
      taskId: 't1',
      navigate: true,
    });
  });
});

describe('placementMessage', () => {
  it('tells the agent where the file went', () => {
    expect(
      placementMessage('plan.md', { surface: 'task', projectId: 'p', taskId: 't', navigate: false })
    ).toBe('Opened plan.md for the developer in a pane beside the agent.');
    expect(
      placementMessage('plan.md', {
        surface: 'task',
        projectId: 'p',
        taskId: 't',
        navigate: false,
        elsewhere: true,
      })
    ).toMatch(/in its own task view\. The developer is looking at another task/);
  });
});
