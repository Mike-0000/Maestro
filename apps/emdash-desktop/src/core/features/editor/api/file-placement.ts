import type { ViewOnScreen } from '@core/features/markdown-viewer/api/placement';

/**
 * Where a file the developer is asked to edit opens, given the view on screen. Pure, so the rule
 * is tested without the window. It follows the Markdown viewer's rule (a canvas window on the
 * canvas, else the task view's pane to the right) with one difference: an editor writes to its
 * own task's workspace, so it always opens in the file's own task, never beside another task that
 * happens to be on screen.
 */
export type FilePlacement =
  | { readonly surface: 'canvas' }
  | {
      readonly surface: 'task';
      readonly projectId: string;
      readonly taskId: string;
      /** The file's task view is not on screen and has to be opened first. */
      readonly navigate: boolean;
    };

export function placeWorkspaceFile(
  view: ViewOnScreen,
  file: { readonly projectId: string; readonly taskId: string }
): FilePlacement {
  if (view.kind === 'canvas') return { surface: 'canvas' };
  const onScreen =
    view.kind === 'task' && view.projectId === file.projectId && view.taskId === file.taskId;
  return { surface: 'task', projectId: file.projectId, taskId: file.taskId, navigate: !onScreen };
}

/** Where the editor came up, as a phrase: "in an editor window on the canvas". */
export function filePlacementPhrase(placement: FilePlacement): string {
  return placement.surface === 'canvas'
    ? 'in an editor window on the canvas'
    : "in an editor pane in the agent's task view";
}

/**
 * The name the developer sees for a file the editor opens: its real base name, never a title an
 * agent chose, so an agent cannot dress up one file as another.
 */
export function workspaceFileName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}
