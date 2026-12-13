import { createHash, randomUUID } from 'node:crypto';
import nodeFs from 'node:fs/promises';
import { err, ok, type Result } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import type { OmpAccountLaunch, OmpAccountLaunchResolver } from '../../api/node/omp-launch';
import {
  MAX_OMP_ACCOUNT_LABEL_LENGTH,
  PRIMARY_OMP_ACCOUNT_ID,
  type OmpAccount,
  type OmpAccountsError,
  type OmpAccountsState,
  type OmpUsageSnapshot,
} from '../../api/omp-types';
import type {
  OmpAccountsSettings,
  StoredOmpIdentity,
  StoredOmpPendingAccount,
} from '../../contributions/omp-settings';
import type { OmpCliRunner } from './omp-cli';
import { defaultOmpAccountLabel, isOmpAccountId } from './omp-identity';
import {
  buildOmpOverlayPolicies,
  NEUTRAL_OMP_OVERLAY,
  ompOverlayPath,
  renderOmpOverlay,
  validateOmpOverlay,
  writeOmpOverlay,
  type OverlayFs,
} from './omp-overlay';
import {
  parseOmpUsageReport,
  type OmpDiscoveredAccount,
  type OmpUsageError,
  type OmpUsageReport,
} from './omp-usage-report';

export const AUTOMATIC_OMP_LABEL = 'Automatic (Oh My Pi chooses)';
/** A pending account not bound to a sign-in in this time is dropped. */
export const OMP_PENDING_TTL_MS = 30 * 60_000;
/** How long one `omp usage` answer serves the account list and launches. */
export const OMP_REPORT_REUSE_MS = 60_000;
/**
 * How long one answer serves usage requests. The shared usage service asks per account at the
 * same moment; they share this one run, and its own cache keeps the answers for a minute.
 */
export const OMP_USAGE_REUSE_MS = 5_000;
/** How long the user's own `auth.accountPolicies` and `omp --version` are reused. */
const CONFIG_REUSE_MS = 60_000;
const PENDING_ID_PREFIX = 'pending-';

/** Where the registry is kept: the `ompAccounts` app setting. */
export type OmpAccountsSettingsStore = {
  get(): Promise<OmpAccountsSettings>;
  update(value: OmpAccountsSettings): Promise<void>;
};

export type OmpAccountsServiceDeps = {
  settings: OmpAccountsSettingsStore;
  /** Holds the overlays: `<userData>/omp-accounts`. */
  accountsRoot: string;
  cli: Pick<OmpCliRunner, 'run'>;
  logger: Pick<Logger, 'warn' | 'info'>;
  fs?: OverlayFs;
  newId?: () => string;
  /** Clock for timestamps and caches. */
  now?: () => number;
};

/** Whether Oh My Pi accepted the account's last overlay. */
export type OmpOverlayStatus = 'accepted' | 'rejected' | 'unchecked';

/** An overlay found invalid is not offered to launches for this long, then checked again. */
export const OMP_REJECTED_OVERLAY_RETRY_MS = 10 * 60_000;

/** Why an account's preference could not be applied, for the settings page. */
export type OmpOverlayProblem = { accountId: string; problem: string; at: string };

type OverlayRecord = { status: OmpOverlayStatus; at: number; problem?: string };

type CachedReport = { at: number; result: Result<OmpUsageReport, OmpUsageError> };

/**
 * Oh My Pi's ChatGPT accounts as Maestro shows them. The accounts are the sign-ins Oh My Pi
 * keeps in its own store, discovered from one `omp usage` run; Maestro keeps only labels, the
 * default, hidden ids, accounts being added and a display cache. A conversation's preference
 * reaches Oh My Pi as a configuration overlay (`prepare`). Nothing here reads or writes Oh My
 * Pi's store or handles a credential.
 */
export class OmpAccountsService implements OmpAccountLaunchResolver {
  private readonly listeners = new Set<(state: OmpAccountsState) => void>();
  private mutations: Promise<unknown> = Promise.resolve();
  private readonly overlayLocks = new Map<string, Promise<unknown>>();
  private report: CachedReport | null = null;
  private lastGoodReport: OmpUsageReport | null = null;
  private reportInFlight: Promise<Result<OmpUsageReport, OmpUsageError>> | null = null;
  private userPolicies: { at: number; value: unknown[] } | null = null;
  private version: { at: number; value: string | null } | null = null;
  /** `<omp version>\0<overlay hash>` → whether `dry-balance` accepted it. */
  private readonly checkedOverlays = new Map<string, boolean>();
  private readonly overlayStatuses = new Map<string, OverlayRecord>();
  /** Pending ids bound in this run, for `refreshIdentity` on a pending id. */
  private readonly boundPending = new Map<string, string>();

