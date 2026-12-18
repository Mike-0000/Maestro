import { secret } from '@emdash/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  MODELS_TIMEOUT_MS,
  OpenRouterMediaClient,
  perImagePrice,
  retryAfterMs,
  wasNotBilled,
} from './media-client';

const KEY_VALUE = 'sk-or-v1-test-key-0123456789';
const KEY = secret(KEY_VALUE, 'openrouter');
const BASE = 'https://openrouter.ai/api/v1';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);

type Seen = { url: string; method: string; headers: Record<string, string>; body: unknown };
type Handler = (seen: Seen, init: RequestInit) => Response | Promise<Response>;

/** A fetch that records every call and answers from `handler`. */
function fakeFetch(handler: Handler) {
  const calls: Seen[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const headers = Object.fromEntries(
      Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [
        k.toLowerCase(),
        v,
      ])
    );
    const seen: Seen = {
      url: String(input),
      method: init.method ?? 'GET',
      headers,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(seen);
    return handler(seen, init);
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function client(handler: Handler, sleep = vi.fn(async () => undefined)) {
  const { fetchImpl, calls } = fakeFetch(handler);
  return {
    client: new OpenRouterMediaClient({ fetch: fetchImpl, baseUrl: BASE, sleep }),
    calls,
    sleep,
  };
}

/** A fetch that never answers until its signal aborts. */
function hang(_seen: Seen, init: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
}

describe('OpenRouterMediaClient.generateImage', () => {
  it('posts the body with the key and title, and decodes the image, cost and id', async () => {
    const { client: c, calls } = client(() =>
      json(
        {
          created: 1,
          data: [{ b64_json: PNG.toString('base64'), media_type: 'image/png' }],
          usage: { cost: 0.039 },
        },
        200,
        { 'x-generation-id': 'gen-1' }
      )
    );
    const result = await c.generateImage(KEY, {
      model: 'google/gemini-2.5-flash-image',
      prompt: 'a red panda',
      n: 1,
      aspect_ratio: '16:9',
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(Buffer.from(result.data.images[0]!.bytes).equals(PNG)).toBe(true);
    expect(result.data.images[0]!.mediaType).toBe('image/png');
    expect(result.data.costUsd).toBe(0.039);
    expect(result.data.generationId).toBe('gen-1');
    expect(calls[0]).toMatchObject({
      url: `${BASE}/images`,
      method: 'POST',
      body: {
        model: 'google/gemini-2.5-flash-image',
        prompt: 'a red panda',
        n: 1,
        aspect_ratio: '16:9',
      },
    });
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${KEY_VALUE}`);
    expect(calls[0]!.headers['x-openrouter-title']).toBe('Chorus');
  });

  it('downloads a signed url output without the key', async () => {
    const { client: c, calls } = client((seen) =>
      seen.url.startsWith('https://storage.example.com/')
        ? new Response(PNG, { headers: { 'content-type': 'image/png' } })
        : json({ data: [{ url: 'https://storage.example.com/v1/a.png' }], usage: { cost: null } })
    );
    const result = await c.generateImage(KEY, { model: 'm', prompt: 'p', n: 1 });
    expect(result.success && result.data.images[0]!.mediaType).toBe('image/png');
    expect(result.success && result.data.costUsd).toBeNull();
    expect(calls[1]!.headers.authorization).toBeUndefined();
  });

  it('refuses a signed url that is not https', async () => {
    const { client: c, calls } = client(() =>
      json({ data: [{ url: 'http://storage.example.com/a.png' }] })
    );
    const result = await c.generateImage(KEY, { model: 'm', prompt: 'p' });
    expect(!result.success && result.error.code).toBe('provider-error');
    expect(calls).toHaveLength(1);
  });

  it('does not retry a failed generation (502)', async () => {
    const { client: c, calls } = client(() =>
      json({ error: { code: 502, message: 'Provider returned error' } }, 502)
    );
    const result = await c.generateImage(KEY, { model: 'm', prompt: 'p' });
    expect(!result.success && result.error).toEqual({
      code: 'provider-error',
      message: 'OpenRouter failed (HTTP 502): Provider returned error',
    });
    expect(calls).toHaveLength(1);
  });
});

describe('error mapping', () => {
  async function errorFor(response: () => Response | Promise<Response>) {
    const { client: c } = client(response);
    const result = await c.generateImage(KEY, { model: 'm', prompt: 'p' });
    if (result.success) throw new Error('expected an error');
    return result.error;
  }

  it('maps 401 and a plain 403 to a rejected key', async () => {
    expect(
      (await errorFor(() => json({ error: { code: 401, message: 'No auth' } }, 401))).code
    ).toBe('rejected-key');
    expect(
      (await errorFor(() => json({ error: { code: 403, message: 'Forbidden' } }, 403))).code
    ).toBe('rejected-key');
  });

  it('maps 402 and a 403 key limit to no credits, with the reason', async () => {
    const credits = await errorFor(() =>
      json(
        {
          error: {
            code: 402,
            message: 'Insufficient credits',
            metadata: { reason: 'weight_exceeds_budget' },
          },
        },
        402
      )
    );
    expect(credits.code).toBe('no-credits');
    expect(credits.message).toContain('weight_exceeds_budget');
    expect(credits.message).toContain('Insufficient credits');
    const keyLimit = await errorFor(() =>
      json(
        {
          error: {
            code: 403,
            message: 'Key limit',
            metadata: { limit_source: 'openrouter_key_limit' },
          },
        },
        403
      )
    );
    expect(keyLimit.code).toBe('no-credits');
    expect(keyLimit.message).toContain('openrouter_key_limit');
  });

  it('retries a rate limit twice after Retry-After, then reports it', async () => {
    const {
      client: c,
      calls,
      sleep,
    } = client(() =>
      json({ error: { code: 429, message: 'Rate limit exceeded' } }, 429, { 'retry-after': '3' })
    );
    const result = await c.generateImage(KEY, { model: 'm', prompt: 'p' });
    expect(calls).toHaveLength(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(3000, undefined);
    expect(!result.success && result.error).toEqual({
      code: 'rate-limited',
      message: 'OpenRouter is rate limiting requests. Try again in 3 s.',
    });
  });

  it('keeps the upstream 400 message, clipped, so the agent can fix its arguments', async () => {
    const short = await errorFor(() =>
      json({ error: { code: 400, message: 'aspect_ratio must be one of 1:1, 16:9' } }, 400)
    );
    expect(short).toEqual({
      code: 'invalid-request',
      message: 'OpenRouter refused the request: aspect_ratio must be one of 1:1, 16:9',
    });
    const long = await errorFor(() => json({ error: { message: 'x'.repeat(1000) } }, 400));
    expect(long.message.length).toBeLessThan(450);
  });

  it('maps a network failure, our timeout and the caller abort', async () => {
    expect(
      (
        await errorFor(() => {
          throw new TypeError('fetch failed');
        })
      ).code
    ).toBe('unreachable');

    const { client: slow } = client(hang);
    const timedOut = await slow.generateImage(KEY, { model: 'm', prompt: 'p' }, { timeoutMs: 20 });
    expect(!timedOut.success && timedOut.error.code).toBe('timeout');

    const controller = new AbortController();
    const pending = slow.generateImage(
      KEY,
      { model: 'm', prompt: 'p' },
      { signal: controller.signal }
    );
    controller.abort();
    const cancelled = await pending;
    expect(!cancelled.success && cancelled.error.code).toBe('cancelled');
  });

  it('never puts the key into an error message', async () => {
    const echoed = await errorFor(() =>
      json({ error: { message: `bad key ${KEY_VALUE} given` } }, 400)
    );
    expect(echoed.message).not.toContain(KEY_VALUE);
    expect(echoed.message).toContain('[REDACTED]');
  });
});

describe('videos', () => {
  const POLLING = 'https://eu.openrouter.ai/api/v1/videos/job-1';

  it('submits, retrying a 503, and returns the job id and polling url', async () => {
    let tries = 0;
    const { client: c, calls } = client(() => {
      tries += 1;
      return tries === 1
        ? json({ error: { message: 'Service unavailable' } }, 503)
        : json({ id: 'job-1', polling_url: POLLING, status: 'pending' }, 202);
    });
    const result = await c.submitVideo(KEY, { model: 'google/veo-3.1', prompt: 'p', duration: 4 });
    expect(result.success && result.data).toEqual({ jobId: 'job-1', pollingUrl: POLLING });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body).toEqual({ model: 'google/veo-3.1', prompt: 'p', duration: 4 });
  });

  it('never retries a submit that got a 502 (a submit is not idempotent)', async () => {
    const { client: c, calls } = client(() => json({ error: { message: 'Bad gateway' } }, 502));
    const result = await c.submitVideo(KEY, { model: 'm', prompt: 'p' });
    expect(!result.success && result.error.code).toBe('provider-error');
    expect(calls).toHaveLength(1);
  });

  it('does not retry a submit that timed out (it may have been billed)', async () => {
    const { client: c, calls } = client(hang);
    const result = await c.submitVideo(KEY, { model: 'm', prompt: 'p' }, { timeoutMs: 20 });
    expect(!result.success && result.error.code).toBe('timeout');
    expect(calls).toHaveLength(1);
  });

  it('refuses a polling url outside openrouter.ai', async () => {
    const { client: c } = client(() =>
      json({ id: 'job-1', polling_url: 'https://evil.example/poll', status: 'pending' }, 202)
    );
    const result = await c.submitVideo(KEY, { model: 'm', prompt: 'p' });
    expect(!result.success && result.error).toEqual({
      code: 'provider-error',
      message: 'OpenRouter returned a URL outside openrouter.ai; the key was not sent.',
    });
  });

  it('polls a regional host and reads the status fields, ignoring signed urls', async () => {
    const { client: c, calls } = client(() =>
      json({
        id: 'job-1',
        polling_url: POLLING,
        status: 'completed',
        generation_id: 'gen-9',
        unsigned_urls: [`${POLLING}/content?index=0`],
        urls: ['https://storage.example.com/signed'],
        usage: { cost: 0.5, is_byok: false },
      })
    );
    const result = await c.pollVideo(KEY, POLLING);
    expect(result.success && result.data).toEqual({
      id: 'job-1',
      status: 'completed',
      statusDetail: null,
      progress: null,
      error: null,
      generationId: 'gen-9',
      unsignedUrls: [`${POLLING}/content?index=0`],
      costUsd: 0.5,
    });
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${KEY_VALUE}`);
    expect(JSON.stringify(result)).not.toContain('storage.example.com');
  });

  it('never sends the key to a polling or download url on another host', async () => {
    const { client: c, calls } = client(() => json({}));
    for (const url of [
      'https://evil.example/api/v1/videos/job-1',
      'https://openrouter.ai.evil.example/x',
      'http://openrouter.ai/api/v1/videos/job-1',
      'https://user:pw@openrouter.ai/api/v1/videos/job-1',
      'not a url',
    ]) {
      const polled = await c.pollVideo(KEY, url);
      expect(!polled.success && polled.error.code).toBe('provider-error');
      const downloaded = await c.downloadVideo(KEY, url);
      expect(!downloaded.success && downloaded.error.code).toBe('provider-error');
    }
    expect(calls).toHaveLength(0);
  });

  it('downloads with the key, and follows a redirect without it', async () => {
    const bytes = Buffer.from('....ftypisom-video');
    const { client: c, calls } = client((seen) => {
      if (seen.url.endsWith('index=0')) {
        return new Response(bytes, { headers: { 'content-type': 'video/mp4' } });
      }
      if (seen.url.endsWith('index=1')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://storage.example.com/v.mp4' },
        });
      }
      return new Response(bytes, { headers: { 'content-type': 'video/mp4; codecs=avc1' } });
    });
    const first = await c.downloadVideo(KEY, `${POLLING}/content?index=0`);
    expect(first.success && first.data.mediaType).toBe('video/mp4');
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${KEY_VALUE}`);
    const second = await c.downloadVideo(KEY, `${POLLING}/content?index=1`);
    expect(second.success && Buffer.from(second.data.bytes).equals(bytes)).toBe(true);
    expect(calls[2]!.url).toBe('https://storage.example.com/v.mp4');
    expect(calls[2]!.headers.authorization).toBeUndefined();
  });

  it('reports a video that is not ready or has expired', async () => {
    const { client: c } = client(
      (seen) => new Response(null, { status: seen.url.endsWith('0') ? 404 : 410 })
    );
    const early = await c.downloadVideo(KEY, `${POLLING}/content?index=0`);
    expect(!early.success && early.error.message).toContain('not ready');
    const late = await c.downloadVideo(KEY, `${POLLING}/content?index=1`);
    expect(!late.success && late.error.message).toContain('expired');
  });

  it('lists video models from the catalog', async () => {
    const { client: c, calls } = client(() =>
      json({
        data: [
          {
            id: 'google/veo-3.1',
            name: 'Google: Veo 3.1',
            supported_durations: [4, 8],
            pricing_skus: { duration_seconds_with_audio: '0.40' },
          },
        ],
      })
    );
    const result = await c.listVideoModels(null);
    expect(result.success && result.data.models[0]?.durations).toEqual([4, 8]);
    expect(result.success && result.data.pricing.get('google/veo-3.1')?.rates).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${BASE}/videos/models`);
    expect(calls[0]!.headers.authorization).toBeUndefined();
  });

  it('lists image models, priced when the models list answers', async () => {
    const { client: c } = client((seen) =>
      seen.url.includes('output_modalities')
        ? json({ error: { message: 'down' } }, 500)
        : json({ data: [{ id: 'a/b', name: 'A B', supported_parameters: {} }] })
    );
    const result = await c.listImageModels(KEY);
    expect(
      result.success && result.data.models.map((model) => [model.id, model.priceNote])
    ).toEqual([['a/b', '']]);
    expect(result.success && result.data.perImageUsd.size).toBe(0);
  });

  it('keeps per-image prices, not per-token ones', async () => {
    const { client: c } = client((seen) =>
      seen.url.includes('output_modalities')
        ? json({
            data: [
              { id: 'a/flat', pricing: { image: '0.04' } },
              { id: 'a/tokens', pricing: { image: '0.0000003', image_output: '0.00003' } },
            ],
          })
        : json({ data: [{ id: 'a/flat' }, { id: 'a/tokens' }] })
    );
    const result = await c.listImageModels(null);
    expect(result.success && [...result.data.perImageUsd]).toEqual([['a/flat', 0.04]]);
    expect(perImagePrice(null)).toBeNull();
  });

  it('reads a catalog once, with a short timeout and no retries', async () => {
    expect(MODELS_TIMEOUT_MS).toBe(8_000);
    const {
      client: c,
      calls,
      sleep,
    } = client(() => json({ error: { message: 'Bad gateway' } }, 502));
    const result = await c.listVideoModels(null);
    expect(!result.success && result.error.code).toBe('provider-error');
    expect(calls).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
    const { client: slow } = client(hang);
    const timedOut = await slow.listVideoModels(null, { timeoutMs: 20 });
    expect(!timedOut.success && timedOut.error.code).toBe('timeout');
  });
});

