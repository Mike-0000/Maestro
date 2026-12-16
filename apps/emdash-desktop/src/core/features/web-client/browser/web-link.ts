import { err, ok, type Result } from '@emdash/shared';
import { runWithTimeout } from '@emdash/shared/scheduling';
import type { ContractClient } from '@emdash/wire/rpc';
import type { Readable } from '@emdash/wire/state';
import { z } from 'zod';
import {
  buildsCompatible,
  type BuildIdentity,
} from '@core/features/client-mode/api/build-identity';
import type {
  ClientSessionError,
  ClientSessionStatus,
} from '@core/features/client-mode/api/client-session-contract';
import type {
  HostUpdateError,
  HostUpdateRequest,
} from '@core/features/client-mode/api/host-update';
import type { OwnerHostWireContract } from '@core/features/client-mode/api/owner-contract';
import {
  createOwnerLink,
  OwnerRefusal,
  type OwnerLinkOptions,
} from '@core/features/client-mode/api/owner-link';
import { structuredMessageTransport } from '../api/structured-transport';
import {
  WEB_CLIENT_PATHS,
  webClientStatusSchema,
  type WebClientRefusal,
  type WebClientStatus,
} from '../api/web-client-paths';
import { openWebSocketPipe } from './web-socket-pipe';

export type WebHostClient = ContractClient<OwnerHostWireContract>;

export type WebLink = {
  readonly status: Readable<ClientSessionStatus>;
  current(): ClientSessionStatus;
  start(): Promise<void>;
  ready(): Promise<WebHostClient>;
  pair(code: string): Promise<Result<void, ClientSessionError>>;
  /** Rejects unless the host confirmed sign-out. Only then may the page reload. */
  forget(): Promise<void>;
  retryNow(): void;
  takeOver(): void;
  suspend(): void;
  probe(): void;
  close(): void;
  requestHostUpdate(input: HostUpdateRequest): Promise<Result<void, HostUpdateError>>;
  hostVersion(): string;
};

export type WebLinkDeps = OwnerLinkOptions & {
  /** The page's origin, for example `https://host.tailnet.ts.net`. */
  origin: string;
  onHostChanged(): void;
  fetch?: typeof fetch;
  log?: Pick<Console, 'info' | 'warn'>;
  openSocket?: typeof openWebSocketPipe;
};

const pairReply = z.object({
  deviceId: z.string().min(1),
  hostId: z.string().min(1),
  hostName: z.string(),
});

