import type {
  AgentAuthContext,
  AgentAuthStatus,
} from '@emdash/core/services/agent-plugins/api/plugins';
import { authenticatedFromEnv } from '../../helpers/auth';

const AUTH_STATUS_TIMEOUT_MS = 10_000;
const PROVIDER_API_ENV_VARS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY'];

/**
 * Whether Oh My Pi has a sign-in, from `omp usage accounts`. That command lists each stored
 * OAuth account (an identity key with an email) under its provider; only the number of accounts
 * is read here, and the output is never kept or logged. No accounts is reported as unknown, not
 * signed out: omp can also run on API keys or providers configured elsewhere.
 */
export async function ompAuthStatus(ctx: AgentAuthContext): Promise<AgentAuthStatus> {
  const envStatus = authenticatedFromEnv(ctx, PROVIDER_API_ENV_VARS);
  if (envStatus.kind === 'authenticated') return envStatus;

  try {
    const { stdout } = await ctx.exec(ctx.cli, ['usage', 'accounts'], {
      timeout: AUTH_STATUS_TIMEOUT_MS,
    });
    return ompAccountCount(stdout) > 0 ? { kind: 'authenticated' } : { kind: 'unknown' };
  } catch {
    // Includes "No OAuth accounts found" (exit 1) and an omp without the command.
    return { kind: 'unknown' };
  }
}

/** Accounts are the indented lines under each unindented provider line. */
export function ompAccountCount(output: string): number {
  let count = 0;
  let underProvider = false;
  for (const line of output.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    if (/^\s/.test(line)) {
      if (underProvider) count += 1;
    } else {
      underProvider = /^[a-z0-9][a-z0-9._-]*$/i.test(line.trim());
    }
  }
  return count;
}
