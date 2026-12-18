import { randomBytes } from 'node:crypto';
import { createEventStreamHost } from '@emdash/wire/live';
import { mediaGenContract, type ReviewAck, type ReviewRequest } from '../api/contract';

/** Boards agents present: every window subscribes and opens or offers the board. */
export const reviewRequestEvents = createEventStreamHost(mediaGenContract.reviewRequests);

/** A review was presented, drafted or submitted, or its delivery changed: windows reload it. */
export const reviewChangeEvents = createEventStreamHost(mediaGenContract.reviewChanges);

export type ReviewChange = {
  readonly workspaceId: string;
  readonly reviewId: string;
  readonly change: 'presented' | 'draft' | 'submitted' | 'delivery';
};

export function emitReviewChange(change: ReviewChange): void {
  reviewChangeEvents.emit(undefined, { ...change });
}

/** How long a `media_present_review` call waits for a window to say what it did with the board. */
const ACK_TIMEOUT_MS = 8_000;

function notPickedUp(title: string): ReviewAck {
  return {
    outcome: 'failed',
    message: `Maestro saved the review "${title}", but no Maestro window picked it up, so the developer has not seen it yet. The window may be closed or still starting. The developer can open it later, and media_get_feedback still works.`,
  };
}

/**
 * Takes a stored review from an agent's `media_present_review` call to the windows and brings
 * back what a window did with it, as the tool result. The event stream does not buffer, so a
 * request no window acknowledges within 8 s is reported as not picked up; the review stays
 * saved either way.
 */
export class ReviewHub {
  private readonly waiting = new Map<string, (ack: ReviewAck) => void>();

  constructor(
    private readonly emit: (request: ReviewRequest) => void,
    private readonly ackTimeoutMs = ACK_TIMEOUT_MS
  ) {}

  present(input: Omit<ReviewRequest, 'id' | 'at'>): Promise<ReviewAck> {
    const request: ReviewRequest = {
      ...input,
      id: `rq-${randomBytes(4).toString('hex')}`,
      at: new Date().toISOString(),
    };
    return new Promise<ReviewAck>((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(request.id);
        resolve(notPickedUp(input.review.title));
      }, this.ackTimeoutMs);
      this.waiting.set(request.id, (ack) => {
        clearTimeout(timer);
        this.waiting.delete(request.id);
        resolve(ack);
      });
      try {
        this.emit(request);
      } catch {
        clearTimeout(timer);
        this.waiting.delete(request.id);
        resolve(notPickedUp(input.review.title));
      }
    });
  }

  /**
   * What a window did with a request (`acknowledgeReviewRequest`). False when the tool call
   * already gave up waiting or another window answered first.
   */
  acknowledge(id: string, ack: ReviewAck): boolean {
    const resolve = this.waiting.get(id);
    if (!resolve) return false;
    resolve(ack);
    return true;
  }
}

export const reviewHub = new ReviewHub((request) => reviewRequestEvents.emit(undefined, request));
