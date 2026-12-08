import type { Result } from '@emdash/shared';
import { brainRole } from '@core/features/viewers/api/browser/brain-role';
import {
  mirror,
  notify,
  onBrainCommand,
  onNotice,
  publishMirror,
  sendToBrain,
  type BrainCommandHandler,
  type MirrorHandle,
} from '@core/features/viewers/api/browser/relay';
import type { ViewerNotice, ViewersSendError } from '@core/features/viewers/api/schemas';
import { plainJson } from './plain';

/**
 * What the conductor's stores need of the viewers domain: whether this page is the brain, and the
 * relay between the brain and the views. Kept as a port so the stores stay testable and a store
 * built without one (tests, a page with no viewers) runs as the brain, as before there were views.
 */
export interface ConductorViewLink {
  readonly viewerId: string;
  /** This page runs the conductor's autonomous work. Observable. */
  readonly isBrain: boolean;
  /** The lease epoch while this page is the brain; a change means "publish again". Observable. */
  readonly epoch: number | null;
  /**
   * The viewer the developer is using: the one with the most recent real input, while it is
   * connected. Null until some viewer had input (news is then said on the brain). Observable.
   */
  readonly activeViewerId: string | null;
  /** The viewer that holds the brain lease, or null. Observable. */
  readonly holderId: string | null;
  publish(channel: string, key: string, value: unknown): void;
  mirror<T>(channel: string, key: string, parse: (value: unknown) => T | null): MirrorHandle<T>;
  send(channel: string, payload: unknown): Promise<Result<unknown, ViewersSendError>>;
  onCommand(channel: string, handler: BrainCommandHandler): () => void;
  notify(to: string, notice: ViewerNotice): void;
  onNotice(handler: (notice: ViewerNotice) => void): () => void;
}

/** This page's link, over the app's brain role and relay. */
export function createConductorViewLink(): ConductorViewLink {
  return {
    get viewerId() {
      return brainRole.viewerId;
    },
    get isBrain() {
      return brainRole.isBrain;
    },
    get epoch() {
      return brainRole.epoch;
    },
    get activeViewerId() {
      const state = brainRole.state;
      const active = state?.active;
      if (!active) return null;
      // A viewer that has gone (or whose connection is closed) cannot say anything.
      const viewer = state.viewers.find((candidate) => candidate.viewerId === active);
      return viewer?.connected ? active : null;
    },
    get holderId() {
      return brainRole.state?.holder ?? null;
    },
    // Whatever a store hands over, the relay gets a plain copy it can clone.
    publish: (channel, key, value) => publishMirror(channel, key, plainJson(value)),
    mirror: (channel, key, parse) => mirror(channel, key, { parse }),
    send: sendToBrain,
    onCommand: onBrainCommand,
    notify,
    onNotice,
  };
}