export function createWebLink(deps: WebLinkDeps): WebLink {
  const doFetch = deps.fetch ?? fetch;
  const log = deps.log ?? console;
  let pageBuild: BuildIdentity | undefined;
  let deviceId: string | undefined;
  let changingSession = false;
  const request = (path: string, signal: AbortSignal, init?: RequestInit) =>
    doFetch(new URL(path, deps.origin), {
      ...init,
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal,
    });

  // A failed fetch (including a gateway's sign-in page) is never evidence of revocation.
  // Only the host's validated status can tell us the HttpOnly credential no longer works.
  const readStatus = async (signal: AbortSignal): Promise<WebClientStatus> => {
    const response = await request(WEB_CLIENT_PATHS.status, signal);
    if (response.status !== 200) throw new Error(`The host answered ${response.status}.`);
    const parsed = webClientStatusSchema.safeParse(await response.json());
    if (!parsed.success || (parsed.data.paired && (!parsed.data.device || !parsed.data.build))) {
      throw new Error('The host sent an unexpected status.');
    }
    return parsed.data;
  };

  const link = createOwnerLink({
    ...deps,
    log,
    isHidden: () => globalThis.document?.visibilityState === 'hidden',
    async open(signal) {
      const answer = await readStatus(signal);
      signal.throwIfAborted();
      const host = { url: deps.origin, id: answer.hostId, name: answer.hostName };
      if (answer.refusal) {
        throw new OwnerRefusal(
          {
            reason: answer.refusal === 'disabled' ? 'owner-disabled' : 'tailscale-required',
            detail: refusalDetail(answer.refusal),
          },
          host
        );
      }
      if (
        !answer.paired ||
        !answer.device ||
        !answer.build ||
        (deviceId && deviceId !== answer.device.id)
      ) {
        throw new OwnerRefusal(deviceId ? { reason: 'revoked' } : null, host);
      }
      if (pageBuild && !buildsCompatible(pageBuild, answer.build)) {
        deps.onHostChanged();
        throw new OwnerRefusal(
          { reason: 'build-mismatch', clientBuild: pageBuild, hostBuild: answer.build },
          host
        );
      }
      deviceId = answer.device.id;
      pageBuild = answer.build;
      const url = new URL(WEB_CLIENT_PATHS.wire, deps.origin);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const pipe = await (deps.openSocket ?? openWebSocketPipe)(url.toString(), { signal });
      return { transport: structuredMessageTransport(pipe), host, build: answer.build };
    },
  });

  return {
    ...link,
    start: () => link.start(null),
    hostVersion: () => pageBuild?.version ?? '',
    async pair(code) {
      const trimmed = code.trim();
      if (!trimmed) {
        return err({ type: 'invalid', message: 'Enter the pairing code from the host.' });
      }
      if (changingSession) {
        return err({ type: 'failed', message: 'A session change is in progress.' });
      }
      changingSession = true;
      try {
        const paired = await runWithTimeout(
          async (signal): Promise<Result<string, ClientSessionError>> => {
            const response = await request(WEB_CLIENT_PATHS.pair, signal, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ code: trimmed, deviceName: deps.clientName }),
            });
            if (response.status !== 200) return err(pairError(response.status));
            const reply = pairReply.safeParse(await response.json());
            if (!reply.success) throw new Error('Unexpected pairing reply.');
            signal.throwIfAborted();
            const status = await readStatus(signal);
            if (
              status.refusal ||
              !status.paired ||
              status.device?.id !== reply.data.deviceId ||
              status.hostId !== reply.data.hostId
            ) {
              return err({
                type: 'failed',
                message:
                  'Pairing was not confirmed. Check that this browser accepts cookies, then reload.',
              });
            }
            return ok(reply.data.deviceId);
          },
          { timeoutMs: 15_000, signal: link.signal, clock: deps.clock }
        );
        if (!paired.success) return paired;
        if (deviceId) {
          link.close();
          deps.onHostChanged();
        } else {
          deviceId = paired.data;
          link.retryNow();
        }
        return ok();
      } catch (error) {
        log.warn('Web pairing not confirmed', { error: describe(error) });
        return err({
          type: 'unreachable',
          message: 'Could not confirm pairing. Reload to check before using another code.',
        });
      } finally {
        changingSession = false;
      }
    },
    async forget() {
      if (changingSession) throw new Error('A session change is in progress.');
      changingSession = true;
      try {
        const response = await runWithTimeout(
          (signal) => request(WEB_CLIENT_PATHS.signout, signal, { method: 'POST' }),
          { timeoutMs: 10_000, signal: link.signal, clock: deps.clock }
        );
        if (response.status !== 204) throw new Error(`The host answered ${response.status}.`);
        link.close();
      } catch (error) {
        throw new Error('Sign-out not confirmed. Try again or revoke this browser on the host.', {
          cause: error,
        });
      } finally {
        changingSession = false;
      }
    },
    async requestHostUpdate(input) {
      if (link.current().phase !== 'connected') {
        return err({ type: 'failed', message: 'This browser is not connected.' });
      }
      try {
        return await (await link.ready()).session.requestHostUpdate(input, { timeoutMs: 30_000 });
      } catch (error) {
        return err({ type: 'failed', message: describe(error) });
      }
    },
  };
}

function refusalDetail(refusal: WebClientRefusal): string {
  switch (refusal) {
    case 'disabled':
      return 'Full access for browsers is turned off on the host. Turn on "Also allow browsers" under Settings → Remote access there.';
    case 'tailscale-required':
      return 'The host only accepts full-access clients over Tailscale. Open this page at its Tailscale address.';
    case 'login-not-allowed':
      return 'Your Tailscale login is not on the host’s list of allowed logins.';
    case 'cross-origin':
      return 'This page was not opened from the host itself.';
  }
}

function pairError(statusCode: number): ClientSessionError {
  switch (statusCode) {
    case 401:
      return { type: 'invalid', message: 'That code is wrong or has expired.' };
    case 403:
      return { type: 'rejected', message: 'The host refused this browser.' };
    case 404:
      return { type: 'unsupported', message: 'Full access for browsers is off on the host.' };
    case 429:
      return { type: 'rejected', message: 'Too many wrong codes. Wait a few minutes.' };
    default:
      return { type: 'failed', message: `The host answered ${statusCode}.` };
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
