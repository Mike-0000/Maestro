import nodeFs from 'node:fs/promises';
import path from 'node:path';
import { OMP_CHATGPT_PROVIDER } from '../../api/node/omp-launch';

/**
 * Reads the end of an Oh My Pi session file (`<agentDir>/sessions/<cwd>/<time>_<id>.jsonl`) for
 * what the accounts feature needs: which account the session is on and how its last turn
 * ended. Only entry types, models, stop reasons, error messages and hashes are kept; message
 * content, tool input and tool output are never returned.
 */

export const OMP_SESSION_TAIL_BYTES = 256 * 1024;

/** Oh My Pi's message when a ChatGPT account is out of usage. */
export const OMP_USAGE_LIMIT_PATTERN = /usage_limit_reached|usage limit has been reached/i;

export type OmpSessionFs = Pick<typeof nodeFs, 'readdir' | 'stat' | 'open'>;

/**
 * Oh My Pi's agent directory, as the plugin resolves it: `PI_CODING_AGENT_DIR`, else
 * `PI_CONFIG_DIR/agent`, else `~/.omp/agent`. Relative values are taken from the home folder.
 */
export function resolveOmpAgentDir(
  env: Readonly<Record<string, string | undefined>>,
  home: string
): string {
  if (env.PI_CODING_AGENT_DIR) return path.resolve(home, env.PI_CODING_AGENT_DIR);
  if (env.PI_CONFIG_DIR) return path.join(path.resolve(home, env.PI_CONFIG_DIR), 'agent');
  return path.join(home, '.omp', 'agent');
}

/**
 * The session file for what Maestro recorded as the provider session id: a terminal session
 * records the file's path (used as it is); a chat session records the id, searched for as
 * `sessions/*\/*_<id>.jsonl`, the newest if several. Null when there is no such file.
 */
export async function findOmpSessionFile(
  agentDir: string,
  providerSessionId: string,
  fs: OmpSessionFs = nodeFs
): Promise<string | null> {
  if (path.isAbsolute(providerSessionId) || providerSessionId.endsWith('.jsonl')) {
    const file = path.resolve(agentDir, providerSessionId);
    const stat = await fs.stat(file).catch(() => null);
    return stat?.isFile() ? file : null;
  }
  if (!/^[0-9A-Za-z_-]{4,128}$/.test(providerSessionId)) return null;
  const suffix = `_${providerSessionId}.jsonl`;
  const sessions = path.join(agentDir, 'sessions');
  let best: { file: string; mtimeMs: number } | null = null;
  for (const folder of await readdirOrEmpty(fs, sessions)) {
    const dir = path.join(sessions, folder);
    for (const name of await readdirOrEmpty(fs, dir)) {
      if (!name.endsWith(suffix)) continue;
      const file = path.join(dir, name);
      const stat = await fs.stat(file).catch(() => null);
      if (!stat?.isFile()) continue;
      if (!best || stat.mtimeMs > best.mtimeMs) best = { file, mtimeMs: stat.mtimeMs };
    }
  }
  return best?.file ?? null;
}

/** Where the Oh My Pi plugin installs Maestro's hook extension, below the agent directory. */
export const OMP_HOOK_EXTENSION_PATH = path.join('extensions', 'emdash-hook.ts');

/** Whether Maestro's hook extension (which reports session ids and turns) is installed. */
export async function ompHookInstalled(
  agentDir: string,
  fs: Pick<OmpSessionFs, 'stat'> = nodeFs
): Promise<boolean> {
  const stat = await fs.stat(path.join(agentDir, OMP_HOOK_EXTENSION_PATH)).catch(() => null);
  return stat?.isFile() === true;
}

export type OmpAssistantSummary = {
  provider: string | null;
  model: string | null;
  credentialId: number | null;
  stopReason: string | null;
  errorMessage: string | null;
  /** ISO time of the entry. */
  timestamp: string | null;
};

