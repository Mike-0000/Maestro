/**
 * OpenRouter's Images API (`POST /images`, `GET /images/models`) and Videos API (`POST /videos`,
 * polling, `unsigned_urls` downloads, `GET /videos/models`) for the media tools. Main process
 * only; plain `fetch`; every expected failure is a `Result` error with a sentence an agent can act
 * on.
 *
 * Security-sensitive: this file holds the OpenRouter key on the wire. The key is sent only to the
 * configured base URL and to `https://openrouter.ai` or its subdomains (polling and download URLs
 * come from responses and may be on a regional host); never in a log or an error message; and
 * never along a redirect. Signed `urls` from a poll are ignored, so they are neither stored nor
 * logged.
 */

import { err, ok, type Result, type Secret } from '@emdash/shared';
import {
  MAX_IMAGE_BYTES,
  MAX_VIDEO_BYTES,
  type MediaError,
  type MediaModel,
} from '../../api/types';
import {
  mapImageModels,
  mapVideoModels,
  pricingById,
  type MappedVideoModels,
} from './model-mapping';

const DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1';

export const IMAGE_TIMEOUT_MS = 180_000;
export const VIDEO_SUBMIT_TIMEOUT_MS = 60_000;
export const POLL_TIMEOUT_MS = 30_000;
export const DOWNLOAD_TIMEOUT_MS = 120_000;
/** Catalogs sit on tool paths: a slow one is skipped rather than waited for. */
export const MODELS_TIMEOUT_MS = 8_000;

/** Tries after the first for a rate limit or a passing gateway error. */
const MAX_RETRIES = 2;
const DEFAULT_RETRY_WAIT_MS = 1_000;
const MAX_RETRY_WAIT_MS = 10_000;
/** How much of OpenRouter's reason an error keeps: it lists the values a model accepts. */
const DETAIL_CHARS = 400;
/** Base64 images arrive inside JSON. */
const MAX_IMAGE_RESPONSE_BYTES = 4 * MAX_IMAGE_BYTES;
const MAX_JSON_BYTES = 16 * 1024 * 1024;

export type ImageReference = { type: 'image_url'; image_url: { url: string } };
export type FrameImage = ImageReference & { frame_type: 'first_frame' | 'last_frame' };

/** `POST /images` body, as OpenRouter names the fields. */
export type OpenRouterImageBody = {
  model: string;
  prompt: string;
  n?: number;
  aspect_ratio?: string;
  resolution?: string;
  size?: string;
  quality?: string;
  background?: string;
  output_format?: string;
  seed?: number;
  input_references?: ImageReference[];
};

/** `POST /videos` body, as OpenRouter names the fields. */
export type OpenRouterVideoBody = {
  model: string;
  prompt: string;
  duration?: number;
  resolution?: string;
  aspect_ratio?: string;
  size?: string;
  generate_audio?: boolean;
  seed?: number;
  frame_images?: FrameImage[];
  input_references?: ImageReference[];
};

export type VideoJobStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'expired';

export type OpenRouterVideoStatus = {
  readonly id: string;
  readonly status: VideoJobStatus;
  readonly statusDetail: string | null;
  /** 0-100 while the provider reports it. */
  readonly progress: number | null;
  readonly error: string | null;
  readonly generationId: string | null;
  /** One per output; fetched with the key, so checked again before each download. */
  readonly unsignedUrls: readonly string[];
  readonly costUsd: number | null;
};

export type MappedImageModels = {
  readonly models: MediaModel[];
  /** USD per image, for models the catalog prices per image. */
  readonly perImageUsd: ReadonlyMap<string, number>;
};

/** A per-image price from a `/models` `pricing` object; null when priced per token. */
export function perImagePrice(pricing: unknown): number | null {
  if (typeof pricing !== 'object' || pricing === null) return null;
  const raw = (pricing as Record<string, unknown>).image;
  const value = typeof raw === 'string' ? Number(raw) : raw;
  // `image` also carries input-image token prices on chat models; a per-image price is >= $0.001.
  return typeof value === 'number' && Number.isFinite(value) && value >= 0.001 ? value : null;
}