describe('wasNotBilled', () => {
  it('is true only for an HTTP error status', async () => {
    const statusError = client(() => json({ error: { message: 'Provider returned error' } }, 502));
    const failed = await statusError.client.generateImage(KEY, { model: 'm', prompt: 'p' });
    expect(!failed.success && wasNotBilled(failed.error)).toBe(true);

    const garbage = client(() => new Response('not json', { status: 200 }));
    const unreadable = await garbage.client.generateImage(KEY, { model: 'm', prompt: 'p' });
    expect(!unreadable.success && unreadable.error.code).toBe('provider-error');
    expect(!unreadable.success && wasNotBilled(unreadable.error)).toBe(false);

    const lostDownload = client((seen) =>
      seen.url.startsWith('https://storage.example.com/')
        ? new Response(null, { status: 500 })
        : json({ data: [{ url: 'https://storage.example.com/a.png' }] })
    );
    const lost = await lostDownload.client.generateImage(KEY, { model: 'm', prompt: 'p' });
    expect(!lost.success && wasNotBilled(lost.error)).toBe(false);

    const slow = client(hang);
    const timedOut = await slow.client.generateImage(
      KEY,
      { model: 'm', prompt: 'p' },
      { timeoutMs: 20 }
    );
    expect(!timedOut.success && wasNotBilled(timedOut.error)).toBe(false);
  });
});

