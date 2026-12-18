import { agentMessenger } from '@core/features/conductor/api/browser/agent-message-seam';
import { log } from '@core/primitives/logging/browser/logger';
import type { AgentNotice } from '../contract';
import { getMediaGenClient, type MediaGenClient } from './client';

/**
 * Types messages from the main process (submitted feedback, finished jobs) into the agents they
 * are for. Every window subscribes, but only the brain page has a messenger: the others leave a
 * notice alone, so it is delivered once.
 */
export class AgentNoticeBridge {
  private disposed = false;
  private unsubscribe: (() => void) | undefined;

  start(): void {
    void getMediaGenClient()
      .then(async (client) => {
        const stop = await client.agentNotices.subscribe(undefined, {
          onEvent: (notice) => void deliverAgentNotice(client, notice),
        });
        if (this.disposed) stop();
        else this.unsubscribe = stop;
      })
      .catch((error: unknown) =>
        log.warn('media gen: subscribing to agent notices failed', { error })
      );
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }
}

/**
 * Types one notice into its agent and reports the outcome. Does nothing on a page without a
 * messenger (not the brain), so the window that delivers is the one that reports.
 */
export async function deliverAgentNotice(
  client: Pick<MediaGenClient, 'reportAgentNotice'>,
  notice: AgentNotice
): Promise<void> {
  const messenger = agentMessenger();
  if (!messenger) return;
  let report: { id: string; delivered: boolean; detail?: string };
  try {
    await messenger(notice.conversationId, notice.text, {
      taskId: notice.taskId,
      projectId: notice.projectId,
    });
    report = { id: notice.id, delivered: true };
  } catch (error: unknown) {
    const detail =
      error instanceof Error && error.message ? error.message : 'The message was not delivered.';
    report = { id: notice.id, delivered: false, detail };
  }
  try {
    await client.reportAgentNotice(report);
  } catch (error: unknown) {
    log.warn('media gen: reporting an agent notice failed', { error, id: notice.id });
  }
}
