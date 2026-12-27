import {
  hostRefEquals,
  isLocalHostRef,
  LOCAL_HOST_REF,
  parseHostRef,
  type HostRef,
  type SerializedHostRef,
} from '@emdash/core/primitives/host/api';
import { acpErr } from '@emdash/core/runtimes/acp/api/client';
import { err, ok, toSerializedError, type Result } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import type { LiveSource } from '@emdash/wire/rpc';
import { createController, type CallMeta, type Controller } from '@emdash/wire/rpc';
import { and, eq } from 'drizzle-orm';
import {
  applyCodexAccountEnv,
  CODEX_ACCOUNTS_PROVIDER_ID,
  type CodexAccountLaunch,
  type CodexAccountLaunchResolver,
} from '@core/features/claude-accounts/api/node/codex-launch';
import {
  claudeConversationEnv,
  CLAUDE_ACCOUNTS_PROVIDER_ID,
  type ClaudeAccountLaunch,
  type ClaudeAccountLaunchResolver,
} from '@core/features/claude-accounts/api/node/launch';
import {
  applyOmpAccountEnv,
  OMP_ACCOUNTS_PROVIDER_ID,
  OMP_CONFIG_FILES_ENV,
  type OmpAccountLaunch,
  type OmpAccountLaunchResolver,
} from '@core/features/claude-accounts/api/node/omp-launch';
import { conversationRegistryTable as conversations } from '@core/features/conversations/api/node/registry';
import type {
  ClaudeAccountMover,
  CodexAccountMover,
  OmpAccountMover,
} from '@core/features/conversations/node/claude-account-move';
import { createConversationOperations } from '@core/features/conversations/node/controller';
import type {
  ClaudeAccountIdResolver,
  CodexAccountIdResolver,
  CompensationRunner,
  OmpAccountIdResolver,
} from '@core/features/conversations/node/createConversation';
import {
  setConversationAcpConfigOption,
  type AcpPersistedConfigKey,
} from '@core/features/conversations/node/set-acp-config-option';
import type { ProjectAttachmentError } from '@core/features/projects/api';
import {
  requireAttachedProjectOrThrow,
  withAttachedProject,
} from '@core/features/projects/api/node/attached-project';
import type { ProjectAttachmentManager } from '@core/features/projects/api/node/project-attachment-manager';
import type { ProjectProvider } from '@core/features/projects/api/node/project-provider';
import type { TaskSessionLaunchContextResolver } from '@core/features/tasks/api/node/task-session-launch-context';
import type { TaskSessionManager } from '@core/features/tasks/api/node/task-session-manager';
import type { TelemetryService } from '@core/primitives/telemetry/api/telemetry';
import type { AppDb } from '@core/services/app-db/node/db';
import { appDbPokes, matchProject } from '@core/services/app-db/node/pokes';
import { tasks } from '@core/services/app-db/node/schema';
import {
  prepareTerminalFiles,
  type TerminalFileSources,
} from '@core/services/attachments/node/prepare-terminal-files';
import { forwardLiveModel } from '@core/services/runtime-clients/node/forward-live-model';
import { conversationsContract } from '../api';
import {
  throwConversationsRuntimeResolveError,
  type ConversationsAcpStartInput,
  type ConversationsHostRuntimesClient,
  type ConversationsRuntimeBroker,
  type ConversationsRuntimeResolveError as RuntimeResolveError,
} from '../api/runtime-adapter';
import { conversationWireEvents } from './event-host';

/** Enter taking this long is a delay someone notices. */
const SLOW_ENTER_MS = 1_000;

export type ConversationRuntimeTarget = Readonly<{
  conversationId: string;
  projectId: string;
  taskId: string;
  conversationType: 'pty' | 'acp';
  providerId: string | null;
  sessionId: string | null;
  model: string | null;
  modeId: string | null;
  effort: string | null;
  collaborationMode: string | null;
  workspacePath?: string;
  host: HostRef;
  acpInput?: ConversationsAcpStartInput;
  /** The extra Claude account the ACP session runs under; its folder is prepared on attach. */
  claudeAccount?: ClaudeAccountLaunch;
  /** The extra ChatGPT account the ACP Codex session runs under; prepared on attach. */
  codexAccount?: CodexAccountLaunch;
  /** The ChatGPT account the ACP Oh My Pi session prefers; its overlay is prepared on attach. */
  ompAccount?: OmpAccountLaunch;
}>;

type WorkspaceIdentityResolver = Readonly<{
  resolve(workspaceId: string): Promise<{ host: HostRef; path: string } | null>;
}>;

type ConversationRuntimeHooks = Readonly<{
  persistAcpConfigOption(
    target: ConversationRuntimeTarget,
    key: AcpPersistedConfigKey,
    value: string | null
  ): Promise<void>;
  recordTuiInput(target: ConversationRuntimeTarget): Promise<void>;
}>;

export type SessionMcpServersResolver = (context: {
  conversationId: string;
  projectId: string;
  workspaceId: string;
  taskId: string;
  title: string;
}) => Promise<Array<{ name: string; url: string; headers?: Record<string, string> }>>;

