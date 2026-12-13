import { err, ok, type Result } from '@emdash/shared';
import type { CodexAccountLaunch } from '../../api/node/codex-launch';

/**
 * Asks Codex's own `app-server` (JSON-RPC over stdio, one JSON object per line) who an account
 * is signed in as and how much of its usage is left. This is the only way Maestro learns either:
 * it never opens the account's sign-in. One short-lived process per question set, always killed.
 */

/** What can be asked: `account/read` and `account/rateLimits/read`. */
export type CodexAppServerQuery = 'account' | 'rateLimits';

/** One request's answer: its `result`, or the JSON-RPC error the server sent back. */
export type CodexRpcOutcome =
  | { ok: true; result: unknown }
  | { ok: false; code: number | null; message: string };

export type CodexAppServerAnswers = Partial<Record<CodexAppServerQuery, CodexRpcOutcome>>;

/** Why no answer came at all. */
export type CodexAppServerFailure =
  | { type: 'spawn'; message: string }
  | { type: 'timeout' }
  | { type: 'exited'; exitCode: number | null }
  | { type: 'protocol'; message: string };

/** The parts of a child process this needs; a Node `ChildProcess` with piped streams fits. */
export type CodexAppServerProcess = {
  readonly stdin: {
    write(chunk: string): unknown;
    end(): unknown;
    on(event: 'error', listener: (error: Error) => void): unknown;
  } | null;
  readonly stdout: {
    setEncoding(encoding: 'utf8'): unknown;
    on(event: 'data', listener: (chunk: string | Buffer) => void): unknown;
  } | null;
  readonly stderr: { on(event: 'data', listener: (chunk: unknown) => void): unknown } | null;
  /** After the process ended and its output was fully read. */
  on(event: 'close', listener: (code: number | null) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
};

export type CodexAppServerDeps = {
  /** Starts `<codex> app-server` under the account's environment (see `codex-cli.ts`). */
  spawn(args: string[], launch: CodexAccountLaunch | null): Promise<CodexAppServerProcess>;
  /** Maestro's version, sent as `clientInfo.version`. */
  clientVersion: string;
  /** Default 10 s, for the whole exchange. */
  timeoutMs?: number;
};

export const CODEX_APP_SERVER_TIMEOUT_MS = 10_000;
/** A line longer than this is not an answer to any of these questions. */
const MAX_LINE_CHARS = 1_000_000;

const METHODS: Record<CodexAppServerQuery, { method: string; params?: unknown }> = {
  account: { method: 'account/read', params: { refreshToken: false } },
  rateLimits: { method: 'account/rateLimits/read' },
};

/**
 * Starts the app server for an account (`launch` null: the primary account), sends
 * `initialize`, `initialized` and one request per query, and returns every answer. Server
 * notifications and requests are ignored. The process is killed on every path.
 */
export async function queryCodexAppServer(
  launch: CodexAccountLaunch | null,
  queries: readonly CodexAppServerQuery[],
  deps: CodexAppServerDeps
): Promise<Result<CodexAppServerAnswers, CodexAppServerFailure>> {
  let child: CodexAppServerProcess;
  try {
    child = await deps.spawn(['app-server'], launch);
  } catch (error) {
    return err({ type: 'spawn', message: errorMessage(error) });
  }
  return new AppServerExchange(child, deps).run(unique(queries));
}

class AppServerExchange {
  private buffer = '';
  private nextId = 1;
  private readonly waiting = new Map<number, (outcome: CodexRpcOutcome) => void>();
  private settle!: (result: Result<CodexAppServerAnswers, CodexAppServerFailure>) => void;
  private done = false;

  constructor(
    private readonly child: CodexAppServerProcess,
    private readonly deps: CodexAppServerDeps
  ) {}

  run(
    queries: CodexAppServerQuery[]
  ): Promise<Result<CodexAppServerAnswers, CodexAppServerFailure>> {
    const finished = new Promise<Result<CodexAppServerAnswers, CodexAppServerFailure>>(
      (resolve) => (this.settle = resolve)
    );
    const timer = setTimeout(
      () => this.finish(err({ type: 'timeout' })),
      this.deps.timeoutMs ?? CODEX_APP_SERVER_TIMEOUT_MS
    );
    const { stdin, stdout, stderr } = this.child;
    if (!stdin || !stdout) {
      clearTimeout(timer);
      this.finish(err({ type: 'spawn', message: 'the app server has no standard streams' }));
      return finished;
    }
    this.child.on('error', (error) => this.finish(err({ type: 'spawn', message: error.message })));
    this.child.on('close', (code) => this.finish(err({ type: 'exited', exitCode: code })));
    // A write after the child is gone fails here instead of crashing the app.
    stdin.on('error', () => this.finish(err({ type: 'exited', exitCode: null })));
    // Drained so a chatty child never blocks on a full pipe; never read or logged.
    stderr?.on('data', () => undefined);
    stdout.setEncoding('utf8');
    stdout.on('data', (chunk) => this.receive(String(chunk)));

    void this.converse(queries)
      .then((answers) => this.finish(ok(answers)))
      .catch((error: unknown) =>
        this.finish(err({ type: 'protocol', message: errorMessage(error) }))
      );
    return finished.finally(() => clearTimeout(timer));
  }

  private async converse(queries: CodexAppServerQuery[]): Promise<CodexAppServerAnswers> {
    const initialized = await this.request('initialize', {
      clientInfo: { name: 'maestro', version: this.deps.clientVersion },
    });
    if (!initialized.ok) throw new Error(`initialize failed: ${initialized.message}`);
    this.send({ method: 'initialized' });
    const outcomes = await Promise.all(
      queries.map((query) => this.request(METHODS[query].method, METHODS[query].params))
    );
    return Object.fromEntries(queries.map((query, index) => [query, outcomes[index]!]));
  }

  private request(method: string, params?: unknown): Promise<CodexRpcOutcome> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.send({ id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  private send(message: Record<string, unknown>): void {
    if (this.done) return;
    this.child.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  private receive(chunk: string): void {
    if (this.done) return;
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.handleLine(line);
      if (this.done) return;
    }
    if (this.buffer.length > MAX_LINE_CHARS) {
      this.finish(err({ type: 'protocol', message: 'the app server sent an oversized line' }));
    }
  }

  private handleLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      // Not protocol output (a stray log line); the answers come on their own lines.
      return;
    }
    if (typeof message !== 'object' || message === null) return;
    const record = message as Record<string, unknown>;
    // Notifications (no id) and server requests (id with a method) are not answers.
    if (typeof record.id !== 'number' || 'method' in record) return;
    const resolve = this.waiting.get(record.id);
    if (!resolve) return;
    this.waiting.delete(record.id);
    if ('error' in record && record.error !== undefined && record.error !== null) {
      const error = asRecord(record.error);
      resolve({
        ok: false,
        code: typeof error?.code === 'number' ? error.code : null,
        message: typeof error?.message === 'string' ? error.message : 'unknown error',
      });
      return;
    }
    resolve({ ok: true, result: record.result ?? null });
  }

  private finish(result: Result<CodexAppServerAnswers, CodexAppServerFailure>): void {
    if (this.done) return;
    this.done = true;
    this.settle(result);
    this.stop();
  }

  /** Closing standard input ends the server (and the real one behind a `.cmd` shim); the kill makes sure. */
  private stop(): void {
    try {
      this.child.stdin?.end();
    } catch {
      // Already closed.
    }
    try {
      this.child.kill();
    } catch {
      // Already gone.
    }
  }
}

function unique(queries: readonly CodexAppServerQuery[]): CodexAppServerQuery[] {
  return [...new Set(queries)];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
