import { describe, expect, it } from 'vitest';
import type { GenerationRecord, MediaJob, MediaModel, ReviewRecord } from '../types';
import {
  formatFeedbackResult,
  formatFramesResult,
  formatJobResult,
  formatModelsResult,
  formatPresentResult,
  selectModels,
} from './format-results';

/** The sentence and the JSON object of a result text. */
function split(text: string): { sentence: string; json: Record<string, unknown> } {
  const newline = text.indexOf('\n');
  return {
    sentence: text.slice(0, newline),
    json: JSON.parse(text.slice(newline + 1)) as Record<string, unknown>,
  };
}

function job(
  overrides: Partial<Omit<MediaJob, 'record'>> & { record?: Partial<GenerationRecord> } = {}
): MediaJob {
  const { record, ...rest } = overrides;
  return {
    record: {
      schemaVersion: 1,
      id: 'g-20261218-3fa9c1',
      kind: 'image',
      status: 'completed',
      createdAt: 'x',
      conversationId: 'c1',
      taskId: 't1',
      projectId: 'p1',
      request: { prompt: 'p', model: 'google/gemini-2.5-flash-image', n: 3, references: [] },
      outputs: [],
      costUsd: 0.078,
      ...record,
    },
    folder: '/repo/.maestro/media/generations/g-20261218-3fa9c1',
    outputs: [
      { index: 1, path: '/repo/g-1.png', seed: 41 },
      { index: 2, path: '/repo/g-2.png', seed: 42 },
    ],
    failed: [{ index: 3, error: 'Provider error.' }],
    progress: null,
    statusDetail: null,
    estimatedCostUsd: null,
    frames: null,
    framesError: null,
    ...rest,
  };
}

describe('formatJobResult', () => {
  it('reports a fallback model and the model of each output it made', () => {
    const text = formatJobResult(
      job({
        record: {
          fallback: {
            from: 'google/gemini-2.5-flash-image',
            model: 'openai/gpt-image-2.6-sunburst',
            reason: "The default model is not in OpenRouter's catalog.",
          },
          outputs: [
            { index: 1, status: 'ok', path: 'g-1.png', model: 'google/gemini-2.5-flash-image' },
            { index: 2, status: 'ok', path: 'g-2.png', model: 'openai/gpt-image-2.6-sunburst' },
            { index: 3, status: 'failed', error: 'x', model: 'openai/gpt-image-2.6-sunburst' },
          ],
        },
      })
    );
    const { sentence, json } = split(text);
    expect(sentence).toContain(
      "The images were made with the fallback model openai/gpt-image-2.6-sunburst because the default model google/gemini-2.5-flash-image could not be used: The default model is not in OpenRouter's catalog."
    );
    expect(json.outputs).toEqual([
      { index: 1, path: '/repo/g-1.png', seed: 41 },
      { index: 2, path: '/repo/g-2.png', seed: 42, model: 'openai/gpt-image-2.6-sunburst' },
    ]);
    expect(json.failed).toEqual([
      { index: 3, error: 'Provider error.', model: 'openai/gpt-image-2.6-sunburst' },
    ]);
    expect(json.fallback).toEqual({
      from: 'google/gemini-2.5-flash-image',
      model: 'openai/gpt-image-2.6-sunburst',
      reason: "The default model is not in OpenRouter's catalog.",
    });
  });

  it('adds no fallback line or per-output model without a fallback', () => {
    const { json } = split(formatJobResult(job()));
    expect(json).not.toHaveProperty('fallback');
    expect((json.outputs as object[])[0]).not.toHaveProperty('model');
  });

  it('reports a completed image job', () => {
    const { sentence, json } = split(formatJobResult(job()));
    expect(sentence).toBe(
      'The image job g-20261218-3fa9c1 completed: 2 files saved. 1 output failed.'
    );
    expect(json).toEqual({
      job_id: 'g-20261218-3fa9c1',
      kind: 'image',
      status: 'completed',
      model: 'google/gemini-2.5-flash-image',
      folder: '/repo/.maestro/media/generations/g-20261218-3fa9c1',
      outputs: [
        { index: 1, path: '/repo/g-1.png', seed: 41 },
        { index: 2, path: '/repo/g-2.png', seed: 42 },
      ],
      failed: [{ index: 3, error: 'Provider error.' }],
      cost_usd: 0.078,
      progress: null,
      frames: null,
      next: 'Read the files to look at them.',
    });
  });

  it('tells a running job to call media_job', () => {
    const text = formatJobResult(
      job({
        record: { kind: 'video', status: 'running', costUsd: null },
        outputs: [],
        failed: [],
        progress: 40,
        estimatedCostUsd: 1.6,
      })
    );
    const { sentence, json } = split(text);
    expect(sentence).toBe('The video job g-20261218-3fa9c1 is still running (40% done).');
    expect(json.job_id).toBe('g-20261218-3fa9c1');
    expect(json.cost_usd).toBe(1.6);
    expect(json.next).toBe('Call media_job with this job_id to wait for it.');
  });

  it('puts the video path before the contact sheets', () => {
    const text = formatJobResult(
      job({
        record: { kind: 'video' },
        outputs: [{ index: 1, path: '/repo/clip-1.mp4' }],
        failed: [],
        frames: {
          engine: 'chromium',
          folder: '/repo/frames',
          durationSeconds: 8,
          width: 1280,
          height: 720,
          frameCount: 32,
          effectiveFps: 4,
          timestamps: [],
          sheets: [
            { path: '/repo/frames/sheet-1.jpg', firstFrame: 1, lastFrame: 16, columns: 4, rows: 4 },
          ],
          frames: [],
          labels: true,
        },
      })
    );
    expect(text.indexOf('/repo/clip-1.mp4')).toBeLessThan(text.indexOf('sheet-1.jpg'));
    const { json } = split(text);
    expect(json.frames).toEqual({
      sheets: ['/repo/frames/sheet-1.jpg'],
      frame_count: 32,
      effective_fps: 4,
      duration_seconds: 8,
    });
    expect(json.next).toContain('Open the video if your file tools can read video');
  });

  it('carries a frames error and the failure reason', () => {
    const video = split(
      formatJobResult(
        job({
          record: { kind: 'video' },
          outputs: [{ index: 1, path: '/repo/clip-1.mp4' }],
          failed: [],
          framesError: 'No decoder',
        })
      )
    );
    expect(video.sentence).toContain('Maestro could not write contact sheets: No decoder.');
    expect(video.json.frames_error).toBe('No decoder');
    const failed = split(formatJobResult(job({ record: { status: 'failed', error: 'Refused' } })));
    expect(failed.sentence).toBe('The image job g-20261218-3fa9c1 failed: Refused.');
  });
});

