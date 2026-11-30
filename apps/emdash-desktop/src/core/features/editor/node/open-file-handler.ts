import { parseOpenFileArguments } from '../api/open-file-tool';
import type { FileOpenHub } from './open-file-hub';
import type { WorkspaceFileAccess } from './workspace-file-access';

/** The conversation an `open_file` call came from: the scope of its session token. */
export type OpenFileCaller = {
  readonly conversationId: string;
  readonly projectId: string;
  readonly taskId: string;
  /** The agent's working directory. Absent for a session that has no workspace. */
  readonly workspaceId?: string;
};

export type OpenFileResult = { readonly ok: boolean; readonly message: string };

export type OpenFileHandler = (
  caller: OpenFileCaller,
  args: Record<string, unknown>
) => Promise<OpenFileResult>;

/**
 * Handles an agent's `open_file` call: checks the path against the caller's own workspace
 * (creating an empty file when asked), then hands the file to the window. The file is checked
 * before the window hears of it, so a refused path never reaches the renderer. The result never
 * carries the file's contents.
 */
export function createOpenFileHandler(deps: {
  access: Pick<WorkspaceFileAccess, 'checkFile'>;
  hub: Pick<FileOpenHub, 'open'>;
}): OpenFileHandler {
  return async (caller, args) => {
    const parsed = parseOpenFileArguments(args);
    if (!parsed.ok) return { ok: false, message: parsed.error };
    if (!caller.workspaceId) {
      return { ok: false, message: 'This session has no workspace, so it has no files to open.' };
    }
    const checked = await deps.access.checkFile({
      projectId: caller.projectId,
      workspaceId: caller.workspaceId,
      path: parsed.value.path,
      create: parsed.value.create,
    });
    if (!checked.success) return { ok: false, message: checked.error.message };
    const ack = await deps.hub.open({
      conversationId: caller.conversationId,
      file: {
        projectId: caller.projectId,
        workspaceId: caller.workspaceId,
        taskId: caller.taskId,
        path: checked.data.path,
        title: parsed.value.title ?? checked.data.name,
      },
      present: parsed.value.present,
      ...(parsed.value.line !== undefined ? { line: parsed.value.line } : {}),
    });
    const message = checked.data.created
      ? `Created an empty ${checked.data.name}. ${ack.message}`
      : ack.message;
    return { ok: ack.outcome !== 'failed', message };
  };
}
