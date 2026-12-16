import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PROTOCOL_VERSION } from '@emdash/core/workspace-server';
import { err, ok, type Result } from '@emdash/shared';
import { createScope, type Scope } from '@emdash/shared/concurrency';
import type { Logger } from '@emdash/shared/logger';
import {
  createInProcessWire,
  serve,
  type Controller,
  type InProcessWire,
  type WireTransport,
} from '@emdash/wire/rpc';
import { cell, peek } from '@emdash/wire/state';
import type {
  RemoteAccessError,
  RemoteAccessPairing,
  RemoteAccessStatus,
  RemoteAccessTailscale,
  RemoteConductorSnapshot,
} from '@core/features/remote-access/api';
import type { RemoteAccessOwnerAccess } from '@core/features/remote-access/api/contract';
import type { RemoteAccessOperations } from '@core/features/remote-access/node/wire-controller';
import type { TaskService } from '@core/features/tasks/api/node/task-service';
import { viewersService } from '@core/features/viewers/node/viewers-service';
import { desktopWireContract } from '@core/manifests/shared/desktop-wire-contract';
import { currentWireCaller } from '@core/primitives/wire-caller/node/caller-context';
import type { AppDb } from '@core/services/app-db/node/db';
import type {
  EmitNotificationDelivery,
  NotificationSink,
} from '@core/services/notifications/api/ports';
import { agentStatusService } from '@main/core/agent-status/agent-status-service';
import { tuiAgentStatusBridge } from '@main/core/agent-status/tui-agent-status-bridge';
import type { DesktopRuntimeClients } from '@main/gateway/desktop-workers';
import { defaultExternalOpener, setExternalOpenerOverride } from '@main/host/external-opener';
import { createSystemNotificationSink } from '@main/host/notifications/system-notification-sink';
import type { HostActivity } from '@main/host/updates/host-activity';
import {
  createUnattendedUpdatePolicy,
  type HostUpdaterPort,
  type UnattendedUpdatePolicy,
} from '@main/host/updates/unattended-update-policy';
import { isBuildCheckSkipped, resolveBuildIdentity } from '@main/owner-link/build-identity';
import {
  DEFAULT_REMOTE_ACCESS_PORT,
  isTriggerName,
  LOOPBACK_BIND_ADDRESS,
  RemoteDeviceStore,
  type RemoteDevice,
} from './device-store';
import { createBrowserDeviceController, createMaestroHostController } from './host-controller';
import {
  createRemoteAccessHttpServer,
  type RemoteAccessHttpServer,
  type RemoteAccessRoute,
} from './http-server';
import { electronHostDetails } from './owner/electron-host-ports';
import { createOwnerAccess, type OwnerAccess } from './owner/owner-access';
import { PairingCodes } from './pairing';
import { createPushDispatcher, type PushDispatcher } from './push/push-dispatcher';
import { createPushRoute } from './push/push-route';
import { PushStore, type PushSecrets } from './push/push-store';
import { createPushSender } from './push/web-push';
import { createRemoteControl, type RemoteControl, type RemoteControlPorts } from './remote-control';
import { createRemoteVoice, type RemoteVoice, type RemoteVoiceImpl } from './remote-voice';
import { inspectTailscale, setTailscaleServe } from './tailscale';
import { createTriggerRoute } from './trigger-route';

type DesktopWire = InProcessWire<typeof desktopWireContract extends infer C ? C : never>;

