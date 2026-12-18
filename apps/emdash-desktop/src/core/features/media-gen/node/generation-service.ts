import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { err, ok, type Result, type Secret } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import { mimeTypeOfPath, newGenerationId } from '../api/media-paths';
import {
  DEFAULT_FRAME_OPTIONS,
  type FrameExtractionResult,
  type GenerationFallback,
  type GenerationRecord,
  type GenerationRequest,
  type MediaError,
  type MediaJob,
  type MediaKind,
  type MediaModel,
  type MediaSettings,
} from '../api/types';
import { absoluteOf, mediaDirOf, type MediaStore } from './media-store';
import { wasNotBilled } from './openrouter/media-client';
import type {
  OpenRouterImageBody,
  OpenRouterMediaClient,
  OpenRouterVideoBody,
  ImageReference,
  FrameImage,
} from './openrouter/media-client';
import { estimateVideoCostUsd, formatUsd, type VideoPricing } from './openrouter/model-mapping';
import type {
  FrameExtractorPort,
  GenerationPort,
  ImageRequest,
  LocalCaller,
  MediaAccessPort,
  MediaSettingsPort,
  NoticePort,
  VideoRequest,
} from './ports';

/**
 * Runs image and video generations for agents: checks the request, the key and today's spend,
 * calls OpenRouter, writes the files and `generation.json` into the workspace's media folder, and
 * keeps the job so a later `job()` call can wait on it. The record on disk is the durable copy; a
 * video that was still rendering when the app quit resumes polling the next time it is asked for.
 *
 * Risky: this spends the developer's money. Every start checks the daily limit, the per-call caps
 * and (for video) the estimated price first.
 */

export const IMAGE_CONCURRENCY = 4;
export const MAX_REFERENCE_BYTES = 10 * 1024 * 1024;
/** OpenRouter's cap on `input_references`. */
export const MAX_REFERENCES = 16;
export const FIRST_POLL_MS = 10_000;
export const POLL_INTERVAL_MS = 10_000;
export const GIVE_UP_MS = 20 * 60_000;
export const MODEL_CACHE_MS = 10 * 60_000;
/** Polls in a row that may fail in passing before the job is given up. */
const MAX_POLL_FAILURES = 6;
/** How long `cancel` waits for in-flight work to settle before it answers. */
const CANCEL_SETTLE_MS = 2_000;
/** Finished jobs kept in memory (their frames are not in the record). */
const MAX_FINISHED_JOBS = 200;

const NO_KEY =
  "No OpenRouter API key is set. Ask the developer to add one in Maestro's Settings > Media generation.";
const IMAGE_OUTPUT_FORMATS = new Set(['png', 'jpeg', 'webp', 'gif']);
/**
 * Failures of the default image model that another model may get past. Only ever one answered
 * with an HTTP error status (`wasNotBilled`): never a timeout, dropped connection or unreadable
 * success (those may have been billed), and never a key, credit, budget or cancel failure.
 */
const FALLBACK_CODES: ReadonlySet<MediaError['code']> = new Set([
  'provider-error',
  'rate-limited',
  'invalid-request',
]);

/** What the service needs of the store: the port plus the writes only generation makes. */
export type GenerationStore = Pick<
  MediaStore,
  | 'ensureMediaDir'
  | 'readGeneration'
  | 'writeGeneration'
  | 'writeOutput'
  | 'newGenerationDir'
  | 'generationDir'
>;

export type GenerationServiceDeps = {
  readonly client: OpenRouterMediaClient;
  readonly settings: MediaSettingsPort;
  readonly access: MediaAccessPort;
  readonly store: GenerationStore;
  readonly frames: () => FrameExtractorPort | undefined;
  readonly notices: () => NoticePort | undefined;
  readonly formatJobNotice: (job: MediaJob) => string;
  readonly logger: Logger;
  readonly now?: () => Date;
  /**
   * The wait between video polls: resolves after `ms`, or early (without rejecting) when `signal`
   * aborts. `job()` and `cancel()` waits always use a real timer.
   */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Six hex digits for ids; injected in tests. */
  readonly randomHex?: () => string;
};

type JobState = {
  readonly id: string;
  readonly kind: MediaKind;
  readonly workspaceId: string;
  readonly workspacePath: string;
  readonly controller: AbortController;
  readonly notify: boolean;
  record: GenerationRecord;
  running: boolean;
  done: Promise<void>;
  waiters: number;
  progress: number | null;
  statusDetail: string | null;
  estimatedCostUsd: number | null;
  /** Estimated spend not yet counted in today's usage; counted in budget checks while running. */
  reservedUsd: number;
  frames: FrameExtractionResult | null;
  framesError: string | null;
};

type ModelCache = {
  readonly at: number;
  readonly models: MediaModel[];
  readonly pricing?: ReadonlyMap<string, VideoPricing>;
  readonly perImageUsd?: ReadonlyMap<string, number>;
};

type Encoded = { readonly stored: string; readonly dataUrl: string };

