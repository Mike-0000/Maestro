import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GenerationRecord, ReviewRecord } from '../api/types';
import { MediaStore, mediaDirOf } from './media-store';

let workspace: string;
const store = new MediaStore();

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(path.join(os.tmpdir(), 'media-store-')));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function generation(id: string, overrides: Partial<GenerationRecord> = {}): GenerationRecord {
  return {
    schemaVersion: 1,
    id,
    kind: 'image',
    status: 'completed',
    createdAt: '2026-12-18T10:00:00.000Z',
    conversationId: 'c1',
    taskId: 't1',
    projectId: 'p1',
    request: { prompt: 'a fox', model: 'm', n: 1, references: [] },
    outputs: [
      {
        index: 1,
        status: 'ok',
        path: `.maestro/media/generations/${id}/${id}-1.png`,
        mediaType: 'image/png',
        bytes: 3,
      },
      { index: 2, status: 'failed', error: 'Provider returned error' },
    ],
    costUsd: 0.04,
    ...overrides,
  };
}

function review(id: string, createdAt: string): ReviewRecord {
  return {
    schemaVersion: 1,
    id,
    title: 'Logos',
    createdAt,
    conversationId: 'c1',
    taskId: 't1',
    projectId: 'p1',
    workspaceId: 'ws1',
    agentName: 'Agent',
    round: 1,
    items: [{ id: 'a', path: 'art/a.png', kind: 'image' }],
    status: 'pending',
  };
}

describe('MediaStore.ensureMediaDir', () => {
  it('writes a .gitignore of `*` once and leaves an edited one alone', async () => {
    const dir = await store.ensureMediaDir(workspace);
    expect(dir.success && dir.data).toBe(mediaDirOf(workspace));
    const ignore = path.join(mediaDirOf(workspace), '.gitignore');
    expect(await readFile(ignore, 'utf8')).toBe('*\n');
    await writeFile(ignore, '*\n!keep.png\n');
    await store.ensureMediaDir(workspace);
    expect(await readFile(ignore, 'utf8')).toBe('*\n!keep.png\n');
  });
});

describe('MediaStore generations', () => {
  it('round-trips a record and writes outputs into the generation folder', async () => {
    const id = 'g-20261218-abc123';
    const dir = await store.newGenerationDir(workspace, id);
    expect(dir.success && dir.data).toBe(path.join(mediaDirOf(workspace), 'generations', id));
    expect((await store.writeGeneration(workspace, generation(id))).success).toBe(true);
    expect(await store.readGeneration(workspace, id)).toEqual(generation(id));

    const output = await store.writeOutput(workspace, id, `${id}-1.png`, new Uint8Array([1, 2, 3]));
    expect(output.success && output.data.stored).toBe(
      `.maestro/media/generations/${id}/${id}-1.png`
    );
    expect(output.success && [...(await readFile(output.data.path))]).toEqual([1, 2, 3]);
  });

  it('keeps the last of several writes in flight', async () => {
    const id = 'g-20261218-abc123';
    await store.newGenerationDir(workspace, id);
    await Promise.all(
      [0.01, 0.02, 0.03].map((cost) =>
        store.writeGeneration(workspace, generation(id, { costUsd: cost }))
      )
    );
    expect((await store.readGeneration(workspace, id))?.costUsd).toBe(0.03);
  });

  it('refuses ids and file names that are not its own', async () => {
    expect(await store.readGeneration(workspace, '../../etc')).toBeNull();
    expect((await store.newGenerationDir(workspace, 'g-1')).success).toBe(false);
    const id = 'g-20261218-abc123';
    for (const name of ['../x.png', 'a/b.png', '.hidden', '']) {
      const result = await store.writeOutput(workspace, id, name, new Uint8Array([1]));
      expect(!result.success && result.error.code).toBe('write-failed');
    }
    const bad = await store.writeGeneration(workspace, {
      ...generation(id),
      status: 'odd',
    } as never);
    expect(!bad.success && bad.error.code).toBe('write-failed');
  });

  it('returns null for a record that is missing or unreadable', async () => {
    const id = 'g-20261218-ffffff';
    expect(await store.readGeneration(workspace, id)).toBeNull();
    await store.newGenerationDir(workspace, id);
    await writeFile(path.join(store.generationDir(workspace, id), 'generation.json'), '{ nope');
    expect(await store.readGeneration(workspace, id)).toBeNull();
  });

  it('finds the generation and output a stored or absolute path came from', async () => {
    const id = 'g-20261218-abc123';
    await store.newGenerationDir(workspace, id);
    await store.writeGeneration(workspace, generation(id));
    const relative = `.maestro/media/generations/${id}/${id}-1.png`;
    expect(await store.generationForPath(workspace, relative)).toEqual({
      record: generation(id),
      index: 1,
    });
    const absolute = path.join(workspace, ...relative.split('/'));
    expect((await store.generationForPath(workspace, absolute))?.index).toBe(1);
    expect(
      await store.generationForPath(workspace, `.maestro/media/generations/${id}/x.png`)
    ).toBeNull();
    expect(await store.generationForPath(workspace, 'art/a.png')).toBeNull();
  });
});

