import type { RemoteOverview } from '@emdash/core/services/remote-control/api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OfflineCache } from '../../../remote-web/lib/offline-cache';
import { deviceKeyOf } from '../../../remote-web/lib/session-api';

const session = {
  authenticated: true,
  hostId: 'laptop',
  hostName: 'My laptop',
  device: { id: 'phone', name: 'Phone' },
};
const device = deviceKeyOf(session)!;
const overview: RemoteOverview = {
  host: { id: session.hostId, name: session.hostName, appVersion: '1' },
  projects: [{ id: 'p', name: 'Work', path: '/private/work', local: true }],
  providers: [{ id: 'test', name: 'Agent' }],
  defaultProviderId: 'test',
  agents: [
    {
      conversationId: 'conversation',
      taskId: 'task',
      projectId: 'p',
      taskName: 'Review changes',
      title: 'Agent',
      providerId: 'test',
      kind: 'terminal',
      status: 'working',
      running: true,
      needsAttention: true,
      message: 'Approve a command?',
      lastAssistantMessage: 'Private response',
      lastActivityAt: 123,
      archived: false,
    },
  ],
};

afterEach(async () => {
  vi.restoreAllMocks();
  await new OfflineCache().clear();
});

describe('remote device storage', () => {
  it('restores selection but not terminal or prompt content after reopening', async () => {
    const first = new OfflineCache();
    first.activate(device);
    const context = {
      path: '/settings',
      under: '/agent/conversation',
      project: 'p',
      archived: true,
      scroll: 123,
    };
    await first.saveWorkspace(session, overview, Date.now());
    await first.saveContext(context);
    const saved = await new OfflineCache().restore();
    expect(saved?.context).toEqual(context);
    expect(saved?.overview.agents[0]?.taskName).toBe('Review changes');
    expect(saved?.overview.agents[0]?.message).toBeUndefined();
    expect(saved?.overview.agents[0]?.lastAssistantMessage).toBeUndefined();
    expect(saved?.overview.projects[0]?.path).toBe('');
  });

  it('cannot resurrect a signed-out device from another tab, even after re-pairing', async () => {
    const original = new OfflineCache();
    original.activate(device);
    await original.saveWorkspace(session, overview, Date.now());
    await original.saveLocal('draft', 'private');
    const other = new OfflineCache();
    await other.clear();
    expect(await new OfflineCache().restore()).toBeNull();
    await expect(original.saveLocal('draft', 'late')).rejects.toThrow();
    other.activate(device);
    await other.saveLocal('draft', 'new');
    await expect(original.removeLocal('draft')).rejects.toThrow();
    expect(await original.readLocal('draft')).toBeUndefined();
    expect(await other.readLocal('draft')).toBe('new');
  });

  it('rotates the key for another host or device and rejects a late write or purge', async () => {
    const laptop = new OfflineCache();
    laptop.activate(device);
    await laptop.saveLocal('draft', 'first');
    const changed = new OfflineCache();
    changed.activate(deviceKeyOf({ ...session, hostId: 'another host' })!);
    expect(await changed.readLocal('draft')).toBeUndefined();
    await changed.saveLocal('draft', 'second');
    await expect(laptop.saveLocal('draft', 'late')).rejects.toThrow();
    await laptop.clear();
    expect(await changed.readLocal('draft')).toBe('second');
    changed.activate(deviceKeyOf({ ...session, device: { ...session.device, id: 'tablet' } })!);
    expect(await changed.readLocal('draft')).toBeUndefined();
  });

  it('keeps rapid saves and cancellation ordered, including across encryption', async () => {
    const cache = new OfflineCache();
    cache.activate(device);
    const first = cache.saveLocal('outbox', { text: 'a'.repeat(100_000) });
    const second = cache.saveLocal('outbox', { text: 'edited' });
    expect(await cache.readLocal('outbox')).toEqual({ text: 'edited' });
    await Promise.all([
      first,
      second,
      cache.saveLocal('outbox', 'queued'),
      cache.removeLocal('outbox'),
    ]);
    expect(await new OfflineCache().readLocal('outbox')).toBeUndefined();
  });

  it('does not expose a preview from another pairing or fall back to plaintext storage', async () => {
    const cache = new OfflineCache();
    cache.activate(device);
    await cache.saveWorkspace(
      { ...session, device: { ...session.device, id: 'other' } },
      overview,
      Date.now()
    );
    expect(await new OfflineCache().restore()).toBeNull();

    const open = vi.spyOn(indexedDB, 'open').mockImplementation(() => {
      throw new DOMException('Storage disabled', 'SecurityError');
    });
    const blocked = new OfflineCache();
    blocked.activate(device);
    await expect(blocked.saveLocal('draft', 'private message')).rejects.toThrow();
    expect(await blocked.readLocal('draft')).toBeUndefined();
    open.mockRestore();
    expect(await cache.readLocal('draft')).toBeUndefined();
  });

  it('expires the preview without losing a recent draft, then expires the draft too', async () => {
    const cache = new OfflineCache();
    const now = Date.now();
    const day = 86_400_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    cache.activate(device);
    await cache.saveWorkspace(session, overview, now);
    await cache.saveLocal('draft', 'still here');
    clock.mockReturnValue(now + day);
    const reopened = new OfflineCache();
    expect(await reopened.restore()).toBeNull();
    expect(await reopened.readLocal('draft')).toBe('still here');
    clock.mockReturnValue(now + 7 * day);
    expect(await reopened.readLocal('draft')).toBeUndefined();
  });
});
