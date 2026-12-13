import { useMemo } from 'react';
import type { AccountPickerState } from '../../browser/account-model';
import { CODEX_ACCOUNTS_UI, CodexAccountsUiProvider } from '../../browser/accounts-ui';
import {
  ClaudeAccountSelect,
  useClaudeAccountPicker,
  type ClaudeAccountPicker,
} from './claude-account-picker';

export type CodexAccountPicker = Omit<AccountPickerState, 'claudeAccountId'> & {
  /** What to send as `codexAccountId`; undefined lets the backend use the default. */
  codexAccountId: string | undefined;
  setValue: (accountId: string) => void;
};

/**
 * The ChatGPT account choice of a form that starts an agent: visible only for Codex on this
 * computer with more than one ChatGPT account. Works like `useClaudeAccountPicker`.
 */
export function useCodexAccountPicker(
  providerId: string | null | undefined,
  options: { remote: boolean }
): CodexAccountPicker {
  const picker: ClaudeAccountPicker = useClaudeAccountPicker(providerId, {
    remote: options.remote,
    ui: CODEX_ACCOUNTS_UI,
  });
  return useMemo(
    () => ({
      visible: picker.visible,
      value: picker.value,
      codexAccountId: picker.claudeAccountId,
      setValue: picker.setValue,
    }),
    [picker]
  );
}

/** The compact ChatGPT account selector: `ClaudeAccountSelect` on the ChatGPT accounts. */
export function CodexAccountSelect(props: {
  picker: Pick<CodexAccountPicker, 'value' | 'setValue'>;
  variant: 'field' | 'inline';
  id?: string;
}) {
  return (
    <CodexAccountsUiProvider>
      <ClaudeAccountSelect {...props} />
    </CodexAccountsUiProvider>
  );
}
