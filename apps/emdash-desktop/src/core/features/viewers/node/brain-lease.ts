import { LEASE_RELEASE_TIMEOUT_MS, LEASE_VACANCY_GRACE_MS, type ViewerKind } from '../api/schemas';

/** What the lease needs to know about one registered viewer. */
export type LeaseCandidate = {
  viewerId: string;
  kind: ViewerKind;
  /** Device scope: `'host'` for the host window, the deviceId for a client. */
  scope: string;
  attachedAt: number;
  lastActiveAt: number;
};

/**
 * The lease's rank of a viewer: an explicit claim, then a desktop client (so an attached client
 * runs the conductor exactly as it did before many viewers, its talk line and "place agents where
 * I am looking" included), then the host's own window, then a browser tab (weakest: a
 * backgrounded tablet tab is suspended). The order is the same on attended and headless hosts;
 * `headless` is kept for callers and no longer changes it.
 */
export function leaseClass(
  kind: ViewerKind,
  options: { headless: boolean; claimed: boolean }
): number {
  if (options.claimed) return 4;
  switch (kind) {
    case 'desktop-client':
      return 3;
    case 'host-window':
      return 2;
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
/** The holder said `bye` (a reload or a close): the lease waits for the same page to return. */
export type LeaseVacancy = {
  /** The departed holder's device scope (`'host'` or its deviceId) and kind. */
  scope: string;
  kind: ViewerKind;
  /** It held an explicit claim, which its reloaded page takes over. */
  claimed: boolean;
  /** Its lease class when it left. */
  rank: number;
  /** Host clock when it left. */
  since: number;
};

export type LeaseState = {
  /** +1 on every grant. */
  epoch: number;
  holder: string | null;
  /** The old holder asked to stop; nobody is the brain meanwhile. */
  releasing: string | null;
  /** When `releasing` was set (host clock), or null. */
  releasingSince: number | null;
  /** Set while the lease is held open for a holder that said `bye`; nobody is the brain. */
  vacant: LeaseVacancy | null;
};

export const INITIAL_LEASE: LeaseState = {
  epoch: 0,
  holder: null,
  releasing: null,
  releasingSince: null,
  vacant: null,
};

export type ReconcileInput = {
  candidates: readonly LeaseCandidate[];
  claimant: string | null;
  headless: boolean;
  now: number;
};

/**
 * The holder said `bye`. Instead of granting at once, the lease stays vacant for up to 3 s so a
 * reloading brain gets it back without bouncing it to another viewer (which would then have to
 * release and reload when the page returns). Only a holder that says `bye` gets this; one dropped
 * by a closed connection or a missed beat is replaced by the usual rules.
 */
export function vacateLease(
  lease: LeaseState,
  departed: { kind: ViewerKind; scope: string; claimed: boolean },
  input: Pick<ReconcileInput, 'headless' | 'now'>
): LeaseState {
  return {
    epoch: lease.epoch,
    holder: null,
    releasing: null,
    releasingSince: null,
    vacant: {
      scope: departed.scope,
      kind: departed.kind,
      claimed: departed.claimed,
      rank: leaseClass(departed.kind, { headless: input.headless, claimed: departed.claimed }),
      since: input.now,
    },
  };
}

/**
 * Stops waiting for a departed holder's page when `match` says it cannot come back (its device
 * was revoked); the next reconcile grants at once.
 */
export function cancelVacancy(
  lease: LeaseState,
  match: (vacancy: LeaseVacancy) => boolean
): LeaseState {
  if (lease.vacant === null || !match(lease.vacant)) return lease;
  return { ...lease, vacant: null };
}

/**
 * Moves the lease toward who should hold it.
 *
 * - While the lease is vacant (the holder said `bye`), a viewer of the same kind and device scope
 *   (its reloaded page) is granted it directly. A viewer that outranks the departed holder's class
 *   (for example a claim elsewhere) ends the wait and the usual pick applies. Anyone else waits;
 *   after 3 s the usual pick applies.
 * - While a holder is releasing, nothing moves until it is gone or 3 s passed (`released`
 *   finishes earlier through `acceptRelease`); then the lease goes to the best viewer other than
 *   the one that released, which is reloading as a view.
 * - A holder that is gone is replaced at once.
 * - A live holder that must yield is asked to release: `holder = null, releasing = holder`.
 */
export function reconcileLease(lease: LeaseState, input: ReconcileInput): LeaseState {
  if (lease.vacant !== null) return reconcileVacancy(lease, lease.vacant, input);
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

function reconcileVacancy(
  lease: LeaseState,
  vacant: LeaseVacancy,
  input: ReconcileInput
): LeaseState {
  if (input.now - vacant.since >= LEASE_VACANCY_GRACE_MS) return grantNext(lease, input, null);
  const returning = input.candidates
    .filter((candidate) => candidate.kind === vacant.kind && candidate.scope === vacant.scope)
    .sort((a, b) => b.attachedAt - a.attachedAt)[0];
  if (returning) return grant(lease, returning.viewerId);
  const outranks = input.candidates.some(
    (candidate) =>
      leaseClass(candidate.kind, {
        headless: input.headless,
        claimed: candidate.viewerId === input.claimant,
      }) > vacant.rank
  );
  return outranks ? grantNext(lease, input, null) : lease;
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

/** When a pending release or vacancy ends, or null when neither is pending. */
export function leaseDeadline(lease: LeaseState): number | null {
  if (lease.vacant !== null) return lease.vacant.since + LEASE_VACANCY_GRACE_MS;
  if (lease.releasing === null || lease.releasingSince === null) return null;
  return lease.releasingSince + LEASE_RELEASE_TIMEOUT_MS;
}

function grant(lease: LeaseState, holder: string | null): LeaseState {
  if (holder === null) {
    return {
      epoch: lease.epoch,
      holder: null,
      releasing: null,
      releasingSince: null,
      vacant: null,
    };
  }
  return { epoch: lease.epoch + 1, holder, releasing: null, releasingSince: null, vacant: null };
}

function grantNext(lease: LeaseState, input: ReconcileInput, exclude: string | null): LeaseState {
  return grant(
    lease,
    pickHolder({
      candidates: input.candidates.filter((candidate) => candidate.viewerId !== exclude),
      holder: null,
      claimant: input.claimant,
      headless: input.headless,
    })
  );
}
