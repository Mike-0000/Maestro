import { z } from 'zod';
import { boardSchema } from './chat-conductor/board';
import {
  CONDUCTOR_IMAGE_TYPES,
  MAX_CONDUCTOR_IMAGE_BYTES,
  MAX_CONDUCTOR_IMAGES,
} from './chat-conductor/images';
import { chatConductorEntrySchema, chatConductorStatusSchema } from './chat-conductor/thread';
import { conductorErrorSchema, conflictReportSchema, investigationResultSchema } from './contract';
import { conductorToolSchemas } from './tools';

/**
 * What the brain (the one renderer that runs the conductor) shares with views, and what views
 * send it, over the viewers relay. Views keep the conductor's own store classes in a view role:
 * their HUD and panels read what the brain publishes here, and their actions arrive at the brain
 * as `ConductorViewCommand`s.
 */

/** Mirror: everything the HUD reads of the conductor (`ConductorDisplay`), key `''`. */
export const CONDUCTOR_DISPLAY_CHANNEL = 'conductor.display';
/** Mirror: one task's chat conductor (`ChatConductorDisplay`), keyed by task id. */
export const CHAT_DISPLAY_CHANNEL = 'conductor.chat';
/** Mirror: the task ids whose chat conductor the brain runs, key `''`. */
export const CHAT_INDEX_CHANNEL = 'conductor.chats';
/** Send: a `ConductorViewCommand` for the brain. */
export const CONDUCTOR_COMMAND_CHANNEL = 'conductor';

// ── Where the sender is looking ─────────────────────────────────────────────

export const workbenchViewSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('canvas') }),
  z.object({
    kind: z.literal('task'),
    projectId: z.string().max(200),
    taskId: z.string().max(200),
    activeChatId: z.string().max(200).nullable(),
    visibleChatIds: z.array(z.string().max(200)).max(50),
  }),
  z.object({
    kind: z.literal('other'),
    viewId: z.string().max(200),
    projectId: z.string().max(200).optional(),
  }),
]);

export const focusSchema = z.object({
  agentId: z.string().max(200).nullable(),
  surface: z.enum(['canvas', 'stage', 'task-view', 'call', 'none']),
  why: z.string().max(500),
});

/**
 * The sender's screen when it sent its words: what its workbench shows and which agent "this one"
 * means there. The brain reads these instead of its own screen for that turn.
 */
export const viewScreenSchema = z.object({ view: workbenchViewSchema, focus: focusSchema });
export type ViewScreen = z.infer<typeof viewScreenSchema>;

// ── Commands (view to brain) ────────────────────────────────────────────────

const conductorImageSchema = z.object({
  id: z.string().max(100),
  name: z.string().max(500),
  mediaType: z.enum(CONDUCTOR_IMAGE_TYPES),
  // Base64 of at most MAX_CONDUCTOR_IMAGE_BYTES.
  data: z.string().max(Math.ceil(MAX_CONDUCTOR_IMAGE_BYTES / 3) * 4),
});

export const planViewActions = [
  'approve',
  'cancel',
  'dismiss',
  'checkConflicts',
  'refreshDeliveryReadiness',
] as const;
export type PlanViewAction = (typeof planViewActions)[number];

export const chatViewActions = [
  'send',
  'stop',
  'reset',
  'setYolo',
  'setAutonomy',
  'catchUp',
  'attach',
  'dismissCard',
  'answerCard',
  'dismissNote',
  'readNote',
] as const;
export type ChatViewAction = (typeof chatViewActions)[number];

export const conductorViewCommandSchema = z.discriminatedUnion('type', [
  /** Words for the conductor, typed or spoken on the sender. */
  z.object({
    type: z.literal('utterance'),
    text: z.string().max(20_000),
    source: z.enum(['voice', 'typed']),
    interactionId: z.string().min(1).max(100),
    screen: viewScreenSchema.nullable(),
  }),
  /**
   * The sender's microphone opened for the conductor or closed with nothing to hand on. While it
   * is open the brain holds back what would talk over the developer, and a call on the line is
   * picked up by it, as for the brain's own microphone.
   */
  z.object({
    type: z.literal('capture'),
    phase: z.enum(['start', 'end']),
    interactionId: z.string().min(1).max(100),
    origin: z.enum(['user', 'hands-free']).optional(),
  }),
  z.object({ type: z.literal('pending'), action: z.enum(['confirm', 'cancel']), id: z.number() }),
  /** `planId`: the plan the sender saw; an action for another plan is refused. */
  z.object({
    type: z.literal('plan'),
    action: z.enum(planViewActions),
    planId: z.string().max(200),
  }),
  z.object({
    type: z.literal('call'),
    action: z.enum(['pickUp', 'skip']),
    id: z.string().max(200),
  }),
  z.object({ type: z.literal('investigation'), action: z.enum(['cancel', 'dismiss']) }),
  z.object({ type: z.literal('dismissError') }),
  z.object({ type: z.literal('clearHistory') }),
  /** The developer wrote to an agent themselves on the sender (its terminal or chat input). */
  z.object({ type: z.literal('developerPrompt'), conversationId: z.string().min(1).max(200) }),
  z.object({
    type: z.literal('chat'),
    taskId: z.string().min(1).max(200),
    action: z.enum(chatViewActions),
    text: z.string().max(100_000).optional(),
    images: z.array(conductorImageSchema).max(MAX_CONDUCTOR_IMAGES).optional(),
    on: z.boolean().optional(),
    /** The board card or note a card or note action is about. */
    key: z.string().min(1).max(100).optional(),
  }),
]);
export type ConductorViewCommand = z.infer<typeof conductorViewCommandSchema>;

