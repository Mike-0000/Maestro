import { describe, expect, it } from 'vitest';
import {
  estimateVideoCostUsd,
  formatUsd,
  imagePriceNote,
  mapImageModels,
  mapVideoModels,
  parseVideoSku,
  pricingById,
} from './model-mapping';

// Shapes copied from GET /api/v1/images/models, /models and /videos/models on 2026-12-18.
const IMAGE_CATALOG = {
  data: [
    {
      id: 'google/gemini-2.5-flash-image',
      name: 'Google: Nano Banana (Gemini 2.5 Flash Image)',
      architecture: { input_modalities: ['text', 'image'], output_modalities: ['image', 'text'] },
      supported_parameters: {
        aspect_ratio: { type: 'enum', values: ['1:1', '16:9'] },
        n: { type: 'range', min: 1, max: 1 },
        input_references: { type: 'range', min: 0, max: 3 },
      },
      supports_streaming: false,
      endpoints: '/api/v1/images/models/google/gemini-2.5-flash-image/endpoints',
    },
    {
      id: 'bytedance-seed/seedream-5-5',
      name: 'ByteDance Seed: Seedream 5.5',
      supported_parameters: {
        resolution: { type: 'enum', values: ['2K', '4K'] },
        seed: { type: 'boolean' },
      },
    },
    { name: 'no id: skipped' },
  ],
};

const PRICES = {
  data: [
    {
      id: 'google/gemini-2.5-flash-image',
      pricing: { prompt: '0.0000003', image: '0.0000003', image_output: '0.00003' },
    },
    { id: 'bytedance-seed/seedream-5-5', pricing: { image: '0.008', image_output: '0.0000048' } },
  ],
};

const VIDEO_CATALOG = {
  data: [
    {
      id: 'google/veo-3.1',
      name: 'Google: Veo 3.1',
      supported_durations: [4, 6, 8],
      supported_resolutions: ['720p', '1080p', '4K'],
      supported_aspect_ratios: ['16:9', '9:16'],
      supported_frame_images: ['first_frame', 'last_frame'],
      generate_audio: true,
      seed: true,
      pricing_skus: {
        duration_seconds_with_audio: '0.40',
        duration_seconds_with_audio_4k: '0.60',
        duration_seconds_without_audio: '0.20',
        duration_seconds_without_audio_4k: '0.40',
      },
    },
    {
      id: 'alibaba/wan-3.0',
      name: 'Alibaba: Wan 3.0',
      supported_durations: [2, 3, 4, 5],
      supported_resolutions: ['480p', '720p', '1080p'],
      supported_aspect_ratios: ['16:9'],
      supported_frame_images: ['first_frame'],
      generate_audio: true,
      seed: true,
      default_resolution: '1080p',
      pricing_skus: {
        duration_seconds_480p: '0.05',
        duration_seconds_720p: '0.1',
        duration_seconds_1080p: '0.2',
        input_video_seconds_1080p: '0.2',
      },
      output_modalities: [
        {
          type: 'video',
          supported_parameters: { input_references: { type: 'range', min: 0, max: 4 } },
        },
      ],
    },
    {
      id: 'bytedance/seedance-2.0',
      name: 'ByteDance: Seedance 2.0',
      supported_durations: [-1, 4, 5],
      supported_resolutions: null,
      supported_frame_images: null,
      generate_audio: false,
      seed: null,
      pricing_skus: { video_tokens: '0.000007' },
    },
  ],
};

describe('mapImageModels', () => {
  it('maps the catalog fields and prices', () => {
    const models = mapImageModels(IMAGE_CATALOG, pricingById(PRICES));
    expect(models).toHaveLength(2);
    expect(models[0]).toEqual({
      id: 'google/gemini-2.5-flash-image',
      name: 'Google: Nano Banana (Gemini 2.5 Flash Image)',
      kind: 'image',
      priceNote: '$0.03 per 1K output image tokens',
      aspectRatios: ['1:1', '16:9'],
      resolutions: [],
      durations: [],
      maxReferenceImages: 3,
      firstFrame: false,
      lastFrame: false,
      audio: false,
      seed: false,
    });
    expect(models[1]).toMatchObject({
      priceNote: '$0.008 per image',
      resolutions: ['2K', '4K'],
      maxReferenceImages: 0,
      seed: true,
    });
  });

  it('leaves the price note empty without prices, and maps garbage to nothing', () => {
    expect(mapImageModels(IMAGE_CATALOG)[0]?.priceNote).toBe('');
    expect(mapImageModels(null)).toEqual([]);
    expect(mapImageModels({ data: 'nope' })).toEqual([]);
    expect(imagePriceNote({ image: '0', image_output: '0' })).toBe('');
  });
});

