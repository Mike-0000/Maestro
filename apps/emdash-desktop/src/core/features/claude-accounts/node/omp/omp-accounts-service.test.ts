import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_OMP_ACCOUNTS_SETTINGS,
  type OmpAccountsSettings,
} from '../../contributions/omp-settings';
import { ClaudeUsageService } from '../usage-service';
import {
  AUTOMATIC_OMP_LABEL,
  OMP_PENDING_TTL_MS,
  OMP_REJECTED_OVERLAY_RETRY_MS,
  OmpAccountsService,
} from './omp-accounts-service';
import type { OmpCliCommand, OmpCliResult, OmpCliRunOptions } from './omp-cli';
import { ompAccountId } from './omp-identity';
import { NEUTRAL_OMP_OVERLAY } from './omp-overlay';
import { GENERATED_AT, NO_USAGE, PLUS, TEAM, usageAnswer } from './omp-test-fixtures';

const PLUS_ID = ompAccountId(PLUS);
const TEAM_ID = ompAccountId(TEAM);
const NO_USAGE_ID = ompAccountId(NO_USAGE);

let root: string;
let stored: OmpAccountsSettings;
let answer: unknown;
let clock: number;
let dryBalanceStderr: string;
let calls: Array<{ command: OmpCliCommand; options?: OmpCliRunOptions }>;
let userPolicies: unknown[];

