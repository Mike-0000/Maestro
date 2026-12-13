import { randomBytes } from 'node:crypto';
import nodeFs from 'node:fs/promises';
import path from 'node:path';
import { OMP_CHATGPT_PROVIDER } from '../../api/node/omp-launch';
import { isOmpAccountId } from './omp-identity';

/**
 * The configuration overlay that makes Oh My Pi prefer one ChatGPT account: that account first
 * with no reserve, every other signed-in ChatGPT account kept in full reserve, so Oh My Pi moves
 * to them only while the preferred one is at its limit. Oh My Pi replaces arrays from an overlay
 * rather than merging them, so the user's own policies for other providers are copied in.
 */

const HEADER = '# Written by Maestro for its Oh My Pi launches. Do not edit.';

/** An overlay that changes nothing: the launch runs as Automatic. */
export const NEUTRAL_OMP_OVERLAY = `${HEADER}\n{}\n`;

export type OmpOverlayAccount = {
  id: string;
  accountId?: string;
  email?: string;
  signedIn: boolean;
};

/** One `auth.accountPolicies` entry, as Oh My Pi reads it. Extra keys are kept as they are. */
export type OmpAccountPolicy = {
  provider: string;
  account: Record<string, unknown>;
  priority?: number;
  reservePct?: number;
  reclaimAbovePct?: number;
  [key: string]: unknown;
};

export type OmpOverlayInput = {
  preferredId: string;
  accounts: readonly OmpOverlayAccount[];
  /** The user's own `auth.accountPolicies`; only those for other providers are kept. */
  userPolicies: readonly unknown[];
};

/**
 * The overlay's policies, or null when the preferred account is not a signed-in ChatGPT
 * account Oh My Pi can match (the launch then runs as Automatic).
 */
export function buildOmpOverlayPolicies(input: OmpOverlayInput): OmpAccountPolicy[] | null {
  const preferred = input.accounts.find((account) => account.id === input.preferredId);
  if (!preferred?.signedIn) return null;
  const preferredMatch = accountMatch(preferred);
  if (!preferredMatch) return null;
  const policies: OmpAccountPolicy[] = [
    {
      provider: OMP_CHATGPT_PROVIDER,
      account: preferredMatch,
      priority: 100,
      reservePct: 0,
      reclaimAbovePct: 1,
    },
  ];
  const others = input.accounts
    .filter((account) => account.id !== preferred.id && account.signedIn)
    .sort((left, right) => left.id.localeCompare(right.id));
  for (const account of others) {
    const match = accountMatch(account);
    if (!match) continue;
    policies.push({ provider: OMP_CHATGPT_PROVIDER, account: match, priority: 0, reservePct: 100 });
  }
  for (const entry of input.userPolicies) {
    const policy = asPolicy(entry);
    if (policy && policy.provider !== OMP_CHATGPT_PROVIDER) policies.push(policy);
  }
  return policies;
}

/**
 * What Oh My Pi would reject in these policies (its `auth.accountPolicies` checks): every
 * account names at least one identity field, `priority` is finite, `reservePct` is 0 to 100,
 * `reclaimAbovePct` is above the reserve and at most 100, and no two policies of a provider
 * name the same account. Empty when Oh My Pi should accept them.
 */
