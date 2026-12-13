import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { useCallback } from 'react';
import { useOpenModal } from '@core/manifests/browser/modal-api';
import type { ClaudeAccount } from '../api/types';
import { useAccountsUi } from './accounts-ui';

/**
 * Opens the sign-in terminal for one account of the surrounding screen's provider (Claude by
 * default). Resolves once the terminal is closed and the account's sign-in state and usage have
 * been asked for again.
 */
export function useClaudeAccountSignIn(): (
  account: Pick<ClaudeAccount, 'id' | 'label'>
) => Promise<void> {
  const openSignIn = useOpenModal('agentSignInModal');
  const { copy, store } = useAccountsUi();
  return useCallback(
    async (account) => {
      const target = { id: account.id, label: account.label };
      const outcome = await openSignIn({
        providerId: copy.providerId,
        methodId: copy.loginMethodId,
        providerName: copy.providerName,
        host: LOCAL_HOST_REF,
        ...(copy.providerId === 'codex' ? { codexAccount: target } : { claudeAccount: target }),
      });
      // Closed by hand: the sign-in may still have gone through, so ask the CLI.
      if (!outcome.success) await store.refreshIdentity(account.id).catch(() => undefined);
      void store.refreshUsage({ force: true });
    },
    [openSignIn, copy, store]
  );
}
