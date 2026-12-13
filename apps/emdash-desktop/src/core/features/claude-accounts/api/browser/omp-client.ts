import type { ContractClient } from '@emdash/wire/rpc';
import { domainClient } from '@core/primitives/wire/browser/connection';
import { ompAccountsContract, ompAccountsDomain } from '../omp-contract';

/** A structural superset of `ClaudeAccountsRpcClient`, so the shared accounts store accepts it. */
export type OmpAccountsRpcClient = ContractClient<typeof ompAccountsContract>;

export function getOmpAccountsClient(): Promise<OmpAccountsRpcClient> {
  return domainClient<OmpAccountsRpcClient>(ompAccountsDomain, ompAccountsContract);
}
