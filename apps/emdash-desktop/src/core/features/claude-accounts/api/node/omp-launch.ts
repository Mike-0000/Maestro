import path from 'node:path';

/**
 * How another slice launches Oh My Pi with a preferred ChatGPT account. Automatic (the primary
 * account) has no launch: its sessions start exactly as they would without accounts.
 */

/** The provider these accounts belong to. */
export const OMP_ACCOUNTS_PROVIDER_ID = 'oh-my-pi';

/** omp's provider id for ChatGPT subscriptions. */
export const OMP_CHATGPT_PROVIDER = 'openai-codex';

/** The variable omp reads extra configuration overlays from, as a path-delimiter list. */
export const OMP_CONFIG_FILES_ENV = 'PI_CONFIG_FILES';

export type OmpAccountLaunch = {
  accountId: string;
  /** The configuration overlay that makes omp prefer this account. */
  overlayPath: string;
};

export type OmpAccountLaunchResolver = {
  /** The account a conversation prefers, or null for Automatic. */
  resolve(accountId: string | undefined): Promise<OmpAccountLaunch | null>;
  /** Writes and validates the overlay. Idempotent; call right before a process starts. */
  prepare(launch: OmpAccountLaunch): Promise<void>;
};

export type OmpAccountSessionEnv = {
  /** The session's own variables, with the overlay added to `PI_CONFIG_FILES`. */
  env: Record<string, string>;
  /** Always empty: nothing is removed for an Oh My Pi account. */
  unsetEnv: string[];
};

/**
 * Adds the account's overlay to a session's `PI_CONFIG_FILES`, last, so it wins. The existing
 * value comes from the session's variables (names match case-insensitively, as Windows treats
 * them) or else from `inherited`, the value the process would otherwise inherit; it is kept.
 * Applying twice does not list the overlay twice.
 */
export function applyOmpAccountEnv(
  sessionEnv: Readonly<Record<string, string>>,
  launch: OmpAccountLaunch,
  inherited: string | undefined,
  delimiter: string = path.delimiter
): OmpAccountSessionEnv {
  const target = OMP_CONFIG_FILES_ENV.toLowerCase();
  let existing: string | undefined;
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(sessionEnv)) {
    if (name.toLowerCase() === target) {
      existing ??= value;
      continue;
    }
    env[name] = value;
  }
  existing ??= inherited;
  const files = (existing ?? '')
    .split(delimiter)
    .filter((file) => file.length > 0 && file !== launch.overlayPath);
  env[OMP_CONFIG_FILES_ENV] = [...files, launch.overlayPath].join(delimiter);
  return { env, unsetEnv: [] };
}
