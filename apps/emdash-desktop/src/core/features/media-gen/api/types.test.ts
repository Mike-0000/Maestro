import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FRAME_OPTIONS,
  DEFAULT_MEDIA_SETTINGS,
  frameExtractionOptionsSchema,
  generationRecordSchema,
  MAX_VIEWS_PER_ITEM,
  mediaErrorSchema,
  mediaKindSchema,
  mediaSettingsSchema,
  reviewDetailSchema,
  reviewRecordSchema,
  type GenerationRecord,
  type ReviewRecord,
} from './types';

const generation: GenerationRecord = {
  schemaVersion: 1,
  id: 'g-20261218-a1b2c3',
  kind: 'image',
  status: 'completed',
  createdAt: '2026-12-18T10:00:00.000Z',
  completedAt: '2026-12-18T10:00:12.000Z',
  conversationId: 'conv-1',
  taskId: 'task-1',
  projectId: 'proj-1',
  request: {
    prompt: 'A lighthouse at dusk, flat vector style',
    model: 'google/gemini-2.5-flash-image',
    purpose: 'hero image',
    n: 2,
    aspectRatio: '16:9',
    references: ['assets/brand/palette.png'],
    parentReviewId: 'r-20261217-0f0f0f',
    parentItems: ['i1'],
  },
  outputs: [
    {
      index: 1,
      status: 'ok',
      path: '.maestro/media/generations/g-20261218-a1b2c3/g-20261218-a1b2c3-1.png',
      mediaType: 'image/png',
      bytes: 123456,
      seed: 42,
    },
    { index: 2, status: 'failed', error: 'The provider returned no image.' },
  ],
  costUsd: 0.078,
};

const videoGeneration: GenerationRecord = {
  ...generation,
  id: 'g-20261218-ffffff',
  kind: 'video',
  status: 'running',
  completedAt: undefined,
  request: {
    prompt: 'The lighthouse beam sweeps across the sea',
    model: 'google/veo-3.1',
    n: 1,
    durationSeconds: 8,
    generateAudio: false,
    references: [],
    firstFrame: '.maestro/media/generations/g-20261218-a1b2c3/g-20261218-a1b2c3-1.png',
  },
  outputs: [],
  remote: { jobId: 'job-9', pollingUrl: 'https://openrouter.ai/api/v1/videos/job-9' },
  costUsd: null,
};

const review: ReviewRecord = {
  schemaVersion: 1,
  id: 'r-20261218-abcdef',
  title: 'Hero image options',
  notes: 'Two takes on the lighthouse.',
  createdAt: '2026-12-18T10:01:00.000Z',
  conversationId: 'conv-1',
  taskId: 'task-1',
  projectId: 'proj-1',
  workspaceId: 'ws-1',
  agentName: 'Claude',
  parentReviewId: 'r-20261217-0f0f0f',
  round: 2,
  items: [
    {
      id: 'i1',
      path: '.maestro/media/generations/g-20261218-a1b2c3/g-20261218-a1b2c3-1.png',
      kind: 'image',
      label: 'Take 1',
      caption: 'Warm palette',
      generationId: 'g-20261218-a1b2c3',
      prompt: 'A lighthouse at dusk',
      model: 'google/gemini-2.5-flash-image',
      seed: 42,
    },
    { id: 'i2', path: 'C:\\Projects\\site\\assets\\old-hero.png', kind: 'image' },
  ],
  status: 'submitted',
  feedback: {
    items: {
      i1: { verdict: 'up', comment: 'Love the sky.' },
      i2: { verdict: null, comment: '' },
    },
    overall: 'Go with take 1, brighter beam.',
    submittedAt: '2026-12-18T10:05:00.000Z',
  },
  delivery: { state: 'message', at: '2026-12-18T10:05:02.000Z' },
};

