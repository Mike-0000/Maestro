import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRIMARY_CODEX_ACCOUNT_ID } from '../../api/codex-types';
import {
  DEFAULT_CODEX_ACCOUNTS_SETTINGS,
  type CodexAccountsSettings,
} from '../../contributions/codex-settings';
import { CodexAccountsService } from './codex-accounts-service';
import type { CodexAppServerAnswers } from './codex-app-server';
import type { CodexCliResult } from './codex-cli';
import type { CodexAppServerQueryFn } from './codex-usage-client';

let root: string;
let primary: string;
let accountsRoot: string;
let stored: CodexAccountsSettings;

const exists = (file: string) =>
  lstat(file).then(
    () => true,
    () => false
  );

const SIGNED_IN: CodexAppServerAnswers = {
  account: {
    ok: true,
    result: {
      account: { type: 'chatgpt', email: 'work@example.com', planType: 'pro' },
      userId: 'user-secret',
    },
  },
  rateLimits: {
    ok: true,
    result: {
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1797709626 },
        secondary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: 1797709626 },
        planType: 'pro',
      },
    },
  },
};

function createService(
  options: {
    query?: CodexAppServerQueryFn;
    run?: (args: string[]) => Promise<CodexCliResult>;
  } = {}
) {
  let nextId = 1;
  const query = vi.fn<CodexAppServerQueryFn>(
    options.query ?? (async () => ({ success: true, data: SIGNED_IN }))
  );
  const run = vi.fn(
    async (args: string[], _launch: unknown): Promise<CodexCliResult> =>
      options.run ? options.run(args) : { exitCode: 0, stdout: '', stderr: '' }
  );
  const service = new CodexAccountsService({
    settings: {
      get: async () => stored,
      update: async (value) => {
        stored = value;
      },
    },
    accountsRoot,
    primaryHome: primary,
    platform: process.platform,
    cli: { run },
    queryAppServer: query,
    logger: { warn: vi.fn() },
    newId: () => `account-${nextId++}`,
    now: () => new Date('2026-12-12T12:00:00.000Z'),
  });
  return { service, query, run };
}

