import { Select } from '@emdash/ui/react/primitives';
import { observer, useObserver } from 'mobx-react-lite';
import { useMemo, useState } from 'react';
import {
  accountChoiceName,
  accountOptionLabel,
  choosableAccounts,
  resolveAccountPicker,
  type AccountPickerState,
} from '../../browser/account-model';
import { CLAUDE_ACCOUNTS_UI, useAccountsUi, type AccountsUi } from '../../browser/accounts-ui';

export type ClaudeAccountPicker = AccountPickerState & {
  setValue: (accountId: string) => void;
};

/**
 * The account choice of a form that starts an agent. `visible` is true only for Claude Code on
 * this computer with more than one account; `claudeAccountId` is what to send (undefined leaves
 * the choice to the default account). The picker follows the default until the user picks.
 * `ui` picks another provider's accounts (Claude when omitted); for Codex or Oh My Pi,
 * `claudeAccountId` then carries that provider's account id (see `useCodexAccountPicker`).
 */
export function useClaudeAccountPicker(
  providerId: string | null | undefined,
  options: { remote: boolean; ui?: AccountsUi }
): ClaudeAccountPicker {
  const [chosenId, setChosenId] = useState<string | null>(null);
  const ui = options.ui ?? CLAUDE_ACCOUNTS_UI;
  const state = useObserver(() => ui.getStore().state);
  const { remote } = options;
  const { copy } = ui;
  return useMemo(
    () => ({
      ...resolveAccountPicker({ providerId, remote, state, chosenId, copy }),
      setValue: setChosenId,
    }),
    [providerId, remote, state, chosenId, copy]
  );
}

/**
 * The compact account selector for those forms. `field` fills its column like the model
 * selector in a dialog; `inline` is a small control that sits beside a label.
 */
export const ClaudeAccountSelect = observer(function ClaudeAccountSelect({
  picker,
  variant,
  id,
}: {
  picker: Pick<ClaudeAccountPicker, 'value' | 'setValue'>;
  variant: 'field' | 'inline';
  id?: string;
}) {
  const { store, copy } = useAccountsUi();
  const selected = store.account(picker.value);

  return (
    <Select.Root
      value={picker.value}
      onValueChange={(value) => {
        if (value) picker.setValue(value);
      }}
    >
      <Select.Trigger
        id={id}
        aria-label={copy.accountNoun}
        title={copy.accountChoiceHint}
        {...(variant === 'field'
          ? { appearance: 'input' as const, className: 'w-full' }
          : { size: 'sm' as const, className: 'max-w-56' })}
      >
        <Select.Value>
          {selected ? accountChoiceName(selected, copy) : 'Default account'}
        </Select.Value>
      </Select.Trigger>
      <Select.Content align="start" width={variant === 'field' ? 'trigger' : undefined}>
        {choosableAccounts(store.accounts).map((account) => {
          const signedIn = store.isSignedIn(account);
          const label = accountOptionLabel(account, store.defaultAccountId, copy);
          return (
            <Select.Item key={account.id} value={account.id} disabled={!signedIn}>
              {signedIn ? label : `${label} · not signed in`}
            </Select.Item>
          );
        })}
      </Select.Content>
    </Select.Root>
  );
});