describe('isPollingUrlFor', () => {
  it("accepts only the base or a regional host's videos/<jobId> path", () => {
    const c = new OpenRouterMediaClient({ baseUrl: BASE });
    expect(c.isPollingUrlFor('job-1', `${BASE}/videos/job-1`)).toBe(true);
    expect(c.isPollingUrlFor('job-1', 'https://eu.openrouter.ai/api/v1/videos/job-1')).toBe(true);
    expect(c.isPollingUrlFor('job-1', 'https://eu.openrouter.ai/api/v1/videos/job-2')).toBe(false);
    expect(c.isPollingUrlFor('job-1', `${BASE}/videos/job-1?x=1`)).toBe(false);
    expect(c.isPollingUrlFor('job-1', `${BASE}/images/job-1`)).toBe(false);
    expect(c.isPollingUrlFor('job-1', 'https://evil.example/api/v1/videos/job-1')).toBe(false);
    expect(c.isPollingUrlFor('', `${BASE}/videos/`)).toBe(false);
  });
});

describe('isKeyHost and retryAfterMs', () => {
  it('allows the base origin and openrouter.ai hosts over https only', () => {
    const c = new OpenRouterMediaClient({ baseUrl: BASE });
    expect(c.isKeyHost('https://openrouter.ai/api/v1/videos/x')).toBe(true);
    expect(c.isKeyHost('https://us.openrouter.ai/api/v1/videos/x')).toBe(true);
    expect(c.isKeyHost('https://evilopenrouter.ai/x')).toBe(false);
    const local = new OpenRouterMediaClient({ baseUrl: 'http://127.0.0.1:9999/api/v1' });
    expect(local.isKeyHost('http://127.0.0.1:9999/api/v1/videos/x')).toBe(true);
    expect(local.isKeyHost('http://127.0.0.1:1/x')).toBe(false);
  });

  it('reads seconds and dates, and caps the wait at 10 s', () => {
    expect(retryAfterMs(null)).toBeNull();
    expect(retryAfterMs('2')).toBe(2000);
    expect(retryAfterMs('120')).toBe(10_000);
    expect(retryAfterMs(new Date(5_000).toUTCString(), 0)).toBe(5000);
    expect(retryAfterMs('soon')).toBeNull();
  });
});
