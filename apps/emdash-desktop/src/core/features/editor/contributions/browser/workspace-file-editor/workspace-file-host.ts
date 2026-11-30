import type { HostFileRef } from '@emdash/core/primitives/path/api';
import { toast } from '@emdash/ui/react/primitives';
import {
  openFileStore,
  type OpenFileEntry,
} from '@core/features/editor/api/browser/open-file-store/open-file-store';
import { getTaskStore } from '@core/features/tasks/api/browser/task-state/task-selectors';
import { workspaceRegistry } from '@core/features/workspaces/api/browser/stores/workspace-registry';
import { openModal } from '@core/manifests/browser/modal-api';
import { projectAvailabilityUi } from '@core/manifests/browser/project-availability-ui';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';
import { fileNameOf } from './workspace-file-state';

/** Where a workspace's files live: its root and, for a remote workspace, the SSH connection. */
export type WorkspaceFileHost = {
  readonly workspacePath: string;
  readonly sshConnectionId: string | undefined;
};

/** Identifies a file in a workspace the way the canvas and the conductor name one. */
export type WorkspaceFileTarget = {
  readonly projectId: string;
  readonly workspaceId: string;
  /** The task that owns the workspace; used when no view holds the workspace open. */
  readonly taskId?: string;
  /** Absolute native path of the file. */
  readonly path: string;
};

/**
 * The workspace's host binding. A workspace some task view holds open is in the registry; a
 * canvas-only task may have no view yet, so its task store (which carries the same binding) is
 * the fallback. Null while neither knows the workspace (the task is still provisioning).
 */
export function resolveWorkspaceFileHost(
  target: Omit<WorkspaceFileTarget, 'path'>
): WorkspaceFileHost | null {
  const workspace = workspaceRegistry.get(target.workspaceId);
  if (workspace) {
    return { workspacePath: workspace.path, sshConnectionId: workspace.sshConnectionId };
  }
  if (!target.taskId) return null;
  const task = getTaskStore(target.projectId, target.taskId);
  if (!task || task.workspaceId !== target.workspaceId || !task.workspacePath) return null;
  return { workspacePath: task.workspacePath, sshConnectionId: task.workspaceSshConnectionId };
}

/** The file's canonical identity on its workspace's host, or null for an unusable path. */
export function workspaceFileRef(
  path: string,
  sshConnectionId: string | undefined
): HostFileRef | null {
  try {
    return hostFileRefFromNativePath(path, sshConnectionId);
  } catch {
    return null;
  }
}

/** The open-file entry for a workspace file, when some editor has it open. */
export function peekWorkspaceFileEntry(target: WorkspaceFileTarget): OpenFileEntry | undefined {
  const host = resolveWorkspaceFileHost(target);
  if (!host) return undefined;
  const ref = workspaceFileRef(target.path, host.sshConnectionId);
  return ref ? openFileStore.peek(ref) : undefined;
}

export type WorkspaceFileSaveOutcome = 'saved' | 'conflict' | 'failed';

/**
 * Saves the buffer through the shared store. A write failure is told in a toast; a conflict is
 * returned for the caller to show (the editor's banner), since the store has already marked the
 * entry conflicted.
 */
export async function saveWorkspaceFile(
  entry: OpenFileEntry,
  path: string,
  options: { overwrite?: boolean } = {}
): Promise<WorkspaceFileSaveOutcome> {
  try {
    const result = await openFileStore.save(entry, options);
    if (result.success) return 'saved';
    if (result.error.type === 'conflict') return 'conflict';
    toast.error(`Could not save ${fileNameOf(path)}`, {
      description:
        result.error.type === 'write-failed'
          ? result.error.message
          : result.error.type === 'readonly'
            ? 'The file is read-only.'
            : 'The file is not loaded yet.',
    });
    return 'failed';
  } catch (error: unknown) {
    toast.error(`Could not save ${fileNameOf(path)}`, {
      description: error instanceof Error ? error.message : undefined,
    });
    return 'failed';
  }
}

/**
 * Before a file editor window closes: a clean file closes at once; unsaved edits ask to save or
 * discard (cancel keeps the window), and a save that meets a newer version on disk asks which
 * version wins. The same flow the task view's file tabs use. Resolves true when it may close.
 */
export async function confirmCloseWorkspaceFile(target: WorkspaceFileTarget): Promise<boolean> {
  const entry = peekWorkspaceFileEntry(target);
  if (!entry?.dirty) return true;
  const liveActionDisabledReason = projectAvailabilityUi.getLiveActionDisabledReason(
    target.projectId
  );
  if (liveActionDisabledReason) {
    toast.error('Unsaved file kept open', { description: liveActionDisabledReason });
    return false;
  }

  const unsaved = await openModal('unsavedChangesModal', { fileName: target.path });
  if (!unsaved.success) return false;
  if (unsaved.data === 'discard') {
    openFileStore.reloadFromDisk(entry);
    return true;
  }

  const saved = await saveWorkspaceFile(entry, target.path);
  if (saved === 'saved') return true;
  if (saved === 'failed') return false;

  const conflict = await openModal('conflictDialog', { filePath: target.path });
  if (!conflict.success) return false;
  if (conflict.data) {
    openFileStore.reloadFromDisk(entry);
    return true;
  }
  return (await saveWorkspaceFile(entry, target.path, { overwrite: true })) === 'saved';
}
