import type { ContractClient } from '@emdash/wire/rpc';
import { domainClient } from '@core/primitives/wire/browser/connection';
import { mediaGenContract, mediaGenDomain } from '../contract';

export type MediaGenClient = ContractClient<typeof mediaGenContract>;

export function getMediaGenClient(): Promise<MediaGenClient> {
  return domainClient<MediaGenClient>(mediaGenDomain, mediaGenContract);
}
