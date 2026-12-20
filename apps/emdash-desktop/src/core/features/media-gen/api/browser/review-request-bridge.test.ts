import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReviewRequest } from '../contract';

const mocks = vi.hoisted(() => ({
  openReview: vi.fn(),
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
}));

vi.mock('@emdash/ui/react/primitives', () => ({ toast: mocks.toast }));
vi.mock('@core/features/agent-roster/contributions/browser/app-stores', () => ({
  getAgentRosterStore: () => ({ spokenName: () => 'Nova' }),
}));
vi.mock('@core/primitives/logging/browser/logger', () => ({ log: { warn: vi.fn() } }));
vi.mock('./client', () => ({ getMediaGenClient: vi.fn() }));
vi.mock('./open-review', () => ({ openReview: mocks.openReview }));

const { handleReviewRequest } = await import('./review-request-bridge');

const review = {
  projectId: 'p1',
  workspaceId: 'ws1',
  taskId: 't1',
  reviewId: 'r1',
  title: 'Logo ideas',
};

const request: ReviewRequest = {
  id: 'q-1',
  at: '2026-12-18T00:00:00.000Z',
  conversationId: 'c1',
  review,
  round: 1,
  itemCount: 3,
};

const inPlace = { surface: 'task', projectId: 'p1', taskId: 't1', navigate: false };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.openReview.mockResolvedValue({ placement: inPlace, opened: true });
});

describe('handleReviewRequest', () => {
  it('opens the board beside the agent when its task is on screen, and says so', async () => {
    const ack = await handleReviewRequest(request);

    expect(mocks.openReview).toHaveBeenCalledWith(review, { reveal: false });
    expect(ack).toEqual({
      outcome: 'opened',
      message:
        'Opened the review "Logo ideas" for the developer in a pane beside you. Their feedback arrives as a message starting with "[Maestro media review r1"; end your turn or call media_get_feedback to wait.',
    });
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('offers the board as a toast elsewhere and opens it only when the developer asks', async () => {
    mocks.openReview.mockResolvedValue({ placement: { surface: 'offer' }, opened: false });
    const ack = await handleReviewRequest(request);

    expect(ack.outcome).toBe('offered');
    expect(ack.message).toBe(
      'The review "Logo ideas" is offered to the developer in Maestro; they have not opened it yet. Tell them it is waiting. Their feedback arrives as a message starting with "[Maestro media review r1".'
    );
    expect(mocks.openReview).toHaveBeenCalledTimes(1);
    const [title, options] = mocks.toast.mock.calls[0] as [
      string,
      {
        id: string;
        description: string;
        duration: number;
        action: { label: string; onClick: () => void };
      },
    ];
    expect(title).toBe('Nova has 3 items for you to review');
    expect(options).toMatchObject({
      id: 'media-review:r1',
      description: 'Logo ideas',
      duration: 60_000,
    });
    expect(options.action.label).toBe('Review');

    mocks.openReview.mockResolvedValue({ placement: { ...inPlace, navigate: true }, opened: true });
    options.action.onClick();
    await vi.waitFor(() =>
      expect(mocks.openReview).toHaveBeenLastCalledWith(review, { reveal: true })
    );
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it('tells the developer when the board they asked for does not open', async () => {
    mocks.openReview.mockResolvedValue({ placement: { surface: 'offer' }, opened: false });
    await handleReviewRequest({ ...request, itemCount: 1 });
    const [title, options] = mocks.toast.mock.calls[0] as [
      string,
      { action: { onClick: () => void } },
    ];
    expect(title).toBe('Nova has 1 item for you to review');

    mocks.openReview.mockResolvedValue({ placement: inPlace, opened: false });
    options.action.onClick();
    await vi.waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith('Could not open Logo ideas')
    );
  });

  it('tells the agent the truth when the board did not come up', async () => {
    const failed = {
      outcome: 'failed',
      message:
        'Maestro could not show the review "Logo ideas". It is saved; the developer can open it later, and media_get_feedback still works.',
    };
    mocks.openReview.mockResolvedValue({ placement: inPlace, opened: false });
    expect(await handleReviewRequest(request)).toEqual(failed);

    mocks.openReview.mockRejectedValue(new Error('store gone'));
    expect(await handleReviewRequest(request)).toEqual(failed);
  });
});
