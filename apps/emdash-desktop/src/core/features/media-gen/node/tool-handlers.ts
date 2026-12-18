import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { Result } from '@emdash/shared';
import { fileNameOf } from '../api/media-paths';
import {
  formatFeedbackResult,
  formatFramesResult,
  formatJobResult,
  formatModelsResult,
  formatPresentResult,
  selectModels,
} from '../api/tools/format-results';
import {
  parseExtractFramesArguments,
  parseGenerateImageArguments,
  parseGenerateVideoArguments,
  parseGetFeedbackArguments,
  parseJobArguments,
  parseListModelsArguments,
  parsePresentReviewArguments,
  type Parsed,
} from '../api/tools/parse-arguments';
import { MEDIA_TOOL_NAMES, type MediaToolName } from '../api/tools/tool-names';
import type { MediaError, MediaJob } from '../api/types';
import type {
  FrameExtractorPort,
  GenerationPort,
  LocalCaller,
  MediaAccessPort,
  MediaCaller,
  MediaSettingsPort,
  MediaStorePort,
} from './ports';
import { itemPaths, type ReviewService } from './review-service';

export type MediaToolResult = { readonly ok: boolean; readonly text: string };

export type MediaToolHandler = (
  caller: MediaCaller,
  args: Record<string, unknown>
) => Promise<MediaToolResult>;

export type MediaToolHandlerDeps = {
  readonly settings: MediaSettingsPort;
  readonly access: MediaAccessPort;
  readonly generation: GenerationPort;
  readonly reviews: Pick<ReviewService, 'present' | 'feedback'>;
  readonly store: MediaStorePort;
  readonly frames: () => FrameExtractorPort | undefined;
  /** Six hex digits for a frames folder name; `randomBytes(3)` by default. */
  readonly randomHex?: () => string;
  /** Milliseconds since the epoch; `Date.now` by default. */
  readonly now?: () => number;
};

/**
 * Every media tool call answers within this long of starting. Codex times a tool call out at 60 s
 * and the plan keeps every call under 50 s; the rest is margin for writing the result.
 */
export const TOOL_DEADLINE_MS = 48_000;

export const MODEL_LIST_TIMEOUT_MESSAGE =
  "OpenRouter's model list didn't answer in time; try again in a moment.";

/** How much of the call's time is left. */
type Deadline = { readonly remaining: () => number };

const TIMED_OUT: unique symbol = Symbol('timed-out');

/** The promise's value, or TIMED_OUT when it has not settled within `ms`. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, ms));
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export const MEDIA_TOOLS_DISABLED_MESSAGE =
  "Media generation is turned off in Maestro or has no OpenRouter API key. Ask the developer to turn it on and add a key in Maestro's Settings > Media generation.";

/**
 * Frame extraction may not hold a tool call past the 50 s every media tool stays under. The
 * extractor queues extractions and allows itself 120 s, so the call gives up first: after 45 s,
 * or sooner when less of the call's time is left.
 */
const EXTRACT_TIMEOUT_MS = 45_000;

function extractionTooSlow(reason: string): string {
  return `Extracting the frames took too long (${reason.replace(/[.\s]+$/u, '')}). Try again with a lower max_frames, or a narrower start_seconds/end_seconds window.`;
}

const FRAMES_UNAVAILABLE =
  'Maestro cannot extract frames right now: its video decoder is not running. Try again in a moment, or ask the developer to watch the clip in a review board.';

function refused(error: MediaError | string): MediaToolResult {
  return { ok: false, text: typeof error === 'string' ? error : error.message };
}

function done(text: string): MediaToolResult {
  return { ok: true, text };
}

/** A frames folder name from the video's file name: safe characters only, short. */
function framesFolderName(videoPath: string, hex: string): string {
  const name = fileNameOf(videoPath);
  const dot = name.lastIndexOf('.');
  const base = (dot > 0 ? name.slice(0, dot) : name)
    .replace(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/^[.-]+/u, '')
    .slice(0, 40);
  return `${base || 'video'}-${hex}`;
}

/**
 * The seven media tool handlers. Each runs as the caller of its session token: the workspace is
 * the caller's, so no argument can reach another agent's files. Every handler checks that the
 * tools are enabled, parses its arguments, then (except media_list_models) requires a local
 * workspace. Expected failures come back as `{ ok: false, text }` with a sentence for the agent.
 */
