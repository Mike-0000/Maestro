import type { Result } from '@emdash/shared';
import { redactAll } from '@emdash/shared/logger';
import type {
  CodexAccountUsage,
  CodexAccountsState,
  CodexDiagnostics,
} from '../../api/codex-types';
import { CODEX_ACCOUNTS_PROVIDER_ID } from '../../api/node/codex-launch';
import { maskDiagnosticEmail } from '../diagnostics-email';
import { codexConfigFile } from './codex-home';
import type { CodexIdentity } from './codex-identity';
import type { CodexLogLine } from './codex-log-reader';
import {
  findRolloutFile,
  lastTurnEnd,
  readTail,
  ROLLOUT_TAIL_BYTES,
  type RolloutFs,
} from './codex-usage-limit';

/**
 * What Maestro can tell about one Codex conversation, for the conductor's diagnostics tool:
 * its account and usage, the session's last turn, a few one-line event summaries, and the
 * warnings and errors Codex logged for the thread. Never prompt text, replies or tool output:
 * events are summarised by type, and every string that comes from Codex is redacted.
 */

export const DEFAULT_DIAGNOSTIC_LOG_LINES = 40;
export const DEFAULT_DIAGNOSTIC_EVENTS = 15;
/** A log line or error message is cut to this length. */
const MAX_LINE_CHARS = 300;

export type DiagnosedConversation = {
  providerId: string;
  /** The Codex account recorded on the conversation; absent: the primary account. */
  accountId?: string;
  /** The Codex thread id, once the session reported one. */
  sessionId: string | null;
  /** False for a conversation on a remote host, where local accounts do not apply. */
  local: boolean;
};

export type CodexDiagnosticsPorts = {
  describeConversation(conversationId: string): Promise<DiagnosedConversation | null>;
  accounts: {
    list(): Promise<CodexAccountsState>;
    /** The account a recorded id runs on now (a removed account falls back to the default). */
    resolveAccountId(explicit?: string): Promise<string>;
    readIdentity(accountId: string): Promise<Result<CodexIdentity, unknown>>;
    sqliteHome(): Promise<string>;
    signInFolders(): Promise<Array<{ id: string; configDir: string }>>;
  };
  /** The primary `CODEX_HOME`, whose `sessions` every account shares. */
  primaryHome: string;
  usage(accountId: string): Promise<CodexAccountUsage | null>;
  /** `codex --version`, or null when the CLI cannot be run. */
  cliVersion(): Promise<string | null>;
  fs: RolloutFs & { readFile(file: string, encoding: 'utf8'): Promise<string> };
  readLogs(sqliteHome: string, threadId: string, limit: number): Promise<CodexLogLine[]>;
};

export async function diagnoseCodexConversation(
  input: { conversationId: string; logLines?: number; events?: number },
  ports: CodexDiagnosticsPorts
): Promise<CodexDiagnostics> {
  const problems: string[] = [];
  const result: CodexDiagnostics = {
    conversationId: input.conversationId,
    cliVersion: null,
    account: null,
    usage: null,
    session: { threadId: null, rolloutPath: null, model: null, lastTurn: null },
    recentEvents: [],
    logLines: [],
    problems,
  };

  result.cliVersion = await ports.cliVersion().catch(() => null);
  if (!result.cliVersion) problems.push('the Codex CLI could not be run');

  const conversation = await ports.describeConversation(input.conversationId).catch(() => null);
  if (!conversation) {
    problems.push('no such conversation');
    return result;
  }
  if (conversation.providerId !== CODEX_ACCOUNTS_PROVIDER_ID) {
    problems.push('not a Codex conversation');
    return result;
  }
  if (!conversation.local) {
    problems.push('runs on a remote host, where ChatGPT accounts do not apply');
    return result;
  }

  // Account and sign-in.
  const accountId = await ports.accounts.resolveAccountId(conversation.accountId);
  if (conversation.accountId && conversation.accountId !== accountId) {
    problems.push('its recorded account was removed; it runs on the default account');
  }
  const state = await ports.accounts.list();
  const account = state.accounts.find((entry) => entry.id === accountId);
  const identity = await ports.accounts.readIdentity(accountId).catch(() => null);
  const live = identity?.success ? identity.data : null;
  if (account) {
    const email = live?.email ?? account.email;
    const plan = live?.plan ?? account.plan;
    result.account = {
      id: account.id,
      label: account.label,
      // The conductor hands this to a model: never a full email.
      ...(email && { email: maskDiagnosticEmail(email) }),
      ...(plan && { plan }),
      signedIn: live ? live.loggedIn : account.loggedIn,
      authMode: live?.authMode ?? null,
    };
    if (!result.account.signedIn) problems.push('signed out');
  }
  if (!live) problems.push('Codex did not report the sign-in');

  result.usage = await ports.usage(accountId).catch(() => null);
  if (result.usage?.status !== 'fresh' && result.usage?.reason) {
    problems.push(`usage unavailable: ${result.usage.reason}`);
  }

  // Hooks: without a trusted SessionStart hook Maestro never learns the session id.
  const folders = await ports.accounts.signInFolders().catch(() => []);
  const home = folders.find((folder) => folder.id === accountId)?.configDir;
  if (home) problems.push(...(await hookProblems(ports, home)));

  // Session.
  const threadId = conversation.sessionId;
  result.session.threadId = threadId;
  if (!threadId) {
    problems.push('no Codex session id recorded yet');
  } else {
    const rollout = await findRolloutFile(threadId, ports.primaryHome, ports.fs).catch(() => null);
    if (!rollout) problems.push('the session file was not found');
    else {
      result.session.rolloutPath = rollout;
      const tail = await readTail(ports.fs, rollout, ROLLOUT_TAIL_BYTES).catch(() => '');
      result.session.model = lastModel(tail);
      const end = lastTurnEnd(tail);
      result.session.lastTurn = end
        ? {
            status: end.status,
            ...(end.errorCode && { errorCode: end.errorCode }),
            ...(end.errorMessage && { errorMessage: clean(end.errorMessage) }),
            ...(end.at && { at: end.at }),
          }
        : null;
      result.recentEvents = summarizeEvents(tail, input.events ?? DEFAULT_DIAGNOSTIC_EVENTS);
    }

    const sqliteHome = await ports.accounts.sqliteHome();
    try {
      const lines = await ports.readLogs(
        sqliteHome,
        threadId,
        input.logLines ?? DEFAULT_DIAGNOSTIC_LOG_LINES
      );
      result.logLines = lines
        .reverse()
        .map((line) => clean(`${logTime(line.ts)} ${line.level} ${line.target}: ${line.body}`));
    } catch (error) {
      problems.push(`the Codex log could not be read: ${clean(errorMessage(error))}`);
    }
  }
  return result;
}

