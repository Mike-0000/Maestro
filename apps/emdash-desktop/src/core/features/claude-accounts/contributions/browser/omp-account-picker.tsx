import { useMemo } from 'react';
import type { AccountPickerState } from '../../browser/account-model';
import { OMP_ACCOUNTS_UI, OmpAccountsUiProvider } from '../../browser/accounts-ui';
import { OMP_ACCOUNTS_UI_COPY } from '../../browser/accounts-ui-copy';
import {
  ClaudeAccountSelect,
  useClaudeAccountPicker,
  type ClaudeAccountPicker,
} from './claude-account-picker';

/** What choosing an Oh My Pi account means, for a form to show under the choice. */
export const OMP_ACCOUNT_CHOICE_HINT: string = OMP_ACCOUNTS_UI_COPY.accountChoiceHint ?? '';

export type OmpAccountPicker = Omit<AccountPickerState, 'claudeAccountId'> & {
  /** What to send as `ompAccountId`; undefined lets the backend use the default. */
  ompAccountId: string | undefined;
  setValue: (accountId: string) => void;
};

/**
 * The preferred ChatGPT account of a form that starts an Oh My Pi agent: visible only for Oh My
 * Pi on this computer with more than one account. Works like `useClaudeAccountPicker`.
 */
export function useOmpAccountPicker(
  providerId: string | null | undefined,
  options: { remote: boolean }
): OmpAccountPicker {
  const picker: ClaudeAccountPicker = useClaudeAccountPicker(providerId, {
    remote: options.remote,
    ui: OMP_ACCOUNTS_UI,
  });
  return useMemo(
    () => ({
      visible: picker.visible,
      value: picker.value,
      ompAccountId: picker.claudeAccountId,
      setValue: picker.setValue,
    }),
    [picker]
  );
}

/** The compact preferred-account selector: `ClaudeAccountSelect` on Oh My Pi's accounts. */
export function OmpAccountSelect(props: {
  picker: Pick<OmpAccountPicker, 'value' | 'setValue'>;
  variant: 'field' | 'inline';
  id?: string;
}) {
  return (
    <OmpAccountsUiProvider>
      <ClaudeAccountSelect {...props} />
    </OmpAccountsUiProvider>
  );
}
