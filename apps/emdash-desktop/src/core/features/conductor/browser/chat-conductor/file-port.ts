import type { CanvasStore } from '@core/features/canvas/api/browser/stores/canvas-store';
import { getEditorClient } from '@core/features/editor/api/browser/client';
import { openWorkspaceFile } from '@core/features/editor/api/browser/open-workspace-file';
import { filePlacementPhrase } from '@core/features/editor/api/file-placement';
import {
  asProvisioned,
  getTaskStore,
} from '@core/features/tasks/api/browser/task-state/task-selectors';
import type { TaskFilePort } from './session';

/**
 * A task's files for its conductor's `open_file`: the path is checked by the main process against
 * the task's workspace (inside it or its project, a text file), then opened in an editor in the
 * view the developer is looking at, beside the chat's agent.
 */
export function createTaskFilePort(canvas: CanvasStore, taskId: string): TaskFilePort {
  return {
    async open({ conversationId, path, line, create }) {
      const entry =
        canvas.agentEntries.find((candidate) => candidate.conversationId === conversationId) ??
        canvas.agentEntries.find((candidate) => candidate.taskId === taskId);
      const provisioned = entry ? asProvisioned(getTaskStore(entry.projectId, taskId)) : null;
      if (!entry || !provisioned) {
        throw new Error("The task's folder is not ready yet, so no file can be opened.");
      }
      const checked = await (
        await getEditorClient()
      ).checkFile({
        projectId: entry.projectId,
        workspaceId: provisioned.workspaceId,
        path,
        ...(create ? { create } : {}),
      });
      if (!checked.success) throw new Error(checked.error.message);
      const { name, created } = checked.data;
      const result = await openWorkspaceFile(
        {
          projectId: entry.projectId,
          workspaceId: provisioned.workspaceId,
          taskId,
          path: checked.data.path,
          title: name,
        },
        { conversationId, ...(line ? { line } : {}) }
      );
      if (!result.opened) {
        throw new Error(`Maestro could not bring an editor for ${name} on screen.`);
      }
      const made = created ? ' It did not exist, so it was created empty.' : '';
      const cursor = line ? `, with the cursor on line ${line}` : '';
      return `Opened ${name} for the developer ${filePlacementPhrase(result.placement)}${cursor}.${made} They type the values and save it themselves: never ask them to tell you or paste the values.`;
    },
  };
}