export type CreateConversationsWireControllerOptions = Readonly<{
  db: AppDb;
  terminalFileSources: TerminalFileSources;
  runtimes: ConversationsRuntimeBroker;
  workspaceIdentity: WorkspaceIdentityResolver;
  resolveTarget?: (conversationId: string) => Promise<ConversationRuntimeTarget>;
  hooks?: ConversationRuntimeHooks;
  getProviderEnv?: (providerId: string) => Promise<Record<string, string> | undefined>;
  /**
   * Host-provided HTTP MCP servers for a local ACP session (Chorus browser control). Resolved in
   * main per conversation; the renderer cannot add servers.
   */
  getSessionMcpServers?: SessionMcpServersResolver;
  /**
   * Claude accounts: which account a Claude Code session runs under, and the id a new
   * conversation is recorded with. Without it every session uses the primary sign-in.
   */
  claudeAccounts?: ClaudeAccountLaunchResolver & { resolveAccountId: ClaudeAccountIdResolver };
  /**
   * ChatGPT accounts: which account a Codex session runs under, and the id a new conversation is
   * recorded with. Without it every session uses the primary sign-in.
   */
  codexAccounts?: CodexAccountLaunchResolver & { resolveAccountId: CodexAccountIdResolver };
  /**
   * Oh My Pi accounts: which ChatGPT account an Oh My Pi session prefers, and the id a new
   * conversation is recorded with. Without it Oh My Pi chooses the account itself.
   */
  ompAccounts?: OmpAccountLaunchResolver & { resolveAccountId: OmpAccountIdResolver };
  sessionLaunchContexts: Pick<TaskSessionLaunchContextResolver, 'resolve'>;
  logger: Logger;
  projects: Pick<ProjectAttachmentManager, 'requireAttached'>;
  telemetry: TelemetryService;
  localUpdates?: {
    recordWorkStarted(projectId: string, taskId: string): Promise<() => void>;
    recordInputSubmitted(projectId: string, taskId: string): Promise<() => void>;
  };
  taskSessions: Pick<TaskSessionManager, 'getTask'>;
  withCompensation: CompensationRunner;
  hostIsReachable: (hostRef: SerializedHostRef) => boolean;
  /** Moves a Claude conversation to another account; absent where accounts do not apply. */
  claudeAccountMoves?: Pick<ClaudeAccountMover, 'move'>;
  /** Moves a Codex conversation to another ChatGPT account; absent where accounts do not apply. */
  codexAccountMoves?: Pick<CodexAccountMover, 'move'>;
  /** Moves an Oh My Pi conversation to another preferred account; absent where not available. */
  ompAccountMoves?: Pick<OmpAccountMover, 'move'>;
}>;

/**
 * Resolves a conversation to the host, workspace and fresh agent launch input its session runs
 * with, from the stored conversation and current settings (including its Claude account).
 */
export function createConversationRuntimeTargetResolver(
  options: Pick<
    CreateConversationsWireControllerOptions,
    | 'workspaceIdentity'
    | 'db'
    | 'getProviderEnv'
    | 'sessionLaunchContexts'
    | 'getSessionMcpServers'
    | 'claudeAccounts'
    | 'codexAccounts'
    | 'ompAccounts'
  >
): (conversationId: string) => Promise<ConversationRuntimeTarget> {
  return (conversationId) =>
    resolveConversationRuntimeTarget(
      conversationId,
      options.workspaceIdentity,
      options.db,
      options.getProviderEnv,
      options.sessionLaunchContexts,
      options.getSessionMcpServers,
      options.claudeAccounts,
      options.codexAccounts,
      options.ompAccounts
    );
}

