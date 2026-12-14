import nodeFs from 'node:fs/promises';
import path from 'node:path';
import { OMP_CHATGPT_PROVIDER } from '../../api/node/omp-launch';
import type { OmpSessionTranscript, OmpTranscriptMessage } from '../../api/omp-types';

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

/**
 * The conversation side of a session file: what the developer (or Maestro) sent the agent and
 * the agent's text replies, for the chat conductor. Unlike the summaries above this returns
 * message text, so it only reads files below `<agentDir>/sessions`.
 */

/** The header line of a session file (`type: "session"`), after the title line. */
export type OmpSessionHeader = {
  id: string | null;
  timestamp: string | null;
  cwd: string | null;
  /** The session this one was forked from: set on sub-agent (`task`) sessions. */
  parentSession: string | null;
  forkTrigger: string | null;
};

/** The header is within the first lines; the title line before it carries padding. */
const OMP_HEADER_BYTES = 16 * 1024;
/** Sub-agents of sub-agents: parent links are followed at most this far. */
const OMP_MAX_PARENT_HOPS = 8;
/** First window of a transcript read from the end; grows 4x while more entries are wanted. */
const OMP_TRANSCRIPT_FIRST_BYTES = 256 * 1024;
/** A transcript read never reads more than this of a file (tool output makes them large). */
export const OMP_TRANSCRIPT_MAX_BYTES = 16 * 1024 * 1024;
/** A session started this long before the conversation's start time still counts as its own. */
const OMP_START_SLACK_MS = 5 * 60_000;

