import nodeFs from 'node:fs/promises';
import { homedir } from 'node:os';
import { hostRefFromParts, isLocalHostRef } from '@emdash/core/primitives/host/api';
import { eq } from 'drizzle-orm';
import { providerTokenRegistry } from '@core/features/account/api/node/provider-token-registry';
import type { EmdashAccountService } from '@core/features/account/node/services/emdash-account-service';
import { CODEX_ACCOUNTS_PROVIDER_ID } from '@core/features/claude-accounts/api/node/codex-launch';
import { primaryClaudeDir } from '@core/features/claude-accounts/node/account-folder';
import { wrappedUpLimitLine } from '@core/features/claude-accounts/node/claude-transcript-limit';
import {
  diagnoseCodexConversation,
  type DiagnosedConversation,
} from '@core/features/claude-accounts/node/codex/codex-diagnostics';
import { codexAccountsEvents } from '@core/features/claude-accounts/node/codex/codex-event-host';
import { readCodexLogLines } from '@core/features/claude-accounts/node/codex/codex-log-reader';
import { createCodexLimitLine } from '@core/features/claude-accounts/node/codex/codex-usage-limit';
import { claudeAccountsEvents } from '@core/features/claude-accounts/node/event-host';
import { createClaudeLimitSwitchService } from '@core/features/claude-accounts/node/limit-switch-service';
import {
  diagnoseOmpConversation,
  type DiagnosedOmpConversation,
} from '@core/features/claude-accounts/node/omp/omp-diagnostics';
import { ompAccountsEvents } from '@core/features/claude-accounts/node/omp/omp-event-host';
import {
  createOmpLimitWatch,
  createOmpSessionLimitCheck,
} from '@core/features/claude-accounts/node/omp/omp-limit-watch';
import {
  findOmpSessionFile,
  ompHookInstalled,
  readOmpSessionTail,
  resolveOmpAgentDir,
} from '@core/features/claude-accounts/node/omp/omp-session-reader';
import { conversationRegistryTable } from '@core/features/conversations/api/node/registry';
import type {
  ClaudeAccountMover,
  CodexAccountMover,
  OmpAccountMover,
} from '@core/features/conversations/node/claude-account-move';
import {
  createClaudeAccountMoveRuntime,
  createClaudeConversationSignals,
  createCodexAccountMoveRuntime,
  createOmpAccountMoveRuntime,
} from '@core/features/conversations/node/claude-account-move-runtime';
import { createConversationRuntimeTargetResolver } from '@core/features/conversations/node/wire-controller';
import { GitHubAuthServerAdapter } from '@core/features/github/node/accounts/github-auth-server-adapter';
import { getIntegrationConnectionService } from '@core/features/integrations/node/integration-connection-service';
import { createLocalUpdateService } from '@core/features/local-updates/node/local-update-service';
import { provisionWorkspaceErrorToWorkspaceError } from '@core/features/workspaces/node/wire-controller';
import type { DesktopControllerContext } from '@core/manifests/node/controllers';
import { agentStatusService } from '@main/core/agent-status/agent-status-service';
import { appOperations } from '@main/core/app/controller';
import { terminalFileSources } from '@main/core/app/persist-terminal-attachment';
import {
  createDependencyManagerResolver,
  ensureAgentDependenciesProbed,
} from '@main/core/dependencies/dependency-managers';
import { getTerminalColorEnv } from '@main/core/terminal-shell/color-env';
import { withCompensation } from '@main/core/utils/compensation';
import { legacyPortOperations } from '@main/db/legacy-port/controller';
import type { DesktopRuntimes } from '@main/gateway/desktop-runtimes';
import { resolveAgentSessionMcpServers } from '@main/host/agent-requests/agent-session-mcp';
import { setBrowserCorsRelaxationSettings } from '@main/host/browser/browser-profile-session';
import { browserWebContentsRegistry } from '@main/host/browser/browser-webcontents-registry';
import { browserOperations } from '@main/host/browser/controller';
import { createChorusHostServices } from '@main/host/chorus-host';
import { createDevPerfOperations } from '@main/host/dev-perf/controller-operations';
import { writeRendererLogEntry } from '@main/host/file-logger';
import { remoteAccessService } from '@main/host/remote-access/remote-access-service';
import { getActiveSessionSummary } from '@main/host/sessions/active-session-summary';
import { setTrayVisible } from '@main/host/tray';
import { updateOperations } from '@main/host/updates/controller-operations';
import { applyNativeTheme } from '@main/host/window';
import { log } from '@main/lib/logger';
import { telemetryService } from '@main/lib/telemetry';
import { appScope } from '../core/app-scope';
import type { DatabaseBundle } from './phases/database';
import type { ServicesBundle } from './phases/services';

