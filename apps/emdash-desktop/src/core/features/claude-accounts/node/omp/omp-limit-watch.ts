import type { Logger } from '@emdash/shared/logger';
import type { AgentEvent } from '@core/primitives/agents/api';
import { OMP_ACCOUNTS_PROVIDER_ID } from '../../api/node/omp-launch';
import type { OmpAccountsEvent } from '../../api/omp-types';
import { findOmpSessionFile, readOmpSessionTail, type OmpSessionFs } from './omp-session-reader';

/**
 * Oh My Pi moves to another signed-in ChatGPT account by itself when one reaches its limit, so
 * Maestro never moves an Oh My Pi conversation. It only notices when a turn failed because
 * every account was out of usage, and says so once per conversation in a while.
 */

/** At most one notice per conversation in this time. */
export const OMP_LIMIT_NOTICE_COOLDOWN_MS = 15 * 60_000;

export const OMP_ALL_ACCOUNTS_LIMIT_MESSAGE = 'Oh My Pi tried every signed-in ChatGPT account';

/** A local Oh My Pi conversation and the account it prefers. */
export type OmpWatchedConversation = {
  conversationId: string;
  projectId: string;
  taskId: string;
  /** The preferred account, `primary` for Automatic. */
  accountId: string;
  /** What Maestro recorded as the provider session (a file path or a session id). */
  sessionId: string | null;
  local: boolean;
};

export type OmpLimitWatchDeps = {
  /** Null when the conversation is not an Oh My Pi conversation. */
  describe(conversationId: string): Promise<OmpWatchedConversation | null>;
  /** Whether the session's last turn failed on a usage limit. */
  limitReached(conversation: OmpWatchedConversation): Promise<boolean>;
  emit(event: OmpAccountsEvent): void;
  logger: Pick<Logger, 'info' | 'warn'>;
  now(): number;
};

export class OmpLimitWatch {
  private readonly pending = new Set<string>();
  private readonly lastNotice = new Map<string, number>();
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly deps: OmpLimitWatchDeps) {}

  /** Feed every delivered agent event here. Never throws; the check runs in the background. */
  handleAgentEvent(event: AgentEvent): void {
    if (this.disposed || event.providerId !== OMP_ACCOUNTS_PROVIDER_ID) return;
    if (event.type !== 'stop' && event.type !== 'error') return;
    const id = event.conversationId;
    if (this.pending.has(id)) return;
    this.pending.add(id);
    this.queue = this.queue
      .then(() => this.check(id))
      .catch((error: unknown) => {
        this.deps.logger.warn('OmpAccounts: usage limit check failed', {
          conversationId: id,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => this.pending.delete(id));
  }

  /** Resolves once every queued check has finished. */
  idle(): Promise<void> {
    return this.queue;
  }

  dispose(): void {
    this.disposed = true;
  }

  private async check(conversationId: string): Promise<void> {
    if (this.disposed) return;
    const last = this.lastNotice.get(conversationId);
    if (last !== undefined && this.deps.now() - last < OMP_LIMIT_NOTICE_COOLDOWN_MS) return;
    const conversation = await this.deps.describe(conversationId);
    if (!conversation?.local) return;
    if (!(await this.deps.limitReached(conversation))) return;
    this.lastNotice.set(conversationId, this.deps.now());
    this.deps.logger.info('OmpAccounts: every account was at its limit', { conversationId });
    this.deps.emit({
      type: 'limit-unhandled',
      conversationId: conversation.conversationId,
      projectId: conversation.projectId,
      taskId: conversation.taskId,
      accountId: conversation.accountId,
      reason: 'no-eligible-account',
      message: OMP_ALL_ACCOUNTS_LIMIT_MESSAGE,
    });
  }
}

export function createOmpLimitWatch(deps: OmpLimitWatchDeps): OmpLimitWatch {
  return new OmpLimitWatch(deps);
}

/**
 * The `limitReached` check against the session file: the last assistant message failed with
 * Oh My Pi's usage-limit error. False when the session or its file is unknown.
 */
export function createOmpSessionLimitCheck(options: {
  agentDir(): Promise<string>;
  fs?: OmpSessionFs;
}): (conversation: OmpWatchedConversation) => Promise<boolean> {
  return async (conversation) => {
    if (!conversation.sessionId) return false;
    const agentDir = await options.agentDir();
    const file = await findOmpSessionFile(agentDir, conversation.sessionId, options.fs);
    if (!file) return false;
    return (await readOmpSessionTail(file, undefined, options.fs)).usageLimitReached;
  };
}
