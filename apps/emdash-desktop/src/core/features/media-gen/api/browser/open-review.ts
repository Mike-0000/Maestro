import { canvasViewDef } from '@core/features/canvas/contributions/views';
import { taskViewDef } from '@core/features/tasks/contributions/views';
import { openTaskTabBeside } from '@core/features/workbench/api/browser/task-composition-selectors';
import { log } from '@core/primitives/logging/browser/logger';
import { getNavigation } from '@core/primitives/navigation/browser/navigation-selectors';
import type { ReviewRef } from '../types';

/** The task-view tab kind that shows a review board. */
export const MEDIA_REVIEW_TAB_KIND = 'media-review';

/**
 * How long opening a tab may take before it is reported as not opened. Shorter than the wait of
 * an agent's tool call, so the agent hears the truth. A task view that was not on screen has to
 * be restored first.
 */
const TASK_TAB_TIMEOUT_MS = 6_000;

/** The view the developer is looking at, as the placement rule sees it. */
export type ViewOnScreen =
  | { readonly kind: 'canvas' }
  | { readonly kind: 'task'; readonly projectId: string; readonly taskId: string }
  /** Home, settings and the other views that hold no agent windows. */
  | { readonly kind: 'other' };

export type ReviewPlacement =
  | {
      readonly surface: 'task';
      readonly projectId: string;
      readonly taskId: string;
      /** The task view is not on screen and has to be opened first. */
      readonly navigate: boolean;
    }
  /** The developer is elsewhere and did not ask for it: the board is offered, not opened. */
  | { readonly surface: 'offer' };

export type ReviewOpenOptions = {
  /**
   * The developer asked for the board (the Review button of a toast): its task view comes on
   * screen. Off for an agent presenting it, which must not pull the developer away.
   */
  readonly reveal?: boolean;
};

export type ReviewOpenResult = {
  readonly placement: ReviewPlacement;
  /** False when the board was only offered or no tab showing it came up. */
  readonly opened: boolean;
};

/** The view the developer is looking at. */
export function viewOnScreen(): ViewOnScreen {
  const ref = getNavigation().currentRef;
  if (ref.viewId === canvasViewDef.id) return { kind: 'canvas' };
  const { projectId, taskId } = ref.params as { projectId?: string; taskId?: string };
  return ref.viewId === taskViewDef.id && projectId && taskId
    ? { kind: 'task', projectId, taskId }
    : { kind: 'other' };
}

/**
 * Where a review board goes. Pure. A board always opens in its own agent's task view: at once
 * when that view is on screen, after navigating there when the developer asked for it, and
 * otherwise it is offered so an agent never takes the developer away from what they watch.
 */
export function placeReview(
  view: ViewOnScreen,
  source: { readonly projectId: string; readonly taskId: string },
  options: ReviewOpenOptions = {}
): ReviewPlacement {
  const own = { surface: 'task', projectId: source.projectId, taskId: source.taskId } as const;
  if (view.kind === 'task' && view.projectId === source.projectId && view.taskId === source.taskId)
    return { ...own, navigate: false };
  return options.reveal ? { ...own, navigate: true } : { surface: 'offer' };
}

/**
 * Opens a review board in its agent's task view when `placeReview` says so, and says whether it
 * is showing. The same review opens once: a second call brings its tab forward.
 */
export async function openReview(
  ref: ReviewRef,
  options: ReviewOpenOptions = {}
): Promise<ReviewOpenResult> {
  const placement = placeReview(viewOnScreen(), ref, options);
  if (placement.surface === 'offer') return { placement, opened: false };
  if (placement.navigate) {
    getNavigation().navigate(
      taskViewDef({ projectId: placement.projectId, taskId: placement.taskId })
    );
  }
  const opening = openTaskTabBeside(placement.projectId, placement.taskId, MEDIA_REVIEW_TAB_KIND, {
    ...ref,
  }).catch((error: unknown) => {
    log.warn('media review: opening a tab failed', { error });
    return false;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), TASK_TAB_TIMEOUT_MS);
  });
  const opened = await Promise.race([opening, timedOut]);
  clearTimeout(timer);
  return { placement, opened };
}
