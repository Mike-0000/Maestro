import { describe, expect, it } from 'vitest';
import { filePlacementPhrase, placeWorkspaceFile, workspaceFileName } from './file-placement';

const file = { projectId: 'p1', taskId: 't1' };

describe('placeWorkspaceFile', () => {
  it('opens a canvas window while the canvas is on screen', () => {
    expect(placeWorkspaceFile({ kind: 'canvas' }, file)).toEqual({ surface: 'canvas' });
  });

  it("opens beside the agent when its own task's view is on screen", () => {
    expect(placeWorkspaceFile({ kind: 'task', projectId: 'p1', taskId: 't1' }, file)).toEqual({
      surface: 'task',
      projectId: 'p1',
      taskId: 't1',
      navigate: false,
    });
  });

  it("goes to the file's own task when another task is on screen", () => {
    expect(placeWorkspaceFile({ kind: 'task', projectId: 'p1', taskId: 't9' }, file)).toEqual({
      surface: 'task',
      projectId: 'p1',
      taskId: 't1',
      navigate: true,
    });
  });

  it("goes to the file's task view from a view that holds no agent windows", () => {
    expect(placeWorkspaceFile({ kind: 'other' }, file)).toEqual({
      surface: 'task',
      projectId: 'p1',
      taskId: 't1',
      navigate: true,
    });
  });
});

describe('filePlacementPhrase', () => {
  it('names the canvas window or the task pane', () => {
    expect(filePlacementPhrase({ surface: 'canvas' })).toContain('canvas');
    expect(
      filePlacementPhrase({ surface: 'task', projectId: 'p1', taskId: 't1', navigate: false })
    ).toContain('task');
  });
});

describe('workspaceFileName', () => {
  it('is the base name of a POSIX or Windows path', () => {
    expect(workspaceFileName('/repo/app/.env.local')).toBe('.env.local');
    expect(workspaceFileName('C:\\repo\\config.json')).toBe('config.json');
    expect(workspaceFileName('/repo/dir/')).toBe('dir');
  });
});
