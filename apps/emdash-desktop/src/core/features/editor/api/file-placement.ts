import type { ViewOnScreen } from '@core/features/markdown-viewer/api/placement';

/**
 * Where a file the developer is asked to edit opens, given the view on screen. Pure, so the rule
 * is tested without the window. It follows the Markdown viewer's rule: an editor writes to its
 * own task's workspace, so it always opens in the file's own task view, never beside another
 * task that happens to be on screen, and an agent never takes the developer away from the task
 * they are watching.
 */
export type FilePlacement = {
  readonly surface: 'task';
  readonly projectId: string;
  readonly taskId: string;
  /** The file's task view is not on screen and has to be opened first. */
  readonly navigate: boolean;
  /**
   * The developer is in another task's view and did not ask for the file: it waits in its own
   * task's view, which is not brought on screen.
   */
  readonly elsewhere?: true;
};

export type FilePlacementOptions = {
  /**
   * The developer asked for the file (the Open button of an offer, the conductor on their
   * request): its task view comes on screen. Off for an agent presenting it, which must not pull
   * the developer away from another task.
   */
  readonly reveal?: boolean;
};

export function placeWorkspaceFile(
  view: ViewOnScreen,
  file: { readonly projectId: string; readonly taskId: string },
  options: FilePlacementOptions = {}
): FilePlacement {
  const own = { surface: 'task', projectId: file.projectId, taskId: file.taskId } as const;
  if (view.kind === 'task') {
    if (view.projectId === file.projectId && view.taskId === file.taskId) {
      return { ...own, navigate: false };
    }
    return options.reveal === false
      ? { ...own, navigate: false, elsewhere: true }
      : { ...own, navigate: true };
  }
  // A view without agent windows: the file opens in its own agent's task view.
  return { ...own, navigate: true };
}

/** Where the editor came up, as a phrase: "in an editor pane in the agent's task view". */
export function filePlacementPhrase(placement: FilePlacement): string {
  return placement.elsewhere
    ? "in an editor pane in the agent's own task view, which the developer is not looking at"
    : "in an editor pane in the agent's task view";
}

/**
 * The name the developer sees for a file the editor opens: its real base name, never a title an
 * agent chose, so an agent cannot dress up one file as another.
 */
export function workspaceFileName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}
