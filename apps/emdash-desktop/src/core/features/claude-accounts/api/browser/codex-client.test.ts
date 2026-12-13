import { describe, expectTypeOf, it } from 'vitest';
import type { ClaudeAccountsRpcClient } from './client';
import type { CodexAccountsRpcClient } from './codex-client';

describe('CodexAccountsRpcClient', () => {
  it('can drive the shared accounts store, which takes a Claude accounts client', () => {
    expectTypeOf<CodexAccountsRpcClient>().toMatchTypeOf<ClaudeAccountsRpcClient>();
  });
});