/** JSON round trip, as a sidecar file is written and read back. */
function roundTrip(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

describe('generationRecordSchema', () => {
  it.each([
    ['image', generation],
    ['video', videoGeneration],
  ] as const)('round-trips a %s record through JSON', (_kind, record) => {
    const parsed = generationRecordSchema.parse(roundTrip(record));
    expect(parsed).toEqual(roundTrip(record));
  });

  it('refuses an unknown schema version', () => {
    expect(generationRecordSchema.safeParse({ ...generation, schemaVersion: 2 }).success).toBe(
      false
    );
  });
});

describe('reviewRecordSchema', () => {
  it('round-trips a submitted review through JSON', () => {
    const parsed = reviewRecordSchema.parse(roundTrip(review));
    expect(parsed).toEqual(review);
  });

  it('round-trips a pending review with a draft', () => {
    const pending: ReviewRecord = {
      ...review,
      status: 'pending',
      feedback: undefined,
      delivery: undefined,
      draft: { items: { i1: { verdict: 'down', comment: 'Too dark' } }, overall: '' },
    };
    expect(reviewRecordSchema.parse(roundTrip(pending))).toEqual(roundTrip(pending));
  });

  it('refuses round 0 and an over-long comment', () => {
    expect(reviewRecordSchema.safeParse({ ...review, round: 0 }).success).toBe(false);
    const longComment = {
      ...review,
      feedback: {
        ...review.feedback,
        items: { i1: { verdict: 'up', comment: 'x'.repeat(2001) } },
      },
    };
    expect(reviewRecordSchema.safeParse(longComment).success).toBe(false);
  });

  it('nests inside a review detail', () => {
    const detail = { review, lineage: [], missing: ['i2'] };
    expect(reviewDetailSchema.parse(roundTrip(detail))).toEqual(detail);
  });
});

describe('defaults', () => {
  it('parse against their schemas', () => {
    expect(mediaSettingsSchema.parse(DEFAULT_MEDIA_SETTINGS)).toEqual(DEFAULT_MEDIA_SETTINGS);
    expect(frameExtractionOptionsSchema.parse(DEFAULT_FRAME_OPTIONS)).toEqual(
      DEFAULT_FRAME_OPTIONS
    );
  });

  it('name the developer-chosen models', () => {
    expect(DEFAULT_MEDIA_SETTINGS).toMatchObject({
      defaultImageModel: 'google/gemini-nano-banana-3',
      fallbackImageModel: 'openai/gpt-image-2.6-sunburst',
      defaultVideoModel: 'bytedance/seedance-2.5',
    });
  });

  it('bound the settings', () => {
    expect(
      mediaSettingsSchema.safeParse({ ...DEFAULT_MEDIA_SETTINGS, maxImagesPerCall: 9 }).success
    ).toBe(false);
    expect(mediaSettingsSchema.safeParse({ ...DEFAULT_MEDIA_SETTINGS, dailyUsd: -1 }).success).toBe(
      false
    );
  });
});

describe('mediaErrorSchema', () => {
  it('accepts a known code and refuses an unknown one', () => {
    expect(
      mediaErrorSchema.safeParse({ code: 'over-budget', message: 'Over the limit.' }).success
    ).toBe(true);
    expect(mediaErrorSchema.safeParse({ code: 'nope', message: 'x' }).success).toBe(false);
  });
});

describe('3D model review items', () => {
  const view = {
    snapshot: '.maestro/media/views/r-20261218-d4e5f6/item-m1-1.png',
    position: [1, 2, 3],
    target: [0, 0.5, 0],
    fovDeg: 35,
  };
  const withModel: ReviewRecord = {
    ...review,
    items: [
      ...review.items,
      {
        id: 'm1',
        path: 'models/chair.glb',
        kind: 'model',
        bytes: 1_234_567,
        modelInfo: {
          format: 'glb',
          triangles: 84_312,
          vertices: 50_000,
          meshes: 3,
          materials: 5,
          textures: 9,
          animations: ['Idle', 'Walk'],
          variants: [],
          extensionsUsed: ['KHR_materials_variants'],
          totalBytes: 2_345_678,
        },
      },
    ],
    feedback: {
      items: { m1: { verdict: 'down', comment: 'Seam.', views: [view as never] } },
      overall: '',
      submittedAt: '2026-12-18T10:05:00.000Z',
    },
  };

  it('round-trips a model item with its info and pinned views', () => {
    expect(reviewRecordSchema.parse(roundTrip(withModel))).toEqual(roundTrip(withModel));
  });

  it('still reads a sidecar written before models existed', () => {
    expect(reviewRecordSchema.parse(roundTrip(review))).toEqual(review);
  });

  it('bounds pinned views per item and their field of view', () => {
    const many = {
      ...withModel,
      feedback: {
        ...withModel.feedback,
        items: {
          m1: {
            verdict: null,
            comment: '',
            views: Array.from({ length: MAX_VIEWS_PER_ITEM + 1 }, () => view),
          },
        },
      },
    };
    expect(reviewRecordSchema.safeParse(many).success).toBe(false);
    const wideFov = {
      ...withModel,
      feedback: {
        ...withModel.feedback,
        items: { m1: { verdict: null, comment: '', views: [{ ...view, fovDeg: 180 }] } },
      },
    };
    expect(reviewRecordSchema.safeParse(wideFov).success).toBe(false);
  });

  it('keeps the generation kind to images and videos', () => {
    expect(mediaKindSchema.safeParse('model').success).toBe(false);
    expect(mediaErrorSchema.safeParse({ code: 'invalid-model', message: 'x' }).success).toBe(true);
  });
});