// ── The conductor's display (brain to views) ────────────────────────────────

const callSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  agentName: z.string(),
  kind: z.enum(['completion', 'question', 'request', 'permission', 'attention']),
  text: z.string(),
  urgency: z.number(),
  at: z.number(),
  requestId: z.string().optional(),
  fingerprint: z.string().optional(),
  interactionId: z.string().optional(),
  notBefore: z.number().optional(),
});

export const callsDisplaySchema = z.object({
  current: z
    .object({
      call: callSchema,
      state: z.enum(['delivering', 'on-line', 'picked-up']),
      until: z.number().nullable(),
      spoken: z.boolean(),
    })
    .nullable(),
  waiting: z.array(callSchema),
});
export type CallsDisplay = z.infer<typeof callsDisplaySchema>;

const plannedSubtaskSchema = conductorToolSchemas.propose_plan.shape.subtasks.element.extend({
  state: z.enum([
    'pending',
    'waiting',
    'awaiting-integration',
    'spawning',
    'running',
    'done',
    'failed',
  ]),
  size: z.enum(['small', 'medium', 'large']).optional(),
  taskId: z.string().optional(),
  conversationId: z.string().optional(),
  error: z.string().optional(),
});

export const planDisplaySchema = z.object({
  plan: z
    .object({
      id: z.string(),
      goal: z.string(),
      projectId: z.string(),
      projectName: z.string(),
      subtasks: z.array(plannedSubtaskSchema),
      status: z.enum(['proposed', 'running', 'done', 'cancelled']),
      createdAt: z.number(),
      regionName: z.string().optional(),
    })
    .nullable(),
  conflicts: conflictReportSchema.nullable(),
  conflictsCheckedAt: z.number().nullable(),
  checkingConflicts: z.boolean(),
  checkingDelivery: z.boolean(),
});
export type PlanDisplay = z.infer<typeof planDisplaySchema>;

export const conductorDisplaySchema = z.object({
  /** The brain's clock when it published this: the view shifts the times below to its own. */
  at: z.number(),
  /** The brain (viewer id) that published it. */
  from: z.string().max(100),
  phase: z.enum(['idle', 'thinking', 'acting']),
  activity: z.string(),
  lastUtterance: z.string(),
  reply: z.string(),
  replyAt: z.number(),
  /** Whose words the reply answers, when they came from a viewer; `speak`: they were spoken. */
  replyOrigin: z.object({ viewerId: z.string(), speak: z.boolean() }).nullable(),
  error: z
    .object({ message: z.string(), kind: conductorErrorSchema.shape.type.or(z.literal('other')) })
    .nullable(),
  pending: z
    .object({
      id: z.number(),
      label: z.string(),
      kind: z.literal('confirm'),
      startedAt: z.number(),
      durationMs: z.number(),
      /** Null while it cannot be answered yet (the brain's "never" is not JSON). */
      armedAt: z.number().nullable(),
      held: z.boolean().optional(),
      detail: z.string().optional(),
    })
    .nullable(),
  calls: callsDisplaySchema,
  investigation: z
    .object({
      target: z.string(),
      questions: z.array(z.string()),
      step: z.string(),
      startedAt: z.number(),
    })
    .nullable(),
  lastInvestigation: investigationResultSchema.nullable(),
  plan: planDisplaySchema,
  /** A clarifying question is open: the next words may answer it. */
  clarifying: z.boolean(),
});
export type ConductorDisplay = z.infer<typeof conductorDisplaySchema>;

// ── A chat conductor's display (brain to views) ─────────────────────────────

export const chatConductorDisplaySchema = z.object({
  status: chatConductorStatusSchema.nullable(),
  busy: z.boolean(),
  activity: z.string().nullable(),
  loaded: z.boolean(),
  attached: z.boolean(),
  entries: z.array(chatConductorEntrySchema),
  chatIds: z.array(z.string()),
  yolo: z.boolean(),
  autonomy: z.boolean(),
  /** Absent from a brain that predates the board. */
  board: boardSchema.optional(),
});
export type ChatConductorDisplay = z.infer<typeof chatConductorDisplaySchema>;

export const chatIndexSchema = z.array(z.string()).max(1_000);

/** Most thread entries a mirrored chat conductor carries; the relay takes 1 MiB a value. */
export const CHAT_DISPLAY_MAX_ENTRIES = 200;
/** Leaves room under the relay's 1 MiB for everything else in the value. */
export const CHAT_DISPLAY_MAX_BYTES = 900_000;
