/**
 * Maps OpenRouter's model catalogs into `MediaModel`, and estimates what a video costs from a
 * model's `pricing_skus`. Pure: every field name OpenRouter uses for models lives here.
 *
 * Sources (read 2026-12-18): `GET /api/v1/images/models` (`data[]` with `id`, `name`,
 * `supported_parameters` keyed by request field), `GET /api/v1/models?output_modalities=image`
 * (`pricing` per model), and `GET /api/v1/videos/models` (`supported_durations`,
 * `supported_resolutions`, `supported_aspect_ratios`, `supported_frame_images`, `generate_audio`,
 * `seed`, `default_resolution`, `pricing_skus`).
 */

import type { MediaModel } from '../../api/types';

/** One per-second price line of a video model. */
export type VideoRate = {
  readonly usdPerSecond: number;
  /** Lower case (`720p`, `4k`); null when the line is not tied to a resolution. */
  readonly resolution: string | null;
  /** True for a with-audio line, false for a without-audio line, null when it does not say. */
  readonly audio: boolean | null;
};

export type VideoPricing = {
  readonly rates: readonly VideoRate[];
  /** Lower case; null when the catalog names none. */
  readonly defaultResolution: string | null;
};

export type MappedVideoModels = {
  readonly models: MediaModel[];
  /** Keyed by model id. Models whose price is not per second of output are absent. */
  readonly pricing: ReadonlyMap<string, VideoPricing>;
};

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function dataArray(raw: unknown): Json[] {
  if (!isObject(raw) || !Array.isArray(raw.data)) return [];
  return raw.data.filter(isObject);
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function numberOf(value: unknown): number | null {
  const parsed = typeof value === 'string' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : null;
}

/** The values of an `enum` capability descriptor, as strings. */
function enumValues(descriptor: unknown): string[] {
  if (!isObject(descriptor) || !Array.isArray(descriptor.values)) return [];
  return descriptor.values
    .filter((item) => typeof item === 'string' || typeof item === 'number')
    .map(String);
}

/** The upper bound of a `range` or `integer` capability descriptor; null when it has none. */
function rangeMax(descriptor: unknown): number | null {
  return isObject(descriptor) ? numberOf(descriptor.max) : null;
}

/** A price in dollars, short: `$0.04`, `$0.0003`. */
export function formatUsd(value: number): string {
  if (value >= 0.1) return `$${value.toFixed(2)}`;
  return `$${Number(value.toPrecision(2))}`;
}

/** A short price note from a `/models` `pricing` object: per image when it is, else per token. */
export function imagePriceNote(pricing: unknown): string {
  if (!isObject(pricing)) return '';
  const perImage = numberOf(pricing.image);
  // `image` is also used for input-image token prices on chat models; a per-image price is a
  // cent or more.
  if (perImage !== null && perImage >= 0.001) return `${formatUsd(perImage)} per image`;
  const perToken = numberOf(pricing.image_output);
  if (perToken !== null && perToken > 0) {
    return `${formatUsd(perToken * 1000)} per 1K output image tokens`;
  }
  return '';
}

/**
 * The image catalog as `MediaModel`s. `prices` is the `pricing` object of each model from the
 * general models list, when it could be fetched.
 */
export function mapImageModels(
  raw: unknown,
  prices: ReadonlyMap<string, unknown> = new Map()
): MediaModel[] {
  const models: MediaModel[] = [];
  for (const entry of dataArray(raw)) {
    const id = typeof entry.id === 'string' ? entry.id : '';
    if (!id) continue;
    const supported = isObject(entry.supported_parameters) ? entry.supported_parameters : {};
    models.push({
      id,
      name: typeof entry.name === 'string' && entry.name ? entry.name : id,
      kind: 'image',
      priceNote: imagePriceNote(prices.get(id)),
      aspectRatios: enumValues(supported.aspect_ratio),
      resolutions: enumValues(supported.resolution),
      durations: [],
      maxReferenceImages: rangeMax(supported.input_references) ?? 0,
      firstFrame: false,
      lastFrame: false,
      audio: false,
      seed: 'seed' in supported,
    });
  }
  return models;
}

/** `pricing` by model id from `GET /models`. */
export function pricingById(raw: unknown): Map<string, unknown> {
  const prices = new Map<string, unknown>();
  for (const entry of dataArray(raw)) {
    if (typeof entry.id === 'string' && entry.pricing !== undefined) {
      prices.set(entry.id, entry.pricing);
    }
  }
  return prices;
}

/** Price lines for something other than seconds of generated output. */
const NOT_OUTPUT = /input|reference|continuation|minimum|long_|image|megapixel|token/u;

/**
 * One `pricing_skus` entry as a per-second rate, or null when it is not one. Known shapes:
 * `duration_seconds[_with_audio|_without_audio][_720p|_4k]` (USD),
 * `video_output_seconds_<res>` (USD), `cents_per_second_output[_<tier>][_<res>]` and
 * `cents_per_video_output_second_<res>` (cents).
 */
export function parseVideoSku(name: string, value: unknown): VideoRate | null {
  const amount = numberOf(value);
  if (amount === null || amount <= 0) return null;
  const key = name.toLowerCase();
  if (NOT_OUTPUT.test(key)) return null;
  let usdPerSecond: number;
  if (/^(duration_seconds|video_output_seconds)/u.test(key)) usdPerSecond = amount;
  else if (/^(cents_per_second_output|cents_per_video_output_second)/u.test(key)) {
    usdPerSecond = amount / 100;
  } else return null;
  const resolution = /(?:^|_)(\d+p|\d+k)(?:_|$)/u.exec(key)?.[1] ?? null;
  const audio = key.includes('without_audio') ? false : key.includes('with_audio') ? true : null;
  return { usdPerSecond, resolution, audio };
}

function videoPricing(entry: Json): VideoPricing | null {
  if (!isObject(entry.pricing_skus)) return null;
  const rates = Object.entries(entry.pricing_skus)
    .map(([name, value]) => parseVideoSku(name, value))
    .filter((rate): rate is VideoRate => rate !== null);
  if (rates.length === 0) return null;
  const defaultResolution =
    typeof entry.default_resolution === 'string' ? entry.default_resolution.toLowerCase() : null;
  return { rates, defaultResolution };
}

function videoPriceNote(pricing: VideoPricing | null): string {
  if (!pricing) return '';
  const values = pricing.rates.map((rate) => rate.usdPerSecond);
  const low = Math.min(...values);
  const high = Math.max(...values);
  return low === high
    ? `${formatUsd(low)} per second`
    : `${formatUsd(low)}-${formatUsd(high)} per second`;
}

/** The descriptor map of the typed `video` output modality, when the catalog sends one. */
function videoOutputParameters(entry: Json): Json {
  const outputs = Array.isArray(entry.output_modalities) ? entry.output_modalities : [];
  const video = outputs.find((item) => isObject(item) && item.type === 'video');
  return isObject(video) && isObject(video.supported_parameters) ? video.supported_parameters : {};
}

/** The video catalog as `MediaModel`s, plus per-second prices for estimates. */
export function mapVideoModels(raw: unknown): MappedVideoModels {
  const models: MediaModel[] = [];
  const pricing = new Map<string, VideoPricing>();
  for (const entry of dataArray(raw)) {
    const id = typeof entry.id === 'string' ? entry.id : '';
    if (!id) continue;
    const frames = strings(entry.supported_frame_images);
    const durations = Array.isArray(entry.supported_durations)
      ? [
          ...new Set(
            entry.supported_durations
              .map(numberOf)
              .filter((value): value is number => value !== null && value > 0)
          ),
        ].sort((a, b) => a - b)
      : [];
    const prices = videoPricing(entry);
    if (prices) pricing.set(id, prices);
    models.push({
      id,
      name: typeof entry.name === 'string' && entry.name ? entry.name : id,
      kind: 'video',
      priceNote: videoPriceNote(prices),
      aspectRatios: strings(entry.supported_aspect_ratios),
      resolutions: strings(entry.supported_resolutions),
      durations,
      // The catalog does not advertise a reference-image count for most video models; 0 means
      // none is advertised, not that references are refused.
      maxReferenceImages: rangeMax(videoOutputParameters(entry).input_references) ?? 0,
      firstFrame: frames.includes('first_frame'),
      lastFrame: frames.includes('last_frame'),
      audio: entry.generate_audio === true,
      seed: entry.seed === true,
    });
  }
  return { models, pricing };
}

/**
 * What a clip should cost, in USD, from the model's per-second rates; null when it cannot be told.
 * Picks the lines that match the resolution (the model's default when none is asked for) and the
 * audio choice, and takes the highest of them, so the estimate errs on the high side.
 */
export function estimateVideoCostUsd(
  pricing: VideoPricing | undefined,
  request: { durationSeconds: number; resolution?: string; audio: boolean }
): number | null {
  if (!pricing || pricing.rates.length === 0 || request.durationSeconds <= 0) return null;
  const byAudio = narrow(
    pricing.rates,
    (rate) => rate.audio === request.audio,
    (rate) => rate.audio === null
  );
  const wanted = (request.resolution ?? pricing.defaultResolution ?? '').toLowerCase();
  const byResolution = wanted
    ? narrow(
        byAudio,
        (rate) => rate.resolution === wanted,
        (rate) => rate.resolution === null
      )
    : narrow(
        byAudio,
        (rate) => rate.resolution === null,
        () => false
      );
  const rate = Math.max(...byResolution.map((line) => line.usdPerSecond));
  return Math.round(rate * request.durationSeconds * 10_000) / 10_000;
}

/** The lines that match, else those that do not say, else all of them. */
function narrow(
  rates: readonly VideoRate[],
  matches: (rate: VideoRate) => boolean,
  silent: (rate: VideoRate) => boolean
): readonly VideoRate[] {
  const exact = rates.filter(matches);
  if (exact.length > 0) return exact;
  const unspecified = rates.filter(silent);
  return unspecified.length > 0 ? unspecified : rates;
}
