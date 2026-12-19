import {
  defineContract,
  downloadFile,
  eventStream,
  fallible,
  procedure,
  uploadFile,
} from '@emdash/wire/rpc';
import { z } from 'zod';
import {
  MAX_IMAGE_BYTES,
  mediaErrorSchema,
  mediaKindSchema,
  mediaModelSchema,
  mediaSettingsSchema,
  mediaStatusSchema,
  reviewDetailSchema,
  reviewFeedbackSchema,
  reviewRefSchema,
  reviewSummarySchema,
} from './types';

export const mediaGenDomain = 'mediaGen' as const;

const workspaceRef = z.object({ projectId: z.string().min(1), workspaceId: z.string().min(1) });
const reviewKey = workspaceRef.extend({ reviewId: z.string().min(1) });

export const reviewRequestSchema = z.object({
  id: z.string(),
  at: z.string(),
  conversationId: z.string(),
  review: reviewRefSchema,
  round: z.number(),
  itemCount: z.number(),
});
export type ReviewRequest = z.infer<typeof reviewRequestSchema>;

export const reviewAckSchema = z.object({
  outcome: z.enum(['opened', 'offered', 'failed']),
  /** Returned to the agent as the tool result's sentence. */
  message: z.string(),
});
export type ReviewAck = z.infer<typeof reviewAckSchema>;

export const agentNoticeSchema = z.object({
  id: z.string(),
  at: z.string(),
  conversationId: z.string(),
  projectId: z.string(),
  taskId: z.string(),
  kind: z.enum(['feedback', 'job']),
  /** The message to type into the agent. */
  text: z.string(),
});
export type AgentNotice = z.infer<typeof agentNoticeSchema>;

export const mediaGenContract = defineContract({
  getStatus: procedure({ input: z.void().optional(), output: mediaStatusSchema }),
  updateSettings: procedure({ input: mediaSettingsSchema.partial(), output: mediaStatusSchema }),
  /** Stores or clears the shared OpenRouter key (the same one Voice & Conductor uses). */
  setApiKey: procedure({
    input: z.object({ value: z.string().nullable() }),
    output: mediaStatusSchema,
  }),
  listModels: fallible({
    input: z.object({ kind: mediaKindSchema, refresh: z.boolean().optional() }),
    data: z.object({ models: z.array(mediaModelSchema) }),
    error: mediaErrorSchema,
  }),

  listReviews: fallible({
    input: workspaceRef,
    data: z.object({ reviews: z.array(reviewSummarySchema) }),
    error: mediaErrorSchema,
  }),
  getReview: fallible({ input: reviewKey, data: reviewDetailSchema, error: mediaErrorSchema }),
  saveFeedbackDraft: fallible({
    input: reviewKey.extend({ feedback: reviewFeedbackSchema }),
    data: z.object({ saved: z.literal(true) }),
    error: mediaErrorSchema,
  }),
  submitFeedback: fallible({
    input: reviewKey.extend({ feedback: reviewFeedbackSchema }),
    data: reviewDetailSchema,
    error: mediaErrorSchema,
  }),
  /** Types the stored feedback into the agent again, after an undelivered attempt. */
  redeliverFeedback: fallible({
    input: reviewKey,
    data: reviewDetailSchema,
    error: mediaErrorSchema,
  }),
  /** An image or video of a review, checked against the workspace's folders on every read. */
  readAsset: downloadFile({
    input: workspaceRef.extend({ path: z.string() }),
    error: mediaErrorSchema,
  }),
  /**
   * A file a review's .gltf or .glb refers to (buffer, texture), resolved beside the model in the
   * main process and checked against the workspace's folders on every read.
   */
  readModelPart: downloadFile({
    input: workspaceRef.extend({ model: z.string(), uri: z.string() }),
    error: mediaErrorSchema,
  }),
  /** A PNG snapshot of a camera view the developer pinned on a 3D model item. */
  saveViewSnapshot: uploadFile({
    input: reviewKey.extend({ itemId: z.string().min(1) }),
    accept: ['image/png'],
    maxSize: MAX_IMAGE_BYTES,
    result: z.object({ snapshot: z.string() }),
    error: mediaErrorSchema,
  }),

  /** Review boards agents present, through their session's MCP tool. */
  reviewRequests: eventStream({ key: z.void(), event: reviewRequestSchema }),
  acknowledgeReviewRequest: procedure({
    input: z.object({ id: z.string(), ack: reviewAckSchema }),
    output: z.object({ delivered: z.boolean() }),
  }),
  /** A review was presented, drafted or submitted: windows showing it reload it. */
  reviewChanges: eventStream({
    key: z.void(),
    event: z.object({
      workspaceId: z.string(),
      reviewId: z.string(),
      change: z.enum(['presented', 'draft', 'submitted', 'delivery']),
    }),
  }),
  /** Messages the brain window types into an agent: feedback, finished jobs. */
  agentNotices: eventStream({ key: z.void(), event: agentNoticeSchema }),
  reportAgentNotice: procedure({
    input: z.object({ id: z.string(), delivered: z.boolean(), detail: z.string().optional() }),
    output: z.object({ recorded: z.boolean() }),
  }),
});
export type MediaGenContract = typeof mediaGenContract;
