import { secret } from '@emdash/shared';
import { describe, expect, it } from 'vitest';
import { DEFAULT_MEDIA_SETTINGS } from '../../api/types';
import { OpenRouterMediaClient } from './media-client';

/**
 * Talks to the real OpenRouter. Never in CI: runs only with MEDIA_GEN_LIVE=1. The catalog checks
 * need no key; the image check spends a few cents and needs OPENROUTER_API_KEY.
 */
const live = process.env.MEDIA_GEN_LIVE === '1';
const keyValue = process.env.OPENROUTER_API_KEY?.trim();

describe.skipIf(!live)('OpenRouter media API (live)', () => {
  const client = new OpenRouterMediaClient();

  it('lists image models, including the default', async () => {
    const result = await client.listImageModels(null);
    if (!result.success) throw new Error(result.error.message);
    expect(result.data.models.map((model) => model.id)).toContain(
      DEFAULT_MEDIA_SETTINGS.defaultImageModel
    );
  }, 60_000);

  it('lists video models with durations', async () => {
    const result = await client.listVideoModels(null);
    if (!result.success) throw new Error(result.error.message);
    expect(result.data.models.length).toBeGreaterThan(0);
    expect(result.data.models.some((model) => model.durations.length > 0)).toBe(true);
  }, 60_000);

  it.skipIf(!keyValue)(
    'generates one image with the default model',
    async () => {
      const result = await client.generateImage(secret(keyValue ?? '', 'openrouter'), {
        model: DEFAULT_MEDIA_SETTINGS.defaultImageModel,
        prompt: 'A small red circle on a white background, flat illustration',
        n: 1,
      });
      if (!result.success) throw new Error(result.error.message);
      expect(result.data.images[0]?.bytes.byteLength).toBeGreaterThan(100);
    },
    200_000
  );
});
