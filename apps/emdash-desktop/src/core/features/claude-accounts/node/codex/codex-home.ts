import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { CODEX_HOME_ENV } from '../../api/node/codex-launch';

/**
 * Where the primary ChatGPT (Codex) account lives: `CODEX_HOME` when the app was started with
 * one (resolved against the home directory, as the Codex hooks installer resolves it), else
 * `~/.codex`.
 */
export function primaryCodexHome(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string
): string {
  const override = env[CODEX_HOME_ENV];
  return override ? path.resolve(homeDir, override) : path.join(homeDir, '.codex');
}

/**
 * Where the primary account keeps its SQLite state: `sqlite_home` from its `config.toml` when
 * set (relative values resolve against the primary home), else the primary home itself. Every
 * extra account is launched with `CODEX_SQLITE_HOME` set to this, so all accounts share one set
 * of databases at one path and none is ever linked or copied.
 */
export function primarySqliteHome(primaryHome: string, configText: string | null): string {
  const configured = topLevelSqliteHome(configText);
  return configured ? path.resolve(primaryHome, configured) : primaryHome;
}

export function codexConfigFile(codexHome: string): string {
  return path.join(codexHome, 'config.toml');
}

function topLevelSqliteHome(configText: string | null): string | null {
  if (!configText) return null;
  try {
    const value = parseToml(configText).sqlite_home;
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  } catch {
    // A config the CLI itself would reject: the CLI's own default applies.
    return null;
  }
}