export function createConversationsWireController(
  options: CreateConversationsWireControllerOptions
): Controller {
  const resolveTarget = options.resolveTarget ?? createConversationRuntimeTargetResolver(options);
  const hooks = options.hooks ?? createDefaultRuntimeHooks(options);
  const claudeAccounts = options.claudeAccounts;
  const codexAccounts = options.codexAccounts;
  const ompAccounts = options.ompAccounts;
  const conversationOperations = createConversationOperations({
    db: options.db,
    taskSessions: options.taskSessions,
    telemetry: options.telemetry,
    withCompensation: options.withCompensation,
    runtimes: options.runtimes,
    hostIsReachable: options.hostIsReachable,
    workspaceIdentity: options.workspaceIdentity,
    recordWorkStarted: options.localUpdates?.recordWorkStarted,
    resolveClaudeAccountId: claudeAccounts
      ? (explicit) => claudeAccounts.resolveAccountId(explicit)
      : undefined,
    resolveCodexAccountId: codexAccounts
      ? (explicit) => codexAccounts.resolveAccountId(explicit)
      : undefined,
    resolveOmpAccountId: ompAccounts
      ? (explicit) => ompAccounts.resolveAccountId(explicit)
      : undefined,
  });
  const target = (conversationId: string) => resolveTarget(conversationId);
  // Only output subscriptions own fast routes. No TTL or persisted identity is authoritative.
  type InputRoute = {
    target: ConversationRuntimeTarget;
    attached: ProjectProvider;
    valid: boolean;
    revision: number;
    failed: boolean;
  };
  const inputRoutes = new Map<string, Set<InputRoute>>();
  const liveInputRoute = (conversationId: string) => {
    const routes = inputRoutes.get(conversationId);
    if (!routes) return undefined;
    let newest: InputRoute | undefined;
    for (const route of routes) {
      const attached = options.projects.requireAttached(route.target.projectId);
      if (!attached.success || attached.data !== route.attached) {
        route.valid = false;
        route.failed = true;
      }
      if (newest && !sameInputTarget(newest.target, route.target)) {
        throw new Error('Conflicting conversation output targets');
      }
      newest = route;
    }
    return newest;
  };
  const validateInputRoute = async (route: InputRoute): Promise<void> => {
    const conversationId = route.target.conversationId;
    const routes = inputRoutes.get(conversationId);
    if (!routes?.has(route) || route.failed) {
      throw new Error('Conversation input target changed before delivery');
    }
    const revisions = Array.from(routes, (candidate) => ({
      candidate,
      revision: candidate.revision,
    }));
    const current = await target(conversationId);
    const attached = options.projects.requireAttached(current.projectId);
    if (
      inputRoutes.get(conversationId) !== routes ||
      routes.size !== revisions.length ||
      !attached.success ||
      attached.data !== route.attached ||
      !sameInputTarget(current, route.target)
    ) {
      throw new Error('Conversation input target changed before delivery');
    }
    for (const { candidate, revision } of revisions) {
      if (
        !routes.has(candidate) ||
        candidate.revision !== revision ||
        candidate.failed ||
        candidate.attached !== attached.data ||
        !sameInputTarget(candidate.target, current)
      ) {
        throw new Error('Conversation input target changed before delivery');
      }
    }
    for (const { candidate } of revisions) candidate.valid = true;
  };
  const inputOutput = async (conversationId: string): Promise<LiveSource> => {
    const runtimeTarget = await target(conversationId);
    const source = await resolveConversationRuntimeSource(
      options,
      Promise.resolve(runtimeTarget),
      (client) => client.tuiAgents.output.handle({ conversationId }).asLiveSource()
    );
    return {
      snapshot: (...args) => source.snapshot(...args),
      async subscribe(callback, subscribeOptions) {
        const route = {
          target: runtimeTarget,
          attached: requireAttachedProjectOrThrow(options.projects, runtimeTarget.projectId),
          valid: true,
          revision: 0,
          failed: false,
        };
        const invalidate = () => {
          route.valid = false;
          route.revision++;
        };
        const match = matchProject(runtimeTarget.projectId);
        const releases = [
          appDbPokes.projects.subscription(match).subscribe(invalidate),
          appDbPokes.tasks.subscription(match).subscribe(invalidate),
          appDbPokes.workspaces.subscription(match).subscribe(invalidate),
          appDbPokes.conversations.subscription(match).subscribe(invalidate),
        ];
        let unsubscribe: (() => void) | undefined;
        let closed = false;
        const cleanup = () => {
          if (closed) return;
          closed = true;
          route.valid = false;
          for (const release of releases) release();
          subscribeOptions?.signal?.removeEventListener('abort', cleanup);
          const routes = inputRoutes.get(conversationId);
          routes?.delete(route);
          if (routes?.size === 0) inputRoutes.delete(conversationId);
          unsubscribe?.();
        };
        subscribeOptions?.signal?.addEventListener('abort', cleanup, { once: true });
        try {
          // A source may sit between ready() and subscribe(); validate that gap, with
          // invalidation listeners already installed, before trusting its resolved host.
          const current = await target(conversationId);
          if (!sameInputTarget(current, runtimeTarget)) {
            throw new Error('Conversation output target changed before subscription');
          }
          unsubscribe = await source.subscribe(callback, {
            ...subscribeOptions,
            onError: (error, context) => {
              route.failed = true;
              invalidate();
              subscribeOptions?.onError?.(error, context);
            },
          });
          if (closed || subscribeOptions?.signal?.aborted) {
            if (closed) unsubscribe();
            else cleanup();
            return () => {};
          }
          const routes = inputRoutes.get(conversationId) ?? new Set();
          for (const existing of routes) {
            if (!sameInputTarget(existing.target, runtimeTarget)) {
              throw new Error('Conflicting conversation output targets');
            }
          }
          routes.add(route);
          inputRoutes.set(conversationId, routes);
          return cleanup;
        } catch (error) {
          cleanup();
          throw error;
        }
      },
    };
  };
  // Input arrives in order but takes different paths; Enter must not be overtaken by later keys.
  const inputQueues = new Map<string, Promise<unknown>>();
  const inOrder = <T>(conversationId: string, work: () => Promise<T>): Promise<T> => {
    const run = (inputQueues.get(conversationId) ?? Promise.resolve()).then(work);
    const tail: Promise<unknown> = run
      .catch(() => {})
      .then(() => {
        if (inputQueues.get(conversationId) === tail) inputQueues.delete(conversationId);
      });
    inputQueues.set(conversationId, tail);
    return run;
  };
  const run = <T, E>(
    conversationId: string,
    work: (
      client: ConversationsHostRuntimesClient,
      target: ConversationRuntimeTarget
    ) => Promise<Result<T, E>>
  ) => withConversationRuntime(options, target(conversationId), work);

  const acpSessions = forwardLiveModel(conversationsContract.acp.sessions, (key, name) =>
    resolveProjectRuntimeSource(
      options,
      key.projectId,
      Promise.resolve(parseHostRef(key.host)),
      (client) => client.acp.sessions.state(undefined, name).asLiveSource()
    )
  );
  const acpSession = forwardLiveModel(conversationsContract.acp.session, (key, name) =>
    resolveConversationRuntimeSource(options, target(key.conversationId), (client) =>
      client.acp.session.state(key, name).asLiveSource()
    )
  );
  const tuiSessions = forwardLiveModel(conversationsContract.tui.sessions, (key, name) =>
    resolveProjectRuntimeSource(
      options,
      key.projectId,
      Promise.resolve(parseHostRef(key.host)),
      (client) => client.tuiAgents.sessions.state(undefined, name).asLiveSource()
    )
  );

  return createController(conversationsContract, {
    attachments: {
      prepareLocalFiles: ({ conversationId, sources }, meta) =>
        run(conversationId, (client, target) =>
          prepareTerminalFiles({
            host: target.host,
            sources,
            localFiles: options.terminalFileSources,
            upload: (file) =>
              client.conversations.attachments.upload({ conversationId }, file, callOptions(meta)),
            remove: (attachmentId) =>
              client.conversations.attachments.delete({ conversationId, attachmentId }),
            signal: meta.signal,
            logger: options.logger,
          })
        ),
      upload: ({ conversationId }, file, meta) =>
        run(conversationId, (client) =>
          client.conversations.attachments.upload({ conversationId }, file, callOptions(meta))
        ),
      download: ({ conversationId, attachmentId }, meta) =>
        openAttachmentDownload(options, target(conversationId), attachmentId, callOptions(meta)),
      delete: ({ conversationId, attachmentId }, meta) =>
        run(conversationId, (client) =>
          client.conversations.attachments.delete(
            { conversationId, attachmentId },
            callOptions(meta)
          )
        ),
    },
    getConversations: () => conversationOperations.getConversations(),
    createConversation: (input) =>
      withAttachedProject(options.projects, input.projectId, async () =>
        ok(await conversationOperations.createConversation(input))
      ),
    deleteConversation: ({ projectId, taskId, conversationId }) =>
      conversationOperations.deleteConversation(projectId, taskId, conversationId),
    hydrateConversation: ({ projectId, taskId, conversationId, initialSize }) =>
      withAttachedProject(options.projects, projectId, async () => {
        await conversationOperations.hydrateConversation(
          projectId,
          taskId,
          conversationId,
          initialSize
        );
        return ok<void>();
      }),
    dehydrateConversation: ({ projectId, taskId, conversationId }) =>
      withAttachedProject(options.projects, projectId, async () => {
        await conversationOperations.dehydrateConversation(projectId, taskId, conversationId);
        return ok<void>();
      }),
    renameConversation: ({ conversationId, name }) =>
      conversationOperations.renameConversation(conversationId, name),
    moveClaudeAccount: async (input) => {
      const moves = options.claudeAccountMoves;
      if (!moves) {
        return err({
          type: 'unsupported' as const,
          message: 'Claude accounts are not available here',
        });
      }
      return moves.move({ ...input, reason: 'manual' });
    },
    moveCodexAccount: async (input) => {
      const moves = options.codexAccountMoves;
      if (!moves) {
        return err({
          type: 'unsupported' as const,
          message: 'ChatGPT accounts are not available here',
        });
      }
      return moves.move({ ...input, reason: 'manual' });
    },
    moveOmpAccount: async (input) => {
      const moves = options.ompAccountMoves;
      if (!moves) {
        return err({
          type: 'unsupported' as const,
          message: 'Oh My Pi accounts are not available here',
        });
      }
      return moves.move({ ...input, reason: 'manual' });
    },
    getConversationsForTask: ({ projectId, taskId }) =>
      conversationOperations.getConversationsForTask(projectId, taskId),
    getConversationsForProject: ({ projectId }) =>
      conversationOperations.getConversationsForProject(projectId),
    markConversationSeen: ({ conversationId }) =>
      conversationOperations.markConversationSeen(conversationId),
    listHostConversations: (scope) => conversationOperations.listHostConversations(scope),
    linkConversationToTask: (input) => conversationOperations.linkConversationToTask(input),
    deleteHostConversation: ({ conversationId }) =>
      conversationOperations.deleteHostConversation(conversationId),
    events: conversationWireEvents,
    acp: {
      attach: async ({ conversationId }, meta) => {
        const runtimeTarget = await target(conversationId);
        const input = runtimeTarget.acpInput;
        if (!input) throw missingAcpInputError(runtimeTarget);
        // The agent process may start here, so the account's folder is brought up to date first.
        if (runtimeTarget.claudeAccount) {
          await options.claudeAccounts?.prepare(runtimeTarget.claudeAccount);
        }
        if (runtimeTarget.codexAccount) {
          await options.codexAccounts?.prepare(runtimeTarget.codexAccount);
        }
        if (runtimeTarget.ompAccount) {
          await options.ompAccounts?.prepare(runtimeTarget.ompAccount);
        }
        // The first attach of a new session sends its initial prompt queue to the agent.
        const releaseDispatch = input.initialQueue?.length
          ? await options.localUpdates?.recordWorkStarted(
              runtimeTarget.projectId,
              runtimeTarget.taskId
            )
          : undefined;
        try {
          return await withConversationRuntime(options, Promise.resolve(runtimeTarget), (client) =>
            client.acp.attach(input, callOptions(meta))
          );
        } finally {
          releaseDispatch?.();
        }
      },
      loadHistory: async (input, meta) => {
        const runtimeTarget = await target(input.conversationId);
        return withConversationRuntime(options, Promise.resolve(runtimeTarget), async (client) => {
          const result = await client.acp.loadHistory(input, callOptions(meta));
          await persistClearedConfiguration(hooks, runtimeTarget, result, options.logger);
          return result;
        });
      },
      terminate: (input, meta) =>
        run(input.conversationId, (client) => client.acp.terminate(input, callOptions(meta))),
      sendPrompt: async (input, meta) => {
        const runtimeTarget = await target(input.conversationId);
        const releaseDispatch = await options.localUpdates?.recordWorkStarted(
          runtimeTarget.projectId,
          runtimeTarget.taskId
        );
        try {
          return await withConversationRuntime(options, Promise.resolve(runtimeTarget), (client) =>
            client.acp.sendPrompt(input, { ...callOptions(meta), timeoutMs: 0 })
          );
        } finally {
          releaseDispatch?.();
        }
      },
      editQueuedPrompt: (input, meta) =>
        run(input.conversationId, (client) =>
          client.acp.editQueuedPrompt(input, callOptions(meta))
        ),
      deleteQueuedPrompt: (input, meta) =>
        run(input.conversationId, (client) =>
          client.acp.deleteQueuedPrompt(input, callOptions(meta))
        ),
      changeQueuePromptOrder: (input, meta) =>
        run(input.conversationId, (client) =>
          client.acp.changeQueuePromptOrder(input, callOptions(meta))
        ),
      cancelTurn: (input, meta) =>
        run(input.conversationId, (client) => client.acp.cancelTurn(input, callOptions(meta))),
      setOption: async (input, meta) => {
        const runtimeTarget = await target(input.conversationId);
        return withConversationRuntime(options, Promise.resolve(runtimeTarget), async (client) => {
          const result = await client.acp.setOption(input, callOptions(meta));
          if (!result.success) return result;
          try {
            await hooks.persistAcpConfigOption(
              runtimeTarget,
              input.key === 'mode' ? 'modeId' : input.key,
              input.value
            );
            return result;
          } catch (error) {
            return input.key === 'mode'
              ? acpErr.setModeFailed(toSerializedError(error))
              : acpErr.setConfigFailed(toSerializedError(error));
          }
        });
      },
      resolvePermission: (input, meta) =>
        run(input.conversationId, (client) =>
          client.acp.resolvePermission(input, callOptions(meta))
        ),
      exportAcpTranscript: (input, meta) =>
        run(input.conversationId, (client) =>
          client.acp.exportAcpTranscript(input, callOptions(meta))
        ),
      exportRawAcpLog: (input, meta) =>
        run(input.conversationId, (client) => client.acp.exportRawAcpLog(input, callOptions(meta))),
      sessions: acpSessions,
      session: acpSession,
      terminalOutput: async ({ conversationId, terminalId }) =>
        resolveConversationRuntimeSource(options, target(conversationId), (client) =>
          client.acp.terminalOutput.handle({ terminalId }).asLiveSource()
        ),
    },
    tui: {
      start: async (input, meta) => {
        const runtimeTarget = await target(input.conversationId);
        const releaseDispatch = await options.localUpdates?.recordWorkStarted(
          runtimeTarget.projectId,
          runtimeTarget.taskId
        );
        try {
          return await withConversationRuntime(options, Promise.resolve(runtimeTarget), (client) =>
            client.tuiAgents.start(input, callOptions(meta))
          );
        } finally {
          releaseDispatch?.();
        }
      },
      resume: async (input, meta) => {
        const runtimeTarget = await target(input.conversationId);
        const releaseDispatch = await options.localUpdates?.recordWorkStarted(
          runtimeTarget.projectId,
          runtimeTarget.taskId
        );
        try {
          return await withConversationRuntime(options, Promise.resolve(runtimeTarget), (client) =>
            client.tuiAgents.resume(input, callOptions(meta))
          );
        } finally {
          releaseDispatch?.();
        }
      },
      stop: (input, meta) =>
        run(input.conversationId, (client) => client.tuiAgents.stop(input, callOptions(meta))),
      delete: (input, meta) =>
        run(input.conversationId, (client) => client.tuiAgents.delete(input, callOptions(meta))),
      kill: (input, meta) =>
        run(input.conversationId, (client) => client.tuiAgents.kill(input, callOptions(meta))),
      sendInput: (input, meta) => {
        const receivedAt = Date.now();
        return inOrder(input.conversationId, async () => {
          const startedAt = Date.now();
          const route = liveInputRoute(input.conversationId);
          if (route && !route.valid) await validateInputRoute(route);
          const runtimeTarget = route?.target ?? (await target(input.conversationId));
          const attachment = options.projects.requireAttached(runtimeTarget.projectId);
          if (!attachment.success) return attachment;
          const attached = attachment.data;
          const submitted = input.data.includes('\r');
          const resolvedAt = Date.now();
          // Only an install's hold on new work can stop this. Recording the work runs behind it.
          const delivered = submitted
            ? await options.localUpdates?.recordInputSubmitted(
                runtimeTarget.projectId,
                runtimeTarget.taskId
              )
            : undefined;
          const checkedAt = Date.now();
          try {
            return await withConversationRuntime(
              options,
              Promise.resolve(runtimeTarget),
              async (client) => {
                // A recency/title poke must not eat keys. Revalidate once when invalidated,
                // but never re-route the key or accept an identity superseded during that read.
                const currentRoute = liveInputRoute(input.conversationId);
                if (
                  (route && !inputRoutes.get(input.conversationId)?.has(route)) ||
                  (currentRoute && !sameInputTarget(currentRoute.target, runtimeTarget)) ||
                  (currentRoute && currentRoute.attached !== attached)
                ) {
                  throw new Error('Conversation input target changed before delivery');
                }
                if (currentRoute && !currentRoute.valid) {
                  await validateInputRoute(currentRoute);
                  if (
                    !currentRoute.valid ||
                    liveInputRoute(input.conversationId) !== currentRoute
                  ) {
                    throw new Error('Conversation input target changed before delivery');
                  }
                }
                const currentAttachment = options.projects.requireAttached(runtimeTarget.projectId);
                if (!currentAttachment.success || currentAttachment.data !== attached) {
                  throw new Error('Conversation input target changed before delivery');
                }
                const result = await client.tuiAgents.sendInput(input, callOptions(meta));
                if (result.success && submitted) {
                  await hooks.recordTuiInput(runtimeTarget);
                }
                return result;
              }
            );
          } finally {
            delivered?.();
            const finishedAt = Date.now();
            if (submitted && finishedAt - receivedAt >= SLOW_ENTER_MS) {
              options.logger.warn('conversations: Enter reached the agent slowly', {
                conversationId: input.conversationId,
                totalMs: finishedAt - receivedAt,
                queuedMs: startedAt - receivedAt,
                resolveMs: resolvedAt - startedAt,
                installCheckMs: checkedAt - resolvedAt,
                sendMs: finishedAt - checkedAt,
              });
            }
          }
        });
      },
      resize: (input, meta) =>
        run(input.conversationId, (client) => client.tuiAgents.resize(input, callOptions(meta))),
      output: ({ conversationId }) => inputOutput(conversationId),
      sessions: tuiSessions,
    },
  });
}

