import { observer } from 'mobx-react-lite';
import type { ReactElement } from 'react';
import { hasExtraSignIn } from '../../browser/account-model';
import { OmpAccountsUiProvider } from '../../browser/accounts-ui';
import { ClaudeUsageIndicator } from './claude-usage-indicator';
import { getOmpAccountsStore } from './omp-app-stores';

/**
 * The always-there entry to Oh My Pi's ChatGPT usage, like Claude's: the account new Oh My Pi
 * agents prefer (or the pool, when Oh My Pi chooses) and its windows. Renders nothing until Oh
 * My Pi has a signed-in ChatGPT account: Automatic and pending sign-ins do not count.
 */
export const OmpUsageIndicator = observer(function OmpUsageIndicator({
  trigger,
}: {
  trigger: ReactElement;
}) {
  const store = getOmpAccountsStore();
  if (!hasExtraSignIn(store.accounts, (account) => store.isSignedIn(account))) return null;
  return (
    <OmpAccountsUiProvider>
      <ClaudeUsageIndicator trigger={trigger} />
    </OmpAccountsUiProvider>
  );
});
