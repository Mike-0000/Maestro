import { createController, type Controller } from '@emdash/wire/rpc';
import { codexAccountsContract } from '../../api/codex-contract';
import type { CodexDiagnostics } from '../../api/codex-types';
import type { ClaudeUsageService } from '../usage-service';
import type { CodexAccountsService } from './codex-accounts-service';
import { codexAccountsEvents } from './codex-event-host';

/**
 * The `codexAccounts` controller. `usage` is a `ClaudeUsageService` built with the Codex
 * fetcher (`CodexAccountsService.fetchUsage`) and `signInFolders`.
 */
export function createCodexAccountsWireController(
  service: CodexAccountsService,
  usage: ClaudeUsageService,
  diagnose: (input: {
    conversationId: string;
    logLines?: number;
    events?: number;
  }) => Promise<CodexDiagnostics>
): {
  controller: Controller;
  dispose(): void;
} {
  const dispose = service.onChanged((state) =>
    codexAccountsEvents.emit(undefined, { type: 'changed', state })
  );
  const controller = createController(codexAccountsContract, {
    list: () => service.list(),
    create: ({ label }) => service.create(label),
    rename: ({ accountId, label }) => service.rename(accountId, label),
    remove: ({ accountId }) => service.remove(accountId),
    setDefault: ({ accountId }) => service.setDefault(accountId),
    refreshIdentity: ({ accountId }) => service.refreshIdentity(accountId),
    usage: (input) => usage.usage(input),
    setAutoSwitchOnLimit: ({ enabled }) => service.setAutoSwitchOnLimit(enabled),
    events: codexAccountsEvents,
    diagnose: (input) => diagnose(input),
  });
  return { controller, dispose };
}