function sameInputTarget(
  left: ConversationRuntimeTarget,
  right: ConversationRuntimeTarget
): boolean {
  return (
    left.conversationId === right.conversationId &&
    left.projectId === right.projectId &&
    left.taskId === right.taskId &&
    left.conversationType === right.conversationType &&
    left.providerId === right.providerId &&
    left.workspacePath === right.workspacePath &&
    hostRefEquals(left.host, right.host)
  );
}

function createDefaultRuntimeHooks(
  options: Pick<
    CreateConversationsWireControllerOptions,
    'db' | 'logger' | 'telemetry' | 'runtimes' | 'hostIsReachable'
  >
): ConversationRuntimeHooks {
  const { db, logger, telemetry, runtimes, hostIsReachable } = options;
  return {
    async persistAcpConfigOption(target, key, value) {
      const result = await setConversationAcpConfigOption(
        { db, runtimes, hostIsReachable },
        target.conversationId,
        key,
        value
      );
      if (!result.success) {
        logger.warn('ACP runtime failed to persist selected configuration', {
          conversationId: target.conversationId,
          key,
          error: result.error,
        });
        throw new Error(result.error.message ?? result.error.type);
      }
      if (!result.data.changed || value === null) return;
      if (result.data.taskId === null || result.data.projectId === null) return;
      conversationWireEvents.emit(
        { taskId: result.data.taskId },
        {
          type: 'changed',
          conversationId: target.conversationId,
          taskId: result.data.taskId,
          projectId: result.data.projectId,
          changes: { [key]: value },
        }
      );
    },
    // Recency is a host fact now: the runtime's activity report feeds
    // `lastSessionActivityAt` and convergence caches it — only telemetry stays client-side.
    async recordTuiInput(target) {
      if (target.providerId) {
        telemetry.capture('agent_run_started', {
          provider: target.providerId,
          project_id: target.projectId,
          task_id: target.taskId,
          conversation_id: target.conversationId,
        });
      }
    },
  };
}

