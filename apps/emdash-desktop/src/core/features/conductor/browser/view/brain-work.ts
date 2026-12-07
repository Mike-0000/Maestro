import type { BrainStart } from '@core/features/viewers/api/browser/brain-role';

/** Brain work: starts it and returns how to stop it. */
export type BrainTask = () => () => void;

/**
 * Registers the conductor's brain-only work with the brain role: none of it runs while this page
 * is a view; all of it starts, in order, when the page is or becomes the brain, and stops newest
 * first when the page hands the lease over. Returns the unregister function (which stops what
 * runs).
 */
export function startWhenBrain(
  whenBrain: (start: BrainStart) => () => void,
  tasks: readonly BrainTask[]
): () => void {
  return whenBrain(() => {
    const stops: (() => void)[] = [];
    for (const task of tasks) stops.push(task());
    return () => {
      for (const stop of stops.reverse()) stop();
    };
  });
}