function fail(code: MediaError['code'], message: string): Result<never, MediaError> {
  return err({ code, message });
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

const IMAGE_EXTENSION_BY_TYPE: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

/** The file extension of a generated image: from its media type, else its first bytes. */
export function imageExtension(mediaType: string | null, bytes: Uint8Array): string {
  const byType = mediaType ? IMAGE_EXTENSION_BY_TYPE[mediaType.toLowerCase()] : undefined;
  if (byType) return byType;
  const head = Buffer.from(bytes.subarray(0, 12));
  if (head.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return 'png';
  if (head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'jpg';
  if (head.subarray(0, 4).toString('latin1') === 'GIF8') return 'gif';
  if (
    head.subarray(0, 4).toString('latin1') === 'RIFF' &&
    head.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'webp';
  }
  return 'png';
}

/** The file extension of a generated video: from its media type, else its first bytes. */
export function videoExtension(mediaType: string | null, bytes: Uint8Array): string {
  const type = mediaType?.toLowerCase();
  if (type === 'video/mp4') return 'mp4';
  if (type === 'video/webm') return 'webm';
  if (type === 'video/quicktime') return 'mov';
  const head = Buffer.from(bytes.subarray(0, 12));
  if (head.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'webm';
  if (head.subarray(4, 12).toString('latin1') === 'ftypqt  ') return 'mov';
  return 'mp4';
}

/** Runs `work` over `items` with at most `limit` at a time. */
async function inPool<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next] as T;
      next += 1;
      await work(item);
    }
  });
  await Promise.all(workers);
}

export class GenerationService implements GenerationPort {
  private readonly jobs = new Map<string, JobState>();
  private readonly modelCache = new Map<MediaKind, ModelCache>();
  private readonly now: () => Date;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly randomHex: () => string;
  private readonly log: Logger;

  constructor(private readonly deps: GenerationServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.sleep = deps.sleep ?? defaultSleep;
    this.randomHex = deps.randomHex ?? (() => randomBytes(3).toString('hex'));
    this.log = deps.logger;
  }

  // ---------------------------------------------------------------------------------------------
  // Images

  async startImage(
    caller: LocalCaller,
    request: ImageRequest
  ): Promise<Result<MediaJob, MediaError>> {
    const prompt = request.prompt.trim();
    if (!prompt)
      return fail('invalid-request', 'The prompt is empty. Describe the image to generate.');
    const settings = await this.deps.settings.read();
    if (!settings.enabled) return this.disabled();
    if (!Number.isInteger(request.n) || request.n < 1 || request.n > settings.maxImagesPerCall) {
      return fail(
        'invalid-request',
        `n must be a whole number from 1 to ${settings.maxImagesPerCall}; Maestro allows at most ${settings.maxImagesPerCall} images per call (Settings > Media generation).`
      );
    }
    if (request.outputFormat && !IMAGE_OUTPUT_FORMATS.has(request.outputFormat)) {
      return fail(
        'invalid-request',
        `Maestro saves png, jpeg, webp or gif images; "${request.outputFormat}" is not one of them.`
      );
    }
    if (request.referenceImages.length > MAX_REFERENCES) {
      return fail('invalid-request', `Pass at most ${MAX_REFERENCES} reference images.`);
    }
    const named = request.model?.trim() ?? '';
    const defaultModel = named || settings.defaultImageModel.trim();
    if (!defaultModel) return this.noModel('image');
    const key = await this.deps.settings.key();
    if (!key) return fail('no-key', NO_KEY);
    const usedUp = await this.checkBudget(settings, null);
    if (!usedUp.success) return usedUp;
    // The catalog (fast, cached, skipped when it cannot be read) names the models OpenRouter has
    // and the per-image price of those priced per image.
    const catalog = await this.loadModels('image', false);
    const listed = catalog.success ? catalog.data.models : [];
    const has = (id: string) => listed.length === 0 || listed.some((item) => item.id === id);
    // The fallback is only for the default: a model the agent named is used or refused as named.
    const fallbackModel = named ? '' : settings.fallbackImageModel.trim();
    const canFallBack = fallbackModel !== '' && fallbackModel !== defaultModel;
    let model = defaultModel;
    let fallback: GenerationFallback | undefined;
    if (!has(defaultModel)) {
      // A default that OpenRouter no longer lists goes straight to the fallback.
      if (!canFallBack || !has(fallbackModel)) return this.unknownModel('image', defaultModel);
      fallback = {
        from: defaultModel,
        model: fallbackModel,
        reason: `${defaultModel} is not in OpenRouter's image model list.`,
      };
      model = fallbackModel;
    }
    const perImage = this.perImageUsd(model);
    const estimate = perImage === null ? null : perImage * request.n;
    const budget = await this.checkBudget(settings, estimate);
    if (!budget.success) return budget;

    const references = await this.encodeAll(caller, request.referenceImages);
    if (!references.success) return references;

    const genRequest: GenerationRequest = {
      prompt,
      model: defaultModel,
      n: request.n,
      references: references.data.map((item) => item.stored),
      ...defined({
        purpose: request.purpose,
        aspectRatio: request.aspectRatio,
        resolution: request.resolution,
        size: request.size,
        seed: request.seed,
        quality: request.quality,
        background: request.background,
        outputFormat: request.outputFormat,
        parentReviewId: request.parentReviewId,
        parentItems: request.parentItems,
      }),
    };
    const created = await this.createJob(caller, 'image', genRequest, false, estimate);
    if (!created.success) return created;
    const state = created.data;
    if (fallback) {
      state.record = { ...state.record, fallback };
      await this.persist(state);
    }
    const base: OpenRouterImageBody = {
      model,
      prompt,
      n: 1,
      ...defined({
        aspect_ratio: request.aspectRatio,
        resolution: request.resolution,
        size: request.size,
        quality: request.quality,
        background: request.background,
        output_format: request.outputFormat,
      }),
      ...(references.data.length > 0
        ? { input_references: references.data.map((item) => imageReference(item.dataUrl)) }
        : {}),
    };
    const retryWith = !fallback && canFallBack ? fallbackModel : null;
    this.launch(state, () => this.runImages(state, key, base, request.n, request.seed, retryWith));
    this.log.info('Media image job started', { id: state.id, model, n: request.n });
    return ok(this.snapshot(state));
  }

