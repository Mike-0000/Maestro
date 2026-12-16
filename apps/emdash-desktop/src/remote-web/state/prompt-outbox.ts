import type { RemoteAgent } from '@emdash/core/services/remote-control/api';
import { abortableWait } from '@emdash/shared/scheduling';
import { WireError } from '@emdash/wire/rpc';
import { makeAutoObservable, observable, reaction, runInAction } from 'mobx';
import { encodePastedText } from '../lib/terminal-keys';
import { randomUuid } from '../lib/uuid';
import type { RemoteApi } from '../lib/wire-link';
import type { AppStore } from './app-store';

type PromptHost = Pick<
  AppStore,
  'agentById' | 'canSend' | 'deviceKey' | 'overview' | 'readLocal' | 'saveLocal' | 'removeLocal'
> & {
  readonly api: { remote: Pick<RemoteApi['remote'], 'submitPrompt' | 'startAgent'> } | null;
};

const STORAGE_KEY = 'prompt-outbox-v1';
const MAX_WAITING = 20;
const MAX_WAIT_MS = 24 * 60 * 60 * 1_000;
const UNKNOWN = 'Check the terminal before retrying. The message may have arrived.';
const CHANGED = 'The agent changed. Review the message before sending it again.';
const OFFLINE_ONLY = 'Only ordinary messages can wait. Send this when connected.';

interface Attempt {
  operationId: string;
  bootId: string;
  status: 'sending' | 'uncertain' | 'failed';
  reason?: string;
}

export interface PendingPrompt extends Omit<Attempt, 'status'> {
  status: Attempt['status'] | 'waiting' | 'editing';
  text: string;
  bracketedPaste: boolean;
  sessionStartedAt: number;
  createdAt: number;
}

interface Thread {
  draft: string;
  queue: readonly PendingPrompt[];
}

interface NewAgentDraft {
  projectId: string | null;
  providerId: string | null;
  prompt: string;
  attempt?: Attempt;
}

interface Snapshot {
  threads: [string, Thread][];
  newAgent: NewAgentDraft;
}

const EMPTY: Thread = { draft: '', queue: [] };
const NEW_AGENT: NewAgentDraft = { prompt: '', projectId: null, providerId: null };

/** Anything that looks like a key, approval, command or destructive instruction stays live-only. */
export function ordinaryPrompt(text: string): boolean {
  const body = text.trim();
  return (
    /^\p{L}/u.test(body) &&
    /\p{L}.*\p{L}/u.test(body) &&
    !/^[^\S\r\n]*[/!$>:\\#@]/mu.test(body) &&
    !/^(?:y|n|yes|no|ok(?:ay)?|sure|cancel|continue|always|never|stop)\b/iu.test(body) &&
    !/\b(?:confirm|approved?|accept|allow|deny|reject|go ahead|proceed|do it|go for it)\b/iu.test(
      body
    ) &&
    !/\b(?:rm|rmdir|del|delete|destroy|erase|wipe|drop|kill|reset|revert|overwrite|purge|uninstall|sudo|shutdown|reboot|deploy|publish|git push)\b/iu.test(
      body
    ) &&
    !hasControl(text)
  );
}

function hasControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code < 32 && code !== 10 && code !== 13) || (code >= 127 && code <= 159)) return true;
  }
  return false;
}

function canWait(agent: RemoteAgent, text: string): boolean {
  return !agent.needsAttention && agent.status !== 'awaiting-input' && ordinaryPrompt(text);
}

function active(
  agent: RemoteAgent | undefined
): agent is RemoteAgent & { sessionStartedAt: number } {
  return Boolean(
    agent?.running &&
    agent.kind === 'terminal' &&
    !agent.archived &&
    !agent.inputBlocked &&
    agent.sessionStartedAt != null
  );
}

/**
 * Lives with the paired device, not the screen. Draft and queue move together in a single
 * encrypted record. A crash after the write-ahead 'sending' mark can never cause an automatic
 * replay: only a person can retry, using the original operation, session and boot IDs.
 */
export class PromptOutbox {
  ready = false;
  otherTab = false;
  storageFailed = false;
  newAgent = NEW_AGENT;
  readonly delivered = observable.set<string>();
  private readonly threads = observable.map<string, Thread>(undefined, { deep: false });
  private persistent = true;
  private generation = 0;
  private connection = 0;
  private writing = Promise.resolve(true);
  private pending: Promise<boolean> | null = null;

