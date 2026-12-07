import { z } from 'zod';

/**
 * A viewer is one loaded renderer page: the host's own window, a desktop client window
 * (`--maestro-client`) or a browser tab at `/app/`. Its kind is derived by the host from how the
 * call arrived, never declared by the page.
 */
export const viewerKindSchema = z.enum(['host-window', 'desktop-client', 'web-client']);
export type ViewerKind = z.infer<typeof viewerKindSchema>;

/** Minted by the page at load (`crypto.randomUUID()`); a reload is a new viewer. */
export const viewerIdSchema = z.string().min(1).max(100);

/** The device scope of the host's own window; a client's scope is its paired `deviceId`. */
export const HOST_DEVICE_SCOPE = 'host';

export const viewerSchema = z.object({
  viewerId: viewerIdSchema,
  kind: viewerKindSchema,
  /** The paired device's name when the host knows it, else what the page called itself. */
  name: z.string(),
  platform: z.string(),
  /** The paired owner device; null for the host window. */
  deviceId: z.string().nullable(),
  /** Host clock, ms since the epoch. */
  attachedAt: z.number(),
  /** Host clock: the last beat that reported input (or the hello). */
  lastActiveAt: z.number(),
  /** False while the viewer's owner connection is closed and not yet re-bound. */
  connected: z.boolean(),
});
export type Viewer = z.infer<typeof viewerSchema>;

export const viewersStateSchema = z.object({
  /** +1 on every grant of the brain lease. */
  epoch: z.number().int().nonnegative(),
  /** The viewer that is the brain, or null. */
  holder: viewerIdSchema.nullable(),
  /** The old holder asked to stop; nobody is the brain until it has released or 3 s passed. */
  releasing: viewerIdSchema.nullable(),
  /** The viewer with the most recent user input. */
  active: viewerIdSchema.nullable(),
  /** The viewer that asked to run the conductor ("Run the conductor on this device"), if any. */
  claimant: viewerIdSchema.nullable(),
  /** In the order they attached. */
  viewers: z.array(viewerSchema),
});
export type ViewersState = z.infer<typeof viewersStateSchema>;

export const EMPTY_VIEWERS_STATE: ViewersState = {
  epoch: 0,
  holder: null,
  releasing: null,
  active: null,
  claimant: null,
  viewers: [],
};

export const helloInputSchema = z.object({
  viewerId: viewerIdSchema,
  name: z.string().max(120),
  platform: z.string().max(60),
});
export type HelloInput = z.infer<typeof helloInputSchema>;

export const helloOutputSchema = z.object({
  kind: viewerKindSchema,
  /** `'host'` for the host window, the paired `deviceId` for a client. */
  scope: z.string(),
});
export type HelloOutput = z.infer<typeof helloOutputSchema>;

/** A relay channel, such as `conductor.display`. */
export const relayChannelSchema = z.string().min(1).max(100);
/** A key within a mirror channel, such as a task id; `''` for a channel with one value. */
export const relayKeySchema = z.string().max(200);

export const mirrorKeySchema = z.object({ channel: relayChannelSchema, key: relayKeySchema });
export type MirrorKey = z.infer<typeof mirrorKeySchema>;

export const viewersSendErrorSchema = z.object({
  type: z.enum(['no-brain', 'timeout', 'failed']),
  message: z.string(),
});
export type ViewersSendError = z.infer<typeof viewersSendErrorSchema>;

/** A command a view sent to the brain, as the brain's `inbox` delivers it. */
export const viewerInboxEventSchema = z.object({
  id: z.string(),
  /** The sending viewer. */
  from: viewerIdSchema,
  channel: relayChannelSchema,
  payload: z.unknown(),
});
export type ViewerInboxEvent = z.infer<typeof viewerInboxEventSchema>;

/**
 * Something the brain asks one viewer to do on its own device. `say`: speak `text` there, the
 * way the brain's voice store would (`speak`, `announce` or `say`).
 */
export const viewerNoticeSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('say'),
    text: z.string().max(8_000),
    kind: z.enum(['speak', 'announce', 'say']),
  }),
]);
export type ViewerNotice = z.infer<typeof viewerNoticeSchema>;

const ptyDimension = z.number().int().min(1).max(2_000);

/** Who sizes a PTY and the size it has; other viewers show it scaled. */
export const ptySizeSchema = z.object({
  driver: viewerIdSchema,
  cols: ptyDimension,
  rows: ptyDimension,
});
export type PtySize = z.infer<typeof ptySizeSchema>;

export const claimPtySizeInputSchema = z.object({
  viewerId: viewerIdSchema,
  sessionId: z.string().min(1).max(200),
  cols: ptyDimension,
  rows: ptyDimension,
});
export type ClaimPtySizeInput = z.infer<typeof claimPtySizeInputSchema>;

export const releasePtySizeInputSchema = z.object({
  viewerId: viewerIdSchema,
  sessionId: z.string().min(1).max(200),
});
export type ReleasePtySizeInput = z.infer<typeof releasePtySizeInputSchema>;

// Timings shared by the page and the host.

/** A viewer beats this often. */
export const VIEWER_BEAT_INTERVAL_MS = 5_000;
/** Input after this long without any makes the page beat at once. */
export const VIEWER_IDLE_MS = 5_000;
/** At most one beat caused by input per this interval. */
export const VIEWER_INPUT_BEAT_MIN_MS = 1_000;
/** An owner viewer whose connection closed is dropped when no beat re-bound it within this. */
export const VIEWER_RECONNECT_GRACE_MS = 30_000;
/** An owner viewer is dropped after this long without a beat. */
export const VIEWER_BEAT_TIMEOUT_MS = 45_000;
/** `active` moves to another viewer only when the current one had no input for this long. */
export const VIEWER_ACTIVE_HYSTERESIS_MS = 2_000;
/** The old brain has this long to stop and call `released` before the lease moves anyway. */
export const LEASE_RELEASE_TIMEOUT_MS = 3_000;
/** After the brain's page says `bye`, the lease waits this long for that page to come back. */
export const LEASE_VACANCY_GRACE_MS = 3_000;
/** A demoted brain's stop callbacks get this long before it releases and reloads. */
export const BRAIN_STOP_BUDGET_MS = 1_500;
/** `send` waits this long for the brain's reply. */
export const RELAY_REPLY_TIMEOUT_MS = 10_000;
/** With no brain, `send` waits this long for one before answering `no-brain`. */
export const RELAY_NO_BRAIN_WAIT_MS = 5_000;
/** Most bytes one mirrored value may take, as JSON. */
export const RELAY_MAX_VALUE_BYTES = 1024 * 1024;
/** Most `(channel, key)` values the host keeps at once. */
export const RELAY_MAX_KEYS = 500;
