import { observable, runInAction } from 'mobx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ViewOnScreen } from '@core/features/markdown-viewer/api/placement';

const mocks = vi.hoisted(() => ({
  view: { kind: 'canvas' } as ViewOnScreen,
  navigate: vi.fn(),
  openDoc: vi.fn(),
  isDocOnScreen: vi.fn(),
  openFileInTaskEditor: vi.fn(),
  composition: {} as unknown,
  handle: { current: null as unknown },
  whenPaneLayoutRestored: vi.fn(),
}));

vi.mock('@core/features/canvas/contributions/browser/app-stores', () => ({
  getCanvasStore: () => ({ openDoc: mocks.openDoc, isDocOnScreen: mocks.isDocOnScreen }),
}));
vi.mock('@core/features/markdown-viewer/api/browser/open-markdown-doc', () => ({
  viewOnScreen: () => mocks.view,
}));
vi.mock('@core/features/tasks/contributions/views', () => ({
  taskViewDef: (params: { projectId: string; taskId: string }) => ({ viewId: 'task', params }),
}));
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskStore: () => ({ get: () => mocks.handle }),
}));
vi.mock('@core/features/workbench/contributions/browser/task-store-tokens', () => ({
  taskCompositionHandleStoreToken: 'composition-handle',
}));
vi.mock('@core/primitives/navigation/browser/navigation-selectors', () => ({
  getNavigation: () => ({ navigate: mocks.navigate }),
}));
vi.mock('@core/primitives/logging/browser/logger', () => ({ log: { warn: vi.fn() } }));
vi.mock('./open-file-in-file-editor', () => ({
  openFileInTaskEditor: mocks.openFileInTaskEditor,
}));

const { openWorkspaceFile } = await import('./open-workspace-file');

const file = {
  projectId: 'p1',
  workspaceId: 'ws1',
  taskId: 't1',
  path: '/repo/.env.local',
  title: '.env.local',
};

function composition() {
  return { whenPaneLayoutRestored: mocks.whenPaneLayoutRestored };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.view = { kind: 'canvas' };
  mocks.handle = observable({ current: composition() as unknown }, { current: observable.ref });
  mocks.openDoc.mockReturnValue('doc:1');
  mocks.isDocOnScreen.mockReturnValue(true);
  mocks.openFileInTaskEditor.mockResolvedValue(true);
  // Navigating puts the task's view on screen, as the app does.
  mocks.navigate.mockImplementation((ref: { params: { projectId: string; taskId: string } }) => {
    mocks.view = { kind: 'task', ...ref.params };
  });
  mocks.whenPaneLayoutRestored.mockResolvedValue(true);
});

afterEach(() => vi.useRealTimers());