  /**
   * Makes the images with `base.model`; with `fallbackModel`, the outputs that failed in a way
   * another model could fix are tried once more with it.
   */
  private async runImages(
    state: JobState,
    key: Secret<string>,
    base: OpenRouterImageBody,
    count: number,
    seed: number | undefined,
    fallbackModel: string | null
  ): Promise<void> {
    const costs: number[] = [];
    const indexes = Array.from({ length: count }, (_, i) => i + 1);
    const failures = await this.imagePass(state, key, base, indexes, seed, costs);
    if (state.record.status !== 'running') return;

    const retry = [...failures].filter(
      ([, error]) => FALLBACK_CODES.has(error.code) && wasNotBilled(error)
    );
    const firstFailure = retry[0]?.[1];
    if (fallbackModel && firstFailure) {
      const perImage = this.perImageUsd(fallbackModel);
      const estimate = perImage === null ? null : perImage * retry.length;
      const budget = await this.checkBudget(await this.deps.settings.read(), estimate);
      if (budget.success) {
        state.reservedUsd += estimate ?? 0;
        state.record = {
          ...state.record,
          fallback: {
            from: base.model,
            model: fallbackModel,
            reason: `${base.model} failed: ${firstFailure.message}`,
          },
        };
        state.statusDetail = `retrying with fallback model ${fallbackModel}`;
        await this.persist(state);
        this.log.info('Media image job falling back', {
          id: state.id,
          from: base.model,
          to: fallbackModel,
          code: firstFailure.code,
          outputs: retry.length,
        });
        await this.imagePass(
          state,
          key,
          { ...base, model: fallbackModel },
          retry.map(([index]) => index),
          seed,
          costs
        );
        if (state.record.status !== 'running') return;
      }
    }

    const succeeded = state.record.outputs.some((output) => output.status === 'ok');
    let error: string | undefined;
    if (!succeeded) {
      const last = state.record.outputs.find((output) => output.error)?.error;
      const used = state.record.fallback;
      error =
        used && used.from !== used.model && last
          ? `${used.reason} The fallback model ${used.model} also failed: ${last}`
          : (last ?? 'No image was generated.');
    }
    await this.finish(state, succeeded ? 'completed' : 'failed', error);
  }

  /** One request per index with `body.model`; returns the failures by index. */
  private async imagePass(
    state: JobState,
    key: Secret<string>,
    body: OpenRouterImageBody,
    indexes: readonly number[],
    seed: number | undefined,
    costs: number[]
  ): Promise<Map<number, MediaError>> {
    const signal = state.controller.signal;
    const failures = new Map<number, MediaError>();
    const perImage = this.perImageUsd(body.model);
    await inPool(indexes, IMAGE_CONCURRENCY, async (index) => {
      if (signal.aborted) return;
      const outputSeed = seed === undefined ? undefined : seed + index - 1;
      const request = outputSeed === undefined ? body : { ...body, seed: outputSeed };
      const result = await this.deps.client.generateImage(key, request, { signal });
      // The reservation for this image ends either way; a success is counted even when it
      // raced a cancel, because OpenRouter billed it.
      state.reservedUsd = Math.max(0, state.reservedUsd - (perImage ?? 0));
      if (result.success) {
        if (result.data.costUsd !== null) costs.push(result.data.costUsd);
        await this.countUsage({ usd: result.data.costUsd ?? perImage ?? 0, images: 1 });
      }
      if (signal.aborted && state.record.status !== 'running') return;
      const tried = { model: body.model, ...defined({ seed: outputSeed }) };
      if (!result.success) {
        failures.set(index, result.error);
        this.addOutput(state, { index, status: 'failed', error: result.error.message, ...tried });
        await this.persist(state);
        return;
      }
      const image = result.data.images[0];
      if (!image) return;
      const fileName = `${state.id}-${index}.${imageExtension(image.mediaType, image.bytes)}`;
      const written = await this.deps.store.writeOutput(
        state.workspacePath,
        state.id,
        fileName,
        image.bytes
      );
      if (!written.success) failures.set(index, written.error);
      this.addOutput(
        state,
        written.success
          ? {
              index,
              status: 'ok',
              path: written.data.stored,
              bytes: image.bytes.byteLength,
              ...tried,
              ...defined({ mediaType: image.mediaType ?? undefined }),
            }
          : { index, status: 'failed', error: written.error.message, ...tried }
      );
      state.record = {
        ...state.record,
        costUsd: costs.length > 0 ? sum(costs) : state.record.costUsd,
      };
      await this.persist(state);
    });
    return failures;
  }

