import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  view: { viewId: 'task', params: { projectId: 'p1', taskId: 't1' } as Record<string, string> },
  navigate: vi.fn(),
  openTaskTabBeside: vi.fn(),
  resolve: vi.fn(),
  provisioned: { workspaceId: 'ws1' } as { workspaceId: string } | undefined,
}));

vi.mock('@core/features/tasks/contributions/views', () => ({
  taskViewDef: Object.assign(
    (params: { projectId: string; taskId: string }) => ({ viewId: 'task', params }),
    { id: 'task' }
  ),
}));
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskStore: () => ({}),
  asProvisioned: () => mocks.provisioned,
}));
vi.mock('@core/features/workbench/api/browser/task-composition-selectors', () => ({
  openTaskTabBeside: mocks.openTaskTabBeside,
}));
vi.mock('@core/primitives/navigation/browser/navigation-selectors', () => ({
  getNavigation: () => ({ currentRef: mocks.view, navigate: mocks.navigate }),
}));
vi.mock('@core/primitives/logging/browser/logger', () => ({ log: { warn: vi.fn() } }));
vi.mock('./client', () => ({
  getMarkdownViewerClient: async () => ({ resolve: mocks.resolve }),
}));

const { openAgentMarkdownLink, openMarkdownDoc, openMarkdownPath } =
  await import('./open-markdown-doc');

const doc = {
  projectId: 'p1',
  workspaceId: 'ws1',
  taskId: 't1',
  path: '/repo/docs/plan.md',
  title: 'plan.md',
};

function show(viewId: string, params: Record<string, string> = {}): void {
  mocks.view = { viewId, params };
}

beforeEach(() => {
  vi.clearAllMocks();
  show('task', { projectId: 'p1', taskId: 't1' });
  mocks.provisioned = { workspaceId: 'ws1' };
  mocks.openTaskTabBeside.mockResolvedValue(true);
  mocks.resolve.mockResolvedValue({
    success: true,
    data: { path: '/repo/docs/plan.md', name: 'plan.md' },
  });
});

afterEach(() => vi.useRealTimers());

describe('openMarkdownDoc', () => {
  it("opens beside the agent while its own task's view is on screen", async () => {
    const result = await openMarkdownDoc(doc, { reveal: false });

    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.openTaskTabBeside).toHaveBeenCalledWith('p1', 't1', 'markdown', doc);
    expect(result).toEqual({
      placement: { surface: 'task', projectId: 'p1', taskId: 't1', navigate: false },
      opened: true,
    });
  });

  it("opens a presented file in its own task's view, not the other task on screen", async () => {
    show('task', { projectId: 'p2', taskId: 't9' });
    const result = await openMarkdownDoc(doc, { reveal: false });

    expect(mocks.openTaskTabBeside).toHaveBeenCalledWith('p1', 't1', 'markdown', doc);
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(result.placement).toEqual({
      surface: 'task',
      projectId: 'p1',
      taskId: 't1',
      navigate: false,
      elsewhere: true,
    });
  });

  it("takes the developer to the file's own task when they asked for it", async () => {
    show('task', { projectId: 'p2', taskId: 't9' });
    await openMarkdownDoc(doc);

    expect(mocks.navigate).toHaveBeenCalledWith({
      viewId: 'task',
      params: { projectId: 'p1', taskId: 't1' },
    });
    expect(mocks.openTaskTabBeside).toHaveBeenCalledWith('p1', 't1', 'markdown', doc);
  });

  it("opens the agent's task view from a view that holds no agent windows", async () => {
    show('settings');
    const result = await openMarkdownDoc(doc);

    expect(mocks.navigate).toHaveBeenCalledWith({
      viewId: 'task',
      params: { projectId: 'p1', taskId: 't1' },
    });
    expect(mocks.openTaskTabBeside).toHaveBeenCalledWith('p1', 't1', 'markdown', doc);
    expect(result.opened).toBe(true);
  });

  it('reports a tab that the task view refused, or that did not open in time', async () => {
    show('task', { projectId: 'p1', taskId: 't1' });
    mocks.openTaskTabBeside.mockResolvedValue(false);
    expect((await openMarkdownDoc(doc)).opened).toBe(false);

    mocks.openTaskTabBeside.mockRejectedValue(new Error('layout gone'));
    expect((await openMarkdownDoc(doc)).opened).toBe(false);

    vi.useFakeTimers();
    mocks.openTaskTabBeside.mockReturnValue(new Promise(() => {}));
    const pending = openMarkdownDoc(doc);
    await vi.advanceTimersByTimeAsync(6_000);
    expect((await pending).opened).toBe(false);
  });
});

describe('openMarkdownPath', () => {
  const workspace = { projectId: 'p1', workspaceId: 'ws1', taskId: 't1' };

  it('opens the file the main process resolved, under its real path and name', async () => {
    mocks.resolve.mockResolvedValue({
      success: true,
      data: { path: '/repo/docs/notes/design.md', name: 'design.md' },
    });
    const opened = await openMarkdownPath(workspace, './notes/design.md', {
      from: '/repo/docs/plan.md',
    });

    expect(opened).toBe(true);
    expect(mocks.resolve).toHaveBeenCalledWith({
      projectId: 'p1',
      workspaceId: 'ws1',
      path: './notes/design.md',
      from: '/repo/docs/plan.md',
    });
    expect(mocks.openTaskTabBeside).toHaveBeenCalledWith('p1', 't1', 'markdown', {
      ...workspace,
      path: '/repo/docs/notes/design.md',
      title: 'design.md',
    });
  });

  it('opens nothing for a path the main process refuses', async () => {
    mocks.resolve.mockResolvedValue({
      success: false,
      error: { code: 'outside-roots', message: 'Outside.' },
    });
    expect(await openMarkdownPath(workspace, '../secret.md')).toBe(false);
    expect(mocks.openTaskTabBeside).not.toHaveBeenCalled();
  });

  it('does not ask about a file that is not Markdown', async () => {
    expect(await openMarkdownPath(workspace, 'src/app.ts')).toBe(false);
    expect(mocks.resolve).not.toHaveBeenCalled();
  });

  it('answers false when the check itself fails', async () => {
    mocks.resolve.mockRejectedValue(new Error('wire closed'));
    expect(await openMarkdownPath(workspace, 'plan.md')).toBe(false);
  });
});

describe('openAgentMarkdownLink', () => {
  it("checks the path against the task's workspace", async () => {
    const opened = await openAgentMarkdownLink({ projectId: 'p1', taskId: 't1' }, 'docs/plan.md');
    expect(opened).toBe(true);
    expect(mocks.resolve).toHaveBeenCalledWith({
      projectId: 'p1',
      workspaceId: 'ws1',
      path: 'docs/plan.md',
    });
    expect(mocks.openTaskTabBeside).toHaveBeenCalledWith('p1', 't1', 'markdown', doc);
  });

  it('opens nothing for a task with no workspace yet', async () => {
    mocks.provisioned = undefined;
    expect(await openAgentMarkdownLink({ projectId: 'p1', taskId: 't1' }, 'plan.md')).toBe(false);
    expect(mocks.resolve).not.toHaveBeenCalled();
  });
});