export type GeneratedImage = { readonly bytes: Uint8Array; readonly mediaType: string | null };

export type RequestOptions = { readonly signal?: AbortSignal; readonly timeoutMs?: number };

export type OpenRouterMediaDeps = {
  /** Injected in tests. */
  readonly fetch?: typeof fetch;
  /** Default `process.env.OPENROUTER_BASE_URL`, else `https://openrouter.ai/api/v1`. */
  readonly baseUrl?: string;
  /** The wait before a retry; injected in tests. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

type Raw = { readonly status: number; readonly headers: Headers; readonly bytes: Uint8Array };
type Call = {
  readonly url: string;
  readonly method: 'GET' | 'POST';
  /** Null for a request that carries no key (catalogs without one, signed storage URLs). */
  readonly key: Secret<string> | null;
  readonly body?: unknown;
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
};

const VIDEO_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'in_progress',
  'completed',
  'failed',
  'cancelled',
  'expired',
]);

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

/** Retry-After (seconds or an HTTP date) in milliseconds, capped; null without one. */
export function retryAfterMs(header: string | null, nowMs = Date.now()): number | null {
  if (!header) return null;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - nowMs;
  if (Number.isNaN(ms)) return null;
  return Math.min(Math.max(ms, 0), MAX_RETRY_WAIT_MS);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    return null;
  }
}

function clip(text: string, chars = DETAIL_CHARS): string {
  const flat = text.replace(/\s+/gu, ' ').trim();
  return flat.length > chars ? `${flat.slice(0, chars - 1)}…` : flat;
}

/** Removes the key from text that came back from the network, in case a server echoed it. */
function scrub(text: string, key: Secret<string> | null): string {
  const value = key?.expose();
  return value ? text.split(value).join('[REDACTED]') : text;
}

/** OpenRouter's `{ error: { message, metadata } }`, when the body is one. */
function upstreamError(bytes: Uint8Array): { message: string | null; reason: string | null } {
  const body = parseJson(bytes);
  const error = isObject(body) && isObject(body.error) ? body.error : null;
  const message = typeof error?.message === 'string' ? error.message : null;
  const metadata = error && isObject(error.metadata) ? error.metadata : null;
  const reason =
    typeof metadata?.reason === 'string'
      ? metadata.reason
      : typeof metadata?.limit_source === 'string'
        ? metadata.limit_source
        : null;
  return { message, reason };
}

/**
 * Errors from an HTTP error status (4xx/5xx), answered before any generation was accepted, so
 * nothing was billed. Kept beside the error object rather than in it, so `MediaError` keeps its
 * public shape.
 */
const unbilledErrors = new WeakSet<MediaError>();

/**
 * Whether `error` came from an HTTP error status, so OpenRouter billed nothing for the request.
 * False for a timeout, a dropped connection, an unreadable success body or a failed download of
 * a returned image: those may have been billed.
 */
export function wasNotBilled(error: MediaError): boolean {
  return unbilledErrors.has(error);
}

/** The error for a response that is not a success; such a response bills nothing. */
export function errorForStatus(raw: Raw, key: Secret<string> | null): MediaError {
  const error = mapStatus(raw, key);
  unbilledErrors.add(error);
  return error;
}