  // ---------------------------------------------------------------------------------------------
  // Videos

  async startVideo(
    caller: LocalCaller,
    request: VideoRequest
  ): Promise<Result<MediaJob, MediaError>> {
    const prompt = request.prompt.trim();
    if (!prompt)
      return fail('invalid-request', 'The prompt is empty. Describe the video to generate.');
    const settings = await this.deps.settings.read();
    if (!settings.enabled) return this.disabled();
    if (
      request.durationSeconds !== undefined &&
      (!Number.isInteger(request.durationSeconds) ||
        request.durationSeconds < 1 ||
        request.durationSeconds > settings.maxVideoSeconds)
    ) {
      return fail(
        'invalid-request',
        `duration_seconds must be a whole number from 1 to ${settings.maxVideoSeconds}; Maestro allows videos up to ${settings.maxVideoSeconds} s (Settings > Media generation).`
      );
    }
    if (request.referenceImages.length > MAX_REFERENCES) {
      return fail('invalid-request', `Pass at most ${MAX_REFERENCES} reference images.`);
    }
    const model = request.model?.trim() || settings.defaultVideoModel.trim();
    if (!model) return this.noModel('video');
    const key = await this.deps.settings.key();
    if (!key) return fail('no-key', NO_KEY);
    const usage = await this.checkBudget(settings, null);
    if (!usage.success) return usage;

    // The catalog tells the durations a model takes and what a second costs. When it cannot be
    // read the job still runs, without a price estimate.
    const catalog = await this.loadModels('video', false);
    let info: MediaModel | undefined;
    let pricing: VideoPricing | undefined;
    if (catalog.success) {
      info = catalog.data.models.find((item) => item.id === model);
      if (!info) return this.unknownModel('video', model);
      pricing = catalog.data.pricing?.get(model);
    } else {
      this.log.warn('Media video catalog unavailable; no cost estimate', {
        code: catalog.error.code,
      });
    }

    let duration = request.durationSeconds;
    if (info && info.durations.length > 0) {
      if (duration === undefined) {
        duration = [...info.durations].reverse().find((value) => value <= settings.maxVideoSeconds);
        if (duration === undefined) {
          return fail(
            'invalid-request',
            `${model} makes videos of ${info.durations.join(', ')} s, all longer than Maestro's limit of ${settings.maxVideoSeconds} s (Settings > Media generation).`
          );
        }
      } else if (!info.durations.includes(duration)) {
        return fail(
          'invalid-request',
          `${model} makes videos of ${info.durations.join(', ')} s; ${duration} s is not one of them.`
        );
      }
    }
    if (request.generateAudio && info && !info.audio) {
      return fail(
        'invalid-request',
        `${model} does not generate audio; pass generate_audio false.`
      );
    }
    const audio = info ? info.audio && request.generateAudio : request.generateAudio;

    const estimate = estimateVideoCostUsd(pricing, {
      durationSeconds: duration ?? settings.maxVideoSeconds,
      audio,
      ...defined({ resolution: request.resolution }),
    });
    const affordable = await this.checkBudget(settings, estimate);
    if (!affordable.success) return affordable;

    const first = request.firstFrame ? await this.encode(caller, request.firstFrame) : null;
    if (first && !first.success) return first;
    const last = request.lastFrame ? await this.encode(caller, request.lastFrame) : null;
    if (last && !last.success) return last;
    const references = await this.encodeAll(caller, request.referenceImages);
    if (!references.success) return references;

    const genRequest: GenerationRequest = {
      prompt,
      model,
      n: 1,
      references: references.data.map((item) => item.stored),
      generateAudio: audio,
      ...defined({
        purpose: request.purpose,
        aspectRatio: request.aspectRatio,
        resolution: request.resolution,
        seed: request.seed,
        durationSeconds: duration,
        firstFrame: first?.data.stored,
        lastFrame: last?.data.stored,
        parentReviewId: request.parentReviewId,
        parentItems: request.parentItems,
      }),
    };
    const frameImages: FrameImage[] = [
      ...(first
        ? [{ ...imageReference(first.data.dataUrl), frame_type: 'first_frame' as const }]
        : []),
      ...(last
        ? [{ ...imageReference(last.data.dataUrl), frame_type: 'last_frame' as const }]
        : []),
    ];
    const body: OpenRouterVideoBody = {
      model,
      prompt,
      ...defined({
        duration,
        resolution: request.resolution,
        aspect_ratio: request.aspectRatio,
        seed: request.seed,
        // Sent only to a model that declares audio (or when the catalog could not be read).
        generate_audio: info && !info.audio ? undefined : audio,
      }),
      ...(frameImages.length > 0 ? { frame_images: frameImages } : {}),
      ...(references.data.length > 0
        ? { input_references: references.data.map((item) => imageReference(item.dataUrl)) }
        : {}),
    };
    const created = await this.createJob(caller, 'video', genRequest, request.notify, estimate);
    if (!created.success) return created;
    const state = created.data;
    this.launch(state, () => this.runVideo(state, key, body));
    this.log.info('Media video job started', { id: state.id, model, duration, estimate });
    return ok(this.snapshot(state));
  }