function model(id: string, name = id): MediaModel {
  return {
    id,
    name,
    kind: 'image',
    priceNote: '$0.04 per image',
    aspectRatios: ['1:1'],
    resolutions: [],
    durations: [],
    maxReferenceImages: 4,
    firstFrame: false,
    lastFrame: false,
    audio: false,
    seed: true,
  };
}

describe('models', () => {
  const models = [model('a/one', 'Alpha'), model('b/two', 'Beta'), model('c/three', 'Gamma')];

  it('filters on id and name, puts the default first and limits', () => {
    expect(
      selectModels(models, { query: 'BETA', limit: 5, defaultId: null }).map((m) => m.id)
    ).toEqual(['b/two']);
    expect(selectModels(models, { limit: 2, defaultId: 'c/three' }).map((m) => m.id)).toEqual([
      'c/three',
      'a/one',
    ]);
  });

  it('marks the fallback model and lists it after the default', () => {
    expect(
      selectModels(models, { limit: 3, defaultId: 'c/three', fallbackId: 'b/two' }).map((m) => m.id)
    ).toEqual(['c/three', 'b/two', 'a/one']);
    const { sentence, json } = split(
      formatModelsResult({
        kind: 'image',
        models,
        total: 3,
        defaultId: 'a/one',
        fallbackId: 'b/two',
      })
    );
    expect(sentence).toContain('When it fails, Maestro uses the fallback b/two.');
    expect(json.fallback).toBe('b/two');
    const listed = json.models as Record<string, unknown>[];
    expect(listed[1]).toMatchObject({ id: 'b/two', is_fallback: true });
    expect(listed[0]).not.toHaveProperty('is_fallback');
  });

  it('marks the default model', () => {
    const { sentence, json } = split(
      formatModelsResult({ kind: 'image', models, total: 3, defaultId: 'b/two' })
    );
    expect(sentence).toContain("The developer's default is b/two.");
    expect(json.default).toBe('b/two');
    const listed = json.models as Record<string, unknown>[];
    expect(listed[1]).toMatchObject({ id: 'b/two', is_default: true, price: '$0.04 per image' });
    expect(listed[0]).not.toHaveProperty('is_default');
  });
});

describe('formatFramesResult', () => {
  it('reports sheets in snake case', () => {
    const { sentence, json } = split(
      formatFramesResult({
        engine: 'ffmpeg',
        folder: '/f',
        durationSeconds: 8,
        width: 640,
        height: 360,
        frameCount: 2,
        effectiveFps: 0.25,
        timestamps: [0, 4],
        sheets: [{ path: '/f/sheet-1.jpg', firstFrame: 1, lastFrame: 2, columns: 2, rows: 1 }],
        frames: [{ index: 1, timeSeconds: 0, path: '/f/frame-001.jpg' }],
        labels: false,
      })
    );
    expect(sentence).toContain('Extracted 2 frames from the 8 s video at 0.25 fps');
    expect(sentence).toContain('no labels');
    expect(json.sheets).toEqual([
      { path: '/f/sheet-1.jpg', first_frame: 1, last_frame: 2, columns: 2, rows: 1 },
    ]);
    expect(json.frames).toEqual([{ index: 1, time_seconds: 0, path: '/f/frame-001.jpg' }]);
  });
});

