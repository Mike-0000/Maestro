import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ompAccountId } from './omp-identity';
import {
  buildOmpOverlay,
  buildOmpOverlayPolicies,
  ompOverlayPath,
  validateOmpOverlay,
  writeOmpOverlay,
  type OmpOverlayAccount,
} from './omp-overlay';

const PLUS: OmpOverlayAccount = {
  id: ompAccountId({ accountId: 'acct-plus', email: 'plus@example.com' }),
  accountId: 'acct-plus',
  email: 'plus@example.com',
  signedIn: true,
};
const TEAM: OmpOverlayAccount = {
  id: ompAccountId({ accountId: 'acct-team', email: 'team@example.com' }),
  accountId: 'acct-team',
  email: 'team@example.com',
  signedIn: true,
};
const OFF: OmpOverlayAccount = {
  id: ompAccountId({ accountId: 'acct-off', email: 'off@example.com' }),
  accountId: 'acct-off',
  email: 'off@example.com',
  signedIn: false,
};

describe('buildOmpOverlay', () => {
  it('puts the preferred account first and every other signed-in account in full reserve', () => {
    const text = buildOmpOverlay({
      preferredId: TEAM.id,
      accounts: [PLUS, TEAM, OFF],
      userPolicies: [],
    });
    expect(text).toBe(
      [
        '# Written by Maestro for its Oh My Pi launches. Do not edit.',
        'auth:',
        '  accountPolicies:',
        '    - provider: "openai-codex"',
        '      account:',
        '        accountId: "acct-team"',
        '        email: "team@example.com"',
        '      priority: 100',
        '      reservePct: 0',
        '      reclaimAbovePct: 1',
        '    - provider: "openai-codex"',
        '      account:',
        '        accountId: "acct-plus"',
        '        email: "plus@example.com"',
        '      priority: 0',
        '      reservePct: 100',
        '',
      ].join('\n')
    );
  });

  it('keeps the user policies of other providers and drops their ChatGPT ones', () => {
    const policies = buildOmpOverlayPolicies({
      preferredId: PLUS.id,
      accounts: [PLUS, TEAM],
      userPolicies: [
        { provider: 'anthropic', account: { email: 'a@example.com' }, priority: 5 },
        { provider: 'openai-codex', account: { email: 'team@example.com' }, priority: 50 },
        'garbage',
        { provider: 'anthropic' },
      ],
    });
    expect(policies?.map((policy) => [policy.provider, policy.priority])).toEqual([
      ['openai-codex', 100],
      ['openai-codex', 0],
      ['anthropic', 5],
    ]);
    const text = buildOmpOverlay({
      preferredId: PLUS.id,
      accounts: [PLUS],
      userPolicies: [{ provider: 'anthropic', account: { email: 'a@example.com' }, priority: 5 }],
    });
    expect(text).toContain(
      '    - {"provider":"anthropic","account":{"email":"a@example.com"},"priority":5}'
    );
  });

  it('returns null when the preferred account is signed out or unknown', () => {
    expect(buildOmpOverlay({ preferredId: OFF.id, accounts: [PLUS, OFF], userPolicies: [] })).toBe(
      null
    );
    expect(
      buildOmpOverlay({ preferredId: 'f'.repeat(64), accounts: [PLUS], userPolicies: [] })
    ).toBe(null);
  });

  it('quotes YAML special characters', () => {
    const odd: OmpOverlayAccount = {
      id: 'a'.repeat(64),
      accountId: 'id: "x" # not a comment',
      email: "o'brien+tag@example.com",
      signedIn: true,
    };
    const text = buildOmpOverlay({ preferredId: odd.id, accounts: [odd], userPolicies: [] })!;
    expect(text).toContain('        accountId: "id: \\"x\\" # not a comment"');
    expect(text).toContain('        email: "o\'brien+tag@example.com"');
  });

  it('returns null when the policies would be rejected', () => {
    const text = buildOmpOverlay({
      preferredId: PLUS.id,
      accounts: [PLUS],
      userPolicies: [
        { provider: 'anthropic', account: { email: 'a@example.com' }, reservePct: 500 },
      ],
    });
    expect(text).toBeNull();
  });
});

describe('validateOmpOverlay', () => {
  it('mirrors the checks Oh My Pi makes', () => {
    expect(
      validateOmpOverlay([
        { provider: 'p', account: {} },
        { provider: 'p', account: { email: 'x' }, priority: Number.NaN },
        { provider: 'p', account: { email: 'y' }, reservePct: 101 },
        { provider: 'p', account: { email: 'z' }, reservePct: 50, reclaimAbovePct: 50 },
        { provider: 'p', account: { email: 'x' } },
      ])
    ).toEqual([
      'auth.accountPolicies[0].account names no account',
      'auth.accountPolicies[1].priority must be a finite number',
      'auth.accountPolicies[2].reservePct must be between 0 and 100',
      'auth.accountPolicies[3].reclaimAbovePct must be above reservePct and at most 100',
      'auth.accountPolicies[4] names an account another policy already names',
    ]);
  });
});

describe('writeOmpOverlay', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'omp-overlay-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('writes under overlays/ by the id prefix and leaves no temporary file', async () => {
    const file = await writeOmpOverlay(root, PLUS.id, 'one\n');
    expect(file).toBe(path.join(root, 'overlays', `${PLUS.id.slice(0, 16)}.yml`));
    expect(await readFile(file, 'utf8')).toBe('one\n');
    await writeOmpOverlay(root, PLUS.id, 'two\n');
    await writeOmpOverlay(root, PLUS.id, 'two\n');
    expect(await readFile(file, 'utf8')).toBe('two\n');
    expect(await readdir(path.join(root, 'overlays'))).toEqual([path.basename(file)]);
  });

  it('refuses ids that are not account ids', () => {
    expect(() => ompOverlayPath(root, '../escape')).toThrow();
    expect(() => ompOverlayPath(root, 'primary')).toThrow();
  });
});