/** How Maestro's own text to an agent starts: its replies and events, agents' messages, a brief. */
const OMP_MAESTRO_TEXT =
  /^\s*\[(?:maestro |message from |reply from agent|handed to you by |from the developer's chat conductor|chat event, not the developer)/i;

export async function readOmpSessionHeader(
  file: string,
  fs: Pick<OmpSessionFs, 'open'> = nodeFs
): Promise<OmpSessionHeader | null> {
  const handle = await fs.open(file, 'r').catch(() => null);
  if (!handle) return null;
  let text: string;
  try {
    const buffer = Buffer.alloc(OMP_HEADER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, OMP_HEADER_BYTES, 0);
    text = buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    await handle.close();
  }
  for (const line of text.split('\n').slice(0, 5)) {
    const entry = parse(line);
    if (entry?.type !== 'session') continue;
    return {
      id: stringOf(entry.id),
      timestamp: stringOf(entry.timestamp),
      cwd: stringOf(entry.cwd),
      parentSession: stringOf(entry.parentSession),
      forkTrigger: stringOf(entry.forkTrigger),
    };
  }
  return null;
}

/** Oh My Pi's session folder name for a working directory: `F:\X` is `--F--X--`. */
export function ompSessionFolderName(cwd: string): string {
  return `--${cwd.replace(/^[\\/]/, '').replace(/[\\/:]/g, '-')}--`;
}

function isSubAgentHeader(header: OmpSessionHeader): boolean {
  return header.parentSession !== null || header.forkTrigger === 'task';
}

function insideFolder(folder: string, file: string): boolean {
  const relative = path.relative(folder, file);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

async function isFile(fs: Pick<OmpSessionFs, 'stat'>, file: string): Promise<boolean> {
  const stat = await fs.stat(file).catch(() => null);
  return stat?.isFile() === true;
}

/**
 * The root (top-level) session of a session file: a sub-agent's file (`forkTrigger: "task"`)
 * names its parent in `parentSession`, and lives in a folder named after the parent
 * (`<root>/<name>.jsonl`, `<root>/<parent>/<name>.jsonl`), which is used when the named parent
 * is missing. Never leaves `<agentDir>/sessions`; null when there is no root to be found.
 */
export async function rootOmpSessionFile(
  agentDir: string,
  file: string,
  fs: Pick<OmpSessionFs, 'stat' | 'open'> = nodeFs
): Promise<string | null> {
  const sessions = path.join(agentDir, 'sessions');
  let current = path.resolve(file);
  for (let hop = 0; hop <= OMP_MAX_PARENT_HOPS; hop++) {
    if (!insideFolder(sessions, current) || !(await isFile(fs, current))) return null;
    const header = await readOmpSessionHeader(current, fs);
    if (!header || !isSubAgentHeader(header)) return current;
    const named = header.parentSession
      ? path.resolve(path.dirname(current), header.parentSession)
      : null;
    if (named && insideFolder(sessions, named) && (await isFile(fs, named))) {
      current = named;
      continue;
    }
    const folder = path.dirname(current);
    if (folder === sessions || path.dirname(folder) === sessions) return null;
    current = `${folder}.jsonl`;
  }
  return null;
}

export type OmpSessionLocator = {
  /** What Maestro recorded as the provider session: a file path or a session id. */
  sessionId?: string;
  /** The conversation's working directory, for finding its session when the record is no use. */
  cwd?: string;
  /** When the conversation started (ISO); its session started after this. */
  startedAt?: string;
  /** Other conversations' records in the same folder: their sessions are not this one. */
  exclude?: readonly string[];
};

/**
 * The root session file of a conversation: from its recorded session (a sub-agent's file is
 * followed up to its root), else the newest root session in its working directory's folder that
 * started after the conversation and belongs to none of `exclude`.
 */
export async function findOmpRootSession(
  agentDir: string,
  locator: OmpSessionLocator,
  fs: OmpSessionFs = nodeFs
): Promise<string | null> {
  const rootOf = async (record: string) => {
    const found = await findOmpSessionFile(agentDir, record, fs).catch(() => null);
    return found ? rootOmpSessionFile(agentDir, found, fs) : null;
  };
  if (locator.sessionId) {
    const root = await rootOf(locator.sessionId);
    if (root) return root;
  }
  if (!locator.cwd) return null;
  const excluded = new Set<string>();
  for (const record of locator.exclude ?? []) {
    const root = await rootOf(record);
    if (root) excluded.add(path.normalize(root));
  }
  const sessions = path.join(agentDir, 'sessions');
  const after = locator.startedAt ? Date.parse(locator.startedAt) - OMP_START_SLACK_MS : NaN;
  const sameCwd = (cwd: string | null) =>
    cwd !== null &&
    (process.platform === 'win32'
      ? path.normalize(cwd).toLowerCase() === path.normalize(locator.cwd ?? '').toLowerCase()
      : path.normalize(cwd) === path.normalize(locator.cwd ?? ''));

  const pick = async (folders: readonly string[]) => {
    let best: { file: string; mtimeMs: number } | null = null;
    for (const folder of folders) {
      const dir = path.join(sessions, folder);
      for (const name of await readdirOrEmpty(fs, dir)) {
        if (!name.endsWith('.jsonl')) continue;
        const file = path.join(dir, name);
        if (excluded.has(path.normalize(file))) continue;
        const stat = await fs.stat(file).catch(() => null);
        if (!stat?.isFile() || (Number.isFinite(after) && stat.mtimeMs < after)) continue;
        if (best && stat.mtimeMs <= best.mtimeMs) continue;
        const header = await readOmpSessionHeader(file, fs);
        if (!header || isSubAgentHeader(header) || !sameCwd(header.cwd)) continue;
        const started = header.timestamp ? Date.parse(header.timestamp) : NaN;
        if (Number.isFinite(after) && Number.isFinite(started) && started < after) continue;
        best = { file, mtimeMs: stat.mtimeMs };
      }
    }
    return best?.file ?? null;
  };
  const folder = ompSessionFolderName(locator.cwd);
  return (
    (await pick([folder])) ??
    (await pick((await readdirOrEmpty(fs, sessions)).filter((name) => name !== folder)))
  );
}

export type OmpTranscriptRead = {
  /** Oldest first. */
  messages: OmpTranscriptMessage[];
  /** Earlier messages exist that were not read or not returned. */
  truncated: boolean;
};

/**
 * The last `limit` messages of a session file (after `since`, ms, when given), read from the end
 * in growing windows so a long session is not read whole: at most `maxBytes`. `onRead` is told
 * the bytes of each window read.
 */
export async function readOmpTranscript(
  file: string,
  options: {
    limit: number;
    since?: number;
    maxBytes?: number;
    onRead?: (bytes: number) => void;
  },
  fs: Pick<OmpSessionFs, 'open'> = nodeFs
): Promise<OmpTranscriptRead> {
  const maxBytes = options.maxBytes ?? OMP_TRANSCRIPT_MAX_BYTES;
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    let window = Math.min(OMP_TRANSCRIPT_FIRST_BYTES, maxBytes);
    for (;;) {
      const length = Math.min(size, window);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, size - length);
      options.onRead?.(length);
      const lines = buffer.toString('utf8').split('\n');
      const cut = length < size;
      if (cut) lines.shift();
      const all = parseOmpTranscriptLines(lines);
      const since = options.since;
      const wanted = since === undefined ? all : all.filter((message) => afterTime(message, since));
      const reachedSince = since !== undefined && all.length > wanted.length && all.length > 0;
      const enough = wanted.length >= options.limit || reachedSince;
      if (!cut || enough || window >= maxBytes) {
        return {
          messages: wanted.slice(-options.limit),
          truncated: wanted.length > options.limit || (cut && !reachedSince),
        };
      }
      window = Math.min(window * 4, maxBytes);
    }
  } finally {
    await handle.close();
  }
}

export const DEFAULT_OMP_TRANSCRIPT_LIMIT = 200;

/** `ompAccounts.sessionTranscript`: finds the conversation's root session and reads its end. */
export async function readOmpConversationTranscript(
  agentDir: string,
  input: OmpSessionLocator & { since?: string; limit?: number },
  fs: OmpSessionFs = nodeFs
): Promise<OmpSessionTranscript> {
  const file = await findOmpRootSession(agentDir, input, fs).catch(() => null);
  if (!file) {
    return {
      sessionFile: null,
      messages: [],
      truncated: false,
      problem: 'its Oh My Pi session file was not found',
    };
  }
  const since = input.since ? Date.parse(input.since) : NaN;
  const limit = input.limit ?? DEFAULT_OMP_TRANSCRIPT_LIMIT;
  try {
    const read = await readOmpTranscript(
      file,
      { limit, ...(Number.isFinite(since) ? { since } : {}) },
      fs
    );
    const typed = await readOmpSubAgentPrompts(
      file,
      { limit, ...(Number.isFinite(since) ? { since } : {}) },
      fs
    ).catch(() => []);
    if (typed.length === 0) return { sessionFile: file, ...read };
    const messages = [...read.messages, ...typed].sort((a, b) => timeOf(a) - timeOf(b));
    return {
      sessionFile: file,
      messages: messages.slice(-limit),
      truncated: read.truncated || messages.length > limit,
    };
  } catch {
    return {
      sessionFile: file,
      messages: [],
      truncated: false,
      problem: 'its Oh My Pi session file could not be read',
    };
  }
}

/** Sub-agents nest this deep below a root session at most, as far as they are looked for. */
const OMP_SUB_AGENT_DEPTH = 4;
/** Sub-agent files listed per root at most. */
const OMP_SUB_AGENT_FILES = 300;
/** Without `since`, the most recently written sub-agent files read. */
const OMP_SUB_AGENT_RECENT = 8;
/** Without `since`, the end of each sub-agent file read, at most. */
const OMP_SUB_AGENT_BYTES = 1024 * 1024;
/**
 * With `since`, the end of each sub-agent file read, at most: a read stops at `since`, but tool
 * output after a prompt can be megabytes.
 */
const OMP_SUB_AGENT_SINCE_BYTES = 8 * 1024 * 1024;
/** All sub-agent reads of one call together, at most (newest files first). */
const OMP_SUB_AGENT_TOTAL_BYTES = 16 * 1024 * 1024;

/**
 * A root session's sub-agent files: `<root>/<name>.jsonl`, and theirs in `<root>/<name>/`. Only
 * folders named after a session file are entered (not `blobs/` or logs).
 */
async function ompSubAgentFiles(
  root: string,
  fs: Pick<OmpSessionFs, 'readdir' | 'stat'>
): Promise<Array<{ file: string; name: string; mtimeMs: number }>> {
  const found: Array<{ file: string; name: string; mtimeMs: number }> = [];
  const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
    for (const entry of await readdirOrEmpty(fs, dir)) {
      if (!entry.endsWith('.jsonl') || found.length >= OMP_SUB_AGENT_FILES) continue;
      const file = path.join(dir, entry);
      const stat = await fs.stat(file).catch(() => null);
      if (!stat?.isFile()) continue;
      const name = `${prefix}${entry.slice(0, -'.jsonl'.length)}`;
      found.push({ file, name, mtimeMs: stat.mtimeMs });
      if (depth < OMP_SUB_AGENT_DEPTH) {
        await walk(file.slice(0, -'.jsonl'.length), `${name}/`, depth + 1);
      }
    }
  };
  await walk(root.slice(0, -'.jsonl'.length), '', 1);
  return found;
}

