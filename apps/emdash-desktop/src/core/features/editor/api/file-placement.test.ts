import { describe, expect, it } from 'vitest';
import { filePlacementPhrase, placeWorkspaceFile, workspaceFileName } from './file-placement';

const file = { projectId: 'p1', taskId: 't1' };

describe('placeWorkspaceFile', () => {
  it("opens beside the agent when its own task's view is on screen", () => {
    expect(placeWorkspaceFile({ kind: 'task', projectId: 'p1', taskId: 't1' }, file)).toEqual({
      surface: 'task',
      projectId: 'p1',
      taskId: 't1',
      navigate: false,
    });
  });

  it("never opens in another task's view: the file goes to its own task", () => {
    const other = { kind: 'task', projectId: 'p1', taskId: 't9' } as const;
    // An agent presenting it leaves the developer where they are.
    expect(placeWorkspaceFile(other, file, { reveal: false })).toEqual({
      surface: 'task',
      projectId: 'p1',
      taskId: 't1',
      navigate: false,
      elsewhere: true,
    });
    // The developer asking for it is taken there.
    expect(placeWorkspaceFile(other, file)).toEqual({
      surface: 'task',
      projectId: 'p1',
      taskId: 't1',
      navigate: true,
    });
  });

  it("goes to the file's task view from a view that holds no agent windows", () => {
    expect(placeWorkspaceFile({ kind: 'other' }, file, { reveal: false })).toEqual({
      surface: 'task',
      projectId: 'p1',
      taskId: 't1',
      navigate: true,
    });
  });
});

describe('filePlacementPhrase', () => {
  it('names the task pane, and says when the developer is not looking at it', () => {
    const beside = { surface: 'task', projectId: 'p1', taskId: 't1', navigate: false } as const;
    expect(filePlacementPhrase(beside)).toBe("in an editor pane in the agent's task view");
    expect(filePlacementPhrase({ ...beside, elsewhere: true })).toContain('not looking at');
  });
});

describe('workspaceFileName', () => {
  it('is the base name of a POSIX or Windows path', () => {
    expect(workspaceFileName('/repo/app/.env.local')).toBe('.env.local');
    expect(workspaceFileName('C:\\repo\\config.json')).toBe('config.json');
    expect(workspaceFileName('/repo/dir/')).toBe('dir');
  });
});