  /** Submits (unless resuming), polls, downloads, then extracts frames. */
  private async runVideo(
    state: JobState,
    key: Secret<string>,
    body: OpenRouterVideoBody | null
  ): Promise<void> {
    const signal = state.controller.signal;
    let firstDelay = FIRST_POLL_MS;
    if (!state.record.remote) {
      if (!body) {
        await this.finish(
          state,
          'failed',
          'Interrupted by a restart before OpenRouter accepted the job.'
        );
        return;
      }
      state.statusDetail = 'submitting';
      const submitted = await this.deps.client.submitVideo(key, body, { signal });
      if (state.record.status !== 'running') return;
      if (!submitted.success) {
        await this.finish(state, 'failed', submitted.error.message);
        return;
      }
      state.record = { ...state.record, remote: submitted.data };
      state.statusDetail = 'pending';
      await this.persist(state);
    } else {
      // Resumed after a restart: look at once.
      firstDelay = 0;
    }
    const remote = state.record.remote;
    if (!remote) return;

    // Give-up time runs from when this run started polling (a resumed job gets the full time),
    // and every run polls at least once before it can give up.
    const pollingSince = this.now().getTime();
    let delay = firstDelay;
    let failures = 0;
    for (;;) {
      if (delay > 0) await this.sleep(delay, signal);
      if (state.record.status !== 'running') return;
      delay = POLL_INTERVAL_MS;
      const polled = await this.deps.client.pollVideo(key, remote.pollingUrl, { signal });
      const status = polled.success ? polled.data : null;
      const ended =
        status !== null && status.status !== 'pending' && status.status !== 'in_progress';
      // Counted before the cancel check: a job that finished as it was cancelled was billed.
      if (status && ended) {
        state.reservedUsd = 0;
        if (status.status === 'completed') {
          await this.countUsage({ usd: status.costUsd ?? state.estimatedCostUsd ?? 0, videos: 1 });
        } else if (status.costUsd) {
          await this.countUsage({ usd: status.costUsd });
        }
      }
      if (state.record.status !== 'running') return;
      if (!polled.success) {
        failures += 1;
        const fatal =
          polled.error.code === 'rejected-key' ||
          polled.error.code === 'no-credits' ||
          polled.error.code === 'invalid-request' ||
          polled.error.message.includes('the key was not sent');
        if (fatal || failures >= MAX_POLL_FAILURES) {
          await this.finish(
            state,
            'failed',
            `Checking on the video job failed: ${polled.error.message}`
          );
          return;
        }
      } else if (status && !ended) {
        failures = 0;
        state.progress = status.progress;
        state.statusDetail = status.statusDetail ?? status.status;
      }
      if (!status || !ended) {
        if (this.now().getTime() - pollingSince > GIVE_UP_MS) {
          await this.finish(
            state,
            'failed',
            'Timed out waiting for OpenRouter after 20 minutes. The provider may still finish and bill the job.'
          );
          return;
        }
        continue;
      }
      state.statusDetail = status.statusDetail ?? status.status;
      state.progress = status.status === 'completed' ? 100 : status.progress;
      if (status.costUsd !== null) state.record = { ...state.record, costUsd: status.costUsd };
      if (status.status !== 'completed') {
        await this.finish(
          state,
          'failed',
          `OpenRouter reported the video job as ${status.status}: ${status.error ?? 'no reason given'}.`
        );
        return;
      }
      await this.downloadVideos(state, key, status.unsignedUrls);
      if (state.record.status !== 'running') return;
      const firstOk = state.record.outputs.find((output) => output.status === 'ok' && output.path);
      if (!firstOk?.path) {
        const reason = state.record.outputs.find((output) => output.error)?.error;
        await this.finish(
          state,
          'failed',
          reason ?? 'OpenRouter finished the job without a video.'
        );
        return;
      }
      state.statusDetail = 'extracting frames';
      await this.extractFrames(state, firstOk.index, absoluteOf(state.workspacePath, firstOk.path));
      if (state.record.status !== 'running') return;
      await this.finish(state, 'completed');
      return;
    }
  }

  private async downloadVideos(state: JobState, key: Secret<string>, urls: readonly string[]) {
    state.statusDetail = 'downloading';
    const signal = state.controller.signal;
    await Promise.all(
      urls.map(async (url, position) => {
        const index = position + 1;
        const downloaded = await this.deps.client.downloadVideo(key, url, { signal });
        if (state.record.status !== 'running') return;
        if (!downloaded.success) {
          this.addOutput(state, { index, status: 'failed', error: downloaded.error.message });
          return;
        }
        const { bytes, mediaType } = downloaded.data;
        const fileName = `${state.id}-${index}.${videoExtension(mediaType, bytes)}`;
        const written = await this.deps.store.writeOutput(
          state.workspacePath,
          state.id,
          fileName,
          bytes
        );
        this.addOutput(
          state,
          written.success
            ? {
                index,
                status: 'ok',
                path: written.data.stored,
                bytes: bytes.byteLength,
                model: state.record.request.model,
                ...defined({ mediaType: mediaType ?? undefined, seed: state.record.request.seed }),
              }
            : { index, status: 'failed', error: written.error.message }
        );
      })
    );
    if (urls.length === 0) {
      this.addOutput(state, {
        index: 1,
        status: 'failed',
        error: 'OpenRouter returned no download URL.',
      });
    }
    await this.persist(state);
  }