  constructor(private readonly deps: OmpAccountsServiceDeps) {}

  async list(): Promise<OmpAccountsState> {
    const report = await this.syncedReport(OMP_REPORT_REUSE_MS);
    return this.toState(await this.deps.settings.get(), report);
  }

  /** Listens for every change to the accounts or the default. Returns the unsubscribe. */
  onChanged(listener: (state: OmpAccountsState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Starts adding an account: a pending record, signed out, that the next sign-in Oh My Pi
   * reports (`omp login openai-codex` in a terminal) is bound to.
   */
  async create(label: string): Promise<Result<OmpAccount, OmpAccountsError>> {
    const cleanLabel = validLabel(label);
    if (!cleanLabel.success) return cleanLabel;
    const report = await this.syncedReport(OMP_REPORT_REUSE_MS);
    const settings = await this.deps.settings.get();
    const knownIds = new Set([
      ...(report?.accounts.map((account) => account.id) ?? []),
      ...Object.keys(settings.identities),
    ]);
    const pending: StoredOmpPendingAccount = {
      id: `${PENDING_ID_PREFIX}${(this.deps.newId ?? randomUUID)()}`,
      label: cleanLabel.data,
      createdAt: new Date(this.now()).toISOString(),
      knownIds: [...knownIds].sort(),
    };
    await this.mutate((current) => ({ ...current, pending: [...current.pending, pending] }));
    return ok(pendingAccount(pending));
  }

  async rename(id: string, label: string): Promise<Result<OmpAccount, OmpAccountsError>> {
    if (id === PRIMARY_OMP_ACCOUNT_ID) return err({ type: 'primary-immutable' });
    const cleanLabel = validLabel(label);
    if (!cleanLabel.success) return cleanLabel;
    await this.ensureReport();
    let found = false;
    const state = await this.mutate((current) => {
      if (current.pending.some((pending) => pending.id === id)) {
        found = true;
        return {
          ...current,
          pending: current.pending.map((pending) =>
            pending.id === id ? { ...pending, label: cleanLabel.data } : pending
          ),
        };
      }
      if (!this.visibleIds(current).includes(id)) return null;
      found = true;
      return { ...current, labels: { ...current.labels, [id]: cleanLabel.data } };
    });
    const account = found ? state.accounts.find((entry) => entry.id === id) : undefined;
    return account ? ok(account) : err({ type: 'not-found', accountId: id });
  }

  /**
   * Hides the account in Maestro; Oh My Pi keeps its sign-in (`/logout openai-codex` in Oh My
   * Pi signs it out). A pending account is dropped. Conversations that preferred it run as
   * Automatic.
   */
  async remove(id: string): Promise<Result<void, OmpAccountsError>> {
    if (id === PRIMARY_OMP_ACCOUNT_ID) return err({ type: 'primary-immutable' });
    await this.ensureReport();
    let found = false;
    await this.mutate((current) => {
      if (current.pending.some((pending) => pending.id === id)) {
        found = true;
        return { ...current, pending: current.pending.filter((pending) => pending.id !== id) };
      }
      if (!this.visibleIds(current).includes(id)) return null;
      found = true;
      return {
        ...current,
        hidden: [...current.hidden, id],
        defaultAccountId:
          current.defaultAccountId === id ? PRIMARY_OMP_ACCOUNT_ID : current.defaultAccountId,
      };
    });
    return found ? ok() : err({ type: 'not-found', accountId: id });
  }

  async autoSwitchOnLimit(): Promise<boolean> {
    return (await this.deps.settings.get()).autoSwitchOnLimit !== false;
  }

  /** Stored for the shared store only: Oh My Pi switches accounts at a limit by itself. */
  async setAutoSwitchOnLimit(enabled: boolean): Promise<void> {
    await this.mutate((current) => ({ ...current, autoSwitchOnLimit: enabled }));
  }

  async setDefault(id: string): Promise<Result<void, OmpAccountsError>> {
    await this.ensureReport();
    const settings = await this.deps.settings.get();
    if (id !== PRIMARY_OMP_ACCOUNT_ID && !this.visibleIds(settings).includes(id)) {
      return err({ type: 'not-found', accountId: id });
    }
    await this.mutate((current) => ({ ...current, defaultAccountId: id }));
    return ok();
  }

  /**
   * Asks Oh My Pi for its accounts again (its usage cache dropped first) and returns this one.
   * A pending account that a new sign-in was bound to returns the account it became.
   */
  async refreshIdentity(id: string): Promise<Result<OmpAccount, OmpAccountsError>> {
    await this.invalidateUsage();
    const result = await this.fetchReport(0);
    if (!result.success) {
      return err({ type: 'cli-unavailable', message: 'Oh My Pi did not report its accounts' });
    }
    const state = await this.sync(result.data);
    const target = this.boundPending.get(id) ?? id;
    const account = state.accounts.find((entry) => entry.id === target);
    return account ? ok(account) : err({ type: 'not-found', accountId: id });
  }

  /**
   * The account id a new Oh My Pi conversation is created with: the explicit choice when it
   * names an account shown in Maestro, otherwise the current default.
   */
  async resolveAccountId(explicit?: string): Promise<string> {
    await this.ensureReport();
    const settings = await this.deps.settings.get();
    if (explicit === PRIMARY_OMP_ACCOUNT_ID) return explicit;
    if (explicit && this.visibleIds(settings).includes(explicit)) return explicit;
    return this.effectiveDefault(settings);
  }

  async resolve(accountId: string | undefined): Promise<OmpAccountLaunch | null> {
    if (accountId === undefined) return null;
    const id = await this.resolveAccountId(accountId);
    if (id === PRIMARY_OMP_ACCOUNT_ID) return null;
    // An overlay Oh My Pi would reject must not reach a launch: run as Automatic for a while.
    const record = this.overlayStatuses.get(id);
    if (record?.status === 'rejected' && this.now() - record.at < OMP_REJECTED_OVERLAY_RETRY_MS) {
      return null;
    }
    return { accountId: id, overlayPath: ompOverlayPath(this.deps.accountsRoot, id) };
  }

  /**
   * Writes the account's overlay. When the account is not a signed-in account Oh My Pi can
   * match, or Oh My Pi rejects the overlay (`dry-balance` once per Oh My Pi version and overlay),
   * a neutral overlay (a comment and `{}`, which Oh My Pi accepts) is written to the same path
   * instead, so a launch whose environment already names the file runs as Automatic rather than
   * failing. Throws only when the file cannot be written (as the Codex equivalent throws when
   * its folder cannot be prepared) or the path is not this account's.
   */
  async prepare(launch: OmpAccountLaunch): Promise<void> {
    const file = ompOverlayPath(this.deps.accountsRoot, launch.accountId);
    if (file !== launch.overlayPath) throw new Error('The overlay path does not match the account');
    await this.withOverlayLock(launch.accountId, async () => {
      const text = await this.overlayText(launch.accountId).catch((error: unknown) => {
        this.reject(launch.accountId, `the overlay could not be built: ${messageOf(error)}`);
        return null;
      });
      await writeOmpOverlay(this.deps.accountsRoot, launch.accountId, text ?? NEUTRAL_OMP_OVERLAY, {
        fs: this.deps.fs,
      });
    });
  }

  /** Whether Oh My Pi accepted the account's last overlay, for diagnostics. */
  overlayStatus(accountId: string): OmpOverlayStatus {
    return this.overlayStatuses.get(accountId)?.status ?? 'unchecked';
  }

  /** Accounts whose preference could not be applied lately, and why, for the settings page. */
  overlayProblems(): OmpOverlayProblem[] {
    return [...this.overlayStatuses.entries()]
      .filter(([, record]) => record.status === 'rejected')
      .map(([accountId, record]) => ({
        accountId,
        problem: record.problem ?? 'Oh My Pi rejected the overlay',
        at: new Date(record.at).toISOString(),
      }));
  }

  private reject(accountId: string, problem: string): void {
    this.overlayStatuses.set(accountId, { status: 'rejected', at: this.now(), problem });
    this.deps.logger.warn('OmpAccounts: launching as Automatic; the overlay was not applied', {
      accountId: accountId.slice(0, 16),
      problem,
    });
  }

  /** Drops Oh My Pi's usage cache and this service's, so the next answer is new. */
  async invalidateUsage(): Promise<void> {
    this.report = null;
    await this.deps.cli.run('usage-invalidate').catch(() => undefined);
  }

  /** Every account with usage, Automatic first, keyed for the shared usage service. */
  async usageAccounts(): Promise<Array<{ id: string; configDir: string }>> {
    const state = await this.list();
    return state.accounts
      .filter((account) => !account.id.startsWith(PENDING_ID_PREFIX))
      .map((account) => ({ id: account.id, configDir: account.id }));
  }

  /** The usage fetcher for the shared usage service: one `omp usage` run serves every account. */
  async fetchUsage(key: string): Promise<Result<OmpUsageSnapshot, OmpUsageError>> {
    const result = await this.fetchReport(OMP_USAGE_REUSE_MS);
    if (!result.success) return result;
    await this.sync(result.data).catch(() => undefined);
    if (key === PRIMARY_OMP_ACCOUNT_ID) return result.data.capacity;
    const account = result.data.accounts.find((entry) => entry.id === key);
    return account ? account.usage : err({ type: 'not-logged-in' });
  }

  /** The accounts Oh My Pi last reported, or null when it never answered. */
  async discoveredAccounts(): Promise<OmpDiscoveredAccount[] | null> {
    return (await this.syncedReport(OMP_REPORT_REUSE_MS))?.accounts ?? null;
  }

  /** `omp --version`, for example `omp/19.6.0`, or null when the CLI cannot be run. */
  async cliVersion(): Promise<string | null> {
    if (this.version && this.now() - this.version.at < CONFIG_REUSE_MS) return this.version.value;
    const result = await this.deps.cli.run('version').catch(() => null);
    const value = result?.exitCode === 0 ? result.stdout.trim().split(/\s+/)[0] || null : null;
    this.version = { at: this.now(), value };
    return value;
  }

  // ---------------------------------------------------------------------------------------------

  /** Until Oh My Pi has answered once, only accounts seen in earlier runs would be known. */
  private async ensureReport(): Promise<void> {
    if (!this.lastGoodReport) await this.syncedReport(OMP_REPORT_REUSE_MS);
  }

  private async overlayText(accountId: string): Promise<string | null> {
    const report = await this.syncedReport(OMP_REPORT_REUSE_MS);
    const settings = await this.deps.settings.get();
    if (!report || !this.visibleIds(settings).includes(accountId)) {
      this.deps.logger.warn('OmpAccounts: launching as Automatic; the account is not available', {
        accountId: accountId.slice(0, 16),
        reason: report ? 'not shown in Maestro' : 'Oh My Pi did not report its accounts',
      });
      return null;
    }
    const policies = buildOmpOverlayPolicies({
      preferredId: accountId,
      accounts: report.accounts,
      userPolicies: await this.readUserPolicies(),
    });
    if (!policies) {
      this.deps.logger.warn('OmpAccounts: launching as Automatic; the account is signed out', {
        accountId: accountId.slice(0, 16),
      });
      return null;
    }
    const problems = validateOmpOverlay(policies);
    if (problems.length > 0) {
      this.reject(accountId, `the overlay is invalid: ${problems.join('; ')}`);
      return null;
    }
    const text = renderOmpOverlay(policies);
    const accepted = await this.checkOverlay(accountId, text);
    if (accepted === false) {
      this.reject(accountId, 'Oh My Pi rejected the overlay (ConfigurationError)');
      return null;
    }
    this.overlayStatuses.set(accountId, {
      status: accepted ? 'accepted' : 'unchecked',
      at: this.now(),
    });
    return text;
  }

  /**
   * Runs `omp dry-balance` with the overlay loaded (from a check file beside the real one), once
   * per Oh My Pi version and overlay text. It makes no model call. False when Oh My Pi rejects
   * the configuration; null when the check could not run (the overlay is then used as built).
   */
  private async checkOverlay(accountId: string, text: string): Promise<boolean | null> {
    const version = await this.cliVersion();
    const key = `${version ?? '?'}\0${createHash('sha256').update(text).digest('hex')}`;
    const known = this.checkedOverlays.get(key);
    if (known !== undefined) return known;
    let checkFile: string | null = null;
    try {
      checkFile = await writeOmpOverlay(this.deps.accountsRoot, accountId, text, {
        suffix: '.check',
        fs: this.deps.fs,
      });
      const result = await this.deps.cli.run('dry-balance', { overlayPath: checkFile });
      const rejected = /ConfigurationError|Config overlay not found|Failed to read config/.test(
        result.stderr
      );
      this.checkedOverlays.set(key, !rejected);
      return !rejected;
    } catch (error) {
      this.deps.logger.warn('OmpAccounts: the overlay check could not run', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    } finally {
      if (checkFile) {
        await (this.deps.fs ?? nodeFs).rm(checkFile, { force: true }).catch(() => undefined);
      }
    }
  }

  private async readUserPolicies(): Promise<unknown[]> {
    if (this.userPolicies && this.now() - this.userPolicies.at < CONFIG_REUSE_MS) {
      return this.userPolicies.value;
    }
    let value: unknown[] = [];
    try {
      const result = await this.deps.cli.run('user-policies');
      if (result.exitCode === 0) {
        const parsed: unknown = JSON.parse(result.stdout);
        const inner =
          typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
            ? (parsed as { value?: unknown }).value
            : parsed;
        if (Array.isArray(inner)) value = inner;
      }
    } catch {
      value = [];
    }
    this.userPolicies = { at: this.now(), value };
    return value;
  }

  /** The latest report (reused for `maxAgeMs`), with the registry brought up to date from it. */
  private async syncedReport(maxAgeMs: number): Promise<OmpUsageReport | null> {
    const result = await this.fetchReport(maxAgeMs);
    if (result.success) {
      await this.sync(result.data).catch((error: unknown) => {
        this.deps.logger.warn('OmpAccounts: could not store the accounts Oh My Pi reported', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
      return result.data;
    }
    return this.lastGoodReport;
  }

  /** One `omp usage` run at a time; an answer younger than `maxAgeMs` is reused. */
  private async fetchReport(maxAgeMs: number): Promise<Result<OmpUsageReport, OmpUsageError>> {
    if (this.report && maxAgeMs > 0 && this.now() - this.report.at < maxAgeMs) {
      return this.report.result;
    }
    if (this.reportInFlight) return this.reportInFlight;
    const request = this.runUsage().finally(() => {
      this.reportInFlight = null;
    });
    this.reportInFlight = request;
    return request;
  }

  private async runUsage(): Promise<Result<OmpUsageReport, OmpUsageError>> {
    let result: Result<OmpUsageReport, OmpUsageError>;
    try {
      const answer = await this.deps.cli.run('usage');
      result =
        answer.exitCode === 0
          ? parseOmpUsageReport(answer.stdout)
          : err({ type: 'network', message: 'Oh My Pi could not report usage' });
    } catch (error) {
      result = err({
        type: 'network',
        message: error instanceof Error ? error.message : 'Oh My Pi could not be run',
      });
    }
    this.report = { at: this.now(), result };
    if (result.success) this.lastGoodReport = result.data;
    return result;
  }

  /**
   * Brings the registry up to date with a report: binds pending accounts to new sign-ins, drops
   * expired ones and refreshes the display cache. Writes only when something changed.
   */
  private sync(report: OmpUsageReport): Promise<OmpAccountsState> {
    return this.mutate((current) => {
      const now = this.now();
      let changed = false;
      const identities = { ...current.identities };
      for (const account of report.accounts) {
        const before = identities[account.id];
        const next: StoredOmpIdentity = {
          ...(before ?? {}),
          ...(account.email && { email: account.email }),
          ...(account.plan && { plan: account.plan }),
          firstSeenAt: before?.firstSeenAt ?? new Date(now).toISOString(),
        };
        if (
          !before ||
          before.email !== next.email ||
          before.plan !== next.plan ||
          before.firstSeenAt !== next.firstSeenAt
        ) {
          identities[account.id] = next;
          changed = true;
        }
      }

      let labels = current.labels;
      let hidden = current.hidden;
      const pending: StoredOmpPendingAccount[] = [];
      const taken = new Set<string>();
      for (const record of current.pending) {
        const created = Date.parse(record.createdAt);
        if (!Number.isFinite(created) || now - created > OMP_PENDING_TTL_MS) {
          changed = true;
          continue;
        }
        const signedIn = report.accounts.filter(
          (account) => account.signedIn && !taken.has(account.id)
        );
        const target =
          signedIn.find((account) => !record.knownIds.includes(account.id)) ??
          signedIn.find((account) => hidden.includes(account.id));
        if (!target) {
          pending.push(record);
          continue;
        }
        taken.add(target.id);
        labels = { ...labels, [target.id]: record.label };
        hidden = hidden.filter((id) => id !== target.id);
        this.boundPending.set(record.id, target.id);
        changed = true;
      }
      if (!changed) return null;
      return { ...current, identities, labels, hidden, pending };
    });
  }

  /**
   * One settings change at a time, each applied to the latest stored value. A change that
   * returns null writes nothing and tells no one.
   */
  private mutate(
    change: (settings: OmpAccountsSettings) => OmpAccountsSettings | null
  ): Promise<OmpAccountsState> {
    const run = this.mutations.then(async () => {
      const current = await this.deps.settings.get();
      const next = change(current);
      const state = this.toState(next ?? current, this.lastGoodReport);
      if (!next) return state;
      await this.deps.settings.update(next);
      for (const listener of this.listeners) listener(state);
      return state;
    });
    this.mutations = run.catch(() => undefined);
    return run;
  }

  private withOverlayLock<T>(id: string, work: () => Promise<T>): Promise<T> {
    const run = (this.overlayLocks.get(id) ?? Promise.resolve()).then(work, work);
    const tail = run
      .catch(() => undefined)
      .then(() => {
        if (this.overlayLocks.get(id) === tail) this.overlayLocks.delete(id);
      });
    this.overlayLocks.set(id, tail);
    return run;
  }

  /**
   * The accounts shown in Maestro: every account Oh My Pi reported or Maestro has seen before,
   * except hidden ones, oldest first.
   */
  private visibleIds(settings: OmpAccountsSettings): string[] {
    const ids = new Set<string>([
      ...(this.lastGoodReport?.accounts.map((account) => account.id) ?? []),
      ...Object.keys(settings.identities),
      ...Object.keys(settings.labels),
    ]);
    const hidden = new Set(settings.hidden);
    const reported = this.lastGoodReport?.accounts.map((account) => account.id) ?? [];
    const order = (id: string) => {
      const index = reported.indexOf(id);
      return index === -1 ? reported.length : index;
    };
    // Oldest first; accounts first seen together keep Oh My Pi's order.
    return [...ids]
      .filter((id) => isOmpAccountId(id) && !hidden.has(id))
      .sort((left, right) => {
        const leftSeen = settings.identities[left]?.firstSeenAt ?? '';
        const rightSeen = settings.identities[right]?.firstSeenAt ?? '';
        if (leftSeen !== rightSeen) return leftSeen < rightSeen ? -1 : 1;
        return order(left) - order(right) || left.localeCompare(right);
      });
  }

  private effectiveDefault(settings: OmpAccountsSettings): string {
    return this.visibleIds(settings).includes(settings.defaultAccountId)
      ? settings.defaultAccountId
      : PRIMARY_OMP_ACCOUNT_ID;
  }

  private toState(settings: OmpAccountsSettings, report: OmpUsageReport | null): OmpAccountsState {
    const discovered = new Map(report?.accounts.map((account) => [account.id, account]) ?? []);
    const accounts: OmpAccount[] = this.visibleIds(settings).map((id) => {
      const live = discovered.get(id);
      const cached = settings.identities[id];
      const email = live?.email ?? cached?.email;
      const plan = live?.plan ?? cached?.plan;
      return {
        id,
        label: settings.labels[id] ?? defaultOmpAccountLabel(email, plan),
        kind: 'extra',
        ...(email && { email }),
        ...(plan && { plan }),
        loggedIn: live?.signedIn === true,
        ...(cached?.firstSeenAt && { createdAt: cached.firstSeenAt }),
      };
    });
    const signedIn = report
      ? report.accounts.some((account) => account.signedIn)
      : accounts.length > 0;
    const primary: OmpAccount = {
      id: PRIMARY_OMP_ACCOUNT_ID,
      label: AUTOMATIC_OMP_LABEL,
      kind: 'primary',
      loggedIn: signedIn,
    };
    return {
      accounts: [primary, ...accounts, ...settings.pending.map(pendingAccount)],
      defaultAccountId: this.effectiveDefault(settings),
      autoSwitchOnLimit: settings.autoSwitchOnLimit !== false,
    };
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createOmpAccountsService(deps: OmpAccountsServiceDeps): OmpAccountsService {
  return new OmpAccountsService(deps);
}

function pendingAccount(pending: StoredOmpPendingAccount): OmpAccount {
  return {
    id: pending.id,
    label: pending.label,
    kind: 'extra',
    loggedIn: false,
    createdAt: pending.createdAt,
  };
}

function validLabel(label: string): Result<string, OmpAccountsError> {
  const clean = label.trim();
  if (!clean) return err({ type: 'invalid-label', message: 'Give the account a name' });
  if (clean.length > MAX_OMP_ACCOUNT_LABEL_LENGTH) {
    return err({
      type: 'invalid-label',
      message: `Use at most ${MAX_OMP_ACCOUNT_LABEL_LENGTH} characters`,
    });
  }
  return ok(clean);
}
