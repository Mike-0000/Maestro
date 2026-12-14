import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PluginFs } from '@emdash/core/services/agent-plugins/api/plugins';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { provider } from './index';
import { OH_MY_PI_EXTENSION_CONTENT } from './plugin-file';

// Node 24 has `stripTypeScriptTypes`; the pinned @types/node does not declare it yet.
const { stripTypeScriptTypes } = nodeModule as unknown as {
  stripTypeScriptTypes: (code: string) => string;
};

function createMemoryFs(): PluginFs & { files: Map<string, string> } {
  const files = new Map<string, string>();

  return {
    files,
    async read(path) {
      return files.get(path) ?? null;
    },
    async write(path, content) {
      files.set(path, content);
    },
    async delete(path) {
      files.delete(path);
    },
    async exists(path) {
      return files.has(path);
    },
    async list(path) {
      return [...files.keys()].filter((file) => file.startsWith(path));
    },
  };
}

describe('oh-my-pi plugin hooks', () => {
  it('resolves the OMP agent directory from its documented environment hierarchy', () => {
    const resolveConfigRoot = provider.behavior.plugins?.resolveConfigRoot;
    expect(resolveConfigRoot).toBeDefined();

    expect(resolveConfigRoot?.({ env: {}, homeDir: '/home/ada', platform: 'linux' })).toBe(
      '/home/ada/.omp/agent'
    );
    expect(
      resolveConfigRoot?.({
        env: { PI_CONFIG_DIR: '.custom-omp' },
        homeDir: '/home/ada',
        platform: 'linux',
      })
    ).toBe('/home/ada/.custom-omp/agent');
    expect(
      resolveConfigRoot?.({
        env: {
          PI_CODING_AGENT_DIR: '/configs/omp-agent',
          PI_CONFIG_DIR: '.ignored',
        },
        homeDir: '/home/ada',
        platform: 'linux',
      })
    ).toBe('/configs/omp-agent');
  });

  it('installs the OMP extension and reinstalls it when the installed content differs', async () => {
    const fs = createMemoryFs();
    const plugins = provider.behavior.plugins!;

    const written = await plugins.installPlugin(fs, { kind: 'global' });

    expect(written).toEqual(['extensions/emdash-hook.ts']);
    expect(await fs.read('extensions/emdash-hook.ts')).toContain(OH_MY_PI_EXTENSION_CONTENT);
    expect(await plugins.isPluginInstalled(fs, { kind: 'global' })).toBe(true);

    // An older extension on disk reads as not installed, so the launch path rewrites it.
    fs.files.set('extensions/emdash-hook.ts', '// emdash-hook-config-version:1\nold');
    expect(await plugins.isPluginInstalled(fs, { kind: 'global' })).toBe(false);
  });
});

type Posted = { type: string; body: Record<string, unknown> };
type Handler = (event: Record<string, unknown>, ctx: unknown) => Promise<void> | void;

let moduleCounter = 0;

/** Loads the extension source as a fresh module (fresh latch) and runs it against a fake `pi`. */
async function loadExtension() {
  const dir = mkdtempSync(join(tmpdir(), 'omp-ext-'));
  const file = join(dir, `emdash-hook-${moduleCounter++}.mjs`);
  writeFileSync(file, stripTypeScriptTypes(OH_MY_PI_EXTENSION_CONTENT));
  const mod = (await import(/* @vite-ignore */ pathToFileURL(file).href)) as {
    default: (pi: unknown) => void;
  };
  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(name: string, handler: Handler) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
  };
  mod.default(pi);
  rmSync(dir, { recursive: true, force: true });
  return async (name: string, event: Record<string, unknown>, ctx: unknown) => {
    for (const handler of handlers.get(name) ?? []) await handler({ type: name, ...event }, ctx);
  };
}

function rootCtx(sessionFile = 'C:/omp/sessions/root.jsonl') {
  return {
    hasUI: true,
    agent: { kind: 'main' },
    sessionManager: { getSessionFile: () => sessionFile, getHeader: () => ({}) },
  };
}

function subCtx(sessionFile = 'C:/omp/sessions/root/0-task.jsonl') {
  return {
    hasUI: false,
    agent: { kind: 'sub' },
    sessionManager: {
      getSessionFile: () => sessionFile,
      getHeader: () => ({ parentSession: 'C:/omp/sessions/root.jsonl', forkTrigger: 'task' }),
    },
  };
}

