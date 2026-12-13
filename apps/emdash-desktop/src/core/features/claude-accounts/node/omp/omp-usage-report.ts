import { err, ok, type Result } from '@emdash/shared';
import { OMP_CHATGPT_PROVIDER } from '../../api/node/omp-launch';
import type { OmpUsageSnapshot } from '../../api/omp-types';
import type { ClaudeUsageLimit, ClaudeUsageWindow } from '../../api/types';
import type { ClaudeUsageError } from '../usage-client';
import { ompAccountId } from './omp-identity';

/**
 * Reads `omp usage --json -p openai-codex`: which ChatGPT accounts Oh My Pi has, whether each
 * is usable, and its usage. One run answers for every account. No credential appears in it.
 */

const FIVE_HOURS_MS = 18_000_000;
const SEVEN_DAYS_MS = 604_800_000;

export type OmpUsageError = ClaudeUsageError;

/** One `openai-codex` credential Oh My Pi reported. */
export type OmpDiscoveredAccount = {
  /** {@link ompAccountId} of the credential. */
  id: string;
  email?: string;
  /** The ChatGPT account (workspace) id; with `email` it names the credential in an overlay. */
  accountId?: string;
  orgId?: string;
  /** For example `plus` or `team`; absent when Oh My Pi had no usage for the account. */
  plan?: string;
  /** Oh My Pi's credential row id, as assistant messages record it. */
  credentialId?: number;
  /** False only when Oh My Pi disabled the credential. */
  signedIn: boolean;
  usage: Result<OmpUsageSnapshot, OmpUsageError>;
};

export type OmpUsageReport = {
  /** Reported accounts first, then those without usage, then disabled ones; no duplicates. */
  accounts: OmpDiscoveredAccount[];
  /** The pool as a whole (`capacity`), shown for Automatic. */
  capacity: Result<OmpUsageSnapshot, OmpUsageError>;
};

export function parseOmpUsageReport(text: string): Result<OmpUsageReport, OmpUsageError> {
  let root: Record<string, unknown> | undefined;
  try {
    root = asRecord(JSON.parse(text));
  } catch {
    root = undefined;
  }
  if (!root || !Array.isArray(root.reports)) {
    return err({ type: 'unexpected-response', status: 0 });
  }
  const generatedAt = msToIso(root.generatedAt) ?? new Date().toISOString();
  const accounts = new Map<string, OmpDiscoveredAccount>();
  const add = (account: OmpDiscoveredAccount) => {
    if (!accounts.has(account.id)) accounts.set(account.id, account);
  };

  const windowResets = new Map<string, number[]>();
  for (const entry of root.reports) {
    const report = asRecord(entry);
    if (!report || report.provider !== OMP_CHATGPT_PROVIDER) continue;
    const metadata = asRecord(report.metadata) ?? {};
    const identity = identityOf(metadata);
    if (!identity) continue;
    const limits = Array.isArray(report.limits) ? report.limits.map(asRecord) : [];
    for (const limit of limits) {
      const window = asRecord(limit?.window);
      const reset = typeof window?.resetsAt === 'number' ? window.resetsAt : null;
      if (typeof window?.id === 'string' && reset !== null) {
        windowResets.set(window.id, [...(windowResets.get(window.id) ?? []), reset]);
      }
    }
    add({
      ...identity,
      ...(typeof metadata.planType === 'string' && { plan: metadata.planType }),
      ...(typeof metadata.credentialId === 'number' && { credentialId: metadata.credentialId }),
      signedIn: true,
      usage: ok(
        reportSnapshot(
          limits.filter((limit): limit is Record<string, unknown> => limit !== undefined),
          msToIso(report.fetchedAt) ?? generatedAt,
          typeof metadata.planType === 'string' ? metadata.planType : null,
          metadata.limitReached === true
        )
      ),
    });
  }

  for (const entry of arrayOf(root.accountsWithoutUsage)) {
    const account = asRecord(entry);
    if (!account || account.provider !== OMP_CHATGPT_PROVIDER) continue;
    const identity = identityOf(account);
    if (!identity) continue;
    const rejected = account.usageAuthRejected;
    add({
      ...identity,
      signedIn: true,
      usage: err(
        rejected === 401 || rejected === 403
          ? { type: 'unauthorized' }
          : { type: 'network', message: 'Oh My Pi has no usage for this account' }
      ),
    });
  }

  for (const entry of arrayOf(root.disabledCredentials)) {
    const credential = asRecord(entry);
    if (!credential || credential.provider !== OMP_CHATGPT_PROVIDER) continue;
    const identity = identityOf(credential);
    if (!identity) continue;
    add({ ...identity, signedIn: false, usage: err({ type: 'not-logged-in' }) });
  }

  const list = [...accounts.values()];
  return ok({
    accounts: list,
    capacity: capacitySnapshot(
      asRecord(root.capacity)?.[OMP_CHATGPT_PROVIDER],
      windowResets,
      list.filter((account) => account.signedIn).length,
      generatedAt
    ),
  });
}

/** An account is at its limit when any of its windows is at or above this share. */
export function isOmpSnapshotAtLimit(snapshot: OmpUsageSnapshot, percent = 99): boolean {
  const windows = [snapshot.fiveHour, snapshot.sevenDay, ...snapshot.limits];
  return windows.some((window) => window !== null && window.usedPercent >= percent);
}

