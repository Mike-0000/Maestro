import {
  defineContract,
  eventStream,
  fallible,
  liveModel,
  liveState,
  procedure,
} from '@emdash/wire/rpc';
import { z } from 'zod';
import {
  claimPtySizeInputSchema,
  helloInputSchema,
  helloOutputSchema,
  mirrorKeySchema,
  ptySizeSchema,
  relayChannelSchema,
  releasePtySizeInputSchema,
  relayKeySchema,
  viewerIdSchema,
  viewerInboxEventSchema,
  viewerNoticeSchema,
  viewersSendErrorSchema,
  viewersStateSchema,
  VIEWER_BEAT_TIMEOUT_MS,
} from './schemas';

/**
 * Viewers: every renderer page attached to this host (its own window, desktop clients and
 * browsers), which one of them is the **brain** that runs the conductor's autonomous logic, and
 * a relay between the brain and the other pages (**views**). Served by the host's main process
 * to its own window and to owner clients only; it is never part of the paired-device contracts,
 * so a phone can neither move the lease nor publish conductor state.
 */
export const viewersDomain = 'viewers' as const;

export const viewersContract = defineContract({
  /** Registers this page, or binds it again; the host derives kind and scope from the caller. */
  hello: procedure({ input: helloInputSchema, output: helloOutputSchema }),
  /**
   * Every 5 s, at once on input after 5 s idle, and at once (at most once a second) on input
   * while another viewer is active. `active` says there was input since the last beat; `idleMs`
   * how long ago the latest was (page clock, so no clock skew), so the host stamps the input
   * time rather than the beat time. `known: false` asks the page to `hello` again.
   */
  beat: procedure({
    input: z.object({
      viewerId: viewerIdSchema,
      active: z.boolean(),
      idleMs: z.number().int().min(0).max(VIEWER_BEAT_TIMEOUT_MS).optional(),
    }),
    output: z.object({ known: z.boolean() }),
  }),
  /** The page is going away (`pagehide`). */
  bye: procedure({ input: z.object({ viewerId: viewerIdSchema }), output: z.void() }),
  state: liveModel({
    key: z.void().optional(),
    states: { state: liveState({ data: viewersStateSchema }) },
  }),
  /** `claim: true` asks for the brain lease ahead of every class; false gives the ask up. */
  claim: procedure({
    input: z.object({ viewerId: viewerIdSchema, claim: z.boolean() }),
    output: z.void(),
  }),
  /** The old brain stopped its brain work; the lease may move on. */
  released: procedure({
    input: z.object({ viewerId: viewerIdSchema, epoch: z.number().int().nonnegative() }),
    output: z.void(),
  }),

  // Relay. Brain to views: `publish`, read through `mirror`. View to brain: `send`, delivered on
  // the brain's `inbox` and answered with `reply`. Brain to one viewer: `notify` / `notices`.

  /** Brain only (fenced by holder and epoch): the latest value for `(channel, key)`. */
  publish: procedure({
    input: z.object({
      viewerId: viewerIdSchema,
      epoch: z.number().int().nonnegative(),
      channel: relayChannelSchema,
      key: relayKeySchema,
      value: z.unknown(),
    }),
    output: z.void(),
  }),
  /** The brain's latest value for `(channel, key)`; null when none since the last grant. */
  mirror: liveModel({
    key: mirrorKeySchema,
    states: { value: liveState({ data: z.unknown().nullable() }) },
  }),
  /** Resolves when the brain accepted the command (its reply), not when the work is done. */
  send: fallible({
    input: z.object({
      viewerId: viewerIdSchema,
      channel: relayChannelSchema,
      payload: z.unknown(),
    }),
    data: z.unknown(),
    error: viewersSendErrorSchema,
  }),
  /** Keyed by viewerId; the host only ever emits on the holder's key. */
  inbox: eventStream({ key: viewerIdSchema, event: viewerInboxEventSchema }),
  /** The brain's answer to an `inbox` event (fenced by holder). */
  reply: procedure({
    input: z.object({
      viewerId: viewerIdSchema,
      id: z.string(),
      ok: z.boolean(),
      value: z.unknown(),
    }),
    output: z.void(),
  }),
  /** Brain only (fenced by holder and epoch): a notice for one viewer. */
  notify: procedure({
    input: z.object({
      viewerId: viewerIdSchema,
      epoch: z.number().int().nonnegative(),
      to: viewerIdSchema,
      notice: viewerNoticeSchema,
    }),
    output: z.void(),
  }),
  /** Keyed by the receiving viewerId. */
  notices: eventStream({ key: viewerIdSchema, event: viewerNoticeSchema }),

  // Terminals: one driver viewer sizes each PTY.

  /** Asks to drive the size of `sessionId`; answers the entry in force afterwards. */
  claimPtySize: procedure({ input: claimPtySizeInputSchema, output: ptySizeSchema }),
  /**
   * The driver's terminal unmounted: the PTY is left without a driver (`ptySize` goes null) so
   * another viewer still showing it claims it. Only the recorded driver may release.
   */
  releasePtySize: procedure({ input: releasePtySizeInputSchema, output: z.void() }),
  /** Keyed by sessionId; null while no viewer has sized it. */
  ptySize: liveModel({
    key: z.string().min(1).max(200),
    states: { value: liveState({ data: ptySizeSchema.nullable() }) },
  }),
});

export type ViewersContract = typeof viewersContract;
