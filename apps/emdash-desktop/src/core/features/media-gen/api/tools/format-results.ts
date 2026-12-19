/**
 * Tool result texts for the media tools. Every result is one text block: a sentence the agent
 * reads first, then a JSON object on the following lines. Pure; paths arrive absolute.
 */

import type { ReviewAck } from '../contract';
import { fallbackLine, feedbackTally, roundCoordinate, toBlender } from '../notice-format';
import type {
  FrameExtractionResult,
  MediaJob,
  MediaKind,
  MediaModel,
  ReviewItem,
  ReviewRecord,
  ViewPin,
} from '../types';

/**
 * Item id -> absolute path of the item's file. Also stored snapshot path -> absolute path for the
 * views pinned in the review's feedback (see `itemPaths` in the review service); item ids never
 * contain a slash, so the two cannot collide.
 */
export type ItemPaths = Readonly<Record<string, string>>;

type Vec3 = readonly [number, number, number];

function coordinates(value: Vec3): [number, number, number] {
  return [roundCoordinate(value[0]), roundCoordinate(value[1]), roundCoordinate(value[2])];
}

/** A pinned view for the agent: snapshot, camera in glTF axes, and the same in Blender's. */
function viewJson(view: ViewPin, paths: ItemPaths) {
  return {
    snapshot: paths[view.snapshot] ?? view.snapshot,
    camera: {
      position: coordinates(view.position),
      target: coordinates(view.target),
      fov_deg: roundCoordinate(view.fovDeg),
    },
    blender: {
      location: coordinates(toBlender(view.position)),
      target: coordinates(toBlender(view.target)),
    },
  };
}

/** What the present result says about a 3D model, when it was inspected. */
function modelJson(item: ReviewItem) {
  const info = item.modelInfo;
  if (item.kind !== 'model' || !info) return {};
  return {
    model: {
      format: info.format,
      triangles: info.triangles,
      materials: info.materials,
      textures: info.textures,
      animations: info.animations,
    },
  };
}

function withJson(sentence: string, value: unknown): string {
  return `${sentence}\n${JSON.stringify(value, null, 2)}`;
}

/** Ends a reason with a full stop when it has no closing punctuation. */
function asSentence(text: string): string {
  const trimmed = text.replace(/\s+/gu, ' ').trim();
  if (!trimmed) return trimmed;
  return /[.!?]$/u.test(trimmed) ? trimmed : `${trimmed}.`;
}

function round(value: number, places = 2): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function jobSentence(job: MediaJob): string {
  const { record } = job;
  const name = `The ${record.kind} job ${record.id}`;
  switch (record.status) {
    case 'running': {
      const progress = job.progress === null ? '' : ` (${Math.round(job.progress)}% done)`;
      const detail = job.statusDetail ? `: ${asSentence(job.statusDetail)}` : '.';
      return `${name} is still running${progress}${detail}`;
    }
    case 'completed': {
      const failed = job.failed.length > 0 ? ` ${plural(job.failed.length, 'output')} failed.` : '';
      if (record.kind === 'video') {
        const clip = job.outputs[0]?.path;
        const sheets =
          job.frames && job.frames.sheets.length > 0
            ? ` Contact sheets of its frames: ${job.frames.sheets.map((sheet) => sheet.path).join(', ')}.`
            : job.framesError
              ? ` Maestro could not write contact sheets: ${asSentence(job.framesError)}`
              : '';
        return `${name} completed${clip ? `; the video is ${clip}.` : '.'}${sheets}${failed}`;
      }
      return `${name} completed: ${plural(job.outputs.length, 'file')} saved.${failed}`;
    }
    case 'failed':
      return `${name} failed: ${asSentence(record.error ?? 'OpenRouter gave no reason')}`;
    case 'cancelled':
      return `${name} was cancelled.`;
  }
}

function jobNext(job: MediaJob): string {
  const { record } = job;
  switch (record.status) {
    case 'running':
      return 'Call media_job with this job_id to wait for it.';
    case 'completed':
      if (record.kind === 'image') return 'Read the files to look at them.';
      return job.frames && job.frames.sheets.length > 0
        ? 'Open the video if your file tools can read video; otherwise read the contact sheets to study the motion.'
        : 'Open the video if your file tools can read video; otherwise call media_extract_frames on it to get images you can read.';
    case 'failed':
      return 'Change the request according to the reason, or choose another model with media_list_models, then generate again.';
    case 'cancelled':
      return 'Start a new job if you still need the result.';
  }
}

