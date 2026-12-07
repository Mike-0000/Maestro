import type { ContractClient } from '@emdash/wire/rpc';
import { domainClient } from '@core/primitives/wire/browser/connection';
import { viewersContract, viewersDomain } from '../contract';

export type ViewersClient = ContractClient<typeof viewersContract>;

export function getViewersClient(): Promise<ViewersClient> {
  return domainClient<ViewersClient>(viewersDomain, viewersContract);
}
