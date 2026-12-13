/**
 * Who a Codex home is signed in as. Only these fields leave the main process; the user id,
 * ChatGPT account id, workspace routing and every token in the app server's answer are dropped
 * right here.
 */
export type CodexIdentity = {
  loggedIn: boolean;
  email?: string;
  plan?: string;
  /** How the home is signed in, when known: a ChatGPT sign-in or an API key. */
  authMode: 'chatgpt' | 'apiKey' | null;
};

/**
 * Reads the `account/read` answer: `{ account: { type, email, planType, ... } | null, ... }`.
 * Returns null when it is not that shape (a CLI that changed its protocol).
 */
export function parseCodexAccountRead(result: unknown): CodexIdentity | null {
  const record = asRecord(result);
  if (!record || !('account' in record)) return null;
  if (record.account === null) return { loggedIn: false, authMode: null };
  const account = asRecord(record.account);
  if (!account) return null;
  const type = account.type;
  const authMode = type === 'chatgpt' ? 'chatgpt' : type === 'apiKey' ? 'apiKey' : null;
  const email = nonEmptyString(account.email);
  const plan = nonEmptyString(account.planType);
  return { loggedIn: true, authMode, ...(email && { email }), ...(plan && { plan }) };
}

/**
 * The fallback when the app server does not answer: `codex login status`, which exits 0 and
 * says "Logged in using ChatGPT" (on standard error) when signed in, and "Not logged in" when
 * not. It names no email or plan. Returns null when the output is not a status at all.
 */
export function parseCodexLoginStatus(
  output: string,
  exitCode: number | null
): CodexIdentity | null {
  const text = output.trim();
  if (/not logged in/i.test(text)) return { loggedIn: false, authMode: null };
  if (exitCode === 0 && /logged in/i.test(text)) {
    const authMode = /chatgpt/i.test(text) ? 'chatgpt' : /api key/i.test(text) ? 'apiKey' : null;
    return { loggedIn: true, authMode };
  }
  // Any other exit (a config the CLI rejects, a crash) says nothing about the sign-in.
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