function mapStatus(raw: Raw, key: Secret<string> | null): MediaError {
  const { message, reason } = upstreamError(raw.bytes);
  const detail = message ? clip(scrub(message, key)) : '';
  const because = detail ? `: ${detail}` : '.';
  const status = raw.status;
  if (status === 401) {
    return {
      code: 'rejected-key',
      message:
        'OpenRouter rejected the API key. Ask the developer to check it in Settings > Media generation.',
    };
  }
  if (status === 403 && !reason) {
    return {
      code: 'rejected-key',
      message: `OpenRouter refused the API key (403)${because}`,
    };
  }
  if (status === 402 || status === 403) {
    const why = reason ? ` (${reason})` : '';
    return {
      code: 'no-credits',
      message: `OpenRouter refused for lack of credits or a spending limit${why}${because}`,
    };
  }
  if (status === 429) {
    const wait = retryAfterMs(raw.headers.get('retry-after'));
    const after = wait === null ? '' : ` Try again in ${Math.max(1, Math.ceil(wait / 1000))} s.`;
    return { code: 'rate-limited', message: `OpenRouter is rate limiting requests.${after}` };
  }
  if (status === 400 || status === 413 || status === 422) {
    return { code: 'invalid-request', message: `OpenRouter refused the request${because}` };
  }
  return { code: 'provider-error', message: `OpenRouter failed (HTTP ${status})${because}` };
}

function contentType(headers: Headers): string | null {
  const value = headers.get('content-type');
  const type = value?.split(';')[0]?.trim().toLowerCase();
  return type ? type : null;
}

