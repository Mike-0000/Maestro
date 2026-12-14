import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createLocalUpdateService,
  findRetiredTasks,
  isExpectedRepositoryError,
} from './local-update-service';

const logs = vi.hoisted(() => ({ warn: vi.fn(), debug: vi.fn() }));

vi.mock('@emdash/shared/logger', async (original) => ({
  ...(await original<object>()),
  log: { warn: logs.warn, debug: logs.debug, info: vi.fn(), error: vi.fn() },
}));

describe('reconcile', () => {
  const savedEnv = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG: process.env.XDG_STATE_HOME };
  let root = '';

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'chorus-reconcile-'));
    // Keep the real coordinator's state out of this machine's profile.
    process.env.LOCALAPPDATA = join(root, 'state');
    process.env.XDG_STATE_HOME = join(root, 'state');
    logs.warn.mockReset();
    logs.debug.mockReset();
  });

  afterEach(async () => {
    process.env.LOCALAPPDATA = savedEnv.LOCALAPPDATA;
    process.env.XDG_STATE_HOME = savedEnv.XDG;
    await rm(root, { recursive: true, force: true });
  });

  function projectsDb(rows: Array<{ id: string; path: string }>) {
    const chain: Record<string, unknown> = {};
    for (const method of ['select', 'from', 'innerJoin']) chain[method] = () => chain;
    chain.where = async () => rows;
    return chain as never;
  }

  it('skips projects that are not Git checkouts or no longer exist, quietly', async () => {
    const plainFolder = await mkdtemp(join(root, 'not-git-'));
    const service = createLocalUpdateService(
      projectsDb([
        { id: 'plain', path: plainFolder },
        { id: 'missing', path: join(root, 'removed-folder') },
      ]),
      {} as never,
      { getActiveSessionSummary: vi.fn() }
    );

    await expect(service.reconcile()).resolves.toBeUndefined();

    expect(logs.warn).not.toHaveBeenCalled();
    expect(logs.debug).toHaveBeenCalledTimes(2);
  });
});

describe('isExpectedRepositoryError', () => {
  it('treats missing, unreachable and non-Git folders as expected', () => {
    expect(isExpectedRepositoryError({ code: 'REPOSITORY_UNAVAILABLE' })).toBe(true);
    expect(
      isExpectedRepositoryError(new Error('Repository folder is unavailable: C:/gone (ENOENT).'))
    ).toBe(true);
    expect(
      isExpectedRepositoryError({ stderr: 'fatal: not a git repository (or any parent)' })
    ).toBe(true);
    expect(
      isExpectedRepositoryError(new Error('fatal: Unable to read current working directory'))
    ).toBe(true);
  });

  it('keeps other failures visible', () => {
    expect(isExpectedRepositoryError(new Error('database is locked'))).toBe(false);
    // The folder passed the probe, so this means Git itself is not installed.
    const gitMissing = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
    expect(isExpectedRepositoryError(gitMissing)).toBe(false);
    expect(isExpectedRepositoryError(null)).toBe(false);
  });
});

const enrolled = (taskId: string, worktreePath = `C:/worktrees/${taskId}`) => ({
  taskId,
  projectId: 'project-a',
  worktreePath,
});

const row = (id: string, overrides: { archivedAt?: string; deletedAt?: string } = {}) => ({
  id,
  projectId: 'project-a',
  archivedAt: overrides.archivedAt ?? null,
  deletedAt: overrides.deletedAt ?? null,
});

describe('findRetiredTasks', () => {
  it('retires enrolled work whose task was archived or deleted and keeps active tasks', async () => {
    const retired = await findRetiredTasks(
      [enrolled('active'), enrolled('archived'), enrolled('soft-deleted')],
      [
        row('active'),
        row('archived', { archivedAt: '2026-09-26T00:00:00Z' }),
        row('soft-deleted', { archivedAt: '2026-09-26T00:00:00Z', deletedAt: '2026-09-26' }),
      ],
      async () => true
    );

    expect(retired.map(({ task, reason }) => [task.taskId, reason])).toEqual([
      ['archived', 'archived'],
      ['soft-deleted', 'deleted'],
    ]);
  });

  it('treats a task unknown to this profile as deleted only when its worktree is gone', async () => {
    const retired = await findRetiredTasks(
      [enrolled('other-clone', 'C:/worktrees/present'), enrolled('removed', 'C:/worktrees/gone')],
      [],
      async (path) => path === 'C:/worktrees/present'
    );

    expect(retired.map(({ task, reason }) => [task.taskId, reason])).toEqual([
      ['removed', 'deleted'],
    ]);
  });

  it('ignores a row that belongs to a different project', async () => {
    const retired = await findRetiredTasks(
      [enrolled('shared-id')],
      [{ ...row('shared-id', { archivedAt: '2026-09-26' }), projectId: 'project-b' }],
      async () => false
    );

    expect(retired).toEqual([]);
  });
});
