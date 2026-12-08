import { action, computed, makeObservable, observable, runInAction } from 'mobx';
import { log } from '@core/primitives/logging/browser/logger';
import { viewerId as thisViewerId } from '@core/primitives/viewer/browser/viewer-identity';
import { BRAIN_STOP_BUDGET_MS, type Viewer, type ViewersState } from '../schemas';
import { getViewersClient } from './client';

/** Brain work: starts it and returns how to stop it. */
export type BrainStart = () => (() => void | Promise<void>) | void;

export type BrainPhase = 'view' | 'brain' | 'demoting';

export type BrainRoleDeps = {
  viewerId: string;
  /** Tells the host the brain work stopped (`viewers.released`). */
  released(epoch: number): Promise<void>;
  /** Reloads this page; it comes back as a view. */
  reload(): void;
  stopBudgetMs?: number;
  wait?(ms: number): Promise<void>;
};

type Registration = {
  start: BrainStart;
  stop: (() => void | Promise<void>) | undefined;
};

/**
 * Whether this page is the brain, from the host's `viewers.state`. Promotion is in place: brain
 * work registered with `whenBrain` starts when the lease arrives. Demotion reloads this page: the
 * stop callbacks run (1.5 s budget), `released` tells the host, and the page reloads as a view.
 * Views never reload on a lease change.
 */
export class BrainRole {
  /** The host's latest viewers state; null until the first one arrives. */
  state: ViewersState | null = null;
  phase: BrainPhase = 'view';
  /** The lease epoch this page holds while it is the brain. */
  epoch: number | null = null;
  private readonly registrations: Registration[] = [];

  constructor(private readonly deps: BrainRoleDeps) {
    makeObservable<BrainRole, 'promote' | 'beginDemotion'>(this, {
      state: observable.ref,
      phase: observable,
      epoch: observable,
      isBrain: computed,
      isActive: computed,
      holderViewer: computed,
      me: computed,
      isClaimant: computed,
      applyState: action,
      promote: action,
      beginDemotion: action,
    });
  }

  get viewerId(): string {
    return this.deps.viewerId;
  }

  /** This page runs the conductor's autonomous logic. */
  get isBrain(): boolean {
    return this.phase === 'brain';
  }

  /** This page had the most recent user input of all viewers. */
  get isActive(): boolean {
    return this.state?.active === this.deps.viewerId;
  }

  /** The brain's viewer (for "the talk line runs on <name>"), or null. */
  get holderViewer(): Viewer | null {
    const holder = this.state?.holder;
    if (!holder) return null;
    return this.state?.viewers.find((viewer) => viewer.viewerId === holder) ?? null;
  }

  /** This page as the host lists it, or null before its hello. */
  get me(): Viewer | null {
    return this.state?.viewers.find((viewer) => viewer.viewerId === this.deps.viewerId) ?? null;
  }

  /** This page asked to run the conductor ("Run the conductor on this device"). */
  get isClaimant(): boolean {
    return this.state?.claimant === this.deps.viewerId;
  }

  /** Follows the host's state: promotes or demotes this page. */
  applyState(state: ViewersState): void {
    this.state = state;
    const holds = state.holder === this.deps.viewerId;
    if (this.phase === 'view' && holds) this.promote(state.epoch);
    else if (this.phase === 'brain' && holds && state.epoch !== this.epoch) {
      // Granted again after a drop (a long link outage): the mirror was cleared, so brain work
      // that publishes should do so again; `epoch` is observable for that.
      this.epoch = state.epoch;
    } else if (this.phase === 'brain' && !holds) this.beginDemotion();
  }

  /**
   * Runs `start` whenever this page is the brain and stops it on demotion. Returns a disposer
   * that unregisters it, stopping it if it runs.
   */
  whenBrain(start: BrainStart): () => void {
    const registration: Registration = { start, stop: undefined };
    this.registrations.push(registration);
    if (this.phase === 'brain') this.run(registration);
    return () => {
      const index = this.registrations.indexOf(registration);
      if (index >= 0) this.registrations.splice(index, 1);
      const stop = registration.stop;
      registration.stop = undefined;
      if (stop) void settle(stop);
    };
  }

  private promote(epoch: number): void {
    this.phase = 'brain';
    this.epoch = epoch;
    log.info('viewers: this page is the brain', { epoch });
    for (const registration of [...this.registrations]) this.run(registration);
  }

  private run(registration: Registration): void {
    try {
      registration.stop = registration.start() ?? undefined;
    } catch (error) {
      log.error('viewers: brain work failed to start', { error: String(error) });
    }
  }

  private beginDemotion(): void {
    const epoch = this.epoch ?? 0;
    this.phase = 'demoting';
    log.warn('viewers: this page is no longer the brain; stopping and reloading', { epoch });
    void this.demote(epoch);
  }

  private async demote(epoch: number): Promise<void> {
    const stops = [...this.registrations]
      .reverse()
      .flatMap((registration) => {
        const stop = registration.stop;
        registration.stop = undefined;
        return stop ? [stop] : [];
      })
      .map((stop) => settle(stop));
    const wait = this.deps.wait ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    await Promise.race([Promise.all(stops), wait(this.deps.stopBudgetMs ?? BRAIN_STOP_BUDGET_MS)]);
    try {
      await this.deps.released(epoch);
    } catch (error) {
      log.warn('viewers: released was not delivered', { error: String(error) });
    }
    runInAction(() => {
      this.epoch = null;
    });
    this.deps.reload();
  }
}

async function settle(stop: () => void | Promise<void>): Promise<void> {
  try {
    await stop();
  } catch (error) {
    log.warn('viewers: brain work failed to stop', { error: String(error) });
  }
}

/** This page's brain role. The viewer session feeds it the host's state. */
export const brainRole = new BrainRole({
  viewerId: thisViewerId,
  released: async (epoch) => {
    const client = await getViewersClient();
    await client.released({ viewerId: thisViewerId, epoch });
  },
  reload: () => globalThis.location.reload(),
});

/**
 * "Run the conductor on this device" (`claim: true`) or "Give the conductor back" (false). A
 * claim outranks every other viewer; giving it back lets the lease follow the usual order.
 */
export async function setConductorClaim(claim: boolean): Promise<void> {
  const client = await getViewersClient();
  await client.claim({ viewerId: thisViewerId, claim });
}

/** The claim command applies: another viewer exists and this page has not claimed already. */
export function canClaimConductor(role: BrainRole = brainRole): boolean {
  return !role.isClaimant && (role.state?.viewers.length ?? 0) > 1;
}

/**
 * Notification sounds play only on the active viewer, and everywhere while nobody is active yet
 * (before the first state, or local mode before hello).
 */
export function playsNotificationSounds(role: BrainRole = brainRole): boolean {
  return (role.state?.active ?? null) === null || role.isActive;
}

/** Runs `start` while this page is the brain; see `BrainRole.whenBrain`. */
export function whenBrain(start: BrainStart): () => void {
  return brainRole.whenBrain(start);
}
