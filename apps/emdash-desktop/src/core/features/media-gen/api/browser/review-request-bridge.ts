import { toast } from '@emdash/ui/react/primitives';
import { getAgentRosterStore } from '@core/features/agent-roster/contributions/browser/app-stores';
import { log } from '@core/primitives/logging/browser/logger';
import type { ReviewAck, ReviewRequest } from '../contract';
import { getMediaGenClient, type MediaGenClient } from './client';
import { openReview } from './open-review';

/** How long an offered review stays on screen as a toast. */
const OFFER_TOAST_MS = 60_000;

/**
 * Brings agents' `media_present_review` calls from the main process to this window. A board whose
 * task view is on screen opens beside the agent at once; anywhere else it is offered as a toast
 * the developer can open. Either way the agent's tool call is told what happened.
 */
export class ReviewRequestBridge {
  private disposed = false;
  private unsubscribe: (() => void) | undefined;

  start(): void {
    void getMediaGenClient()
      .then(async (client) => {
        const stop = await client.reviewRequests.subscribe(undefined, {
          onEvent: (request) => void this.receive(client, request),
        });
        if (this.disposed) stop();
        else this.unsubscribe = stop;
      })
      .catch((error: unknown) =>
        log.warn('media review: subscribing to review requests failed', { error })
      );
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private async receive(client: MediaGenClient, request: ReviewRequest): Promise<void> {
    try {
      const ack = await handleReviewRequest(request);
      await client.acknowledgeReviewRequest({ id: request.id, ack });
    } catch (error: unknown) {
      log.warn('media review: review request failed', { error, id: request.id });
    }
  }
}

/** Opens or offers the board, and returns what the agent is told. */
export async function handleReviewRequest(request: ReviewRequest): Promise<ReviewAck> {
  const { review } = request;
  try {
    const result = await openReview(review, { reveal: false });
    if (result.placement.surface === 'offer') {
      offer(request);
      return {
        outcome: 'offered',
        message: `The review "${review.title}" is offered to the developer in Maestro; they have not opened it yet. Tell them it is waiting. Their feedback arrives as a message starting with "[Maestro media review ${review.reviewId}".`,
      };
    }
    if (result.opened) {
      return {
        outcome: 'opened',
        message: `Opened the review "${review.title}" for the developer in a pane beside you. Their feedback arrives as a message starting with "[Maestro media review ${review.reviewId}"; end your turn or call media_get_feedback to wait.`,
      };
    }
  } catch (error: unknown) {
    log.warn('media review: showing a review failed', { error, id: request.id });
  }
  return {
    outcome: 'failed',
    message: `Maestro could not show the review "${review.title}". It is saved; the developer can open it later, and media_get_feedback still works.`,
  };
}

/** A toast whose button brings the board, and its task view, in front of the developer. */
function offer(request: ReviewRequest): void {
  const { review, conversationId, itemCount } = request;
  const items = itemCount === 1 ? '1 item' : `${itemCount} items`;
  toast(`${getAgentRosterStore().spokenName(conversationId)} has ${items} for you to review`, {
    id: `media-review:${review.reviewId}`,
    description: review.title,
    duration: OFFER_TOAST_MS,
    action: {
      label: 'Review',
      onClick: () => {
        void openReview(review, { reveal: true })
          .then((result) => {
            if (!result.opened) toast.error(`Could not open ${review.title}`);
          })
          .catch((error: unknown) => {
            log.warn('media review: opening an offered review failed', { error });
            toast.error(`Could not open ${review.title}`);
          });
      },
    },
  });
}
