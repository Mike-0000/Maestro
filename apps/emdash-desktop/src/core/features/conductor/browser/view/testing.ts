import { err, ok } from '@emdash/shared';
import { observable, runInAction } from 'mobx';
import type { BrainCommandHandler } from '@core/features/viewers/api/browser/relay';
import type { ViewerNotice } from '@core/features/viewers/api/schemas';
import type { ConductorViewLink } from './view-link';

/** Tests only: one host's relay between several pages, in memory. */
export type FakeViewerHub = {
  /** Which page holds the lease, and which one the developer used last. */
  readonly state: { holder: string | null; active: string | null; epoch: number };
  /** Every command sent, in order. */
  readonly sent: { from: string; channel: string; payload: unknown }[];
  /** Every notice the brain sent, in order. */
  readonly notices: { to: string; notice: ViewerNotice }[];
  /** The latest published value of `(channel, key)`, as JSON came back from the host. */
  published(channel: string, key: string): unknown;
  link(viewerId: string): ConductorViewLink;
  grant(viewerId: string | null): void;
  setActive(viewerId: string | null): void;
};

/** Tests only: a hub whose pages are `ConductorViewLink`s. */
export function fakeViewerHub(): FakeViewerHub {
  const state = observable({
    holder: null as string | null,
    active: null as string | null,
    epoch: 0,
  });
  const values = observable.map<string, unknown>({}, { deep: false });
  const handlers = new Map<string, Map<string, BrainCommandHandler>>();
  const noticeHandlers = new Map<string, Set<(notice: ViewerNotice) => void>>();
  const sent: FakeViewerHub['sent'] = [];
  const notices: FakeViewerHub['notices'] = [];
  const id = (channel: string, key: string) => `${channel}\u0000${key}`;

  return {
    state,
    sent,
    notices,
    published: (channel, key) => values.get(id(channel, key)) ?? null,
    grant: (viewerId) =>
      runInAction(() => {
        state.holder = viewerId;
        state.epoch += 1;
        values.clear();
      }),
    setActive: (viewerId) => runInAction(() => (state.active = viewerId)),
    link(viewerId) {
      const isBrain = () => state.holder === viewerId;
      return {
        viewerId,
        get isBrain() {
          return isBrain();
        },
        get epoch() {
          return isBrain() ? state.epoch : null;
        },
        get activeViewerId() {
          return state.active;
        },
        get holderId() {
          return state.holder;
        },
        publish(channel, key, value) {
          if (!isBrain()) return;
          // The host's transport structured-clones what it is given (a proxy in it fails here
          // too), and sends it on as JSON.
          const json =
            value === null || value === undefined
              ? null
              : JSON.parse(JSON.stringify(structuredClone(value)));
          runInAction(() => values.set(id(channel, key), json));
        },
        mirror<T>(channel: string, key: string, parse: (value: unknown) => T | null) {
          return {
            get value(): T | null {
              const value = values.get(id(channel, key));
              return value === null || value === undefined ? null : parse(value);
            },
            loaded: true,
            dispose: () => {},
          };
        },
        async send(channel, payload) {
          sent.push({ from: viewerId, channel, payload });
          const holder = state.holder;
          const handler = holder ? handlers.get(holder)?.get(channel) : undefined;
          if (!handler) return err({ type: 'no-brain' as const, message: 'No brain.' });
          try {
            return ok(await handler(payload, { from: viewerId }));
          } catch (error) {
            return err({ type: 'failed' as const, message: String(error) });
          }
        },
        onCommand(channel, handler) {
          const mine = handlers.get(viewerId) ?? new Map<string, BrainCommandHandler>();
          handlers.set(viewerId, mine);
          mine.set(channel, handler);
          return () => mine.delete(channel);
        },
        notify(to, notice) {
          if (!isBrain()) return;
          notices.push({ to, notice });
          for (const handler of noticeHandlers.get(to) ?? []) handler(notice);
        },
        onNotice(handler) {
          const mine = noticeHandlers.get(viewerId) ?? new Set();
          noticeHandlers.set(viewerId, mine);
          mine.add(handler);
          return () => mine.delete(handler);
        },
      };
    },
  };
}
