import type { HostFileRef } from '@emdash/core/primitives/path/api';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import {
  asProvisioned,
  getTaskStore,
} from '@core/features/tasks/api/browser/task-state/task-selectors';
import { openFile } from '@core/features/workbench/api/browser/open-file';
import { openWithOS } from '@core/features/workbench/api/browser/open-with-os';
import { getTaskComposition } from '@core/features/workbench/api/browser/task-composition-selectors';
import { workspaceRegistry } from '@core/features/workspaces/api/browser/stores/workspace-registry';
import {
  absoluteRuntimePath,
  hostFileRefFromNativePath,
  hostPathFromNative,
  nativePathFromHost,
} from '@core/primitives/desktop-runtime/api';
import { log } from '@core/primitives/logging/browser/logger';

/**
 * Resolves an agent's path spelling — relative, subdirectory-relative, or
 * absolute — against the task's workspace root into a canonical identity on
 * the task's host. Paths outside the workspace are ordinary absolute
 * HostFileRefs on the same host (spec §5/§10); null only for spellings that
 * cannot form a path at all.
 */
function resolveTaskFileRef(
  workspacePath: string,
  sshConnectionId: string | undefined,
  filePath: string
): HostFileRef | null {
  try {
    const root = hostPathFromNative(workspacePath);
    const resolved = absoluteRuntimePath(root, filePath);
    return hostFileRefFromNativePath(nativePathFromHost(resolved), sshConnectionId);
  } catch {
    return null;
  }
}

/**
 * Thin adapter over the {@link openFile} seam for callers that carry task ids
 * and possibly-relative paths (chat links, command palette). Pure resolution +
 * open: no existence precheck — a link to a missing file opens a tab showing
 * the store's not-found placeholder, which auto-recovers once the file is
 * created. True only when a tab was opened: false when the task has no
 * workspace or pane layout, or the path cannot be resolved.
 */
export async function openFileInTaskEditor(
  projectId: string,
  taskId: string,
  filePath: string,
  options: {
    target?: 'active' | 'right' | { paneId: string };
    line?: number;
    /** False leaves the Files sidebar as it is (files an agent opens). Defaults to true. */
    showInSidebar?: boolean;
  } = {}
): Promise<boolean> {
  const provisioned = asProvisioned(getTaskStore(projectId, taskId));
  if (!provisioned) return false;
  const workspace = workspaceRegistry.get(provisioned.workspaceId);
  if (!workspace) return false;
  const ref = resolveTaskFileRef(workspace.path, workspace.sshConnectionId, filePath);
  if (ref === null) {
    log.warn('[openFileInTaskEditor] Unresolvable file path:', filePath);
    return false;
  }

  const opened = openFile(ref, {
    context: { projectId, taskId },
    target: options.target ?? 'active',
    reveal: true,
    ...(options.showInSidebar === false ? { showInSidebar: false } : {}),
  });
  if (!opened) return false;
  if (options.line === undefined) return true;

  const resource = getTaskComposition(
    projectId,
    taskId
  )?.paneLayout.focusedPane.activeResourceOfKind<FileTabResource>('file');
  resource?.requestSelection({
    lineNumber: Math.max(1, Math.trunc(options.line)),
    startColumn: 1,
    endColumn: 1,
  });
  return true;
}

/**
 * Opens a file in the pane immediately to the right of the currently focused
 * pane. If no right pane exists it is created by splitting. Intended for chat
 * file affordances so the file appears beside the transcript without replacing
 * it.
 */
export async function openFileInAdjacentPane(
  projectId: string,
  taskId: string,
  filePath: string,
  options: { line?: number } = {}
): Promise<void> {
  await openFileInTaskEditor(projectId, taskId, filePath, { ...options, target: 'right' });
}

/**
 * Terminal sugar over the seam (spec §10). Callers choose the pane target;
 * the explicit "open external" affordance hands off to the OS via
 * {@link openWithOS}.
 */
export function makeFileLinkHandlers(
  projectId: string,
  taskId: string,
  options: { target?: 'active' | 'right' } = {}
): { onOpenFile: (filePath: string) => void; onOpenExternal: (filePath: string) => void } {
  return {
    onOpenFile: (filePath) => {
      void openFileInTaskEditor(projectId, taskId, filePath, options);
    },
    onOpenExternal: (filePath) => {
      const provisioned = asProvisioned(getTaskStore(projectId, taskId));
      if (!provisioned) return;
      const workspace = workspaceRegistry.get(provisioned.workspaceId);
      if (!workspace) return;
      const ref = resolveTaskFileRef(workspace.path, workspace.sshConnectionId, filePath);
      if (ref) void openWithOS(ref);
    },
  };
}
