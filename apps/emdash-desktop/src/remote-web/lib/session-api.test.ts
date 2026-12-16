import { afterEach, describe, expect, it, vi } from 'vitest';
import { deviceKeyOf, fetchSession, signOut } from './session-api';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('remote session authority', () => {
  it('does not treat a tunnel failure or malformed identity as revocation', async () => {
    const host = { hostName: 'Laptop', hostId: 'pc' };
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response('Gateway timeout', { status: 504 }))
        .mockResolvedValueOnce(Response.json({ ...host, authenticated: true }))
        .mockResolvedValueOnce(Response.json({ ...host, authenticated: false }))
    );
    await expect(fetchSession()).rejects.toThrow();
    await expect(fetchSession()).rejects.toThrow();
    await expect(fetchSession()).resolves.toEqual({ ...host, authenticated: false });
  });

  it('does not count a captive portal page or lost reply as confirmed sign-out', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response('Please log in'))
        .mockRejectedValueOnce(new TypeError('Connection closed'))
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
    );
    await expect(signOut()).resolves.toBe(false);
    await expect(signOut()).resolves.toBe(false);
    await expect(signOut()).resolves.toBe(true);
  });

  it('scopes data by pairing and host rather than names or ambiguous concatenation', () => {
    const session = {
      authenticated: true,
      hostId: 'one:two',
      hostName: 'Laptop',
      device: { id: 'three', name: 'Phone' },
    };
    const key = deviceKeyOf(session);
    expect(deviceKeyOf({ ...session, hostName: 'New name' })).toBe(key);
    expect(deviceKeyOf({ ...session, device: { ...session.device, id: 'replacement' } })).not.toBe(
      key
    );
    expect(
      deviceKeyOf({ ...session, hostId: 'one', device: { ...session.device, id: 'two:three' } })
    ).not.toBe(key);
    expect(deviceKeyOf({ ...session, authenticated: false })).toBeNull();
  });
});
