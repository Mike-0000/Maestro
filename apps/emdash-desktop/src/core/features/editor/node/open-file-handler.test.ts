import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { err, ok } from '@emdash/shared';
import { describe, expect, it, vi } from 'vitest';
import type { FileOpenAck, FileOpenRequest } from '../api/contract';
import { createOpenFileHandler, type OpenFileCaller } from './open-file-handler';
import { FileOpenHub } from './open-file-hub';
import { WorkspaceFileAccess } from './workspace-file-access';

const caller: OpenFileCaller = {
  conversationId: 'c1',
  projectId: 'p1',
  taskId: 't1',
  workspaceId: 'ws1',
};

function setup(
  ack: FileOpenAck = { outcome: 'opened', message: 'Opened .env.local.' },
  created = false
) {
  const checkFile = vi.fn(async (input: { path: string; create?: boolean }) =>
    input.path.includes('secret')
      ? err({ code: 'outside-roots' as const, message: 'That file is outside.' })
      : ok({
          path: `/repo/${input.path}`,
          name: input.path.split('/').at(-1) ?? input.path,
          created,
        })
  );
  const open = vi.fn(async (_input: Omit<FileOpenRequest, 'id' | 'at'>) => ack);
  return {
    checkFile,
    open,
    handle: createOpenFileHandler({ access: { checkFile }, hub: { open } }),
  };
}

describe('open_file handler', () => {
  it("checks the path against the caller's workspace and hands the file to the window", async () => {
    const { handle, checkFile, open } = setup();
    const result = await handle(caller, { path: '.env.local', line: 3 });

    expect(checkFile).toHaveBeenCalledWith({
      projectId: 'p1',
      workspaceId: 'ws1',
      path: '.env.local',
      create: false,
    });
    expect(open).toHaveBeenCalledWith({
      conversationId: 'c1',
      file: {
        projectId: 'p1',
        workspaceId: 'ws1',
        taskId: 't1',
        path: '/repo/.env.local',
        title: '.env.local',
      },
      present: true,
      line: 3,
    });
    expect(result).toEqual({ ok: true, message: 'Opened .env.local.' });
  });

  it('only offers the file when present is false, and uses the given title', async () => {
    const { handle, open } = setup({ outcome: 'offered', message: 'Offered.' });
    const result = await handle(caller, { path: 'a.toml', present: false, title: 'Settings' });
    expect(open.mock.calls[0]?.[0]).toMatchObject({ present: false, file: { title: 'Settings' } });
    expect(open.mock.calls[0]?.[0]).not.toHaveProperty('line');
    expect(result).toEqual({ ok: true, message: 'Offered.' });
  });

  it('passes create through and says when the file was created', async () => {
    const { handle, checkFile } = setup({ outcome: 'opened', message: 'Opened .env.local.' }, true);
    const result = await handle(caller, { path: '.env.local', create: true });
    expect(checkFile.mock.calls[0]?.[0]).toMatchObject({ create: true });
    expect(result).toEqual({
      ok: true,
      message: 'Created an empty .env.local. Opened .env.local.',
    });
  });

  it('refuses bad arguments, a session without a workspace, and a refused path', async () => {
    const { handle, open } = setup();
    expect((await handle(caller, {})).ok).toBe(false);
    expect((await handle(caller, { path: 'a', line: -1 })).ok).toBe(false);
    const { workspaceId: _ignored, ...bare } = caller;
    expect(await handle(bare, { path: '.env.local' })).toEqual({
      ok: false,
      message: 'This session has no workspace, so it has no files to open.',
    });
    expect(await handle(caller, { path: 'secret.txt' })).toEqual({
      ok: false,
      message: 'That file is outside.',
    });
    expect(open).not.toHaveBeenCalled();
  });

  it('reports a window that could not open the file as an error', async () => {
    const { handle } = setup({ outcome: 'failed', message: 'Maestro did not pick the file up.' });
    expect(await handle(caller, { path: '.env.local' })).toEqual({
      ok: false,
      message: 'Maestro did not pick the file up.',
    });
  });
});

describe('FileOpenHub', () => {
  const file = {
    projectId: 'p1',
    workspaceId: 'ws1',
    taskId: 't1',
    path: '/repo/.env.local',
    title: '.env.local',
  };

  it("resolves an open with the window's acknowledgement", async () => {
    const emitted: FileOpenRequest[] = [];
    const hub = new FileOpenHub((request) => emitted.push(request), 1_000);
    const pending = hub.open({ conversationId: 'c1', file, present: true, line: 2 });
    const [request] = emitted;
    expect(request).toMatchObject({ conversationId: 'c1', file, present: true, line: 2 });
    expect(request?.id).toMatch(/^f-[a-f0-9]{6}$/);

    expect(hub.acknowledge(request?.id ?? '', { outcome: 'opened', message: 'Opened.' })).toBe(
      true
    );
    expect(await pending).toEqual({ outcome: 'opened', message: 'Opened.' });
    expect(hub.acknowledge(request?.id ?? '', { outcome: 'opened', message: 'Again.' })).toBe(
      false
    );
  });

  it('reports the file as not opened when no window answers', async () => {
    const emitted: FileOpenRequest[] = [];
    const hub = new FileOpenHub((request) => emitted.push(request), 5);
    const ack = await hub.open({ file, present: false });
    expect(ack.outcome).toBe('failed');
    expect(ack.message).toContain('did not pick the file up');
    expect(hub.acknowledge(emitted[0]?.id ?? '', { outcome: 'opened', message: 'Late.' })).toBe(
      false
    );
  });
});

describe('open_file handler with the real access check', () => {
  it('hands an image and an HTML page to the window, and refuses other binaries', async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'open-file-handler-')));
    try {
      await writeFile(path.join(root, 'chart.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
      await writeFile(path.join(root, 'report.html'), '<h1>Report</h1>\n');
      await writeFile(path.join(root, 'tool.exe'), Buffer.from([0x4d, 0x5a, 0x00]));
      const access = new WorkspaceFileAccess({
        resolve: async (workspaceId) =>
          workspaceId === 'ws1'
            ? { workspaceId, host: LOCAL_HOST_REF, path: root, projectId: 'p1' }
            : null,
        resolveProject: async () => null,
      });
      const open = vi.fn(
        async (_input: Omit<FileOpenRequest, 'id' | 'at'>): Promise<FileOpenAck> => ({
          outcome: 'opened',
          message: 'Opened.',
        })
      );
      const handle = createOpenFileHandler({ access, hub: { open } });

      expect(await handle(caller, { path: 'chart.png' })).toEqual({ ok: true, message: 'Opened.' });
      expect(await handle(caller, { path: 'report.html' })).toEqual({
        ok: true,
        message: 'Opened.',
      });
      expect(open.mock.calls.map(([input]) => input.file.path)).toEqual([
        path.join(root, 'chart.png'),
        path.join(root, 'report.html'),
      ]);
      const exe = await handle(caller, { path: 'tool.exe' });
      expect(exe.ok).toBe(false);
      expect(exe.message).toMatch(/binary/);
      expect((await handle(caller, { path: 'new.png', create: true })).ok).toBe(false);
      expect(open).toHaveBeenCalledTimes(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