export function wireAccountTelemetry(accountService: EmdashAccountService): void {
  accountService.on('accountChanged', (username, userId, email) => {
    void telemetryService.identify(username, userId, email);
  });
  accountService.on('accountCleared', () => {
    telemetryService.clearIdentity();
  });
}

export function registerProviderTokenHandlers(): void {
  const githubAuthServerAdapter = new GitHubAuthServerAdapter(getIntegrationConnectionService());
  providerTokenRegistry.register('github', (payload) =>
    githubAuthServerAdapter.storeOAuthToken(payload)
  );
}

export type DesktopControllerOptions = Omit<
  DesktopControllerContext,
  'hosts' | 'runtimes' | 'scope' | 'ssh'
>;

export function createDesktopWireOptions(
  database: DatabaseBundle,
  services: ServicesBundle,
  runtimes: DesktopRuntimes
): DesktopControllerOptions {
  const taskService = services.taskService;
  const github = services.github;
  const chorus = createChorusHostServices();
  const localUpdates = createLocalUpdateService(database.db, chorus, {
    getActiveSessionSummary: () =>
      getActiveSessionSummary(runtimes.broker, services.hostAttachments.attachedHosts()),
  });
  const getDependencyManager = createDependencyManagerResolver(runtimes.clients.hostDependencies);
  const claudeAccountMoves = createClaudeAccountSwitching(
    database,
    services,
    runtimes,
    localUpdates
  );
  const codexAccountMoves = createCodexAccountSwitching(database, services, runtimes, localUpdates);
  const ompAccountMoves = createOmpAccountSwitching(database, services, runtimes, localUpdates);
  return {
    terminalFileSources,
    accountService: services.account,
    agentDependencies: {
      ensureAgentDependenciesProbed,
      getDependencyManager,
    },
    appSettings: database.appSettings,
    automations: services.automations,
    chorus,
    claudeAccounts: services.claudeAccounts,
    claudeUsage: services.claudeUsage,
    claudeAccountMoves,
    codexAccounts: services.codexAccounts,
    codexUsage: services.codexUsage,
    codexAccountMoves,
    codexDiagnostics: createCodexDiagnostics(database, services),
    ompAccounts: services.ompAccounts,
    ompUsage: services.ompUsage,
    ompAccountMoves,
    ompDiagnostics: createOmpDiagnostics(database, services),
    ompAgentDir: () => ompAgentDir(services),
    localUpdates,
    browserOperations,
    sessionMcpServers: resolveAgentSessionMcpServers,
    compensation: withCompensation,
    db: database.db,
    devPerfOperations: createDevPerfOperations(runtimes),
    editorBuffer: database.editorBuffer,
    github: {
      cliAccountImporter: github.cliImport,
      deviceFlowService: github.deviceFlow,
      repositoryService: github.repositories,
    },
    gitCredentials: services.gitCredentials,
    hostAvailability: runtimes.hostAvailability,
    hostOperations: {
      openExternal: ({ url }) => appOperations.openExternal(url),
      openPath: ({ ref }) => appOperations.openPath(ref),
      showWorkspaceItemInFolder: (input) => appOperations.showWorkspaceItemInFolder(input),
      clipboardWriteText: ({ text }) => appOperations.clipboardWriteText(text),
      persistDroppedBlob: (input) => appOperations.persistDroppedBlob(input),
      persistClipboardImage: () => appOperations.persistClipboardImage(),
      showTerminalContextMenu: (input) => appOperations.showTerminalContextMenu(input),
      setMenuKeybindings: (input) => appOperations.setMenuKeybindings(input),
      quit: () => appOperations.quit(),
      resolveQuitConfirmation: (input) => appOperations.resolveQuitConfirmation(input),
      ackShutdownFlush: () => appOperations.ackShutdownFlush(),
      shutdownReady: () => appOperations.shutdownReady(),
      openIn: (input) => appOperations.openIn(input),
      checkInstalledApps: () => appOperations.checkInstalledApps(),
      listInstalledFonts: (input) => appOperations.listInstalledFonts(input),
      openSelectDirectoryDialog: (input) => appOperations.openSelectDirectoryDialog(input),
      openSelectAudioFileDialog: (input) => appOperations.openSelectAudioFileDialog(input),
      saveTextFile: (input) => appOperations.saveTextFile(input),
      saveFileToDownloads: (input) => appOperations.saveFileToDownloads(input),
      showDownloadedItem: (input) => appOperations.showDownloadedItem(input),
      readAudioFileDataUrl: ({ filePath }) => appOperations.readAudioFileDataUrl(filePath),
      minimizeWindow: () => appOperations.minimizeWindow(),
      toggleMaximizeWindow: () => appOperations.toggleMaximizeWindow(),
      closeWindow: () => appOperations.closeWindow(),
      isWindowMaximized: () => appOperations.isWindowMaximized(),
      getAppVersion: () => appOperations.getAppVersion(),
      getElectronVersion: () => appOperations.getElectronVersion(),
      getPlatform: () => appOperations.getPlatform(),
      getPlatformDisplayName: () => appOperations.getPlatformDisplayName(),
      getDiagnosticLogAttachment: () => appOperations.getDiagnosticLogAttachment(),
      submitFeedback: (input) => appOperations.submitFeedback(input),
    },
    hostIsReachable: services.hostIsReachable,
    issueProviders: services.issueProviders,
    legacyPortOperations,
    logger: log,
    loggingOperations: {
      writeRendererLog: (input) => writeRendererLogEntry(input),
    },
    notifications: services.notifications,
    previewServerAccess: services.previewServerAccess,
    projectDeletion: services.projectDeletion,
    promptLibrary: services.promptLibrary,
    projects: services.projects,
    projectSettings: services.projectSettings,
    providerSettings: services.providerSettings,
    reconcileSweep: services.reconcileSweep,
    remoteAccessOperations: remoteAccessService.operations,
    search: services.search,
    sessionLaunchContexts: services.sessionLaunchContexts,
    runtimeClients: {
      getMementosRuntimeClient: async () => runtimes.clients.mementos,
      getPullRequestsRuntimeClient: async () => runtimes.clients.pullRequests,
    },
    settingsRuntime: {
      setKeyboardSettings: (settings) => browserWebContentsRegistry.setKeyboardSettings(settings),
      setBrowserSettings: setBrowserCorsRelaxationSettings,
      setTheme: applyNativeTheme,
      setTrayVisible,
    },
    telemetry: telemetryService,
    taskService,
    taskSessions: services.taskSessions,
    terminalShell: {
      getColorEnv: getTerminalColorEnv,
    },
    updateOperations,
    workspaceIdentity: database.workspaceIdentity,
    workspacePlacement: services.workspacePlacement,
    workspaces: {
      async provisionTask(taskId, signal) {
        const result = await taskService.provisionWorkspace(taskId, signal);
        return result.success
          ? result
          : { success: false, error: provisionWorkspaceErrorToWorkspaceError(result.error) };
      },
      reprovisionWorkspace: (workspaceId, options) =>
        taskService.reprovisionWorkspace(workspaceId, options),
    },
  };
}