  constructor(private readonly app: PromptHost) {
    makeAutoObservable<
      PromptOutbox,
      'app' | 'threads' | 'persistent' | 'generation' | 'connection' | 'writing' | 'pending'
    >(this, {
      app: false,
      threads: false,
      delivered: false,
      newAgent: observable.ref,
      persistent: false,
      generation: false,
      connection: false,
      writing: false,
      pending: false,
    });
  }

  start(persistent = true): () => void {
    this.otherTab = false;
    this.persistent = persistent;
    const stopOwner = reaction(
      () => this.app.deviceKey,
      (key) => this.activate(key),
      { fireImmediately: true }
    );
    const stopDelivery = reaction(
      () => (this.ready && this.app.canSend && this.app.api ? this.app.overview : null),
      (overview) => {
        if (!overview) {
          this.connection++;
          return;
        }
        for (const [id, thread] of this.threads) {
          if (thread.queue.length) this.drain(id);
        }
      },
      { fireImmediately: true }
    );
    return () => {
      stopOwner();
      stopDelivery();
      this.activate(null);
    };
  }

  /** Stop accepting new work before handing the committed state to the next tab. */
  suspend(): Promise<boolean> {
    this.otherTab = true;
    this.ready = false;
    return this.writing;
  }

  private activate(key: string | null): void {
    const generation = ++this.generation;
    this.ready = false;
    this.storageFailed = false;
    this.threads.clear();
    this.delivered.clear();
    this.newAgent = NEW_AGENT;
    this.pending = null;
    if (!key || this.otherTab) return;
    if (!this.persistent) {
      this.storageFailed = true;
      this.ready = true;
      return;
    }
    void this.app.readLocal<Snapshot>(STORAGE_KEY).then((saved) => {
      if (generation !== this.generation || this.otherTab) return;
      runInAction(() => {
        if (saved) {
          for (const [id, thread] of saved.threads) {
            for (const prompt of thread.queue) {
              if (prompt.status === 'sending') {
                prompt.status = 'uncertain';
                prompt.reason = UNKNOWN;
              }
            }
            this.threads.set(id, thread);
          }
          const attempt = saved.newAgent.attempt;
          if (attempt?.status === 'sending') {
            attempt.status = 'uncertain';
            attempt.reason = 'Check the agent list. This agent may already have started.';
          }
          this.newAgent = saved.newAgent;
        }
        this.ready = true;
      });
    });
  }

  /** Coalesce edits made during an encryption/write. Always take the latest complete snapshot. */
  private save(): Promise<boolean> {
    if (!this.persistent) return Promise.resolve(false);
    if (this.pending) return this.pending;
    const generation = this.generation;
    this.pending = this.writing.then(async () => {
      if (generation !== this.generation) return false;
      this.pending = null;
      const snapshot: Snapshot = { threads: Array.from(this.threads), newAgent: this.newAgent };
      let saved = false;
      try {
        if (!snapshot.threads.length && snapshot.newAgent === NEW_AGENT) {
          await this.app.removeLocal(STORAGE_KEY);
        } else {
          await this.app.saveLocal(STORAGE_KEY, snapshot);
        }
        saved = true;
      } catch {
        // In private browsing the draft is still usable in this tab, but not durable.
      }
      if (generation !== this.generation) return false;
      runInAction(() => {
        this.storageFailed = !saved;
      });
      return saved;
    });
    this.writing = this.pending;
    return this.pending;
  }

  thread(id: string): Thread {
    return this.threads.get(id) ?? EMPTY;
  }

  private setThread(id: string, thread: Thread): Promise<boolean> {
    if (thread.draft || thread.queue.length) this.threads.set(id, thread);
    else this.threads.delete(id);
    return this.save();
  }

  text(id: string): string {
    const thread = this.thread(id);
    return thread.queue.find((item) => item.status === 'editing')?.text ?? thread.draft;
  }

  setText(id: string, text: string): void {
    if (!this.ready) return;
    this.delivered.delete(id);
    const thread = this.thread(id);
    const editing = thread.queue.find((item) => item.status === 'editing');
    if (editing) this.replace(id, editing, { ...editing, text });
    else void this.setThread(id, { ...thread, draft: text });
  }

