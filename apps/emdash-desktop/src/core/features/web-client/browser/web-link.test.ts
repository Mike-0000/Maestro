import { afterEach, describe, expect, it, vi } from 'vitest';
import { WEB_CLIENT_PATHS, type WebClientStatus } from '../api/web-client-paths';
import { createWebLink, type WebLink } from './web-link';
import { createWebSessionController } from './web-session-controller';

const unpaired: WebClientStatus = {
  hostId: 'host-1',
  hostName: 'studio',
  paired: false,
  device: null,
  build: null,
  refusal: null,
};
const paired: WebClientStatus = {
  ...unpaired,
  paired: true,
  device: { id: 'a', name: 'laptop' },
  build: { version: '2.0.0', commit: 'c0ffee1', dev: false },
};
const pairReceipt = { hostId: paired.hostId, hostName: paired.hostName, deviceId: 'a' };
const links: WebLink[] = [];

afterEach(() => {
  for (const link of links.splice(0)) link.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function harness() {
  vi.stubGlobal('document', { visibilityState: 'visible' });
  const fetch = vi.fn<typeof globalThis.fetch>();
  const openSocket = vi.fn(async () => {
    throw new Error('Socket offline');
  });
  const reload = vi.fn();
  const link = createWebLink({
    origin: 'https://studio.test',
    clientName: 'laptop',
    clientPlatform: 'web',
    fetch,
    openSocket,
    log: { info: vi.fn(), warn: vi.fn() },
    onHostChanged: reload,
    backoffMs: [60_000],
  });
  links.push(link);
  const session = createWebSessionController({ link, reload });
  return { fetch, openSocket, link, session, reload };
}

function stalled(_request: unknown, init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init!.signal!;
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

describe('owner web connection', () => {
  it('bounds an unresponsive status request and wakes the retry without an extra dial', async () => {
    vi.useFakeTimers();
    const { link, fetch, openSocket } = harness();
    fetch.mockImplementationOnce(stalled).mockResolvedValueOnce(Response.json(unpaired));
    const start = link.start();
    await vi.advanceTimersByTimeAsync(16_000);
    await start;
    expect(fetch.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    expect(link.current().phase).toBe('connecting');
    link.probe();
    link.probe();
    await vi.advanceTimersByTimeAsync(0);
    expect(link.current().phase).toBe('unpaired');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(openSocket).not.toHaveBeenCalled();
  });

  it('cancels an outstanding attempt while asleep and does not retry a refusal on wake', async () => {
    vi.useFakeTimers();
    const { link, fetch, openSocket } = harness();
    fetch
      .mockImplementationOnce(stalled)
      .mockResolvedValueOnce(Response.json({ ...unpaired, refusal: 'disabled' }));
    void link.start();
    await vi.advanceTimersByTimeAsync(0);
    link.suspend();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetch.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
    link.probe();
    await vi.advanceTimersByTimeAsync(0);
    expect(link.current().blocked?.reason).toBe('owner-disabled');
    link.probe();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(openSocket).not.toHaveBeenCalled();
  });

  it('treats an HTML gateway response as unreachable rather than a revoked pairing', async () => {
    const { link, fetch, openSocket } = harness();
    fetch.mockResolvedValueOnce(new Response('<html>Login</html>'));
    await link.start();
    expect(link.current().phase).toBe('connecting');
    expect(link.current().lastError).toBeTruthy();
    expect(openSocket).not.toHaveBeenCalled();
  });

  it('does not accept a pairing receipt without the matching credential on the next request', async () => {
    const { link, fetch, openSocket, reload } = harness();
    fetch
      .mockResolvedValueOnce(Response.json(unpaired))
      .mockResolvedValueOnce(Response.json(pairReceipt))
      .mockResolvedValueOnce(Response.json(unpaired));
    await link.start();
    await expect(link.pair('ABCDEFGH')).resolves.toMatchObject({ success: false });
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      WEB_CLIENT_PATHS.status,
      WEB_CLIENT_PATHS.pair,
      WEB_CLIENT_PATHS.status,
    ]);
    expect(openSocket).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it('does not adopt a different device when another tab replaces the cookie', async () => {
    const { link, fetch, openSocket } = harness();
    fetch
      .mockResolvedValueOnce(Response.json(paired))
      .mockResolvedValueOnce(Response.json({ ...paired, device: { id: 'b', name: 'second' } }));
    await link.start();
    expect(openSocket).toHaveBeenCalledOnce();
    link.retryNow();
    await vi.waitFor(() => expect(link.current().phase).toBe('blocked'));
    expect(openSocket).toHaveBeenCalledOnce();
  });

  it('aborts a stalled pairing request, then permits an explicit retry', async () => {
    vi.useFakeTimers();
    const { link, fetch } = harness();
    fetch
      .mockResolvedValueOnce(Response.json(unpaired))
      .mockImplementationOnce(stalled)
      .mockResolvedValueOnce(Response.json(pairReceipt))
      .mockImplementation(async () => Response.json(paired));
    await link.start();
    const pairing = link.pair('ABCDEFGH');
    await vi.advanceTimersByTimeAsync(16_000);
    await expect(pairing).resolves.toMatchObject({ success: false });
    expect(fetch.mock.calls[1]![1]!.signal!.aborted).toBe(true);
    await expect(link.pair('12345678')).resolves.toMatchObject({ success: true });
  });

  it('never reloads or reports sign-out until the host confirms revocation', async () => {
    vi.useFakeTimers();
    const { fetch, session, reload } = harness();
    fetch
      .mockImplementationOnce(stalled)
      .mockResolvedValueOnce(new Response('upstream unavailable', { status: 502 }))
      .mockResolvedValueOnce(new Response('<html>Login</html>'))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const forget = () => session.call('forget', undefined);
    const timeout = expect(forget()).rejects.toThrow(/sign-out/i);
    await vi.advanceTimersByTimeAsync(11_000);
    await timeout;
    expect(fetch.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    await expect(forget()).rejects.toThrow(/sign-out/i);
    await expect(forget()).rejects.toThrow(/sign-out/i);
    expect(reload).not.toHaveBeenCalled();
    await forget();
    expect(reload).toHaveBeenCalledOnce();
  });
});
