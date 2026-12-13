import { z } from 'zod';
import { defineSettingsContribution } from '@core/primitives/settings/api';
import { PRIMARY_CODEX_ACCOUNT_ID } from '../api/codex-types';
import { CLAUDE_ACCOUNT_ID_PATTERN } from './settings';

/**
 * What the app remembers about ChatGPT (Codex) accounts, in the same shape as `claudeAccounts`.
 * No credential is ever stored here: sign-ins live in each account's own `CODEX_HOME`, written
 * by the Codex CLI.
 */

const identitySchema = z.object({
  email: z.string().optional(),
  plan: z.string().optional(),
  loggedIn: z.boolean().optional(),
});

const storedAccountSchema = identitySchema.extend({
  // Ids become folder names, so they are held to the same safe alphabet as Claude's.
  id: z
    .string()
    .regex(CLAUDE_ACCOUNT_ID_PATTERN)
    .refine((id) => id !== PRIMARY_CODEX_ACCOUNT_ID),
  label: z.string().min(1),
  createdAt: z.string(),
});

export type StoredCodexIdentity = z.infer<typeof identitySchema>;
export type StoredCodexAccount = z.infer<typeof storedAccountSchema>;

export type CodexAccountsSettings = {
  /** Extra accounts only; the primary account is built in. */
  accounts: StoredCodexAccount[];
  defaultAccountId: string;
  /** Last identity seen for the primary account. A display cache, not the account itself. */
  primaryIdentity: StoredCodexIdentity;
  /** Move a conversation that stops on a usage limit to another signed-in account. */
  autoSwitchOnLimit: boolean;
};

export const DEFAULT_CODEX_ACCOUNTS_SETTINGS: CodexAccountsSettings = {
  accounts: [],
  defaultAccountId: PRIMARY_CODEX_ACCOUNT_ID,
  primaryIdentity: {},
  autoSwitchOnLimit: true,
};

export const codexAccountsSettingsContribution = defineSettingsContribution<
  'codexAccounts',
  CodexAccountsSettings
>({
  key: 'codexAccounts',
  schema: z.object({
    accounts: z.array(storedAccountSchema),
    defaultAccountId: z.string().min(1),
    primaryIdentity: identitySchema,
    autoSwitchOnLimit: z.boolean().default(true),
  }),
  defaults: DEFAULT_CODEX_ACCOUNTS_SETTINGS,
});
