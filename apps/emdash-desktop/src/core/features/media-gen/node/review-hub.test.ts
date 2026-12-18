import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReviewRequest } from '../api/contract';
import { ReviewHub } from './review-hub';

const input: Omit<ReviewRequest, 'id' | 'at'> = {
  conversationId: 'c1',
  review: {
    projectId: 'p1',
    workspaceId: 'w1',
    taskId: 't1',
    reviewId: 'r-20261218-ab12cd',
    title: 'Logo options',
  },
  round: 1,
  itemCount: 3,
};

describe('ReviewHub', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('emits the request and resolves with the window acknowledgement', async () => {
    const emitted: ReviewRequest[] = [];
    const hub = new ReviewHub((request) => emitted.push(request));
    const pending = hub.present(input);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject(input);
    expect(emitted[0]?.id).toMatch(/^rq-[0-9a-f]{8}$/);
    const id = emitted[0]?.id ?? '';
    expect(hub.acknowledge(id, { outcome: 'opened', message: 'Opened.' })).toBe(true);
    await expect(pending).resolves.toEqual({ outcome: 'opened', message: 'Opened.' });
    expect(hub.acknowledge(id, { outcome: 'offered', message: 'Late.' })).toBe(false);
  });

  it('reports a board no window picks up within 8 s as saved but not shown', async () => {
    vi.useFakeTimers();
    const emitted: ReviewRequest[] = [];
    const hub = new ReviewHub((request) => emitted.push(request));
    const pending = hub.present(input);
    await vi.advanceTimersByTimeAsync(8_000);
    const ack = await pending;
    expect(ack.outcome).toBe('failed');
    expect(ack.message).toContain('saved the review "Logo options"');
    expect(ack.message).toContain('media_get_feedback still works');
    expect(hub.acknowledge(emitted[0]?.id ?? '', { outcome: 'opened', message: 'x' })).toBe(false);
  });

  it('does not hang when emitting throws', async () => {
    const hub = new ReviewHub(() => {
      throw new Error('no stream');
    });
    await expect(hub.present(input)).resolves.toMatchObject({ outcome: 'failed' });
  });
});