/**
 * Moving Claude conversations between accounts: the mover behind `conversations.moveClaudeAccount`
 * and the service that moves a conversation by itself when its account hits a usage limit. Both
 * share one mover, so moves of one conversation never overlap.
 */
function createClaudeAccountSwitching(
  database: DatabaseBundle,
  services: ServicesBundle,
  runtimes: DesktopRuntimes,
  localUpdates: ReturnType<typeof createLocalUpdateService>
): ClaudeAccountMover {
  const { claudeAccounts, providerSettings } = services;
  const accounts = {
    list: () => claudeAccounts.list(),
    resolveAccountId: (explicit?: string) => claudeAccounts.resolveAccountId(explicit),
    // Cached answers (a minute) are enough here: the switch has just forced a refresh.
    hasFreshUsage: async (accountId: string) =>
      (await services.claudeUsage.usage({ accountId }))[0]?.status === 'fresh',
    resolve: (accountId: string | undefined) => claudeAccounts.resolve(accountId),
    prepare: (launch: Parameters<typeof claudeAccounts.prepare>[0]) =>
      claudeAccounts.prepare(launch),
  };
  const mover = createClaudeAccountMoveRuntime({
    db: database.db,
    runtimes: runtimes.broker,
    hostIsReachable: services.hostIsReachable,
    projects: services.projects,
    taskSessions: services.taskSessions,
    // The same launch the conversations controller builds, so a moved session starts as any other.
    resolveTarget: createConversationRuntimeTargetResolver({
      db: database.db,
      workspaceIdentity: database.workspaceIdentity,
      getProviderEnv: async (providerId) => (await providerSettings.getItem(providerId))?.env,
      sessionLaunchContexts: services.sessionLaunchContexts,
      getSessionMcpServers: resolveAgentSessionMcpServers,
      claudeAccounts: accounts,
    }),
    claudeAccounts: accounts,
    getProviderConfig: (providerId) => providerSettings.getItem(providerId),
    recordWorkStarted: localUpdates.recordWorkStarted,
    recordInputSubmitted: localUpdates.recordInputSubmitted,
    onMoved: (moved) =>
      claudeAccountsEvents.emit(undefined, { type: 'conversation-moved', ...moved }),
    logger: log,
  });
  const signals = createClaudeConversationSignals(runtimes.broker);
  const limitSwitch = createClaudeLimitSwitchService({
    enabled: () => claudeAccounts.autoSwitchOnLimit(),
    accounts: () => claudeAccounts.list(),
    usage: (input) => services.claudeUsage.usage(input),
    describe: (conversationId) => mover.describe(conversationId),
    terminalTail: (conversationId) => signals.terminalTail(conversationId).catch(() => null),
    lastChatReply: (conversationId) => signals.lastChatReply(conversationId).catch(() => null),
    wrappedUpLimitLine: async (conversationId) => {
      try {
        const sessionId = (await describeConversationRow(database, conversationId))?.sessionId;
        return sessionId ? await wrappedUpLimitLine(sessionId, primaryClaudeDir(homedir())) : null;
      } catch {
        return null;
      }
    },
    move: (input) => mover.move(input),
    emit: (event) => claudeAccountsEvents.emit(undefined, event),
    logger: log,
    now: () => Date.now(),
  });
  const unsubscribe = agentStatusService.on('agent:event', (event) =>
    limitSwitch.handleAgentEvent(event)
  );
  appScope.add(() => {
    unsubscribe();
    limitSwitch.dispose();
  });
  return mover;
}

