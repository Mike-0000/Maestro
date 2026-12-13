import { createEventStreamHost } from '@emdash/wire/live';
import { codexAccountsContract } from '../../api/codex-contract';

export const codexAccountsEvents = createEventStreamHost(codexAccountsContract.events);
