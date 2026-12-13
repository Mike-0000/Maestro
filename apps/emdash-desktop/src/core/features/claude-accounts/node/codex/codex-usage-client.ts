import { err, ok, type Result } from '@emdash/shared';
import type { CodexUsageSnapshot } from '../../api/codex-types';
import type { CodexAccountLaunch } from '../../api/node/codex-launch';
import type { ClaudeUsageLimit, ClaudeUsageWindow } from '../../api/types';
import type { ClaudeUsageError } from '../usage-client';
import type {
  CodexAppServerAnswers,
  CodexAppServerFailure,
  CodexAppServerQuery,
  CodexRpcOutcome,
} from './codex-app-server';
import { parseCodexAccountRead, type CodexIdentity } from './codex-identity';

/** Same error kinds as Claude usage, so the shared usage service and UI handle both. */
export type CodexUsageError = ClaudeUsageError;

const FIVE_HOUR_MINS = 300;
const WEEK_MINS = 10_080;

/** Asks the app server; `codex-app-server.ts` with the account's launch bound in. */
export type CodexAppServerQueryFn = (
  launch: CodexAccountLaunch | null,
  queries: readonly CodexAppServerQuery[]
) => Promise<Result<CodexAppServerAnswers, CodexAppServerFailure>>;

export type CodexAccountReport = {
  /** Null when the app server gave no usable answer about the sign-in. */
  identity: CodexIdentity | null;
  usage: Result<CodexUsageSnapshot, CodexUsageError>;
};

/**
 * Identity and usage of one Codex home from a single app-server process: `account/read` and
 * `account/rateLimits/read`.
 */
export async function readCodexAccount(
  launch: CodexAccountLaunch | null,
  query: CodexAppServerQueryFn,
  now: () => number
): Promise<CodexAccountReport> {
  const answers = await query(launch, ['account', 'rateLimits']);
  if (!answers.success) {
    return { identity: null, usage: err(failureToUsageError(answers.error)) };
  }
  const identity = outcomeIdentity(answers.data.account);
  if (identity && !identity.loggedIn) {
    return { identity, usage: err({ type: 'not-logged-in' }) };
  }
  return { identity, usage: usageFromOutcome(answers.data.rateLimits, now) };
}

/** Maps the `account/rateLimits/read` answer to a usage snapshot. */
export function usageFromOutcome(
  outcome: CodexRpcOutcome | undefined,
  now: () => number
): Result<CodexUsageSnapshot, CodexUsageError> {
  if (!outcome) return err({ type: 'unexpected-response', status: 0 });
  if (!outcome.ok) return err(rpcErrorToUsageError(outcome));
  const snapshot = mapCodexRateLimits(outcome.result, now);
  return snapshot ? ok(snapshot) : err({ type: 'unexpected-response', status: 0 });
}

/**
 * `{ rateLimits: { limitId, limitName, primary, secondary, planType, rateLimitReachedType },
 * rateLimitsByLimitId: { [id]: same shape } }`. Windows map by length: 300 minutes to
 * `fiveHour`, 10080 to `sevenDay`; every other window, and every window of another limit id,
 * goes to `limits`. A reached limit counts as 100% used on the windows it names (all of them
 * when it names none), so the limit switch sees the account as exhausted. Credits are not
 * shown. Null when the answer does not have that shape.
 */
