import { randomUUID } from 'node:crypto';
import { err, ok, type Result } from '@emdash/shared';
import type { Clock, TimerHandle } from '@emdash/shared/scheduling';
import {
  RELAY_MAX_KEYS,
  RELAY_MAX_VALUE_BYTES,
  RELAY_NO_BRAIN_WAIT_MS,
  RELAY_REPLY_TIMEOUT_MS,
  type ViewerInboxEvent,
  type ViewersSendError,
} from '../api/schemas';

export type BrainRelayDeps = {
  clock: Clock;
  /** Emits an event on `viewerId`'s inbox. */
  deliver(viewerId: string, event: ViewerInboxEvent): void;
};

export type PublishRefusal = 'too-large' | 'too-many-keys' | 'not-serializable';

type SendResult = Result<unknown, ViewersSendError>;

type InFlight = {
  to: string;
  resolve(result: SendResult): void;
  timer: TimerHandle;
};

type Waiting = {
  event: ViewerInboxEvent;
  resolve(result: SendResult): void;
  timer: TimerHandle;
};

function mirrorId(channel: string, key: string): string {
  return `${channel}\u0000${key}`;
}

/**
 * The host's half of the relay between the brain and the views. Keeps the brain's latest value per
 * `(channel, key)` (1 MiB each, 500 keys) for late views, and carries a view's command to the
 * brain's inbox, waiting 10 s for its reply. With no brain a command waits up to 5 s for one.
 * Fencing by holder and epoch is the caller's (`ViewersService`); this only knows the holder.
 */
export class BrainRelay {
  private holder: string | null = null;
  private readonly values = new Map<string, unknown>();
  private readonly watchers = new Map<string, Set<(value: unknown) => void>>();
  private readonly inFlight = new Map<string, InFlight>();
  private waiting: Waiting[] = [];

  constructor(private readonly deps: BrainRelayDeps) {}

  /**
   * The lease moved. Commands the old brain has not answered fail (it may or may not have acted
   * on them, so they are not sent again); commands waiting for a brain go to the new one.
   */
  setHolder(holder: string | null): void {
    if (holder === this.holder) return;
    this.holder = holder;
    for (const [id, entry] of [...this.inFlight]) {
      if (entry.to === holder) continue;
      this.inFlight.delete(id);
      void entry.timer.dispose();
      entry.resolve(
        err({ type: 'failed', message: 'The conductor moved to another device; try again.' })
      );
    }
    if (holder === null) return;
    const waiting = this.waiting;
    this.waiting = [];
    for (const entry of waiting) {
      void entry.timer.dispose();
      this.dispatch(holder, entry.event, entry.resolve);
    }
  }

  publish(channel: string, key: string, value: unknown): Result<void, PublishRefusal> {
    const id = mirrorId(channel, key);
    const next = value === undefined ? null : value;
    let bytes: number;
    try {
      bytes = Buffer.byteLength(JSON.stringify(next) ?? 'null', 'utf8');
    } catch {
      return err('not-serializable');
    }
    if (bytes > RELAY_MAX_VALUE_BYTES) return err('too-large');
    if (!this.values.has(id) && this.values.size >= RELAY_MAX_KEYS) return err('too-many-keys');
    this.values.set(id, next);
    this.notify(id, next);
    return ok();
  }

  /** The latest value for `(channel, key)`, or null. */
  value(channel: string, key: string): unknown {
    const id = mirrorId(channel, key);
    return this.values.has(id) ? this.values.get(id) : null;
  }

  /** Calls `listener` on every change of `(channel, key)`. */
  watch(channel: string, key: string, listener: (value: unknown) => void): () => void {
    const id = mirrorId(channel, key);
    let set = this.watchers.get(id);
    if (!set) {
      set = new Set();
      this.watchers.set(id, set);
    }
    set.add(listener);
    return () => {
      const current = this.watchers.get(id);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.watchers.delete(id);
    };
  }

  /** Every grant starts the mirror empty: the new brain publishes what it has. */
  clearMirror(): void {
    const ids = [...this.values.keys()];
    this.values.clear();
    for (const id of ids) this.notify(id, null);
  }

  get mirrorSize(): number {
    return this.values.size;
  }

  send(from: string, channel: string, payload: unknown): Promise<SendResult> {
    const event: ViewerInboxEvent = { id: randomUUID(), from, channel, payload };
    return new Promise<SendResult>((resolve) => {
      if (this.holder !== null) {
        this.dispatch(this.holder, event, resolve);
        return;
      }
      const entry: Waiting = {
        event,
        resolve,
        timer: this.deps.clock.schedule(RELAY_NO_BRAIN_WAIT_MS, () => {
          this.waiting = this.waiting.filter((candidate) => candidate !== entry);
          resolve(err({ type: 'no-brain', message: 'No device is running the conductor.' }));
        }),
      };
      this.waiting.push(entry);
    });
  }

  /** The brain's answer. Accepted only from the viewer the command went to, while it holds. */
  reply(from: string, id: string, isOk: boolean, value: unknown): boolean {
    const entry = this.inFlight.get(id);
    if (!entry || entry.to !== from || this.holder !== from) return false;
    this.inFlight.delete(id);
    void entry.timer.dispose();
    if (isOk) entry.resolve(ok(value));
    else entry.resolve(err({ type: 'failed', message: failureMessage(value) }));
    return true;
  }

  /** Commands sent but not yet answered or failed (tests and diagnostics). */
  get pendingCount(): number {
    return this.inFlight.size + this.waiting.length;
  }

  dispose(): void {
    const failure = err<ViewersSendError>({
      type: 'failed',
      message: 'The host is shutting down.',
    });
    for (const entry of this.inFlight.values()) {
      void entry.timer.dispose();
      entry.resolve(failure);
    }
    this.inFlight.clear();
    for (const entry of this.waiting) {
      void entry.timer.dispose();
      entry.resolve(failure);
    }
    this.waiting = [];
    this.watchers.clear();
  }

  private dispatch(to: string, event: ViewerInboxEvent, resolve: (result: SendResult) => void) {
    const timer = this.deps.clock.schedule(RELAY_REPLY_TIMEOUT_MS, () => {
      if (!this.inFlight.delete(event.id)) return;
      resolve(err({ type: 'timeout', message: 'The conductor did not answer in time.' }));
    });
    this.inFlight.set(event.id, { to, resolve, timer });
    this.deps.deliver(to, event);
  }

  private notify(id: string, value: unknown): void {
    const set = this.watchers.get(id);
    if (!set) return;
    for (const listener of [...set]) listener(value);
  }
}

function failureMessage(value: unknown): string {
  if (typeof value === 'string' && value) return value;
  if (value && typeof value === 'object' && 'message' in value) {
    const message = (value as { message: unknown }).message;
    if (typeof message === 'string' && message) return message;
  }
  return 'The conductor could not do that.';
}
