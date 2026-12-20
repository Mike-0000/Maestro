import { toast } from '@emdash/ui/react/primitives';
import { getAgentRosterStore } from '@core/features/agent-roster/contributions/browser/app-stores';
import { log } from '@core/primitives/logging/browser/logger';
import type { FileOpenAck, FileOpenRequest } from '../contract';
import { workspaceFileName } from '../file-placement';
import { isViewableImagePath } from '../open-file-tool';
import { getEditorClient, type EditorClient } from './client';
import { openWorkspaceFile } from './open-workspace-file';
import { getFileKind, isPreviewableKind } from './renderers/fileKind';

/** How long an offered file stays on screen as a toast. */
const OFFER_TOAST_MS = 30_000;

/**
 * Brings agents' `open_file` calls from the main process to this window. A file the agent
 * presents opens in an editor at once; any other is offered as a toast the developer can open.
 * Either way the agent's tool call is told what happened, and "opened" only once the editor is
 * showing.
 */
export class FileOpenBridge {
  private disposed = false;
  private unsubscribe: (() => void) | undefined;

  start(): void {
    void getEditorClient()
      .then(async (client) => {
        const stop = await client.openRequests.subscribe(undefined, {
          onEvent: (request) => void this.receive(client, request),
        });
        if (this.disposed) stop();
        else this.unsubscribe = stop;
      })
      .catch((error: unknown) =>
        log.warn('editor: subscribing to open requests failed', { error })
      );
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private async receive(client: EditorClient, request: FileOpenRequest): Promise<void> {
    try {
      const ack = await handleOpenRequest(request);
      await client.acknowledgeOpenRequest({ id: request.id, ack });
    } catch (error: unknown) {
      log.warn('editor: open request failed', { error, id: request.id });
    }
  }
}

/** Opens or offers the file, and returns what the agent is told. */
export async function handleOpenRequest(request: FileOpenRequest): Promise<FileOpenAck> {
  const { file } = request;
  // What the developer sees is the real file name; an agent's own title is only a note under it.
  const name = workspaceFileName(file.path);
  try {
    if (request.present) return await present(request, false);
    offer(request, 'Open');
    return {
      outcome: 'offered',
      message: `${name} is offered to the developer in Maestro; they have not opened it yet. Call again with present: true only if they asked to edit it now.`,
    };
  } catch (error: unknown) {
    log.warn('editor: opening a file failed', { error, id: request.id });
    return { outcome: 'failed', message: `Maestro could not open ${name} in its editor.` };
  }
}

/** A toast whose button brings the file, and its task view, in front of the developer. */
function offer(request: FileOpenRequest, label: string): void {
  const { file, conversationId } = request;
  const name = workspaceFileName(file.path);
  const agent = conversationId ? getAgentRosterStore().spokenName(conversationId) : 'An agent';
  const verb = isViewableImagePath(file.path) ? 'look at' : 'edit';
  toast(`${agent} wants you to ${verb} ${name}`, {
    id: `file-offer:${file.workspaceId}:${file.path}`,
    description: file.title !== name ? `${file.title} · ${file.path}` : file.path,
    duration: OFFER_TOAST_MS,
    action: {
      label,
      onClick: () => {
        void present(request, true).then((ack) => {
          if (ack.outcome === 'failed') toast.error(`Could not open ${name}`);
        });
      },
    },
  });
}

/**
 * Opens the file in an editor in its own task's view. `reveal` is whether the developer asked
 * for it: an agent presenting a file while the developer watches another task leaves it waiting
 * in its own task view and says so in a toast, rather than taking the developer there.
 */
async function present(request: FileOpenRequest, reveal: boolean): Promise<FileOpenAck> {
  const { file, conversationId, line } = request;
  const name = workspaceFileName(file.path);
  const result = await openWorkspaceFile(file, {
    reveal,
    ...(conversationId ? { conversationId } : {}),
    ...(line ? { line } : {}),
  });
  if (!result.opened) {
    return {
      outcome: 'failed',
      message: `Maestro could not bring an editor for ${name} on screen. Tell the developer the file's path so they can open it themselves.`,
    };
  }
  const elsewhere = result.placement.elsewhere === true;
  if (elsewhere) offer(request, 'Show');
  const where = 'in an editor pane beside you in your task view';
  const waiting = elsewhere
    ? ' The developer is looking at another task, so it waits there and they were told it is ready.'
    : '';
  if (isViewableImagePath(file.path)) {
    const opened = elsewhere
      ? `Opened ${name} ${where}.`
      : `Opened ${name} for the developer to look at ${where}.`;
    return { outcome: 'opened', message: `${opened}${waiting}` };
  }
  // The task view opens HTML, SVG, Markdown and CSV rendered (a line asks for the source).
  const rendered = !line && isPreviewableKind(getFileKind(file.path));
  const cursor = line ? `, with the cursor on line ${line}` : '';
  const shown = rendered ? ', showing it rendered (the developer can switch to the source)' : '';
  const opened = elsewhere
    ? `Opened ${name} ${where}`
    : `Opened ${name} for the developer ${where}`;
  return {
    outcome: 'opened',
    message: `${opened}${cursor}${shown}.${waiting} If you asked them to edit it, wait for them to say they have saved it before you read or use it, and do not ask them to paste its values into the chat.`,
  };
}
