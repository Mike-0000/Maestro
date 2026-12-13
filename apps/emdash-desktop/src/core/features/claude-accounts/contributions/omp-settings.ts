import { z } from 'zod';
import { defineSettingsContribution } from '@core/primitives/settings/api';
import { PRIMARY_OMP_ACCOUNT_ID } from '../api/omp-types';

/**
 * What the app remembers about Oh My Pi's ChatGPT accounts. The accounts themselves are the
 * sign-ins Oh My Pi keeps in its own store; no credential is ever stored here. Ids are the
 * hashes Oh My Pi records in a session's `credential_pin` entries.
 */

const identitySchema = z.object({
  email: z.string().optional(),
  plan: z.string().optional(),
  firstSeenAt: z.string(),
});

const pendingSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  createdAt: z.string(),
  /** The account ids Oh My Pi reported when the sign-in started. */
  knownIds: z.array(z.string()),
});

export type StoredOmpIdentity = z.infer<typeof identitySchema>;
export type StoredOmpPendingAccount = z.infer<typeof pendingSchema>;

export type OmpAccountsSettings = {
  /** Labels the user gave, by account id. */
  labels: Record<string, string>;
  /** Accounts removed in Maestro; Oh My Pi keeps their sign-ins. */
  hidden: string[];
  /** `'primary'` (Automatic) or an account id. */
  defaultAccountId: string;
  /** Last email and plan seen per account id. A display cache, not the account itself. */
  identities: Record<string, StoredOmpIdentity>;
  /** Accounts being added: bound to the next new sign-in Oh My Pi reports. */
  pending: StoredOmpPendingAccount[];
  /** Stored for the shared store only; Oh My Pi switches accounts at a limit by itself. */
  autoSwitchOnLimit: boolean;
};

export const DEFAULT_OMP_ACCOUNTS_SETTINGS: OmpAccountsSettings = {
  labels: {},
  hidden: [],
  defaultAccountId: PRIMARY_OMP_ACCOUNT_ID,
  identities: {},
  pending: [],
  autoSwitchOnLimit: true,
};

export const ompAccountsSettingsContribution = defineSettingsContribution<
  'ompAccounts',
  OmpAccountsSettings
>({
  key: 'ompAccounts',
  schema: z.object({
    labels: z.record(z.string(), z.string()),
    hidden: z.array(z.string()),
    defaultAccountId: z.string().min(1),
    identities: z.record(z.string(), identitySchema),
    pending: z.array(pendingSchema),
    autoSwitchOnLimit: z.boolean().default(true),
  }),
  defaults: DEFAULT_OMP_ACCOUNTS_SETTINGS,
});
