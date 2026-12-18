import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReviewDetail, ReviewFeedback, ReviewRecord } from '../../api/types';
import {
  DRAFT_SAVE_DELAY_MS,
  ReviewBoardStore,
  type ReviewBoardClient,
} from './review-board-store';

const REF = { projectId: 'p1', workspaceId: 'ws1', reviewId: 'r2' };

function record(overrides: Partial<ReviewRecord> = {}): ReviewRecord {
  return {
    schemaVersion: 1,
    id: 'r2',
    title: 'Hero sprites',
    createdAt: '2026-12-18T10:00:00.000Z',
    conversationId: 'c1',
    taskId: 't1',
    projectId: 'p1',
    workspaceId: 'ws1',
    agentName: 'Claude',
    parentReviewId: 'r1',
    round: 2,
    items: [
      { id: 'a', path: '.maestro/media/a.png', kind: 'image', label: 'Idle' },
      { id: 'b', path: '.maestro/media/b.png', kind: 'image', label: 'Run' },
      { id: 'c', path: '.maestro/media/c.mp4', kind: 'video', label: 'Jump' },
    ],
    status: 'pending',
    ...overrides,
  };
}

function detail(overrides: Partial<ReviewRecord> = {}): ReviewDetail {
  return {
    review: record(overrides),
    lineage: [
      {
        id: 'r1',
        title: 'Hero sprites',
        round: 1,
        createdAt: '2026-12-18T09:00:00.000Z',
        status: 'submitted',
        itemCount: 2,
        liked: 1,
        disliked: 1,
      },
      {
        id: 'r2',
        title: 'Hero sprites',
        round: 2,
        createdAt: '2026-12-18T10:00:00.000Z',
        status: 'pending',
        itemCount: 3,
        parentReviewId: 'r1',
        liked: 0,
        disliked: 0,
      },
    ],
    missing: [],
  };
}

type ChangeListener = (event: {
  workspaceId: string;
  reviewId: string;
  change: 'presented' | 'draft' | 'submitted' | 'delivery';
}) => void;

