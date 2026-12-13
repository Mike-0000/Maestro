import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { accountConfigFrom, primaryConfigFrom, swapHookStatePath } from './codex-config-sync';
import { primarySqliteHome } from './codex-home';

const PRIMARY = 'C:\\Users\\me\\.codex\\config.toml';
const ACCOUNT = 'C:\\Users\\me\\AppData\\Roaming\\maestro\\codex-accounts\\a1\\config.toml';
const paths = { primaryConfig: PRIMARY, accountConfig: ACCOUNT };
const esc = (value: string) => value.replace(/\\/g, '\\\\');

const primaryText = [
  'forced_login_method = "chatgpt"',
  'model = "gpt-5"',
  '',
  '[projects."C:\\\\repo"]',
  'trust_level = "trusted"',
  '',
  '[windows]',
  'sandbox = "elevated"',
  '',
  '[hooks.state]',
  '',
  `[hooks.state."${esc(PRIMARY)}:stop:0:0"]`,
  'trusted_hash = "sha256:abc"',
  '',
].join('\n');

describe('accountConfigFrom', () => {
  it('names the account path in hook trust, drops sign-in keys and keeps the rest', () => {
    const account = accountConfigFrom(primaryText, paths);
    expect(account).toContain(`[hooks.state."${esc(ACCOUNT)}:stop:0:0"]`);
    expect(account).not.toContain(esc(PRIMARY));
    expect(account).not.toContain('forced_login_method');
    expect(account).toContain('[projects."C:\\\\repo"]\ntrust_level = "trusted"');
    expect(account).toContain('[windows]\nsandbox = "elevated"');
  });

  it('leaves a sign-in key inside a table alone', () => {
    const text = '[profiles.work]\nforced_login_method = "api"\n';
    expect(accountConfigFrom(text, paths)).toBe(text);
  });
});

describe('primaryConfigFrom', () => {
  it('round-trips: the primary text comes back, sign-in keys on top', () => {
    const account = accountConfigFrom(primaryText, paths);
    const back = primaryConfigFrom(account, primaryText, paths);
    expect(back).toContain(`[hooks.state."${esc(PRIMARY)}:stop:0:0"]`);
    expect(back.startsWith('forced_login_method = "chatgpt"\n')).toBe(true);
    expect(accountConfigFrom(back, paths)).toBe(account);
  });

  it('never carries the account’s own sign-in keys back', () => {
    const back = primaryConfigFrom('forced_login_method = "api"\nmodel = "x"\n', null, paths);
    expect(back).toBe('model = "x"\n');
  });
});

describe('swapHookStatePath', () => {
  it('matches a Windows path regardless of case, and dotted keys too', () => {
    const text = `[hooks.state."${esc(PRIMARY).toLowerCase()}:stop:0:0"]\n"${esc(PRIMARY)}:x:0:0" = { trusted_hash = "h" }\n`;
    const swapped = swapHookStatePath(text, PRIMARY, ACCOUNT);
    expect(swapped).toBe(
      `[hooks.state."${esc(ACCOUNT)}:stop:0:0"]\n"${esc(ACCOUNT)}:x:0:0" = { trusted_hash = "h" }\n`
    );
  });

  it('does not touch the path elsewhere, for example in a command', () => {
    const text = `command = "${esc(PRIMARY)}:stop"\n`;
    expect(swapHookStatePath(text, PRIMARY, ACCOUNT)).toBe(text);
  });
});

describe('primarySqliteHome', () => {
  it('is sqlite_home when set, else the primary home', () => {
    expect(primarySqliteHome('/home/me/.codex', null)).toBe('/home/me/.codex');
    expect(primarySqliteHome('/home/me/.codex', 'sqlite_home = "/data/codex"\n')).toBe(
      path.resolve('/data/codex')
    );
    expect(primarySqliteHome('/home/me/.codex', '[x]\nsqlite_home = "/no"\n')).toBe(
      '/home/me/.codex'
    );
    expect(primarySqliteHome('/home/me/.codex', 'not toml [[')).toBe('/home/me/.codex');
  });
});
