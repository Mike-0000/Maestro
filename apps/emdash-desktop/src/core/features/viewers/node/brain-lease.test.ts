import { describe, expect, it } from 'vitest';
import type { ViewerKind } from '../api/schemas';
import {
  acceptRelease,
  INITIAL_LEASE,
  leaseClass,
  pickHolder,
  reconcileLease,
  leaseDeadline,
  type LeaseCandidate,
  type LeaseState,
  vacateLease,
} from './brain-lease';

function viewer(
  viewerId: string,
  kind: ViewerKind,
  attachedAt = 0,
  lastActiveAt = attachedAt
): LeaseCandidate {
  return {
    viewerId,
    kind,
    scope: kind === 'host-window' ? 'host' : `device-${viewerId}`,
    attachedAt,
    lastActiveAt,
  };
}

const hostWindow = viewer('host', 'host-window', 0);
const desktop = viewer('pc', 'desktop-client', 10);
const web = viewer('ipad', 'web-client', 20);

function pick(
  candidates: LeaseCandidate[],
  options: { holder?: string | null; claimant?: string | null; headless?: boolean } = {}
) {
  return pickHolder({
    candidates,
    holder: options.holder ?? null,
    claimant: options.claimant ?? null,
    headless: options.headless ?? false,
  });
}

describe('leaseClass', () => {
  it('ranks an attended host: claim > host window > desktop client > web client', () => {
    const attended = { headless: false, claimed: false };
    expect(leaseClass('web-client', { headless: false, claimed: true })).toBe(4);
    expect(leaseClass('host-window', attended)).toBe(3);
    expect(leaseClass('desktop-client', attended)).toBe(2);
    expect(leaseClass('web-client', attended)).toBe(1);
  });

  it('ranks a headless host: claim > desktop client > host window > web client', () => {
    const headless = { headless: true, claimed: false };
    expect(leaseClass('host-window', { headless: true, claimed: true })).toBe(4);
    expect(leaseClass('desktop-client', headless)).toBe(3);
    expect(leaseClass('host-window', headless)).toBe(2);
    expect(leaseClass('web-client', headless)).toBe(1);
  });
});

describe('pickHolder', () => {
  it('picks nobody with no viewers', () => {
    expect(pick([])).toBeNull();
  });

  it('picks the host window on an attended host', () => {
    expect(pick([web, desktop, hostWindow])).toBe('host');
  });

  it('picks the desktop client on a headless host', () => {
    expect(pick([web, desktop, hostWindow], { headless: true })).toBe('pc');
    expect(pick([web, hostWindow], { headless: true })).toBe('host');
  });

  it('lets a claim outrank every class', () => {
    expect(pick([web, desktop, hostWindow], { claimant: 'ipad' })).toBe('ipad');
    expect(pick([web, desktop, hostWindow], { claimant: 'ipad', holder: 'host' })).toBe('ipad');
  });

  it('is sticky: equal class never moves the lease', () => {
    const otherWeb = viewer('phone-tab', 'web-client', 30, 1_000);
    expect(pick([web, otherWeb], { holder: 'ipad' })).toBe('ipad');
    // Walking from one device to another moves nothing.
    const busyDesktop = viewer('pc2', 'desktop-client', 40, 9_999);
    expect(pick([desktop, busyDesktop], { holder: 'pc' })).toBe('pc');
  });

  it('is sticky against a lower class', () => {
    expect(pick([web, desktop], { holder: 'pc' })).toBe('pc');
    expect(pick([hostWindow, web], { holder: 'host', headless: true })).toBe('host');
  });

  it('moves to a strictly higher class', () => {
    expect(pick([web, desktop], { holder: 'ipad' })).toBe('pc');
    expect(pick([hostWindow, desktop], { holder: 'host', headless: true })).toBe('pc');
  });

  it('breaks equal class by most recently active, then earliest attached, then id', () => {
    const a = viewer('a', 'web-client', 5, 100);
    const b = viewer('b', 'web-client', 1, 50);
    expect(pick([b, a])).toBe('a');
    const c = viewer('c', 'web-client', 1, 100);
    expect(pick([a, c])).toBe('c');
    const d = viewer('d', 'web-client', 1, 100);
    expect(pick([d, c])).toBe('c');
  });

  it('ignores a holder that is not registered', () => {
    expect(pick([web], { holder: 'gone' })).toBe('ipad');
  });
});