/** One entry of the session, without its content. */
export type OmpSessionEvent = {
  timestamp: string | null;
  /** The entry type, with the role for messages: `message:assistant`. */
  type: string;
  model: string | null;
  stopReason: string | null;
};

export type OmpSessionTail = {
  /** The newest ChatGPT `credential_pin` hash: the account the session is on. */
  credentialPin: string | null;
  lastAssistant: OmpAssistantSummary | null;
  /** The newest model the session named (an assistant message or a model change). */
  model: string | null;
  /** The last assistant message failed because the account (and every fallback) was out of usage. */
  usageLimitReached: boolean;
  /** Entries in file order. */
  events: OmpSessionEvent[];
};

/** Reads the last `bytes` of a session file. A first line cut by the window is skipped. */
export async function readOmpSessionTail(
  file: string,
  bytes: number = OMP_SESSION_TAIL_BYTES,
  fs: Pick<OmpSessionFs, 'open'> = nodeFs
): Promise<OmpSessionTail> {
  const handle = await fs.open(file, 'r');
  let text: string;
  let cut: boolean;
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    text = buffer.toString('utf8');
    cut = length < size;
  } finally {
    await handle.close();
  }
  const lines = text.split('\n');
  if (cut) lines.shift();
  return parseOmpSessionLines(lines);
}

export function parseOmpSessionLines(lines: readonly string[]): OmpSessionTail {
  const tail: OmpSessionTail = {
    credentialPin: null,
    lastAssistant: null,
    model: null,
    usageLimitReached: false,
    events: [],
  };
  for (const line of lines) {
    if (!line.trim()) continue;
    const entry = parse(line);
    if (!entry || typeof entry.type !== 'string') continue;
    const timestamp = typeof entry.timestamp === 'string' ? entry.timestamp : null;
    const message = asRecord(entry.message);
    const role = typeof message?.role === 'string' ? message.role : null;
    let model: string | null = null;
    let stopReason: string | null = null;

    if (
      entry.type === 'credential_pin' &&
      entry.provider === OMP_CHATGPT_PROVIDER &&
      typeof entry.hash === 'string' &&
      /^[0-9a-f]{64}$/.test(entry.hash)
    ) {
      tail.credentialPin = entry.hash;
    } else if (entry.type === 'model_change') {
      model = modelName(entry.model);
      if (model) tail.model = model;
    } else if (entry.type === 'message' && message && role === 'assistant') {
      model = stringOf(message.model);
      stopReason = stringOf(message.stopReason);
      const errorMessage = stringOf(message.errorMessage);
      tail.lastAssistant = {
        provider: stringOf(message.provider),
        model,
        credentialId: typeof message.credentialId === 'number' ? message.credentialId : null,
        stopReason,
        errorMessage,
        timestamp: timestamp ?? msToIso(message.timestamp),
      };
      if (model) tail.model = model;
    }
    tail.events.push({
      timestamp,
      type: role ? `${entry.type}:${role}` : entry.type,
      model,
      stopReason,
    });
  }
  const last = tail.lastAssistant;
  tail.usageLimitReached =
    last?.stopReason === 'error' && OMP_USAGE_LIMIT_PATTERN.test(last.errorMessage ?? '');
  return tail;
}

function modelName(value: unknown): string | null {
  if (typeof value === 'string') return value || null;
  const record = asRecord(value);
  if (!record) return null;
  const id = stringOf(record.id);
  const provider = stringOf(record.provider);
  return id ? (provider ? `${provider}/${id}` : id) : null;
}

async function readdirOrEmpty(fs: OmpSessionFs, dir: string): Promise<string[]> {
  try {
    return (await fs.readdir(dir)).map(String);
  } catch {
    return [];
  }
}

function msToIso(value: unknown): string | null {
  return typeof value === 'number' && Number.isFinite(value) ? new Date(value).toISOString() : null;
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parse(line: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(line));
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