export type RemoteAccessDependencies = {
  db: AppDb;
  clients: DesktopRuntimeClients;
  /** The controller the app's own window is served by. */
  desktopController: Controller;
  taskService: Pick<TaskService, 'provisionWorkspace'>;
  /** Directory for the settings file. */
  dataDirectory: string;
  /** Directory holding the built web app. */
  staticRoot: string;
  appVersion: string;
  hostName: string;
  logger: Logger;
  /** Extra HTTP surfaces served by the same listener. */
  routes?: readonly RemoteAccessRoute[];
  /**
   * Where agent notifications come from, to forward them to paired phones (and, while a
   * full-access client is attached, to that client instead of this computer's banners).
   */
  notifications: {
    registerSink(sink: NotificationSink): () => void;
    emitDelivery: EmitNotificationDelivery;
  };
  /** The app-wide notifications switch. */
  notificationsEnabled(): Promise<boolean>;
  /** Encrypted storage for this host's push key and the phones' subscriptions. */
  secrets: PushSecrets;
  /**
   * The app's updater and how busy the host is, for unattended host updates. Unused unless
   * `hostUpdates.mode` is `when-idle` in the settings file or an owner client asks for an update.
   */
  hostUpdates?: {
    updater: HostUpdaterPort;
    activity(): Promise<HostActivity>;
    /** False when a service manager (systemd) restarts the app after it quits to install. */
    relaunchAfterInstall: boolean;
  };
};

type Attached = {
  deps: RemoteAccessDependencies;
  scope: Scope;
  store: RemoteDeviceStore;
  desktop: DesktopWire;
  remoteControl: RemoteControl;
  remoteVoice: RemoteVoice;
  pushStore: PushStore;
  pushDispatcher: PushDispatcher;
  /** One delivery ledger and controller per authenticated pairing, across reconnects. */
  controllers: Map<string, Controller>;
  /** The full-access (owner) tier; inert until owner access is turned on. */
  owner: OwnerAccess;
  /** Unattended host updates; idle unless `hostUpdates.mode` is `when-idle` or a client asks. */
  hostUpdatePolicy: UnattendedUpdatePolicy | undefined;
};

const SETTINGS_FILE = 'remote-access.json';
const NOT_READY: RemoteAccessError = {
  type: 'unavailable',
  message: 'Remote access is still starting. Try again in a moment.',
};
/** Owner access as reported before the service attaches: off. */
const OWNER_ACCESS_OFF: RemoteAccessOwnerAccess = {
  enabled: false,
  tailscaleOnly: true,
  allowedLogins: [],
  webClients: false,
  pairing: null,
  attachedClients: [],
};

/**
 * Lets other devices reach this Maestro: one HTTP listener that pairs devices, serves the web
 * app, and carries Wire over WebSocket to this app's own workers. It binds to loopback unless
 * told otherwise and does no TLS of its own; a tunnel (Tailscale, cloudflared) fronts it.
 */
export class RemoteAccessService {
  private readonly pairing = new PairingCodes();
  private readonly connections = new Map<string, number>();
  private readonly statusCell = cell<RemoteAccessStatus>({
    enabled: false,
    listening: false,
    port: DEFAULT_REMOTE_ACCESS_PORT,
    bindAddress: LOOPBACK_BIND_ADDRESS,
    error: null,
    hostName: '',
    webAppAvailable: false,
    devices: [],
    pairing: null,
    triggers: { tokenSet: false, routes: [] },
    ownerAccess: OWNER_ACCESS_OFF,
  });
  private attached: Attached | undefined;
  private http: RemoteAccessHttpServer | undefined;
  private listenError: string | null = null;
  private lifecycle: Promise<void> = Promise.resolve();
  private pairingExpiry: ReturnType<typeof setTimeout> | undefined;
  /** Kept so a window that reports before the service attaches is not lost. */
  private conductorSnapshot: RemoteConductorSnapshot | undefined;