async function created(service: CodexAccountsService, label: string) {
  const result = await service.create(label);
  if (!result.success) throw new Error(`create failed: ${result.error.type}`);
  return result.data;
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'codex-accounts-service-'));
  primary = path.join(root, 'home', '.codex');
  accountsRoot = path.join(root, 'data', 'codex-accounts');
  stored = DEFAULT_CODEX_ACCOUNTS_SETTINGS;
  await mkdir(path.join(primary, 'sessions'), { recursive: true });
  await writeFile(path.join(primary, 'sessions', 'rollout.jsonl'), 'shared');
  await writeFile(path.join(primary, 'auth.json'), '{"tokens":"primary"}');
  await writeFile(path.join(primary, 'config.toml'), 'model = "gpt-5"\n');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('CodexAccountsService', () => {
  it('starts with only the primary account, which is the default', async () => {
    const { service } = createService();
    expect(await service.list()).toEqual({
      accounts: [{ id: 'primary', label: 'Primary', kind: 'primary', loggedIn: false }],
      defaultAccountId: 'primary',
      autoSwitchOnLimit: true,
    });
  });

  it('creates an account with a prepared folder and stores no path or credential', async () => {
    const { service } = createService();
    const account = await created(service, '  Work  ');

    expect(account).toMatchObject({ id: 'account-1', label: 'Work', kind: 'extra' });
    expect(account.configDir).toBe(path.join(accountsRoot, 'account-1'));
    expect(stored.accounts).toEqual([
      { id: 'account-1', label: 'Work', createdAt: '2026-12-12T12:00:00.000Z' },
    ]);
    expect((await lstat(path.join(accountsRoot, 'account-1', 'sessions'))).isSymbolicLink()).toBe(
      true
    );
    expect(await exists(path.join(accountsRoot, 'account-1', 'auth.json'))).toBe(false);
  });

  it('removes an account: signs it out under its own home, deletes the folder, keeps the shared setup', async () => {
    const { service, run } = createService();
    await created(service, 'Work');
    await service.setDefault('account-1');

    expect(await service.remove('account-1')).toEqual({ success: true });

    expect(run).toHaveBeenCalledWith(['logout'], {
      accountId: 'account-1',
      configDir: path.join(accountsRoot, 'account-1'),
      sqliteHome: primary,
    });
    expect(await exists(path.join(accountsRoot, 'account-1'))).toBe(false);
    expect(await readFile(path.join(primary, 'sessions', 'rollout.jsonl'), 'utf8')).toBe('shared');
    expect(await readFile(path.join(primary, 'auth.json'), 'utf8')).toContain('primary');
    expect(stored.accounts).toEqual([]);
    expect(stored.defaultAccountId).toBe(PRIMARY_CODEX_ACCOUNT_ID);
  });

  it('never signs out or removes the primary account', async () => {
    const { service, run } = createService();
    expect(await service.remove('primary')).toEqual({
      success: false,
      error: { type: 'primary-immutable' },
    });
    expect(run).not.toHaveBeenCalled();
  });

  it('stores only email, plan and sign-in state from the app server', async () => {
    const { service, query } = createService();
    await created(service, 'Work');

    const refreshed = await service.refreshIdentity('account-1');

    expect(refreshed).toMatchObject({
      success: true,
      data: { email: 'work@example.com', plan: 'pro', loggedIn: true },
    });
    expect(query).toHaveBeenCalledWith(
      {
        accountId: 'account-1',
        configDir: path.join(accountsRoot, 'account-1'),
        sqliteHome: primary,
      },
      ['account', 'rateLimits']
    );
    expect(JSON.stringify(stored)).not.toContain('secret');
  });

  it('falls back to login status when the app server does not answer', async () => {
    const { service, run } = createService({
      query: async () => ({ success: false, error: { type: 'timeout' } }),
      run: async () => ({ exitCode: 0, stdout: '', stderr: 'Logged in using ChatGPT\n' }),
    });

    const refreshed = await service.refreshIdentity('primary');

    expect(run).toHaveBeenCalledWith(['login', 'status'], null);
    expect(refreshed).toMatchObject({ success: true, data: { id: 'primary', loggedIn: true } });
    expect(stored.primaryIdentity).toEqual({ loggedIn: true });
  });

  it('keeps the stored identity when neither answers', async () => {
    const { service } = createService({
      query: async () => ({ success: false, error: { type: 'spawn', message: 'ENOENT' } }),
      run: async () => {
        throw new Error('The Codex CLI is not installed');
      },
    });
    stored = { ...stored, primaryIdentity: { loggedIn: true, email: 'me@example.com' } };

    const refreshed = await service.refreshIdentity('primary');

    expect(refreshed).toMatchObject({ success: false, error: { type: 'cli-unavailable' } });
    expect(stored.primaryIdentity).toEqual({ loggedIn: true, email: 'me@example.com' });
  });

  it('launches extra accounts with their home and the shared SQLite home', async () => {
    await writeFile(path.join(primary, 'config.toml'), 'sqlite_home = "state"\n');
    const { service } = createService();
    await created(service, 'Work');

    expect(await service.resolve(undefined)).toBeNull();
    expect(await service.resolve('primary')).toBeNull();
    expect(await service.resolve('account-1')).toEqual({
      accountId: 'account-1',
      configDir: path.join(accountsRoot, 'account-1'),
      sqliteHome: path.join(primary, 'state'),
    });
    // A removed account falls back to the default.
    expect(await service.resolve('gone')).toBeNull();
  });

  it('gives a sign-in terminal the account env without API keys', async () => {
    const { service } = createService();
    await created(service, 'Work');

    expect(await service.loginEnv('primary')).toBeNull();
    expect(await service.loginEnv('account-1')).toEqual({
      env: { CODEX_HOME: path.join(accountsRoot, 'account-1'), CODEX_SQLITE_HOME: primary },
      unsetEnv: ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN'],
    });
    await expect(service.loginEnv('nope')).rejects.toThrow();
  });

  it('fetches usage per sign-in folder and stores a changed identity on the way', async () => {
    const { service } = createService();
    await created(service, 'Work');
    const folders = await service.signInFolders();
    expect(folders).toEqual([
      { id: 'primary', configDir: primary },
      { id: 'account-1', configDir: path.join(accountsRoot, 'account-1') },
    ]);

    const usage = await service.fetchUsage(folders[1]!.configDir);

    expect(usage.success && usage.data.fiveHour?.usedPercent).toBe(10);
    expect(usage.success && usage.data.sevenDay?.usedPercent).toBe(20);
    expect(stored.accounts[0]).toMatchObject({ email: 'work@example.com', loggedIn: true });
  });

  it('does not bring back the folder of an account removed while a launch was waiting', async () => {
    const { service } = createService();
    await created(service, 'Work');
    const launch = await service.resolve('account-1');
    if (!launch) throw new Error('expected a launch');
    await service.remove('account-1');

    await expect(service.prepare(launch)).rejects.toThrow(/removed/);
    expect(await exists(path.join(accountsRoot, 'account-1'))).toBe(false);
  });
});
