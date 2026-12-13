import path from 'node:path';
import {
  fileItem,
  syncItemsWithState,
  SYNC_STATE_FILE,
  type SyncFs,
  type SyncItem,
  type SyncSkip,
} from '../shared-setup-sync';

/**
 * Keeps the files of the Codex setup that cannot be linked in step between the primary
 * `CODEX_HOME` and an extra account's folder, both ways, with the engine Claude accounts use
 * (`syncItemsWithState`): `config.toml`, `AGENTS.md` and `AGENTS.override.md`.
 *
 * `config.toml` is synced as text, so comments and formatting survive. Two things differ
 * between the sides:
 *
 * - Codex records hook trust under keys that name the absolute path of the `config.toml` the
 *   hook came from (`[hooks.state."<path>:<event>:0:0"]`). The account copy names its own path,
 *   or the hooks Maestro installed would be untrusted under the account (no SessionStart, so no
 *   session id, resume or status). The path is swapped both ways.
 * - `forced_chatgpt_workspace_id` and `forced_login_method` steer the sign-in. The account copy
 *   never has them, and the account's values are never written back.
 *
 * Everything else, project trust (`[projects."..."]`), the Windows sandbox mode and the rest,
 * is the same on both sides.
 */

export const CODEX_CONFIG_FILE = 'config.toml';

/** Top-level `config.toml` keys that steer the sign-in, so they stay with the primary account. */
export const CODEX_SIGN_IN_CONFIG_KEYS = ['forced_chatgpt_workspace_id', 'forced_login_method'];

export type CodexSetupPaths = {
  accountDir: string;
  primaryHome: string;
};

export async function syncCodexSharedSetup(
  fs: SyncFs,
  paths: CodexSetupPaths
): Promise<SyncSkip[]> {
  return syncItemsWithState(
    fs,
    path.join(paths.accountDir, SYNC_STATE_FILE),
    codexSyncItems(fs, paths)
  );
}

export function codexSyncItems(fs: SyncFs, paths: CodexSetupPaths): SyncItem[] {
  const dirs = { primaryDir: paths.primaryHome, accountDir: paths.accountDir };
  const primaryConfig = path.join(paths.primaryHome, CODEX_CONFIG_FILE);
  const accountConfig = path.join(paths.accountDir, CODEX_CONFIG_FILE);
  const identity = (text: string | null) => text;
  const same = (left: string | null, right: string | null) => left === right;
  const textItem = (name: string): SyncItem => ({
    ...fileItem(fs, name, dirs),
    toAccount: identity,
    legacyToAccount: identity,
    toPrimary: (account) => account,
    same,
  });
  const toAccount = (primary: string | null) =>
    primary === null ? null : accountConfigFrom(primary, { primaryConfig, accountConfig });

  return [
    {
      ...fileItem(fs, CODEX_CONFIG_FILE, dirs),
      toAccount,
      legacyToAccount: toAccount,
      toPrimary: (account, primary) =>
        primaryConfigFrom(account, primary, { primaryConfig, accountConfig }),
      same,
    },
    textItem('AGENTS.md'),
    textItem('AGENTS.override.md'),
  ];
}

type ConfigPaths = { primaryConfig: string; accountConfig: string };

/** The account's `config.toml` for this primary text. */
export function accountConfigFrom(primary: string, paths: ConfigPaths): string {
  return dropSignInKeys(swapHookStatePath(primary, paths.primaryConfig, paths.accountConfig));
}

/**
 * The primary `config.toml` after an edit made in the account's copy: the account's text with
 * the hook trust keys pointed back at the primary file and the primary's own sign-in keys put
 * back at the top.
 */
export function primaryConfigFrom(
  account: string,
  primary: string | null,
  paths: ConfigPaths
): string {
  const shared = dropSignInKeys(
    swapHookStatePath(account, paths.accountConfig, paths.primaryConfig)
  );
  const signIn = primary === null ? [] : signInLines(primary);
  return signIn.length === 0 ? shared : `${signIn.join('\n')}\n${shared}`;
}

/**
 * Rewrites the config path in hook trust keys: the `[hooks.state."<path>:…"]` table headers and
 * `"<path>:…" =` keys. Codex writes the path as a TOML basic string, so it is matched escaped.
 * Windows paths match without regard to case.
 */
export function swapHookStatePath(text: string, fromConfig: string, toConfig: string): string {
  const from = escapeRegExp(tomlBasicEscape(fromConfig));
  const to = tomlBasicEscape(toConfig);
  const flags = isWindowsPath(fromConfig) ? 'gim' : 'gm';
  const header = new RegExp(`^(\\s*\\[\\s*hooks\\s*\\.\\s*state\\s*\\.\\s*")${from}(:)`, flags);
  const key = new RegExp(`^(\\s*")${from}(:[^"\\n]*"\\s*=)`, flags);
  return text
    .replace(header, (_match, start: string, end: string) => `${start}${to}${end}`)
    .replace(key, (_match, start: string, end: string) => `${start}${to}${end}`);
}

/** Removes the top-level sign-in keys (single-line values, as Codex writes them). */
function dropSignInKeys(text: string): string {
  const lines = text.split('\n');
  const kept: string[] = [];
  let topLevel = true;
  for (const line of lines) {
    if (isTableHeader(line)) topLevel = false;
    if (topLevel && isSignInLine(line)) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

function signInLines(text: string): string[] {
  const found: string[] = [];
  for (const line of text.split('\n')) {
    if (isTableHeader(line)) break;
    if (isSignInLine(line)) found.push(line.replace(/\r$/, ''));
  }
  return found;
}

const SIGN_IN_LINE = new RegExp(`^\\s*["']?(?:${CODEX_SIGN_IN_CONFIG_KEYS.join('|')})["']?\\s*=`);

function isSignInLine(line: string): boolean {
  return SIGN_IN_LINE.test(line);
}

function isTableHeader(line: string): boolean {
  return /^\s*\[/.test(line);
}

/** The text of a TOML basic string holding `value`, without the quotes. */
function tomlBasicEscape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function isWindowsPath(value: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\\\');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
