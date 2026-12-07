import { LEASE_RELEASE_TIMEOUT_MS, type ViewerKind } from '../api/schemas';

/** What the lease needs to know about one registered viewer. */
export type LeaseCandidate = {
  viewerId: string;
  kind: ViewerKind;
  attachedAt: number;
  lastActiveAt: number;
};

/**
 * The lease's rank of a viewer. An explicit claim beats everything. On an attended host the
 * host's own window comes next (it is where the developer sits); on a headless host
 * (`MAESTRO_HOST_SERVICE=1`, a window nobody sees under Xvfb) a desktop client does. A browser tab
 * is always weakest: a backgrounded tablet tab is suspended.
 */
export function leaseClass(
  kind: ViewerKind,
  options: { headless: boolean; claimed: boolean }
): number {
  if (options.claimed) return 4;
  switch (kind) {
    case 'host-window':
      return options.headless ? 2 : 3;
    case 'desktop-client':
      return options.headless ? 3 : 2;
    case 'web-client':
      return 1;
  }
}

export type PickHolderInput = {
  candidates: readonly LeaseCandidate[];
  /** The current holder, or null. */
  holder: string | null;
  /** The viewer with an explicit claim, or null. */
  claimant: string | null;
  headless: boolean;
};

/**
 * Who should hold the brain lease. Sticky: a registered holder keeps it unless some viewer has a
 * strictly higher class. Otherwise the highest class wins; among equals the most recently active,
 * then the earliest attached (then the smaller id, so the answer never depends on order).
 */
export function pickHolder(input: PickHolderInput): string | null {
  const rank = (candidate: LeaseCandidate) =>
    leaseClass(candidate.kind, {
      headless: input.headless,
      claimed: candidate.viewerId === input.claimant,
    });
  let best: LeaseCandidate | undefined;
  for (const candidate of input.candidates) {
    if (!best || ranksBefore(candidate, best, rank)) best = candidate;
  }
  if (!best) return null;
  const holder = input.candidates.find((candidate) => candidate.viewerId === input.holder);
  if (holder && rank(holder) >= rank(best)) return holder.viewerId;
  return best.viewerId;
}

function ranksBefore(
  a: LeaseCandidate,
  b: LeaseCandidate,
  rank: (candidate: LeaseCandidate) => number
): boolean {
  const byClass = rank(a) - rank(b);
  if (byClass !== 0) return byClass > 0;
  if (a.lastActiveAt !== b.lastActiveAt) return a.lastActiveAt > b.lastActiveAt;
  if (a.attachedAt !== b.attachedAt) return a.attachedAt < b.attachedAt;
  return a.viewerId < b.viewerId;
}

/** The lease as the host keeps it. */
export type LeaseState = {
  /** +1 on every grant. */
  epoch: number;
  holder: string | null;
  /** The old holder asked to stop; nobody is the brain meanwhile. */
  releasing: string | null;
  /** When `releasing` was set (host clock), or null. */
  releasingSince: number | null;
};

export const INITIAL_LEASE: LeaseState = {
  epoch: 0,
  holder: null,
  releasing: null,
  releasingSince: null,
};

export type ReconcileInput = {
  candidates: readonly LeaseCandidate[];
  claimant: string | null;
  headless: boolean;
  now: number;
};

/**
 * Moves the lease toward who should hold it.
 *
 * - While a holder is releasing, nothing moves until it is gone or 3 s passed (`released`
 *   finishes earlier through `acceptRelease`); then the lease goes to the best viewer other than
 *   the one that released, which is reloading as a view.
 * - A holder that is gone is replaced at once.
 * - A live holder that must yield is asked to release: `holder = null, releasing = holder`.
 */
export function reconcileLease(lease: LeaseState, input: ReconcileInput): LeaseState {
  const registered = new Set(input.candidates.map((candidate) => candidate.viewerId));
  if (lease.releasing !== null) {
    const since = lease.releasingSince ?? input.now;
    const gone = !registered.has(lease.releasing);
    if (!gone && input.now - since < LEASE_RELEASE_TIMEOUT_MS) return lease;
    return grantNext(lease, input, lease.releasing);
  }
  if (lease.holder === null || !registered.has(lease.holder)) {
    return grantNext(lease, input, null);
  }
  const want = pickHolder({
    candidates: input.candidates,
    holder: lease.holder,
    claimant: input.claimant,
    headless: input.headless,
  });
  if (want === lease.holder) return lease;
  return { ...lease, holder: null, releasing: lease.holder, releasingSince: input.now };
}

/**
 * The old holder says it stopped. Accepted only from the viewer being released and for the epoch
 * it held; the lease then moves at once.
 */
export function acceptRelease(
  lease: LeaseState,
  viewerId: string,
  epoch: number,
  input: ReconcileInput
): LeaseState {
  if (lease.releasing !== viewerId || lease.epoch !== epoch) return lease;
  return grantNext(lease, input, viewerId);
}

/** When the pending release times out, or null when none is pending. */
export function releaseDeadline(lease: LeaseState): number | null {
  if (lease.releasing === null || lease.releasingSince === null) return null;
  return lease.releasingSince + LEASE_RELEASE_TIMEOUT_MS;
}

function grantNext(lease: LeaseState, input: ReconcileInput, exclude: string | null): LeaseState {
  const next = pickHolder({
    candidates: input.candidates.filter((candidate) => candidate.viewerId !== exclude),
    holder: null,
    claimant: input.claimant,
    headless: input.headless,
  });
  if (next === null)
    return { epoch: lease.epoch, holder: null, releasing: null, releasingSince: null };
  return { epoch: lease.epoch + 1, holder: next, releasing: null, releasingSince: null };
}
