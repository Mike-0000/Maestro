/**
 * How another slice launches Codex under an extra ChatGPT account. The primary account has no
 * launch: its sessions start exactly as they would without accounts.
 */

/** The provider these accounts belong to. */
export const CODEX_ACCOUNTS_PROVIDER_ID = 'codex';

/** The variable Codex reads its home (configuration and sign-in) directory from. */
export const CODEX_HOME_ENV = 'CODEX_HOME';

/** The variable that moves Codex's SQLite state apart from its home. */
export const CODEX_SQLITE_HOME_ENV = 'CODEX_SQLITE_HOME';

/**
 * Credentials Codex prefers over a ChatGPT sign-in. A session under an extra account must not
 * see them, or it would run on that key or token instead of the chosen account.
 */
export const CODEX_AUTH_OVERRIDE_ENV = [
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'CODEX_ACCESS_TOKEN',
] as const;

export type CodexAccountLaunch = {
  accountId: string;
  /** The account's own `CODEX_HOME` on this computer. */
  configDir: string;
  /** Where every account's SQLite state lives: the primary account's, shared by all. */
  sqliteHome: string;
};

export type CodexAccountLaunchResolver = {
  /** The extra account a conversation runs under, or null for the primary account. */
  resolve(accountId: string | undefined): Promise<CodexAccountLaunch | null>;
  /** Brings the account's folder up to date. Idempotent; call right before a process starts. */
  prepare(launch: CodexAccountLaunch): Promise<void>;
};

export type CodexAccountSessionEnv = {
  /** The session's own variables, with the account's homes set. */
  env: Record<string, string>;
  /** Variables to remove from the assembled process environment, wherever they came from. */
  unsetEnv: string[];
};

/**
 * Points a session's variables at an extra account: sets `CODEX_HOME` and `CODEX_SQLITE_HOME`
 * and drops the credentials that would outrank the account's sign-in. `unsetEnv` covers the
 * copies the session would otherwise inherit from the user's shell. Names match
 * case-insensitively, as Windows treats them.
 */
export function applyCodexAccountEnv(
  sessionEnv: Readonly<Record<string, string>>,
  launch: CodexAccountLaunch
): CodexAccountSessionEnv {
  const dropped = new Set(
    [...CODEX_AUTH_OVERRIDE_ENV, CODEX_HOME_ENV, CODEX_SQLITE_HOME_ENV].map((name) =>
      name.toLowerCase()
    )
  );
  const env = Object.fromEntries(
    Object.entries(sessionEnv).filter(([name]) => !dropped.has(name.toLowerCase()))
  );
  env[CODEX_HOME_ENV] = launch.configDir;
  env[CODEX_SQLITE_HOME_ENV] = launch.sqliteHome;
  return { env, unsetEnv: [...CODEX_AUTH_OVERRIDE_ENV] };
}
