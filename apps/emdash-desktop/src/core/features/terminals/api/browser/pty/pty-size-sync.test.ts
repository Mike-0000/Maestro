import { computed, makeObservable, observable, runInAction } from 'mobx';
import { describe, expect, it, vi } from 'vitest';
import type { PtySize, Viewer, ViewersState } from '@core/features/viewers/api/schemas';
import { PtySizeSync, type PtySizeArbiter, type PtySizeTarget } from './pty-size-sync';

vi.mock('@core/features/viewers/api/browser/brain-role', () => ({ brainRole: {} }));
vi.mock('@core/features/viewers/api/browser/pty-size', () => ({
  claimPtySize: vi.fn(),
  watchPtySize: vi.fn(),
  isPtyDriver: (size: PtySize | null | undefined, who: string) => size?.driver === who,
}));

const SESSION = 'project-1:task-1:terminal-1';

function viewer(viewerId: string): Viewer {
  return {
    viewerId,
    kind: 'web-client' as const,
    name: viewerId,
    platform: 'test',
    deviceId: null,
    attachedAt: 0,
    lastActiveAt: 0,
    connected: true,
  };
}

/**
 * The host's PTY size board and viewers state for two or more viewers, with the board's rules: a
 * claim is accepted from the active viewer, on an empty entry, when the driver is gone, or from
 * the driver itself.
 */
class FakeHost {
  entries = new Map<string, PtySize>();
  state: ViewersState;
  /** Claims answered once `release()` is called, to model the round trip. */
  private readonly pending: Array<() => void> = [];
  holdClaims = false;
  available = true;

  constructor(viewerIds: string[]) {
    this.state = {
      epoch: 1,
      holder: viewerIds[0] ?? null,
      releasing: null,
      active: null,
      claimant: null,
      viewers: viewerIds.map(viewer),
    };
    makeObservable(this, { entries: observable, state: observable.ref });
  }

  setActive(viewerId: string | null): void {
    runInAction(() => (this.state = { ...this.state, active: viewerId }));
  }

  claim(viewerId: string, sessionId: string, cols: number, rows: number): Promise<PtySize | null> {
    const answer = () => {
      if (!this.available) return null;
      const current = this.entries.get(sessionId);
      const registered = (id: string) => this.state.viewers.some((v) => v.viewerId === id);
      const accepted =
        !current ||
        current.driver === viewerId ||
        this.state.active === viewerId ||
        !registered(current.driver);
      if (!accepted) return current;
      const next = { driver: viewerId, cols, rows };
      runInAction(() => this.entries.set(sessionId, next));
      return next;
    };
    if (!this.holdClaims) return Promise.resolve(answer());
    return new Promise((resolve) => this.pending.push(() => resolve(answer())));
  }

  release(): void {
    for (const answer of this.pending.splice(0)) answer();
  }
}

function arbiterFor(host: FakeHost, viewerId: string): PtySizeArbiter {
  const role = {
    viewerId,
    get state() {
      return host.state;
    },
    get isActive() {
      return host.state.active === viewerId;
    },
  };
  makeObservable(role, { state: computed, isActive: computed });
  return {
    role,
    claim: (sessionId, cols, rows) => host.claim(viewerId, sessionId, cols, rows),
    watch: (sessionId) => {
      const handle = {
        get size() {
          return host.available ? (host.entries.get(sessionId) ?? null) : null;
        },
        get isDriver() {
          return handle.size?.driver === viewerId;
        },
        loaded: host.available,
        dispose: vi.fn(),
      };
      return handle;
    },
  };
}

