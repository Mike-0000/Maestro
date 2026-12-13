import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { queryCodexAppServer, type CodexAppServerProcess } from './codex-app-server';

/** A stand-in for `codex app-server`: records what it is sent and answers through `reply`. */
class FakeServer extends EventEmitter {
  readonly sent: Array<Record<string, unknown>> = [];
  readonly stdoutEmitter = new EventEmitter();
  readonly stdinEmitter = new EventEmitter();
  killed = 0;
  stdinEnded = 0;
  private pending = '';

  constructor(
    private readonly onRequest: (server: FakeServer, message: Record<string, unknown>) => void
  ) {
    super();
  }

  readonly stdin = {
    write: (chunk: string) => {
      this.pending += chunk;
      let index: number;
      while ((index = this.pending.indexOf('\n')) >= 0) {
        const message = JSON.parse(this.pending.slice(0, index)) as Record<string, unknown>;
        this.pending = this.pending.slice(index + 1);
        this.sent.push(message);
        queueMicrotask(() => this.onRequest(this, message));
      }
      return true;
    },
    end: () => {
      this.stdinEnded++;
    },
    on: (event: 'error', listener: (error: Error) => void) => this.stdinEmitter.on(event, listener),
  };
  readonly stdout = {
    setEncoding: () => undefined,
    on: (event: 'data', listener: (chunk: string) => void) =>
      this.stdoutEmitter.on(event, listener),
  };
  readonly stderr = { on: () => undefined };

  kill(): void {
    this.killed++;
  }

  /** Writes raw output, possibly part of a line. */
  write(text: string): void {
    this.stdoutEmitter.emit('data', text);
  }

  answer(message: Record<string, unknown>, result: unknown): void {
    this.write(`${JSON.stringify({ id: message.id, result })}\n`);
  }
}

const ACCOUNT = { account: { type: 'chatgpt', email: 'a@example.com', planType: 'plus' } };
const LIMITS = { rateLimits: { limitId: 'codex', primary: { usedPercent: 5 } } };

/** Answers every request normally, splitting each answer across chunks. */
function standard(server: FakeServer, message: Record<string, unknown>): void {
  if (message.method === 'initialize') {
    // A notification before the answer, and the answer split mid-line.
    server.write('{"method":"remoteControl/status/changed","params":{}}\n{"id":');
    server.write(`${String(message.id)},"result":{"codexHome":"x"}}\n`);
  } else if (message.method === 'account/read') {
    // A server request with an id must not be taken as the answer.
    server.write(
      `{"id":${String(message.id)},"method":"item/tool/requestUserInput","params":{}}\n`
    );
    server.answer(message, ACCOUNT);
  } else if (message.method === 'account/rateLimits/read') {
    const text = JSON.stringify({ id: message.id, result: LIMITS });
    server.write(text.slice(0, 10));
    server.write(`${text.slice(10)}\n`);
  }
}

function run(
  server: FakeServer,
  queries: Array<'account' | 'rateLimits'> = ['account', 'rateLimits'],
  timeoutMs = 1_000
) {
  return queryCodexAppServer(null, queries, {
    spawn: async () => server as unknown as CodexAppServerProcess,
    clientVersion: '1.2.3',
    timeoutMs,
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('queryCodexAppServer', () => {
  it('initializes, asks every question and returns the answers', async () => {
    const server = new FakeServer(standard);
    const result = await run(server);

    expect(result).toEqual({
      success: true,
      data: { account: { ok: true, result: ACCOUNT }, rateLimits: { ok: true, result: LIMITS } },
    });
    expect(server.sent.map((message) => message.method)).toEqual([
      'initialize',
      'initialized',
      'account/read',
      'account/rateLimits/read',
    ]);
    expect(server.sent[0]!.params).toEqual({ clientInfo: { name: 'maestro', version: '1.2.3' } });
    expect(server.sent[1]!.id).toBeUndefined();
    expect(server.sent[2]!.params).toEqual({ refreshToken: false });
    expect(server.killed).toBe(1);
    expect(server.stdinEnded).toBe(1);
  });

  it('returns a JSON-RPC error as that question’s answer', async () => {
    const server = new FakeServer((fake, message) => {
      if (message.method === 'initialize') fake.answer(message, {});
      if (message.method === 'account/rateLimits/read') {
        fake.write(
          `${JSON.stringify({ id: message.id, error: { code: -32600, message: 'authentication required' } })}\n`
        );
      }
    });
    const result = await run(server, ['rateLimits']);

    expect(result).toEqual({
      success: true,
      data: { rateLimits: { ok: false, code: -32600, message: 'authentication required' } },
    });
    expect(server.killed).toBe(1);
  });

  it('gives up after the timeout and kills the server', async () => {
    const server = new FakeServer(() => undefined);
    const result = await run(server, ['account'], 20);

    expect(result).toEqual({ success: false, error: { type: 'timeout' } });
    expect(server.killed).toBe(1);
  });

  it('reports a server that ends before answering, and kills it anyway', async () => {
    const server = new FakeServer((fake) => fake.emit('close', 3));
    const result = await run(server);

    expect(result).toEqual({ success: false, error: { type: 'exited', exitCode: 3 } });
    expect(server.killed).toBe(1);
  });

  it('reports a failed initialize as a protocol failure', async () => {
    const server = new FakeServer((fake, message) => {
      fake.write(`${JSON.stringify({ id: message.id, error: { message: 'bad client' } })}\n`);
    });
    const result = await run(server);

    expect(result.success).toBe(false);
    expect(!result.success && result.error.type).toBe('protocol');
    expect(server.killed).toBe(1);
  });

  it('reports a process that could not start', async () => {
    const result = await queryCodexAppServer(null, ['account'], {
      spawn: async () => {
        throw new Error('ENOENT');
      },
      clientVersion: '1',
    });
    expect(result).toEqual({ success: false, error: { type: 'spawn', message: 'ENOENT' } });
  });

  it('reports a spawn error event and kills the child', async () => {
    const server = new FakeServer(() => undefined);
    const pending = run(server);
    await vi.waitFor(() => expect(server.listenerCount('error')).toBe(1));
    server.emit('error', new Error('spawn EACCES'));
    expect(await pending).toEqual({
      success: false,
      error: { type: 'spawn', message: 'spawn EACCES' },
    });
    expect(server.killed).toBe(1);
  });

  it('skips lines that are not JSON', async () => {
    const server = new FakeServer((fake, message) => {
      if (message.method === 'initialize') {
        fake.write('WARN something on stdout\n');
        fake.answer(message, {});
      } else if (message.method === 'account/read') fake.answer(message, { account: null });
    });
    const result = await run(server, ['account']);
    expect(result).toEqual({
      success: true,
      data: { account: { ok: true, result: { account: null } } },
    });
  });
});
