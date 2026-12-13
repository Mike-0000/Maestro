import nodeFs from 'node:fs/promises';
import path from 'node:path';
import {
  linkPrimaryDirectories,
  removeAccountFolder,
  type AccountFolderFs,
  type PrepareAccountFolderResult,
} from '../account-folder';
import { syncCodexSharedSetup } from './codex-config-sync';

/**
 * The folder of one extra ChatGPT (Codex) account: a `CODEX_HOME` whose per-account files are
 * the sign-in (`auth.json` and its locks, or the keyring entry Codex derives from this path),
 * written by the CLI alone, and the CLI's own small state files (`models_cache.json`,
 * `installation_id`, `history.jsonl`, `session_index.jsonl`, `.codex-global-state*` and the
 * like), which are left to the CLI. Every directory of the primary home is linked in
 * (`sessions` above all, so a thread resumes under any account), `config.toml` and the
 * `AGENTS` files are kept in step both ways (`codex-config-sync.ts`), and `cap_sid` (the
 * Windows sandbox capability SIDs, not a credential) is copied once.
 *
 * SQLite databases are never linked or copied: two paths to one WAL database corrupt it. Every
 * launch under an extra account sets `CODEX_SQLITE_HOME` to the primary account's instead.
 *
 * Nothing here opens, copies or links `auth.json`, `auth.json.lock` or `auth.lock`.
 */

export type CodexAccountFolderEnvironment = {
  /** The primary account's `CODEX_HOME`. */
  primaryHome: string;
  platform: NodeJS.Platform;
  fs?: AccountFolderFs;
};

/** Copied once when the account has none. */
const SEEDED_FILES = ['cap_sid'];

/** Never opened, copied or linked, whatever else changes here. */
export const CODEX_SIGN_IN_FILES: readonly string[] = ['auth.json', 'auth.json.lock', 'auth.lock'];

/**
 * Creates the folder if needed and brings it up to date with the primary home. Idempotent and
 * safe to call before every launch.
 */
export async function prepareCodexAccountFolder(
  accountDir: string,
  environment: CodexAccountFolderEnvironment
): Promise<PrepareAccountFolderResult> {
  const fs = environment.fs ?? nodeFs;
  const primaryHome = environment.primaryHome;
  await fs.mkdir(accountDir, { recursive: true });

  // Only directories are linked; files, the sign-in and the databases among them, never are.
  const skipped = await linkPrimaryDirectories(fs, accountDir, primaryHome, environment.platform);
  for (const name of SEEDED_FILES) {
    try {
      await seedFile(fs, path.join(primaryHome, name), path.join(accountDir, name));
    } catch (error) {
      skipped.push({ name, reason: errorMessage(error) });
    }
  }
  skipped.push(...(await syncCodexSharedSetup(fs, { accountDir, primaryHome })));
  return { skipped };
}

/**
 * Deletes an account folder without ever following a link, so nothing in the primary home
 * (linked `sessions`, `skills`, …) can be reached. Refuses anything outside `accountsRoot`.
 */
export function removeCodexAccountFolder(
  accountDir: string,
  accountsRoot: string,
  fs: AccountFolderFs = nodeFs
): Promise<void> {
  return removeAccountFolder(accountDir, accountsRoot, fs);
}

async function seedFile(fs: AccountFolderFs, source: string, target: string): Promise<void> {
  if (CODEX_SIGN_IN_FILES.includes(path.basename(source))) return;
  if (await lstatOrNull(fs, target)) return;
  const info = await lstatOrNull(fs, source);
  // A link could lead anywhere; only a plain file is copied.
  if (!info?.isFile()) return;
  const text = await fs.readFile(source, 'utf8');
  try {
    await fs.writeFile(target, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  } catch (error) {
    // Another preparation (or the CLI) wrote it in the meantime.
    if (!isCode(error, 'EEXIST')) throw error;
  }
}

async function lstatOrNull(fs: AccountFolderFs, entry: string) {
  try {
    return await fs.lstat(entry);
  } catch (error) {
    if (isCode(error, 'ENOENT') || isCode(error, 'ENOTDIR')) return null;
    throw error;
  }
}

function isCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
