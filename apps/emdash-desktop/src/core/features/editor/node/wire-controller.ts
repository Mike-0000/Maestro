import { createController, type Controller } from '@emdash/wire/rpc';
import type { WorkspaceIdentityService } from '@core/features/workspaces/api/node/workspace-identity-service';
import { editorContract } from '../api';
import type { EditorBufferService } from './editor-buffer-service';
import { fileOpenEvents, fileOpenHub } from './open-file-hub';
import { WorkspaceFileAccess } from './workspace-file-access';

export type CreateEditorWireControllerOptions = Readonly<{
  editorBuffer: EditorBufferService;
  workspaceIdentity: Pick<WorkspaceIdentityService, 'resolve' | 'resolveProject'>;
}>;

export function createEditorWireController(options: CreateEditorWireControllerOptions): Controller {
  const access = new WorkspaceFileAccess(options.workspaceIdentity);
  return createController(editorContract, {
    saveBuffer: ({ uri, content }) => options.editorBuffer.saveBuffer(uri, content),
    clearBuffer: ({ uri }) => options.editorBuffer.clearBuffer(uri),
    listBuffers: ({ root }) => options.editorBuffer.listBuffers(root),
    checkFile: (input) => access.checkFile(input),
    openRequests: fileOpenEvents,
    acknowledgeOpenRequest: ({ id, ack }) => ({ delivered: fileOpenHub.acknowledge(id, ack) }),
  });
}