export class OpenRouterMediaClient {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(deps: OpenRouterMediaDeps = {}) {
    this.fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init));
    this.baseUrl = (deps.baseUrl ?? process.env.OPENROUTER_BASE_URL ?? DEFAULT_BASE_URL).replace(
      /\/+$/u,
      ''
    );
    this.sleep = deps.sleep ?? defaultSleep;
  }

  /**
   * Whether the key may be sent to `url`: the configured base origin, or `https:` on
   * `openrouter.ai` or one of its subdomains (regional hosts such as `eu.openrouter.ai`).
   */
  isKeyHost(url: string): boolean {
    let parsed: URL;
    let base: URL;
    try {
      parsed = new URL(url);
      base = new URL(this.baseUrl);
    } catch {
      return false;
    }
    if (parsed.username || parsed.password) return false;
    if (parsed.origin === base.origin) return true;
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === base.hostname || host === 'openrouter.ai' || host.endsWith('.openrouter.ai');
  }

  /** One image (`n: 1` is the caller's choice; the service fans out). */
  async generateImage(
    key: Secret<string>,
    body: OpenRouterImageBody,
    options: RequestOptions = {}
  ): Promise<
    Result<
      { images: GeneratedImage[]; costUsd: number | null; generationId: string | null },
      MediaError
    >
  > {
    // A 502 means the generation failed and was not billed, but the service records it as a
    // failed output rather than waiting for another full render; only a rate limit or an
    // unavailable gateway is tried again.
    const response = await this.withRetries(
      () =>
        this.call({
          url: `${this.baseUrl}/images`,
          method: 'POST',
          key,
          body,
          maxBytes: MAX_IMAGE_RESPONSE_BYTES,
          timeoutMs: options.timeoutMs ?? IMAGE_TIMEOUT_MS,
          signal: options.signal,
        }),
      new Set([429, 503]),
      options.signal
    );
    if (!response.success) return response;
    const raw = response.data;
    if (raw.status < 200 || raw.status >= 300) return err(errorForStatus(raw, key));
    const parsed = parseJson(raw.bytes);
    const data = isObject(parsed) && Array.isArray(parsed.data) ? parsed.data : null;
    if (!data)
      return fail(
        'provider-error',
        'OpenRouter returned an image response Maestro could not read.'
      );
    const images: GeneratedImage[] = [];
    for (const item of data) {
      if (!isObject(item)) continue;
      const mediaType = typeof item.media_type === 'string' ? item.media_type : null;
      if (typeof item.b64_json === 'string' && item.b64_json.length > 0) {
        const bytes = Buffer.from(item.b64_json, 'base64');
        if (bytes.length > MAX_IMAGE_BYTES) {
          return fail('too-large', 'OpenRouter returned an image larger than 20 MB.');
        }
        if (bytes.length > 0) images.push({ bytes: new Uint8Array(bytes), mediaType });
      } else if (typeof item.url === 'string') {
        const fetched = await this.downloadSigned(item.url, MAX_IMAGE_BYTES, options);
        if (!fetched.success) return fetched;
        images.push({ bytes: fetched.data.bytes, mediaType: mediaType ?? fetched.data.mediaType });
      }
    }
    if (images.length === 0) {
      return fail('provider-error', 'OpenRouter answered without an image.');
    }
    const usage = isObject(parsed) && isObject(parsed.usage) ? parsed.usage : null;
    const cost = typeof usage?.cost === 'number' && Number.isFinite(usage.cost) ? usage.cost : null;
    return ok({ images, costUsd: cost, generationId: raw.headers.get('x-generation-id') });
  }

  async submitVideo(
    key: Secret<string>,
    body: OpenRouterVideoBody,
    options: RequestOptions = {}
  ): Promise<Result<{ jobId: string; pollingUrl: string }, MediaError>> {
    const response = await this.withRetries(
      () =>
        this.call({
          url: `${this.baseUrl}/videos`,
          method: 'POST',
          key,
          body,
          maxBytes: MAX_JSON_BYTES,
          timeoutMs: options.timeoutMs ?? VIDEO_SUBMIT_TIMEOUT_MS,
          signal: options.signal,
        }),
      // Never a 502: a submit is not idempotent and a video costs dollars.
      new Set([429, 503]),
      options.signal
    );
    if (!response.success) return response;
    const raw = response.data;
    if (raw.status < 200 || raw.status >= 300) return err(errorForStatus(raw, key));
    const parsed = parseJson(raw.bytes);
    const jobId = isObject(parsed) && typeof parsed.id === 'string' ? parsed.id : '';
    const pollingUrl =
      isObject(parsed) && typeof parsed.polling_url === 'string' ? parsed.polling_url : '';
    if (!jobId || !pollingUrl) {
      return fail('provider-error', 'OpenRouter accepted the video job but returned no job id.');
    }
    if (!this.isKeyHost(pollingUrl)) return this.foreignUrl();
    return ok({ jobId, pollingUrl });
  }

  async pollVideo(
    key: Secret<string>,
    pollingUrl: string,
    options: RequestOptions = {}
  ): Promise<Result<OpenRouterVideoStatus, MediaError>> {
    if (!this.isKeyHost(pollingUrl)) return this.foreignUrl();
    const response = await this.withRetries(
      () =>
        this.call({
          url: pollingUrl,
          method: 'GET',
          key,
          maxBytes: MAX_JSON_BYTES,
          timeoutMs: options.timeoutMs ?? POLL_TIMEOUT_MS,
          signal: options.signal,
        }),
      new Set([429, 502, 503]),
      options.signal
    );
    if (!response.success) return response;
    const raw = response.data;
    if (raw.status < 200 || raw.status >= 300) return err(errorForStatus(raw, key));
    const parsed = parseJson(raw.bytes);
    if (
      !isObject(parsed) ||
      typeof parsed.status !== 'string' ||
      !VIDEO_STATUSES.has(parsed.status)
    ) {
      return fail('provider-error', 'OpenRouter returned a job status Maestro could not read.');
    }
    const usage = isObject(parsed.usage) ? parsed.usage : null;
    const progress = typeof parsed.progress === 'number' ? parsed.progress : null;
    return ok({
      id: typeof parsed.id === 'string' ? parsed.id : '',
      status: parsed.status as VideoJobStatus,
      statusDetail: typeof parsed.status_detail === 'string' ? parsed.status_detail : null,
      progress: progress === null ? null : Math.min(100, Math.max(0, progress)),
      error: typeof parsed.error === 'string' ? clip(scrub(parsed.error, key)) : null,
      generationId: typeof parsed.generation_id === 'string' ? parsed.generation_id : null,
      unsignedUrls: Array.isArray(parsed.unsigned_urls)
        ? parsed.unsigned_urls.filter((url): url is string => typeof url === 'string')
        : [],
      costUsd: typeof usage?.cost === 'number' && Number.isFinite(usage.cost) ? usage.cost : null,
    });
  }

  /** One `unsigned_urls` entry, fetched with the key. A redirect is followed without it. */
  async downloadVideo(
    key: Secret<string>,
    url: string,
    options: RequestOptions = {}
  ): Promise<Result<{ bytes: Uint8Array; mediaType: string | null }, MediaError>> {
    if (!this.isKeyHost(url)) return this.foreignUrl();
    const response = await this.call({
      url,
      method: 'GET',
      key,
      maxBytes: MAX_VIDEO_BYTES,
      timeoutMs: options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS,
      signal: options.signal,
    });
    if (!response.success) return response;
    const raw = response.data;
    if (raw.status >= 300 && raw.status < 400) {
      const location = raw.headers.get('location');
      const target = location ? safeUrl(location, url) : null;
      if (!target)
        return fail('provider-error', 'OpenRouter redirected the download somewhere unusable.');
      return this.downloadSigned(target, MAX_VIDEO_BYTES, options);
    }
    if (raw.status === 404) {
      return fail(
        'provider-error',
        'OpenRouter says the video is not ready to download yet (404).'
      );
    }
    if (raw.status === 410) {
      return fail(
        'provider-error',
        'OpenRouter no longer has this video; it expired before it was downloaded.'
      );
    }
    if (raw.status < 200 || raw.status >= 300) return err(errorForStatus(raw, key));
    return ok({ bytes: raw.bytes, mediaType: contentType(raw.headers) });
  }

  /**
   * Whether `url` is where the video job `jobId` is polled: `<base>/videos/<jobId>` on the base
   * host or an `openrouter.ai` host the key may go to, with no query or fragment.
   */
  isPollingUrlFor(jobId: string, url: string): boolean {
    if (!jobId || !this.isKeyHost(url)) return false;
    try {
      const parsed = new URL(url);
      const basePath = new URL(this.baseUrl).pathname.replace(/\/+$/u, '');
      return (
        !parsed.search &&
        !parsed.hash &&
        parsed.pathname === `${basePath}/videos/${encodeURIComponent(jobId)}`
      );
    } catch {
      return false;
    }
  }

  /**
   * `GET /images/models`, priced from `GET /models?output_modalities=image` when it answers.
   * `perImageUsd` holds the models priced per image (not per token).
   */
  async listImageModels(
    key: Secret<string> | null,
    options: RequestOptions = {}
  ): Promise<Result<MappedImageModels, MediaError>> {
    const [catalog, prices] = await Promise.all([
      this.getJson(`${this.baseUrl}/images/models`, key, options),
      this.getJson(`${this.baseUrl}/models?output_modalities=image`, key, options),
    ]);
    if (!catalog.success) return catalog;
    const pricing = prices.success ? pricingById(prices.data) : new Map<string, unknown>();
    const perImageUsd = new Map<string, number>();
    for (const [id, entry] of pricing) {
      const price = perImagePrice(entry);
      if (price !== null) perImageUsd.set(id, price);
    }
    return ok({ models: mapImageModels(catalog.data, pricing), perImageUsd });
  }

  async listVideoModels(
    key: Secret<string> | null,
    options: RequestOptions = {}
  ): Promise<Result<MappedVideoModels, MediaError>> {
    const catalog = await this.getJson(`${this.baseUrl}/videos/models`, key, options);
    if (!catalog.success) return catalog;
    return ok(mapVideoModels(catalog.data));
  }

  private async getJson(
    url: string,
    key: Secret<string> | null,
    options: RequestOptions
  ): Promise<Result<unknown, MediaError>> {
    // No retries: a catalog is read on tool paths, and the caller falls back to a cached list.
    const response = await this.call({
      url,
      method: 'GET',
      key,
      maxBytes: MAX_JSON_BYTES,
      timeoutMs: options.timeoutMs ?? MODELS_TIMEOUT_MS,
      signal: options.signal,
    });
    if (!response.success) return response;
    const raw = response.data;
    if (raw.status < 200 || raw.status >= 300) return err(errorForStatus(raw, key));
    const parsed = parseJson(raw.bytes);
    if (parsed === null)
      return fail('provider-error', 'OpenRouter returned a model list Maestro could not read.');
    return ok(parsed);
  }

  /** A signed storage URL: `https:` only, never with the key. */
  private async downloadSigned(
    url: string,
    maxBytes: number,
    options: RequestOptions
  ): Promise<Result<{ bytes: Uint8Array; mediaType: string | null }, MediaError>> {
    if (!safeUrl(url))
      return fail('provider-error', 'OpenRouter returned a download URL that is not https.');
    const response = await this.call(
      {
        url,
        method: 'GET',
        key: null,
        maxBytes,
        timeoutMs: options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS,
        signal: options.signal,
      },
      'follow'
    );
    if (!response.success) return response;
    const raw = response.data;
    if (raw.status < 200 || raw.status >= 300) {
      return fail('provider-error', `Downloading the generated file failed (HTTP ${raw.status}).`);
    }
    return ok({ bytes: raw.bytes, mediaType: contentType(raw.headers) });
  }

  private foreignUrl(): Result<never, MediaError> {
    return fail(
      'provider-error',
      'OpenRouter returned a URL outside openrouter.ai; the key was not sent.'
    );
  }

  /** Runs `attempt` again on a retryable status, after Retry-After (capped at 10 s). */
  private async withRetries(
    attempt: () => Promise<Result<Raw, MediaError>>,
    retryable: ReadonlySet<number>,
    signal: AbortSignal | undefined
  ): Promise<Result<Raw, MediaError>> {
    for (let tries = 0; ; tries += 1) {
      const result = await attempt();
      if (!result.success || !retryable.has(result.data.status) || tries >= MAX_RETRIES) {
        return result;
      }
      await this.sleep(
        retryAfterMs(result.data.headers.get('retry-after')) ?? DEFAULT_RETRY_WAIT_MS,
        signal
      );
      if (signal?.aborted) return fail('cancelled', 'The request was cancelled.');
    }
  }

  /** One HTTP exchange, body included, inside the timeout and the caller's signal. */
  private async call(
    request: Call,
    redirect: 'manual' | 'follow' = 'manual'
  ): Promise<Result<Raw, MediaError>> {
    if (request.signal?.aborted) return fail('cancelled', 'The request was cancelled.');
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), request.timeoutMs);
    const signal = request.signal
      ? AbortSignal.any([request.signal, timeout.signal])
      : timeout.signal;
    const headers: Record<string, string> = { 'X-OpenRouter-Title': 'Chorus' };
    if (request.key) headers.authorization = `Bearer ${request.key.expose()}`;
    if (request.body !== undefined) headers['content-type'] = 'application/json';
    try {
      const response = await this.fetchImpl(request.url, {
        method: request.method,
        headers,
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
        // A redirect from an authenticated request is never followed with the key on it.
        redirect: request.key ? 'manual' : redirect,
        signal,
      });
      const bytes = await readBody(response, request.maxBytes);
      if (bytes === null) {
        return fail('too-large', 'OpenRouter sent more data than Maestro accepts for one file.');
      }
      return ok({ status: response.status, headers: response.headers, bytes });
    } catch {
      if (request.signal?.aborted) return fail('cancelled', 'The request was cancelled.');
      if (timeout.signal.aborted) {
        return fail(
          'timeout',
          `OpenRouter did not answer within ${Math.round(request.timeoutMs / 1000)} s.`
        );
      }
      return fail('unreachable', 'OpenRouter could not be reached. Check the network connection.');
    } finally {
      clearTimeout(timer);
    }
  }
}

/** The body, or null once it passes `maxBytes`. */
async function readBody(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!response.body) return new Uint8Array(await response.arrayBuffer());
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** An absolute `https:` URL without credentials, resolved against `base`; null otherwise. */
function safeUrl(url: string, base?: string): string | null {
  try {
    const parsed = new URL(url, base);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}
