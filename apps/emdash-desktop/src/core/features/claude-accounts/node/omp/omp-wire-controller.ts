import { homedir } from 'node:os';
import { createController, type Controller } from '@emdash/wire/rpc';
import { ompAccountsContract } from '../../api/omp-contract';
import type { OmpDiagnostics } from '../../api/omp-types';
import type { ClaudeUsageService } from '../usage-service';
import type { OmpAccountsService } from './omp-accounts-service';
import { ompAccountsEvents } from './omp-event-host';
import { readOmpConversationTranscript, resolveOmpAgentDir } from './omp-session-reader';

/**
 * The `ompAccounts` controller. `usage` is a `ClaudeUsageService` built over the Oh My Pi
 * service (`listAccounts: usageAccounts`, `fetchUsage`). A forced usage request also drops Oh My
 * Pi's own usage cache first, so the numbers are new. `agentDir` is Oh My Pi's agent directory
 * for `sessionTranscript`; by default it is resolved from the app's own environment.
 */
export function createOmpAccountsWireController(
  service: OmpAccountsService,
  usage: ClaudeUsageService,
  diagnose: (input: {
    conversationId: string;
    logLines?: number;
    events?: number;
  }) => Promise<OmpDiagnostics>,
  agentDir: () => Promise<string> = async () => resolveOmpAgentDir(process.env, homedir())
): {
  controller: Controller;
  dispose(): void;
} {
  const dispose = service.onChanged((state) =>
    ompAccountsEvents.emit(undefined, { type: 'changed', state })
  );
  const controller = createController(ompAccountsContract, {
    list: () => service.list(),
    create: ({ label }) => service.create(label),
    rename: ({ accountId, label }) => service.rename(accountId, label),
    remove: ({ accountId }) => service.remove(accountId),
    setDefault: ({ accountId }) => service.setDefault(accountId),
    refreshIdentity: ({ accountId }) => service.refreshIdentity(accountId),
    usage: async (input) => {
      if (input.force) await service.invalidateUsage();
      return usage.usage(input);
    },
    setAutoSwitchOnLimit: ({ enabled }) => service.setAutoSwitchOnLimit(enabled),
    events: ompAccountsEvents,
    diagnose: (input) => diagnose(input),
    sessionTranscript: async (input) => readOmpConversationTranscript(await agentDir(), input),
  });
  return { controller, dispose };
}
