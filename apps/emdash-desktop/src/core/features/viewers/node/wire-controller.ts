import type { Scope } from '@emdash/shared/concurrency';
import type { Logger } from '@emdash/shared/logger';
import { createController, type Controller } from '@emdash/wire/rpc';
import { cell, expose, family } from '@emdash/wire/state';
import { currentWireCaller } from '@core/primitives/wire-caller/node/caller-context';
import { viewersContract } from '../api/contract';
import type { MirrorKey, PtySize } from '../api/schemas';
import { viewersService as defaultService, type ViewersService } from './viewers-service';

/**
 * Serves `viewers`. Kind and device scope come from the caller context: no owner caller is the
 * host window (`'host'`); an owner caller is a desktop or web client scoped to its device.
 */
export function createViewersWireController(options: {
  scope: Scope;
  logger?: Logger;
  service?: ViewersService;
}): Controller {
  const service = options.service ?? defaultService;
  if (options.logger) service.useLogger(options.logger);

  const mirrors = family(
    (key: MirrorKey, scope: Scope) => {
      const value = cell<unknown>(service.mirrorValue(key.channel, key.key));
      scope.add(service.watchMirror(key.channel, key.key, (next) => value.set(next)));
      return value;
    },
    { name: 'viewers-mirror', key: (key) => `${key.channel}\u0000${key.key}` }
  );
  const ptySizes = family(
    (sessionId: string, scope: Scope) => {
      const value = cell<PtySize | null>(service.ptySize(sessionId));
      scope.add(
        service.onPtySizeChange((changed, size) => {
          if (changed === sessionId) value.set(size);
        })
      );
      return value;
    },
    { name: 'viewers-pty-size' }
  );
  options.scope.add(() => mirrors.dispose());
  options.scope.add(() => ptySizes.dispose());

  return createController(viewersContract, {
    hello: (input) => service.hello(input, currentWireCaller()),
    beat: (input) => service.beat(input, currentWireCaller()),
    bye: ({ viewerId }) => service.bye(viewerId, currentWireCaller()),
    state: expose(viewersContract.state, { state: service.state }, { scope: options.scope }),
    claim: ({ viewerId, claim }) => service.claim(viewerId, claim, currentWireCaller()),
    released: ({ viewerId, epoch }) => service.released(viewerId, epoch, currentWireCaller()),
    publish: (input) => service.publish(input, currentWireCaller()),
    mirror: expose(
      viewersContract.mirror,
      {
        value: (key: MirrorKey, scope: Scope) => {
          scope.add(mirrors.retain(key));
          return mirrors(key);
        },
      },
      { scope: options.scope }
    ),
    send: ({ viewerId, channel, payload }) =>
      service.send(viewerId, channel, payload, currentWireCaller()),
    // A subscription is checked against the caller too (the owner tier runs live attaches in the
    // caller's context as it does calls).
    inbox: (viewerId: string) =>
      service.maySubscribe(viewerId, currentWireCaller()) ? service.inbox.resolve(viewerId) : null,
    reply: ({ viewerId, id, ok, value }) =>
      service.reply(viewerId, id, ok, value, currentWireCaller()),
    notify: (input) => service.notify(input, currentWireCaller()),
    notices: (viewerId: string) =>
      service.maySubscribe(viewerId, currentWireCaller())
        ? service.notices.resolve(viewerId)
        : null,
    claimPtySize: (input) => service.claimPtySize(input, currentWireCaller()),
    releasePtySize: (input) => service.releasePtySize(input, currentWireCaller()),
    ptySize: expose(
      viewersContract.ptySize,
      {
        value: (sessionId: string, scope: Scope) => {
          scope.add(ptySizes.retain(sessionId));
          return ptySizes(sessionId);
        },
      },
      { scope: options.scope }
    ),
  });
}