  readonly operations: RemoteAccessOperations = {
    status: this.statusCell,
    configure: (input) => this.configure(input),
    createPairingCode: () => this.createPairingCode(),
    cancelPairingCode: () => {
      this.pairing.cancel();
      this.publish();
    },
    revokeDevice: (deviceId) => this.revokeDevice(deviceId),
    rotateTriggerToken: async () => {
      if (!this.attached) return err(NOT_READY);
      const token = await this.attached.store.rotateTriggerToken();
      this.publish();
      return ok({ token });
    },
    setTrigger: async ({ name, automationId }) => {
      if (!this.attached) return err(NOT_READY);
      if (!isTriggerName(name)) {
        return err({
          type: 'invalid',
          message: 'Use a lowercase name of letters, digits and dashes.',
        });
      }
      if (!automationId.trim()) {
        return err({ type: 'invalid', message: 'Enter the automation id.' });
      }
      await this.attached.store.setTrigger(name, automationId.trim());
      this.publish();
      return ok<void>();
    },
    removeTrigger: async (name) => {
      await this.attached?.store.setTrigger(name, null);
      this.publish();
    },
    publishConductorState: (snapshot) => {
      const caller = currentWireCaller();
      const { viewerId } = snapshot;
      if (!currentBrain(snapshot)) return;
      if (
        caller
          ? viewersService.connectionOfViewer(viewerId) !== caller.connectionId
          : viewersService.hostWindowViewerId() !== viewerId
      ) {
        return;
      }
      this.conductorSnapshot = snapshot;
      this.attached?.remoteVoice.publishConductorState(snapshot);
    },
    getTailscale: () => inspectTailscale(peek(this.statusCell).port),
    setTailscaleServe: (enabled) => this.setTailscaleServe(enabled),
    setOwnerAccess: async (patch) =>
      this.attached ? this.attached.owner.operations.setOwnerAccess(patch) : err(NOT_READY),
    createOwnerPairingCode: async () =>
      this.attached ? this.attached.owner.operations.createOwnerPairingCode() : err(NOT_READY),
    cancelOwnerPairingCode: () => this.attached?.owner.operations.cancelOwnerPairingCode(),
  };

  /** Binds the service to the running app and starts the listener if it is enabled. */
  async attach(deps: RemoteAccessDependencies): Promise<void> {
    if (this.attached) return;
    const scope = createScope({ label: 'remote-access' });
    const store = new RemoteDeviceStore(join(deps.dataDirectory, SETTINGS_FILE));
    await store.load();
    const desktop = createInProcessWire(desktopWireContract, deps.desktopController);
    const remoteVoice = createRemoteVoice({
      voice: desktop.client.voice,
      send: async (snapshot, command) => {
        if (!currentBrain(snapshot)) return 'refused';
        // The viewer relay addresses the current holder and verifies the replying connection.
        const answer = await viewersService.send('remote', snapshot.channel, command, undefined);
        if (!answer.success || typeof answer.data !== 'boolean') return 'uncertain';
        return answer.data ? 'accepted' : 'refused';
      },
      snapshot:
        this.conductorSnapshot && currentBrain(this.conductorSnapshot)
          ? this.conductorSnapshot
          : undefined,
      scope: scope.child('remote-voice'),
    });
    scope.add(
      viewersService.subscribe(({ holder, epoch }) => {
        const snapshot = this.conductorSnapshot;
        if (!snapshot || (holder === snapshot.viewerId && epoch === snapshot.epoch)) return;
        this.conductorSnapshot = undefined;
        remoteVoice.publishConductorState(undefined);
      })
    );
    const remoteControl = createRemoteControl(
      remoteControlPorts(deps, store, desktop, remoteVoice.impl),
      scope.child('remote-control')
    );
    const pushStore = new PushStore(deps.secrets);
    const pushDispatcher = createPushDispatcher({
      store: pushStore,
      send: createPushSender(),
      enabled: () => store.current().enabled,
      pairedDeviceIds: () => store.devices().map((device) => device.id),
      logger: deps.logger,
    });
    scope.add(deps.notifications.registerSink(pushDispatcher.sink));
    const hostUpdatePolicy = deps.hostUpdates
      ? createUnattendedUpdatePolicy({
          mode: () => store.current().hostUpdates.mode,
          updater: deps.hostUpdates.updater,
          activity: deps.hostUpdates.activity,
          notifyHostQuitting: (reason) => this.attached?.owner.notifyHostQuitting(reason),
          relaunchAfterInstall: deps.hostUpdates.relaunchAfterInstall,
          logger: deps.logger,
        })
      : undefined;
    const owner = createRemoteOwnerAccess(deps, store, () => this.publish(), hostUpdatePolicy);
    this.attached = {
      deps,
      scope,
      store,
      desktop,
      remoteControl,
      remoteVoice,
      pushStore,
      pushDispatcher,
      controllers: new Map(),
      owner,
      hostUpdatePolicy,
    };
    this.publish();
    await this.reconcileListener();
    // A no-op unless the settings file says `when-idle`.
    hostUpdatePolicy?.start();
  }

