import { describe, expect, it } from 'vitest';
import {
  FEEDBACK_NOTICE_CHARS,
  feedbackTally,
  formatFeedbackNotice,
  formatJobNotice,
} from './notice-format';
import type { GenerationRecord, MediaJob, ReviewRecord } from './types';

function review(overrides: Partial<ReviewRecord> = {}): ReviewRecord {
  return {
    schemaVersion: 1,
    id: 'r-20261218-ab12cd',
    title: 'Logo options',
    createdAt: '2026-12-18T10:00:00.000Z',
    conversationId: 'c1',
    taskId: 't1',
    projectId: 'p1',
    workspaceId: 'w1',
    agentName: 'Claude',
    round: 2,
    items: [
      { id: '1', path: '.maestro/media/generations/g-1/g-1-1.png', kind: 'image', label: 'A' },
      { id: '2', path: '.maestro/media/generations/g-1/g-1-2.png', kind: 'image', label: 'B' },
      { id: '3', path: 'art/c.png', kind: 'image', label: 'C' },
    ],
    status: 'submitted',
    feedback: {
      overall: 'B is close. Make the mark heavier.',
      items: {
        '1': { verdict: 'down', comment: 'Too thin.' },
        '2': { verdict: 'up', comment: 'Keep this shape.' },
      },
      submittedAt: '2026-12-18T10:05:00.000Z',
    },
    ...overrides,
  };
}

describe('formatFeedbackNotice', () => {
  it('matches the planned message', () => {
    expect(formatFeedbackNotice(review(), { '3': 'C:\\repo\\art\\c.png' })).toBe(
      [
        '[Maestro media review r-20261218-ab12cd: the developer\'s feedback on "Logo options", round 2]',
        'Overall: B is close. Make the mark heavier.',
        '1. A (g-1-1.png): thumbs down. Too thin.',
        '2. B (g-1-2.png): thumbs up. Keep this shape.',
        '3. C (c.png): not rated.',
        'Call media_get_feedback with review_id "r-20261218-ab12cd" for paths, prompts and seeds. Keep what was liked, change what was disliked, and present the next set with parent_review_id "r-20261218-ab12cd".',
      ].join('\n')
    );
  });

  it('keeps each comment on one line', () => {
    const text = formatFeedbackNotice(
      review({
        feedback: {
          overall: 'line one\nline two',
          items: { '1': { verdict: null, comment: 'a\n\nb' } },
          submittedAt: 'x',
        },
      })
    );
    expect(text).toContain('Overall: line one line two');
    expect(text).toContain('1. A (g-1-1.png): not rated. a b');
  });

  it('stays under 4,000 characters for 24 items with long comments', () => {
    const items = Array.from({ length: 24 }, (_, index) => ({
      id: String(index + 1),
      path: `.maestro/media/generations/g-20261218-3fa9c1/g-20261218-3fa9c1-${index + 1}.png`,
      kind: 'image' as const,
      label: `Variant ${index + 1} with a fairly long label`,
    }));
    const long = review({
      items,
      feedback: {
        overall: 'o'.repeat(4_000),
        items: Object.fromEntries(
          items.map((item) => [item.id, { verdict: 'up' as const, comment: 'c'.repeat(2_000) }])
        ),
        submittedAt: 'x',
      },
    });
    const text = formatFeedbackNotice(long);
    expect(text.length).toBeLessThanOrEqual(FEEDBACK_NOTICE_CHARS);
    expect(text.startsWith('[Maestro media review r-20261218-ab12cd')).toBe(true);
    expect(text).toContain('Call media_get_feedback for the full text.');
    expect(text).toContain('24. Variant 24');
  });

  it('still fits when even the file names are too long', () => {
    const items = Array.from({ length: 24 }, (_, index) => ({
      id: String(index + 1),
      path: `${'n'.repeat(300)}-${index}.png`,
      kind: 'image' as const,
    }));
    const text = formatFeedbackNotice(review({ items, feedback: undefined, status: 'pending' }));
    expect(text.length).toBeLessThanOrEqual(FEEDBACK_NOTICE_CHARS);
    expect(text.startsWith('[Maestro media review r-20261218-ab12cd')).toBe(true);
    expect(text).toContain('parent_review_id "r-20261218-ab12cd"');
  });
});

describe('feedbackTally', () => {
  it('sorts item ids by verdict', () => {
    expect(feedbackTally(review())).toEqual({ liked: ['2'], disliked: ['1'], unrated: ['3'] });
  });
});

function job(
  overrides: Partial<Omit<MediaJob, 'record'>> & { record?: Partial<GenerationRecord> } = {}
): MediaJob {
  const { record, ...rest } = overrides;
  return {
    record: {
      schemaVersion: 1,
      id: 'g-20261218-3fa9c1',
      kind: 'video',
      status: 'completed',
      createdAt: 'x',
      conversationId: 'c1',
      taskId: 't1',
      projectId: 'p1',
      request: { prompt: 'p', model: 'm', n: 1, references: [] },
      outputs: [],
      costUsd: 3.2,
      ...record,
    },
    folder: '/repo/.maestro/media/generations/g-20261218-3fa9c1',
    outputs: [{ index: 1, path: '/repo/clip-1.mp4' }],
    failed: [],
    progress: null,
    statusDetail: null,
    estimatedCostUsd: null,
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
        { path: '/repo/frames/sheet-2.jpg', firstFrame: 17, lastFrame: 32, columns: 4, rows: 4 },
      ],
      frames: [],
      labels: true,
    },
    framesError: null,
    ...rest,
  };
}

describe('formatJobNotice', () => {
  it('lists the video path first, then the contact sheets and the cost', () => {
    const lines = formatJobNotice(job()).split('\n');
    expect(lines[0]).toBe('[Maestro media job g-20261218-3fa9c1: completed]');
    expect(lines[1]).toBe('/repo/clip-1.mp4');
    expect(lines.indexOf('/repo/frames/sheet-1.jpg')).toBeGreaterThan(1);
    expect(lines).toContain('/repo/frames/sheet-2.jpg');
    expect(lines).toContain('Cost: $3.20.');
  });

  it('says why contact sheets are missing', () => {
    const text = formatJobNotice(job({ frames: null, framesError: 'No decoder for HEVC.' }));
    expect(text.split('\n')[1]).toBe('/repo/clip-1.mp4');
    expect(text).toContain('No contact sheets: No decoder for HEVC.');
  });

  it('says when a fallback image model made the images', () => {
    const text = formatJobNotice(
      job({
        record: {
          kind: 'image',
          fallback: {
            from: 'google/gemini-nano-banana-3',
            model: 'openai/gpt-image-2.6-sunburst',
            reason: 'OpenRouter answered 502 for the default model.',
          },
        },
        frames: null,
      })
    );
    const lines = text.split('\n');
    expect(lines[1]).toBe('/repo/clip-1.mp4');
    expect(lines[2]).toBe(
      'The images were made with the fallback model openai/gpt-image-2.6-sunburst because the default model google/gemini-nano-banana-3 could not be used: OpenRouter answered 502 for the default model.'
    );
  });

  it('gives the reason of a failed job', () => {
    expect(
      formatJobNotice(job({ record: { status: 'failed', error: 'Model refused the prompt.' } }))
    ).toBe('[Maestro media job g-20261218-3fa9c1: failed]\nModel refused the prompt.');
  });
});