/** A generation job: media_generate_image, media_generate_video and media_job. */
export function formatJobResult(job: MediaJob): string {
  const { record } = job;
  const frames =
    record.kind === 'video' && job.frames
      ? {
          sheets: job.frames.sheets.map((sheet) => sheet.path),
          frame_count: job.frames.frameCount,
          effective_fps: round(job.frames.effectiveFps),
          duration_seconds: round(job.frames.durationSeconds),
        }
      : null;
  const fallback = fallbackLine(record);
  /** The model of an output, when it differs from the requested one (a fallback made it). */
  const modelOf = (index: number): { model?: string } => {
    const model = record.outputs.find((output) => output.index === index)?.model;
    return model && model !== record.request.model ? { model } : {};
  };
  return withJson(fallback ? `${jobSentence(job)} ${fallback}` : jobSentence(job), {
    job_id: record.id,
    kind: record.kind,
    status: record.status,
    model: record.request.model,
    folder: job.folder,
    // For a video the clip comes first, before the contact sheets under frames.
    outputs: job.outputs.map((output) => ({
      index: output.index,
      path: output.path,
      ...(output.seed !== undefined ? { seed: output.seed } : {}),
      ...modelOf(output.index),
    })),
    failed: job.failed.map((entry) => ({
      index: entry.index,
      error: entry.error,
      ...modelOf(entry.index),
    })),
    ...(record.fallback
      ? {
          fallback: {
            from: record.fallback.from,
            model: record.fallback.model,
            reason: record.fallback.reason,
          },
        }
      : {}),
    cost_usd: record.costUsd ?? job.estimatedCostUsd,
    progress: job.progress,
    ...(job.statusDetail && record.status === 'running' ? { status_detail: job.statusDetail } : {}),
    frames,
    ...(job.framesError ? { frames_error: job.framesError } : {}),
    next: jobNext(job),
  });
}

/**
 * Models matching `query` (id or name, case-insensitive), the default first and the fallback
 * second, at most `limit`.
 */
export function selectModels(
  models: readonly MediaModel[],
  options: { query?: string; limit: number; defaultId: string | null; fallbackId?: string | null }
): MediaModel[] {
  const query = options.query?.trim().toLowerCase();
  const matching = query
    ? models.filter(
        (model) =>
          model.id.toLowerCase().includes(query) || model.name.toLowerCase().includes(query)
      )
    : [...models];
  const rank = (model: MediaModel): number =>
    model.id === options.defaultId ? 0 : model.id === options.fallbackId ? 1 : 2;
  // Array.prototype.sort is stable, so the catalog order holds within each rank.
  return matching
    .sort((left, right) => rank(left) - rank(right))
    .slice(0, Math.max(1, options.limit));
}

/**
 * media_list_models. `defaultId` is the developer's default model and `fallbackId` the image
 * model used when the default fails; each null when none is set.
 */
export function formatModelsResult(input: {
  kind: MediaKind;
  models: readonly MediaModel[];
  total: number;
  defaultId: string | null;
  fallbackId?: string | null;
  query?: string;
}): string {
  const { kind, models, total, defaultId, query } = input;
  const fallbackId = input.fallbackId ?? null;
  const fallbackNote =
    fallbackId && fallbackId !== defaultId
      ? ` When it fails, Maestro uses the fallback ${fallbackId}.`
      : '';
  const scope = query ? ` matching "${query}"` : '';
  const sentence =
    models.length === 0
      ? `OpenRouter lists no ${kind} models${scope}.`
      : `${plural(models.length, `${kind} model`)}${scope}${total > models.length ? ` (of ${total}; raise limit or narrow query for others)` : ''}. ${defaultId ? `The developer's default is ${defaultId}.${fallbackNote}` : `The developer has not chosen a default ${kind} model, so pass model.`}`;
  return withJson(sentence, {
    default: defaultId,
    ...(kind === 'image' ? { fallback: fallbackId } : {}),
    models: models.map((model) => ({
      id: model.id,
      name: model.name,
      ...(model.id === defaultId ? { is_default: true } : {}),
      ...(fallbackId && model.id === fallbackId && model.id !== defaultId
        ? { is_fallback: true }
        : {}),
      price: model.priceNote,
      aspect_ratios: model.aspectRatios,
      resolutions: model.resolutions,
      durations: model.durations,
      max_reference_images: model.maxReferenceImages,
      first_frame: model.firstFrame,
      last_frame: model.lastFrame,
      audio: model.audio,
      seed: model.seed,
    })),
  });
}

