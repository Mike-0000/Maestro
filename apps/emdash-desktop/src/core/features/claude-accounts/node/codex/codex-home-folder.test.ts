import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prepareCodexAccountFolder, removeCodexAccountFolder } from './codex-home-folder';

let root: string;
let primary: string;
let accountsRoot: string;
let account: string;

const prepare = () =>
  prepareCodexAccountFolder(account, { primaryHome: primary, platform: process.platform });
const exists = (file: string) =>
  lstat(file).then(
    () => true,
    () => false
  );
/** How Codex writes a path inside a TOML basic string. */
const tomlPath = (file: string) => file.replace(/\\/g, '\\\\');

const PRIMARY_DIRS = ['sessions', 'skills', 'plugins', 'rules', 'memories', 'sqlite', '.sandbox'];
const PRIMARY_FILES = [
  'auth.json',
  'auth.json.lock',
  'auth.lock',
  'history.jsonl',
  'session_index.jsonl',
  'models_cache.json',
  'installation_id',
  'version.json',
  '.codex-global-state.json',
  '.codex-global-state.sqlite',
  'state_5.sqlite',
  'state_5.sqlite-wal',
  'state_5.sqlite-shm',
  'logs_2.sqlite',
  'goals_1.sqlite',
];

function primaryConfig(): string {
  const configPath = tomlPath(path.join(primary, 'config.toml'));
  return [
    'model = "gpt-5"',
    'forced_login_method = "chatgpt"',
    'forced_chatgpt_workspace_id = "ws-primary"',
    '# a comment that must survive',
    '',
    '[projects."C:\\\\work\\\\repo"]',
    'trust_level = "trusted"',
    '',
    '[windows]',
    'sandbox = "elevated"',
    '',
    '[[hooks.SessionStart]]',
    '[[hooks.SessionStart.hooks]]',
    'type = "command"',
    'command = "maestro-hook session-start"',
    '',
    '[hooks.state]',
    '',
    `[hooks.state."${configPath}:session_start:0:0"]`,
    'trusted_hash = "sha256:aaa"',
    '',
    `[hooks.state."${configPath}:stop:0:0"]`,
    'trusted_hash = "sha256:bbb"',
    '',
  ].join('\n');
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'codex-accounts-'));
  primary = path.join(root, 'home', '.codex');
  accountsRoot = path.join(root, 'data', 'codex-accounts');
  account = path.join(accountsRoot, 'account-1');
  for (const dir of PRIMARY_DIRS) await mkdir(path.join(primary, dir), { recursive: true });
  await mkdir(path.join(primary, 'sessions', '2026', '12', '12'), { recursive: true });
  await writeFile(
    path.join(primary, 'sessions', '2026', '12', '12', 'rollout-x-thread.jsonl'),
    '{"type":"session_meta"}\n'
  );
  for (const file of PRIMARY_FILES) await writeFile(path.join(primary, file), `primary ${file}`);
  await writeFile(path.join(primary, 'cap_sid'), '{"workspace":"S-1-5-21-1-2-3-1001"}');
  await writeFile(path.join(primary, 'config.toml'), primaryConfig());
  await writeFile(path.join(primary, 'AGENTS.md'), 'be brief');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('prepareCodexAccountFolder', () => {
  it('links every primary directory and never links or copies a sign-in or a database', async () => {
    const result = await prepare();

    expect(result.skipped).toEqual([]);
    for (const dir of PRIMARY_DIRS) {
      const info = await lstat(path.join(account, dir));
      expect(info.isSymbolicLink(), dir).toBe(true);
      const target = (await readlink(path.join(account, dir))).replace(/^\\\\\?\\/, '');
      expect(path.resolve(target).toLowerCase()).toBe(path.join(primary, dir).toLowerCase());
    }
    const names = await readdir(account);
    expect(names.filter((name) => name.includes('.sqlite'))).toEqual([]);
    for (const file of PRIMARY_FILES) expect(names, file).not.toContain(file);
    expect(names.sort()).toEqual(
      [...PRIMARY_DIRS, '.maestro-sync.json', 'AGENTS.md', 'cap_sid', 'config.toml'].sort()
    );
  });

  it('writes a real config.toml whose hook trust names the account path', async () => {
    await prepare();

    const configFile = path.join(account, 'config.toml');
    expect((await lstat(configFile)).isSymbolicLink()).toBe(false);
    const text = await readFile(configFile, 'utf8');
    const own = tomlPath(configFile);
    expect(text).toContain(`[hooks.state."${own}:session_start:0:0"]`);
    expect(text).toContain(`[hooks.state."${own}:stop:0:0"]`);
    expect(text).not.toContain(tomlPath(path.join(primary, 'config.toml')));
    // Project trust, the sandbox mode, hooks and comments come along unchanged.
    expect(text).toContain('[projects."C:\\\\work\\\\repo"]\ntrust_level = "trusted"');
    expect(text).toContain('[windows]\nsandbox = "elevated"');
    expect(text).toContain('[[hooks.SessionStart]]');
    expect(text).toContain('# a comment that must survive');
    // The sign-in settings stay with the primary account.
    expect(text).not.toContain('forced_login_method');
    expect(text).not.toContain('forced_chatgpt_workspace_id');
    expect(await readFile(path.join(account, 'AGENTS.md'), 'utf8')).toBe('be brief');
  });

  it('copies cap_sid once and leaves the account copy alone afterwards', async () => {
    await prepare();
    expect(await readFile(path.join(account, 'cap_sid'), 'utf8')).toContain('S-1-5-21');
    await writeFile(path.join(account, 'cap_sid'), 'account own');
    await writeFile(path.join(primary, 'cap_sid'), 'primary changed');
    await prepare();
    expect(await readFile(path.join(account, 'cap_sid'), 'utf8')).toBe('account own');
  });

  it('writes an account edit back to the primary config with the primary paths', async () => {
    await prepare();
    const configFile = path.join(account, 'config.toml');
    const edited = (await readFile(configFile, 'utf8')).replace(
      'model = "gpt-5"',
      'model = "gpt-6"'
    );
    await writeFile(configFile, edited);

    await prepare();

    const primaryText = await readFile(path.join(primary, 'config.toml'), 'utf8');
    expect(primaryText).toContain('model = "gpt-6"');
    expect(primaryText).toContain(
      `[hooks.state."${tomlPath(path.join(primary, 'config.toml'))}:session_start:0:0"]`
    );
    expect(primaryText).not.toContain(tomlPath(configFile));
    // The primary's own sign-in settings are kept.
    expect(primaryText).toContain('forced_login_method = "chatgpt"');
    expect(primaryText).toContain('forced_chatgpt_workspace_id = "ws-primary"');
    expect(await readFile(configFile, 'utf8')).toBe(edited);
  });

  it('writes nothing on a second run with nothing changed', async () => {
    await prepare();
    const before = await lstat(path.join(account, 'config.toml'));
    const result = await prepare();
    expect(result.skipped).toEqual([]);
    expect((await lstat(path.join(account, 'config.toml'))).mtimeMs).toBe(before.mtimeMs);
  });
});