  async dispose(): Promise<void> {
    const attached = this.attached;
    this.attached = undefined;
    clearTimeout(this.pairingExpiry);
    await this.enqueue(() => this.stopListener());
    if (!attached) return;
    attached.hostUpdatePolicy?.dispose();
    await attached.owner.dispose();
    attached.remoteControl.dispose();
    attached.remoteVoice.dispose();
    await attached.desktop.dispose();
    await attached.scope.dispose();
  }

  private async configure(input: {
    enabled?: boolean;
    port?: number;
    bindAddress?: string;
  }): Promise<Result<void, RemoteAccessError>> {
    const attached = this.attached;
    if (!attached) return err(NOT_READY);
    const before = attached.store.current();
    const next = await attached.store.update(input);
    const rebind = next.port !== before.port || next.bindAddress !== before.bindAddress;
    if (rebind) await this.enqueue(() => this.stopListener());
    await this.reconcileListener();
    if (next.enabled && this.listenError) {
      return err({ type: 'failed', message: this.listenError });
    }
    return ok<void>();
  }

  private createPairingCode(): RemoteAccessPairing {
    const issued = this.pairing.issue();
    clearTimeout(this.pairingExpiry);
    this.pairingExpiry = setTimeout(() => this.publish(), issued.expiresAt - Date.now() + 50);
    this.pairingExpiry.unref?.();
    this.publish();
    return issued;
  }

  private async revokeDevice(deviceId: string): Promise<void> {
    const attached = this.attached;
    if (!attached) return;
    await attached.store.removeDevice(deviceId);
    this.http?.closeDeviceSessions(deviceId);
    attached.owner.closeDevice(deviceId);
    this.publish();
  }

  private async setTailscaleServe(
    enabled: boolean
  ): Promise<Result<RemoteAccessTailscale, RemoteAccessError>> {
    const status = peek(this.statusCell);
    if (enabled && !status.listening) {
      return err({ type: 'invalid', message: 'Turn remote access on first.' });
    }
    return setTailscaleServe(status.port, enabled);
  }

  /** Brings the listener in line with the stored setting; start/stop never overlap. */
  private reconcileListener(): Promise<void> {
    return this.enqueue(async () => {
      const attached = this.attached;
      if (!attached) return;
      const settings = attached.store.current();
      if (!settings.enabled) {
        await this.stopListener();
        this.listenError = null;
      } else if (!this.http) {
        await this.startListener(attached);
      }
      this.publish();
    });
  }

  private async startListener(attached: Attached): Promise<void> {
    const { deps, store } = attached;
    const settings = store.current();
    const http = createRemoteAccessHttpServer({
      store,
      pairing: this.pairing,
      staticRoot: deps.staticRoot,
      hostInfo: () => ({
        hostId: settings.hostId,
        hostName: deps.hostName,
        protocolVersion: PROTOCOL_VERSION,
      }),
      openSession: (device, transport) => this.openSession(attached, device, transport),
      onDevicesChanged: () => this.publish(),
      routes: [
        ...attached.owner.routes,
        createTriggerRoute({
          automations: deps.clients.automations,
          triggers: () => store.current().triggers,
          log: (entry) => deps.logger.info('Trigger request', entry),
        }),
        createPushRoute({
          devices: store,
          store: attached.pushStore,
          dispatcher: attached.pushDispatcher,
          notificationsEnabled: deps.notificationsEnabled,
        }),
        ...(deps.routes ?? []),
      ],
      upgradeRoutes: attached.owner.upgradeRoutes,
      logger: deps.logger,
    });
    try {
      await new Promise<void>((resolve, reject) => {
        http.server.once('error', reject);
        http.server.listen(settings.port, settings.bindAddress, () => {
          http.server.off('error', reject);
          resolve();
        });
      });
    } catch (error) {
      await http.close().catch(() => {});
      this.listenError = describeListenError(error, settings.port);
      deps.logger.warn('Remote access listener failed to start', { error: this.listenError });
      return;
    }
    this.http = http;
    this.listenError = null;
    deps.logger.info('Remote access listening', {
      port: settings.port,
      bindAddress: settings.bindAddress,
    });
  }

