import { createHash } from 'node:crypto';
import { OMP_CHATGPT_PROVIDER } from '../../api/node/omp-launch';

/** What Oh My Pi identifies a stored OAuth credential by. */
export type OmpCredentialIdentity = {
  provider?: string;
  accountId?: string;
  email?: string;
  orgId?: string;
  projectId?: string;
};

/** An Oh My Pi account id: the 64 hex characters of a `credential_pin` hash. */
export const OMP_ACCOUNT_ID_PATTERN = /^[0-9a-f]{64}$/;

/**
 * The account's id: the hash Oh My Pi writes into a session's `credential_pin` entries,
 * `sha256(provider \0 accountId \0 email \0 orgId \0 projectId)` with absent parts empty
 * (Oh My Pi's `session/credential-pin.ts`). Stable across sign-ins and free of personal data.
 */
export function ompAccountId(identity: OmpCredentialIdentity): string {
  const parts = [
    identity.provider ?? OMP_CHATGPT_PROVIDER,
    identity.accountId ?? '',
    identity.email ?? '',
    identity.orgId ?? '',
    identity.projectId ?? '',
  ];
  return createHash('sha256').update(parts.join('\0')).digest('hex');
}

export function isOmpAccountId(value: string): boolean {
  return OMP_ACCOUNT_ID_PATTERN.test(value);
}

/** The label an account gets until the user names it: `<email local part> (<plan>)`. */
export function defaultOmpAccountLabel(
  email: string | undefined,
  plan: string | undefined
): string {
  const local = email?.split('@')[0]?.trim() || 'ChatGPT account';
  const planName = formatOmpPlan(plan);
  return planName ? `${local} (${planName})` : local;
}

/**
 * A plan id as the app shows plans: words split on spaces, underscores and dashes, each
 * capitalized (`self_serve_business_prolite` → `Self Serve Business Prolite`). The same rule
 * as `formatClaudePlan` in the browser account model.
 */
export function formatOmpPlan(plan: string | null | undefined): string | null {
  const words = (plan ?? '')
    .trim()
    .split(/[\s_-]+/)
    .filter(Boolean);
  if (words.length === 0) return null;
  return words
    .map((word) => (/^\d/.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(' ');
}
