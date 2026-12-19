import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { err, ok, type Result } from '@emdash/shared';
import { toStoredPath } from '../api/media-paths';
import {
  generationRecordSchema,
  MEDIA_DIR,
  reviewRecordSchema,
  type GenerationRecord,
  type MediaError,
  type ReviewRecord,
} from '../api/types';
import type { MediaStorePort } from './ports';

/**
 * The media folder inside a workspace (`.maestro/media`): generated files, their
 * `generation.json` sidecars, and review records. Ids are checked against their format before
 * they become path segments, and every JSON write is atomic (`<file>.tmp`, then rename) with one
 * write at a time per file.
 */

const GENERATION_ID = /^g-\d{8}-[0-9a-f]{6}$/u;
const REVIEW_ID = /^r-\d{8}-[0-9a-f]{6}$/u;
/** A file name the service writes into a generation folder. */
const OUTPUT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/u;
/** A review item id as it may appear in a snapshot file name. */
const ITEM_ID = /^[A-Za-z0-9_-]{1,40}$/u;
/** Snapshots kept per item, pinned or not: a bound on what a window can write. */
const MAX_SNAPSHOTS_PER_ITEM = 200;
const GITIGNORE = '*\n';

export function isGenerationId(id: string): boolean {
  return GENERATION_ID.test(id);
}

export function isReviewId(id: string): boolean {
  return REVIEW_ID.test(id);
}

/** `<workspace>/.maestro/media`. */
export function mediaDirOf(workspacePath: string): string {
  return path.join(workspacePath, ...MEDIA_DIR.split('/'));
}

/** An absolute native path for a path stored relative to the workspace (absolute ones pass). */
export function absoluteOf(workspacePath: string, stored: string): string {
  return path.isAbsolute(stored) ? stored : path.join(workspacePath, ...stored.split('/'));
}

function writeFailed(what: string): Result<never, MediaError> {
  return err({ code: 'write-failed', message: `Maestro could not write ${what}.` });
}

export class MediaStore implements MediaStorePort {
  private readonly chains = new Map<string, Promise<unknown>>();

