import { z } from 'zod';
import { buildIdentitySchema } from '@core/features/client-mode/api/build-identity';

// The web client: the full Maestro desktop UI served to a browser by the host's remote-access
// listener, driving the host as a full-access (owner) client. Everything it needs is under these
// paths, and every one of them answers 404 unless owner access and web clients are both on.

export const WEB_CLIENT_PATHS = {
  /** The desktop renderer, served with the web client's boot script injected. */
  app: '/app/',
  /** The web client's own boot bundle (`out/web-client`). */
  boot: '/app/web-boot/',
  /** Whether this browser may connect, and whether it is paired (GET). */
  status: '/api/owner/web/status',
  /** Redeems an owner pairing code and sets the session cookie (POST, same origin). */
  pair: '/api/owner/web/pair',
  /** Forgets this browser: revokes its device and clears the cookie (POST, same origin). */
  signout: '/api/owner/web/signout',
  /** The owner link over a structured-codec WebSocket (same origin, cookie). */
  wire: '/owner/web/wire',
} as const;

/** The HttpOnly cookie that carries a web client's owner credential. */
export const WEB_CLIENT_COOKIE = 'maestro_owner';

/** Why the host would turn this browser away, before any credential is looked at. */
export const webClientRefusalSchema = z.enum([
  /** Owner access or web clients are turned off on the host. */
  'disabled',
  /** The request did not come through `tailscale serve` or direct loopback. */
  'tailscale-required',
  /** The tailnet user is not on the allowlist. */
  'login-not-allowed',
  /** The request did not come from this origin's own page. */
  'cross-origin',
]);
export type WebClientRefusal = z.infer<typeof webClientRefusalSchema>;

export const webClientStatusSchema = z.object({
  hostId: z.string(),
  hostName: z.string(),
  /** Null when this browser may connect; otherwise why not. */
  refusal: webClientRefusalSchema.nullable(),
  /** This browser holds a live owner credential. */
  paired: z.boolean(),
  device: z.object({ id: z.string(), name: z.string() }).nullable(),
  /**
   * The host's build, which is also this page's: the page is served by the host, so the owner
   * handshake's build check always passes for a fresh page. Null until this browser is paired.
   */
  build: buildIdentitySchema.nullable(),
});
export type WebClientStatus = z.infer<typeof webClientStatusSchema>;

export const webClientPairRequestSchema = z.object({
  code: z.string().min(1).max(64),
  deviceName: z.string().trim().min(1).max(80),
});
export type WebClientPairRequest = z.infer<typeof webClientPairRequestSchema>;
