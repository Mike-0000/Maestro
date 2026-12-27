/**
 * How another slice launches Claude Code under an extra account. The primary account has no
 * launch: its sessions start exactly as they would without accounts.
 */

/** The provider these accounts belong to. */
export const CLAUDE_ACCOUNTS_PROVIDER_ID = 'claude';

/** Names Claude Code reads its configuration directory from. */
export const CLAUDE_CONFIG_DIR_ENV = 'CLAUDE_CONFIG_DIR';

/**
 * Credentials Claude Code prefers over a subscription sign-in. A session under an extra account
 * must not see them, or it would run on that key or token instead of the chosen account.
 */
export const CLAUDE_AUTH_OVERRIDE_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
] as const;

/**
 * Claude Code's own switch for its "This session belongs to another account" check. A session
 * stays marked with the account it started on, so without this every start on another account
 * stops to ask: a terminal waits on a dialog whose first choice exits, and a chat session refuses
 * to resume. Choosing an account in Maestro (or its automatic switch) already answers that.
 */
export const CLAUDE_DISABLE_ACCOUNT_DIALOG_ENV = 'CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG';

export type ClaudeAccountLaunch = {
  accountId: string;
  /** The account's configuration directory on this computer. */
  configDir: string;
};

export type ClaudeAccountLaunchResolver = {
  /**
   * The extra account a conversation runs under, or null for the primary account. A
   * conversation with no recorded account was created before accounts existed, on the primary
   * sign-in, and stays there. A recorded account that was removed resolves to the current
   * default account. Cheap: no file access.
   */
  resolve(accountId: string | undefined): Promise<ClaudeAccountLaunch | null>;
  /** Brings the account's folder up to date. Idempotent; call right before a process starts. */
  prepare(launch: ClaudeAccountLaunch): Promise<void>;
};

export type ClaudeAccountSessionEnv = {
  /** The session's own variables, with the account's configuration directory set. */
  env: Record<string, string>;
  /** Variables to remove from the assembled process environment, wherever they came from. */
  unsetEnv: string[];
};

/**
 * Points a session's variables at an extra account: sets the configuration directory and drops
 * the credentials that would outrank the account's sign-in. `unsetEnv` covers the copies the
 * session would otherwise inherit from the user's shell. Names match case-insensitively, as
 * Windows treats them.
 */
export function applyClaudeAccountEnv(
  sessionEnv: Readonly<Record<string, string>>,
  launch: ClaudeAccountLaunch
): ClaudeAccountSessionEnv {
  const dropped = new Set(
    [...CLAUDE_AUTH_OVERRIDE_ENV, CLAUDE_CONFIG_DIR_ENV].map((name) => name.toLowerCase())
  );
  const env = Object.fromEntries(
    Object.entries(sessionEnv).filter(([name]) => !dropped.has(name.toLowerCase()))
  );
  env[CLAUDE_CONFIG_DIR_ENV] = launch.configDir;
  return { env, unsetEnv: [...CLAUDE_AUTH_OVERRIDE_ENV] };
}

/**
 * The variables of a conversation's session: those of its extra account, or for the primary
 * account (`launch` null) the session's own, which only gain the account check switch, since a
 * conversation can be moved back to it. Null when no account is recorded: Maestro never chose one
 * for that conversation, so its variables are left alone and Claude Code still asks.
 */
export function claudeConversationEnv(
  sessionEnv: Readonly<Record<string, string>>,
  recordedAccountId: string | undefined,
  launch: ClaudeAccountLaunch | null
): ClaudeAccountSessionEnv | null {
  if (!launch && recordedAccountId === undefined) return null;
  const { env, unsetEnv } = launch
    ? applyClaudeAccountEnv(sessionEnv, launch)
    : { env: sessionEnv, unsetEnv: [] };
  return { env: { ...env, [CLAUDE_DISABLE_ACCOUNT_DIALOG_ENV]: '1' }, unsetEnv };
}