function missingAcpInputError(target: ConversationRuntimeTarget): Error {
  if (target.conversationType === 'acp' && !target.workspacePath) {
    return new Error(
      `Workspace for conversation '${target.conversationId}' is not provisioned yet`
    );
  }
  return new Error(`Conversation '${target.conversationId}' is not an ACP conversation`);
}

async function resolveConversationRuntimeTarget(
  conversationId: string,
  workspaceIdentity: WorkspaceIdentityResolver,
  db: AppDb,
  getProviderEnv: ((providerId: string) => Promise<Record<string, string> | undefined>) | undefined,
  sessionLaunchContexts: Pick<TaskSessionLaunchContextResolver, 'resolve'>,
  getSessionMcpServers?: SessionMcpServersResolver,
  claudeAccounts?: Pick<ClaudeAccountLaunchResolver, 'resolve'>,
  codexAccounts?: Pick<CodexAccountLaunchResolver, 'resolve'>,
  ompAccounts?: Pick<OmpAccountLaunchResolver, 'resolve'>
): Promise<ConversationRuntimeTarget> {
  const [row] = await db
    .select({
      projectId: conversations.projectId,
      taskId: conversations.taskId,
      providerId: conversations.provider,
      sessionId: conversations.providerSessionId,
      config: conversations.config,
      type: conversations.type,
      title: conversations.title,
      workspaceId: tasks.workspaceId,
    })
    .from(conversations)
    .leftJoin(
      tasks,
      and(eq(tasks.id, conversations.taskId), eq(tasks.projectId, conversations.projectId))
    )
    .where(eq(conversations.id, conversationId))
    .limit(1);
  if (!row) throw new Error(`Conversation '${conversationId}' was not found`);
  if (row.projectId === null || row.taskId === null) {
    // Sessions run inside task surfaces; unlinked mirror rows have no runtime target.
    throw new Error(`Conversation '${conversationId}' has no task link`);
  }

  const identity = row.workspaceId ? await workspaceIdentity.resolve(row.workspaceId) : null;
  const acpConfig = row.config?.type === 'acp' ? row.config : undefined;
  const initialQueue =
    row.sessionId === null
      ? acpConfig?.initialQueue?.length
        ? acpConfig.initialQueue
        : acpConfig?.initialPrompt?.trim()
          ? [{ text: acpConfig.initialPrompt }]
          : undefined
      : undefined;
  const workspacePath = identity?.path;
  // Resolve the ACP agent environment in main from provider and project/task settings. The
  // renderer supplies only a conversation id and cannot inject spawn variables.
  const [providerEnv, launchContext] = await Promise.all([
    row.providerId && getProviderEnv ? getProviderEnv(row.providerId) : undefined,
    row.type === 'acp' && workspacePath
      ? sessionLaunchContexts.resolve({
          projectId: row.projectId,
          taskId: row.taskId,
          ...(row.workspaceId ? { workspaceId: row.workspaceId } : {}),
        })
      : undefined,
  ]);
  if (launchContext && !launchContext.success) {
    throw new Error(`Could not resolve task session launch context: ${launchContext.error.type}`);
  }
  // An extra account's folder is on this computer, so only local sessions can use one.
  const localAcp = row.type === 'acp' && identity !== null && isLocalHostRef(identity.host);
  const usesClaudeAccounts =
    localAcp && row.providerId === CLAUDE_ACCOUNTS_PROVIDER_ID && claudeAccounts !== undefined;
  const claudeAccount = usesClaudeAccounts
    ? ((await claudeAccounts.resolve(acpConfig?.claudeAccountId)) ?? undefined)
    : undefined;
  const codexAccount =
    localAcp && row.providerId === CODEX_ACCOUNTS_PROVIDER_ID && codexAccounts
      ? ((await codexAccounts.resolve(acpConfig?.codexAccountId)) ?? undefined)
      : undefined;
  const ompAccount =
    localAcp && row.providerId === OMP_ACCOUNTS_PROVIDER_ID && ompAccounts
      ? ((await ompAccounts.resolve(acpConfig?.ompAccountId)) ?? undefined)
      : undefined;
  const sessionEnv = {
    ...(providerEnv ?? {}),
    ...(launchContext?.success ? launchContext.data.env : {}),
  };
  // Primary account: the environment is left as it was, except that a Claude conversation recorded
  // on it may have started on another account (see `claudeConversationEnv`). `unsetEnv` keeps the
  // user's inherited API keys away from the agent process (the ACP spawn removes them from the
  // allowlisted environment it builds).
  const accountEnv = usesClaudeAccounts
    ? (claudeConversationEnv(sessionEnv, acpConfig?.claudeAccountId, claudeAccount ?? null) ??
      undefined)
    : codexAccount
      ? applyCodexAccountEnv(sessionEnv, codexAccount)
      : ompAccount
        ? applyOmpAccountEnv(sessionEnv, ompAccount, process.env[OMP_CONFIG_FILES_ENV])
        : undefined;
  const processEnv = accountEnv?.env ?? sessionEnv;
  // Loopback servers only reach agents on this machine.
  const extraMcpServers =
    row.type === 'acp' &&
    workspacePath &&
    row.workspaceId &&
    identity &&
    isLocalHostRef(identity.host) &&
    getSessionMcpServers
      ? await getSessionMcpServers({
          conversationId,
          projectId: row.projectId,
          workspaceId: row.workspaceId,
          taskId: row.taskId,
          title: row.title,
        }).catch(() => [])
      : [];
  const acpInput =
    row.type === 'acp' && workspacePath && row.providerId
      ? {
          conversationId,
          providerId: row.providerId,
          cwd: workspacePath,
          sessionId: row.sessionId,
          model: acpConfig?.model ?? null,
          modeId: acpConfig?.modeId ?? null,
          effort: acpConfig?.effort ?? null,
          collaborationMode: acpConfig?.collaborationMode ?? null,
          ...(initialQueue && { initialQueue }),
          ...(Object.keys(processEnv).length > 0 ? { env: processEnv } : {}),
          ...(accountEnv ? { unsetEnv: accountEnv.unsetEnv } : {}),
          ...(extraMcpServers.length > 0 ? { extraMcpServers } : {}),
        }
      : undefined;

  return {
    conversationId,
    projectId: row.projectId,
    taskId: row.taskId,
    conversationType: row.type === 'acp' ? 'acp' : 'pty',
    providerId: row.providerId,
    sessionId: row.sessionId,
    model: acpConfig?.model ?? null,
    modeId: acpConfig?.modeId ?? null,
    effort: acpConfig?.effort ?? null,
    collaborationMode: acpConfig?.collaborationMode ?? null,
    workspacePath,
    host: identity?.host ?? LOCAL_HOST_REF,
    acpInput,
    ...(claudeAccount ? { claudeAccount } : {}),
    ...(codexAccount ? { codexAccount } : {}),
    ...(ompAccount ? { ompAccount } : {}),
  };
}

