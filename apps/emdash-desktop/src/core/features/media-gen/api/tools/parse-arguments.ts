/**
 * One parser per media tool. Each turns the raw `tools/call` arguments into a typed value or a
 * sentence the agent can act on, naming the field. Pure: whether a path may be read is decided
 * in the main process.
 *
 * Caps: prompt 8,000 characters (refused when longer, so a prompt is never cut silently); title
 * 80, label 60, caption 500, notes 2,000 and purpose 300 (cut to length); paths 4,096 and no NUL
 * (refused). `wait_seconds` is clamped to 0-50; other numeric ranges are refused.
 */

import { DEFAULT_FRAME_OPTIONS, type FrameExtractionOptions, type MediaKind } from '../types';

export const PROMPT_CHARS = 8_000;
export const TITLE_CHARS = 80;
export const LABEL_CHARS = 60;
export const CAPTION_CHARS = 500;
export const NOTES_CHARS = 2_000;
export const PURPOSE_CHARS = 300;
export const PATH_CHARS = 4_096;
export const WAIT_SECONDS_MAX = 50;
export const REVIEW_ITEMS_MAX = 24;
const SHORT_TEXT_CHARS = 200;
const QUERY_CHARS = 100;

const REVIEW_ID = /^r-\d{8}-[0-9a-f]{6}$/u;
const JOB_ID = /^g-\d{8}-[0-9a-f]{6}$/u;
const ITEM_ID = /^\d{1,3}$/u;
const SIZE = /^\d{2,5}x\d{2,5}$/u;

export type Parsed<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

export type GenerateImageArguments = {
  readonly request: {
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
  readonly waitSeconds: number;
};

export type GenerateVideoArguments = {
  readonly request: {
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
  readonly waitSeconds: number;
};

export type JobArguments = {
  readonly jobId: string;
  readonly waitSeconds: number;
  readonly cancel: boolean;
};

export type ListModelsArguments = {
  readonly kind: MediaKind;
  readonly query?: string;
  readonly limit: number;
};

export type ExtractFramesArguments = {
  readonly path: string;
  readonly options: FrameExtractionOptions;
};

export type PresentReviewArguments = {
  readonly title: string;
  readonly items: { path: string; label?: string; caption?: string }[];
  readonly notes?: string;
  readonly parentReviewId?: string;
};

export type GetFeedbackArguments = {
  readonly reviewId: string;
  readonly waitSeconds: number;
};

/** Thrown inside a parser to stop at the first bad field; never escapes this module. */
class ArgumentError extends Error {}

function fail(message: string): never {
  throw new ArgumentError(message);
}

function run<T>(parse: () => T): Parsed<T> {
  try {
    return { ok: true, value: parse() };
  } catch (error) {
    if (error instanceof ArgumentError) return { ok: false, error: error.message };
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A trimmed string, or undefined when absent or blank. */
function optionalString(args: Record<string, unknown>, field: string): string | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') fail(`${field} must be a string.`);
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** Free text cut to `max` characters. */
function optionalText(
  args: Record<string, unknown>,
  field: string,
  max: number
): string | undefined {
  const value = optionalString(args, field);
  return value === undefined ? undefined : value.slice(0, max);
}

/** A short identifier-like string (model id, aspect ratio): refused when longer than `max`. */
function optionalShort(
  args: Record<string, unknown>,
  field: string,
  max = SHORT_TEXT_CHARS
): string | undefined {
  const value = optionalString(args, field);
  if (value !== undefined && value.length > max) {
    fail(`${field} is too long: at most ${max} characters.`);
  }
  return value;
}

function checkPath(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    fail(`${field} must be a file path: absolute, or relative to your working directory.`);
  }
  const path = value.trim();
  if (path.length > PATH_CHARS || path.includes('\0')) fail(`${field} is not a usable file path.`);
  return path;
}

function optionalPath(args: Record<string, unknown>, field: string): string | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && !value.trim()) return undefined;
  return checkPath(value, field);
}

function pathList(args: Record<string, unknown>, field: string, max: number): string[] {
  const value = args[field];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail(`${field} must be a list of file paths.`);
  if (value.length > max) fail(`${field} takes at most ${max} paths; you passed ${value.length}.`);
  return value.map((entry, index) => checkPath(entry, `${field}[${index}]`));
}

function optionalBoolean(args: Record<string, unknown>, field: string): boolean | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') fail(`${field} must be true or false.`);
  return value;
}