export function validateOmpOverlay(policies: readonly OmpAccountPolicy[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  policies.forEach((policy, index) => {
    const at = `auth.accountPolicies[${index}]`;
    if (typeof policy.provider !== 'string' || policy.provider.length === 0) {
      problems.push(`${at}.provider is missing`);
    }
    const identity = ['email', 'accountId', 'projectId', 'orgId'].filter(
      (field) => typeof policy.account[field] === 'string' && policy.account[field] !== ''
    );
    if (identity.length === 0) problems.push(`${at}.account names no account`);
    if (policy.priority !== undefined && !Number.isFinite(policy.priority)) {
      problems.push(`${at}.priority must be a finite number`);
    }
    const reserve = policy.reservePct;
    if (reserve !== undefined && !(Number.isFinite(reserve) && reserve >= 0 && reserve <= 100)) {
      problems.push(`${at}.reservePct must be between 0 and 100`);
    }
    const reclaim = policy.reclaimAbovePct;
    if (
      reclaim !== undefined &&
      !(Number.isFinite(reclaim) && reclaim > (reserve ?? 0) && reclaim <= 100)
    ) {
      problems.push(`${at}.reclaimAbovePct must be above reservePct and at most 100`);
    }
    const key = JSON.stringify([
      policy.provider,
      ...identity.sort().map((field) => [field, policy.account[field]]),
    ]);
    if (seen.has(key)) problems.push(`${at} names an account another policy already names`);
    seen.add(key);
  });
  return problems;
}

/** The overlay file's text. Deterministic for the same policies. */
export function renderOmpOverlay(policies: readonly OmpAccountPolicy[]): string {
  const lines = [HEADER, 'auth:', '  accountPolicies:'];
  for (const policy of policies) {
    if (policy.provider !== OMP_CHATGPT_PROVIDER) {
      // Copied from the user's configuration: JSON is valid YAML flow style.
      lines.push(`    - ${JSON.stringify(policy)}`);
      continue;
    }
    lines.push(`    - provider: ${JSON.stringify(policy.provider)}`);
    lines.push('      account:');
    for (const [field, value] of Object.entries(policy.account)) {
      lines.push(`        ${field}: ${JSON.stringify(value)}`);
    }
    for (const field of ['priority', 'reservePct', 'reclaimAbovePct'] as const) {
      const value = policy[field];
      if (value !== undefined) lines.push(`      ${field}: ${JSON.stringify(value)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * The overlay for a preferred account, or null when it cannot be built or would be rejected:
 * the launch then runs as Automatic.
 */
export function buildOmpOverlay(input: OmpOverlayInput): string | null {
  const policies = buildOmpOverlayPolicies(input);
  if (!policies || validateOmpOverlay(policies).length > 0) return null;
  return renderOmpOverlay(policies);
}

/** Where an account's overlay lives: `<root>/overlays/<first 16 characters of the id>.yml`. */
export function ompOverlayPath(root: string, accountId: string, suffix = ''): string {
  // Ids become file names; anything else could name a path outside the overlays folder.
  if (!isOmpAccountId(accountId)) throw new Error('Not an Oh My Pi account id');
  return path.join(root, 'overlays', `${accountId.slice(0, 16)}${suffix}.yml`);
}

export type OverlayFs = Pick<typeof nodeFs, 'mkdir' | 'readFile' | 'writeFile' | 'rename' | 'rm'>;

/**
 * Writes the overlay atomically (a temporary file renamed over it), so a process starting at
 * the same moment reads the old or the new text, never half of one. Unchanged text is not
 * rewritten. Returns the file's path.
 */
export async function writeOmpOverlay(
  root: string,
  accountId: string,
  text: string,
  options: { suffix?: string; fs?: OverlayFs } = {}
): Promise<string> {
  const fs = options.fs ?? nodeFs;
  const file = ompOverlayPath(root, accountId, options.suffix);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const current = await fs.readFile(file, 'utf8').catch(() => null);
  if (current === text) return file;
  const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.writeFile(temporary, text, 'utf8');
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  return file;
}

/** The fields Oh My Pi matches a stored credential by: the ChatGPT account id and the email. */
function accountMatch(account: OmpOverlayAccount): Record<string, string> | null {
  const match: Record<string, string> = {};
  if (account.accountId) match.accountId = account.accountId;
  if (account.email) match.email = account.email;
  return Object.keys(match).length > 0 ? match : null;
}

function asPolicy(value: unknown): OmpAccountPolicy | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const account = record.account;
  if (typeof record.provider !== 'string') return null;
  if (typeof account !== 'object' || account === null || Array.isArray(account)) return null;
  return record as OmpAccountPolicy;
}