async function withConversationRuntime<T, E>(
  options: Pick<CreateConversationsWireControllerOptions, 'projects' | 'runtimes'>,
  targetPromise: Promise<ConversationRuntimeTarget>,
  work: (
    client: ConversationsHostRuntimesClient,
    target: ConversationRuntimeTarget
  ) => Promise<Result<T, E>>
): Promise<Result<T, E | RuntimeResolveError | ProjectAttachmentError>> {
  const target = await targetPromise;
  return withAttachedProject(options.projects, target.projectId, async () => {
    const result = await options.runtimes.client(target.host);
    if (!result.success) return err(result.error);
    return await work(result.data, target);
  });
}

function callOptions(meta: CallMeta): { signal?: AbortSignal; requireConnected?: boolean } {
  return {
    ...(meta.signal ? { signal: meta.signal } : {}),
    ...(meta.requireConnected !== undefined ? { requireConnected: meta.requireConnected } : {}),
  };
}

async function persistClearedConfiguration(
  hooks: ConversationRuntimeHooks,
  target: ConversationRuntimeTarget,
  result: Result<
    {
      clearedConfiguration?: Array<'model' | 'modeId' | 'effort' | 'collaborationMode'>;
    },
    unknown
  >,
  logger: Logger
): Promise<void> {
  if (!result.success) return;
  for (const key of result.data.clearedConfiguration ?? []) {
    try {
      await hooks.persistAcpConfigOption(target, key, null);
    } catch (error) {
      logger.warn('ACP runtime failed to clear unsupported stored configuration', {
        conversationId: target.conversationId,
        key,
        error: String(error),
      });
    }
  }
}

