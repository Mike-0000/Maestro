import { z } from 'zod';

/** Workspace-relative folder that holds everything this slice writes. Forward slashes. */
export const MEDIA_DIR = '.maestro/media';
export const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'] as const;
export const VIDEO_EXTENSIONS = ['.mp4', '.webm', '.mov'] as const;
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 200 * 1024 * 1024;

export const MODEL_EXTENSIONS = ['.glb', '.gltf'] as const;
/** Files a .gltf may reference besides images: read only through readModelPart. */
export const MODEL_PART_EXTENSIONS = ['.bin', '.ktx2'] as const;
export const MAX_MODEL_BYTES = 512 * 1024 * 1024;
/** A model plus every distinct file it refers to. */
export const MAX_MODEL_TOTAL_BYTES = 1024 * 1024 * 1024;
/** Above this, present() skips parsing the glTF JSON in the main process. */
export const MAX_GLTF_INSPECT_BYTES = 32 * 1024 * 1024;
export const MAX_VIEWS_PER_ITEM = 6;

export const mediaKindSchema = z.enum(['image', 'video']);
export type MediaKind = z.infer<typeof mediaKindSchema>;

/** What a review item can be. MediaKind (image | video) stays the generation kind. */
export const assetKindSchema = z.enum(['image', 'video', 'model']);
export type AssetKind = z.infer<typeof assetKindSchema>;

export const modelInfoSchema = z.object({
  format: z.enum(['glb', 'gltf']),
  triangles: z.number().int().min(0),
  vertices: z.number().int().min(0),
  meshes: z.number().int().min(0),
  materials: z.number().int().min(0),
  textures: z.number().int().min(0),
  animations: z.array(z.string()).max(50),
  variants: z.array(z.string()).max(50),
  extensionsUsed: z.array(z.string()).max(50),
  /** The model file plus every distinct file it refers to, as resolved. Absent in old records. */
  totalBytes: z.number().int().min(0).optional(),
});
export type ModelInfo = z.infer<typeof modelInfoSchema>;

const vec3Schema = z.tuple([z.number(), z.number(), z.number()]);
/** A camera view the developer pinned to an item's feedback. Model space: glTF axes, metres. */
export const viewPinSchema = z.object({
  /** Workspace-relative path of the PNG snapshot. */
  snapshot: z.string().min(1),
  position: vec3Schema,
  target: vec3Schema,
  fovDeg: z.number().min(1).max(179),
});
export type ViewPin = z.infer<typeof viewPinSchema>;

export const mediaErrorSchema = z.object({
  code: z.enum([
    'disabled',
    'no-key',
    'rejected-key',
    'no-credits',
    'over-budget',
    'rate-limited',
    'unreachable',
    'timeout',
    'cancelled',
    'invalid-request',
    'provider-error',
    'unknown-model',
    'invalid-path',
    'outside-roots',
    'not-found',
    'not-media',
    'too-large',
    'unknown-workspace',
    'remote-workspace',
    'unreadable',
    'write-failed',
    'unknown-job',
    'unknown-review',
    'already-submitted',
    'frames-unavailable',
    'invalid-model',
  ]),
  /** A full sentence: returned to the agent and shown in the UI. */
  message: z.string(),
});
export type MediaError = z.infer<typeof mediaErrorSchema>;

export const mediaSettingsSchema = z.object({
  /** Offer the media tools to agents (also needs an OpenRouter key). */
  enabled: z.boolean(),
  /** OpenRouter model ids; '' means none chosen. */
  defaultImageModel: z.string(),
  /** Used when the default image model fails and the agent did not name a model; '' means none. */
  fallbackImageModel: z.string(),
  defaultVideoModel: z.string(),
  /** Daily spending limit in USD; 0 means no limit. */
  dailyUsd: z.number().min(0).max(1000),
  maxImagesPerCall: z.number().int().min(1).max(8),
  maxVideoSeconds: z.number().int().min(1).max(60),
});
export type MediaSettings = z.infer<typeof mediaSettingsSchema>;
export const DEFAULT_MEDIA_SETTINGS: MediaSettings = {
  enabled: true,
  defaultImageModel: 'google/gemini-nano-banana-3',
  fallbackImageModel: 'openai/gpt-image-2.6-sunburst',
  defaultVideoModel: 'bytedance/seedance-2.5',
  dailyUsd: 10,
  maxImagesPerCall: 4,
  maxVideoSeconds: 10,
};