/** media_extract_frames. */
export function formatFramesResult(result: FrameExtractionResult): string {
  const parts = [
    `Extracted ${plural(result.frameCount, 'frame')} from the ${round(result.durationSeconds)} s video at ${round(result.effectiveFps)} fps`,
  ];
  if (result.sheets.length > 0)
    parts.push(` into ${plural(result.sheets.length, 'contact sheet')}`);
  if (result.frames.length > 0) {
    parts.push(
      `${result.sheets.length > 0 ? ' and' : ' as'} ${plural(result.frames.length, 'image')}`
    );
  }
  const labels = result.labels
    ? ' Each tile is labelled with its frame number and time.'
    : ' The tiles have no labels: timestamps gives the time of each tile, in order.';
  return withJson(`${parts.join('')}. Read the files to study the motion.${labels}`, {
    folder: result.folder,
    duration_seconds: round(result.durationSeconds, 3),
    width: result.width,
    height: result.height,
    frame_count: result.frameCount,
    effective_fps: round(result.effectiveFps),
    timestamps: result.timestamps.map((time) => round(time, 3)),
    sheets: result.sheets.map((sheet) => ({
      path: sheet.path,
      first_frame: sheet.firstFrame,
      last_frame: sheet.lastFrame,
      columns: sheet.columns,
      rows: sheet.rows,
    })),
    frames: result.frames.map((frame) => ({
      index: frame.index,
      time_seconds: round(frame.timeSeconds, 3),
      path: frame.path,
    })),
    labels: result.labels,
  });
}

/** media_present_review: the window's sentence, then the review's ids. */
export function formatPresentResult(
  review: ReviewRecord,
  ack: ReviewAck,
  paths: ItemPaths
): string {
  return withJson(ack.message, {
    review_id: review.id,
    round: review.round,
    outcome: ack.outcome,
    items: review.items.map((item) => ({
      id: item.id,
      path: paths[item.id] ?? item.path,
      kind: item.kind,
      ...modelJson(item),
    })),
  });
}

/** media_get_feedback: the submitted feedback, or that it has not been sent yet. */
export function formatFeedbackResult(review: ReviewRecord, paths: ItemPaths): string {
  if (review.status !== 'submitted' || !review.feedback) {
    return withJson(
      `The developer has not sent feedback yet. End your turn; it arrives as a message starting with "[Maestro media review ${review.id}".`,
      { review_id: review.id, status: 'pending' }
    );
  }
  const feedback = review.feedback;
  const tally = feedbackTally(review);
  const sentence = `The developer sent feedback on "${review.title}", round ${review.round}: ${tally.liked.length} liked, ${tally.disliked.length} disliked, ${tally.unrated.length} not rated.`;
  return withJson(sentence, {
    review_id: review.id,
    title: review.title,
    round: review.round,
    status: 'submitted',
    overall: feedback.overall,
    items: review.items.map((item) => {
      const entry = feedback.items[item.id];
      return {
        id: item.id,
        ...(item.label ? { label: item.label } : {}),
        path: paths[item.id] ?? item.path,
        verdict: entry?.verdict ?? 'none',
        comment: entry?.comment ?? '',
        ...(entry?.views && entry.views.length > 0
          ? { views: entry.views.map((view) => viewJson(view, paths)) }
          : {}),
        ...(item.generationId
          ? {
              generation: {
                job_id: item.generationId,
                ...(item.prompt !== undefined ? { prompt: item.prompt } : {}),
                ...(item.model !== undefined ? { model: item.model } : {}),
                ...(item.seed !== undefined ? { seed: item.seed } : {}),
              },
            }
          : {}),
      };
    }),
    liked: tally.liked,
    disliked: tally.disliked,
    unrated: tally.unrated,
    next: `Keep what was liked (pass those paths as reference_images, reuse their seeds), change what was disliked, then present the new set with parent_review_id "${review.id}".`,
  });
}