export function createMediaToolHandlers(
  deps: MediaToolHandlerDeps
): Record<MediaToolName, MediaToolHandler> {
  const randomHex = deps.randomHex ?? (() => randomBytes(3).toString('hex'));
  const now = deps.now ?? (() => Date.now());

  /** Fixed when a handler starts: the call answers by then. */
  function startDeadline(): Deadline {
    const end = now() + TOOL_DEADLINE_MS;
    return { remaining: () => Math.max(0, end - now()) };
  }

  /** How long a call may wait: what the agent asked for, capped by the time left. */
  function waitMs(deadline: Deadline, waitSeconds: number): number {
    return Math.max(0, Math.min(waitSeconds * 1000, deadline.remaining()));
  }

  /** Enabled check, parse, local workspace: the steps every workspace tool shares. */
  function workspaceTool<T>(
    parse: (args: Record<string, unknown>) => Parsed<T>,
    run: (caller: LocalCaller, value: T, deadline: Deadline) => Promise<MediaToolResult>
  ): MediaToolHandler {
    return async (caller, args) => {
      const deadline = startDeadline();
      if (!deps.settings.toolsEnabled()) return refused(MEDIA_TOOLS_DISABLED_MESSAGE);
      const parsed = parse(args);
      if (!parsed.ok) return refused(parsed.error);
      const local = await deps.access.localCaller(caller);
      if (!local.success) return refused(local.error);
      return run(local.data, parsed.value, deadline);
    };
  }

  /**
   * Waits for a just-started job up to `waitSeconds` and the time left; the job as it is when
   * no time is left (still running, with its job_id) or waiting fails.
   */
  async function settle(
    caller: LocalCaller,
    started: Result<MediaJob, MediaError>,
    waitSeconds: number,
    deadline: Deadline
  ): Promise<MediaToolResult> {
    if (!started.success) return refused(started.error);
    let job = started.data;
    const wait = waitMs(deadline, waitSeconds);
    if (job.record.status === 'running' && wait > 0) {
      const waited = await deps.generation.job(caller, job.record.id, wait);
      if (waited.success) job = waited.data;
    }
    return done(formatJobResult(job));
  }

  return {
    [MEDIA_TOOL_NAMES.generateImage]: workspaceTool(
      parseGenerateImageArguments,
      async (caller, value, deadline) =>
        settle(
          caller,
          await deps.generation.startImage(caller, value.request),
          value.waitSeconds,
          deadline
        )
    ),

    [MEDIA_TOOL_NAMES.generateVideo]: workspaceTool(
      parseGenerateVideoArguments,
      async (caller, value, deadline) =>
        settle(
          caller,
          await deps.generation.startVideo(caller, value.request),
          value.waitSeconds,
          deadline
        )
    ),

    [MEDIA_TOOL_NAMES.job]: workspaceTool(parseJobArguments, async (caller, value, deadline) => {
      const result = value.cancel
        ? await deps.generation.cancel(caller, value.jobId)
        : await deps.generation.job(caller, value.jobId, waitMs(deadline, value.waitSeconds));
      return result.success ? done(formatJobResult(result.data)) : refused(result.error);
    }),

    [MEDIA_TOOL_NAMES.listModels]: async (_caller, args) => {
      const deadline = startDeadline();
      if (!deps.settings.toolsEnabled()) return refused(MEDIA_TOOLS_DISABLED_MESSAGE);
      const parsed = parseListModelsArguments(args);
      if (!parsed.ok) return refused(parsed.error);
      const { kind, query, limit } = parsed.value;
      const answered = await within(
        Promise.all([deps.generation.listModels(kind), deps.settings.read()]),
        deadline.remaining()
      );
      if (answered === TIMED_OUT) {
        return refused({ code: 'timeout', message: MODEL_LIST_TIMEOUT_MESSAGE });
      }
      const [models, settings] = answered;
      if (!models.success) return refused(models.error);
      const chosen = kind === 'image' ? settings.defaultImageModel : settings.defaultVideoModel;
      const defaultId = chosen.trim() ? chosen.trim() : null;
      const fallback = kind === 'image' ? settings.fallbackImageModel.trim() : '';
      const fallbackId = fallback ? fallback : null;
      const matching = selectModels(models.data, {
        limit: Number.MAX_SAFE_INTEGER,
        defaultId,
        fallbackId,
        ...(query ? { query } : {}),
      });
      return done(
        formatModelsResult({
          kind,
          models: matching.slice(0, limit),
          total: matching.length,
          defaultId,
          fallbackId,
          ...(query ? { query } : {}),
        })
      );
    },

    [MEDIA_TOOL_NAMES.extractFrames]: workspaceTool(
      parseExtractFramesArguments,
      async (caller, value, deadline) => {
        const extractor = deps.frames();
        if (!extractor) return refused({ code: 'frames-unavailable', message: FRAMES_UNAVAILABLE });
        const ref = { projectId: caller.projectId, workspaceId: caller.workspaceId };
        const video = await deps.access.locate(ref, value.path, ['video']);
        if (!video.success) return refused(video.error);
        const mediaDir = await deps.store.ensureMediaDir(caller.workspacePath);
        if (!mediaDir.success) return refused(mediaDir.error);
        const outDir = path.join(
          mediaDir.data,
          'frames',
          framesFolderName(video.data.path, randomHex())
        );
        // The extractor creates outDir and writes frames.json into it.
        // A plain timer rather than AbortSignal.timeout, so it is cleared once extraction ends.
        const controller = new AbortController();
        const timer = setTimeout(
          () => controller.abort(),
          Math.min(EXTRACT_TIMEOUT_MS, deadline.remaining())
        );
        let result: Awaited<ReturnType<FrameExtractorPort['extract']>>;
        try {
          result = await extractor.extract({
            videoPath: video.data.path,
            outDir,
            options: value.options,
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
        }
        if (result.success) return done(formatFramesResult(result.data));
        if (result.error.code === 'cancelled' || result.error.code === 'timeout') {
          return refused(extractionTooSlow(result.error.message));
        }
        return refused(result.error);
      }
    ),

    [MEDIA_TOOL_NAMES.presentReview]: workspaceTool(
      parsePresentReviewArguments,
      async (caller, value) => {
        const presented = await deps.reviews.present(caller, value);
        if (!presented.success) return refused(presented.error);
        const { review, ack } = presented.data;
        const text = formatPresentResult(review, ack, itemPaths(caller.workspacePath, review));
        // Like show_markdown: a board no window showed is an error result, though it is saved.
        return { ok: ack.outcome !== 'failed', text };
      }
    ),

    [MEDIA_TOOL_NAMES.getFeedback]: workspaceTool(
      parseGetFeedbackArguments,
      async (caller, value, deadline) => {
        const review = await deps.reviews.feedback(
          caller,
          value.reviewId,
          waitMs(deadline, value.waitSeconds)
        );
        if (!review.success) return refused(review.error);
        return done(
          formatFeedbackResult(review.data, itemPaths(caller.workspacePath, review.data))
        );
      }
    ),
  };
}
