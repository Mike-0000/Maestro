import { createManualClock } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import type { WireCaller } from '@core/primitives/wire-caller/node/caller-context';
import type { ViewerInboxEvent, ViewersState } from '../api/schemas';
import { ViewersService } from './viewers-service';

function owner(
  deviceId: string,
  client: 'desktop' | 'web',
  connectionId = `conn-${deviceId}`
): WireCaller {
  return { kind: 'owner', connectionId, sessionId: `s-${deviceId}`, deviceId, client };
}

function setup(options: { headless?: boolean } = {}) {
  const clock = createManualClock(1_000);
  const service = new ViewersService({ clock, headless: options.headless ?? false });
  const states: ViewersState[] = [];
  service.subscribe((state) => states.push(state));
  const inbox: Array<{ to: string; event: ViewerInboxEvent }> = [];
  // Capture inbox deliveries the way a subscribed page would see them.
  const emit = service.inbox.emit.bind(service.inbox);
  service.inbox.emit = (to, event) => {
    inbox.push({ to, event });
    emit(to, event);
  };
  const hello = (viewerId: string, caller?: WireCaller) =>
    service.hello({ viewerId, name: `${viewerId}-page`, platform: 'test' }, caller);
  return { clock, service, states, inbox, hello };
}

describe('ViewersService', () => {
  describe('hello', () => {
    it('derives kind and scope from the caller', () => {
      const { hello } = setup();
      expect(hello('host')).toEqual({ kind: 'host-window', scope: 'host' });
      expect(hello('pc', owner('dev-pc', 'desktop'))).toEqual({
        kind: 'desktop-client',
        scope: 'dev-pc',
      });
      expect(hello('ipad', owner('dev-ipad', 'web'))).toEqual({
        kind: 'web-client',
        scope: 'dev-ipad',
      });
    });

    it("prefers the paired device's name over the page's", () => {
      const { service, hello } = setup();
      hello('ipad', { ...owner('dev-ipad', 'web'), deviceName: "Mike's iPad" });
      hello('pc', owner('dev-pc', 'desktop'));
      const names = service.current().viewers.map((viewer) => viewer.name);
      expect(names).toEqual(["Mike's iPad", 'pc-page']);
    });

    it('grants the host window the lease on its first hello (local mode)', () => {
      const { service, hello } = setup();
      hello('host');
      expect(service.current()).toMatchObject({ epoch: 1, holder: 'host', active: 'host' });
    });
  });

  describe('handover', () => {
    it('keeps the host window as brain on an attended host', () => {
      const { service, hello } = setup();
      hello('host');
      hello('pc', owner('dev-pc', 'desktop'));
      hello('ipad', owner('dev-ipad', 'web'));
      expect(service.current()).toMatchObject({ epoch: 1, holder: 'host', releasing: null });
    });

    it('asks the headless host window to release, then grants on released', () => {
      const { service, states, hello } = setup({ headless: true });
      hello('host');
      hello('pc', owner('dev-pc', 'desktop'));
      expect(service.current()).toMatchObject({ epoch: 1, holder: null, releasing: 'host' });
      // A stale epoch is ignored.
      service.released('host', 0);
      expect(service.current().releasing).toBe('host');
      service.released('host', 1);
      expect(service.current()).toMatchObject({ epoch: 2, holder: 'pc', releasing: null });
      // Never more than one holder, and never a holder while releasing.
      for (const state of states) {
        if (state.releasing !== null) expect(state.holder).toBeNull();
      }
    });

    it('grants after 3 s when the old brain never calls released', async () => {
      const { clock, service, hello } = setup({ headless: true });
      hello('host');
      hello('pc', owner('dev-pc', 'desktop'));
      await clock.advanceBy(2_999);
      expect(service.current().holder).toBeNull();
      await clock.advanceBy(1);
      expect(service.current()).toMatchObject({ epoch: 2, holder: 'pc', releasing: null });
    });

    it('promotes in place when the holder is dropped', () => {
      const { service, hello } = setup();
      hello('host');
      hello('ipad', owner('dev-ipad', 'web'));
      service.hostWindowGone();
      expect(service.current()).toMatchObject({ epoch: 2, holder: 'ipad', releasing: null });
    });

    it('promotes the host window 30 s after the headless brain client went away', async () => {
      const { clock, service, hello } = setup({ headless: true });
      hello('pc', owner('dev-pc', 'desktop'));
      hello('host');
      expect(service.current().holder).toBe('pc');
      service.connectionClosed('conn-dev-pc');
      await clock.advanceBy(29_999);
      expect(service.current().holder).toBe('pc');
      await clock.advanceBy(1);
      expect(service.current()).toMatchObject({ holder: 'host', epoch: 2 });
    });

    it('keeps the brain when its link comes back within 30 s', async () => {
      const { clock, service, hello } = setup({ headless: true });
      hello('pc', owner('dev-pc', 'desktop', 'c1'));
      hello('host');
      service.connectionClosed('c1');
      await clock.advanceBy(10_000);
      expect(
        service.beat({ viewerId: 'pc', active: false }, owner('dev-pc', 'desktop', 'c2'))
      ).toEqual({ known: true });
      // Past the 30 s grace; the re-bind kept it.
      await clock.advanceBy(25_000);
      expect(service.current()).toMatchObject({ holder: 'pc', epoch: 1 });
      expect(service.current().viewers.find((viewer) => viewer.viewerId === 'pc')?.connected).toBe(
        true
      );
    });

    it('drops an owner viewer after 45 s without a beat', async () => {
      const { clock, service, hello } = setup();
      hello('ipad', owner('dev-ipad', 'web'));
      await clock.advanceBy(44_999);
      expect(service.current().viewers).toHaveLength(1);
      await clock.advanceBy(1);
      expect(service.current()).toMatchObject({ viewers: [], holder: null });
      expect(service.beat({ viewerId: 'ipad', active: true }, owner('dev-ipad', 'web'))).toEqual({
        known: false,
      });
    });

    it('moves the lease to a claimant and back when it gives the claim up', () => {
      const { service, hello } = setup();
      hello('host');
      hello('ipad', owner('dev-ipad', 'web'));
      service.claim('ipad', true);
      expect(service.current()).toMatchObject({ claimant: 'ipad', releasing: 'host' });
      service.released('host', 1);
      expect(service.current()).toMatchObject({ holder: 'ipad', epoch: 2 });
      service.claim('ipad', false);
      expect(service.current()).toMatchObject({ claimant: null, releasing: 'ipad' });
    });
  });

  describe('reload grace after the holder says bye', () => {
    function headlessWithPcBrain() {
      const env = setup({ headless: true });
      env.hello('pc', owner('dev-pc', 'desktop', 'c-pc'));
      env.hello('host');
      env.hello('ipad', owner('dev-ipad', 'web'));
      expect(env.service.current()).toMatchObject({ holder: 'pc', epoch: 1 });
      env.states.length = 0;
      return env;
    }

    it('gives the lease straight back to the same device page within 3 s', async () => {
      const { clock, service, states, hello } = headlessWithPcBrain();
      service.bye('pc');
      expect(service.current()).toMatchObject({ holder: null, releasing: null, epoch: 1 });
      await clock.advanceBy(1_500);
      hello('pc-reloaded', owner('dev-pc', 'desktop', 'c-pc-2'));
      expect(service.current()).toMatchObject({ holder: 'pc-reloaded', epoch: 2 });
      // Nobody else was asked to release (and so reload), and nobody else held it meanwhile.
      expect(states.every((state) => state.releasing === null)).toBe(true);
      expect(states.map((state) => state.holder)).not.toContain('host');
      await clock.advanceBy(10_000);
      expect(service.current()).toMatchObject({ holder: 'pc-reloaded', epoch: 2 });
    });

    it('grants the next best after 3 s when the page does not come back', async () => {
      const { clock, service } = headlessWithPcBrain();
      service.bye('pc');
      await clock.advanceBy(2_999);
      expect(service.current().holder).toBeNull();
      await clock.advanceBy(1);
      expect(service.current()).toMatchObject({ holder: 'host', epoch: 2 });
    });

    it('does not let another device of the same or a lower class take it during the wait', async () => {
      const { clock, service, hello } = headlessWithPcBrain();
      service.bye('pc');
      hello('laptop', owner('dev-laptop', 'desktop'));
      await clock.advanceBy(2_000);
      expect(service.current().holder).toBeNull();
      await clock.advanceBy(1_000);
      // After the wait the usual pick applies: the desktop client outranks the host window.
      expect(service.current()).toMatchObject({ holder: 'laptop', epoch: 2 });
    });

    it('lets a viewer that outranks the departed holder end the wait', () => {
      const { service } = headlessWithPcBrain();
      service.bye('pc');
      service.claim('ipad', true);
      expect(service.current()).toMatchObject({ holder: 'ipad', epoch: 2, claimant: 'ipad' });
    });

    it("carries a claimant's claim over to its reloaded page", () => {
      const { service, hello } = setup();
      hello('host');
      hello('ipad', owner('dev-ipad', 'web', 'c1'));
      service.claim('ipad', true);
      service.released('host', 1);
      expect(service.current()).toMatchObject({ holder: 'ipad', epoch: 2 });
      service.bye('ipad');
      hello('ipad-2', owner('dev-ipad', 'web', 'c2'));
      expect(service.current()).toMatchObject({
        holder: 'ipad-2',
        epoch: 3,
        claimant: 'ipad-2',
        releasing: null,
      });
    });

    it('keeps the 30 s rule for a holder whose connection closed', async () => {
      const { clock, service } = headlessWithPcBrain();
      service.connectionClosed('c-pc');
      await clock.advanceBy(3_000);
      expect(service.current().holder).toBe('pc');
    });

    it('fails nothing when a view sends during the wait; the command reaches the new page', async () => {
      const { clock, service, inbox, hello } = headlessWithPcBrain();
      service.bye('pc');
      const answer = service.send('ipad', 'conductor', 'hello');
      await clock.advanceBy(1_000);
      hello('pc-reloaded', owner('dev-pc', 'desktop', 'c-pc-2'));
      expect(inbox.at(-1)?.to).toBe('pc-reloaded');
      service.reply('pc-reloaded', inbox.at(-1)!.event.id, true, 'ok');
      await expect(answer).resolves.toEqual({ success: true, data: 'ok' });
    });
  });

  describe('relay fencing', () => {
    it('accepts publish only from the holder at its epoch, and clears the mirror on a grant', () => {
      const { service, hello } = setup();
      hello('host');
      hello('ipad', owner('dev-ipad', 'web'));
      const publish = (viewerId: string, epoch: number, value: unknown) =>
        service.publish({ viewerId, epoch, channel: 'conductor.display', key: '', value });
      publish('ipad', 1, 'from a view');
      publish('host', 0, 'stale epoch');
      expect(service.mirrorValue('conductor.display', '')).toBeNull();
      publish('host', 1, 'brain');
      expect(service.mirrorValue('conductor.display', '')).toBe('brain');
      service.hostWindowGone();
      expect(service.current()).toMatchObject({ holder: 'ipad', epoch: 2 });
      expect(service.mirrorValue('conductor.display', '')).toBeNull();
      publish('ipad', 2, 'new brain');
      expect(service.mirrorValue('conductor.display', '')).toBe('new brain');
    });

    it("carries a view's command to the holder's inbox and returns the reply", async () => {
      const { service, inbox, hello } = setup();
      hello('host');
      hello('ipad', owner('dev-ipad', 'web'));
      const answer = service.send('ipad', 'conductor', { type: 'dismissError' });
      expect(inbox).toHaveLength(1);
      expect(inbox[0]!.to).toBe('host');
      const { id } = inbox[0]!.event;
      // A reply from a viewer that is not the holder is dropped.
      service.reply('ipad', id, true, 'spoofed');
      service.reply('host', id, true, 'accepted');
      await expect(answer).resolves.toEqual({ success: true, data: 'accepted' });
    });

    it('fences notify by holder and epoch', () => {
      const { service, hello } = setup();
      hello('host');
      hello('ipad', owner('dev-ipad', 'web'));
      const seen: unknown[] = [];
      const source = service.notices.resolve('ipad');
      const stop = source.subscribe((update) => seen.push(update.delta));
      const notice = { type: 'say' as const, text: 'Agent done', kind: 'announce' as const };
      service.notify({ viewerId: 'ipad', epoch: 1, to: 'ipad', notice });
      service.notify({ viewerId: 'host', epoch: 0, to: 'ipad', notice });
      service.notify({ viewerId: 'host', epoch: 1, to: 'ipad', notice });
      expect(seen).toEqual([{ event: notice }]);
      stop();
    });
  });

  describe('hooks for the owner tier', () => {
    it('maps connections and viewers both ways', () => {
      const { service, hello } = setup();
      hello('host');
      hello('pc', owner('dev-pc', 'desktop', 'c-pc'));
      expect(service.viewerOfConnection('c-pc')).toBe('pc');
      expect(service.viewerOfConnection('nope')).toBeNull();
      expect(service.connectionOfViewer('pc')).toBe('c-pc');
      expect(service.connectionOfViewer('host')).toBeNull();
      expect(service.hostWindowViewerId()).toBe('host');
      service.connectionClosed('c-pc');
      expect(service.connectionOfViewer('pc')).toBeNull();
    });

    it('finds the owner viewer used last', async () => {
      const { clock, service, hello } = setup();
      hello('host');
      expect(service.activeOwnerViewer()).toBeNull();
      hello('pc', owner('dev-pc', 'desktop', 'c-pc'));
      hello('ipad', owner('dev-ipad', 'web', 'c-ipad'));
      await clock.advanceBy(3_000);
      service.beat({ viewerId: 'ipad', active: true }, owner('dev-ipad', 'web', 'c-ipad'));
      expect(service.activeViewerId()).toBe('ipad');
      expect(service.activeOwnerViewer()).toEqual({
        viewerId: 'ipad',
        connectionId: 'c-ipad',
        deviceId: 'dev-ipad',
      });
      await clock.advanceBy(3_000);
      service.beat({ viewerId: 'host', active: true }, undefined);
      expect(service.activeViewerId()).toBe('host');
      // The host is active, so the most recently active owner viewer answers.
      expect(service.activeOwnerViewer()?.viewerId).toBe('ipad');
    });
  });

  describe('terminals', () => {
    it('arbitrates PTY size by the active viewer', async () => {
      const { clock, service, hello } = setup();
      hello('host');
      hello('ipad', owner('dev-ipad', 'web'));
      const sizes: unknown[] = [];
      service.onPtySizeChange((sessionId, size) => sizes.push([sessionId, size]));
      expect(
        service.claimPtySize({ viewerId: 'host', sessionId: 's', cols: 200, rows: 50 })
      ).toEqual({ driver: 'host', cols: 200, rows: 50 });
      expect(
        service.claimPtySize({ viewerId: 'ipad', sessionId: 's', cols: 80, rows: 24 })
      ).toEqual({ driver: 'host', cols: 200, rows: 50 });
      await clock.advanceBy(3_000);
      service.beat({ viewerId: 'ipad', active: true }, owner('dev-ipad', 'web'));
      expect(
        service.claimPtySize({ viewerId: 'ipad', sessionId: 's', cols: 80, rows: 24 })
      ).toEqual({ driver: 'ipad', cols: 80, rows: 24 });
      expect(service.ptySize('s')).toEqual({ driver: 'ipad', cols: 80, rows: 24 });
      expect(sizes).toHaveLength(2);
    });
  });
});