describe('lease reconciliation', () => {
  const input = (
    candidates: LeaseCandidate[],
    now: number,
    options: { claimant?: string | null; headless?: boolean } = {}
  ) => ({
    candidates,
    claimant: options.claimant ?? null,
    headless: options.headless ?? false,
    now,
  });

  it('grants the first viewer at once (local mode)', () => {
    const lease = reconcileLease(INITIAL_LEASE, input([hostWindow], 0));
    expect(lease).toEqual({
      epoch: 1,
      holder: 'host',
      releasing: null,
      releasingSince: null,
      vacant: null,
    });
  });

  it('keeps the lease unchanged (same object) when nothing moves', () => {
    const lease = reconcileLease(INITIAL_LEASE, input([hostWindow], 0));
    expect(reconcileLease(lease, input([hostWindow, web], 5))).toBe(lease);
  });

  it('replaces a holder that is gone immediately', () => {
    const lease = reconcileLease(INITIAL_LEASE, input([hostWindow, web], 0));
    const next = reconcileLease(lease, input([web], 1));
    expect(next).toEqual({
      epoch: 2,
      holder: 'ipad',
      releasing: null,
      releasingSince: null,
      vacant: null,
    });
  });

  it('asks a live holder to release when a higher class arrives', () => {
    const lease = reconcileLease(INITIAL_LEASE, input([hostWindow], 0, { headless: true }));
    const next = reconcileLease(lease, input([hostWindow, desktop], 100, { headless: true }));
    expect(next).toEqual({
      epoch: 1,
      holder: null,
      releasing: 'host',
      releasingSince: 100,
      vacant: null,
    });
    expect(leaseDeadline(next)).toBe(3_100);
  });

  it('waits for the release, then grants on released()', () => {
    const all = [hostWindow, desktop];
    let lease: LeaseState = reconcileLease(
      INITIAL_LEASE,
      input([hostWindow], 0, { headless: true })
    );
    lease = reconcileLease(lease, input(all, 100, { headless: true }));
    // Nothing moves before the timeout.
    expect(reconcileLease(lease, input(all, 3_099, { headless: true }))).toBe(lease);
    // A stale epoch or another viewer cannot finish the release.
    expect(acceptRelease(lease, 'host', 0, input(all, 200, { headless: true }))).toBe(lease);
    expect(acceptRelease(lease, 'pc', 1, input(all, 200, { headless: true }))).toBe(lease);
    const granted = acceptRelease(lease, 'host', 1, input(all, 200, { headless: true }));
    expect(granted).toEqual({
      epoch: 2,
      holder: 'pc',
      releasing: null,
      releasingSince: null,
      vacant: null,
    });
  });

  it('grants after 3 s without released()', () => {
    const all = [hostWindow, desktop];
    let lease: LeaseState = reconcileLease(
      INITIAL_LEASE,
      input([hostWindow], 0, { headless: true })
    );
    lease = reconcileLease(lease, input(all, 100, { headless: true }));
    const granted = reconcileLease(lease, input(all, 3_100, { headless: true }));
    expect(granted).toMatchObject({ epoch: 2, holder: 'pc', releasing: null });
  });

  it('grants at once when the releasing viewer is dropped', () => {
    let lease: LeaseState = reconcileLease(
      INITIAL_LEASE,
      input([hostWindow], 0, { headless: true })
    );
    lease = reconcileLease(lease, input([hostWindow, desktop], 100, { headless: true }));
    const granted = reconcileLease(lease, input([desktop], 150, { headless: true }));
    expect(granted).toMatchObject({ epoch: 2, holder: 'pc', releasing: null });
  });

  it('never grants back to the viewer that released (it is reloading)', () => {
    let lease: LeaseState = reconcileLease(
      INITIAL_LEASE,
      input([hostWindow], 0, { headless: true })
    );
    lease = reconcileLease(lease, input([hostWindow, desktop], 100, { headless: true }));
    // The newcomer left during the release: nobody is left but the reloading host window.
    const after = acceptRelease(lease, 'host', 1, input([hostWindow], 200, { headless: true }));
    expect(after).toEqual({
      epoch: 1,
      holder: null,
      releasing: null,
      releasingSince: null,
      vacant: null,
    });
    // Its reloaded page (a new viewer that replaced the old one) is granted.
    const reloaded = viewer('host-2', 'host-window', 300);
    expect(reconcileLease(after, input([reloaded], 300, { headless: true }))).toMatchObject({
      epoch: 2,
      holder: 'host-2',
    });
  });

  it('moves to a claimant through a release, and back when the claim is given up', () => {
    const all = [hostWindow, web];
    let lease: LeaseState = reconcileLease(INITIAL_LEASE, input(all, 0));
    expect(lease.holder).toBe('host');
    lease = reconcileLease(lease, input(all, 10, { claimant: 'ipad' }));
    expect(lease).toMatchObject({ holder: null, releasing: 'host' });
    lease = acceptRelease(lease, 'host', 1, input(all, 20, { claimant: 'ipad' }));
    expect(lease).toMatchObject({ epoch: 2, holder: 'ipad' });
    lease = reconcileLease(lease, input(all, 30));
    expect(lease).toMatchObject({ holder: null, releasing: 'ipad' });
  });
});

