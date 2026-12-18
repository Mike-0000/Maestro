import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  view: { viewId: 'canvas', params: {} as Record<string, string> },
  navigate: vi.fn(),
  openTaskTabBeside: vi.fn(),
}));

vi.mock('@core/features/canvas/contributions/views', () => ({ canvasViewDef: { id: 'canvas' } }));
vi.mock('@core/features/tasks/contributions/views', () => ({
  taskViewDef: Object.assign(
    (params: { projectId: string; taskId: string }) => ({ viewId: 'task', params }),
    { id: 'task' }
  ),
}));
vi.mock('@core/features/workbench/api/browser/task-composition-selectors', () => ({
  openTaskTabBeside: mocks.openTaskTabBeside,
}));
vi.mock('@core/primitives/navigation/browser/navigation-selectors', () => ({
  getNavigation: () => ({ currentRef: mocks.view, navigate: mocks.navigate }),
}));
vi.mock('@core/primitives/logging/browser/logger', () => ({ log: { warn: vi.fn() } }));

const { MEDIA_REVIEW_TAB_KIND, openReview, placeReview, viewOnScreen } =
  await import('./open-review');

const ref = {
  projectId: 'p1',
  workspaceId: 'ws1',
  taskId: 't1',
  reviewId: 'r1',
  title: 'Logo ideas',
};

function show(viewId: string, params: Record<string, string> = {}): void {
  mocks.view = { viewId, params };
}

beforeEach(() => {
  vi.clearAllMocks();
  show('canvas');
  mocks.openTaskTabBeside.mockResolvedValue(true);
});

afterEach(() => vi.useRealTimers());

describe('viewOnScreen', () => {
  it('names the canvas, a task view, and everything else', () => {
    expect(viewOnScreen()).toEqual({ kind: 'canvas' });
    show('task', { projectId: 'p1', taskId: 't1' });
    expect(viewOnScreen()).toEqual({ kind: 'task', projectId: 'p1', taskId: 't1' });
    show('task', { projectId: 'p1' });
    expect(viewOnScreen()).toEqual({ kind: 'other' });
    show('settings');
    expect(viewOnScreen()).toEqual({ kind: 'other' });
  });
});

describe('placeReview', () => {
  const own = { surface: 'task', projectId: 'p1', taskId: 't1' };

  it("opens in place when the review's own task view is on screen", () => {
    const view = { kind: 'task', projectId: 'p1', taskId: 't1' } as const;
    expect(placeReview(view, ref)).toEqual({ ...own, navigate: false });
    expect(placeReview(view, ref, { reveal: true })).toEqual({ ...own, navigate: false });
  });

  it('offers it anywhere else unless the developer asked for it', () => {
    for (const view of [
      { kind: 'canvas' },
      { kind: 'other' },
      { kind: 'task', projectId: 'p1', taskId: 't2' },
    ] as const) {
      expect(placeReview(view, ref)).toEqual({ surface: 'offer' });
      expect(placeReview(view, ref, { reveal: false })).toEqual({ surface: 'offer' });
      expect(placeReview(view, ref, { reveal: true })).toEqual({ ...own, navigate: true });
    }
  });
});

describe('openReview', () => {
  it('opens a tab beside the agent when its task view is on screen', async () => {
    show('task', { projectId: 'p1', taskId: 't1' });
    const result = await openReview(ref);

    expect(result).toEqual({
      placement: { surface: 'task', projectId: 'p1', taskId: 't1', navigate: false },
      opened: true,
    });
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.openTaskTabBeside).toHaveBeenCalledWith('p1', 't1', MEDIA_REVIEW_TAB_KIND, ref);
  });

  it('does nothing but report an offer while the developer is elsewhere', async () => {
    const result = await openReview(ref, { reveal: false });

    expect(result).toEqual({ placement: { surface: 'offer' }, opened: false });
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.openTaskTabBeside).not.toHaveBeenCalled();
  });

  it('navigates to the task view first when the developer asked for the review', async () => {
    const result = await openReview(ref, { reveal: true });

    expect(mocks.navigate).toHaveBeenCalledWith({
      viewId: 'task',
      params: { projectId: 'p1', taskId: 't1' },
    });
    expect(mocks.openTaskTabBeside).toHaveBeenCalledWith('p1', 't1', 'media-review', ref);
    expect(result.opened).toBe(true);
  });

  it('reports a tab that failed or never came up as not opened', async () => {
    show('task', { projectId: 'p1', taskId: 't1' });
    mocks.openTaskTabBeside.mockRejectedValue(new Error('no pane'));
    expect((await openReview(ref)).opened).toBe(false);

    vi.useFakeTimers();
    mocks.openTaskTabBeside.mockReturnValue(new Promise(() => {}));
    const pending = openReview(ref);
    await vi.advanceTimersByTimeAsync(6_000);
    expect((await pending).opened).toBe(false);
  });
});