/**
 * What was typed into a root session's sub-agents (`from: 'user'` only; their briefs and replies
 * are left out): the developer can type into a sub-agent's view in Oh My Pi, and those prompts
 * are only in its file. With `since`, the files written after it; else the latest few.
 */
export async function readOmpSubAgentPrompts(
  root: string,
  options: { limit: number; since?: number; totalBytes?: number },
  fs: Pick<OmpSessionFs, 'readdir' | 'stat' | 'open'> = nodeFs
): Promise<OmpTranscriptMessage[]> {
  const since = options.since;
  const files = (await ompSubAgentFiles(root, fs))
    .filter((file) => since === undefined || file.mtimeMs > since)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, since === undefined ? OMP_SUB_AGENT_RECENT : OMP_SUB_AGENT_FILES);
  const typed: OmpTranscriptMessage[] = [];
  let budget = options.totalBytes ?? OMP_SUB_AGENT_TOTAL_BYTES;
  for (const { file, name } of files) {
    if (budget <= 0) break;
    const read = await readOmpTranscript(
      file,
      {
        limit: options.limit,
        maxBytes: Math.min(
          budget,
          since === undefined ? OMP_SUB_AGENT_BYTES : OMP_SUB_AGENT_SINCE_BYTES
        ),
        onRead: (bytes) => (budget -= bytes),
        ...(since !== undefined ? { since } : {}),
      },
      fs
    ).catch(() => null);
    for (const message of read?.messages ?? []) {
      if (message.role === 'user' && message.from === 'user')
        typed.push({ ...message, subAgent: name });
    }
  }
  return typed;
}

