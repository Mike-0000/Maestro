import { randomUUID } from 'node:crypto';
import nodeFs from 'node:fs/promises';
import path from 'node:path';
import { err, ok, type Result } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import {
  MAX_CODEX_ACCOUNT_LABEL_LENGTH,
  PRIMARY_CODEX_ACCOUNT_ID,
  type CodexAccount,
  type CodexAccountsError,
  type CodexAccountsState,
  type CodexUsageSnapshot,
} from '../../api/codex-types';
import {
  applyCodexAccountEnv,
  type CodexAccountLaunch,
  type CodexAccountLaunchResolver,
  type CodexAccountSessionEnv,
} from '../../api/node/codex-launch';
import type {
  CodexAccountsSettings,
  StoredCodexAccount,
  StoredCodexIdentity,
} from '../../contributions/codex-settings';
import { CLAUDE_ACCOUNT_ID_PATTERN } from '../../contributions/settings';
import type { AccountFolderFs } from '../account-folder';
import type { CodexCliRunner } from './codex-cli';
import { codexConfigFile, primarySqliteHome } from './codex-home';
import { prepareCodexAccountFolder, removeCodexAccountFolder } from './codex-home-folder';
import { parseCodexLoginStatus, type CodexIdentity } from './codex-identity';
import {
  readCodexAccount,
  type CodexAppServerQueryFn,
  type CodexUsageError,
} from './codex-usage-client';

const PRIMARY_LABEL = 'Primary';

/** Where the registry is kept: the `codexAccounts` app setting. */
export type CodexAccountsSettingsStore = {
  get(): Promise<CodexAccountsSettings>;
  update(value: CodexAccountsSettings): Promise<void>;
};

export type CodexAccountsServiceDeps = {
  settings: CodexAccountsSettingsStore;
  /** Holds one folder per extra account: `<userData>/codex-accounts`. */
  accountsRoot: string;
  /** The primary account's `CODEX_HOME` (`primaryCodexHome`). */
  primaryHome: string;
  platform: NodeJS.Platform;
  /** `login status`, `logout` and `--version`. */
  cli: Pick<CodexCliRunner, 'run'>;
  /** `codex app-server` for identity and usage. */
  queryAppServer: CodexAppServerQueryFn;
  logger: Pick<Logger, 'warn'>;
  fs?: AccountFolderFs;
  newId?: () => string;
  now?: () => Date;
};

/**
 * The registry of ChatGPT (Codex) accounts and the `CODEX_HOME` folders behind the extra ones.
 * It never opens a sign-in file: signing in and out is the CLI's work, and identity is what the
 * CLI's app server reports.
 */
export class CodexAccountsService implements CodexAccountLaunchResolver {
  private readonly listeners = new Set<(state: CodexAccountsState) => void>();
  private readonly folderLocks = new Map<string, Promise<unknown>>();
  private mutations: Promise<unknown> = Promise.resolve();
  /** Accounts on their way out: still in the registry, no longer usable. */
  private readonly removing = new Set<string>();

  constructor(private readonly deps: CodexAccountsServiceDeps) {}

  async list(): Promise<CodexAccountsState> {
    return this.toState(await this.deps.settings.get());
  }