  private replace(id: string, previous: PendingPrompt, next?: PendingPrompt): void {
    const { draft, queue } = this.thread(id);
    const items = next
      ? queue.map((item) => (item === previous ? next : item))
      : queue.filter((item) => item !== previous);
    void this.setThread(id, { draft, queue: items });
  }

  edit(id: string, item: PendingPrompt): void {
    if (!this.ready || (item.status !== 'waiting' && item.status !== 'failed')) return;
    this.replace(id, item, { ...item, status: 'editing', reason: undefined });
  }

  cancel(id: string, item: PendingPrompt): void {
    if (!this.ready || item.status === 'sending') return;
    const { draft, queue } = this.thread(id);
    if (!queue.includes(item)) return;
    if (item.status === 'uncertain') {
      // Dismissing an unknown result is not permission to press Enter on a partial paste.
      const rest = queue.filter((entry) => entry !== item);
      void this.setThread(id, {
        draft,
        queue: rest.map((entry) =>
          entry.status === 'waiting'
            ? { ...entry, status: 'failed', reason: 'Check the earlier delivery before sending.' }
            : entry
        ),
      });
      return;
    }
    this.replace(id, item);
    this.drain(id);
  }

  /** null means the current terminal has not yet supplied its paste mode. */
  problem(id: string, bracketedPaste: boolean | null): string | null {
    const agent = this.app.agentById(id);
    const text = this.text(id);
    const { queue } = this.thread(id);
    if (!text.trim()) return null;
    if (agent?.inputBlocked) return 'Answer the question directly in the live terminal.';
    if (!agent?.running || agent.archived) return 'A running agent is needed to send.';
    if (!this.app.overview?.host.bootId || agent.sessionStartedAt == null) {
      return 'Waiting for the host to identify this session.';
    }
    if (hasControl(text)) return 'Remove tabs and terminal control characters before sending.';
    if (!bracketedPaste && /[\r\n]/.test(text.trimEnd())) {
      return 'Multi-line messages need a terminal with bracketed paste enabled.';
    }
    if (text.length > 1_000_000 - (bracketedPaste ? 12 : 0)) return 'Message is too long.';
    const editing = queue.find((item) => item.status === 'editing');
    if (!editing && queue.length >= MAX_WAITING) return 'Finish or cancel a waiting message first.';
    const waiting = !this.app.canSend || !this.app.api || (queue.length && editing !== queue[0]);
    if (waiting && !canWait(agent, text)) return OFFLINE_ONLY;
    if (waiting && this.storageFailed) return 'Keep this tab open and send when connected.';
    if (!waiting && bracketedPaste === null) return 'Connecting to the terminal…';
    return null;
  }

  submit(id: string, bracketedPaste: boolean | null): void {
    const agent = this.app.agentById(id);
    const bootId = this.app.overview?.host.bootId;
    const text = this.text(id);
    if (
      !this.ready ||
      !bootId ||
      !active(agent) ||
      !text.trim() ||
      this.problem(id, bracketedPaste)
    ) {
      return;
    }
    const { draft, queue } = this.thread(id);
    const editing = queue.find((item) => item.status === 'editing');
    const direct = this.app.canSend && this.app.api && (!queue.length || editing === queue[0]);
    const item: PendingPrompt = {
      operationId: randomUuid(),
      createdAt: Date.now(),
      bootId,
      sessionStartedAt: agent.sessionStartedAt,
      status: direct ? 'sending' : 'waiting',
      text,
      bracketedPaste: bracketedPaste ?? false,
    };
    const items = editing ? queue.map((p) => (p === editing ? item : p)) : [...queue, item];
    this.delivered.delete(id);
    void this.setThread(id, { draft: editing ? draft : '', queue: items });
    if (direct) void this.deliver(id, item, 'direct');
  }

  private matches(id: string, item: PendingPrompt): boolean {
    const agent = this.app.agentById(id);
    return (
      active(agent) &&
      agent.sessionStartedAt === item.sessionStartedAt &&
      item.bootId === this.app.overview?.host.bootId
    );
  }