function optionalNumber(
  args: Record<string, unknown>,
  field: string,
  range: { min: number; max: number; integer: boolean }
): number | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${field} must be a number.`);
  if (range.integer && !Number.isInteger(value)) fail(`${field} must be a whole number.`);
  if (value < range.min || value > range.max) {
    fail(`${field} must be between ${range.min} and ${range.max}; you passed ${value}.`);
  }
  return value;
}

function optionalInteger(args: Record<string, unknown>, field: string): number | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    fail(`${field} must be a whole number.`);
  }
  return value;
}

function optionalEnum<T extends string>(
  args: Record<string, unknown>,
  field: string,
  values: readonly T[]
): T | undefined {
  const value = optionalString(args, field);
  if (value === undefined) return undefined;
  if (!(values as readonly string[]).includes(value)) {
    fail(`${field} must be one of ${values.join(', ')}; you passed "${value.slice(0, 40)}".`);
  }
  return value as T;
}

/** `wait_seconds`: whole seconds, clamped to 0-50. */
function waitSeconds(args: Record<string, unknown>, defaultSeconds: number): number {
  const value = args.wait_seconds;
  if (value === undefined || value === null) return defaultSeconds;
  if (typeof value !== 'number' || Number.isNaN(value)) fail('wait_seconds must be a number.');
  return Math.min(WAIT_SECONDS_MAX, Math.max(0, Math.floor(value)));
}

function prompt(args: Record<string, unknown>): string {
  const value = args.prompt;
  if (typeof value !== 'string' || !value.trim()) {
    fail('Pass prompt: a description of what to generate.');
  }
  const trimmed = value.trim();
  if (trimmed.length > PROMPT_CHARS) {
    fail(`prompt is too long: at most ${PROMPT_CHARS} characters; yours has ${trimmed.length}.`);
  }
  return trimmed;
}

function reviewIdValue(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    fail(
      `Pass ${field}: the review_id media_present_review returned, such as "r-20261218-ab12cd".`
    );
  }
  const id = value.trim().toLowerCase();
  if (!REVIEW_ID.test(id)) {
    fail(`${field} "${value.trim().slice(0, 40)}" is not a review id such as "r-20261218-ab12cd".`);
  }
  return id;
}

function optionalReviewId(args: Record<string, unknown>, field: string): string | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && !value.trim()) return undefined;
  return reviewIdValue(value, field);
}

function parentItems(args: Record<string, unknown>): string[] | undefined {
  const value = args.parent_items;
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) fail('parent_items must be a list of item ids such as "1".');
  if (value.length > REVIEW_ITEMS_MAX) {
    fail(`parent_items takes at most ${REVIEW_ITEMS_MAX} item ids.`);
  }
  return value.map((entry, index) => {
    const id = typeof entry === 'number' ? String(entry) : entry;
    if (typeof id !== 'string' || !ITEM_ID.test(id.trim())) {
      fail(`parent_items[${index}] must be an item id such as "1".`);
    }
    return id.trim();
  });
}

function lineage(args: Record<string, unknown>): {
  parentReviewId?: string;
  parentItems?: string[];
} {
  const parentReviewId = optionalReviewId(args, 'parent_review_id');
  const items = parentItems(args);
  if (items && items.length > 0 && !parentReviewId) {
    fail('parent_items needs parent_review_id: the review those items belong to.');
  }
  return {
    ...(parentReviewId ? { parentReviewId } : {}),
    ...(items && items.length > 0 ? { parentItems: items } : {}),
  };
}

export function parseGenerateImageArguments(
  args: Record<string, unknown>
): Parsed<GenerateImageArguments> {
  return run(() => {
    const text = prompt(args);
    const n = optionalNumber(args, 'n', { min: 1, max: 8, integer: true }) ?? 1;
    const size = optionalShort(args, 'size', 20);
    if (size !== undefined && !SIZE.test(size)) {
      fail(`size must be WIDTHxHEIGHT in pixels, such as 1024x768; you passed "${size}".`);
    }
    const model = optionalShort(args, 'model');
    const aspectRatio = optionalShort(args, 'aspect_ratio', 20);
    const resolution = optionalEnum(args, 'resolution', ['1K', '2K', '4K'] as const);
    const background = optionalEnum(args, 'background', ['auto', 'transparent', 'opaque'] as const);
    const quality = optionalEnum(args, 'quality', ['auto', 'low', 'medium', 'high'] as const);
    const outputFormat = optionalEnum(args, 'output_format', ['png', 'jpeg', 'webp'] as const);
    const seed = optionalInteger(args, 'seed');
    const purpose = optionalText(args, 'purpose', PURPOSE_CHARS);
    const referenceImages = pathList(args, 'reference_images', 8);
    return {
      request: {
        prompt: text,
        n,
        referenceImages,
        ...(model ? { model } : {}),
        ...(aspectRatio ? { aspectRatio } : {}),
        ...(resolution ? { resolution } : {}),
        ...(size ? { size } : {}),
        ...(background ? { background } : {}),
        ...(quality ? { quality } : {}),
        ...(outputFormat ? { outputFormat } : {}),
        ...(seed !== undefined ? { seed } : {}),
        ...(purpose ? { purpose } : {}),
        ...lineage(args),
      },
      waitSeconds: waitSeconds(args, 45),
    };
  });
}

export function parseGenerateVideoArguments(
  args: Record<string, unknown>
): Parsed<GenerateVideoArguments> {
  return run(() => {
    const text = prompt(args);
    const durationSeconds = optionalNumber(args, 'duration_seconds', {
      min: 1,
      max: 60,
      integer: true,
    });
    const firstFrame = optionalPath(args, 'first_frame');
    const lastFrame = optionalPath(args, 'last_frame');
    const referenceImages = pathList(args, 'reference_images', 4);
    const aspectRatio = optionalShort(args, 'aspect_ratio', 20);
    const resolution = optionalShort(args, 'resolution', 20);
    const generateAudio = optionalBoolean(args, 'generate_audio') ?? false;
    const seed = optionalInteger(args, 'seed');
    const model = optionalShort(args, 'model');
    const purpose = optionalText(args, 'purpose', PURPOSE_CHARS);
    const notify = optionalBoolean(args, 'notify') ?? false;
    return {
      request: {
        prompt: text,
        referenceImages,
        generateAudio,
        notify,
        ...(model ? { model } : {}),
        ...(durationSeconds !== undefined ? { durationSeconds } : {}),
        ...(firstFrame ? { firstFrame } : {}),
        ...(lastFrame ? { lastFrame } : {}),
        ...(aspectRatio ? { aspectRatio } : {}),
        ...(resolution ? { resolution } : {}),
        ...(seed !== undefined ? { seed } : {}),
        ...(purpose ? { purpose } : {}),
        ...lineage(args),
      },
      waitSeconds: waitSeconds(args, 20),
    };
  });
}

export function parseJobArguments(args: Record<string, unknown>): Parsed<JobArguments> {
  return run(() => {
    const value = args.job_id;
    if (typeof value !== 'string' || !value.trim()) {
      fail(
        'Pass job_id: the job_id a media_generate_* call returned, such as "g-20261218-3fa9c1".'
      );
    }
    const jobId = value.trim().toLowerCase();
    if (!JOB_ID.test(jobId)) {
      fail(`job_id "${value.trim().slice(0, 40)}" is not a job id such as "g-20261218-3fa9c1".`);
    }
    return {
      jobId,
      waitSeconds: waitSeconds(args, 45),
      cancel: optionalBoolean(args, 'cancel') ?? false,
    };
  });
}

export function parseListModelsArguments(
  args: Record<string, unknown>
): Parsed<ListModelsArguments> {
  return run(() => {
    const kind = optionalEnum(args, 'kind', ['image', 'video'] as const);
    if (!kind) fail('Pass kind: "image" or "video".');
    const query = optionalText(args, 'query', QUERY_CHARS);
    const limit = args.limit;
    let count = 15;
    if (limit !== undefined && limit !== null) {
      if (typeof limit !== 'number' || Number.isNaN(limit)) fail('limit must be a number.');
      count = Math.min(40, Math.max(1, Math.floor(limit)));
    }
    return { kind, limit: count, ...(query ? { query } : {}) };
  });
}

export function parseExtractFramesArguments(
  args: Record<string, unknown>
): Parsed<ExtractFramesArguments> {
  return run(() => {
    const path = checkPath(args.path, 'path');
    const fps = optionalNumber(args, 'fps', { min: 0.5, max: 30, integer: false });
    const startSeconds = optionalNumber(args, 'start_seconds', {
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
      integer: false,
    });
    const endSeconds = optionalNumber(args, 'end_seconds', {
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
      integer: false,
    });
    if (startSeconds !== undefined && endSeconds !== undefined && endSeconds <= startSeconds) {
      fail('end_seconds must be later than start_seconds.');
    }
    const maxFrames = optionalNumber(args, 'max_frames', { min: 1, max: 120, integer: true });
    const sheet = optionalBoolean(args, 'sheet');
    const sheetColumns = optionalNumber(args, 'sheet_columns', { min: 2, max: 8, integer: true });
    const individualFrames = optionalBoolean(args, 'individual_frames');
    const frameWidth = optionalNumber(args, 'frame_width', { min: 128, max: 1024, integer: true });
    const options: FrameExtractionOptions = {
      fps: fps ?? DEFAULT_FRAME_OPTIONS.fps,
      maxFrames: maxFrames ?? DEFAULT_FRAME_OPTIONS.maxFrames,
      sheet: sheet ?? DEFAULT_FRAME_OPTIONS.sheet,
      sheetColumns: sheetColumns ?? DEFAULT_FRAME_OPTIONS.sheetColumns,
      individualFrames: individualFrames ?? DEFAULT_FRAME_OPTIONS.individualFrames,
      frameWidth: frameWidth ?? DEFAULT_FRAME_OPTIONS.frameWidth,
      ...(startSeconds !== undefined ? { startSeconds } : {}),
      ...(endSeconds !== undefined ? { endSeconds } : {}),
    };
    if (!options.sheet && !options.individualFrames) {
      fail('With sheet false, pass individual_frames: true, or nothing would be written.');
    }
    return { path, options };
  });
}

export function parsePresentReviewArguments(
  args: Record<string, unknown>
): Parsed<PresentReviewArguments> {
  return run(() => {
    const title = optionalText(args, 'title', TITLE_CHARS);
    if (!title) fail('Pass title: a short name for the board, such as "Logo options".');
    const rawItems = args.items;
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      fail(
        'Pass items: a list of { path, label, caption } for the images, videos and 3D models to show.'
      );
    }
    if (rawItems.length > REVIEW_ITEMS_MAX) {
      fail(`items takes at most ${REVIEW_ITEMS_MAX} entries; you passed ${rawItems.length}.`);
    }
    const items = rawItems.map((raw, index) => {
      const field = `items[${index}]`;
      const entry: Record<string, unknown> =
        typeof raw === 'string'
          ? { path: raw }
          : isRecord(raw)
            ? raw
            : fail(`${field} must be an object with a path.`);
      const path = checkPath(entry.path, `${field}.path`);
      const label = optionalText(entry, 'label', LABEL_CHARS);
      const caption = optionalText(entry, 'caption', CAPTION_CHARS);
      return { path, ...(label ? { label } : {}), ...(caption ? { caption } : {}) };
    });
    const notes = optionalText(args, 'notes', NOTES_CHARS);
    const parentReviewId = optionalReviewId(args, 'parent_review_id');
    return {
      title,
      items,
      ...(notes ? { notes } : {}),
      ...(parentReviewId ? { parentReviewId } : {}),
    };
  });
}

export function parseGetFeedbackArguments(
  args: Record<string, unknown>
): Parsed<GetFeedbackArguments> {
  return run(() => ({
    reviewId: reviewIdValue(args.review_id, 'review_id'),
    waitSeconds: waitSeconds(args, 0),
  }));
}

/** Whether a string has the form of a review id; ids name files, so nothing else is read. */
export function isReviewId(value: string): boolean {
  return REVIEW_ID.test(value);
}

/** Whether a string has the form of a generation job id. */
export function isJobId(value: string): boolean {
  return JOB_ID.test(value);
}
