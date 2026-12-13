import { describe, expectTypeOf, it } from 'vitest';
import type { ClaudeAccountsRpcClient } from './client';
import type { OmpAccountsRpcClient } from './omp-client';

describe('OmpAccountsRpcClient', () => {
  it('can drive the shared accounts store, which takes a Claude accounts client', () => {
    expectTypeOf<OmpAccountsRpcClient>().toMatchTypeOf<ClaudeAccountsRpcClient>();
  });
});
