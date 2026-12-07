import { err, ok, type Result } from '@emdash/shared';
import { createScope, type Scope } from '@emdash/shared/concurrency';
import { observe, remote, type RemoteModel } from '@emdash/wire/state';
import { makeObservable, observable, runInAction } from 'mobx';
import { log } from '@core/primitives/logging/browser/logger';
import { viewersContract } from '../contract';
import type { ViewerInboxEvent, ViewerNotice, ViewersSendError } from '../schemas';
import { brainRole } from './brain-role';
import { getViewersClient, type ViewersClient } from './client';

/** What a brain command handler gets besides the payload. */
export type BrainCommandContext = { from: string };
export type BrainCommandHandler = (
  payload: unknown,
  context: BrainCommandContext
) => unknown | Promise<unknown>;

/** A view of the brain's latest value for one `(channel, key)`. MobX observable. */
export type MirrorHandle<T> = {
  /** Null while the brain has published nothing since the lease was last granted. */
  readonly value: T | null;
  /** True once the host answered at least once. */
  readonly loaded: boolean;
  dispose(): void;
};

export type MirrorOptions<T> = {
  /** Checks a value; return null (or throw) to treat it as absent. */
  parse?: (value: unknown) => T | null;
};

/** What the relay needs to know about this page's role. */
export type RelayRole = {
  readonly viewerId: string;
  readonly isBrain: boolean;
  readonly epoch: number | null;
};

export type ViewerRelayDeps = {
  getClient: () => Promise<ViewersClient>;
  role: RelayRole;
};

class MirrorBox<T> implements MirrorHandle<T> {
  value: T | null = null;
  loaded = false;

  constructor(private readonly scope: Scope) {
    makeObservable(this, { value: observable.ref, loaded: observable });
  }

  dispose(): void {
    void this.scope.dispose();
  }
}

/**
 * The page's half of the relay. The brain publishes values (`publishMirror`) and answers commands
 * (`onBrainCommand`); every page reads mirrored values (`mirror`) and sends commands to the brain
 * (`sendToBrain`). The brain can also ask one viewer to do something on its own device (`notify`,
 * received with `onNotice`).
 */
export class ViewerRelay {
  private readonly handlers = new Map<string, BrainCommandHandler>();
  private readonly noticeHandlers = new Set<(notice: ViewerNotice) => void>();
  private readonly publishing = new Map<
    string,
    { channel: string; key: string; pending: { value: unknown } | undefined }
  >();
  private mirrorModel: Promise<RemoteModel<typeof viewersContract.mirror>> | undefined;
  private readonly scope = createScope({ label: 'viewer-relay' });
  private started = false;

  constructor(private readonly deps: ViewerRelayDeps) {}

