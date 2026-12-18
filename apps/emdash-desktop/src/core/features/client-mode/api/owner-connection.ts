import { WireError, type Connection, type Controller } from '@emdash/wire/rpc';
import { isHostServedPath } from '@core/manifests/shared/client-mode-routing';

// Only idempotent queries can wait for a new physical link. In particular, do not infer safety
// from an operation's data, the presence of a mutation id or whether a renderer supplied options.
// Live snapshots and subscriptions use their own Wire methods and recover independently.
const READS = new Set([
  'desktop.account.getSession',
  'desktop.agents.get',
  'desktop.agents.getDefaultSettings',
  'desktop.agents.getSettings',
  'desktop.agents.list',
  'desktop.agents.listMetadata',
  'desktop.agents.listAgentInstallationStatus',
  'desktop.appSettings.get',
  'desktop.appSettings.getAll',
  'desktop.appSettings.getWithMeta',
  'desktop.automations.list',
  'desktop.automations.getRun',
  'desktop.automations.getRunOverview',
  'desktop.automations.getTargetAvailability',
  'desktop.automations.listChangedRuns',
  'desktop.automations.listRuns',
  'desktop.catalog.getMcpCatalog',
  'desktop.catalog.getSkillsCatalog',
  'desktop.catalog.getSkillContent',
  'desktop.claudeAccounts.list',
  'desktop.codexAccounts.list',
  'desktop.ompAccounts.list',
  'desktop.conductor.getStatus',
  'desktop.conductor.getSystemChecks',
  'desktop.conductor.listChatThreads',
  'desktop.conductor.listTaskThreads',
  'desktop.conductor.readChatThread',
  'desktop.conductor.readTaskThread',
  'desktop.conductor.readLog',
  'desktop.conductor.readTrace',
  'desktop.conversations.getConversations',
  'desktop.conversations.getConversationsForProject',
  'desktop.conversations.getConversationsForTask',
  'desktop.conversations.listHostConversations',
  'desktop.conversations.acp.loadHistory',
  'desktop.editor.listBuffers',
  'desktop.editor.checkFile',
  'desktop.files.fs.exists',
  'desktop.files.fs.realPath',
  'desktop.files.fs.readText',
  'desktop.files.fs.readBytes',
  'desktop.github.getOwners',
  'desktop.github.getRepositories',
  'desktop.host.getPlatform',
  'desktop.integrations.listAccounts',
  'desktop.integrations.listProviders',
  'desktop.issues.getIssueContext',
  'desktop.issues.listIssues',
  'desktop.issues.searchIssues',
  'desktop.legacyPort.checkStatus',
  'desktop.legacyPort.getPreview',
  'desktop.machines.getMachines',
  'desktop.machines.getMachineUsage',
  'desktop.machines.getMachineMetrics',
  'desktop.machines.getWslMirrors',
  'desktop.markdownViewer.read',
  'desktop.markdownViewer.readImage',
  'desktop.markdownViewer.resolve',
  'desktop.mcp.listForAgent',
  'desktop.mediaGen.getReview',
  'desktop.mediaGen.getStatus',
  'desktop.mediaGen.listModels',
  'desktop.mediaGen.listReviews',
  'desktop.mediaGen.readAsset',
  'desktop.previewServers.listForWorkspace',
  'desktop.projectSettings.getSettings',
  'desktop.projects.getDefaultRepositoriesRoot',
  'desktop.projects.getHostHomeDir',
  'desktop.projects.getProjectSettingsPage',
  'desktop.promptLibrary.get',
  'desktop.pullRequests.getFilterOptions',
  'desktop.pullRequests.getPullRequestByUrl',
  'desktop.pullRequests.getPullRequestFiles',
  'desktop.pullRequests.getPullRequestsForBranch',
  'desktop.pullRequests.getPullRequestsForHead',
  'desktop.pullRequests.listPullRequests',
  'desktop.remoteAccess.getTailscale',
  'desktop.search.searchPaletteEntities',
  'desktop.search.searchWorkspaceContent',
  'desktop.search.searchWorkspaceFiles',
  'desktop.sourceControl.checkout.getChangedFiles',
  'desktop.sourceControl.checkout.getCommit',
  'desktop.sourceControl.checkout.getCommitFiles',
  'desktop.sourceControl.checkout.getFile',
  'desktop.sourceControl.checkout.getLog',
  'desktop.sourceControl.repository.getDefaultBranch',
  'desktop.sourceControl.repository.listWorktrees',
  'desktop.ssh.getSshConfigHost',
  'desktop.ssh.getSshConfigHosts',
  'desktop.talk.getStatus',
  'desktop.tasks.getDeletePreflight',
  'desktop.telemetry.getFeatureFlags',
  'desktop.telemetry.getStatus',
  'desktop.terminals.getShellAvailability',
  'desktop.terminals.list',
  'desktop.voice.getDictationModel',
  'desktop.voice.getStatus',
  'desktop.workspaceRegistry.listWorkspaces',
  'session.hostUpdateState',
]);

function notSent(): Promise<never> {
  return Promise.reject(
    new WireError('DISCONNECTED', 'Not sent. Reconnect to the host and try again.', {
      delivery: 'not-sent',
    })
  );
}

/**
 * The gateway can be up before the first pairing. Reject commands before adapters do local work
 * or put them behind the first-attach promise. A client's own controls never need a host.
 */
export function guardOwnerControllers(
  controllers: Record<string, Controller>,
  attached: () => boolean
): void {
  for (const [domain, controller] of Object.entries(controllers)) {
    controllers[domain] = {
      ...controller,
      call(path, input, meta) {
        if (
          !attached() &&
          isHostServedPath(domain, path) &&
          !(domain === 'voice' && path === 'openMicrophoneSettings') &&
          (meta?.requireConnected || !READS.has(`desktop.${domain}.${path}`))
        ) {
          return notSent();
        }
        return controller.call(path, input, meta);
      },
    };
  }
}

/** Apply at the network hop, after all desktop/web adapters, including live-model mutations. */
export function ownerConnection(wire: Connection, attached: () => boolean): Connection {
  return {
    ...wire,
    call(path, input, options) {
      if (READS.has(path) && !options?.requireConnected) {
        return wire.call(path, input, options);
      }
      if (!attached()) return notSent();
      // Wire must also fence a failed post: the socket can disappear between here and send().
      // Keep caller cancellation and operation deadlines, including long-running agent turns.
      return wire.call(path, input, {
        ...options,
        requireConnected: true,
        timeoutMs: options?.timeoutMs ?? 0,
      });
    },
  };
}