  /** Frames for the agent to look at; a failure is kept on the job and never fails it. */
  private async extractFrames(state: JobState, index: number, videoPath: string): Promise<void> {
    const extractor = this.deps.frames();
    if (!extractor) {
      state.framesError = 'Frame extraction is not available in this Maestro build.';
      return;
    }
    const outDir = path.join(
      mediaDirOf(state.workspacePath),
      'frames',
      `${state.id}-${index}-${this.randomHex()}`
    );
    try {
      const result = await extractor.extract({
        videoPath,
        outDir,
        options: DEFAULT_FRAME_OPTIONS,
        signal: state.controller.signal,
      });
      if (result.success) state.frames = result.data;
      else state.framesError = result.error.message;
    } catch {
      state.framesError = 'Frame extraction failed unexpectedly.';
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Jobs

  async job(
    caller: LocalCaller,
    jobId: string,
    waitMs: number
  ): Promise<Result<MediaJob, MediaError>> {
    const found = await this.lookup(caller, jobId);
    if (!found.success) return found;
    const state = found.data;
    if (state.running && waitMs > 0) {
      state.waiters += 1;
      const timer = new AbortController();
      try {
        await Promise.race([state.done, defaultSleep(waitMs, timer.signal)]);
      } finally {
        timer.abort();
        state.waiters -= 1;
      }
    }
    return ok(this.snapshot(state));
  }

  async cancel(caller: LocalCaller, jobId: string): Promise<Result<MediaJob, MediaError>> {
    const found = await this.lookup(caller, jobId);
    if (!found.success) return found;
    const state = found.data;
    if (!state.running || state.record.status !== 'running') return ok(this.snapshot(state));
    const message =
      state.kind === 'video' && state.record.remote
        ? 'Cancelled in Maestro. OpenRouter has no way to cancel a video job, so the provider may still finish and bill it.'
        : 'Cancelled in Maestro.';
    state.record = {
      ...state.record,
      status: 'cancelled',
      completedAt: this.now().toISOString(),
      error: message,
    };
    state.controller.abort();
    await this.persist(state);
    const timer = new AbortController();
    await Promise.race([state.done, defaultSleep(CANCEL_SETTLE_MS, timer.signal)]);
    timer.abort();
    this.log.info('Media job cancelled', { id: state.id });
    return ok(this.snapshot(state));
  }

  async listModels(
    kind: MediaKind,
    options: { refresh?: boolean } = {}
  ): Promise<Result<MediaModel[], MediaError>> {
    const loaded = await this.loadModels(kind, options.refresh === true);
    return loaded.success ? ok(loaded.data.models) : loaded;
  }

  // ---------------------------------------------------------------------------------------------
  // Internals

  private async loadModels(
    kind: MediaKind,
    refresh: boolean
  ): Promise<Result<ModelCache, MediaError>> {
    const cached = this.modelCache.get(kind);
    const nowMs = this.now().getTime();
    if (cached && !refresh && nowMs - cached.at < MODEL_CACHE_MS) return ok(cached);
    // The catalogs are public; the key is sent when there is one. The client gives up after a
    // few seconds without retrying, and a stale list is better than none.
    const key = await this.deps.settings.key();
    let entry: ModelCache;
    if (kind === 'image') {
      const listed = await this.deps.client.listImageModels(key);
      if (!listed.success) return cached ? ok(cached) : listed;
      entry = { at: nowMs, models: listed.data.models, perImageUsd: listed.data.perImageUsd };
    } else {
      const listed = await this.deps.client.listVideoModels(key);
      if (!listed.success) return cached ? ok(cached) : listed;
      entry = { at: nowMs, models: listed.data.models, pricing: listed.data.pricing };
    }
    this.modelCache.set(kind, entry);
    return ok(entry);
  }

  /** The catalog's per-image price of an image model; null when unknown or priced per token. */
  private perImageUsd(model: string): number | null {
    return this.modelCache.get('image')?.perImageUsd?.get(model) ?? null;
  }

  /** Estimated spend of running jobs that today's usage does not count yet. */
  private reservedUsd(): number {
    let total = 0;
    for (const state of this.jobs.values()) if (state.running) total += state.reservedUsd;
    return total;
  }

  private unknownModel(kind: MediaKind, model: string): Result<never, MediaError> {
    return fail(
      'unknown-model',
      `OpenRouter has no ${kind} model "${model}". Call media_list_models with kind "${kind}" to see the choices.`
    );
  }

  private noModel(kind: MediaKind): Result<never, MediaError> {
    return fail(
      'unknown-model',
      `No ${kind} model was given and no default ${kind} model is set. Pass \`model\`, or call media_list_models with kind "${kind}" to see the choices.`
    );
  }

  private disabled(): Result<never, MediaError> {
    return fail(
      'disabled',
      "Media generation is turned off. Ask the developer to turn it on in Maestro's Settings > Media generation."
    );
  }

  /** Refuses when today's limit is used up, or `estimate` would pass it. */
  private async checkBudget(
    settings: MediaSettings,
    estimate: number | null
  ): Promise<Result<void, MediaError>> {
    if (settings.dailyUsd <= 0) return ok(undefined);
    const usage = await this.deps.settings.usageToday();
    const reserved = this.reservedUsd();
    const committed = usage.usd + reserved;
    const limit = formatUsd(settings.dailyUsd);
    const running =
      reserved > 0 ? `, plus about ${formatUsd(reserved)} for jobs still running` : '';
    if (committed >= settings.dailyUsd) {
      return fail(
        'over-budget',
        `Today's media generation limit of ${limit} is used up (${formatUsd(usage.usd)} spent${running}). The developer can raise it in Settings > Media generation.`
      );
    }
    if (estimate !== null && committed + estimate > settings.dailyUsd) {
      return fail(
        'over-budget',
        `This should cost about ${formatUsd(estimate)}, but only ${formatUsd(settings.dailyUsd - committed)} of today's ${limit} limit is left${running}. Ask for fewer, shorter or lower-resolution outputs, or ask the developer to raise the limit in Settings > Media generation.`
      );
    }
    return ok(undefined);
  }

  private async encodeAll(
    caller: LocalCaller,
    paths: readonly string[]
  ): Promise<Result<Encoded[], MediaError>> {
    const encoded: Encoded[] = [];
    for (const file of paths) {
      const one = await this.encode(caller, file);
      if (!one.success) return one;
      encoded.push(one.data);
    }
    return ok(encoded);
  }

  /** An image the agent named, checked by `MediaAccess`, as a data URL. */
  private async encode(caller: LocalCaller, file: string): Promise<Result<Encoded, MediaError>> {
    const located = await this.deps.access.locate(
      { projectId: caller.projectId, workspaceId: caller.workspaceId },
      file,
      ['image']
    );
    if (!located.success) return located;
    if (located.data.size > MAX_REFERENCE_BYTES) {
      return fail(
        'too-large',
        `${path.basename(located.data.path)} is over 10 MB; reference images must be 10 MB or less.`
      );
    }
    const mime = mimeTypeOfPath(located.data.path) ?? 'image/png';
    try {
      const bytes = await readFile(located.data.path);
      return ok({
        stored: located.data.stored,
        dataUrl: `data:${mime};base64,${bytes.toString('base64')}`,
      });
    } catch {
      return fail('unreadable', `${located.data.path} could not be read.`);
    }
  }

  private async createJob(
    caller: LocalCaller,
    kind: MediaKind,
    request: GenerationRequest,
    notify: boolean,
    estimatedCostUsd: number | null
  ): Promise<Result<JobState, MediaError>> {
    let id = newGenerationId(this.now(), this.randomHex());
    for (let tries = 0; tries < 3; tries += 1) {
      const taken =
        this.jobs.has(id) ||
        (await this.deps.store.readGeneration(caller.workspacePath, id)) !== null;
      if (!taken) break;
      id = newGenerationId(this.now(), this.randomHex());
    }
    const dir = await this.deps.store.newGenerationDir(caller.workspacePath, id);
    if (!dir.success) return dir;
    const record: GenerationRecord = {
      schemaVersion: 1,
      id,
      kind,
      status: 'running',
      createdAt: this.now().toISOString(),
      conversationId: caller.conversationId,
      taskId: caller.taskId,
      projectId: caller.projectId,
      request,
      outputs: [],
      costUsd: null,
    };
    const written = await this.deps.store.writeGeneration(caller.workspacePath, record);
    if (!written.success) return written;
    const state = this.newState(caller, record, notify);
    state.estimatedCostUsd = estimatedCostUsd;
    state.reservedUsd = estimatedCostUsd ?? 0;
    return ok(state);
  }

  private newState(
    caller: Pick<LocalCaller, 'workspaceId' | 'workspacePath'>,
    record: GenerationRecord,
    notify: boolean
  ): JobState {
    const state: JobState = {
      id: record.id,
      kind: record.kind,
      workspaceId: caller.workspaceId,
      workspacePath: caller.workspacePath,
      controller: new AbortController(),
      notify,
      record,
      running: record.status === 'running',
      done: Promise.resolve(),
      waiters: 0,
      progress: null,
      statusDetail: null,
      estimatedCostUsd: null,
      reservedUsd: 0,
      frames: null,
      framesError: null,
    };
    this.jobs.set(record.id, state);
    this.prune();
    return state;
  }

  private launch(state: JobState, run: () => Promise<void>): void {
    state.running = true;
    state.done = (async () => {
      try {
        await run();
      } catch (error) {
        this.log.error('Media job failed unexpectedly', {
          id: state.id,
          error: error instanceof Error ? error.name : 'unknown',
        });
        if (state.record.status === 'running') {
          await this.finish(state, 'failed', 'The job failed unexpectedly inside Maestro.');
        }
      } finally {
        state.running = false;
        state.reservedUsd = 0;
        this.notifyIfUnwatched(state);
      }
    })();
  }

  /** A job the caller's workspace owns, from memory or from its record on disk. */
  private async lookup(caller: LocalCaller, jobId: string): Promise<Result<JobState, MediaError>> {
    const id = jobId.trim();
    const missing = fail('unknown-job', `There is no media job "${id}" in this workspace.`);
    const live = this.jobs.get(id);
    if (live) return live.workspaceId === caller.workspaceId ? ok(live) : missing;
    const record = await this.deps.store.readGeneration(caller.workspacePath, id);
    if (!record) return missing;
    // Another call may have restored it while the record was read.
    const raced = this.jobs.get(id);
    if (raced) return raced.workspaceId === caller.workspaceId ? ok(raced) : missing;
    if (record.status !== 'running') return ok(this.newState(caller, record, false));

    if (
      record.kind === 'video' &&
      record.remote &&
      !this.deps.client.isPollingUrlFor(record.remote.jobId, record.remote.pollingUrl)
    ) {
      // The record is a file in the workspace: never send the key where an edited one points.
      const state = this.newState(caller, record, false);
      await this.finish(
        state,
        'failed',
        `The saved polling URL is not OpenRouter's address for video job ${record.remote.jobId}, so Maestro did not resume it and did not send the key.`
      );
      state.running = false;
      return ok(state);
    }
    if (record.kind === 'video' && record.remote) {
      const key = await this.deps.settings.key();
      const state = this.newState(caller, record, false);
      if (!key) {
        state.running = false;
        state.statusDetail = 'Cannot check on the job: no OpenRouter API key is set.';
        // Forget it so a later call, once a key is set, resumes it.
        this.jobs.delete(id);
        return ok(state);
      }
      this.log.info('Media video job resumed', { id });
      this.launch(state, () => this.runVideo(state, key, null));
      return ok(state);
    }
    const state = this.newState(caller, record, false);
    await this.finish(
      state,
      'failed',
      record.kind === 'video'
        ? 'Interrupted by a restart before OpenRouter accepted the job.'
        : 'Interrupted by a restart.'
    );
    state.running = false;
    return ok(state);
  }

  private addOutput(state: JobState, output: GenerationRecord['outputs'][number]): void {
    const outputs = [...state.record.outputs.filter((item) => item.index !== output.index), output];
    outputs.sort((a, b) => a.index - b.index);
    state.record = { ...state.record, outputs };
  }

  private async finish(
    state: JobState,
    status: 'completed' | 'failed',
    error?: string
  ): Promise<void> {
    state.record = {
      ...state.record,
      status,
      completedAt: this.now().toISOString(),
      ...(error ? { error } : {}),
    };
    if (status === 'completed') state.statusDetail = null;
    await this.persist(state);
    this.log.info('Media job finished', { id: state.id, status });
  }

  private async persist(state: JobState): Promise<void> {
    const written = await this.deps.store.writeGeneration(state.workspacePath, state.record);
    if (!written.success) this.log.warn('Media job record not saved', { id: state.id });
  }

  private async countUsage(delta: { usd: number; images?: number; videos?: number }) {
    try {
      await this.deps.settings.addUsage(delta);
    } catch {
      this.log.warn('Media usage not recorded', {});
    }
  }

  /** A video that ends while no `job()` call waits on it tells the agent with a typed message. */
  private notifyIfUnwatched(state: JobState): void {
    if (!state.notify || state.kind !== 'video' || state.waiters > 0) return;
    if (state.record.status === 'cancelled') return;
    const notices = this.deps.notices();
    if (!notices) return;
    const record = state.record;
    let text: string;
    try {
      text = this.deps.formatJobNotice(this.snapshot(state));
    } catch {
      return;
    }
    void notices
      .send({
        conversationId: record.conversationId,
        projectId: record.projectId,
        taskId: record.taskId,
        kind: 'job',
        text,
      })
      .then((result) => {
        if (!result.delivered) this.log.warn('Media job notice not delivered', { id: state.id });
      })
      .catch(() => this.log.warn('Media job notice failed', { id: state.id }));
  }

  private snapshot(state: JobState): MediaJob {
    const record = state.record;
    return {
      record,
      folder: this.deps.store.generationDir(state.workspacePath, record.id),
      outputs: record.outputs
        .filter((output) => output.status === 'ok' && output.path)
        .map((output) => ({
          index: output.index,
          path: absoluteOf(state.workspacePath, output.path as string),
          ...defined({ seed: output.seed }),
        })),
      failed: record.outputs
        .filter((output) => output.status === 'failed')
        .map((output) => ({ index: output.index, error: output.error ?? 'Failed.' })),
      progress: state.progress,
      statusDetail: state.statusDetail,
      estimatedCostUsd: state.estimatedCostUsd,
      frames: state.frames,
      framesError: state.framesError,
    };
  }

  private prune(): void {
    if (this.jobs.size <= MAX_FINISHED_JOBS) return;
    for (const [id, state] of this.jobs) {
      if (this.jobs.size <= MAX_FINISHED_JOBS) break;
      if (!state.running) this.jobs.delete(id);
    }
  }
}

function imageReference(url: string): ImageReference {
  return { type: 'image_url', image_url: { url } };
}

function sum(values: readonly number[]): number {
  return Math.round(values.reduce((total, value) => total + value, 0) * 1_000_000) / 1_000_000;
}

/** The entries whose value is not undefined, so optional fields stay absent. */
function defined<T extends Record<string, unknown>>(values: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [name, value] of Object.entries(values) as [keyof T, T[keyof T]][]) {
    if (value !== undefined) out[name] = value;
  }
  return out;
}