describe('lease vacancy after the holder says bye', () => {
  const headless = (candidates: LeaseCandidate[], now: number, claimant: string | null = null) => ({
    candidates,
    claimant,
    headless: true,
    now,
  });
  // The PC client holds the lease on a headless host and reloads.
  const held: LeaseState = { ...INITIAL_LEASE, epoch: 4, holder: 'pc' };
  const vacated = vacateLease(
    held,
    { kind: 'desktop-client', scope: 'device-pc', claimed: false },
    { headless: true, now: 1_000 }
  );
  const reloadedPc: LeaseCandidate = {
    viewerId: 'pc-2',
    kind: 'desktop-client',
    scope: 'device-pc',
    attachedAt: 1_500,
    lastActiveAt: 1_500,
  };

  it('leaves nobody holding the lease and a 3 s deadline', () => {
    expect(vacated).toMatchObject({ epoch: 4, holder: null, releasing: null });
    expect(vacated.vacant).toMatchObject({ scope: 'device-pc', rank: 3, since: 1_000 });
    expect(leaseDeadline(vacated)).toBe(4_000);
  });

  it('waits while only lower classes are attached', () => {
    expect(reconcileLease(vacated, headless([hostWindow, web], 3_999))).toBe(vacated);
  });

  it('grants the same device page that comes back within 3 s directly', () => {
    const next = reconcileLease(vacated, headless([hostWindow, web, reloadedPc], 1_500));
    expect(next).toEqual({
      epoch: 5,
      holder: 'pc-2',
      releasing: null,
      releasingSince: null,
      vacant: null,
    });
  });

  it('does not hand it to the same device in another kind (a browser tab on the PC)', () => {
    const tab: LeaseCandidate = { ...reloadedPc, viewerId: 'pc-tab', kind: 'web-client' };
    expect(reconcileLease(vacated, headless([hostWindow, tab], 1_500))).toBe(vacated);
  });

  it('grants the next best after 3 s without a return', () => {
    const next = reconcileLease(vacated, headless([hostWindow, web], 4_000));
    expect(next).toMatchObject({ epoch: 5, holder: 'host', vacant: null });
  });

  it('lets a viewer that outranks the departed class end the wait', () => {
    // A claim elsewhere (class 4) outranks a desktop client (class 3).
    const next = reconcileLease(vacated, headless([hostWindow, web], 2_000, 'ipad'));
    expect(next).toMatchObject({ epoch: 5, holder: 'ipad', vacant: null });
  });

  it('holds for an attended host window too, against a desktop client', () => {
    const attended = vacateLease(
      { ...INITIAL_LEASE, epoch: 1, holder: 'host' },
      { kind: 'host-window', scope: 'host', claimed: false },
      { headless: false, now: 0 }
    );
    const input = (candidates: LeaseCandidate[], now: number) => ({
      candidates,
      claimant: null,
      headless: false,
      now,
    });
    expect(reconcileLease(attended, input([desktop], 2_999))).toBe(attended);
    const host2: LeaseCandidate = { ...hostWindow, viewerId: 'host-2', attachedAt: 100 };
    expect(reconcileLease(attended, input([desktop, host2], 200))).toMatchObject({
      holder: 'host-2',
      epoch: 2,
    });
  });
});
