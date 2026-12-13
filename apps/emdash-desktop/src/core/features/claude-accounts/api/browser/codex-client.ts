import type { ContractClient } from '@emdash/wire/rpc';
import { domainClient } from '@core/primitives/wire/browser/connection';
import { codexAccountsContract, codexAccountsDomain } from '../codex-contract';

/** A structural superset of `ClaudeAccountsRpcClient`, so the shared accounts store accepts it. */
export type CodexAccountsRpcClient = ContractClient<typeof codexAccountsContract>;

export function getCodexAccountsClient(): Promise<CodexAccountsRpcClient> {
  return domainClient<CodexAccountsRpcClient>(codexAccountsDomain, codexAccountsContract);
}
