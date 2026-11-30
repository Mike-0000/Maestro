import { randomBytes } from 'node:crypto';
import { createEventStreamHost } from '@emdash/wire/live';
import { editorContract, type FileOpenAck, type FileOpenRequest } from '../api/contract';

export const fileOpenEvents = createEventStreamHost(editorContract.openRequests);

/** How long an agent's tool call waits for the window to say what it did with the file. */
const ACK_TIMEOUT_MS = 8_000;

const NOT_PICKED_UP: FileOpenAck = {
  outcome: 'failed',
  message:
    'Maestro did not pick the file up, so nothing was opened. The window may be closed or still starting; try again in a moment.',
};

/**
 * Takes a checked file from an agent's `open_file` call to the window and brings back what the
 * window did with it, as the tool result. The event stream does not buffer, so a request no
 * window acknowledges is reported as not opened after a short wait.
 */
export class FileOpenHub {
  private readonly waiting = new Map<string, (ack: FileOpenAck) => void>();

  constructor(
    private readonly emit: (request: FileOpenRequest) => void,
    private readonly ackTimeoutMs = ACK_TIMEOUT_MS
  ) {}

  open(input: Omit<FileOpenRequest, 'id' | 'at'>): Promise<FileOpenAck> {
    const request: FileOpenRequest = {
      ...input,
      id: `f-${randomBytes(3).toString('hex')}`,
      at: new Date().toISOString(),
    };
    return new Promise<FileOpenAck>((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(request.id);
        resolve(NOT_PICKED_UP);
      }, this.ackTimeoutMs);
      this.waiting.set(request.id, (ack) => {
        clearTimeout(timer);
        this.waiting.delete(request.id);
        resolve(ack);
      });
      this.emit(request);
    });
  }

  /**
   * What the window did. False when the tool call already gave up waiting: the agent was told
   * nothing was opened.
   */
  acknowledge(id: string, ack: FileOpenAck): boolean {
    const resolve = this.waiting.get(id);
    if (!resolve) return false;
    resolve(ack);
    return true;
  }
}

export const fileOpenHub = new FileOpenHub((request) => fileOpenEvents.emit(undefined, request));
