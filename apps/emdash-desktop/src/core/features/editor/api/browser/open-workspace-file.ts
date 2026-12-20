import { when } from 'mobx';
import { getCanvasStore } from '@core/features/canvas/contributions/browser/app-stores';
import { viewOnScreen } from '@core/features/markdown-viewer/api/browser/open-markdown-doc';
import { getTaskStore } from '@core/features/tasks/api/browser/task-state/task-selectors';
import { taskViewDef } from '@core/features/tasks/contributions/views';
import {
  besidePaneTarget,
  getTaskComposition,
} from '@core/features/workbench/api/browser/task-composition-selectors';
import { taskCompositionHandleStoreToken } from '@core/features/workbench/contributions/browser/task-store-tokens';
import { log } from '@core/primitives/logging/browser/logger';
import { getNavigation } from '@core/primitives/navigation/browser/navigation-selectors';
import type { WorkspaceFile } from '../contract';
import { placeWorkspaceFile, workspaceFileName, type FilePlacement } from '../file-placement';
import { openFileInTaskEditor } from './open-file-in-file-editor';

/**
 * How long bringing up a task view's editor may take before it is reported as not opened. Shorter
 * than the wait of an agent's tool call, so the agent hears the truth. A task view that was not on
 * screen has to be restored first.
 */
const TASK_EDITOR_TIMEOUT_MS = 6_000;

export type WorkspaceFileOpenOptions = {
  /** The conversation whose agent asked; a canvas window opens beside it. */
  readonly conversationId?: string;
  /** 1-based line to put the cursor on. */
  readonly line?: number;
};

export type WorkspaceFileOpenResult = {
  readonly placement: FilePlacement;
  /** False when no editor showing the file came up. */
  readonly opened: boolean;
};

/**
 * Opens a checked workspace file in an editor in the view the developer is looking at (see
 * `placeWorkspaceFile`), with the keyboard in it, and says where it went and whether it is
 * showing. The same file opens once: a second call brings its editor forward (and moves the
 * cursor to `line`).
 */
export async function openWorkspaceFile(
  file: WorkspaceFile,
  options: WorkspaceFileOpenOptions = {}
): Promise<WorkspaceFileOpenResult> {
  const placement = placeWorkspaceFile(viewOnScreen(), file);
  if (placement.surface === 'canvas') {
    const canvas = getCanvasStore();
    const tileId = canvas.openDoc({
      ...file,
      // The window's header names the real file, whatever title the request carried.
      title: workspaceFileName(file.path),
      kind: 'file',
      ...(options.conversationId ? { conversationId: options.conversationId } : {}),
      ...(options.line ? { line: options.line } : {}),
    });
    if (tileId) return { placement, opened: canvas.isDocOnScreen(tileId) };
    // The file's task has no place on the canvas (an automation run): its own view takes it.
    return openInTaskView(
      { surface: 'task', projectId: file.projectId, taskId: file.taskId, navigate: true },
      file,
      options.line
    );
  }
  return openInTaskView(placement, file, options.line);
}

async function openInTaskView(
  placement: Extract<FilePlacement, { surface: 'task' }>,
  file: WorkspaceFile,
  line: number | undefined
): Promise<WorkspaceFileOpenResult> {
  const { projectId, taskId } = placement;
  if (placement.navigate) getNavigation().navigate(taskViewDef({ projectId, taskId }));
  // Set when the wait runs out: the agent is told nothing opened, so nothing may pop up later.
  let cancelled = false;
  const opening = (async () => {
    // `openFileInTaskEditor` does nothing without a pane layout: wait for the view to restore it.
    if (!(await whenTaskEditorReady(projectId, taskId)) || cancelled) return false;
    const layout = getTaskComposition(projectId, taskId)?.paneLayout;
    const opened = await openFileInTaskEditor(projectId, taskId, file.path, {
      // One side pane for everything agents show, not a new split per file.
      target: layout ? besidePaneTarget(layout, 'file') : 'right',
      ...(line ? { line } : {}),
    });
    // Opened in a view the developer has since left is not in front of them.
    return opened && isTaskOnScreen(projectId, taskId);
  })().catch((error: unknown) => {
    log.warn('editor: opening a file in a task view failed', { error });
    return false;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      cancelled = true;
      resolve(false);
    }, TASK_EDITOR_TIMEOUT_MS);
  });
  const opened = await Promise.race([opening, timedOut]);
  clearTimeout(timer);
  return { placement, opened };
}

function isTaskOnScreen(projectId: string, taskId: string): boolean {
  const view = viewOnScreen();
  return view.kind === 'task' && view.projectId === projectId && view.taskId === taskId;
}

/** True once the task's view has a pane layout to open the file in, as `openTaskTabBeside` waits. */
async function whenTaskEditorReady(projectId: string, taskId: string): Promise<boolean> {
  const handle = getTaskStore(projectId, taskId)?.get(taskCompositionHandleStoreToken);
  if (!handle) return false;
  try {
    await when(() => handle.current !== null, { timeout: TASK_EDITOR_TIMEOUT_MS });
  } catch {
    return false;
  }
  const composition = handle.current;
  return Boolean(composition && (await composition.whenPaneLayoutRestored()));
}