export const mediaUsageSchema = z.object({
  day: z.string(),
  usd: z.number(),
  images: z.number(),
  videos: z.number(),
});
export type MediaUsage = z.infer<typeof mediaUsageSchema>;

export const mediaStatusSchema = z.object({
  settings: mediaSettingsSchema,
  hasKey: z.boolean(),
  usageToday: mediaUsageSchema,
  overBudget: z.boolean(),
  frameEngine: z.enum(['chromium', 'ffmpeg', 'none']),
});
export type MediaStatus = z.infer<typeof mediaStatusSchema>;

export const mediaModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: mediaKindSchema,
  priceNote: z.string(),
  aspectRatios: z.array(z.string()),
  resolutions: z.array(z.string()),
  durations: z.array(z.number()),
  maxReferenceImages: z.number(),
  firstFrame: z.boolean(),
  lastFrame: z.boolean(),
  audio: z.boolean(),
  seed: z.boolean(),
});
export type MediaModel = z.infer<typeof mediaModelSchema>;

export const frameExtractionOptionsSchema = z.object({
  fps: z.number().min(0.5).max(30),
  startSeconds: z.number().min(0).optional(),
  endSeconds: z.number().min(0).optional(),
  maxFrames: z.number().int().min(1).max(120),
  sheet: z.boolean(),
  sheetColumns: z.number().int().min(2).max(8),
  individualFrames: z.boolean(),
  frameWidth: z.number().int().min(128).max(1024),
});
export type FrameExtractionOptions = z.infer<typeof frameExtractionOptionsSchema>;
export const DEFAULT_FRAME_OPTIONS: FrameExtractionOptions = {
  fps: 4,
  maxFrames: 32,
  sheet: true,
  sheetColumns: 4,
  individualFrames: false,
  frameWidth: 384,
};

export const frameExtractionResultSchema = z.object({
  engine: z.enum(['chromium', 'ffmpeg']),
  /** Absolute paths: results go straight to agents. */
  folder: z.string(),
  durationSeconds: z.number(),
  width: z.number(),
  height: z.number(),
  frameCount: z.number(),
  effectiveFps: z.number(),
  timestamps: z.array(z.number()),
  sheets: z.array(
    z.object({
      path: z.string(),
      firstFrame: z.number(),
      lastFrame: z.number(),
      columns: z.number(),
      rows: z.number(),
    })
  ),
  frames: z.array(z.object({ index: z.number(), timeSeconds: z.number(), path: z.string() })),
  labels: z.boolean(),
});
export type FrameExtractionResult = z.infer<typeof frameExtractionResultSchema>;

export const generationRequestSchema = z.object({
  prompt: z.string(),
  model: z.string(),
  purpose: z.string().optional(),
  n: z.number().int(),
  aspectRatio: z.string().optional(),
  resolution: z.string().optional(),
  size: z.string().optional(),
  seed: z.number().int().optional(),
  quality: z.string().optional(),
  background: z.string().optional(),
  outputFormat: z.string().optional(),
  durationSeconds: z.number().int().optional(),
  generateAudio: z.boolean().optional(),
  /** Workspace-relative paths. */
  references: z.array(z.string()),
  firstFrame: z.string().optional(),
  lastFrame: z.string().optional(),
  parentReviewId: z.string().optional(),
  parentItems: z.array(z.string()).optional(),
});
export type GenerationRequest = z.infer<typeof generationRequestSchema>;

export const generationOutputSchema = z.object({
  index: z.number().int(),
  status: z.enum(['ok', 'failed']),
  /** Workspace-relative, forward slashes. Absent when failed. */
  path: z.string().optional(),
  mediaType: z.string().optional(),
  bytes: z.number().optional(),
  seed: z.number().int().optional(),
  error: z.string().optional(),
  /** The model that made (or last tried) this output, when known. */
  model: z.string().optional(),
});

/** Set when outputs were made with the fallback image model instead of the default. */
export const generationFallbackSchema = z.object({
  /** The default model that failed or is not in OpenRouter's catalog. */
  from: z.string(),
  /** The fallback model used for the outputs it made (see each output's `model`). */
  model: z.string(),
  /** Why the default was not used, as a sentence. */
  reason: z.string(),
});
export type GenerationFallback = z.infer<typeof generationFallbackSchema>;

