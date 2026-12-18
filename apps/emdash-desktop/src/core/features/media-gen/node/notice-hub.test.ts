import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentNotice } from '../api/contract';
import { NOT_DELIVERED_DETAIL, NoticeHub } from './notice-hub';

const notice = {
  conversationId: 'c1',
  projectId: 'p1',
  taskId: 't1',
  kind: 'feedback' as const,
  text: '[Maestro media review r-20261218-ab12cd: ...]',
};

describe('NoticeHub', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('emits the notice and resolves with the brain window report', async () => {
    const emitted: AgentNotice[] = [];
    const hub = new NoticeHub((value) => emitted.push(value));
    const pending = hub.send(notice);
    expect(emitted[0]).toMatchObject(notice);
    expect(emitted[0]?.id).toMatch(/^n-[0-9a-f]{8}$/);
    expect(hub.pending).toBe(1);
    expect(hub.report(emitted[0]?.id ?? '', true)).toBe(true);
    await expect(pending).resolves.toEqual({ delivered: true });
    expect(hub.pending).toBe(0);
    expect(hub.report(emitted[0]?.id ?? '', false, 'again')).toBe(false);
  });

  it('passes a failure detail through', async () => {
    const emitted: AgentNotice[] = [];
    const hub = new NoticeHub((value) => emitted.push(value));
    const pending = hub.send(notice);
    hub.report(emitted[0]?.id ?? '', false, 'The agent was closed.');
    await expect(pending).resolves.toEqual({ delivered: false, detail: 'The agent was closed.' });
  });

  it('gives up after 25 minutes', async () => {
    vi.useFakeTimers();
    const hub = new NoticeHub(() => undefined);
    const pending = hub.send(notice);
    await vi.advanceTimersByTimeAsync(25 * 60_000 - 1);
    expect(hub.pending).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ delivered: false, detail: NOT_DELIVERED_DETAIL });
    expect(hub.pending).toBe(0);
  });

  it('ignores reports for unknown notices', () => {
    expect(new NoticeHub(() => undefined).report('n-unknown', true)).toBe(false);
  });
});
