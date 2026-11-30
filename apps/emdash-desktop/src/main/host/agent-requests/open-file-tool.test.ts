import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileOpenAck } from '@core/features/editor/api/contract';
import { fileOpenHub } from '@core/features/editor/node/open-file-hub';
import { AgentRequestServer, type AgentRequestScope } from './agent-request-server';

/** Folders the fake workspace identity service points at; filled in before the tests run. */
const folders = vi.hoisted(() => ({ worktree: '', project: '' }));

vi.mock('@main/bootstrap/core/service-instances', () => ({
  getWorkspaceIdentityService: () => ({
    resolve: async (workspaceId: string) =>
      workspaceId === 'ws1'
        ? { workspaceId, host: LOCAL_HOST_REF, path: folders.worktree, projectId: 'p1' }
        : null,
    resolveProject: async (projectId: string) =>
      projectId === 'p1'
        ? { workspaceId: 'repo', host: LOCAL_HOST_REF, path: folders.project, projectId }
        : null,
  }),
}));

const { openFileSessionTool } = await import('./open-file-tool');
const { showMarkdownSessionTool } = await import('./show-markdown-tool');

const scope: AgentRequestScope = {
  conversationId: 'c1',
  projectId: 'p1',
  taskId: 't1',
  workspaceId: 'ws1',
  name: 'Nova',
};

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

function post(port: number, body: unknown, headers: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve(data));
      }
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

type ToolReply = { content: Array<{ type: string; text: string }>; isError?: boolean };

describe('open_file on the maestro MCP server', () => {
  let root: string;
  let server: AgentRequestServer;
  let port: number;
  let auth: Record<string, string>;
  const open = vi.spyOn(fileOpenHub, 'open');

  const call = async (
    args: Record<string, unknown>,
    headers: Record<string, string> = auth
  ): Promise<ToolReply> => {
    const body = await post(
      port,
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'open_file', arguments: args },
      },
      headers
    );
    return JSON.parse(body).result;
  };

  beforeAll(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'open-file-tool-')));
    folders.project = path.join(root, 'project');
    folders.worktree = path.join(root, 'worktree');
    await mkdir(folders.worktree, { recursive: true });
    await mkdir(folders.project, { recursive: true });
    await writeFile(path.join(folders.worktree, '.env.example'), 'API_KEY=\n');
    await writeFile(path.join(root, '.env'), 'SECRET=1\n');
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    open.mockReset();
    open.mockImplementation(
      async ({ file, present }): Promise<FileOpenAck> =>
        present
          ? { outcome: 'opened', message: `Opened ${file.title} for the developer.` }
          : { outcome: 'offered', message: `${file.title} is offered to the developer.` }
    );
    server = new AgentRequestServer(
      async () => ({ accepted: true, message: 'accepted' }),
      logger,
      undefined,
      [showMarkdownSessionTool, openFileSessionTool]
    );
    auth = (await server.register(scope)).headers;
    port = server.listeningPort;
  });

  afterEach(() => server.stop());

  it('is listed after show_markdown and named in the instructions', async () => {
    const tools: Array<{ name: string; inputSchema: object; annotations: object }> = JSON.parse(
      await post(port, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, auth)
    ).result.tools;
    expect(tools.map((tool) => tool.name)).toEqual([
      'conductor_request',
      'show_markdown',
      'open_file',
    ]);
    expect(tools[2]?.inputSchema).toMatchObject({ type: 'object', required: ['path'] });
    expect(tools[2]?.annotations).toEqual({
      title: 'Open a file for the developer to edit',
      readOnlyHint: false,
      openWorldHint: false,
    });

    const init = JSON.parse(
      await post(port, { jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }, auth)
    ).result;
    expect(init.instructions).toContain('show_markdown');
    expect(init.instructions).toContain('open_file');
  });

  it("opens a file from the caller's working directory by default", async () => {
    const reply = await call({ path: '.env.example', line: 1 });
    expect(reply).toEqual({
      content: [{ type: 'text', text: 'Opened .env.example for the developer.' }],
    });
    expect(open).toHaveBeenCalledWith({
      conversationId: 'c1',
      file: {
        projectId: 'p1',
        workspaceId: 'ws1',
        taskId: 't1',
        path: path.join(folders.worktree, '.env.example'),
        title: '.env.example',
      },
      present: true,
      line: 1,
    });
  });

  it('creates a missing .env.local when asked and says so', async () => {
    const reply = await call({ path: '.env.local', create: true });
    expect(reply.isError).toBeUndefined();
    expect(reply.content[0]?.text).toBe(
      'Created an empty .env.local. Opened .env.local for the developer.'
    );
  });

  it('refuses a file outside the folders and a missing one without create', async () => {
    const outside = await call({ path: '../.env' });
    expect(outside.isError).toBe(true);
    expect(outside.content[0]?.text).toContain('outside');
    const missing = await call({ path: 'nope.env' });
    expect(missing.isError).toBe(true);
    expect(missing.content[0]?.text).toContain('There is no file at');
    expect(open).not.toHaveBeenCalled();
  });

  it("acts for the token's conversation, never for ids in the arguments", async () => {
    await call({ path: '.env.example', conversationId: 'c2', projectId: 'p2', workspaceId: 'ws2' });
    expect(open.mock.calls[0]?.[0]).toMatchObject({
      conversationId: 'c1',
      file: { projectId: 'p1', workspaceId: 'ws1', taskId: 't1' },
    });
  });
});