/**
 * The ChatGPT (Codex) counterpart of {@link createClaudeAccountSwitching}: the mover behind
 * `conversations.moveCodexAccount` and a second limit-switch instance, fed the same agent events,
 * that handles only Codex conversations and reads Codex's own limit signals.
 */
function createCodexAccountSwitching(
  database: DatabaseBundle,
  services: ServicesBundle,
  runtimes: DesktopRuntimes,
  localUpdates: ReturnType<typeof createLocalUpdateService>
): CodexAccountMover {
  const { codexAccounts, providerSettings } = services;
  const accounts = {
    list: () => codexAccounts.list(),
    resolveAccountId: (explicit?: string) => codexAccounts.resolveAccountId(explicit),
    // Cached answers (a minute) are enough here: the switch has just forced a refresh.
    hasFreshUsage: async (accountId: string) =>
      (await services.codexUsage.usage({ accountId }))[0]?.status === 'fresh',
    resolve: (accountId: string | undefined) => codexAccounts.resolve(accountId),
    prepare: (launch: Parameters<typeof codexAccounts.prepare>[0]) => codexAccounts.prepare(launch),
  };
  const mover = createCodexAccountMoveRuntime({
    db: database.db,
    runtimes: runtimes.broker,
    hostIsReachable: services.hostIsReachable,
    projects: services.projects,
    taskSessions: services.taskSessions,
    // The same launch the conversations controller builds, so a moved session starts as any other.
    resolveTarget: createConversationRuntimeTargetResolver({
      db: database.db,
      workspaceIdentity: database.workspaceIdentity,
      getProviderEnv: async (providerId) => (await providerSettings.getItem(providerId))?.env,
      sessionLaunchContexts: services.sessionLaunchContexts,
      getSessionMcpServers: resolveAgentSessionMcpServers,
      codexAccounts: accounts,
    }),
    codexAccounts: accounts,
    getProviderConfig: (providerId) => providerSettings.getItem(providerId),
    recordWorkStarted: localUpdates.recordWorkStarted,
    recordInputSubmitted: localUpdates.recordInputSubmitted,
    onMoved: (moved) =>
      codexAccountsEvents.emit(undefined, { type: 'conversation-moved', ...moved }),
    logger: log,
  });
  const signals = createClaudeConversationSignals(runtimes.broker);
  const terminalTail = (conversationId: string) =>
    signals.terminalTail(conversationId).catch(() => null);
  const lastChatReply = (conversationId: string) =>
    signals.lastChatReply(conversationId).catch(() => null);
  const limitSwitch = createClaudeLimitSwitchService({
    enabled: () => codexAccounts.autoSwitchOnLimit(),
    accounts: () => codexAccounts.list(),
    usage: (input) => services.codexUsage.usage(input),
    describe: (conversationId) => mover.describe(conversationId),
    terminalTail,
    lastChatReply,
    move: (input) => mover.move(input),
    emit: (event) => codexAccountsEvents.emit(undefined, event),
    logger: log,
    now: () => Date.now(),
    providerId: CODEX_ACCOUNTS_PROVIDER_ID,
    limitLine: createCodexLimitLine({
      sessionsHome: services.codexPrimaryHome,
      threadId: async (conversationId) =>
        (await describeCodexConversation(database, conversationId))?.sessionId ?? null,
      terminalTail,
      lastChatReply,
    }),
  });
  const unsubscribe = agentStatusService.on('agent:event', (event) =>
    limitSwitch.handleAgentEvent(event)
  );
  appScope.add(() => {
    unsubscribe();
    limitSwitch.dispose();
  });
  return mover;
}