  /** Listens for every change to the accounts or the default. Returns the unsubscribe. */
  onChanged(listener: (state: CodexAccountsState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async create(label: string): Promise<Result<CodexAccount, CodexAccountsError>> {
    const cleanLabel = validLabel(label);
    if (!cleanLabel.success) return cleanLabel;
    const id = (this.deps.newId ?? randomUUID)();
    const configDir = this.configDir(id);
    try {
      await this.inFolder(id, () => prepareCodexAccountFolder(configDir, this.folderEnvironment()));
    } catch (error) {
      await this.inFolder(id, () =>
        removeCodexAccountFolder(configDir, this.deps.accountsRoot, this.deps.fs)
      ).catch(() => undefined);
      return err({ type: 'folder-failed', message: errorMessage(error) });
    }
    const stored: StoredCodexAccount = {
      id,
      label: cleanLabel.data,
      createdAt: (this.deps.now?.() ?? new Date()).toISOString(),
    };
    await this.mutate((settings) => ({ ...settings, accounts: [...settings.accounts, stored] }));
    return ok(this.toAccount(stored));
  }

  async rename(id: string, label: string): Promise<Result<CodexAccount, CodexAccountsError>> {
    if (id === PRIMARY_CODEX_ACCOUNT_ID) return err({ type: 'primary-immutable' });
    const cleanLabel = validLabel(label);
    if (!cleanLabel.success) return cleanLabel;
    return this.updateStored(id, (account) => ({ ...account, label: cleanLabel.data }));
  }

  /**
   * Signs the account out (`codex logout` under its home, which clears a file or keyring
   * sign-in) and deletes its folder without following its links, so the shared setup in the
   * primary home is untouched. Conversations that used it fall back to the default account.
   */
  async remove(id: string): Promise<Result<void, CodexAccountsError>> {
    if (id === PRIMARY_CODEX_ACCOUNT_ID) return err({ type: 'primary-immutable' });
    const settings = await this.deps.settings.get();
    if (!settings.accounts.some((account) => account.id === id) || this.removing.has(id)) {
      return err({ type: 'not-found', accountId: id });
    }
    const configDir = this.configDir(id);
    this.removing.add(id);
    try {
      // Best effort: an account that cannot be signed out is still removed.
      const launch = await this.launchFor(id).catch(() => null);
      if (launch) await this.deps.cli.run(['logout'], launch).catch(() => undefined);
      try {
        await this.inFolder(id, () =>
          removeCodexAccountFolder(configDir, this.deps.accountsRoot, this.deps.fs)
        );
      } catch (error) {
        return err({ type: 'folder-failed', message: errorMessage(error) });
      }
      await this.mutate((current) => ({
        ...current,
        accounts: current.accounts.filter((account) => account.id !== id),
        defaultAccountId:
          current.defaultAccountId === id ? PRIMARY_CODEX_ACCOUNT_ID : current.defaultAccountId,
      }));
      return ok();
    } finally {
      this.removing.delete(id);
    }
  }

  async autoSwitchOnLimit(): Promise<boolean> {
    return (await this.deps.settings.get()).autoSwitchOnLimit !== false;
  }

  async setAutoSwitchOnLimit(enabled: boolean): Promise<void> {
    await this.mutate((current) => ({ ...current, autoSwitchOnLimit: enabled }));
  }

  async setDefault(id: string): Promise<Result<void, CodexAccountsError>> {
    const settings = await this.deps.settings.get();
    if (!isKnown(settings, id)) return err({ type: 'not-found', accountId: id });
    await this.mutate((current) => ({ ...current, defaultAccountId: id }));
    return ok();
  }

  /**
   * Asks Codex who the account is signed in as (`account/read`, else `codex login status`) and
   * remembers the email, plan and sign-in state; nothing else of the answer is kept.
   */
  async refreshIdentity(id: string): Promise<Result<CodexAccount, CodexAccountsError>> {
    const settings = await this.deps.settings.get();
    if (!isKnown(settings, id)) return err({ type: 'not-found', accountId: id });
    const identity = await this.readIdentity(id);
    if (!identity.success) return identity;
    return this.storeIdentity(id, identity.data);
  }

  /** What Codex reports about the account's sign-in right now, without storing it. */
  async readIdentity(id: string): Promise<Result<CodexIdentity, CodexAccountsError>> {
    let launch: CodexAccountLaunch | null;
    try {
      launch = await this.launchFor(id);
    } catch (error) {
      return err({ type: 'folder-failed', message: errorMessage(error) });
    }
    const report = await readCodexAccount(launch, this.deps.queryAppServer, Date.now).catch(
      () => null
    );
    if (report?.identity) return ok(report.identity);

    try {
      const status = await this.deps.cli.run(['login', 'status'], launch);
      const parsed = parseCodexLoginStatus(`${status.stdout}\n${status.stderr}`, status.exitCode);
      if (parsed) return ok(parsed);
    } catch (error) {
      return err({ type: 'cli-unavailable', message: errorMessage(error) });
    }
    return err({ type: 'cli-unavailable', message: 'Codex did not report its sign-in' });
  }

  /**
   * The usage fetcher for the shared usage service, keyed by the sign-in folder
   * (`signInFolders`). Identity comes in the same app-server answer and is stored when it
   * changed, so the account list stays current without another process.
   */
  async fetchUsage(configDir: string): Promise<Result<CodexUsageSnapshot, CodexUsageError>> {
    const folders = await this.signInFolders();
    const account = folders.find((folder) => samePath(folder.configDir, configDir));
    if (!account) return err({ type: 'not-logged-in' });
    const launch = await this.launchFor(account.id);
    const report = await readCodexAccount(launch, this.deps.queryAppServer, Date.now);
    if (report.identity) {
      await this.storeIdentityIfChanged(account.id, report.identity).catch(() => undefined);
    }
    return report.usage;
  }

  /**
   * The account id a new Codex conversation is created with: the explicit choice when it names
   * an account that exists, otherwise the current default.
   */
  async resolveAccountId(explicit?: string): Promise<string> {
    const settings = this.usable(await this.deps.settings.get());
    return explicit && isKnown(settings, explicit) ? explicit : effectiveDefault(settings);
  }

  async resolve(accountId: string | undefined): Promise<CodexAccountLaunch | null> {
    if (accountId === undefined) return null;
    const id = await this.resolveAccountId(accountId);
    if (id === PRIMARY_CODEX_ACCOUNT_ID) return null;
    return this.extraLaunch(id);
  }

  async prepare(launch: CodexAccountLaunch): Promise<void> {
    let result;
    try {
      result = await this.inFolder(launch.accountId, async () => {
        // Checked with the folder held: a removal that got here first has already deleted it.
        const settings = this.usable(await this.deps.settings.get());
        if (!settings.accounts.some((account) => account.id === launch.accountId)) {
          throw new Error('the account was removed');
        }
        return prepareCodexAccountFolder(
          this.configDir(launch.accountId),
          this.folderEnvironment()
        );
      });
    } catch (error) {
      throw new Error(`Could not prepare the ChatGPT account folder: ${errorMessage(error)}`, {
        cause: error,
      });
    }
    if (result.skipped.length > 0) {
      this.deps.logger.warn('CodexAccounts: some of the shared setup was not brought over', {
        accountId: launch.accountId,
        skipped: result.skipped,
      });
    }
  }

  /** Every account with its `CODEX_HOME`, primary first, as `list` orders. */
  async signInFolders(): Promise<Array<{ id: string; configDir: string }>> {
    const settings = await this.deps.settings.get();
    return [
      { id: PRIMARY_CODEX_ACCOUNT_ID, configDir: this.deps.primaryHome },
      ...settings.accounts.map((account) => ({
        id: account.id,
        configDir: this.configDir(account.id),
      })),
    ];
  }

  /**
   * The variables a sign-in terminal for this account runs with, its folder brought up to date
   * first. Null for the primary account. Throws when the account does not exist.
   */
  async loginEnv(accountId: string): Promise<CodexAccountSessionEnv | null> {
    const settings = this.usable(await this.deps.settings.get());
    if (!isKnown(settings, accountId)) throw new Error('That ChatGPT account no longer exists');
    if (accountId === PRIMARY_CODEX_ACCOUNT_ID) return null;
    const launch = await this.extraLaunch(accountId);
    await this.prepare(launch);
    return applyCodexAccountEnv({}, launch);
  }

  /** Where every account's SQLite state lives: the primary account's. */
  async sqliteHome(): Promise<string> {
    const fs = this.deps.fs ?? nodeFs;
    const text = await fs
      .readFile(codexConfigFile(this.deps.primaryHome), 'utf8')
      .catch(() => null);
    return primarySqliteHome(this.deps.primaryHome, text);
  }

  /** The launch for any known account id: null for the primary one. */
  private async launchFor(id: string): Promise<CodexAccountLaunch | null> {
    return id === PRIMARY_CODEX_ACCOUNT_ID ? null : this.extraLaunch(id);
  }

  private async extraLaunch(id: string): Promise<CodexAccountLaunch> {
    return { accountId: id, configDir: this.configDir(id), sqliteHome: await this.sqliteHome() };
  }

  private async storeIdentity(
    id: string,
    identity: CodexIdentity
  ): Promise<Result<CodexAccount, CodexAccountsError>> {
    if (id === PRIMARY_CODEX_ACCOUNT_ID) {
      const state = await this.mutate((current) => ({
        ...current,
        primaryIdentity: storedIdentity(identity),
      }));
      return ok(state.accounts[0]!);
    }
    return this.updateStored(id, (account) => ({
      id: account.id,
      label: account.label,
      createdAt: account.createdAt,
      ...storedIdentity(identity),
    }));
  }

  private async storeIdentityIfChanged(id: string, identity: CodexIdentity): Promise<void> {
    const settings = await this.deps.settings.get();
    const current =
      id === PRIMARY_CODEX_ACCOUNT_ID
        ? settings.primaryIdentity
        : settings.accounts.find((account) => account.id === id);
    if (!current) return;
    const next = storedIdentity(identity);
    if (
      current.loggedIn === next.loggedIn &&
      current.email === next.email &&
      current.plan === next.plan
    ) {
      return;
    }
    await this.storeIdentity(id, identity);
  }

  private usable(settings: CodexAccountsSettings): CodexAccountsSettings {
    if (this.removing.size === 0) return settings;
    return {
      ...settings,
      accounts: settings.accounts.filter((account) => !this.removing.has(account.id)),
    };
  }

  private configDir(id: string): string {
    // Ids become folder names; anything else could name a path outside the accounts folder.
    if (id === PRIMARY_CODEX_ACCOUNT_ID || !CLAUDE_ACCOUNT_ID_PATTERN.test(id)) {
      throw new Error('Not an extra ChatGPT account id');
    }
    return path.join(this.deps.accountsRoot, id);
  }

  private folderEnvironment() {
    return { primaryHome: this.deps.primaryHome, platform: this.deps.platform, fs: this.deps.fs };
  }

  private async updateStored(
    id: string,
    update: (account: StoredCodexAccount) => StoredCodexAccount
  ): Promise<Result<CodexAccount, CodexAccountsError>> {
    let updated: StoredCodexAccount | undefined;
    await this.mutate((settings) => ({
      ...settings,
      accounts: settings.accounts.map((account) => {
        if (account.id !== id) return account;
        updated = update(account);
        return updated;
      }),
    }));
    return updated ? ok(this.toAccount(updated)) : err({ type: 'not-found', accountId: id });
  }

  /** One settings change at a time, each applied to the latest stored value. */
  private mutate(
    change: (settings: CodexAccountsSettings) => CodexAccountsSettings
  ): Promise<CodexAccountsState> {
    const run = this.mutations.then(async () => {
      const next = change(await this.deps.settings.get());
      await this.deps.settings.update(next);
      const state = this.toState(next);
      for (const listener of this.listeners) listener(state);
      return state;
    });
    this.mutations = run.catch(() => undefined);
    return run;
  }

  /** Preparing and removing one account's folder never overlap. */
  private inFolder<T>(id: string, work: () => Promise<T>): Promise<T> {
    const run = (this.folderLocks.get(id) ?? Promise.resolve()).then(work, work);
    const tail = run
      .catch(() => undefined)
      .then(() => {
        if (this.folderLocks.get(id) === tail) this.folderLocks.delete(id);
      });
    this.folderLocks.set(id, tail);
    return run;
  }

  private toState(settings: CodexAccountsSettings): CodexAccountsState {
    const primary: CodexAccount = {
      id: PRIMARY_CODEX_ACCOUNT_ID,
      label: PRIMARY_LABEL,
      kind: 'primary',
      ...shownIdentity(settings.primaryIdentity),
    };
    return {
      accounts: [primary, ...settings.accounts.map((account) => this.toAccount(account))],
      defaultAccountId: effectiveDefault(settings),
      autoSwitchOnLimit: settings.autoSwitchOnLimit !== false,
    };
  }

  private toAccount(stored: StoredCodexAccount): CodexAccount {
    return {
      id: stored.id,
      label: stored.label,
      kind: 'extra',
      configDir: this.configDir(stored.id),
      ...shownIdentity(stored),
      createdAt: stored.createdAt,
    };
  }
}

export function createCodexAccountsService(deps: CodexAccountsServiceDeps): CodexAccountsService {
  return new CodexAccountsService(deps);
}

function isKnown(settings: CodexAccountsSettings, id: string): boolean {
  return id === PRIMARY_CODEX_ACCOUNT_ID || settings.accounts.some((account) => account.id === id);
}

function effectiveDefault(settings: CodexAccountsSettings): string {
  return isKnown(settings, settings.defaultAccountId)
    ? settings.defaultAccountId
    : PRIMARY_CODEX_ACCOUNT_ID;
}

/** Only email, plan and the sign-in flag are ever stored. */
function storedIdentity(identity: CodexIdentity): StoredCodexIdentity {
  return {
    loggedIn: identity.loggedIn,
    ...(identity.email && { email: identity.email }),
    ...(identity.plan && { plan: identity.plan }),
  };
}

function shownIdentity(
  identity: StoredCodexIdentity
): Pick<CodexAccount, 'email' | 'plan' | 'loggedIn'> {
  return {
    ...(identity.email && { email: identity.email }),
    ...(identity.plan && { plan: identity.plan }),
    loggedIn: identity.loggedIn === true,
  };
}

function validLabel(label: string): Result<string, CodexAccountsError> {
  const clean = label.trim();
  if (!clean) return err({ type: 'invalid-label', message: 'Give the account a name' });
  if (clean.length > MAX_CODEX_ACCOUNT_LABEL_LENGTH) {
    return err({
      type: 'invalid-label',
      message: `Use at most ${MAX_CODEX_ACCOUNT_LABEL_LENGTH} characters`,
    });
  }
  return ok(clean);
}

function samePath(left: string, right: string): boolean {
  const normalize = (value: string) => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
