/**
 * Messages Maestro types into an agent's conversation: the developer's feedback on a review
 * board, and the end of a generation job the agent asked to be told about. Pure. The first line
 * always starts with "[Maestro media review <id>" or "[Maestro media job <id>", the prefixes the
 * tool descriptions announce.
 */

import { fileNameOf } from './media-paths';
import type { GenerationRecord, MediaJob, ReviewItem, ReviewRecord, ViewPin } from './types';

/** The most a feedback message may hold; longer comments are cut. */
export const FEEDBACK_NOTICE_CHARS = 4_000;

const FULL_TEXT_HINT = 'Call media_get_feedback for the full text.';
/** Per-comment caps tried in turn until the message fits. */
const COMMENT_CAPS = [Number.POSITIVE_INFINITY, 400, 200, 100, 50, 20, 0];
/** Pinned-view lines are kept while comments may be at least this long. */
const VIEW_LINES_MIN_CAP = 100;

type Vec3 = readonly [number, number, number];

/** A glTF point (Y up) in Blender's axes (Z up): (x, -z, y). */
export function toBlender(point: Vec3): [number, number, number] {
  return [point[0], -point[2], point[1]];
}

/** At most three decimals, no trailing zeros, never "-0". */
export function roundCoordinate(value: number): number {
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function point(value: Vec3): string {
  return `(${value.map((part) => String(roundCoordinate(part))).join(', ')})`;
}

/** One line for a view pinned on an item; `n` counts from 1. */
export function viewLine(view: ViewPin, n: number): string {
  const fov = roundCoordinate(view.fovDeg);
  return `   View ${n}: ${view.snapshot}; camera ${point(view.position)} looking at ${point(view.target)}, ${fov}° fov (glTF, Y up); Blender (Z up): ${point(toBlender(view.position))} looking at ${point(toBlender(view.target))}.`;
}

export type FeedbackTally = {
  readonly liked: string[];
  readonly disliked: string[];
  readonly unrated: string[];
};

/** Item ids by verdict, in item order. Uses the submitted feedback, else the draft. */
export function feedbackTally(review: ReviewRecord): FeedbackTally {
  const feedback = review.feedback ?? review.draft;
  const tally: FeedbackTally = { liked: [], disliked: [], unrated: [] };
  for (const item of review.items) {
    const verdict = feedback?.items[item.id]?.verdict ?? null;
    if (verdict === 'up') tally.liked.push(item.id);
    else if (verdict === 'down') tally.disliked.push(item.id);
    else tally.unrated.push(item.id);
  }
  return tally;
}

/** One line: newlines and runs of spaces become single spaces. */
function oneLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function capped(text: string, cap: number): { text: string; cut: boolean } {
  if (text.length <= cap) return { text, cut: false };
  if (cap <= 0) return { text: '', cut: text.length > 0 };
  return { text: `${text.slice(0, cap).trimEnd()}...`, cut: true };
}

function verdictWords(verdict: 'up' | 'down' | null | undefined): string {
  if (verdict === 'up') return 'thumbs up.';
  if (verdict === 'down') return 'thumbs down.';
  return 'not rated.';
}

function itemName(item: ReviewItem, absolutePaths: Readonly<Record<string, string>>): string {
  const file = fileNameOf(absolutePaths[item.id] ?? item.path);
  return item.label ? `${oneLine(item.label)} (${file})` : file;
}

function buildFeedback(
  review: ReviewRecord,
  absolutePaths: Readonly<Record<string, string>>,
  cap: number
): { text: string; cut: boolean } {
  const feedback = review.feedback ?? review.draft;
  let cut = false;
  const lines = [
    `[Maestro media review ${review.id}: the developer's feedback on "${oneLine(review.title)}", round ${review.round}]`,
  ];
  const overall = capped(oneLine(feedback?.overall ?? ''), cap);
  cut ||= overall.cut;
  if (overall.text) lines.push(`Overall: ${overall.text}`);
  for (const item of review.items) {
    const entry = feedback?.items[item.id];
    const comment = capped(oneLine(entry?.comment ?? ''), cap);
    cut ||= comment.cut;
    const words = verdictWords(entry?.verdict);
    lines.push(
      `${item.id}. ${itemName(item, absolutePaths)}: ${words}${comment.text ? ` ${comment.text}` : ''}`
    );
    const views = entry?.views ?? [];
    if (cap >= VIEW_LINES_MIN_CAP) {
      for (const [index, view] of views.entries()) lines.push(viewLine(view, index + 1));
    } else if (views.length > 0) {
      cut = true;
    }
  }
  const next = `Call media_get_feedback with review_id "${review.id}" for paths, prompts and seeds. Keep what was liked, change what was disliked, and present the next set with parent_review_id "${review.id}".`;
  lines.push(cut ? `${FULL_TEXT_HINT} ${next}` : next);
  return { text: lines.join('\n'), cut };
}

/**
 * The developer's feedback as the message typed into the agent. At most
 * `FEEDBACK_NOTICE_CHARS` characters: comments are cut shorter until it fits, and the message
 * then says to call media_get_feedback for the full text.
 *
 * `absolutePaths` maps item ids to absolute paths; only the file names are shown.
 */
export function formatFeedbackNotice(
  review: ReviewRecord,
  absolutePaths: Readonly<Record<string, string>> = {}
): string {
  for (const cap of COMMENT_CAPS) {
    const { text } = buildFeedback(review, absolutePaths, cap);
    if (text.length <= FEEDBACK_NOTICE_CHARS) return text;
  }
  // Even without comments it is too long (very long file names): keep the head and the ending.
  const { text } = buildFeedback(review, absolutePaths, 0);
  const lines = text.split('\n');
  const tail = `${FULL_TEXT_HINT} Then present the next set with parent_review_id "${review.id}".`;
  const room = FEEDBACK_NOTICE_CHARS - tail.length - 1;
  let head = '';
  for (const line of lines.slice(0, -1)) {
    const next = head ? `${head}\n${line}` : line;
    if (next.length > room) break;
    head = next;
  }
  return `${head}\n${tail}`.slice(0, FEEDBACK_NOTICE_CHARS);
}

/**
 * One sentence saying the outputs came from the fallback image model, or null when the default
 * model made them.
 */
export function fallbackLine(record: GenerationRecord): string | null {
  const fallback = record.fallback;
  if (!fallback) return null;
  const reason = oneLine(fallback.reason).replace(/[.!?]+$/u, '');
  return `The images were made with the fallback model ${fallback.model} because the default model ${fallback.from} could not be used${reason ? `: ${reason}` : ''}.`;
}

function money(usd: number | null): string | null {
  if (usd === null || !Number.isFinite(usd)) return null;
  return `$${usd.toFixed(usd < 0.1 ? 4 : 2)}`;
}

/**
 * The end of a generation job, for an agent that asked to be told (`notify: true`). For a
 * completed video the clip's path comes first, then the contact sheets.
 */
export function formatJobNotice(job: MediaJob): string {
  const { record } = job;
  const lines: string[] = [];
  if (record.status === 'completed') {
    lines.push(`[Maestro media job ${record.id}: completed]`);
    for (const output of job.outputs) lines.push(output.path);
    const fallback = fallbackLine(record);
    if (fallback) lines.push(fallback);
    if (record.kind === 'video') {
      if (job.frames && job.frames.sheets.length > 0) {
        lines.push('Contact sheets (frames sampled over the clip):');
        for (const sheet of job.frames.sheets) lines.push(sheet.path);
      } else if (job.framesError) {
        lines.push(`No contact sheets: ${oneLine(job.framesError)}`);
      }
    }
    for (const failed of job.failed) {
      lines.push(`Output ${failed.index} failed: ${oneLine(failed.error)}`);
    }
    const cost = money(record.costUsd);
    if (cost) lines.push(`Cost: ${cost}.`);
    lines.push(
      record.kind === 'video'
        ? 'Open the video if your file tools can read video; otherwise read the contact sheets.'
        : 'Read the files to look at them.'
    );
  } else if (record.status === 'failed') {
    lines.push(`[Maestro media job ${record.id}: failed]`);
    lines.push(oneLine(record.error ?? 'OpenRouter gave no reason.'));
  } else if (record.status === 'cancelled') {
    lines.push(`[Maestro media job ${record.id}: cancelled]`);
  } else {
    lines.push(`[Maestro media job ${record.id}: running]`);
    lines.push(`Call media_job with job_id "${record.id}" to wait for it.`);
  }
  return lines.join('\n');
}