/**
 * Oh My Pi's counterpart of {@link createCodexAccountSwitching}: the mover behind
 * `conversations.moveOmpAccount`, and a limit watch instead of a limit switch. omp moves to another
 * signed-in account by itself when one reaches its limit, so Maestro only reports when every
 * account was at its limit (the same `limit-unhandled` notice as Claude and Codex).
 */
function createOmpAccountSwitching(
  database: DatabaseBundle,
  services: ServicesBundle,
  runtimes: DesktopRuntimes,
  localUpdates: ReturnType<typeof createLocalUpdateService>
): OmpAccountMover {
  const { ompAccounts, providerSettings } = services;
  const accounts = {
    list: () => ompAccounts.list(),
    resolveAccountId: (explicit?: string) => ompAccounts.resolveAccountId(explicit),
    hasFreshUsage: async (accountId: string) =>
      (await services.ompUsage.usage({ accountId }))[0]?.status === 'fresh',
    resolve: (accountId: string | undefined) => ompAccounts.resolve(accountId),
    prepare: (launch: Parameters<typeof ompAccounts.prepare>[0]) => ompAccounts.prepare(launch),
  };
  const mover = createOmpAccountMoveRuntime({
    db: database.db,
    runtimes: runtimes.broker,
    hostIsReachable: services.hostIsReachable,
    projects: services.projects,
    taskSessions: services.taskSessions,
    // The same launch the conversations controller builds, so a moved session starts as any other.
    resolveTarget: createConversationRuntimeTargetResolver({
      db: database.db,
      workspaceIdentity: database.workspaceIdentity,
      getProviderEnv: async (providerId) => (await providerSettings.getItem(providerId))?.env,
      sessionLaunchContexts: services.sessionLaunchContexts,
      getSessionMcpServers: resolveAgentSessionMcpServers,
      ompAccounts: accounts,
    }),
    ompAccounts: accounts,
    getProviderConfig: (providerId) => providerSettings.getItem(providerId),
    recordWorkStarted: localUpdates.recordWorkStarted,
    recordInputSubmitted: localUpdates.recordInputSubmitted,
    onMoved: (moved) => ompAccountsEvents.emit(undefined, { type: 'conversation-moved', ...moved }),
    logger: log,
  });
  const limitWatch = createOmpLimitWatch({
    // The mover answers only for local, task-linked omp conversations; the index adds the session.
    describe: async (conversationId) => {
      const movable = await mover.describe(conversationId);
      if (!movable) return null;
      const row = await describeOmpConversation(database, conversationId);
      return {
        conversationId,
        projectId: movable.projectId,
        taskId: movable.taskId,
        accountId: movable.accountId,
        sessionId: row?.sessionId ?? null,
        local: row?.local ?? false,
      };
    },
    limitReached: createOmpSessionLimitCheck({ agentDir: () => ompAgentDir(services) }),
    emit: (event) => ompAccountsEvents.emit(undefined, event),
    logger: log,
    now: () => Date.now(),
  });
  const unsubscribe = agentStatusService.on('agent:event', (event) =>
    limitWatch.handleAgentEvent(event)
  );
  appScope.add(() => {
    unsubscribe();
    limitWatch.dispose();
  });
  return mover;
}