  canRetry(id: string, item: PendingPrompt): boolean {
    const agent = this.app.agentById(id);
    return (
      this.ready &&
      this.app.canSend &&
      this.thread(id).queue[0] === item &&
      (item.status === 'failed' || item.status === 'uncertain') &&
      this.matches(id, item) &&
      !!agent &&
      canWait(agent, item.text)
    );
  }

  retry(id: string, item: PendingPrompt): void {
    if (!this.canRetry(id, item)) return;
    const next: PendingPrompt = {
      ...item,
      status: 'sending',
      operationId: item.status === 'uncertain' ? item.operationId : randomUuid(),
      reason: undefined,
    };
    this.replace(id, item, next);
    void this.deliver(id, next, item.status === 'uncertain' ? 'retry' : 'waiting');
  }

  private drain(id: string): void {
    if (!this.app.canSend || !this.app.api) return;
    const agent = this.app.agentById(id);
    // Once the target changes, even messages behind a blocked head need a fresh review.
    for (const item of this.thread(id).queue) {
      if (item.status !== 'waiting') continue;
      if (Date.now() - item.createdAt >= MAX_WAIT_MS) {
        this.replace(id, item, {
          ...item,
          status: 'failed',
          reason: 'Waiting more than a day. Review before sending.',
        });
      } else if (!this.matches(id, item) || !agent || !canWait(agent, item.text)) {
        this.replace(id, item, { ...item, status: 'failed', reason: CHANGED });
      }
    }
    const head = this.thread(id).queue[0];
    if (head?.status !== 'waiting') return;
    const next: PendingPrompt = { ...head, status: 'sending' };
    this.replace(id, head, next);
    void this.deliver(id, next, 'waiting');
  }

  private async deliver(
    id: string,
    item: PendingPrompt,
    mode: 'direct' | 'waiting' | 'retry'
  ): Promise<void> {
    const connection = this.connection;
    const saved = await this.save();
    if (!this.ready || this.thread(id).queue[0] !== item) return;
    const api = this.app.api;
    const agent = this.app.agentById(id);
    const offline = !api || !this.app.canSend || connection !== this.connection;
    if (
      offline ||
      !this.matches(id, item) ||
      (mode !== 'direct' && (!agent || !canWait(agent, item.text) || !saved))
    ) {
      this.replace(id, item, {
        ...item,
        status: mode === 'retry' ? 'uncertain' : 'failed',
        reason:
          mode === 'retry'
            ? UNKNOWN
            : offline
              ? 'Connection changed. Retry when connected.'
              : !saved
                ? 'Couldn’t save the delivery status. Check device storage.'
                : CHANGED,
      });
      return;
    }
    const { bootId, operationId, sessionStartedAt } = item;
    const data = encodePastedText(item.text, item);
    try {
      const result = await api.remote.submitPrompt(
        { conversationId: id, bootId, operationId, sessionStartedAt, data },
        { requireConnected: true }
      );
      if (!this.ready || this.thread(id).queue[0] !== item) return;
      if (!result.success) {
        this.replace(id, item, {
          ...item,
          status: result.error.type === 'uncertain' ? 'uncertain' : 'failed',
          reason: result.error.message,
        });
        return;
      }
      runInAction(() => {
        this.replace(id, item);
        this.delivered.add(id);
        this.drain(id);
      });
    } catch (error) {
      if (!this.ready || this.thread(id).queue[0] !== item) return;
      const notSent =
        mode !== 'retry' && error instanceof WireError && error.delivery === 'not-sent';
      this.replace(id, item, {
        ...item,
        status: notSent ? 'failed' : 'uncertain',
        reason: notSent ? 'Not sent. Retry when connected.' : UNKNOWN,
      });
    }
  }

  updateNewAgent(draft: Omit<NewAgentDraft, 'attempt'>): void {
    if (!this.ready || this.newAgent.attempt?.status === 'sending') return;
    this.newAgent = draft;
    void this.save();
  }