async function resolveConversationRuntimeSource(
  options: Pick<CreateConversationsWireControllerOptions, 'projects' | 'runtimes'>,
  targetPromise: Promise<ConversationRuntimeTarget>,
  source: (client: ConversationsHostRuntimesClient) => LiveSource
): Promise<LiveSource> {
  const target = await targetPromise;
  return resolveProjectRuntimeSource(
    options,
    target.projectId,
    Promise.resolve(target.host),
    source
  );
}

async function resolveProjectRuntimeSource(
  options: Pick<CreateConversationsWireControllerOptions, 'projects' | 'runtimes'>,
  projectId: string,
  hostPromise: Promise<HostRef>,
  source: (client: ConversationsHostRuntimesClient) => LiveSource
): Promise<LiveSource> {
  requireAttachedProjectOrThrow(options.projects, projectId);
  return resolveRuntimeSource(options.runtimes, hostPromise, source);
}

async function resolveRuntimeSource(
  runtimes: ConversationsRuntimeBroker,
  hostPromise: Promise<HostRef>,
  source: (client: ConversationsHostRuntimesClient) => LiveSource
): Promise<LiveSource> {
  const result = await runtimes.client(await hostPromise);
  if (!result.success) throwConversationsRuntimeResolveError(result.error);
  return source(result.data);
}

async function openAttachmentDownload(
  options: Pick<CreateConversationsWireControllerOptions, 'projects' | 'runtimes'>,
  targetPromise: Promise<ConversationRuntimeTarget>,
  attachmentId: string,
  call: { signal?: AbortSignal }
) {
  const target = await targetPromise;
  return withAttachedProject(options.projects, target.projectId, async () => {
    const runtime = await options.runtimes.client(target.host);
    if (!runtime.success) return err(runtime.error);
    const result = await runtime.data.conversations.attachments.download(
      { conversationId: target.conversationId, attachmentId },
      call
    );
    if (!result.success) return result;
    return {
      success: true as const,
      data: { meta: result.data.meta, source: result.data.chunks() },
    };
  });
}