  /** Creates the media folder and its `.gitignore` (`*`), which is never overwritten. */
  async ensureMediaDir(workspacePath: string): Promise<Result<string, MediaError>> {
    const dir = mediaDirOf(workspacePath);
    try {
      await mkdir(dir, { recursive: true });
    } catch {
      return writeFailed(`the media folder ${dir}`);
    }
    try {
      await writeFile(path.join(dir, '.gitignore'), GITIGNORE, { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'EEXIST') {
        return writeFailed(`${path.join(dir, '.gitignore')}`);
      }
    }
    return ok(dir);
  }

  generationDir(workspacePath: string, genId: string): string {
    return path.join(mediaDirOf(workspacePath), 'generations', genId);
  }

  async newGenerationDir(
    workspacePath: string,
    genId: string
  ): Promise<Result<string, MediaError>> {
    if (!isGenerationId(genId)) return writeFailed(`a folder for the job id "${genId}"`);
    const ensured = await this.ensureMediaDir(workspacePath);
    if (!ensured.success) return ensured;
    const dir = this.generationDir(workspacePath, genId);
    try {
      await mkdir(dir, { recursive: true });
      return ok(dir);
    } catch {
      return writeFailed(`the folder ${dir}`);
    }
  }

  async readGeneration(workspacePath: string, genId: string): Promise<GenerationRecord | null> {
    if (!isGenerationId(genId)) return null;
    const file = path.join(this.generationDir(workspacePath, genId), 'generation.json');
    return readJson(file, (raw) => {
      const parsed = generationRecordSchema.safeParse(raw);
      return parsed.success && parsed.data.id === genId ? parsed.data : null;
    });
  }

  async writeGeneration(
    workspacePath: string,
    record: GenerationRecord
  ): Promise<Result<void, MediaError>> {
    const parsed = generationRecordSchema.safeParse(record);
    if (!parsed.success || !isGenerationId(record.id)) {
      return writeFailed(`the record of job ${record.id}`);
    }
    const dir = this.generationDir(workspacePath, record.id);
    return this.writeJson(path.join(dir, 'generation.json'), parsed.data);
  }

  /** Writes a generated file into its generation folder; returns its absolute and stored path. */
  async writeOutput(
    workspacePath: string,
    genId: string,
    fileName: string,
    bytes: Uint8Array
  ): Promise<Result<{ path: string; stored: string }, MediaError>> {
    if (!isGenerationId(genId) || !OUTPUT_NAME.test(fileName) || fileName.includes('..')) {
      return writeFailed(`the file "${fileName}"`);
    }
    const dir = this.generationDir(workspacePath, genId);
    const file = path.join(dir, fileName);
    try {
      await mkdir(dir, { recursive: true });
      await writeAtomic(file, bytes);
    } catch {
      return writeFailed(file);
    }
    return ok({ path: file, stored: toStoredPath(workspacePath, file) });
  }

  async generationForPath(
    workspacePath: string,
    stored: string
  ): Promise<{ record: GenerationRecord; index: number } | null> {
    const relative = toStoredPath(workspacePath, stored).replace(/\\/gu, '/');
    const match = new RegExp(`^${escapeRegExp(MEDIA_DIR)}/generations/([^/]+)/([^/]+)$`, 'iu').exec(
      relative
    );
    if (!match?.[1]) return null;
    const record = await this.readGeneration(workspacePath, match[1]);
    if (!record) return null;
    const target = relative.toLowerCase();
    const output = record.outputs.find(
      (item) => item.status === 'ok' && item.path?.toLowerCase() === target
    );
    return output ? { record, index: output.index } : null;
  }

  /**
   * Writes the PNG of a view pinned on a review item to
   * `.maestro/media/views/<reviewId>/item-<itemId>-<n>.png` with the next free `n`; returns its
   * stored path. Callers serialize writes per review.
   */
  async writeViewSnapshot(
    workspacePath: string,
    reviewId: string,
    itemId: string,
    bytes: Uint8Array
  ): Promise<Result<string, MediaError>> {
    if (!isReviewId(reviewId) || !ITEM_ID.test(itemId)) {
      return writeFailed(`a snapshot for item "${itemId}"`);
    }
    const ensured = await this.ensureMediaDir(workspacePath);
    if (!ensured.success) return ensured;
    const dir = path.join(mediaDirOf(workspacePath), 'views', reviewId);
    let names: string[];
    try {
      await mkdir(dir, { recursive: true });
      names = await readdir(dir);
    } catch {
      return writeFailed(`the folder ${dir}`);
    }
    const pattern = new RegExp(`^item-${escapeRegExp(itemId)}-(\\d+)\\.png$`, 'iu');
    let last = 0;
    let existing = 0;
    for (const name of names) {
      const n = Number(pattern.exec(name)?.[1] ?? Number.NaN);
      if (!Number.isSafeInteger(n)) continue;
      existing += 1;
      last = Math.max(last, n);
    }
    if (existing >= MAX_SNAPSHOTS_PER_ITEM) {
      return err({
        code: 'write-failed',
        message: `Item ${itemId} already has ${existing} view snapshots; Maestro keeps up to ${MAX_SNAPSHOTS_PER_ITEM}.`,
      });
    }
    const file = path.join(dir, `item-${itemId}-${last + 1}.png`);
    try {
      await writeAtomic(file, bytes);
    } catch {
      return writeFailed(file);
    }
    return ok(toStoredPath(workspacePath, file));
  }

  async readReview(workspacePath: string, reviewId: string): Promise<ReviewRecord | null> {
    if (!isReviewId(reviewId)) return null;
    return readJson(this.reviewFile(workspacePath, reviewId), (raw) => {
      const parsed = reviewRecordSchema.safeParse(raw);
      return parsed.success && parsed.data.id === reviewId ? parsed.data : null;
    });
  }

  async writeReview(
    workspacePath: string,
    review: ReviewRecord
  ): Promise<Result<void, MediaError>> {
    const parsed = reviewRecordSchema.safeParse(review);
    if (!parsed.success || !isReviewId(review.id)) {
      return writeFailed(`the review ${review.id}`);
    }
    const ensured = await this.ensureMediaDir(workspacePath);
    if (!ensured.success) return ensured;
    return this.writeJson(this.reviewFile(workspacePath, review.id), parsed.data);
  }

  /** Every readable review of the workspace, oldest first. */
  async listReviews(workspacePath: string): Promise<ReviewRecord[]> {
    let names: string[];
    try {
      names = await readdir(path.join(mediaDirOf(workspacePath), 'reviews'));
    } catch {
      return [];
    }
    const ids = names
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length))
      .filter(isReviewId);
    const reviews = await Promise.all(ids.map((id) => this.readReview(workspacePath, id)));
    return reviews
      .filter((review): review is ReviewRecord => review !== null)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  private reviewFile(workspacePath: string, reviewId: string): string {
    return path.join(mediaDirOf(workspacePath), 'reviews', `${reviewId}.json`);
  }

  /** One write at a time per file, each atomic; a failed write does not block the next. */
  private writeJson(file: string, value: unknown): Promise<Result<void, MediaError>> {
    const key = path.resolve(file).toLowerCase();
    const previous = this.chains.get(key) ?? Promise.resolve();
    const run = previous.then(async (): Promise<Result<void, MediaError>> => {
      try {
        await mkdir(path.dirname(file), { recursive: true });
        await writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
        return ok(undefined);
      } catch {
        return writeFailed(file);
      }
    });
    this.chains.set(key, run);
    void run.then(() => {
      if (this.chains.get(key) === run) this.chains.delete(key);
    });
    return run;
  }
}

async function writeAtomic(file: string, data: string | Uint8Array): Promise<void> {
  const temp = `${file}.tmp`;
  try {
    await writeFile(temp, data);
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readJson<T>(file: string, parse: (raw: unknown) => T | null): Promise<T | null> {
  try {
    return parse(JSON.parse(await readFile(file, 'utf8')));
  } catch {
    return null;
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}
