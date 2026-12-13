import { createEventStreamHost } from '@emdash/wire/live';
import { ompAccountsContract } from '../../api/omp-contract';

export const ompAccountsEvents = createEventStreamHost(ompAccountsContract.events);