  private async stopListener(): Promise<void> {
    const http = this.http;
    this.http = undefined;
    this.connections.clear();
    // Owner sockets are upgraded, so the HTTP server no longer tracks them.
    this.attached?.owner.closeAll();
    await http?.close();
  }

  private openSession(attached: Attached, device: RemoteDevice, transport: WireTransport): void {
    // Owners are served only on their own endpoint; the listener already refuses them here.
    if (device.kind === 'owner') {
      transport.close?.();
      return;
    }
    let controller = attached.controllers.get(device.id);
    if (!controller) {
      const { deps } = attached;
      const remote = attached.remoteControl.forDevice(
        () =>
          this.attached === attached &&
          attached.store.current().enabled &&
          attached.controllers.has(device.id)
      );
      controller =
        device.kind === 'desktop'
          ? createMaestroHostController({
              clients: deps.clients,
              remote,
              appVersion: deps.appVersion,
            })
          : createBrowserDeviceController(remote);
      attached.controllers.set(device.id, controller);
    }
    const stopServing = serve(transport, controller);
    this.connections.set(device.id, (this.connections.get(device.id) ?? 0) + 1);
    this.publish();
    transport.onDisconnect(() => {
      stopServing();
      const remaining = (this.connections.get(device.id) ?? 1) - 1;
      if (remaining > 0) this.connections.set(device.id, remaining);
      else this.connections.delete(device.id);
      this.publish();
    });
  }