const assistant = (...texts: string[]) => ({
  role: 'assistant',
  content: [
    { type: 'thinking', thinking: 'hmm' },
    ...texts.map((text) => ({ type: 'text', text })),
  ],
});

describe('oh-my-pi extension behaviour', () => {
  const posted: Posted[] = [];
  const originalFetch = globalThis.fetch;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    posted.length = 0;
    process.env.EMDASH_HOOK_PORT = '4000';
    process.env.EMDASH_HOOK_NONCE = 'nonce';
    process.env.EMDASH_PTY_ID = 'pty-1';
    globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      posted.push({
        type: headers['X-Emdash-Event-Type']!,
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response(null, { status: 200 });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = { ...originalEnv };
  });

  it('posts the root session file on session_start, never a subagent one', async () => {
    const emit = await loadExtension();

    await emit('session_start', {}, rootCtx());
    await emit('session_start', {}, subCtx());

    expect(posted).toEqual([
      { type: 'session', body: { providerSessionId: 'C:/omp/sessions/root.jsonl' } },
    ]);
  });

  it('posts start and exactly one stop with the final reply per root turn', async () => {
    const emit = await loadExtension();
    const root = rootCtx();

    await emit('agent_start', {}, root);
    await emit(
      'agent_end',
      { messages: [{ role: 'user', content: 'hi' }, assistant('Done.')] },
      root
    );
    await emit('agent_end', { messages: [assistant('again')] }, root);
    await emit('session_shutdown', {}, root);
    await emit('agent_start', {}, root);
    await emit('agent_end', { messages: [assistant('Part one.', 'Part two.')] }, root);

    expect(posted).toEqual([
      { type: 'start', body: {} },
      { type: 'stop', body: { message: 'Task completed', last_assistant_message: 'Done.' } },
      { type: 'start', body: {} },
      {
        type: 'stop',
        body: { message: 'Task completed', last_assistant_message: 'Part one.\n\nPart two.' },
      },
    ]);
  });

  it('ignores every subagent event, so a subagent cannot end or reopen the root turn', async () => {
    const emit = await loadExtension();
    const root = rootCtx();
    const sub = subCtx();

    await emit('agent_start', {}, root);
    await emit('session_start', {}, sub);
    await emit('agent_start', {}, sub);
    await emit('agent_end', { messages: [assistant('subagent result')] }, sub);
    await emit('session_shutdown', {}, sub);
    expect(posted.map((post) => post.type)).toEqual(['start']);

    await emit('agent_end', { messages: [assistant('Root reply.')] }, root);
    expect(posted.at(-1)).toEqual({
      type: 'stop',
      body: { message: 'Task completed', last_assistant_message: 'Root reply.' },
    });
  });

  it('recognises subagents by their task header or a missing UI on older omp builds', async () => {
    const emit = await loadExtension();
    const byHeader = { ...subCtx(), agent: undefined, hasUI: true };
    const byUi = { hasUI: false, sessionManager: { getSessionFile: () => 'sub.jsonl' } };

    await emit('agent_end', { messages: [assistant('a')] }, byHeader);
    await emit('agent_end', { messages: [assistant('b')] }, byUi);

    expect(posted).toEqual([]);
  });

  it('waits out a paused turn and omits the reply when the last assistant has no text', async () => {
    const emit = await loadExtension();
    const root = rootCtx();

    await emit('agent_start', {}, root);
    await emit('agent_end', { messages: [assistant('waiting')], willContinue: true }, root);
    expect(posted.map((post) => post.type)).toEqual(['start']);

    await emit(
      'agent_end',
      { messages: [assistant('earlier'), { role: 'assistant', content: [{ type: 'toolCall' }] }] },
      root
    );
    expect(posted.at(-1)).toEqual({ type: 'stop', body: { message: 'Task completed' } });
  });

  it('reports the root session file from session_stop without ending the turn', async () => {
    const emit = await loadExtension();
    const root = rootCtx();

    await emit('agent_start', {}, root);
    await emit('session_stop', { session_file: 'C:/omp/sessions/root.jsonl' }, root);

    expect(posted).toEqual([
      { type: 'start', body: {} },
      { type: 'session', body: { providerSessionId: 'C:/omp/sessions/root.jsonl' } },
    ]);
  });
});