describe('removeCodexAccountFolder', () => {
  it('deletes the folder without touching anything in the primary home', async () => {
    await prepare();
    // A real directory of the account holding a link of its own, as the CLI could leave.
    await mkdir(path.join(account, 'own', 'nested'), { recursive: true });
    await symlink(
      path.join(primary, 'skills'),
      path.join(account, 'own', 'nested', 'skills-link'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    await writeFile(path.join(primary, 'skills', 'SKILL.md'), 'skill');

    await removeCodexAccountFolder(account, accountsRoot);

    expect(await exists(account)).toBe(false);
    expect(
      await readFile(
        path.join(primary, 'sessions', '2026', '12', '12', 'rollout-x-thread.jsonl'),
        'utf8'
      )
    ).toContain('session_meta');
    expect(await readFile(path.join(primary, 'skills', 'SKILL.md'), 'utf8')).toBe('skill');
    for (const dir of PRIMARY_DIRS) expect(await exists(path.join(primary, dir)), dir).toBe(true);
    for (const file of PRIMARY_FILES)
      expect(await exists(path.join(primary, file)), file).toBe(true);
    expect(await exists(path.join(primary, 'config.toml'))).toBe(true);
  });

  it('refuses a folder outside the accounts directory', async () => {
    await expect(removeCodexAccountFolder(primary, accountsRoot)).rejects.toThrow();
    expect(await exists(path.join(primary, 'auth.json'))).toBe(true);
  });
});