describe('mapVideoModels', () => {
  it('maps capabilities, durations and per-second prices', () => {
    const { models, pricing } = mapVideoModels(VIDEO_CATALOG);
    expect(models.map((model) => model.id)).toEqual([
      'google/veo-3.1',
      'alibaba/wan-3.0',
      'bytedance/seedance-2.0',
    ]);
    expect(models[0]).toEqual({
      id: 'google/veo-3.1',
      name: 'Google: Veo 3.1',
      kind: 'video',
      priceNote: '$0.20-$0.60 per second',
      aspectRatios: ['16:9', '9:16'],
      resolutions: ['720p', '1080p', '4K'],
      durations: [4, 6, 8],
      maxReferenceImages: 0,
      firstFrame: true,
      lastFrame: true,
      audio: true,
      seed: true,
    });
    expect(models[1]).toMatchObject({ firstFrame: true, lastFrame: false, maxReferenceImages: 4 });
    // `-1` (provider picks) is not a duration an agent can ask for; token prices have no note.
    expect(models[2]).toMatchObject({ durations: [4, 5], resolutions: [], priceNote: '' });
    expect(pricing.has('bytedance/seedance-2.0')).toBe(false);
  });

  it('estimates a clip from the matching price lines', () => {
    const { pricing } = mapVideoModels(VIDEO_CATALOG);
    const veo = pricing.get('google/veo-3.1');
    // The documented example: 8 s at 720p with audio is $3.20.
    expect(estimateVideoCostUsd(veo, { durationSeconds: 8, audio: true })).toBe(3.2);
    expect(estimateVideoCostUsd(veo, { durationSeconds: 8, audio: false })).toBe(1.6);
    expect(estimateVideoCostUsd(veo, { durationSeconds: 8, audio: true, resolution: '4K' })).toBe(
      4.8
    );
    const wan = pricing.get('alibaba/wan-3.0');
    // No resolution asked for: the model's default (1080p).
    expect(estimateVideoCostUsd(wan, { durationSeconds: 5, audio: true })).toBe(1);
    expect(estimateVideoCostUsd(wan, { durationSeconds: 5, audio: true, resolution: '480p' })).toBe(
      0.25
    );
    expect(estimateVideoCostUsd(undefined, { durationSeconds: 5, audio: true })).toBeNull();
  });
});

describe('parseVideoSku', () => {
  it('reads dollar and cent rates and skips lines that are not output seconds', () => {
    expect(parseVideoSku('cents_per_second_output_1080p', '24')).toEqual({
      usdPerSecond: 0.24,
      resolution: '1080p',
      audio: null,
    });
    expect(parseVideoSku('cents_per_video_output_second_720p', '14')?.usdPerSecond).toBe(0.14);
    expect(parseVideoSku('video_output_seconds_720p', '0.08')?.usdPerSecond).toBe(0.08);
    expect(parseVideoSku('duration_seconds_without_audio_4k', '0.40')).toEqual({
      usdPerSecond: 0.4,
      resolution: '4k',
      audio: false,
    });
    for (const skipped of [
      'cents_per_image_input',
      'input_video_seconds_720p',
      'reference_duration_seconds_2k',
      'long_duration_seconds_2k',
      'video_tokens',
      'minimum_cents_per_generation',
      'cents_per_megapixel_second_precise',
    ]) {
      expect(parseVideoSku(skipped, '1')).toBeNull();
    }
    expect(parseVideoSku('duration_seconds', 'free')).toBeNull();
  });
});

describe('formatUsd', () => {
  it('keeps cents above a dime and two significant digits below', () => {
    expect(formatUsd(3.2)).toBe('$3.20');
    expect(formatUsd(0.039)).toBe('$0.039');
    expect(formatUsd(0.00031)).toBe('$0.00031');
  });
});