/** Oh My Pi's agent directory, from the environment its CLI runs with. */
async function ompAgentDir(services: ServicesBundle): Promise<string> {
  return resolveOmpAgentDir(await services.ompCli.env(), homedir());
}

/** `ompAccounts.diagnose`: the diagnostics ports against the real accounts, CLI and files. */
function createOmpDiagnostics(
  database: DatabaseBundle,
  services: ServicesBundle
): DesktopControllerOptions['ompDiagnostics'] {
  const { ompAccounts, ompUsage } = services;
  return (input) =>
    diagnoseOmpConversation(input, {
      describeConversation: (conversationId) => describeOmpConversation(database, conversationId),
      accounts: {
        list: () => ompAccounts.list(),
        resolveAccountId: (explicit) => ompAccounts.resolveAccountId(explicit),
        discoveredAccounts: () => ompAccounts.discoveredAccounts(),
        overlayStatus: (accountId) => ompAccounts.overlayStatus(accountId),
      },
      usage: async (accountId) => (await ompUsage.usage({ accountId }))[0] ?? null,
      cliVersion: () => ompAccounts.cliVersion(),
      sessions: {
        agentDir: () => ompAgentDir(services),
        find: (agentDir, providerSessionId) => findOmpSessionFile(agentDir, providerSessionId),
        readTail: (file) => readOmpSessionTail(file),
        hookInstalled: (agentDir) => ompHookInstalled(agentDir),
      },
    });
}

/** A conversation's provider, preferred omp account, session and host, from the index. */
async function describeOmpConversation(
  database: DatabaseBundle,
  conversationId: string
): Promise<DiagnosedOmpConversation | null> {
  const described = await describeConversationRow(database, conversationId);
  if (!described) return null;
  const { config, ...rest } = described;
  return { ...rest, ...(config?.ompAccountId ? { accountId: config.ompAccountId } : {}) };
}

/** `codexAccounts.diagnose`: the diagnostics ports against the real accounts, CLI and files. */
function createCodexDiagnostics(
  database: DatabaseBundle,
  services: ServicesBundle
): DesktopControllerOptions['codexDiagnostics'] {
  const { codexAccounts, codexUsage, codexCli } = services;
  return (input) =>
    diagnoseCodexConversation(input, {
      describeConversation: (conversationId) => describeCodexConversation(database, conversationId),
      accounts: {
        list: () => codexAccounts.list(),
        resolveAccountId: (explicit) => codexAccounts.resolveAccountId(explicit),
        readIdentity: (accountId) => codexAccounts.readIdentity(accountId),
        sqliteHome: () => codexAccounts.sqliteHome(),
        signInFolders: () => codexAccounts.signInFolders(),
      },
      primaryHome: services.codexPrimaryHome,
      usage: async (accountId) => (await codexUsage.usage({ accountId }))[0] ?? null,
      cliVersion: async () => {
        const result = await codexCli.run(['--version'], null);
        const version = result.stdout.trim();
        return result.exitCode === 0 && version ? version : null;
      },
      fs: nodeFs,
      readLogs: async (sqliteHome, threadId, limit) =>
        readCodexLogLines(sqliteHome, threadId, limit),
    });
}

/** A conversation's provider, recorded ChatGPT account, Codex thread id and host, from the index. */
async function describeCodexConversation(
  database: DatabaseBundle,
  conversationId: string
): Promise<DiagnosedConversation | null> {
  const described = await describeConversationRow(database, conversationId);
  if (!described) return null;
  const { config, ...rest } = described;
  return { ...rest, ...(config?.codexAccountId ? { accountId: config.codexAccountId } : {}) };
}

/** A conversation's provider, config, provider session id and whether it is local. */
async function describeConversationRow(database: DatabaseBundle, conversationId: string) {
  const conversations = conversationRegistryTable;
  const [row] = await database.db
    .select({
      provider: conversations.provider,
      config: conversations.config,
      sessionId: conversations.providerSessionId,
      location: conversations.location,
      sshConnectionId: conversations.sshConnectionId,
    })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);
  if (!row) return null;
  let local = false;
  try {
    local = isLocalHostRef(hostRefFromParts(row.location, row.sshConnectionId));
  } catch {
    // A row without a usable location is not a local conversation.
  }
  return { providerId: row.provider ?? '', config: row.config, sessionId: row.sessionId, local };
}