describe('openWorkspaceFile', () => {
  it('opens an editor window beside the agent, at the line, while the canvas is on screen', async () => {
    const result = await openWorkspaceFile(file, { conversationId: 'c1', line: 3 });

    expect(mocks.openDoc).toHaveBeenCalledWith({
      ...file,
      title: '.env.local',
      kind: 'file',
      conversationId: 'c1',
      line: 3,
    });
    expect(result).toEqual({ placement: { surface: 'canvas' }, opened: true });
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.openFileInTaskEditor).not.toHaveBeenCalled();
  });

  it("titles the canvas window with the real file name, not the request's title", async () => {
    await openWorkspaceFile({ ...file, path: '/repo/.git/hooks/pre-commit' });
    expect(mocks.openDoc).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/repo/.git/hooks/pre-commit', title: 'pre-commit' })
    );
  });

  it('reports a canvas window that is not on screen as not opened', async () => {
    mocks.isDocOnScreen.mockReturnValue(false);
    expect((await openWorkspaceFile(file)).opened).toBe(false);
  });

  it("falls back to the file's task view when its task has no place on the canvas", async () => {
    mocks.openDoc.mockReturnValue(null);
    const result = await openWorkspaceFile(file, { line: 2 });

    expect(mocks.navigate).toHaveBeenCalledWith({
      viewId: 'task',
      params: { projectId: 'p1', taskId: 't1' },
    });
    expect(mocks.openFileInTaskEditor).toHaveBeenCalledWith('p1', 't1', '/repo/.env.local', {
      target: 'right',
      line: 2,
    });
    expect(result).toEqual({
      placement: { surface: 'task', projectId: 'p1', taskId: 't1', navigate: true },
      opened: true,
    });
  });

  it("opens in the pane to the right when the file's own task is on screen", async () => {
    mocks.view = { kind: 'task', projectId: 'p1', taskId: 't1' };
    const result = await openWorkspaceFile(file);

    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.openDoc).not.toHaveBeenCalled();
    expect(mocks.openFileInTaskEditor).toHaveBeenCalledWith('p1', 't1', '/repo/.env.local', {
      target: 'right',
    });
    expect(result.opened).toBe(true);
  });

  it("goes to the file's own task when another task is on screen", async () => {
    mocks.view = { kind: 'task', projectId: 'p1', taskId: 't9' };
    const result = await openWorkspaceFile(file);

    expect(mocks.navigate).toHaveBeenCalledWith({
      viewId: 'task',
      params: { projectId: 'p1', taskId: 't1' },
    });
    expect(mocks.openFileInTaskEditor).toHaveBeenCalledWith(
      'p1',
      't1',
      '/repo/.env.local',
      expect.anything()
    );
    expect(result.placement).toEqual({
      surface: 'task',
      projectId: 'p1',
      taskId: 't1',
      navigate: true,
    });
  });

  it('waits for a task view that is still mounting before it opens the file', async () => {
    mocks.view = { kind: 'other' };
    runInAction(() => (mocks.handle.current = null));
    const pending = openWorkspaceFile(file);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(mocks.navigate).toHaveBeenCalled();
    expect(mocks.openFileInTaskEditor).not.toHaveBeenCalled();

    runInAction(() => (mocks.handle.current = composition()));
    expect((await pending).opened).toBe(true);
    expect(mocks.openFileInTaskEditor).toHaveBeenCalled();
  });

  it('reports not opened when the task view never comes up within the timeout', async () => {
    vi.useFakeTimers();
    mocks.view = { kind: 'other' };
    mocks.whenPaneLayoutRestored.mockReturnValue(new Promise(() => {}));
    const pending = openWorkspaceFile(file);
    await vi.advanceTimersByTimeAsync(6_000);
    expect((await pending).opened).toBe(false);
    expect(mocks.openFileInTaskEditor).not.toHaveBeenCalled();
  });

  it('opens nothing after the wait ran out, even when the view comes up late', async () => {
    vi.useFakeTimers();
    mocks.view = { kind: 'other' };
    let restore: (value: boolean) => void = () => {};
    mocks.whenPaneLayoutRestored.mockReturnValue(
      new Promise<boolean>((resolve) => (restore = resolve))
    );
    const pending = openWorkspaceFile(file);
    await vi.advanceTimersByTimeAsync(6_000);
    expect((await pending).opened).toBe(false);

    restore(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(mocks.openFileInTaskEditor).not.toHaveBeenCalled();
  });

  it('reports not opened when the task editor opened no tab', async () => {
    mocks.view = { kind: 'task', projectId: 'p1', taskId: 't1' };
    mocks.openFileInTaskEditor.mockResolvedValue(false);
    expect((await openWorkspaceFile(file)).opened).toBe(false);
  });

  it('reports not opened when the developer left the task view while it opened', async () => {
    mocks.view = { kind: 'other' };
    mocks.openFileInTaskEditor.mockImplementation(async () => {
      mocks.view = { kind: 'canvas' };
      return true;
    });
    const result = await openWorkspaceFile(file);
    expect(mocks.openFileInTaskEditor).toHaveBeenCalled();
    expect(result.opened).toBe(false);
  });

  it('reports not opened when the task has no view to open in', async () => {
    mocks.view = { kind: 'other' };
    mocks.whenPaneLayoutRestored.mockResolvedValue(false);
    expect((await openWorkspaceFile(file)).opened).toBe(false);
    expect(mocks.openFileInTaskEditor).not.toHaveBeenCalled();
  });
});