async function hookProblems(ports: CodexDiagnosticsPorts, home: string): Promise<string[]> {
  const configPath = codexConfigFile(home);
  const text = await ports.fs.readFile(configPath, 'utf8').catch(() => null);
  if (text === null) return ['config.toml is missing'];
  if (!/^\s*\[\[\s*hooks\s*\.\s*SessionStart\s*\]\]/m.test(text)) {
    return ['Maestro hooks missing from config.toml'];
  }
  const escaped = configPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const trusted = text
    .split('\n')
    .some(
      (line) =>
        /^\s*\[\s*hooks\s*\.\s*state\s*\./.test(line) &&
        line.toLowerCase().includes(`"${escaped.toLowerCase()}:session_start:`)
    );
  return trusted ? [] : ['the SessionStart hook is not trusted under this home'];
}

/** The model of the newest turn context in the tail. */
function lastModel(tail: string): string | null {
  const lines = tail.split('\n');
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!;
    if (!line.includes('"turn_context"')) continue;
    const payload = asRecord(parse(line)?.payload);
    if (typeof payload?.model === 'string') return clean(payload.model);
  }
  return null;
}

/**
 * One line per event, newest last: the time, the event type, and for a few types a figure
 * (an error code, a duration, the rate-limit use). Message bodies are never included.
 */
function summarizeEvents(tail: string, count: number): string[] {
  if (count <= 0) return [];
  const summaries: string[] = [];
  for (const line of tail.split('\n')) {
    if (!line.includes('"event_msg"')) continue;
    const event = parse(line);
    const payload = asRecord(event?.payload);
    const type = typeof payload?.type === 'string' ? payload.type : null;
    if (!event || !payload || !type) continue;
    const at = typeof event.timestamp === 'string' ? event.timestamp : '';
    summaries.push(clean([at, type, eventDetail(type, payload)].filter(Boolean).join(' ')));
  }
  return summaries.slice(-count);
}

function eventDetail(type: string, payload: Record<string, unknown>): string {
  if (type === 'task_complete') {
    const error = asRecord(payload.error);
    const code = typeof error?.codex_error_info === 'string' ? error.codex_error_info : null;
    const duration = typeof payload.duration_ms === 'number' ? `${payload.duration_ms}ms` : '';
    return code ? `error=${code} ${duration}`.trim() : duration;
  }
  if (type === 'error') {
    return typeof payload.codex_error_info === 'string' ? `error=${payload.codex_error_info}` : '';
  }
  if (type === 'token_count') {
    const limits = asRecord(payload.rate_limits);
    const windows = ['primary', 'secondary']
      .map((name) => asRecord(limits?.[name]))
      .filter((window): window is Record<string, unknown> => window !== undefined)
      .map((window) => `${window.used_percent ?? '?'}%/${window.window_minutes ?? '?'}m`);
    return windows.length > 0 ? `limits ${windows.join(' ')}` : '';
  }
  return '';
}

function logTime(ts: number): string {
  // Codex stores seconds; anything far larger is taken as milliseconds.
  const ms = ts > 1e12 ? ts : ts * 1000;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? String(ts) : date.toISOString();
}

/** Redacted, on one line, and cut to length. */
function clean(text: string): string {
  const single = redactAll(text).replace(/\s+/g, ' ').trim();
  return single.length > MAX_LINE_CHARS ? `${single.slice(0, MAX_LINE_CHARS - 1)}…` : single;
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