function fakeClient(initial: ReviewDetail = detail()) {
  let current = initial;
  let listener: ChangeListener | undefined;
  const unsubscribe = vi.fn();
  const client = {
    getReview: vi.fn(async (input: { reviewId: string }) => {
      if (input.reviewId === 'r1') {
        const first = detail({
          id: 'r1',
          round: 1,
          status: 'submitted',
          items: current.review.items.slice(0, 2),
          feedback: {
            items: { a: { verdict: 'up', comment: 'Good' }, b: { verdict: 'down', comment: '' } },
            overall: 'Closer',
            submittedAt: '2026-12-18T09:30:00.000Z',
          },
        });
        return { success: true as const, data: first };
      }
      return { success: true as const, data: current };
    }),
    saveFeedbackDraft: vi.fn(async () => ({
      success: true as const,
      data: { saved: true as const },
    })),
    submitFeedback: vi.fn(async (input: { feedback: ReviewFeedback }) => {
      current = detail({
        status: 'submitted',
        feedback: { ...input.feedback, submittedAt: '2026-12-18T10:05:00.000Z' },
        delivery: { state: 'message', at: '2026-12-18T10:05:01.000Z' },
      });
      return { success: true as const, data: current };
    }),
    redeliverFeedback: vi.fn(async () => ({ success: true as const, data: current })),
    readAsset: vi.fn(async () => ({
      success: true as const,
      data: {
        meta: { mimeType: 'image/png' },
        bytes: async () => new Uint8Array([137, 80, 78, 71]),
      },
    })),
    reviewChanges: {
      subscribe: vi.fn(async (_key: undefined, options: { onEvent: ChangeListener }) => {
        listener = options.onEvent;
        return unsubscribe;
      }),
    },
  } satisfies ReviewBoardClient;
  return {
    client,
    unsubscribe,
    setCurrent: (next: ReviewDetail) => {
      current = next;
    },
    emit: (event: Parameters<ChangeListener>[0]) => listener?.(event),
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  await vi.advanceTimersByTimeAsync(0);
}

describe('ReviewBoardStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(initial?: ReviewDetail) {
    const fake = fakeClient(initial);
    let urlCount = 0;
    const revoke = vi.fn();
    const store = new ReviewBoardStore(REF, {
      getClient: async () => fake.client,
      createObjectUrl: () => `blob:${(urlCount += 1)}`,
      revokeObjectUrl: revoke,
    });
    return { store, fake, revoke };
  }

  it('loads the review and its saved draft', async () => {
    const { store } = setup(
      detail({ draft: { items: { a: { verdict: 'up', comment: 'nice' } }, overall: '' } })
    );
    store.start();
    await settle();
    expect(store.load).toEqual({ status: 'ready' });
    expect(store.itemFeedback('a')).toEqual({ verdict: 'up', comment: 'nice' });
    expect(store.counts).toEqual({ liked: 1, disliked: 0, unrated: 2 });
    expect(store.status).toEqual({ kind: 'waiting' });
  });

  it('toggles a verdict, switches it and clears it when chosen again', async () => {
    const { store } = setup();
    store.start();
    await settle();

    expect(store.canSend).toBe(false);
    store.setVerdict('a', 'up');
    expect(store.itemFeedback('a').verdict).toBe('up');
    expect(store.canSend).toBe(true);

    store.setVerdict('a', 'down');
    expect(store.itemFeedback('a').verdict).toBe('down');
    expect(store.counts).toEqual({ liked: 0, disliked: 1, unrated: 2 });

    store.setVerdict('a', 'down');
    expect(store.itemFeedback('a').verdict).toBeNull();
    expect(store.counts).toEqual({ liked: 0, disliked: 0, unrated: 3 });
    expect(store.canSend).toBe(false);
  });

  it('counts likes and dislikes across items', async () => {
    const { store } = setup();
    store.start();
    await settle();
    store.setVerdict('a', 'up');
    store.setVerdict('b', 'up');
    store.setVerdict('c', 'down');
    expect(store.counts).toEqual({ liked: 2, disliked: 1, unrated: 0 });
  });

  it('enables sending on a comment alone', async () => {
    const { store } = setup();
    store.start();
    await settle();
    store.setOverall('   ');
    expect(store.canSend).toBe(false);
    store.setComment('b', 'Arms too long');
    expect(store.canSend).toBe(true);
  });

  it('saves the draft once, a moment after the last of several changes', async () => {
    const { store, fake } = setup();
    store.start();
    await settle();

    store.setVerdict('a', 'up');
    await vi.advanceTimersByTimeAsync(DRAFT_SAVE_DELAY_MS - 100);
    store.setComment('a', 'Keep');
    await vi.advanceTimersByTimeAsync(DRAFT_SAVE_DELAY_MS - 100);
    store.setOverall('Mostly there');
    expect(fake.client.saveFeedbackDraft).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(DRAFT_SAVE_DELAY_MS);
    expect(fake.client.saveFeedbackDraft).toHaveBeenCalledTimes(1);
    expect(fake.client.saveFeedbackDraft).toHaveBeenCalledWith({
      ...REF,
      feedback: { items: { a: { verdict: 'up', comment: 'Keep' } }, overall: 'Mostly there' },
    });
  });

  it('saves a pending draft when it is disposed', async () => {
    const { store, fake } = setup();
    store.start();
    await settle();
    store.setComment('c', 'Too fast');
    store.dispose();
    await settle();
    expect(fake.client.saveFeedbackDraft).toHaveBeenCalledTimes(1);
    expect(fake.unsubscribe).toHaveBeenCalled();
  });

  it('submits the feedback and turns read-only', async () => {
    const { store, fake } = setup();
    store.start();
    await settle();
    store.setVerdict('a', 'up');
    store.setOverall('Ship the first');

    const sent = await store.submit();
    expect(sent).toBe(true);
    expect(fake.client.submitFeedback).toHaveBeenCalledWith({
      ...REF,
      feedback: { items: { a: { verdict: 'up', comment: '' } }, overall: 'Ship the first' },
    });
    expect(store.readOnly).toBe(true);
    expect(store.canSend).toBe(false);
    expect(store.status.kind).toBe('sent');

    // Edits after sending are ignored, and the pending save never fires.
    store.setVerdict('b', 'down');
    expect(store.itemFeedback('b').verdict).toBeNull();
    await vi.advanceTimersByTimeAsync(DRAFT_SAVE_DELAY_MS * 2);
    expect(fake.client.saveFeedbackDraft).not.toHaveBeenCalled();
  });

  it('keeps the board editable and says why when sending fails', async () => {
    const { store, fake } = setup();
    fake.client.submitFeedback.mockResolvedValueOnce({
      success: false as const,
      error: { code: 'unknown-review', message: 'The review is gone.' },
    } as never);
    store.start();
    await settle();
    store.setVerdict('a', 'up');
    expect(await store.submit()).toBe(false);
    expect(store.actionError).toBe('The review is gone.');
    expect(store.readOnly).toBe(false);
  });

  it('reloads on a change event for its review only', async () => {
    const { store, fake } = setup();
    store.start();
    await settle();
    expect(fake.client.getReview).toHaveBeenCalledTimes(1);

    fake.emit({ workspaceId: 'ws1', reviewId: 'other', change: 'presented' });
    fake.emit({ workspaceId: 'ws2', reviewId: 'r2', change: 'submitted' });
    await settle();
    expect(fake.client.getReview).toHaveBeenCalledTimes(1);

    fake.setCurrent(
      detail({
        status: 'submitted',
        feedback: {
          items: {},
          overall: 'From another window',
          submittedAt: '2026-12-18T11:00:00Z',
        },
        delivery: { state: 'undelivered', at: '2026-12-18T11:00:01Z', detail: 'Agent closed' },
      })
    );
    fake.emit({ workspaceId: 'ws1', reviewId: 'r2', change: 'submitted' });
    await settle();
    expect(fake.client.getReview).toHaveBeenCalledTimes(2);
    expect(store.readOnly).toBe(true);
    expect(store.shownFeedback.overall).toBe('From another window');
    expect(store.status).toEqual({ kind: 'undelivered', detail: 'Agent closed' });
  });

  it('keeps unsaved typing when a reload arrives', async () => {
    const { store, fake } = setup();
    store.start();
    await settle();
    store.setComment('a', 'typing');
    fake.emit({ workspaceId: 'ws1', reviewId: 'r2', change: 'draft' });
    await settle();
    expect(store.itemFeedback('a').comment).toBe('typing');
  });

  it('shows an earlier round read-only and returns to the current one', async () => {
    const { store } = setup();
    store.start();
    await settle();
    store.viewRound('r1');
    expect(store.readOnly).toBe(true);
    await settle();
    expect(store.shown?.review.id).toBe('r1');
    expect(store.counts).toEqual({ liked: 1, disliked: 1, unrated: 0 });
    expect(store.itemFeedback('a')).toEqual({ verdict: 'up', comment: 'Good' });

    store.backToCurrent();
    expect(store.shown?.review.id).toBe('r2');
    expect(store.readOnly).toBe(false);
  });

  it('reads a media file once into an object URL and frees it on dispose', async () => {
    const { store, fake, revoke } = setup();
    store.start();
    await settle();
    store.loadAsset('.maestro/media/a.png');
    store.loadAsset('.maestro/media/a.png');
    await settle();
    expect(fake.client.readAsset).toHaveBeenCalledTimes(1);
    expect(store.asset('.maestro/media/a.png')).toEqual({
      status: 'ready',
      url: 'blob:1',
      mimeType: 'image/png',
    });
    store.dispose();
    expect(revoke).toHaveBeenCalledWith('blob:1');
  });

  it('revokes the earlier object URL when a file is read again', async () => {
    const { store, revoke } = setup();
    store.start();
    await settle();
    store.loadAsset('.maestro/media/a.png');
    await settle();
    expect(store.asset('.maestro/media/a.png')).toMatchObject({ url: 'blob:1' });

    store.reloadAsset('.maestro/media/a.png');
    expect(revoke).toHaveBeenCalledWith('blob:1');
    await settle();
    expect(store.asset('.maestro/media/a.png')).toMatchObject({ url: 'blob:2' });
    expect(revoke).toHaveBeenCalledTimes(1);

    // Dispose frees only what is still held.
    store.dispose();
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(revoke).toHaveBeenLastCalledWith('blob:2');
  });

  it('retries a failed read once before showing the error', async () => {
    const { store, fake } = setup();
    fake.client.readAsset.mockResolvedValue({
      success: false as const,
      error: { code: 'unreadable', message: 'The file could not be read.' },
    } as never);
    store.start();
    await settle();
    store.loadAsset('.maestro/media/b.png');
    await settle();
    expect(fake.client.readAsset).toHaveBeenCalledTimes(2);
    expect(store.asset('.maestro/media/b.png')).toEqual({
      status: 'error',
      message: 'The file could not be read.',
    });
  });
});