export function mapCodexRateLimits(result: unknown, now: () => number): CodexUsageSnapshot | null {
  const root = asRecord(result);
  const main = asRecord(root?.rateLimits);
  if (!main) return null;
  const mainId = typeof main.limitId === 'string' ? main.limitId : null;
  const snapshot: CodexUsageSnapshot = {
    fetchedAt: new Date(now()).toISOString(),
    subscriptionType: nonEmptyString(main.planType) ?? null,
    fiveHour: null,
    sevenDay: null,
    sevenDayOpus: null,
    sevenDaySonnet: null,
    limits: [],
  };

  for (const { window, mins } of limitWindows(main)) {
    if (mins === FIVE_HOUR_MINS && !snapshot.fiveHour) snapshot.fiveHour = window;
    else if (mins === WEEK_MINS && !snapshot.sevenDay) snapshot.sevenDay = window;
    else {
      snapshot.limits.push(
        extraLimit(window, {
          kind: mins === null ? 'window' : `${mins}m`,
          group: main,
          scope: null,
        })
      );
    }
  }

  const byId = asRecord(root?.rateLimitsByLimitId) ?? {};
  for (const [id, value] of Object.entries(byId)) {
    const limit = asRecord(value);
    if (!limit || id === mainId || limit.limitId === mainId) continue;
    for (const { window, mins } of limitWindows(limit)) {
      snapshot.limits.push(
        extraLimit(window, { kind: id, group: limit, scope: mins === null ? null : `${mins}m` })
      );
    }
  }
  return snapshot;
}

/** The windows of one limit, with the reached flag applied. */
function limitWindows(
  limit: Record<string, unknown>
): Array<{ window: ClaudeUsageWindow; mins: number | null }> {
  const reached = nonEmptyString(limit.rateLimitReachedType);
  const names = ['primary', 'secondary'] as const;
  const namedByReached = reached
    ? names.filter((name) => reached.toLowerCase().includes(name))
    : [];
  const windows: Array<{ window: ClaudeUsageWindow; mins: number | null }> = [];
  for (const name of names) {
    const raw = asRecord(limit[name]);
    if (!raw) continue;
    let usedPercent = clampPercent(raw.usedPercent);
    if (reached && (namedByReached.length === 0 || namedByReached.includes(name))) {
      usedPercent = Math.max(usedPercent, 100);
    }
    const mins =
      typeof raw.windowDurationMins === 'number' && Number.isFinite(raw.windowDurationMins)
        ? raw.windowDurationMins
        : null;
    windows.push({ window: { usedPercent, resetsAt: epochSecondsToIso(raw.resetsAt) }, mins });
  }
  return windows;
}

function extraLimit(
  window: ClaudeUsageWindow,
  where: { kind: string; group: Record<string, unknown>; scope: string | null }
): ClaudeUsageLimit {
  return {
    kind: where.kind,
    group: nonEmptyString(where.group.limitName) ?? null,
    scope: where.scope,
    usedPercent: window.usedPercent,
    resetsAt: window.resetsAt,
    severity: null,
  };
}

function outcomeIdentity(outcome: CodexRpcOutcome | undefined): CodexIdentity | null {
  if (!outcome?.ok) return null;
  return parseCodexAccountRead(outcome.result);
}

/** A JSON-RPC error from the server, by what its message says. */
export function rpcErrorToUsageError(error: {
  code: number | null;
  message: string;
}): CodexUsageError {
  const text = error.message;
  if (/\b401\b|unauthori[sz]ed|token.*(expired|invalid)|sign(ed)? ?in again/i.test(text)) {
    return { type: 'unauthorized' };
  }
  if (/\b429\b|rate.?limit|too many requests/i.test(text)) return { type: 'rate-limited' };
  if (
    /not (logged|signed) in|log ?in required|authentication required|requires? (openai )?auth/i.test(
      text
    )
  ) {
    return { type: 'not-logged-in' };
  }
  return { type: 'unexpected-response', status: error.code ?? 0 };
}

/** No answer at all: the CLI could not be started, timed out or died. */
export function failureToUsageError(failure: CodexAppServerFailure): CodexUsageError {
  if (failure.type === 'protocol') return { type: 'unexpected-response', status: 0 };
  const message =
    failure.type === 'spawn'
      ? failure.message
      : failure.type === 'timeout'
        ? 'the Codex app server did not answer in time'
        : 'the Codex app server ended before it answered';
  return { type: 'network', message };
}

function clampPercent(value: unknown): number {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.min(100, Math.max(0, number));
}

function epochSecondsToIso(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