describe('MediaStore reviews', () => {
  it('writes, reads and lists reviews oldest first', async () => {
    const later = review('r-20261218-bbbbbb', '2026-12-18T11:00:00.000Z');
    const earlier = review('r-20261218-aaaaaa', '2026-12-18T10:00:00.000Z');
    expect((await store.writeReview(workspace, later)).success).toBe(true);
    expect((await store.writeReview(workspace, earlier)).success).toBe(true);
    expect(await store.readReview(workspace, later.id)).toEqual(later);
    await writeFile(path.join(mediaDirOf(workspace), 'reviews', 'notes.json'), '{}');
    expect((await store.listReviews(workspace)).map((item) => item.id)).toEqual([
      earlier.id,
      later.id,
    ]);
    // The folder's .gitignore came with the first review.
    expect(await readFile(path.join(mediaDirOf(workspace), '.gitignore'), 'utf8')).toBe('*\n');
  });

  it('lists nothing before any review and refuses a bad id', async () => {
    expect(await store.listReviews(workspace)).toEqual([]);
    expect(await store.readReview(workspace, '../x')).toBeNull();
    const bad = await store.writeReview(workspace, review('nope', '2026-12-18T10:00:00.000Z'));
    expect(!bad.success && bad.error.code).toBe('write-failed');
  });
});

describe('MediaStore view snapshots', () => {
  const reviewId = 'r-20261218-ab12cd';
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

  it('writes item-<id>-<n>.png with the next free n, under the ignored media folder', async () => {
    const first = await store.writeViewSnapshot(workspace, reviewId, '1', png);
    expect(first).toEqual({
      success: true,
      data: `.maestro/media/views/${reviewId}/item-1-1.png`,
    });
    const second = await store.writeViewSnapshot(workspace, reviewId, '1', png);
    expect(second.success && second.data).toBe(`.maestro/media/views/${reviewId}/item-1-2.png`);
    const other = await store.writeViewSnapshot(workspace, reviewId, '2', png);
    expect(other.success && other.data).toBe(`.maestro/media/views/${reviewId}/item-2-1.png`);
    const file = path.join(mediaDirOf(workspace), 'views', reviewId, 'item-1-2.png');
    expect(new Uint8Array(await readFile(file))).toEqual(png);
    expect(await readFile(path.join(mediaDirOf(workspace), '.gitignore'), 'utf8')).toBe('*\n');
  });

  it('continues after the highest number on disk', async () => {
    const dir = path.join(mediaDirOf(workspace), 'views', reviewId);
    await store.writeViewSnapshot(workspace, reviewId, '1', png);
    await writeFile(path.join(dir, 'item-1-7.png'), png);
    await writeFile(path.join(dir, 'item-11-9.png'), png);
    const next = await store.writeViewSnapshot(workspace, reviewId, '1', png);
    expect(next.success && next.data).toBe(`.maestro/media/views/${reviewId}/item-1-8.png`);
  });

  it('refuses review and item ids that are not its own', async () => {
    for (const [review, item] of [
      ['../x', '1'],
      [reviewId, '../1'],
      [reviewId, ''],
      [reviewId, 'a/b'],
    ] as const) {
      const result = await store.writeViewSnapshot(workspace, review, item, png);
      expect(!result.success && result.error.code).toBe('write-failed');
    }
  });
});
