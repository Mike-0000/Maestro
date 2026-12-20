import { when } from 'mobx';
import { getTaskStore } from '@core/features/tasks/api/browser/task-state/task-selectors';
import { taskCompositionHandleStoreToken } from '@core/features/workbench/contributions/browser/task-store-tokens';
import { workspaceRegistry } from '@core/features/workspaces/api/browser/stores/workspace-registry';

export function getTaskComposition(projectId: string, taskId: string) {
  return getTaskStore(projectId, taskId)?.get(taskCompositionHandleStoreToken).current ?? undefined;
}

const TASK_COMPOSITION_TIMEOUT_MS = 30_000;

/**
 * Opens a conversation in the task's pane layout. A task created a moment ago has no composition
 * until its workspace is known, so this waits for one rather than dropping the request.
 */
export async function openTaskConversation(
  projectId: string,
  taskId: string,
  conversationId: string
): Promise<void> {
  const handle = getTaskStore(projectId, taskId)?.get(taskCompositionHandleStoreToken);
  if (!handle) return;
  try {
    await when(() => handle.current !== null, { timeout: TASK_COMPOSITION_TIMEOUT_MS });
  } catch {
    return;
  }
  await handle.current?.openConversation(conversationId);
}

/** Tab kinds that hold an agent or a shell: the side pane is the one without them. */
const AGENT_TAB_KINDS: ReadonlySet<string> = new Set(['conversation', 'acp-chat', 'terminal']);

type PaneGroupsView = {
  readonly groups: readonly {
    readonly paneId: string;
    readonly pane: { readonly resolvedTabs: readonly { readonly kind: string }[] };
  }[];
};

/**
 * Where something an agent shows the developer (a file, a doc, a review board) opens in a task
 * view: among the panes with no agent or terminal in them, the one that already holds a tab of
 * this kind, else the rightmost; with no such pane, a new pane split off to the right. Opening
 * moves focus into that pane, so targeting "right of the focused pane" instead would split a new
 * pane for every open.
 */
export function besidePaneTarget(
  layout: PaneGroupsView,
  kind: string
): { paneId: string } | 'right' {
  const sidePanes = layout.groups.filter(
    (group) => !group.pane.resolvedTabs.some((tab) => AGENT_TAB_KINDS.has(tab.kind))
  );
  const home = sidePanes.find((group) => group.pane.resolvedTabs.some((tab) => tab.kind === kind));
  const side = home ?? sidePanes.at(-1);
  return side ? { paneId: side.paneId } : 'right';
}

/**
 * Opens a tab beside what the developer is looking at in a task view, in the pane
 * `besidePaneTarget` picks. Waits for the task's pane layout to exist and be restored. False when
 * the task has no view to open the tab in.
 */
export async function openTaskTabBeside(
  projectId: string,
  taskId: string,
  kind: string,
  args: Record<string, unknown>
): Promise<boolean> {
  const handle = getTaskStore(projectId, taskId)?.get(taskCompositionHandleStoreToken);
  if (!handle) return false;
  try {
    await when(() => handle.current !== null, { timeout: TASK_COMPOSITION_TIMEOUT_MS });
  } catch {
    return false;
  }
  const composition = handle.current;
  if (!composition || !(await composition.whenPaneLayoutRestored())) return false;
  const layout = composition.paneLayout;
  layout.open(kind, args, { target: besidePaneTarget(layout, kind), preview: false });
  return true;
}

export function getTaskWorkspace(projectId: string, taskId: string) {
  const workspaceId = getTaskStore(projectId, taskId)?.workspaceId;
  return workspaceId ? workspaceRegistry.get(workspaceId) : undefined;
}
