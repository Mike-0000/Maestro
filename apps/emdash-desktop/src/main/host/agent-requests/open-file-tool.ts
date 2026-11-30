import {
  OPEN_FILE_INSTRUCTIONS,
  openFileToolDefinition,
} from '@core/features/editor/api/open-file-tool';
import { createOpenFileHandler } from '@core/features/editor/node/open-file-handler';
import { fileOpenHub } from '@core/features/editor/node/open-file-hub';
import { WorkspaceFileAccess } from '@core/features/editor/node/workspace-file-access';
import { getWorkspaceIdentityService } from '@main/bootstrap/core/service-instances';
import { textResult } from '@main/host/mcp/loopback-mcp-server';
import type { AgentSessionTool } from './agent-request-server';

/**
 * `open_file` on the session's `maestro` server: an agent asks the window to open a file from
 * its own workspace in the editor, so the developer can type values (such as secrets) into it.
 * The workspace comes from the token's scope, so the path is checked against the caller's
 * folders and no other agent's. The result never carries the file's contents.
 */

const handle = createOpenFileHandler({
  // The identity service is created during boot, after this module loads.
  access: new WorkspaceFileAccess({
    resolve: (workspaceId) => getWorkspaceIdentityService().resolve(workspaceId),
    resolveProject: (projectId) => getWorkspaceIdentityService().resolveProject(projectId),
  }),
  hub: fileOpenHub,
});

export const openFileSessionTool: AgentSessionTool = {
  definition: {
    ...openFileToolDefinition(),
    annotations: {
      title: 'Open a file for the developer to edit',
      readOnlyHint: false,
      openWorldHint: false,
    },
  },
  instructions: OPEN_FILE_INSTRUCTIONS,
  call: async (scope, args) => {
    const result = await handle(scope, args);
    return textResult(result.message, !result.ok);
  },
};
