import { describe, expect, it } from 'vitest';
import type { ViewerKind } from '../api/schemas';
import { ViewerRegistry, type RegisterInput } from './viewer-registry';

function input(
  viewerId: string,
  kind: ViewerKind,
  connectionId: string | null = kind === 'host-window' ? null : `conn-${viewerId}`
): RegisterInput {
  return {
    viewerId,
    kind,
    name: viewerId,
    platform: 'test',
    deviceId: kind === 'host-window' ? null : `device-${viewerId}`,
    connectionId,
  };
}

describe('ViewerRegistry', () => {
  it('registers on hello and lists in attach order', () => {
    const registry = new ViewerRegistry();
    registry.hello(input('b', 'web-client'), 20);
    registry.hello(input('a', 'desktop-client'), 10);
    expect(registry.list().map((entry) => entry.viewerId)).toEqual(['a', 'b']);
    expect(registry.get('a')).toMatchObject({ attachedAt: 10, lastActiveAt: 10, connected: true });
  });

  it('re-binds on a second hello without resetting attach time', () => {
    const registry = new ViewerRegistry();
    registry.hello(input('a', 'web-client', 'c1'), 10);
    registry.hello(input('a', 'web-client', 'c2'), 50);
    expect(registry.get('a')).toMatchObject({ attachedAt: 10, connectionId: 'c2' });
  });

  it('answers unknown on a beat for a viewer it does not have', () => {
    const registry = new ViewerRegistry();
    expect(registry.beat({ viewerId: 'x', active: true, connectionId: null }, 0)).toBe(false);
  });

  it('removes on bye', () => {
    const registry = new ViewerRegistry();
    registry.hello(input('a', 'web-client'), 0);
    expect(registry.remove('a')).toBe(true);
    expect(registry.remove('a')).toBe(false);
    expect(registry.list()).toEqual([]);
  });

  it('keeps at most one host window: a new one replaces the old (a reload)', () => {
    const registry = new ViewerRegistry();
    registry.hello(input('host-1', 'host-window'), 0);
    registry.hello(input('pc', 'desktop-client'), 1);
    const { replaced } = registry.hello(input('host-2', 'host-window'), 2);
    expect(replaced).toEqual(['host-1']);
    expect(registry.list().map((entry) => entry.viewerId)).toEqual(['pc', 'host-2']);
  });

  it('drops the host window on hostWindowGone', () => {
    const registry = new ViewerRegistry();
    registry.hello(input('host', 'host-window'), 0);
    expect(registry.hostWindowGone()).toBe('host');
    expect(registry.hostWindowGone()).toBeNull();
  });

  it('never times out the host window', () => {
    const registry = new ViewerRegistry();
    registry.hello(input('host', 'host-window'), 0);
    expect(registry.nextDeadline()).toBeNull();
    expect(registry.sweep(10 * 60_000)).toEqual([]);
  });

  it('drops an owner viewer after 45 s without a beat', () => {
    const registry = new ViewerRegistry();
    registry.hello(input('a', 'web-client'), 0);
    registry.beat({ viewerId: 'a', active: false, connectionId: 'conn-a' }, 10_000);
    expect(registry.nextDeadline()).toBe(55_000);
    expect(registry.sweep(54_999)).toEqual([]);
    expect(registry.sweep(55_000)).toEqual(['a']);
  });

  it('gives a closed connection 30 s for a beat to re-bind the viewer', () => {
    const registry = new ViewerRegistry();
    registry.hello(input('a', 'desktop-client', 'c1'), 0);
    expect(registry.connectionClosed('c1', 1_000)).toEqual(['a']);
    expect(registry.get('a')?.connected).toBe(false);
    expect(registry.nextDeadline()).toBe(31_000);
    // The link came back on a new socket: the beat re-binds it.
    registry.beat({ viewerId: 'a', active: false, connectionId: 'c2' }, 20_000);
    expect(registry.get('a')).toMatchObject({ connected: true, connectionId: 'c2' });
    expect(registry.sweep(31_000)).toEqual([]);
    expect(registry.viewersOfConnection('c2').map((entry) => entry.viewerId)).toEqual(['a']);
  });

  it('drops a viewer whose connection closed and was not re-bound within 30 s', () => {
    const registry = new ViewerRegistry();
    registry.hello(input('a', 'desktop-client', 'c1'), 0);
    registry.connectionClosed('c1', 1_000);
    expect(registry.sweep(30_999)).toEqual([]);
    expect(registry.sweep(31_000)).toEqual(['a']);
  });

  it('ignores a close of another connection', () => {
    const registry = new ViewerRegistry();
    registry.hello(input('a', 'web-client', 'c1'), 0);
    expect(registry.connectionClosed('c9', 1)).toEqual([]);
    expect(registry.get('a')?.connected).toBe(true);
  });

  describe('active viewer', () => {
    it('stays null until a viewer has input; hello never sets it', () => {
      const registry = new ViewerRegistry();
      registry.hello(input('host', 'host-window'), 0);
      registry.hello(input('a', 'web-client'), 1);
      registry.beat({ viewerId: 'host', active: false, connectionId: null }, 2);
      expect(registry.active).toBeNull();
      registry.beat({ viewerId: 'a', active: true, connectionId: 'conn-a' }, 3);
      expect(registry.active).toBe('a');
      registry.hello(input('b', 'web-client'), 4);
      expect(registry.active).toBe('a');
    });

    it('moves only when the current one had no input for 2 s', () => {
      const registry = new ViewerRegistry();
      registry.hello(input('host', 'host-window'), 0);
      registry.hello(input('a', 'web-client'), 0);
      registry.beat({ viewerId: 'host', active: true, connectionId: null }, 10_000);
      // Input on `a` one second later does not take it.
      registry.beat({ viewerId: 'a', active: true, connectionId: 'conn-a' }, 11_000);
      expect(registry.active).toBe('host');
      expect(registry.get('a')?.lastActiveAt).toBe(11_000);
      // Two seconds after the host's last input it does.
      registry.beat({ viewerId: 'a', active: true, connectionId: 'conn-a' }, 12_000);
      expect(registry.active).toBe('a');
    });

    it('does not stamp activity on a beat without input', () => {
      const registry = new ViewerRegistry();
      registry.hello(input('a', 'web-client'), 0);
      registry.beat({ viewerId: 'a', active: false, connectionId: 'conn-a' }, 5_000);
      expect(registry.get('a')?.lastActiveAt).toBe(0);
    });

    it('compares input times, not beat times, so the latest typist after a 2 s pause wins', () => {
      const registry = new ViewerRegistry();
      registry.hello(input('a', 'web-client'), 0);
      registry.hello(input('b', 'web-client'), 0);
      registry.beat({ viewerId: 'a', active: true, connectionId: 'conn-a' }, 1_000);
      expect(registry.active).toBe('a');
      // `a` stopped typing at 1 s; its regular beat at 5.9 s reports that input 4.9 s late.
      registry.beat({ viewerId: 'a', active: true, connectionId: 'conn-a', idleMs: 4_900 }, 5_900);
      // `b` types at 6.5 s: 5.5 s after `a`'s last input, though only 0.6 s after its beat.
      registry.beat({ viewerId: 'b', active: true, connectionId: 'conn-b', idleMs: 0 }, 6_500);
      expect(registry.active).toBe('b');
      // Back and forth: `a` types 1 s after `b` and stays out; 2 s after `b` went quiet it wins.
      registry.beat({ viewerId: 'a', active: true, connectionId: 'conn-a', idleMs: 0 }, 7_500);
      expect(registry.active).toBe('b');
      registry.beat({ viewerId: 'a', active: true, connectionId: 'conn-a', idleMs: 0 }, 8_500);
      expect(registry.active).toBe('a');
    });

    it('never stamps an input time later than the beat or earlier than one already seen', () => {
      const registry = new ViewerRegistry();
      registry.hello(input('a', 'web-client'), 0);
      registry.beat({ viewerId: 'a', active: true, connectionId: 'conn-a' }, 5_000);
      registry.beat({ viewerId: 'a', active: true, connectionId: 'conn-a', idleMs: 9_000 }, 6_000);
      expect(registry.get('a')?.lastActiveAt).toBe(5_000);
    });

    it('falls back to the most recently active viewer when the active one leaves', () => {
      const registry = new ViewerRegistry();
      registry.hello(input('a', 'web-client'), 0);
      registry.hello(input('b', 'web-client'), 0);
      registry.hello(input('c', 'web-client'), 0);
      registry.beat({ viewerId: 'b', active: true, connectionId: 'conn-b' }, 5_000);
      registry.beat({ viewerId: 'c', active: true, connectionId: 'conn-c' }, 6_000);
      // `c` came within 2 s of `b`, so `b` kept it.
      expect(registry.active).toBe('b');
      registry.remove('b');
      expect(registry.active).toBe('c');
      // `a` never had input, so it does not inherit it.
      registry.remove('c');
      expect(registry.active).toBeNull();
    });
  });

  describe('claims', () => {
    it('keeps one claimant; a new claim replaces it', () => {
      const registry = new ViewerRegistry();
      registry.hello(input('a', 'web-client'), 0);
      registry.hello(input('b', 'web-client'), 0);
      expect(registry.setClaim('a', true)).toBe(true);
      expect(registry.setClaim('b', true)).toBe(true);
      expect(registry.claimant).toBe('b');
      // Only the claimant can give its claim up.
      expect(registry.setClaim('a', false)).toBe(false);
      expect(registry.setClaim('b', false)).toBe(true);
      expect(registry.claimant).toBeNull();
    });

    it('refuses a claim from an unknown viewer and clears it when the claimant leaves', () => {
      const registry = new ViewerRegistry();
      expect(registry.setClaim('ghost', true)).toBe(false);
      registry.hello(input('a', 'web-client'), 0);
      registry.setClaim('a', true);
      registry.remove('a');
      expect(registry.claimant).toBeNull();
    });
  });
});
