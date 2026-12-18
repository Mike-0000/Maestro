import { randomBytes } from 'node:crypto';
import { createEventStreamHost } from '@emdash/wire/live';
import { mediaGenContract, type AgentNotice } from '../api/contract';
import type { NoticePort } from './ports';

/**
 * Messages for the brain window to type into an agent: review feedback and finished jobs. Every
 * window subscribes; only the brain page delivers and reports back (`reportAgentNotice`).
 */
export const agentNoticeEvents = createEventStreamHost(mediaGenContract.agentNotices);

/**
 * How long a notice waits for a report. The brain's messenger can hold a message up to 10 minutes
 * while the agent sits at a permission prompt and up to 10 more in its delivery hold lane, so
 * this is a little longer than both together.
 */
export const NOTICE_REPORT_TIMEOUT_MS = 25 * 60_000;

export const NOT_DELIVERED_DETAIL = 'No Maestro window delivered it.';

type Report = { delivered: boolean; detail?: string };

/**
 * Sends a notice to the windows and resolves with the brain window's report, or with
 * `delivered: false` when nobody reports within 25 minutes. The event stream does not buffer,
 * so a notice sent while no brain window is open ends as not delivered; the caller keeps the
 * content stored (the agent can always read feedback with media_get_feedback).
 */
export class NoticeHub implements NoticePort {
  private readonly waiting = new Map<string, (report: Report) => void>();

  constructor(
    private readonly emit: (notice: AgentNotice) => void,
    private readonly reportTimeoutMs = NOTICE_REPORT_TIMEOUT_MS
  ) {}

  send(notice: Omit<AgentNotice, 'id' | 'at'>): Promise<Report> {
    const full: AgentNotice = {
      ...notice,
      id: `n-${randomBytes(4).toString('hex')}`,
      at: new Date().toISOString(),
    };
    return new Promise<Report>((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(full.id);
        resolve({ delivered: false, detail: NOT_DELIVERED_DETAIL });
      }, this.reportTimeoutMs);
      this.waiting.set(full.id, (report) => {
        clearTimeout(timer);
        this.waiting.delete(full.id);
        resolve(report);
      });
      try {
        this.emit(full);
      } catch {
        clearTimeout(timer);
        this.waiting.delete(full.id);
        resolve({ delivered: false, detail: NOT_DELIVERED_DETAIL });
      }
    });
  }

  /**
   * The brain window's report (`reportAgentNotice`). False when the notice is unknown or was
   * already settled (reported before, or timed out).
   */
  report(id: string, delivered: boolean, detail?: string): boolean {
    const resolve = this.waiting.get(id);
    if (!resolve) return false;
    resolve({ delivered, ...(detail ? { detail } : {}) });
    return true;
  }

  /** Notices still waiting for a report. */
  get pending(): number {
    return this.waiting.size;
  }
}

export const noticeHub = new NoticeHub((notice) => agentNoticeEvents.emit(undefined, notice));
