import { err, ok, type Result, type Unsubscribe } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import { runWithTimeout } from '@emdash/shared/scheduling';
import { WebSocketHandshakeError } from '@emdash/wire/node';
import { connect, type ContractClient } from '@emdash/wire/rpc';
import type { Readable } from '@emdash/wire/state';
import { z } from 'zod';
import type { BuildIdentity } from '@core/features/client-mode/api/build-identity';
import type { ClientSessionStatus } from '@core/features/client-mode/api/client-session-contract';
import {
  hostUpdateErrorSchema,
  type HostUpdateError,
  type HostUpdateRequest,
} from '@core/features/client-mode/api/host-update';
import type {
  OwnerAttachData,
  OwnerHostWireContract,
} from '@core/features/client-mode/api/owner-contract';
import {
  createOwnerLink,
  OwnerRefusal,
  type OwnerLinkOptions,
} from '@core/features/client-mode/api/owner-link';
import { v8MessageTransport, type V8MessagePipe } from '@main/owner-link/v8-transport';
import type { ClientConnection } from './connection-store';

export type OwnerHostClient = ContractClient<OwnerHostWireContract>;

export type HostLinkDeps = OwnerLinkOptions & {
  build: BuildIdentity;
  /** Opens one physical connection to `/owner/wire`. */
  dial(connection: ClientConnection, signal: AbortSignal): Promise<V8MessagePipe>;
  log: Pick<Logger, 'info' | 'warn' | 'error'>;
};

export type HostAttachedEvent = { data: OwnerAttachData; first: boolean };

export type HostLink = {
  readonly status: Readable<ClientSessionStatus>;
  current(): ClientSessionStatus;
  readonly started: boolean;
  /** Starts dialing `connection`, or reports `unpaired` for null. Only the first pairing counts. */
  start(connection: ClientConnection | null): void;
  /** Settles once the first attach succeeded. Later connectivity is reflected in status. */
  ready(): Promise<OwnerHostClient>;
  onAttached(listener: (event: HostAttachedEvent) => void): Unsubscribe;
  retryNow(): void;
  takeOver(): void;
  suspend(): void;
  probe(): void;
  requestHostUpdate(input: HostUpdateRequest): Promise<Result<void, HostUpdateError>>;
  close(): void;
};

const hostUpdateResultSchema = z.union([
  z.object({ success: z.literal(true) }),
  z.object({ success: z.literal(false), error: hostUpdateErrorSchema }),
]);

export function createHostLink(deps: HostLinkDeps): HostLink {
  let connection: ClientConnection | undefined;
  const link = createOwnerLink({
    ...deps,
    async open(signal) {
      const target = connection!;
      let pipe: V8MessagePipe;
      try {
        pipe = await deps.dial(target, signal);
      } catch (error) {
        if (error instanceof WebSocketHandshakeError) {
          switch (error.statusCode) {
            case 401:
              throw new OwnerRefusal({ reason: 'revoked' });
            case 403:
              throw new OwnerRefusal({
                reason: 'tailscale-required',
                detail: target.cfAccess
                  ? 'Check the Cloudflare Access credentials, or connect through Tailscale.'
                  : 'Connect to the host’s Tailscale address.',
              });
            case 404:
              throw new OwnerRefusal({ reason: 'owner-disabled' });
            default:
              if (error.statusCode !== undefined) {
                throw new Error(`The host refused the connection (HTTP ${error.statusCode}).`, {
                  cause: error,
                });
              }
          }
        }
        const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
        throw new Error(
          `Could not reach the host: ${cause instanceof Error ? cause.message : String(cause)}`,
          { cause: error }
        );
      }
      return {
        transport: v8MessageTransport(pipe),
        host: { url: target.url, id: target.hostId, name: target.hostName },
        build: deps.build,
      };
    },
  });

  return {
    ...link,
    get started() {
      return !!connection;
    },
    start(initial) {
      if (!initial || connection || link.signal.aborted) return;
      connection = initial;
      void link.start({ url: initial.url, id: initial.hostId, name: initial.hostName });
    },
    async requestHostUpdate(input) {
      const target = connection;
      if (!target)
        return err({ type: 'failed', message: 'This client is not paired with a host.' });
      try {
        if (link.current().phase === 'connected') {
          return await (await link.ready()).session.requestHostUpdate(input, { timeoutMs: 30_000 });
        }
        // A mismatched client can ask for an update before attach; never hold this request
        // for the next connection. The same deadline covers dialing and the reply.
        return await runWithTimeout(
          async (signal) => {
            const pipe = await deps.dial(target, signal);
            const side = v8MessageTransport(pipe);
            const call = connect(side, { clock: deps.clock });
            try {
              const raw = await call.call('session.requestHostUpdate', input, { signal });
              const parsed = hostUpdateResultSchema.safeParse(raw);
              if (!parsed.success) throw new Error('Unexpected reply to the update request');
              return parsed.data.success ? ok() : err(parsed.data.error);
            } finally {
              call.dispose();
              side.close?.();
            }
          },
          { timeoutMs: 30_000, clock: deps.clock, signal: link.signal }
        );
      } catch (error) {
        return err({
          type: 'failed',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}