function service() {
  const cli = {
    run: vi.fn(async (command: OmpCliCommand, options?: OmpCliRunOptions) => {
      calls.push({ command, options });
      const reply = (stdout: string, stderr = '', exitCode = 0): OmpCliResult => ({
        exitCode,
        stdout,
        stderr,
      });
      switch (command) {
        case 'usage':
          return reply(JSON.stringify(answer));
        case 'version':
          return reply('omp/19.6.0\n');
        case 'user-policies':
          return reply(JSON.stringify({ key: 'auth.accountPolicies', value: userPolicies }));
        case 'dry-balance':
          return reply('{}', dryBalanceStderr, dryBalanceStderr ? 1 : 0);
        default:
          return reply('');
      }
    }),
  };
  const logger = { warn: vi.fn(), info: vi.fn() };
  const instance = new OmpAccountsService({
    settings: {
      get: async () => stored,
      update: async (value) => {
        stored = value;
      },
    },
    accountsRoot: root,
    cli,
    logger,
    newId: () => 'fixed',
    now: () => clock,
  });
  return { instance, cli, logger };
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'omp-accounts-'));
  stored = structuredClone(DEFAULT_OMP_ACCOUNTS_SETTINGS);
  answer = usageAnswer();
  clock = GENERATED_AT;
  dryBalanceStderr = '';
  calls = [];
  userPolicies = [];
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('OmpAccountsService', () => {
  it('lists Automatic, then the discovered accounts with default labels', async () => {
    const { instance } = service();
    const state = await instance.list();
    expect(
      state.accounts.map((account) => [account.label, account.plan, account.loggedIn])
    ).toEqual([
      [AUTOMATIC_OMP_LABEL, undefined, true],
      ['plus.user (Plus)', 'plus', true],
      ['team.user (Team)', 'team', true],
      ['nousage.user', undefined, true],
      ['disabled.user', undefined, false],
    ]);
    expect(state.defaultAccountId).toBe('primary');
    expect(stored.identities[PLUS_ID]).toEqual({
      email: PLUS.email,
      plan: 'plus',
      firstSeenAt: new Date(GENERATED_AT).toISOString(),
    });
    expect(JSON.stringify(stored)).not.toContain(PLUS.accountId);
  });

  it('reuses one usage run for the list', async () => {
    const { instance } = service();
    await Promise.all([instance.list(), instance.list(), instance.usageAccounts()]);
    expect(calls.filter((call) => call.command === 'usage')).toHaveLength(1);
  });

  it('keeps showing accounts it has seen when Oh My Pi cannot answer', async () => {
    const { instance } = service();
    await instance.list();
    answer = 'broken';
    clock += 120_000;
    const fresh = service().instance;
    const state = await fresh.list();
    expect(state.accounts.map((account) => [account.id, account.loggedIn])).toContainEqual([
      PLUS_ID,
      false,
    ]);
  });

  it('binds a pending account to the next new sign-in', async () => {
    const { instance } = service();
    answer = {
      ...usageAnswer(),
      reports: usageAnswer().reports.slice(0, 1),
      accountsWithoutUsage: [],
      disabledCredentials: [],
    };
    const created = await instance.create('Work');
    expect(created).toMatchObject({
      success: true,
      data: { id: 'pending-fixed', loggedIn: false },
    });
    expect(stored.pending[0]!.knownIds).toEqual([PLUS_ID]);

    answer = usageAnswer();
    const listener = vi.fn();
    instance.onChanged(listener);
    const refreshed = await instance.refreshIdentity('pending-fixed');
    expect(refreshed).toMatchObject({ success: true, data: { id: TEAM_ID, label: 'Work' } });
    expect(stored.pending).toEqual([]);
    expect(stored.labels[TEAM_ID]).toBe('Work');
    expect(listener).toHaveBeenCalled();
    expect(calls.map((call) => call.command)).toContain('usage-invalidate');
  });

  it('binds a pending account to a hidden account signed in again, and drops expired ones', async () => {
    const { instance } = service();
    await instance.list();
    await instance.remove(PLUS_ID);
    expect(stored.hidden).toEqual([PLUS_ID]);
    await instance.create('Back');
    await instance.refreshIdentity('pending-fixed');
    expect(stored.hidden).toEqual([]);
    expect(stored.labels[PLUS_ID]).toBe('Back');

    await instance.create('Late');
    answer = usageAnswer();
    stored.pending = stored.pending.map((pending) => ({
      ...pending,
      knownIds: [
        PLUS_ID,
        TEAM_ID,
        NO_USAGE_ID,
        ompAccountId({
          accountId: '44444444-4444-4444-8444-444444444444',
          email: 'disabled.user@example.com',
        }),
      ],
    }));
    clock += OMP_PENDING_TTL_MS + 1;
    await instance.refreshIdentity('primary');
    expect(stored.pending).toEqual([]);
  });

  it('renames, hides and sets the default, refusing Automatic and unknown ids', async () => {
    const { instance } = service();
    await instance.list();
    expect(await instance.rename(TEAM_ID, '  Team  ')).toMatchObject({
      success: true,
      data: { label: 'Team' },
    });
    expect(await instance.rename('primary', 'x')).toEqual({
      success: false,
      error: { type: 'primary-immutable' },
    });
    expect((await instance.rename(TEAM_ID, ' ')).success).toBe(false);
    expect(await instance.setDefault(TEAM_ID)).toEqual({ success: true, data: undefined });
    expect(await instance.resolveAccountId()).toBe(TEAM_ID);
    expect(await instance.resolveAccountId(PLUS_ID)).toBe(PLUS_ID);
    expect(await instance.setDefault('f'.repeat(64))).toMatchObject({ success: false });

    expect(await instance.remove(TEAM_ID)).toEqual({ success: true, data: undefined });
    expect(stored.defaultAccountId).toBe('primary');
    expect((await instance.list()).accounts.map((account) => account.id)).not.toContain(TEAM_ID);
    expect(await instance.resolveAccountId(TEAM_ID)).toBe('primary');
    expect(await instance.resolve(TEAM_ID)).toBeNull();
    expect(await instance.remove(TEAM_ID)).toMatchObject({ success: false });
    expect(await instance.remove('primary')).toMatchObject({ success: false });
  });

  it('resolves Automatic to no launch and an account to its overlay', async () => {
    const { instance } = service();
    await instance.list();
    expect(await instance.resolve(undefined)).toBeNull();
    expect(await instance.resolve('primary')).toBeNull();
    expect(await instance.resolve(TEAM_ID)).toEqual({
      accountId: TEAM_ID,
      overlayPath: path.join(root, 'overlays', `${TEAM_ID.slice(0, 16)}.yml`),
    });
  });

  it('prepares an overlay checked once with dry-balance, keeping other providers', async () => {
    userPolicies = [{ provider: 'anthropic', account: { email: 'a@example.com' }, priority: 3 }];
    const { instance } = service();
    const launch = (await instance.resolve(TEAM_ID))!;
    await instance.prepare(launch);
    await instance.prepare(launch);
    const text = await readFile(launch.overlayPath, 'utf8');
    expect(text).toContain(`accountId: "${TEAM.accountId}"`);
    expect(text).toContain('priority: 100');
    expect(text).toContain('reservePct: 100');
    expect(text).toContain('"provider":"anthropic"');
    const checks = calls.filter((call) => call.command === 'dry-balance');
    expect(checks).toHaveLength(1);
    expect(checks[0]!.options?.overlayPath).toMatch(/\.check\.yml$/);
    expect(await readdir(path.join(root, 'overlays'))).toEqual([path.basename(launch.overlayPath)]);
    expect(instance.overlayStatus(TEAM_ID)).toBe('accepted');
  });

  it('writes a neutral overlay to the same path when Oh My Pi rejects it, then resolves to Automatic', async () => {
    dryBalanceStderr = 'ConfigurationError: auth.accountPolicies[0].reservePct must be between';
    const { instance, logger } = service();
    const launch = (await instance.resolve(TEAM_ID))!;
    await expect(instance.prepare(launch)).resolves.toBeUndefined();
    expect(await readFile(launch.overlayPath, 'utf8')).toBe(NEUTRAL_OMP_OVERLAY);
    expect(instance.overlayStatus(TEAM_ID)).toBe('rejected');
    expect(instance.overlayProblems()).toEqual([
      expect.objectContaining({ accountId: TEAM_ID, problem: expect.stringContaining('rejected') }),
    ]);
    expect(logger.warn).toHaveBeenCalled();
    expect(await instance.resolve(TEAM_ID)).toBeNull();

    // Checked again after a while.
    clock += OMP_REJECTED_OVERLAY_RETRY_MS + 1;
    expect(await instance.resolve(TEAM_ID)).not.toBeNull();
  });

  it('writes a neutral overlay when the policies are structurally invalid', async () => {
    userPolicies = [
      { provider: 'anthropic', account: { email: 'a@example.com' }, reservePct: 500 },
    ];
    const { instance } = service();
    const launch = (await instance.resolve(PLUS_ID))!;
    await instance.prepare(launch);
    expect(await readFile(launch.overlayPath, 'utf8')).toBe(NEUTRAL_OMP_OVERLAY);
    expect(calls.some((call) => call.command === 'dry-balance')).toBe(false);
    expect(instance.overlayProblems()[0]?.problem).toContain('reservePct');
    expect(await instance.resolve(PLUS_ID)).toBeNull();
  });

  it('writes a neutral overlay for a signed-out account without failing the launch', async () => {
    const { instance } = service();
    await instance.list();
    const disabledId = (await instance.list()).accounts.find(
      (a) => a.label === 'disabled.user'
    )!.id;
    const launch = (await instance.resolve(disabledId))!;
    await instance.prepare(launch);
    expect(await readFile(launch.overlayPath, 'utf8')).toBe(NEUTRAL_OMP_OVERLAY);
  });

  it('serves the shared usage service from one run: Automatic from capacity', async () => {
    const { instance } = service();
    const usage = new ClaudeUsageService({
      listAccounts: () => instance.usageAccounts(),
      fetchUsage: (key) => instance.fetchUsage(key),
      now: () => clock,
    });
    const answers = await usage.usage();
    expect(
      answers.map((entry) => [
        entry.accountId === 'primary' ? 'primary' : (entry.snapshot?.subscriptionType ?? null),
        entry.status,
        entry.reason,
      ])
    ).toEqual([
      ['primary', 'fresh', undefined],
      ['plus', 'fresh', undefined],
      ['team', 'fresh', undefined],
      [null, 'unavailable', 'unauthorized'],
      [null, 'unavailable', 'not-logged-in'],
    ]);
    expect(answers[0]!.snapshot?.subscriptionType).toBe('3 accounts');
    expect(answers[0]!.snapshot?.sevenDay?.usedPercent).toBeCloseTo(35);
    expect(calls.filter((call) => call.command === 'usage')).toHaveLength(1);
  });

  it('stores the auto-switch flag without using it', async () => {
    const { instance } = service();
    await instance.setAutoSwitchOnLimit(false);
    expect(await instance.autoSwitchOnLimit()).toBe(false);
    expect((await instance.list()).autoSwitchOnLimit).toBe(false);
  });

  it('reads the CLI version', async () => {
    const { instance } = service();
    expect(await instance.cliVersion()).toBe('omp/19.6.0');
  });
});
