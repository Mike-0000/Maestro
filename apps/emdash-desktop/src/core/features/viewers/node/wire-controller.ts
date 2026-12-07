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
    bye: ({ viewerId }) => service.bye(viewerId),
    state: expose(viewersContract.state, { state: service.state }, { scope: options.scope }),
    claim: ({ viewerId, claim }) => service.claim(viewerId, claim),
    released: ({ viewerId, epoch }) => service.released(viewerId, epoch),
    publish: (input) => service.publish(input),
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
    send: ({ viewerId, channel, payload }) => service.send(viewerId, channel, payload),
    inbox: service.inbox,
    reply: ({ viewerId, id, ok, value }) => service.reply(viewerId, id, ok, value),
    notify: (input) => service.notify(input),
    notices: service.notices,
    claimPtySize: (input) => service.claimPtySize(input),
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