function timeOf(message: OmpTranscriptMessage): number {
  const at = message.at ? Date.parse(message.at) : NaN;
  return Number.isFinite(at) ? at : Number.MAX_SAFE_INTEGER;
}

function afterTime(message: OmpTranscriptMessage, since: number): boolean {
  const at = message.at ? Date.parse(message.at) : NaN;
  // An entry without a time is kept: better shown twice than lost.
  return !Number.isFinite(at) || at > since;
}

export function parseOmpTranscriptLines(lines: readonly string[]): OmpTranscriptMessage[] {
  const messages: OmpTranscriptMessage[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const entry = parse(line);
    if (entry?.type !== 'message') continue;
    const message = asRecord(entry.message);
    if (!message) continue;
    const at = msToIso(message.timestamp) ?? stringOf(entry.timestamp);
    const id = stringOf(entry.id);
    if (message.role === 'user') {
      const text = contentText(message.content, '\n').trim();
      if (!text) continue;
      const from =
        message.attribution === 'agent'
          ? 'agent'
          : OMP_MAESTRO_TEXT.test(text)
            ? 'maestro'
            : 'user';
      messages.push({ role: 'user', from, text, at, id });
    } else if (message.role === 'assistant') {
      const text = contentText(message.content, '\n\n').trim();
      if (text) messages.push({ role: 'assistant', text, at, id });
    }
  }
  return messages;
}

/** The text parts of a message's content (a string, or parts of which only `text` count). */
function contentText(content: unknown, separator: string): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((part) => {
      const record = asRecord(part);
      return record?.type === 'text' && typeof record.text === 'string' ? [record.text] : [];
    })
    .join(separator);
}

function modelName(value: unknown): string | null {
  if (typeof value === 'string') return value || null;
  const record = asRecord(value);
  if (!record) return null;
  const id = stringOf(record.id);
  const provider = stringOf(record.provider);
  return id ? (provider ? `${provider}/${id}` : id) : null;
}

async function readdirOrEmpty(fs: Pick<OmpSessionFs, 'readdir'>, dir: string): Promise<string[]> {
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