function identityOf(
  record: Record<string, unknown>
): Pick<OmpDiscoveredAccount, 'id' | 'email' | 'accountId' | 'orgId'> | null {
  const email = stringOf(record.email);
  const accountId = stringOf(record.accountId);
  const orgId = stringOf(record.orgId);
  const projectId = stringOf(record.projectId);
  if (!email && !accountId) return null;
  return {
    id: ompAccountId({ provider: OMP_CHATGPT_PROVIDER, accountId, email, orgId, projectId }),
    ...(email && { email }),
    ...(accountId && { accountId }),
    ...(orgId && { orgId }),
  };
}

/**
 * Windows by length: five hours to `fiveHour`, seven days to `sevenDay`, anything else to
 * `limits`. A window Oh My Pi marks `exhausted` counts as full; so does the fullest window of an
 * account whose `limitReached` is set while no window says so.
 */
function reportSnapshot(
  limits: Array<Record<string, unknown>>,
  fetchedAt: string,
  plan: string | null,
  limitReached: boolean
): OmpUsageSnapshot {
  type Parsed = { durationMs: number; usage: ClaudeUsageWindow; limit: ClaudeUsageLimit };
  const parsed: Parsed[] = [];
  for (const limit of limits) {
    const window = asRecord(limit.window) ?? {};
    // A window without a length (Oh My Pi reports some with `durationMs: 0`) says nothing.
    if (!hasLength(window.durationMs)) continue;
    const amount = asRecord(limit.amount) ?? {};
    const fraction = typeof amount.usedFraction === 'number' ? amount.usedFraction : null;
    const exhausted = limit.status === 'exhausted';
    let usedPercent = fraction === null ? 0 : clampPercent(fraction * 100);
    if (exhausted) usedPercent = Math.max(usedPercent, 100);
    const resetsAt = msToIso(window.resetsAt);
    const kind = stringOf(window.id) ?? stringOf(limit.id) ?? 'window';
    parsed.push({
      durationMs: window.durationMs,
      usage: { usedPercent, resetsAt },
      limit: {
        kind,
        group: stringOf(limit.label) ?? stringOf(window.label) ?? null,
        scope: stringOf(asRecord(limit.scope)?.windowId) ?? null,
        usedPercent,
        resetsAt,
        severity: exhausted ? 'exhausted' : null,
      },
    });
  }
  if (limitReached && !parsed.some((entry) => entry.usage.usedPercent >= 100)) {
    const fullest = [...parsed].sort((a, b) => b.usage.usedPercent - a.usage.usedPercent)[0];
    if (fullest) {
      fullest.usage.usedPercent = 100;
      fullest.limit.usedPercent = 100;
    }
  }

  const snapshot: OmpUsageSnapshot = {
    fetchedAt,
    subscriptionType: plan,
    fiveHour: null,
    sevenDay: null,
    sevenDayOpus: null,
    sevenDaySonnet: null,
    limits: [],
  };
  for (const entry of parsed) {
    if (entry.durationMs === FIVE_HOURS_MS && !snapshot.fiveHour) snapshot.fiveHour = entry.usage;
    else if (entry.durationMs === SEVEN_DAYS_MS && !snapshot.sevenDay) {
      snapshot.sevenDay = entry.usage;
    } else snapshot.limits.push(entry.limit);
  }
  return snapshot;
}

/**
 * Automatic's snapshot: per window, the share of the pool used (`usedAccounts / accounts`), the
 * soonest reset among the accounts that have the window, and `<n> accounts` as the plan.
 */
function capacitySnapshot(
  capacity: unknown,
  windowResets: Map<string, number[]>,
  signedIn: number,
  fetchedAt: string
): Result<OmpUsageSnapshot, OmpUsageError> {
  if (signedIn === 0) return err({ type: 'not-logged-in' });
  const snapshot: OmpUsageSnapshot = {
    fetchedAt,
    subscriptionType: `${signedIn} account${signedIn === 1 ? '' : 's'}`,
    fiveHour: null,
    sevenDay: null,
    sevenDayOpus: null,
    sevenDaySonnet: null,
    limits: [],
  };
  for (const entry of arrayOf(capacity)) {
    const window = asRecord(entry);
    if (!window || !hasLength(window.durationMs)) continue;
    const total = typeof window.accounts === 'number' ? window.accounts : 0;
    const used = typeof window.usedAccounts === 'number' ? window.usedAccounts : 0;
    const usedPercent = total > 0 ? clampPercent((used / total) * 100) : 0;
    const id = stringOf(window.window) ?? 'window';
    const resets = windowResets.get(id) ?? [];
    const resetsAt = resets.length > 0 ? msToIso(Math.min(...resets)) : null;
    const usage: ClaudeUsageWindow = { usedPercent, resetsAt };
    if (window.durationMs === FIVE_HOURS_MS && !snapshot.fiveHour) snapshot.fiveHour = usage;
    else if (window.durationMs === SEVEN_DAYS_MS && !snapshot.sevenDay) snapshot.sevenDay = usage;
    else {
      snapshot.limits.push({
        kind: id,
        group: null,
        scope: null,
        usedPercent,
        resetsAt,
        severity: null,
      });
    }
  }
  return ok(snapshot);
}

function hasLength(durationMs: unknown): durationMs is number {
  return typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function msToIso(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
