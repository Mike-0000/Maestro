import { describe, expect, it, vi } from 'vitest';
import { EMPTY_VIEWERS_STATE, type ViewersState } from '../schemas';
import { BrainRole, playsNotificationSounds } from './brain-role';

vi.mock('@core/primitives/logging/browser/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

function state(partial: Partial<ViewersState>): ViewersState {
  return { ...EMPTY_VIEWERS_STATE, ...partial };
}

function setup(options: { wait?: (ms: number) => Promise<void> } = {}) {
  const calls: string[] = [];
  const role = new BrainRole({
    viewerId: 'me',
    released: async (epoch) => {
      calls.push(`released:${epoch}`);
    },
    reload: () => calls.push('reload'),
    wait: options.wait ?? (() => new Promise(() => undefined)),
  });
  return { role, calls };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('BrainRole', () => {
  it('starts brain work on promotion, not before', () => {
    const { role } = setup();
    const start = vi.fn(() => undefined);
    role.whenBrain(start);
    role.applyState(state({ epoch: 1, holder: 'other' }));
    expect(start).not.toHaveBeenCalled();
    expect(role.isBrain).toBe(false);
    role.applyState(state({ epoch: 2, holder: 'me' }));
    expect(start).toHaveBeenCalledTimes(1);
    expect(role.isBrain).toBe(true);
    expect(role.epoch).toBe(2);
    // Later states that keep the lease start nothing again.
    role.applyState(state({ epoch: 2, holder: 'me', active: 'other' }));
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('starts work registered after promotion at once', () => {
    const { role } = setup();
    role.applyState(state({ epoch: 1, holder: 'me' }));
    const start = vi.fn(() => undefined);
    role.whenBrain(start);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('keeps starting the others when one start throws', () => {
    const { role } = setup();
    const after = vi.fn(() => undefined);
    role.whenBrain(() => {
      throw new Error('boom');
    });
    role.whenBrain(after);
    role.applyState(state({ epoch: 1, holder: 'me' }));
    expect(after).toHaveBeenCalledTimes(1);
  });

  it('on demotion stops the work, calls released, then reloads', async () => {
    const { role, calls } = setup();
    role.whenBrain(() => () => {
      calls.push('stop-first');
    });
    role.whenBrain(() => async () => {
      calls.push('stop-second');
      await Promise.resolve();
      calls.push('stop-second-flushed');
    });
    role.applyState(state({ epoch: 3, holder: 'me' }));
    role.applyState(state({ epoch: 3, holder: null, releasing: 'me' }));
    expect(role.isBrain).toBe(false);
    expect(role.phase).toBe('demoting');
    await flush();
    // Stops start newest first and are awaited; released carries the epoch held; reload is last.
    expect(calls).toEqual([
      'stop-second',
      'stop-first',
      'stop-second-flushed',
      'released:3',
      'reload',
    ]);
  });

  it('demotes when another viewer holds the lease without a release (it was dropped)', async () => {
    const { role, calls } = setup();
    role.applyState(state({ epoch: 1, holder: 'me' }));
    role.applyState(state({ epoch: 2, holder: 'other' }));
    await flush();
    expect(calls).toEqual(['released:1', 'reload']);
  });

  it('gives stop callbacks a budget, then releases and reloads anyway', async () => {
    let expire: () => void = () => undefined;
    const wait = vi.fn((_ms: number) => new Promise<void>((resolve) => (expire = resolve)));
    const { role, calls } = setup({ wait });
    role.whenBrain(() => () => new Promise<void>(() => undefined));
    role.applyState(state({ epoch: 1, holder: 'me' }));
    role.applyState(state({ epoch: 1, releasing: 'me' }));
    await flush();
    expect(wait).toHaveBeenCalledWith(1_500);
    expect(calls).toEqual([]);
    expire();
    await flush();
    expect(calls).toEqual(['released:1', 'reload']);
  });

  it('ignores further states while demoting', async () => {
    const { role, calls } = setup();
    const start = vi.fn(() => undefined);
    role.whenBrain(start);
    role.applyState(state({ epoch: 1, holder: 'me' }));
    role.applyState(state({ epoch: 1, releasing: 'me' }));
    role.applyState(state({ epoch: 2, holder: 'me' }));
    await flush();
    expect(start).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['released:1', 'reload']);
  });

  it('never reloads a view on a lease change', async () => {
    const { role, calls } = setup();
    role.applyState(state({ epoch: 1, holder: 'a' }));
    role.applyState(state({ epoch: 1, releasing: 'a' }));
    role.applyState(state({ epoch: 2, holder: 'b' }));
    await flush();
    expect(calls).toEqual([]);
  });

  it('follows a new epoch when granted again without losing the lease in between', () => {
    const { role } = setup();
    const start = vi.fn(() => undefined);
    role.whenBrain(start);
    role.applyState(state({ epoch: 1, holder: 'me' }));
    role.applyState(state({ epoch: 4, holder: 'me' }));
    expect(role.epoch).toBe(4);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('stops running work when its registration is disposed', () => {
    const { role } = setup();
    const stop = vi.fn();
    const dispose = role.whenBrain(() => stop);
    role.applyState(state({ epoch: 1, holder: 'me' }));
    dispose();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('reports active, claimant and the brain viewer', () => {
    const { role } = setup();
    const viewer = (viewerId: string) => ({
      viewerId,
      kind: 'web-client' as const,
      name: `${viewerId} name`,
      platform: 'test',
      deviceId: viewerId,
      attachedAt: 0,
      lastActiveAt: 0,
      connected: true,
    });
    role.applyState(
      state({
        epoch: 1,
        holder: 'other',
        active: 'me',
        claimant: 'me',
        viewers: [viewer('me'), viewer('other')],
      })
    );
    expect(role.isActive).toBe(true);
    expect(role.isClaimant).toBe(true);
    expect(role.holderViewer?.name).toBe('other name');
    expect(role.me?.viewerId).toBe('me');
  });

  it('plays notification sounds only on the active viewer, or everywhere before anyone is', () => {
    const { role } = setup();
    expect(playsNotificationSounds(role)).toBe(true);
    role.applyState(state({ epoch: 1, holder: 'me', active: null }));
    expect(playsNotificationSounds(role)).toBe(true);
    role.applyState(state({ epoch: 1, holder: 'me', active: 'other' }));
    expect(playsNotificationSounds(role)).toBe(false);
    role.applyState(state({ epoch: 1, holder: 'me', active: 'me' }));
    expect(playsNotificationSounds(role)).toBe(true);
  });
});