function review(overrides: Partial<ReviewRecord> = {}): ReviewRecord {
  return {
    schemaVersion: 1,
    id: 'r-20261218-ab12cd',
    title: 'Logo options',
    createdAt: 'x',
    conversationId: 'c1',
    taskId: 't1',
    projectId: 'p1',
    workspaceId: 'w1',
    agentName: 'Claude',
    round: 2,
    items: [
      {
        id: '1',
        path: 'g-1.png',
        kind: 'image',
        label: 'A',
        generationId: 'g-20261218-3fa9c1',
        prompt: 'fox',
        model: 'm',
        seed: 41,
      },
      { id: '2', path: 'b.png', kind: 'image' },
    ],
    status: 'pending',
    ...overrides,
  };
}

describe('review results', () => {
  const paths = { '1': '/repo/g-1.png', '2': '/repo/b.png' };

  it('formats a presented board with the window sentence first', () => {
    const { sentence, json } = split(
      formatPresentResult(review(), { outcome: 'opened', message: 'Opened it.' }, paths)
    );
    expect(sentence).toBe('Opened it.');
    expect(json).toEqual({
      review_id: 'r-20261218-ab12cd',
      round: 2,
      outcome: 'opened',
      items: [
        { id: '1', path: '/repo/g-1.png', kind: 'image' },
        { id: '2', path: '/repo/b.png', kind: 'image' },
      ],
    });
  });

  it('says when feedback is pending', () => {
    const { sentence, json } = split(formatFeedbackResult(review(), paths));
    expect(sentence).toContain('The developer has not sent feedback yet.');
    expect(sentence).toContain('"[Maestro media review r-20261218-ab12cd"');
    expect(json).toEqual({ review_id: 'r-20261218-ab12cd', status: 'pending' });
  });

  it('returns submitted feedback with generation details', () => {
    const submitted = review({
      status: 'submitted',
      feedback: {
        overall: 'Close.',
        items: { '1': { verdict: 'down', comment: 'Too thin.' } },
        submittedAt: 'y',
      },
    });
    const { json } = split(formatFeedbackResult(submitted, paths));
    expect(json).toMatchObject({
      status: 'submitted',
      overall: 'Close.',
      liked: [],
      disliked: ['1'],
      unrated: ['2'],
    });
    const items = json.items as Record<string, unknown>[];
    expect(items[0]).toEqual({
      id: '1',
      label: 'A',
      path: '/repo/g-1.png',
      verdict: 'down',
      comment: 'Too thin.',
      generation: { job_id: 'g-20261218-3fa9c1', prompt: 'fox', model: 'm', seed: 41 },
    });
    expect(items[1]).toEqual({ id: '2', path: '/repo/b.png', verdict: 'none', comment: '' });
    expect(json.next).toContain('parent_review_id "r-20261218-ab12cd"');
  });
});

describe('3D models in review results', () => {
  const snapshot = '.maestro/media/views/r-20261218-ab12cd/item-1-1.png';
  const modelReview = (overrides: Partial<ReviewRecord> = {}) =>
    review({
      items: [
        {
          id: '1',
          path: 'models/chair.glb',
          kind: 'model',
          bytes: 2048,
          modelInfo: {
            format: 'glb',
            triangles: 84_312,
            vertices: 40_000,
            meshes: 2,
            materials: 5,
            textures: 7,
            animations: ['Walk'],
            variants: [],
            extensionsUsed: [],
          },
        },
        { id: '2', path: 'models/raw.gltf', kind: 'model' },
      ],
      ...overrides,
    });
  const paths = {
    '1': '/repo/models/chair.glb',
    '2': '/repo/models/raw.gltf',
    [snapshot]: '/repo/.maestro/media/views/r-20261218-ab12cd/item-1-1.png',
  };

  it('gives the kind of each item and what is known about a model', () => {
    const { json } = split(
      formatPresentResult(modelReview(), { outcome: 'opened', message: 'Opened it.' }, paths)
    );
    expect(json.items).toEqual([
      {
        id: '1',
        path: '/repo/models/chair.glb',
        kind: 'model',
        model: {
          format: 'glb',
          triangles: 84_312,
          materials: 5,
          textures: 7,
          animations: ['Walk'],
        },
      },
      { id: '2', path: '/repo/models/raw.gltf', kind: 'model' },
    ]);
  });

  it('returns pinned views with absolute snapshots and Blender coordinates', () => {
    const submitted = modelReview({
      status: 'submitted',
      feedback: {
        overall: '',
        items: {
          '1': {
            verdict: 'down',
            comment: 'Seam.',
            views: [{ snapshot, position: [1, 2, 3.00004], target: [0, 0.5, -1], fovDeg: 35 }],
          },
        },
        submittedAt: 'y',
      },
    });
    const { json } = split(formatFeedbackResult(submitted, paths));
    const items = json.items as Record<string, unknown>[];
    expect(items[0]?.views).toEqual([
      {
        snapshot: '/repo/.maestro/media/views/r-20261218-ab12cd/item-1-1.png',
        camera: { position: [1, 2, 3], target: [0, 0.5, -1], fov_deg: 35 },
        blender: { location: [1, -3, 2], target: [0, 1, 0.5] },
      },
    ]);
    expect(items[1]).not.toHaveProperty('views');
  });
});