  private publish(): void {
    const attached = this.attached;
    if (!attached) return;
    const settings = attached.store.current();
    for (const id of attached.controllers.keys()) {
      if (!settings.devices.some((device) => device.id === id)) attached.controllers.delete(id);
    }
    this.statusCell.set({
      enabled: settings.enabled,
      listening: this.http !== undefined,
      port: settings.port,
      bindAddress: settings.bindAddress,
      error: settings.enabled ? this.listenError : null,
      hostName: attached.deps.hostName,
      webAppAvailable: existsSync(join(attached.deps.staticRoot, 'index.html')),
      devices: attached.store.devices().map((device) => ({
        ...device,
        connections:
          (this.connections.get(device.id) ?? 0) + attached.owner.connectionCount(device.id),
      })),
      pairing: this.pairing.current() ?? null,
      triggers: {
        tokenSet: settings.triggers.tokenDigest !== null,
        routes: Object.entries(settings.triggers.routes)
          .map(([name, route]) => ({ name, automationId: route.automationId }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      },
      ownerAccess: attached.owner.status(),
    });
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const run = this.lifecycle.then(work);
    this.lifecycle = run.catch(() => {});
    return run;
  }
}

function currentBrain({ viewerId, epoch }: RemoteConductorSnapshot): boolean {
  const current = viewersService.current();
  return (
    current.holder === viewerId &&
    current.epoch === epoch &&
    current.viewers.some((viewer) => viewer.viewerId === viewerId && viewer.connected)
  );
}

/** The owner tier, bound to this app's window, banners, browser opener and build. */
function createRemoteOwnerAccess(
  deps: RemoteAccessDependencies,
  store: RemoteDeviceStore,
  publish: () => void,
  hostUpdatePolicy: UnattendedUpdatePolicy | undefined
): OwnerAccess {
  const host = electronHostDetails();
  let hostBuild: ReturnType<typeof resolveBuildIdentity> | undefined;
  return createOwnerAccess({
    store,
    dataDirectory: deps.dataDirectory,
    hostInfo: () => ({
      id: store.current().hostId,
      name: deps.hostName,
      platform: host.platform,
      arch: host.arch,
      homeDir: host.homeDir,
    }),
    hostBuild: () =>
      (hostBuild ??= resolveBuildIdentity({
        isPackaged: host.isPackaged,
        version: deps.appVersion,
        resourcesPath: host.resourcesPath,
      })),
    skipBuildCheck: isBuildCheckSkipped(host.isPackaged),
    desktopController: deps.desktopController,
    notifications: deps.notifications,
    // A click on this computer's banner navigates the host window only.
    createSystemSink: (emitDelivery) =>
      createSystemNotificationSink(emitDelivery, {
        viewerId: () => viewersService.hostWindowViewerId(),
      }),
    defaultOpener: defaultExternalOpener,
    setExternalOpener: setExternalOpenerOverride,
    viewers: viewersService,
    onChanged: publish,
    logger: deps.logger,
    webClient: {
      rendererRoot: join(dirname(deps.staticRoot), 'renderer'),
      bootRoot: join(dirname(deps.staticRoot), 'web-client'),
    },
    hostUpdates: hostUpdatePolicy && {
      state: () => hostUpdatePolicy.state(),
      request: (request) => hostUpdatePolicy.request(request),
    },
  });
}

function remoteControlPorts(
  deps: RemoteAccessDependencies,
  store: RemoteDeviceStore,
  desktop: DesktopWire,
  voice: RemoteVoiceImpl
): RemoteControlPorts {
  const { client } = desktop;
  const bootId = randomUUID();
  let providers: Promise<Array<{ id: string; name: string }>> | undefined;
  return {
    db: deps.db,
    hostInfo: () => ({
      id: store.current().hostId,
      name: deps.hostName,
      appVersion: deps.appVersion,
      bootId,
    }),
    listProviders: () => {
      providers ??= client.agents
        .listMetadata()
        .then((metadata) => metadata.map(({ id, name }) => ({ id, name })))
        .catch((error: unknown) => {
          providers = undefined;
          throw error;
        });
      return providers;
    },
    createTask: (params) => client.tasks.createTask(params),
    provisionTask: async (taskId) => {
      const result = await deps.taskService.provisionWorkspace(taskId);
      return result.success ? { success: true } : { success: false, error: describe(result.error) };
    },
    hydrateConversation: (input) => attempt(() => client.conversations.hydrateConversation(input)),
    linkConversationToTask: (input) => client.conversations.linkConversationToTask(input),
    terminal: {
      output: (conversationId) =>
        client.conversations.tui.output.handle({ conversationId }).asLiveSource(),
      sendInput: (input) =>
        attempt(() => client.conversations.tui.sendInput(input, { requireConnected: true })),
      resize: (input) =>
        attempt(() => client.conversations.tui.resize(input, { requireConnected: true })),
    },
    voice,
    sessions: {
      describe: (conversationId) => tuiAgentStatusBridge.describe(conversationId),
      onChanged: (listener) => tuiAgentStatusBridge.onChanged(listener),
      held: (conversationId) => agentStatusService.decisions.isHeld(conversationId),
    },
  };
}

type Outcome = { success: true } | { success: false; error: { type?: string; message?: string } };

/** Normalises a desktop call that fails either by result or by throwing. */
async function attempt(
  call: () => Promise<{ success: true } | { success: false; error: unknown }>
): Promise<Outcome> {
  try {
    const result = await call();
    return result.success ? { success: true } : { success: false, error: describe(result.error) };
  } catch (error) {
    return { success: false, error: describe(error) };
  }
}

function describe(error: unknown): { type?: string; message?: string } {
  if (error instanceof Error) return { message: error.message };
  if (typeof error === 'object' && error !== null) {
    const { type, message } = error as { type?: unknown; message?: unknown };
    return {
      ...(typeof type === 'string' ? { type } : {}),
      ...(typeof message === 'string' ? { message } : {}),
    };
  }
  return { message: String(error) };
}

function describeListenError(error: unknown, port: number): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'EADDRINUSE') return `Port ${port} is already in use on this computer.`;
  if (code === 'EADDRNOTAVAIL') return 'That address does not belong to this computer.';
  if (code === 'EACCES') return `This computer does not allow listening on port ${port}.`;
  return error instanceof Error ? error.message : String(error);
}

export const remoteAccessService = new RemoteAccessService();