  async startAgent(draft: Omit<NewAgentDraft, 'attempt'>): Promise<string | undefined> {
    const api = this.app.api;
    const bootId = this.app.overview?.host.bootId;
    const previous = this.newAgent.attempt;
    if (!this.ready || !this.app.canSend || !api || !bootId || previous?.status === 'sending') {
      return;
    }
    if (previous && previous.bootId !== bootId) return;
    const { projectId, providerId, prompt } = previous ? this.newAgent : draft;
    if (!projectId || !prompt.trim()) return;
    const operationId = previous?.status === 'uncertain' ? previous.operationId : randomUuid();
    const attempt: Attempt = { bootId, operationId, status: 'sending' };
    this.newAgent = { projectId, providerId, prompt, attempt };
    const connection = this.connection;
    await this.save();
    if (!this.ready || this.newAgent.attempt !== attempt) return;
    if (!this.app.canSend || api !== this.app.api || connection !== this.connection) {
      this.startFailed(
        attempt,
        'Connection changed. Retry when connected.',
        previous?.status === 'uncertain'
      );
      return;
    }
    try {
      const result = await api.remote.startAgent(
        {
          projectId,
          providerId: providerId ?? undefined,
          prompt: prompt.trim(),
          bootId,
          operationId,
        },
        { requireConnected: true }
      );
      if (!this.ready || this.newAgent.attempt !== attempt) return;
      if (!result.success) {
        this.startFailed(attempt, result.error.message, result.error.type === 'uncertain');
        return;
      }
      runInAction(() => {
        this.newAgent = NEW_AGENT;
        void this.save();
      });
      return result.data.conversationId;
    } catch (error) {
      if (!this.ready || this.newAgent.attempt !== attempt) return;
      const notSent =
        previous?.status !== 'uncertain' &&
        error instanceof WireError &&
        error.delivery === 'not-sent';
      this.startFailed(
        attempt,
        notSent
          ? 'Not sent. Retry when connected.'
          : 'Check the agent list. This agent may already have started.',
        !notSent
      );
    }
  }

  private startFailed(attempt: Attempt, reason: string, uncertain: boolean): void {
    this.newAgent = {
      ...this.newAgent,
      attempt: { ...attempt, status: uncertain ? 'uncertain' : 'failed', reason },
    };
    void this.save();
  }
}

const outboxes = new WeakMap<AppStore, PromptOutbox>();

export function promptOutbox(app: AppStore): PromptOutbox {
  let outbox = outboxes.get(app);
  if (!outbox) {
    outbox = new PromptOutbox(app);
    outboxes.set(app, outbox);
  }
  return outbox;
}

/**
 * Only one tab may own the encrypted outbox. Focus requests a handoff, not a copy: the next
 * writer always reloads after the old writer has finished saving (including edits/cancellations).
 * The channel carries no draft data. Web Locks also release if the owning process dies.
 */
export function startPromptOutbox(app: AppStore): () => void {
  const box = promptOutbox(app);
  if (!navigator.locks) return box.start(false);

  const name = 'maestro:prompt-outbox';
  const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(name);
  let claim: AbortController | null = null;
  let fallback: (() => void) | undefined;

  const release = (): void => {
    claim?.abort();
    claim = null;
  };
  const request = (): void => {
    if (document.hidden || fallback) return;
    if (document.hasFocus()) channel?.postMessage('request');
    if (claim) return;
    const controller = new AbortController();
    claim = controller;
    const { signal } = controller;
    void box.suspend();
    void navigator.locks
      .request(name, { signal }, async () => {
        if (signal.aborted) return;
        const stop = box.start();
        await abortableWait<void>({}, ({ resolve }) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        await box.suspend();
        stop();
      })
      .catch(() => {
        // A browser may expose locks but refuse access (e.g. restricted storage). Never write
        // the shared record without the lock.
        if (!signal.aborted) fallback = box.start(false);
      });
  };
  const visibility = (): void => {
    // Backgrounding alone is not a handoff: finish pending deliveries and keep focus and drafts.
    if (document.hidden && !channel) release();
    else request();
  };
  if (channel) {
    channel.onmessage = () => {
      if (!document.hasFocus()) release();
    };
  }
  window.addEventListener('focus', request);
  window.addEventListener('pageshow', request);
  window.addEventListener('pagehide', release);
  document.addEventListener('visibilitychange', visibility);
  request();
  return () => {
    window.removeEventListener('focus', request);
    window.removeEventListener('pageshow', request);
    window.removeEventListener('pagehide', release);
    document.removeEventListener('visibilitychange', visibility);
    channel?.close();
    release();
    fallback?.();
  };
}
