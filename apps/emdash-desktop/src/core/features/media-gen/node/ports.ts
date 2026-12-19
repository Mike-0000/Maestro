import type { Result, Secret } from '@emdash/shared';
import type { FileKind } from '../api/media-paths';
import type {
  FrameExtractionOptions,
  FrameExtractionResult,
  GenerationRecord,
  MediaError,
  MediaJob,
  MediaKind,
  MediaModel,
  MediaSettings,
  MediaUsage,
  ReviewRecord,
} from '../api/types';

/** The scope of the session token a tool call arrived with (AgentRequestScope). */
export type MediaCaller = {
  readonly conversationId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly workspaceId?: string;
  readonly name: string;
};
/** A caller whose workspace is known to be a local folder. */
export type LocalCaller = Required<MediaCaller> & { readonly workspacePath: string };

export type LocatedMedia = {
  /** Real absolute path. */
  readonly path: string;
  /** Workspace-relative with forward slashes when inside the workspace, else the absolute path. */
  readonly stored: string;
  readonly kind: FileKind;
  readonly size: number;
};

/** Resolves a URI a model refers to, beside that model, with every check of `locatePart`. */
export type LocatePart = (uri: string) => Promise<Result<LocatedMedia, MediaError>>;

export interface MediaAccessPort {
  /** Refuses a session without a workspace and a remote workspace. */
  localCaller(caller: MediaCaller): Promise<Result<LocalCaller, MediaError>>;
  workspacePath(ref: {
    projectId: string;
    workspaceId: string;
  }): Promise<Result<string, MediaError>>;
  locate(
    ref: { projectId: string; workspaceId: string },
    path: string,
    kinds: readonly FileKind[]
  ): Promise<Result<LocatedMedia, MediaError>>;
  /**
   * A file a model refers to (`uri` as written in the glTF, relative to the model's folder),
   * checked like every other read. Images may be up to MAX_MODEL_BYTES here.
   */
  locatePart(
    ref: { projectId: string; workspaceId: string },
    modelStored: string,
    uri: string
  ): Promise<Result<LocatedMedia, MediaError>>;
  /** `locatePart` for many URIs of one model: the model and folders are looked up once. */
  partLocator(
    ref: { projectId: string; workspaceId: string },
    modelStored: string
  ): Promise<Result<LocatePart, MediaError>>;
  /** Absolute path of a stored (relative or absolute) path, re-checked. */
  resolveStored(
    ref: { projectId: string; workspaceId: string },
    stored: string
  ): Promise<Result<LocatedMedia, MediaError>>;
}

export interface MediaSettingsPort {
  read(): Promise<MediaSettings>;
  update(patch: Partial<MediaSettings>): Promise<MediaSettings>;
  hasKey(): Promise<boolean>;
  key(): Promise<Secret<string> | null>;
  setKey(value: string | null): Promise<void>;
  /** Synchronous: enabled and a key is present, from the last snapshot. */
  toolsEnabled(): boolean;
  usageToday(): Promise<MediaUsage>;
  addUsage(delta: { usd: number; images?: number; videos?: number }): Promise<void>;
}

export type ImageRequest = {
  prompt: string;
  n: number;
  model?: string;
  referenceImages: string[];
  aspectRatio?: string;
  resolution?: string;
  size?: string;
  background?: string;
  quality?: string;
  outputFormat?: string;
  seed?: number;
  purpose?: string;
  parentReviewId?: string;
  parentItems?: string[];
};
export type VideoRequest = {
  prompt: string;
  model?: string;
  durationSeconds?: number;
  firstFrame?: string;
  lastFrame?: string;
  referenceImages: string[];
  aspectRatio?: string;
  resolution?: string;
  generateAudio: boolean;
  seed?: number;
  purpose?: string;
  parentReviewId?: string;
  parentItems?: string[];
  notify: boolean;
};

export interface GenerationPort {
  startImage(caller: LocalCaller, request: ImageRequest): Promise<Result<MediaJob, MediaError>>;
  startVideo(caller: LocalCaller, request: VideoRequest): Promise<Result<MediaJob, MediaError>>;
  /** The job now, or once it stops running, whichever comes first within waitMs. */
  job(caller: LocalCaller, jobId: string, waitMs: number): Promise<Result<MediaJob, MediaError>>;
  cancel(caller: LocalCaller, jobId: string): Promise<Result<MediaJob, MediaError>>;
  listModels(
    kind: MediaKind,
    options?: { refresh?: boolean }
  ): Promise<Result<MediaModel[], MediaError>>;
}

export interface MediaStorePort {
  ensureMediaDir(workspacePath: string): Promise<Result<string, MediaError>>;
  readGeneration(workspacePath: string, genId: string): Promise<GenerationRecord | null>;
  /** The generation and output a stored path came from, when it is one. */
  generationForPath(
    workspacePath: string,
    stored: string
  ): Promise<{ record: GenerationRecord; index: number } | null>;
  readReview(workspacePath: string, reviewId: string): Promise<ReviewRecord | null>;
  writeReview(workspacePath: string, review: ReviewRecord): Promise<Result<void, MediaError>>;
  listReviews(workspacePath: string): Promise<ReviewRecord[]>;
  /** Stores a pinned view's PNG under `.maestro/media/views/<reviewId>/`; its stored path. */
  writeViewSnapshot(
    workspacePath: string,
    reviewId: string,
    itemId: string,
    bytes: Uint8Array
  ): Promise<Result<string, MediaError>>;
}

export interface FrameExtractorPort {
  extract(input: {
    videoPath: string;
    outDir: string;
    options: FrameExtractionOptions;
    signal?: AbortSignal;
  }): Promise<Result<FrameExtractionResult, MediaError>>;
  engine(): Promise<'chromium' | 'ffmpeg' | 'none'>;
}

/** Sends a message for the brain window to type into an agent. Resolves when reported back. */
export interface NoticePort {
  send(notice: {
    conversationId: string;
    projectId: string;
    taskId: string;
    kind: 'feedback' | 'job';
    text: string;
  }): Promise<{ delivered: boolean; detail?: string }>;
}