function fakeTarget() {
  const grid = { cols: 120, rows: 32 };
  const target = {
    grid,
    scaled: null as { cols: number; rows: number } | null,
    resizeBackend: vi.fn(),
    resizeGrid: vi.fn((cols: number, rows: number) => {
      grid.cols = cols;
      grid.rows = rows;
    }),
    showScaled: vi.fn((next: { cols: number; rows: number } | null) => {
      target.scaled = next;
    }),
  } satisfies PtySizeTarget & Record<string, unknown>;
  return target;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

function mounted(host: FakeHost, viewerId: string) {
  const target = fakeTarget();
  const sync = new PtySizeSync(SESSION, target, arbiterFor(host, viewerId));
  sync.setMounted(true);
  return { sync, target };
}

describe('PtySizeSync', () => {
  it('drives the PTY as the only viewer (local mode)', async () => {
    const host = new FakeHost(['host']);
    const { sync, target } = mounted(host, 'host');

    sync.request({ cols: 100, rows: 30 });
    // The only viewer resizes at once, without waiting for the host.
    expect(target.resizeBackend).toHaveBeenCalledWith(100, 30);
    expect(target.grid).toEqual({ cols: 100, rows: 30 });
    await settle();
    expect(host.entries.get(SESSION)).toEqual({ driver: 'host', cols: 100, rows: 30 });
    expect(sync.answersQueries).toBe(true);
    expect(target.scaled).toBeNull();
    sync.dispose();
  });

  it('lets the first sizer win on an empty entry', async () => {
    const host = new FakeHost(['a', 'b']);
    const a = mounted(host, 'a');
    const b = mounted(host, 'b');

    a.sync.request({ cols: 200, rows: 50 });
    b.sync.request({ cols: 80, rows: 24 });
    await settle();

    expect(host.entries.get(SESSION)?.driver).toBe('a');
    expect(a.target.resizeBackend).toHaveBeenCalledWith(200, 50);
    expect(b.target.resizeBackend).not.toHaveBeenCalled();
    a.sync.dispose();
    b.sync.dispose();
  });

  it('never resizes the PTY from a non-driver, which shows the published size scaled', async () => {
    const host = new FakeHost(['desk', 'tablet']);
    const desk = mounted(host, 'desk');
    desk.sync.request({ cols: 200, rows: 50 });
    await settle();

    const tablet = mounted(host, 'tablet');
    tablet.sync.fit({ cols: 80, rows: 24 });
    tablet.sync.request({ cols: 80, rows: 24 });
    await settle();
    tablet.sync.request({ cols: 90, rows: 24 });
    await settle();

    expect(tablet.target.resizeBackend).not.toHaveBeenCalled();
    expect(tablet.target.grid).toEqual({ cols: 200, rows: 50 });
    expect(tablet.target.scaled).toEqual({ cols: 200, rows: 50 });
    expect(tablet.sync.answersQueries).toBe(false);
    expect(desk.sync.answersQueries).toBe(true);
    desk.sync.dispose();
    tablet.sync.dispose();
  });

  it('claims and resizes when this viewer becomes active, and the other follows', async () => {
    const host = new FakeHost(['desk', 'tablet']);
    const desk = mounted(host, 'desk');
    desk.sync.request({ cols: 200, rows: 50 });
    await settle();
    const tablet = mounted(host, 'tablet');
    tablet.sync.request({ cols: 80, rows: 24 });
    await settle();
    expect(tablet.target.resizeBackend).not.toHaveBeenCalled();

    host.setActive('tablet');
    await settle();

    expect(host.entries.get(SESSION)).toEqual({ driver: 'tablet', cols: 80, rows: 24 });
    expect(tablet.target.resizeBackend).toHaveBeenCalledWith(80, 24);
    expect(tablet.target.grid).toEqual({ cols: 80, rows: 24 });
    expect(tablet.target.scaled).toBeNull();
    // The desk stops driving: its grid takes the tablet's size, scaled, and it never resizes.
    desk.target.resizeBackend.mockClear();
    expect(desk.target.grid).toEqual({ cols: 80, rows: 24 });
    expect(desk.target.scaled).toEqual({ cols: 80, rows: 24 });
    expect(desk.target.resizeBackend).not.toHaveBeenCalled();

    // Back at the desk: it takes the PTY back at its own size.
    host.setActive('desk');
    await settle();
    expect(desk.target.resizeBackend).toHaveBeenCalledWith(200, 50);
    expect(tablet.target.scaled).toEqual({ cols: 200, rows: 50 });
    desk.sync.dispose();
    tablet.sync.dispose();
  });

  it('does nothing while neither viewer is used', async () => {
    const host = new FakeHost(['desk', 'tablet']);
    const desk = mounted(host, 'desk');
    desk.sync.request({ cols: 200, rows: 50 });
    const tablet = mounted(host, 'tablet');
    tablet.sync.request({ cols: 80, rows: 24 });
    await settle();
    desk.target.resizeBackend.mockClear();
    desk.target.resizeGrid.mockClear();
    tablet.target.resizeGrid.mockClear();

    runInAction(() => (host.state = { ...host.state }));
    await settle();

    expect(desk.target.resizeBackend).not.toHaveBeenCalled();
    expect(desk.target.resizeGrid).not.toHaveBeenCalled();
    expect(tablet.target.resizeGrid).not.toHaveBeenCalled();
    desk.sync.dispose();
    tablet.sync.dispose();
  });

  it('takes over a PTY whose driver left', async () => {
    const host = new FakeHost(['desk', 'tablet']);
    const desk = mounted(host, 'desk');
    desk.sync.request({ cols: 200, rows: 50 });
    const tablet = mounted(host, 'tablet');
    tablet.sync.request({ cols: 80, rows: 24 });
    await settle();

    runInAction(() => (host.state = { ...host.state, viewers: [viewer('tablet')] }));
    await settle();

    expect(tablet.target.resizeBackend).toHaveBeenCalledWith(80, 24);
    expect(host.entries.get(SESSION)?.driver).toBe('tablet');
    desk.sync.dispose();
    tablet.sync.dispose();
  });

  it('behaves as the only viewer when the host cannot be asked', async () => {
    const host = new FakeHost(['client', 'other']);
    host.available = false;
    const { sync, target } = mounted(host, 'client');

    sync.request({ cols: 100, rows: 30 });
    await settle();

    expect(target.resizeBackend).toHaveBeenCalledWith(100, 30);
    expect(sync.answersQueries).toBe(true);
    sync.dispose();
  });

  it('waits for the host before resizing the PTY when other viewers exist', async () => {
    const host = new FakeHost(['desk', 'tablet']);
    host.holdClaims = true;
    const { sync, target } = mounted(host, 'tablet');

    sync.request({ cols: 80, rows: 24 });
    expect(target.resizeBackend).not.toHaveBeenCalled();
    host.release();
    await settle();
    expect(target.resizeBackend).toHaveBeenCalledWith(80, 24);
    sync.dispose();
  });
});
