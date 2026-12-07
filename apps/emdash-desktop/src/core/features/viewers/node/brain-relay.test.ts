import { createManualClock } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import { RELAY_MAX_KEYS, RELAY_MAX_VALUE_BYTES, type ViewerInboxEvent } from '../api/schemas';
import { BrainRelay } from './brain-relay';

function setup() {
  const clock = createManualClock(0);
  const delivered: Array<{ to: string; event: ViewerInboxEvent }> = [];
  const relay = new BrainRelay({ clock, deliver: (to, event) => delivered.push({ to, event }) });
  return { clock, delivered, relay };
}

describe('BrainRelay', () => {
  describe('send and reply', () => {
    it('delivers a command to the holder and resolves with its reply', async () => {
      const { delivered, relay } = setup();
      relay.setHolder('brain');
      const pending = relay.send('view', 'conductor', { type: 'dismissError' });
      expect(delivered).toHaveLength(1);
      const { to, event } = delivered[0]!;
      expect(to).toBe('brain');
      expect(event).toMatchObject({ from: 'view', channel: 'conductor' });
      expect(relay.reply('brain', event.id, true, { accepted: true })).toBe(true);
      await expect(pending).resolves.toEqual({ success: true, data: { accepted: true } });
      expect(relay.pendingCount).toBe(0);
    });

    it('turns a refusal into a failed result with its message', async () => {
      const { delivered, relay } = setup();
      relay.setHolder('brain');
      const pending = relay.send('view', 'conductor', null);
      relay.reply('brain', delivered[0]!.event.id, false, 'Nothing to confirm');
      await expect(pending).resolves.toEqual({
        success: false,
        error: { type: 'failed', message: 'Nothing to confirm' },
      });
    });

    it('fences replies: only the viewer the command went to, while it holds', async () => {
      const { delivered, relay } = setup();
      relay.setHolder('brain');
      const pending = relay.send('view', 'conductor', null);
      const { id } = delivered[0]!.event;
      expect(relay.reply('view', id, true, 'spoofed')).toBe(false);
      expect(relay.reply('brain', 'unknown-id', true, null)).toBe(false);
      expect(relay.reply('brain', id, true, 'real')).toBe(true);
      expect(relay.reply('brain', id, true, 'twice')).toBe(false);
      await expect(pending).resolves.toEqual({ success: true, data: 'real' });
    });

    it('times out after 10 s without a reply', async () => {
      const { clock, relay } = setup();
      relay.setHolder('brain');
      const pending = relay.send('view', 'conductor', null);
      await clock.advanceBy(9_999);
      expect(relay.pendingCount).toBe(1);
      await clock.advanceBy(1);
      await expect(pending).resolves.toMatchObject({ success: false, error: { type: 'timeout' } });
    });

    it('waits up to 5 s for a brain, then answers no-brain', async () => {
      const { clock, delivered, relay } = setup();
      const pending = relay.send('view', 'conductor', null);
      expect(delivered).toEqual([]);
      await clock.advanceBy(5_000);
      await expect(pending).resolves.toMatchObject({ success: false, error: { type: 'no-brain' } });
      expect(relay.pendingCount).toBe(0);
    });

    it('delivers a waiting command once a brain is granted', async () => {
      const { clock, delivered, relay } = setup();
      const pending = relay.send('view', 'conductor', 'hi');
      await clock.advanceBy(2_000);
      relay.setHolder('brain');
      expect(delivered.map((entry) => entry.to)).toEqual(['brain']);
      relay.reply('brain', delivered[0]!.event.id, true, 'ok');
      await expect(pending).resolves.toEqual({ success: true, data: 'ok' });
      // The 5 s wait no longer fires.
      await clock.advanceBy(10_000);
    });

    it('fails commands the old brain has not answered when the lease moves', async () => {
      const { delivered, relay } = setup();
      relay.setHolder('old');
      const pending = relay.send('view', 'conductor', null);
      relay.setHolder(null);
      await expect(pending).resolves.toMatchObject({ success: false, error: { type: 'failed' } });
      // A late reply from the old brain is dropped.
      expect(relay.reply('old', delivered[0]!.event.id, true, null)).toBe(false);
    });

    it('fails everything pending on dispose', async () => {
      const { relay } = setup();
      const waiting = relay.send('view', 'c', null);
      relay.setHolder('brain');
      const inFlight = relay.send('view', 'c', null);
      relay.dispose();
      await expect(waiting).resolves.toMatchObject({ success: false });
      await expect(inFlight).resolves.toMatchObject({ success: false });
    });
  });

  describe('mirror', () => {
    it('keeps the latest value per channel and key and notifies watchers', () => {
      const { relay } = setup();
      const seen: unknown[] = [];
      const stop = relay.watch('conductor.chat', 'task-1', (value) => seen.push(value));
      expect(relay.value('conductor.chat', 'task-1')).toBeNull();
      relay.publish('conductor.chat', 'task-1', { status: 'idle' });
      relay.publish('conductor.chat', 'task-2', { status: 'busy' });
      relay.publish('conductor.chat', 'task-1', { status: 'busy' });
      expect(relay.value('conductor.chat', 'task-1')).toEqual({ status: 'busy' });
      expect(seen).toEqual([{ status: 'idle' }, { status: 'busy' }]);
      stop();
      relay.publish('conductor.chat', 'task-1', 'after');
      expect(seen).toHaveLength(2);
    });

    it('clears every value (and tells watchers) on a grant', () => {
      const { relay } = setup();
      const seen: unknown[] = [];
      relay.watch('conductor.display', '', (value) => seen.push(value));
      relay.publish('conductor.display', '', { phase: 'idle' });
      relay.clearMirror();
      expect(relay.value('conductor.display', '')).toBeNull();
      expect(seen).toEqual([{ phase: 'idle' }, null]);
      expect(relay.mirrorSize).toBe(0);
    });

    it('refuses a value over 1 MiB', () => {
      const { relay } = setup();
      const big = 'x'.repeat(RELAY_MAX_VALUE_BYTES);
      expect(relay.publish('c', 'k', big)).toEqual({ success: false, error: 'too-large' });
      expect(relay.value('c', 'k')).toBeNull();
    });

    it('refuses a value that cannot be serialized', () => {
      const { relay } = setup();
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      expect(relay.publish('c', 'k', cyclic)).toEqual({
        success: false,
        error: 'not-serializable',
      });
    });

    it('refuses new keys past 500 but still updates existing ones', () => {
      const { relay } = setup();
      for (let i = 0; i < RELAY_MAX_KEYS; i += 1) {
        expect(relay.publish('c', `k${i}`, i).success).toBe(true);
      }
      expect(relay.publish('c', 'one-more', 1)).toEqual({ success: false, error: 'too-many-keys' });
      expect(relay.publish('c', 'k0', 'updated').success).toBe(true);
      expect(relay.value('c', 'k0')).toBe('updated');
    });
  });
});