  /**
   * Subscribes to this page's inbox and notices. Called by the viewer session at startup, before
   * this page can be granted the lease, so no command to it is lost.
   */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    const client = await this.deps.getClient();
    const viewerId = this.deps.role.viewerId;
    const stopInbox = await client.inbox.subscribe(viewerId, {
      onEvent: (event) => void this.handleInbox(client, event),
    });
    this.scope.add(() => stopInbox());
    const stopNotices = await client.notices.subscribe(viewerId, {
      onEvent: (notice) => this.deliverNotice(notice),
    });
    this.scope.add(() => stopNotices());
  }

  /**
   * Brain only: makes `value` the latest for `(channel, key)`. Ignored on a view. Calls for the
   * same key coalesce: while one is in flight only the newest value waits behind it.
   */
  publishMirror(channel: string, key: string, value: unknown): void {
    if (!this.deps.role.isBrain) return;
    const id = `${channel}\u0000${key}`;
    const current = this.publishing.get(id);
    if (current) {
      current.pending = { value };
      return;
    }
    const entry = { channel, key, pending: undefined as { value: unknown } | undefined };
    this.publishing.set(id, entry);
    void this.flushPublish(id, entry, value);
  }

  /** The brain's latest value for `(channel, key)`, live. Dispose when done. */
  mirror<T = unknown>(
    channel: string,
    key: string,
    options: MirrorOptions<T> = {}
  ): MirrorHandle<T> {
    const scope = createScope({ label: `viewer-mirror:${channel}` });
    const box = new MirrorBox<T>(scope);
    const parse = (value: unknown): T | null => {
      if (value === null || value === undefined) return null;
      if (!options.parse) return value as T;
      try {
        return options.parse(value);
      } catch (error) {
        log.warn('viewers: mirrored value refused', { channel, error: String(error) });
        return null;
      }
    };
    void this.getMirrorModel()
      .then((model) => {
        if (scope.disposed) return;
        observe(
          model({ channel, key }).states.value,
          (current) => {
            if (current.status === 'error' || current.status === 'loading') return;
            runInAction(() => {
              box.value = parse(current.value);
              box.loaded = true;
            });
          },
          { scope }
        );
      })
      .catch((error: unknown) => {
        log.warn('viewers: mirror unavailable', { channel, error: String(error) });
      });
    return box;
  }

  /**
   * Sends a command to the brain and resolves with its answer (when it accepted the command, not
   * when the work finished). On the brain itself the handler runs here.
   */
  async sendToBrain(channel: string, payload: unknown): Promise<Result<unknown, ViewersSendError>> {
    const local = this.deps.role.isBrain ? this.handlers.get(channel) : undefined;
    if (local) {
      try {
        return ok(await local(payload, { from: this.deps.role.viewerId }));
      } catch (error) {
        return err({ type: 'failed', message: messageOf(error) });
      }
    }
    try {
      const client = await this.deps.getClient();
      return await client.send({ viewerId: this.deps.role.viewerId, channel, payload });
    } catch (error) {
      return err({ type: 'failed', message: messageOf(error) });
    }
  }

  /**
   * Handles commands sent to the brain on `channel`. Only the brain receives them; the handler's
   * return value is the sender's answer, a throw its failure. Returns an unregister function.
   */
  onBrainCommand(channel: string, handler: BrainCommandHandler): () => void {
    if (this.handlers.has(channel)) {
      log.warn('viewers: brain command handler replaced', { channel });
    }
    this.handlers.set(channel, handler);
    return () => {
      if (this.handlers.get(channel) === handler) this.handlers.delete(channel);
    };
  }

  /** Receives the brain's notices for this page. Returns an unregister function. */
  onNotice(handler: (notice: ViewerNotice) => void): () => void {
    this.noticeHandlers.add(handler);
    return () => this.noticeHandlers.delete(handler);
  }

  /** Brain only: a notice for viewer `to` (this page included). Ignored on a view. */
  notify(to: string, notice: ViewerNotice): void {
    const { role } = this.deps;
    if (!role.isBrain || role.epoch === null) return;
    if (to === role.viewerId) {
      this.deliverNotice(notice);
      return;
    }
    const epoch = role.epoch;
    void this.deps
      .getClient()
      .then((client) => client.notify({ viewerId: role.viewerId, epoch, to, notice }))
      .catch((error: unknown) => {
        log.warn('viewers: notice not delivered', { error: String(error) });
      });
  }

  dispose(): void {
    void this.scope.dispose();
    this.handlers.clear();
    this.noticeHandlers.clear();
  }

  private getMirrorModel(): Promise<RemoteModel<typeof viewersContract.mirror>> {
    this.mirrorModel ??= this.deps
      .getClient()
      .then((client) => remote(viewersContract.mirror, client.mirror, { lingerMs: 15_000 }));
    return this.mirrorModel;
  }

  private async flushPublish(
    id: string,
    entry: { channel: string; key: string; pending: { value: unknown } | undefined },
    value: unknown
  ): Promise<void> {
    let next: { value: unknown } | undefined = { value };
    while (next) {
      const { role } = this.deps;
      if (!role.isBrain || role.epoch === null) break;
      const epoch = role.epoch;
      try {
        const client = await this.deps.getClient();
        await client.publish({
          viewerId: role.viewerId,
          epoch,
          channel: entry.channel,
          key: entry.key,
          value: next.value,
        });
      } catch (error) {
        log.warn('viewers: publish failed', { channel: entry.channel, error: String(error) });
      }
      next = entry.pending;
      entry.pending = undefined;
    }
    if (this.publishing.get(id) === entry) this.publishing.delete(id);
  }

  private async handleInbox(client: ViewersClient, event: ViewerInboxEvent): Promise<void> {
    const viewerId = this.deps.role.viewerId;
    const handler = this.deps.role.isBrain ? this.handlers.get(event.channel) : undefined;
    let answer: { ok: boolean; value: unknown };
    if (!handler) {
      answer = {
        ok: false,
        value: this.deps.role.isBrain
          ? `Nothing on the brain handles "${event.channel}".`
          : 'This device is not running the conductor.',
      };
    } else {
      try {
        answer = { ok: true, value: await handler(event.payload, { from: event.from }) };
      } catch (error) {
        answer = { ok: false, value: messageOf(error) };
      }
    }
    try {
      await client.reply({ viewerId, id: event.id, ok: answer.ok, value: answer.value ?? null });
    } catch (error) {
      log.warn('viewers: reply not delivered', { channel: event.channel, error: String(error) });
    }
  }

  private deliverNotice(notice: ViewerNotice): void {
    for (const handler of [...this.noticeHandlers]) {
      try {
        handler(notice);
      } catch (error) {
        log.warn('viewers: notice handler failed', { error: String(error) });
      }
    }
  }
}

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return 'The conductor could not do that.';
}

/** This page's relay. */
export const viewerRelay = new ViewerRelay({ getClient: getViewersClient, role: brainRole });

/** Brain only: the latest value for `(channel, key)`; ignored on a view. */
export function publishMirror(channel: string, key: string, value: unknown): void {
  viewerRelay.publishMirror(channel, key, value);
}

/** The brain's latest value for `(channel, key)`, live (MobX). Dispose when done. */
export function mirror<T = unknown>(
  channel: string,
  key: string,
  options?: MirrorOptions<T>
): MirrorHandle<T> {
  return viewerRelay.mirror(channel, key, options);
}

/** Sends a command to the brain; resolves with its answer. */
export function sendToBrain(
  channel: string,
  payload: unknown
): Promise<Result<unknown, ViewersSendError>> {
  return viewerRelay.sendToBrain(channel, payload);
}

/** Handles commands sent to the brain on `channel`; returns an unregister function. */
export function onBrainCommand(channel: string, handler: BrainCommandHandler): () => void {
  return viewerRelay.onBrainCommand(channel, handler);
}

/** Receives the brain's notices for this page; returns an unregister function. */
export function onNotice(handler: (notice: ViewerNotice) => void): () => void {
  return viewerRelay.onNotice(handler);
}

/** Brain only: sends a notice to viewer `to`; ignored on a view. */
export function notify(to: string, notice: ViewerNotice): void {
  viewerRelay.notify(to, notice);
}
