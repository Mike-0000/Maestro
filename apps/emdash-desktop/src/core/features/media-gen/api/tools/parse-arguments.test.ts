import { describe, expect, it } from 'vitest';
import { DEFAULT_FRAME_OPTIONS } from '../types';
import {
  parseExtractFramesArguments,
  parseGenerateImageArguments,
  parseGenerateVideoArguments,
  parseGetFeedbackArguments,
  parseJobArguments,
  parseListModelsArguments,
  parsePresentReviewArguments,
  type Parsed,
} from './parse-arguments';

function errorOf<T>(parsed: Parsed<T>): string {
  if (parsed.ok) throw new Error('expected a refusal');
  return parsed.error;
}

function valueOf<T>(parsed: Parsed<T>): T {
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

describe('parseGenerateImageArguments', () => {
  it('maps every field and applies defaults', () => {
    expect(valueOf(parseGenerateImageArguments({ prompt: '  a red fox  ' }))).toEqual({
      request: { prompt: 'a red fox', n: 1, referenceImages: [] },
      waitSeconds: 45,
    });
    const full = valueOf(
      parseGenerateImageArguments({
        prompt: 'fox',
        n: 3,
        reference_images: ['a.png', '/abs/b.png'],
        aspect_ratio: '16:9',
        resolution: '2K',
        size: '1024x768',
        background: 'transparent',
        quality: 'high',
        output_format: 'webp',
        seed: 41,
        model: 'google/gemini-2.5-flash-image',
        purpose: 'Logo',
        parent_review_id: 'R-20261218-AB12CD',
        parent_items: ['1', 2],
        wait_seconds: 10,
      })
    );
    expect(full).toEqual({
      request: {
        prompt: 'fox',
        n: 3,
        referenceImages: ['a.png', '/abs/b.png'],
        aspectRatio: '16:9',
        resolution: '2K',
        size: '1024x768',
        background: 'transparent',
        quality: 'high',
        outputFormat: 'webp',
        seed: 41,
        model: 'google/gemini-2.5-flash-image',
        purpose: 'Logo',
        parentReviewId: 'r-20261218-ab12cd',
        parentItems: ['1', '2'],
      },
      waitSeconds: 10,
    });
  });

  it('requires a prompt and caps it at 8,000 characters', () => {
    expect(errorOf(parseGenerateImageArguments({}))).toContain('prompt');
    expect(errorOf(parseGenerateImageArguments({ prompt: '   ' }))).toContain('prompt');
    expect(errorOf(parseGenerateImageArguments({ prompt: 'x'.repeat(8_001) }))).toContain(
      'at most 8000'
    );
    expect(parseGenerateImageArguments({ prompt: 'x'.repeat(8_000) }).ok).toBe(true);
  });

  it('names the field in type and range errors', () => {
    expect(errorOf(parseGenerateImageArguments({ prompt: 'p', n: 9 }))).toMatch(/^n must be/);
    expect(errorOf(parseGenerateImageArguments({ prompt: 'p', n: 1.5 }))).toMatch(/^n must/);
    expect(errorOf(parseGenerateImageArguments({ prompt: 'p', seed: 'x' }))).toMatch(/^seed/);
    expect(errorOf(parseGenerateImageArguments({ prompt: 'p', resolution: '8K' }))).toContain(
      'resolution must be one of 1K, 2K, 4K'
    );
    expect(errorOf(parseGenerateImageArguments({ prompt: 'p', size: 'big' }))).toMatch(/^size/);
    expect(errorOf(parseGenerateImageArguments({ prompt: 'p', model: 7 }))).toMatch(/^model/);
    expect(
      errorOf(parseGenerateImageArguments({ prompt: 'p', reference_images: 'a.png' }))
    ).toMatch(/^reference_images/);
  });

  it('refuses unusable paths and too many references', () => {
    expect(
      errorOf(parseGenerateImageArguments({ prompt: 'p', reference_images: ['a\0b.png'] }))
    ).toContain('reference_images[0]');
    expect(
      errorOf(parseGenerateImageArguments({ prompt: 'p', reference_images: ['x'.repeat(4_097)] }))
    ).toContain('not a usable file path');
    expect(
      errorOf(
        parseGenerateImageArguments({ prompt: 'p', reference_images: Array(9).fill('a.png') })
      )
    ).toContain('at most 8');
  });

  it('clamps wait_seconds to 0-50', () => {
    expect(
      valueOf(parseGenerateImageArguments({ prompt: 'p', wait_seconds: 500 })).waitSeconds
    ).toBe(50);
    expect(
      valueOf(parseGenerateImageArguments({ prompt: 'p', wait_seconds: -3 })).waitSeconds
    ).toBe(0);
    expect(
      valueOf(parseGenerateImageArguments({ prompt: 'p', wait_seconds: 7.9 })).waitSeconds
    ).toBe(7);
    expect(errorOf(parseGenerateImageArguments({ prompt: 'p', wait_seconds: 'soon' }))).toMatch(
      /^wait_seconds/
    );
  });

  it('checks review ids and that parent_items has a parent', () => {
    expect(
      errorOf(parseGenerateImageArguments({ prompt: 'p', parent_review_id: '../../etc' }))
    ).toContain('is not a review id');
    expect(errorOf(parseGenerateImageArguments({ prompt: 'p', parent_items: ['1'] }))).toContain(
      'parent_items needs parent_review_id'
    );
  });

  it('cuts purpose to length', () => {
    const value = valueOf(parseGenerateImageArguments({ prompt: 'p', purpose: 'x'.repeat(400) }));
    expect(value.request.purpose).toHaveLength(300);
  });
});

describe('parseGenerateVideoArguments', () => {
  it('maps the fields and defaults audio and notify to false, wait to 20', () => {
    expect(valueOf(parseGenerateVideoArguments({ prompt: 'walk cycle' }))).toEqual({
      request: {
        prompt: 'walk cycle',
        referenceImages: [],
        generateAudio: false,
        notify: false,
      },
      waitSeconds: 20,
    });
    const full = valueOf(
      parseGenerateVideoArguments({
        prompt: 'p',
        duration_seconds: 8,
        first_frame: 'start.png',
        last_frame: 'end.png',
        reference_images: ['ref.png'],
        aspect_ratio: '16:9',
        resolution: '720p',
        generate_audio: true,
        seed: 3,
        model: 'some/video',
        notify: true,
      })
    );
    expect(full.request).toMatchObject({
      durationSeconds: 8,
      firstFrame: 'start.png',
      lastFrame: 'end.png',
      referenceImages: ['ref.png'],
      generateAudio: true,
      notify: true,
      model: 'some/video',
    });
  });

  it('refuses out-of-range durations and too many references', () => {
    expect(errorOf(parseGenerateVideoArguments({ prompt: 'p', duration_seconds: 61 }))).toMatch(
      /^duration_seconds must be between 1 and 60/
    );
    expect(
      errorOf(
        parseGenerateVideoArguments({ prompt: 'p', reference_images: Array(5).fill('a.png') })
      )
    ).toContain('at most 4');
    expect(errorOf(parseGenerateVideoArguments({ prompt: 'p', notify: 'yes' }))).toMatch(
      /^notify must be true or false/
    );
  });
});

describe('parseJobArguments', () => {
  it('requires a well-formed job id', () => {
    expect(errorOf(parseJobArguments({}))).toContain('job_id');
    expect(errorOf(parseJobArguments({ job_id: 'g-1/../x' }))).toContain('is not a job id');
    expect(valueOf(parseJobArguments({ job_id: 'G-20261218-3FA9C1' }))).toEqual({
      jobId: 'g-20261218-3fa9c1',
      waitSeconds: 45,
      cancel: false,
    });
    expect(
      valueOf(parseJobArguments({ job_id: 'g-20261218-3fa9c1', cancel: true, wait_seconds: 99 }))
    ).toEqual({ jobId: 'g-20261218-3fa9c1', waitSeconds: 50, cancel: true });
  });
});

describe('parseListModelsArguments', () => {
  it('requires kind, clamps limit and keeps query', () => {
    expect(errorOf(parseListModelsArguments({}))).toContain('kind');
    expect(errorOf(parseListModelsArguments({ kind: 'audio' }))).toContain('kind must be one of');
    expect(valueOf(parseListModelsArguments({ kind: 'image' }))).toEqual({
      kind: 'image',
      limit: 15,
    });
    expect(valueOf(parseListModelsArguments({ kind: 'video', limit: 400, query: 'veo' }))).toEqual({
      kind: 'video',
      limit: 40,
      query: 'veo',
    });
    expect(valueOf(parseListModelsArguments({ kind: 'video', limit: 0 })).limit).toBe(1);
  });
});

describe('parseExtractFramesArguments', () => {
  it('fills the default options', () => {
    expect(valueOf(parseExtractFramesArguments({ path: 'clip.mp4' }))).toEqual({
      path: 'clip.mp4',
      options: DEFAULT_FRAME_OPTIONS,
    });
  });

  it('maps options and checks ranges', () => {
    expect(
      valueOf(
        parseExtractFramesArguments({
          path: 'clip.mp4',
          fps: 12,
          start_seconds: 1,
          end_seconds: 2.5,
          max_frames: 60,
          sheet_columns: 6,
          individual_frames: true,
          frame_width: 512,
        })
      ).options
    ).toEqual({
      fps: 12,
      startSeconds: 1,
      endSeconds: 2.5,
      maxFrames: 60,
      sheet: true,
      sheetColumns: 6,
      individualFrames: true,
      frameWidth: 512,
    });
    expect(errorOf(parseExtractFramesArguments({ path: 'c.mp4', fps: 60 }))).toMatch(/^fps/);
    expect(errorOf(parseExtractFramesArguments({ path: 'c.mp4', max_frames: 121 }))).toMatch(
      /^max_frames/
    );
    expect(
      errorOf(parseExtractFramesArguments({ path: 'c.mp4', start_seconds: 3, end_seconds: 2 }))
    ).toContain('end_seconds must be later');
    expect(errorOf(parseExtractFramesArguments({ path: 'c.mp4', sheet: false }))).toContain(
      'individual_frames'
    );
    expect(errorOf(parseExtractFramesArguments({}))).toMatch(/^path/);
  });
});

describe('parsePresentReviewArguments', () => {
  it('parses items and cuts text fields to their caps', () => {
    const value = valueOf(
      parsePresentReviewArguments({
        title: 'T'.repeat(100),
        items: [{ path: 'a.png', label: 'L'.repeat(70), caption: 'C'.repeat(600) }, 'b.mp4'],
        notes: 'N'.repeat(2_500),
        parent_review_id: 'r-20261218-ab12cd',
      })
    );
    expect(value.title).toHaveLength(80);
    expect(value.items[0]?.label).toHaveLength(60);
    expect(value.items[0]?.caption).toHaveLength(500);
    expect(value.items[1]).toEqual({ path: 'b.mp4' });
    expect(value.notes).toHaveLength(2_000);
    expect(value.parentReviewId).toBe('r-20261218-ab12cd');
  });

  it('requires a title and 1 to 24 items with paths', () => {
    expect(errorOf(parsePresentReviewArguments({ items: [{ path: 'a.png' }] }))).toContain('title');
    expect(errorOf(parsePresentReviewArguments({ title: 't', items: [] }))).toContain('items');
    expect(
      errorOf(parsePresentReviewArguments({ title: 't', items: Array(25).fill({ path: 'a.png' }) }))
    ).toContain('at most 24');
    expect(errorOf(parsePresentReviewArguments({ title: 't', items: [{ label: 'x' }] }))).toContain(
      'items[0].path'
    );
    expect(errorOf(parsePresentReviewArguments({ title: 't', items: [42] }))).toContain(
      'items[0] must be an object'
    );
  });
});

describe('parseGetFeedbackArguments', () => {
  it('requires a review id and defaults wait to 0', () => {
    expect(errorOf(parseGetFeedbackArguments({}))).toContain('review_id');
    expect(errorOf(parseGetFeedbackArguments({ review_id: 'r-1' }))).toContain(
      'is not a review id'
    );
    expect(valueOf(parseGetFeedbackArguments({ review_id: 'r-20261218-ab12cd' }))).toEqual({
      reviewId: 'r-20261218-ab12cd',
      waitSeconds: 0,
    });
    expect(
      valueOf(parseGetFeedbackArguments({ review_id: 'r-20261218-ab12cd', wait_seconds: 120 }))
        .waitSeconds
    ).toBe(50);
  });
});