export const generationRecordSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string(),
  kind: mediaKindSchema,
  status: z.enum(['running', 'completed', 'failed', 'cancelled']),
  createdAt: z.string(),
  completedAt: z.string().optional(),
  conversationId: z.string(),
  taskId: z.string(),
  projectId: z.string(),
  request: generationRequestSchema,
  outputs: z.array(generationOutputSchema),
  remote: z.object({ jobId: z.string(), pollingUrl: z.string() }).optional(),
  costUsd: z.number().nullable(),
  error: z.string().optional(),
  fallback: generationFallbackSchema.optional(),
});
export type GenerationRecord = z.infer<typeof generationRecordSchema>;

/** A job as tools and the service pass it around: the record plus live state, absolute paths. */
export type MediaJob = {
  readonly record: GenerationRecord;
  readonly folder: string;
  readonly outputs: readonly { index: number; path: string; seed?: number }[];
  readonly failed: readonly { index: number; error: string }[];
  readonly progress: number | null;
  readonly statusDetail: string | null;
  readonly estimatedCostUsd: number | null;
  readonly frames: FrameExtractionResult | null;
  readonly framesError: string | null;
};

export const itemFeedbackSchema = z.object({
  verdict: z.enum(['up', 'down']).nullable(),
  comment: z.string().max(2000),
  /** Camera views pinned on a 3D model, with their snapshots. */
  views: z.array(viewPinSchema).max(MAX_VIEWS_PER_ITEM).optional(),
});
export const reviewFeedbackSchema = z.object({
  /** Keyed by item id. Items without an entry are unrated. */
  items: z.record(z.string(), itemFeedbackSchema),
  overall: z.string().max(4000),
});
export type ReviewFeedback = z.infer<typeof reviewFeedbackSchema>;

export const reviewItemSchema = z.object({
  id: z.string(),
  /** Workspace-relative when inside the workspace, else absolute (project folder). */
  path: z.string(),
  kind: assetKindSchema,
  /** File size when presented. */
  bytes: z.number().int().min(0).optional(),
  /** Models only, when the main process inspected the file. */
  modelInfo: modelInfoSchema.optional(),
  label: z.string().optional(),
  caption: z.string().optional(),
  generationId: z.string().optional(),
  prompt: z.string().optional(),
  model: z.string().optional(),
  seed: z.number().int().optional(),
});
export type ReviewItem = z.infer<typeof reviewItemSchema>;

export const reviewDeliverySchema = z.object({
  state: z.enum(['tool', 'message-pending', 'message', 'undelivered']),
  at: z.string(),
  detail: z.string().optional(),
});

export const reviewRecordSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string(),
  title: z.string(),
  notes: z.string().optional(),
  createdAt: z.string(),
  conversationId: z.string(),
  taskId: z.string(),
  projectId: z.string(),
  workspaceId: z.string(),
  /** The agent's name when it presented, for the header. */
  agentName: z.string(),
  parentReviewId: z.string().optional(),
  round: z.number().int().min(1),
  items: z.array(reviewItemSchema),
  status: z.enum(['pending', 'submitted']),
  draft: reviewFeedbackSchema.optional(),
  feedback: reviewFeedbackSchema.extend({ submittedAt: z.string() }).optional(),
  delivery: reviewDeliverySchema.optional(),
});
export type ReviewRecord = z.infer<typeof reviewRecordSchema>;

export const reviewSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  round: z.number(),
  createdAt: z.string(),
  status: z.enum(['pending', 'submitted']),
  itemCount: z.number(),
  parentReviewId: z.string().optional(),
  liked: z.number(),
  disliked: z.number(),
});
export type ReviewSummary = z.infer<typeof reviewSummarySchema>;

export const reviewDetailSchema = z.object({
  review: reviewRecordSchema,
  /** Oldest first, this review included: the rounds that led here. */
  lineage: z.array(reviewSummarySchema),
  /** Item ids whose file is no longer on disk. */
  missing: z.array(z.string()),
});
export type ReviewDetail = z.infer<typeof reviewDetailSchema>;

/** Names a review for the window: what a tab keeps. */
export const reviewRefSchema = z.object({
  projectId: z.string().min(1),
  workspaceId: z.string().min(1),
  taskId: z.string().min(1),
  reviewId: z.string().min(1),
  title: z.string().min(1),
});
export type ReviewRef = z.infer<typeof reviewRefSchema>;
