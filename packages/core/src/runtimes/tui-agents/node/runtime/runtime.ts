import { err, ok, type Result, type Serializable } from '@emdash/shared';
import { createScope, KeyedMutex, type Scope } from '@emdash/shared/concurrency';
import { systemClock, type Clock } from '@emdash/shared/scheduling';
import { LiveLogSource } from '@emdash/wire/live';
import { type LeasedLiveModelProvider, type LiveSource } from '@emdash/wire/rpc';
import { cell, expose, observe, peek, type Cell } from '@emdash/wire/state';
import {
  currentAgentEnvPlatform,
  mergeAgentEnvLayers,
  omitAgentEnvKeys,
} from '#primitives/agent-env/api';
import { applyGitCredentialsToEnv } from '#primitives/git-credentials/api';
import type {
  PersistedTuiAgentStartInput,
  TuiAgentDevServerList,
  TuiAgentStartInput,
  TuiInputError,
  TuiInputGuard,
  TuiResumeOutcome,
  TuiResumeError,
  TuiSessionControlError,
  TuiSessionState,
  TuiStartOutcome,
  TuiStartError,
} from '#runtimes/tui-agents/api';
import { persistedTuiAgentStartInputSchema, tuiAgentsContract } from '#runtimes/tui-agents/api';
import {
  createProcessTreePortDetector,
  type ProcessTreePortDetector,
  type ProcessTreeServer,
} from '#runtimes/tui-agents/node/dev-servers/process-tree-port-detector';
import { TuiHookPipeline } from '#runtimes/tui-agents/node/hooks/hook-pipeline';
import { TuiHookServer } from '#runtimes/tui-agents/node/hooks/hook-server';
import {
  createTuiAgentStatesLiveModel,
  createTuiAgentStatesListModel,
  createTuiSessionsLiveModel,
  createTuiSessionsListModel,
  produceCell,
  type TuiAgentStatesLiveModel,
  type TuiAgentStatesListModel,
  type TuiSessionsLiveModel,
  type TuiSessionsListModel,
} from '#runtimes/tui-agents/node/state/live-models';
import { TuiWorkspaceTrust } from '#runtimes/tui-agents/node/trust/workspace-trust';
import type { AgentCommand, ResolvedTuiProvider } from '#services/agent-plugins/api/plugins';
import { AgentHookInstaller } from '#services/agent-plugins/node';
import {
  noopConversationLifecycleReporter,
  type ConversationLifecycleReporter,
} from '#services/conversation-reports/node';
import {
  decodeLegacyTmuxSessionName,
  killTmuxSession,
  listTmuxSessionActivity,
  logLocalPtySpawnWarnings,
  makeLegacyTmuxSessionName,
  makeTmuxSessionName,
  PtyRegistry,
  resolveLocalPtySpawn,
  resolveTmuxSession,
  tmuxIdentityActivityKey,
  type PtyExitInfo,
  type PtySession,
  type PtySpawnSpec,
} from '#services/pty/api';
import { resolveTerminalShell } from '#services/pty/node';
import {
  SESSION_IDLE_MS,
  type ActivityFields,
  type ConversationSessionLifecycle,
  type SessionSnapshotJudgment,
} from '#services/session-lifecycle/api';
import { createSessionLifecycle } from '#services/session-lifecycle/node';
import { TuiAgentStates } from './agent-state';
import { spillLargePrompt, type PromptSpillResult } from './prompt-spill';
import type { TuiAgentsRuntimeDeps, TuiSessionConfig } from './types';
import {
  parseWslProbe,
  toWslArg,
  withWslEnv,
  wslHomeShare,
  wslProbeLine,
  type WslTarget,
  inputForLaunch,
} from './wsl-launch';

const RESUME_FALLBACK_WINDOW_MS = 3_000;
/** How long a look into WSL is believed, found or not. */
const WSL_PROBE_TTL_MS = 60_000;
/** A distro that has to boot first answers within this; one that does not is not used. */
const WSL_PROBE_TIMEOUT_MS = 15_000;

/** The CLI's name as it is called inside a distro: the host executable without path or extension. */
function wslCliName(hostCommand: string): string | null {
  const base = hostCommand.split(/[\\/]/).pop() ?? '';
  const name = base.replace(/\.(?:exe|cmd|bat|ps1|com)$/i, '');
  return /^[A-Za-z0-9._-]+$/.test(name) ? name : null;
}
const RESPAWN_DELAY_MS = 500;
const MAX_UNEXPECTED_RESPAWNS = 1;
const BUSY_OUTPUT_WINDOW_MS = 60_000;

type TuiAgentSession = {
  conversationId: string;
  output: LiveLogSource;
  pty: PtySession | null;
  /** Only the next input to this process may submit this paste. */
  pendingPaste?: string;
  config: TuiSessionConfig | null;
  provider: ResolvedTuiProvider | null;
};

type RetainedOutput = {
  source: LiveLogSource;
  subscribers: number;
};

export class TuiAgentsRuntime {
  private readonly registry: PtyRegistry;
  private readonly launchMutex = new KeyedMutex();
  private readonly sessions = new Map<string, TuiAgentSession>();
  private readonly logs = new Map<string, RetainedOutput>();
  private readonly configs = new Map<string, TuiSessionConfig>();
  private readonly generations = new Map<string, number>();
  readonly sessionsLiveModel: TuiSessionsLiveModel;
  readonly agentStatesLiveModel: TuiAgentStatesLiveModel;
  private readonly sessionsList: TuiSessionsListModel;
  private readonly agentStatesList: TuiAgentStatesListModel;
  private readonly devServersList: Cell<TuiAgentDevServerList> = cell({});
  readonly devServersLiveModel: LeasedLiveModelProvider<typeof tuiAgentsContract.devServers> =
    expose(
      tuiAgentsContract.devServers,
      { list: this.devServersList },
      { publish: { list: 'diff' } }
    );
  private readonly devServerDetector: ProcessTreePortDetector | null = null;
  private readonly devServerScope: Scope = createScope({ label: 'tui-agents-dev-servers' });
  private readonly agentStates: TuiAgentStates;
  private readonly hookInstaller: AgentHookInstaller;
  private readonly hookServer: TuiHookServer;
  private readonly hookPipeline: TuiHookPipeline;
  private readonly workspaceTrust: TuiWorkspaceTrust;
  private readonly clock: Clock;
  private readonly lifecycle: ConversationSessionLifecycle;
  private tmuxActivity = new Map<string, number>();
  private readonly unexpectedRespawns = new Map<string, number>();
  private readonly promptSpills = new Map<string, PromptSpillResult>();
  /** What the last look into WSL found for each CLI name, kept for a minute. */
  private readonly wslProbes = new Map<string, { at: number; target: WslTarget | null }>();
  /**
   * Latest grid size a viewer asked for, recorded even while no process is running. The
   * renderer attaches to the output log and sends its first resize before the spawn lands, so
   * dropping it would leave the agent drawing at the launch guess while xterm shows another
   * width — every redraw then wraps into garbled, overlapping rows until something resizes
   * again. Spawns and respawns start at this size and a resize raced by the spawn is replayed.
   */
  private readonly requestedSizes = new Map<string, { cols: number; rows: number }>();
  /**
   * The session's tmux side can outlive the pty client; output inside tmux is
   * invisible to the activity tracker, so `busy` keeps such sessions alive for
   * the same window the idle policy grants tracker output.
   */
  private readonly tmuxKeepAliveMs: number;
  private readonly reports: ConversationLifecycleReporter;

  constructor(private readonly deps: TuiAgentsRuntimeDeps) {
    this.reports = deps.conversationReports ?? noopConversationLifecycleReporter;
    this.registry = new PtyRegistry(deps.spawner);
    this.clock = deps.clock ?? systemClock;
    this.sessionsLiveModel = createTuiSessionsLiveModel();
    this.agentStatesLiveModel = createTuiAgentStatesLiveModel();
    this.sessionsList = createTuiSessionsListModel(this.sessionsLiveModel);
    this.agentStatesList = createTuiAgentStatesListModel(this.agentStatesLiveModel);
    this.agentStates = new TuiAgentStates(
      this.sessionsList,
      this.agentStatesList,
      () => this.clock.now(),
      (conversationId, providerSessionId) => {
        this.lifecycle.saveIntent(conversationId);
        // Hook-driven session-id capture reports through the same surface as ACP rebinds.
        this.lifecycle.providerSessionId(conversationId, { conversationId, providerSessionId });
      },
      (conversationId) => {
        this.lifecycle.saveIntent(conversationId);
      },
      deps.logger
    );
    this.hookInstaller = new AgentHookInstaller({ agentHost: deps.agentHost, logger: deps.logger });
    this.workspaceTrust = new TuiWorkspaceTrust({
      agentHost: deps.agentHost,
      logger: deps.logger,
    });
    this.hookPipeline = new TuiHookPipeline({
      getConversationConfig: (conversationId) => {
        const config = this.configs.get(conversationId);
        if (!config) return null;
        return {
          conversationId,
          providerId: config.input.providerId,
        };
      },
      getProvider: (providerId) => this.deps.agentHost.resolveTuiProvider(providerId),
      applyCanonicalEvent: (conversationId, providerId, event) =>
        this.agentStates.applyCanonicalEvent(conversationId, providerId, event),
      logger: deps.logger,
    });
    this.hookServer = new TuiHookServer((raw) => this.hookPipeline.handle(raw), deps.logger);
    const sessionPolicy = deps.lifecycle?.session ?? { kind: 'always' as const };
    this.tmuxKeepAliveMs =
      sessionPolicy.kind === 'idle-after' ? sessionPolicy.outputMs : SESSION_IDLE_MS;
    this.lifecycle = createSessionLifecycle<PersistedTuiAgentStartInput, void>({
      name: 'TuiAgentsRuntime',
      logger: deps.logger,
      clock: this.clock,
      idlePolicy: sessionPolicy,
      sweepIntervalMs: deps.lifecycle?.sweepIntervalMs,
      beforeSweep: async () => {
        if (sessionPolicy.kind === 'always') return;
        if ((this.deps.platform ?? process.platform) === 'win32') {
          this.tmuxActivity = new Map();
          return;
        }
        // Skip the tmux subprocess entirely when nothing is tracked; the sweep
        // below iterates the same (empty) config set.
        if (this.configs.size === 0) {
          this.tmuxActivity = new Map();
          return;
        }
        this.tmuxActivity = await listTmuxSessionActivity(this.deps.exec);
      },
      entries: () => this.configs.keys(),
      snapshot: (conversationId, activity) => this.lifecycleSnapshot(conversationId, activity),
      syncListEntry: (conversationId, activity) =>
        this.syncSessionActivity(conversationId, activity),
      deactivate: async (conversationId, cause) => {
        await this.deactivateSession(conversationId, cause);
      },
      evictSteps: [
        {
          name: 'generation',
          run: (key) => {
            // Deleting (not bumping) both cancels in-flight spawns and clears the key.
            this.generations.delete(key);
          },
        },
        {
          name: 'unexpected-respawns',
          run: (key) => {
            this.unexpectedRespawns.delete(key);
          },
        },
        { name: 'tmux-session', run: (key) => this.killTmuxForConfig(this.configs.get(key)) },
        {
          name: 'pty-registry',
          run: (key) => {
            this.registry.dispose(key);
          },
        },
        {
          name: 'prompt-spill',
          run: (key) => this.cleanupPromptSpill(key),
        },
        {
          name: 'config',
          run: (key) => {
            this.configs.delete(key);
          },
        },
        {
          name: 'log',
          run: (key) => {
            const log = this.logs.get(key);
            log?.source.reseed();
            // Keep the source identity while clients observe it. A replacement
            // process must publish to those same subscriptions.
            if (!log?.subscribers) this.logs.delete(key);
          },
        },
        {
          name: 'requested-size',
          run: (key) => {
            this.requestedSizes.delete(key);
          },
        },
        {
          name: 'retained-session',
          run: (key) => {
            this.sessions.delete(key);
          },
        },
        {
          name: 'sessions-list-entry',
          run: (key) => {
            produceCell(this.sessionsList.states.list, (draft) => {
              delete draft[key];
            });
          },
        },
        { name: 'agent-state', run: (key) => this.agentStates.clear(key) },
      ],
      conversation: {
        intents: deps.intents,
        reports: deps.conversationReports,
        activePayload: (conversationId) => {
          const config = this.configs.get(conversationId);
          if (!config) return null;
          const { initialPrompt: _initialPrompt, ...persisted } = config.input;
          const sessionId = this.currentProviderSessionId(conversationId, config.input.sessionId);
          const lastAgentState = this.agentStates.current(conversationId);
          return {
            payload: { ...persisted, sessionId, lastAgentState } as unknown as Serializable,
            sessionId,
          };
        },
        reconcile: {
          precheck: async () => {
            if ((this.deps.platform ?? process.platform) === 'win32') {
              this.tmuxActivity = new Map();
              return { ctx: undefined };
            }
            try {
              // The prefetch doubles as the gate's liveness table; a listing
              // failure vetoes the whole run (intents stay untouched).
              this.tmuxActivity = await listTmuxSessionActivity(this.deps.exec);
              return { ctx: undefined };
            } catch (error) {
              return { veto: true as const, error };
            }
          },
          parse: (intent) => {
            const parsed = persistedTuiAgentStartInputSchema.safeParse(intent.payload);
            if (!parsed.success) return { suspend: 'reconcile-failed' };
            if (parsed.data.lastAgentState) {
              this.agentStates.restore(parsed.data.lastAgentState);
            }
            return { input: this.normalizePersistedInput(parsed.data) };
          },
          gate: (input) => {
            if (tmuxActivityForInput(this.tmuxActivity, input) === undefined) {
              return { suspend: 'process-lost' };
            }
            return { ok: true as const };
          },
          resume: (input) => this.resumeSession(input),
        },
      },
    });
    if (deps.devServerDetection) {
      this.devServerDetector = createProcessTreePortDetector({
        ...deps.devServerDetection,
        roots: () => this.devServerRoots(),
        onDetected: (conversationId, server) => this.upsertDevServer(conversationId, server),
        onClosed: (conversationId, server) => this.removeDevServer(conversationId, server),
        logger: deps.logger,
      });
      observe(this.sessionsList.states.list, () => this.devServerDetector?.wake(), {
        scope: this.devServerScope,
      });
    }
  }

  async startSession(
    input: TuiAgentStartInput
  ): Promise<Result<{ outcome: TuiStartOutcome }, TuiStartError>> {
    input = this.normalizePlatformInput(input);
    const provider = this.resolveProvider(input.providerId);
    if (!provider.success) return err(provider.error);

    return this.launchMutex.runExclusive(input.conversationId, async () => {
      const active = this.sessions.get(input.conversationId);
      if (active?.pty) return ok({ outcome: 'attached' });

      const preparedInput = await this.preparePromptInput(input);
      const config: TuiSessionConfig = { input: preparedInput, intent: 'fresh' };
      this.configs.set(input.conversationId, config);
      this.lifecycle.recordInput(input.conversationId);
      this.unexpectedRespawns.delete(input.conversationId);

      const generation = this.bumpGeneration(input.conversationId);
      const result = await this.spawnInto(
        this.sessionFor(input.conversationId),
        config,
        generation
      );
      if (!result.success) {
        await this.cleanupPromptSpill(input.conversationId);
        return result;
      }

      return ok({ outcome: 'started' });
    });
  }

  async resumeSession(
    input: TuiAgentStartInput
  ): Promise<Result<{ outcome: TuiResumeOutcome }, TuiResumeError>> {
    input = this.normalizePlatformInput(input);
    const provider = this.resolveProvider(input.providerId);
    if (!provider.success) return err(provider.error);

    return this.launchMutex.runExclusive(input.conversationId, async () => {
      const active = this.sessions.get(input.conversationId);
      if (active?.pty) return ok({ outcome: 'attached' });

      const intent = input.sessionId ? 'resume' : 'fresh';
      const preparedInput = intent === 'fresh' ? await this.preparePromptInput(input) : input;
      const config: TuiSessionConfig = {
        input: preparedInput,
        intent,
        ...(input.sessionId ? {} : { resumeFallback: true }),
      };
      this.configs.set(input.conversationId, config);
      this.lifecycle.recordInput(input.conversationId);
      this.unexpectedRespawns.delete(input.conversationId);
      this.setResumeState(input.conversationId, {
        requested: true,
        outcome: input.sessionId ? 'pending' : 'fresh-fallback',
        reason: input.sessionId ? undefined : 'missing-provider-session-id',
      });

      const generation = this.bumpGeneration(input.conversationId);
      const result = await this.spawnInto(
        this.sessionFor(input.conversationId),
        config,
        generation
      );
      if (!result.success) {
        await this.cleanupPromptSpill(input.conversationId);
        return result;
      }

      return ok({ outcome: input.sessionId ? 'resumed' : 'fresh-fallback' });
    });
  }

  async stopSession(conversationId: string): Promise<Result<void, TuiSessionControlError>> {
    this.bumpGeneration(conversationId);
    const config = this.configs.get(conversationId);
    if (config) this.configs.set(conversationId, { ...config, intent: 'stopped' });
    this.unexpectedRespawns.delete(conversationId);
    void this.killTmuxForConfig(config);
    this.registry.dispose(conversationId);
    const active = this.sessions.get(conversationId);
    if (active) active.pty = null;
    this.markExited(conversationId, null);
    this.agentStates.resetToIdle(conversationId);
    // Suspend-but-retain: scrollback, config tombstone, and list entry survive;
    // the stopped config keeps the key sweep-inert (snapshot returns null).
    this.lifecycle.end(conversationId, 'user');
    await this.cleanupPromptSpill(conversationId);
    return ok(undefined);
  }

  async deleteSession(conversationId: string): Promise<Result<void, TuiSessionControlError>> {
    await this.lifecycle.evict(conversationId, { cause: 'user', intent: 'remove' });
    return ok(undefined);
  }

  async deactivateSession(
    conversationId: string,
    cause: string
  ): Promise<Result<void, TuiSessionControlError>> {
    const config = this.configs.get(conversationId);
    if (!config || config.intent === 'stopped') return ok(undefined);
    await this.lifecycle.evict(conversationId, { cause, intent: 'suspend' });
    return ok(undefined);
  }

  async killSession(conversationId: string): Promise<Result<void, TuiSessionControlError>> {
    await this.lifecycle.evict(conversationId, { cause: 'user', intent: 'remove' });
    return ok(undefined);
  }

  sendInput(
    conversationId: string,
    data: string,
    guard?: TuiInputGuard
  ): Result<void, TuiInputError> {
    const active = this.sessions.get(conversationId);
    if (!active?.pty) return err({ type: 'not-found', conversationId });
    if (guard) {
      const session = peek(this.sessionsList.states.list)[conversationId];
      if (session?.status !== 'running' || session.startedAt !== guard.sessionStartedAt) {
        return err({ type: 'not-found', conversationId });
      }
      if (guard.promptId) {
        const agent = this.agentStates.current(conversationId);
        if (
          (agent?.status === 'awaiting-input' && agent.notificationType !== 'idle_prompt') ||
          (data === '\r' && active.pendingPaste !== guard.promptId)
        ) {
          return err({ type: 'not-found', conversationId });
        }
      }
    }
    active.pendingPaste = data === '\r' ? undefined : guard?.promptId;
    active.pty.write(data);
    this.lifecycle.recordInput(conversationId);
    // Embedded returns inside bracketed paste aren't submissions.
    if (!guard?.promptId || data === '\r') {
      this.agentStates.markInputSubmitted(conversationId, active.provider, data);
    }
    return ok(undefined);
  }

  resize(conversationId: string, cols: number, rows: number): Result<void, TuiInputError> {
    this.requestedSizes.set(conversationId, { cols, rows });
    const active = this.sessions.get(conversationId);
    if (!active?.pty) return err({ type: 'not-found', conversationId });
    active.pty.resize(cols, rows);
    this.updateSessionSize(conversationId, cols, rows);
    return ok(undefined);
  }

  outputLog(key: { conversationId: string }): LiveSource {
    return {
      snapshot: (cursor) => this.outputFor(key.conversationId).source.snapshot(cursor),
      subscribe: (cb) => {
        const log = this.outputFor(key.conversationId);
        log.subscribers++;
        this.lifecycle.attach(key.conversationId);
        const unsubscribe = log.source.subscribe(cb);
        let disposed = false;
        return () => {
          if (disposed) return;
          disposed = true;
          this.lifecycle.detach(key.conversationId);
          unsubscribe();
          log.subscribers--;
          if (
            !log.subscribers &&
            !this.sessions.has(key.conversationId) &&
            this.logs.get(key.conversationId) === log
          ) {
            this.logs.delete(key.conversationId);
          }
        };
      },
    };
  }

  reconcile(): Promise<void> {
    return this.lifecycle.reconcile();
  }

  async dispose(): Promise<void> {
    this.lifecycle.dispose();
    this.devServerDetector?.dispose();
    await this.devServerScope.dispose();
    void this.devServersLiveModel.dispose();
    for (const conversationId of this.sessions.keys()) {
      this.bumpGeneration(conversationId);
    }
    this.registry.killAll();
    this.hookServer.stop();
    await Promise.all([...this.promptSpills.keys()].map((key) => this.cleanupPromptSpill(key)));
    this.sessions.clear();
    this.logs.clear();
    this.configs.clear();
    this.requestedSizes.clear();
  }

  private async spawnInto(
    session: TuiAgentSession,
    config: TuiSessionConfig,
    generation: number
  ): Promise<Result<void, TuiStartError>> {
    const providerResult = this.resolveProvider(config.input.providerId);
    if (!providerResult.success) return err(providerResult.error);

    const provider = providerResult.data;
    const isResuming = config.intent === 'resume';
    const resumeState =
      isResuming ||
      this.currentResumeState(config.input.conversationId)?.outcome === 'fresh-fallback'
        ? (this.currentResumeState(config.input.conversationId) ?? {
            requested: true,
            outcome: 'pending' as const,
          })
        : null;
    const startedAt = this.clock.now();
    session.config = config;
    session.provider = provider;
    const spawnSize = this.sizeFor(config.input);
    this.syncSessionState({
      conversationId: config.input.conversationId,
      providerId: config.input.providerId,
      cwd: config.input.cwd,
      sessionId: config.input.sessionId,
      status: 'starting',
      cols: spawnSize.cols,
      rows: spawnSize.rows,
      resume: resumeState,
      startedAt,
    });

    const commandContext = {
      extraArgs: config.input.extraArgs,
      autoApprove: config.input.autoApprove ?? false,
      initialPrompt: isResuming ? undefined : config.input.initialPrompt,
      sessionId: config.input.conversationId,
      providerSessionId: config.input.sessionId ?? undefined,
      isResuming,
      model: config.input.model ?? '',
      ...(config.input.effort ? { effort: config.input.effort } : {}),
    };
    const sessionMcp = config.input.sessionMcp;
    const commandResult = sessionMcp
      ? await this.deps.agentHost.buildPromptCommand(
          config.input.providerId,
          commandContext,
          sessionMcp
        )
      : await this.deps.agentHost.buildPromptCommand(config.input.providerId, commandContext);
    if (!this.isCurrentGeneration(config.input.conversationId, generation)) {
      return this.cancelledSpawn(config.input.conversationId);
    }
    if (!commandResult.success) {
      const message = JSON.stringify(commandResult.error);
      this.markSpawnFailed(config, resumeState, startedAt, message);
      return err({ type: 'spawn-failed', conversationId: config.input.conversationId, message });
    }
    const command = commandResult.data;
    // Asked to run inside WSL2: only when a distro there has the CLI. Otherwise the agent
    // starts natively, exactly as it would with the setting off.
    const wsl = config.input.wsl ? await this.wslTarget(config.input, command) : null;
    // The trust record is the host's; inside WSL the agent keeps its own and asks for itself.
    // Only now is it known where the session runs, and so which variables it gets.
    const launchInput = inputForLaunch(config.input, wsl !== null);
    if (config.input.trustWorkspace === true && !wsl) {
      await this.workspaceTrust.ensureTrusted({
        providerId: config.input.providerId,
        workspacePath: config.input.cwd,
        env: launchInput.providerVars,
      });
    }
    const hookEnv = await this.prepareHookEnv(launchInput, provider, wsl);
    if (!this.isCurrentGeneration(config.input.conversationId, generation)) {
      return this.cancelledSpawn(config.input.conversationId);
    }

    // Git-credential behavior is applied last through the blessed construction (spec:
    // github-git-settings §4) so a "none" scrub wins over provider and hook env.
    const envPlatform = currentAgentEnvPlatform(this.deps.platform);
    const env = applyGitCredentialsToEnv(
      omitAgentEnvKeys(
        envPlatform,
        mergeAgentEnvLayers(
          envPlatform,
          {
            TERM: 'xterm-256color',
            COLORTERM: 'truecolor',
            TERM_PROGRAM: 'emdash',
          },
          command.env,
          launchInput.providerVars ?? {},
          hookEnv
        ),
        launchInput.unsetEnv
      ),
      config.input.gitCredentials
    );
    const spawnSpec = await this.spawnSpec(command, launchInput, env, wsl);
    if (!this.isCurrentGeneration(config.input.conversationId, generation)) {
      return this.cancelledSpawn(config.input.conversationId);
    }
    let pty: PtySession;
    try {
      pty = await this.registry.create(
        config.input.conversationId,
        {
          invocation: spawnSpec.invocation,
          cwd: config.input.cwd,
          // WSL hands the agent only the variables named in WSLENV.
          env: spawnSpec.inWsl ? withWslEnv(env) : env,
          cols: spawnSize.cols,
          rows: spawnSize.rows,
        },
        {
          output: session.output,
          tmux: Boolean(config.input.tmux),
          onProcess: () => {
            // Reset only after spawn succeeds, before new output is observed.
            // Reattaching a surviving process never enters spawnInto.
            if (this.isCurrentGeneration(config.input.conversationId, generation)) {
              session.output.reseed();
            }
          },
          onData: () => {
            this.lifecycle.recordOutput(config.input.conversationId);
            this.agentStates.markOutput(config.input.conversationId);
          },
          onExit: (info) => {
            if (!this.isCurrentGeneration(config.input.conversationId, generation)) return;
            if (session.pty === pty) session.pty = null;
            if (isResuming && this.clock.now() - startedAt <= RESUME_FALLBACK_WINDOW_MS) {
              this.setResumeState(config.input.conversationId, {
                requested: true,
                outcome: 'fresh-fallback',
                reason: 'resume-process-exited-early',
              });
              const nextConfig: TuiSessionConfig = {
                input: config.input,
                intent: 'fresh',
                resumeFallback: true,
              };
              this.configs.set(config.input.conversationId, nextConfig);
              void this.launchCurrentConfig(config.input.conversationId);
              return;
            }
            this.markExited(config.input.conversationId, info);
            this.agentStates.resetToIdle(config.input.conversationId);
            if (this.maybeRespawnAfterUnexpectedExit(session, config, generation, info)) {
              // The respawn will report sessionStarted again; the active intent
              // stays live so a crash mid-respawn still reconciles.
              this.reports.sessionEnded(config.input.conversationId);
            } else {
              void this.cleanupPromptSpill(config.input.conversationId);
              this.lifecycle.end(config.input.conversationId, 'process-exited');
            }
          },
          onStateChange: () => {
            if (!this.isCurrentGeneration(config.input.conversationId, generation)) return;
            this.syncSessionState({
              conversationId: config.input.conversationId,
              providerId: config.input.providerId,
              cwd: config.input.cwd,
              sessionId: this.currentProviderSessionId(
                config.input.conversationId,
                config.input.sessionId
              ),
              status: pty.exited ? 'exited' : 'running',
              pid: pty.getPid(),
              ...this.sizeFor(config.input),
              resume: isResuming ? { requested: true, outcome: 'resumed' } : resumeState,
              startedAt,
              exit: pty.exitStatus
                ? { exitCode: pty.exitStatus.exitCode, signal: pty.exitStatus.signal ?? undefined }
                : undefined,
            });
          },
        }
      );
    } catch (error) {
      const message = String(error);
      this.markSpawnFailed(config, resumeState, startedAt, message);
      return err({ type: 'spawn-failed', conversationId: config.input.conversationId, message });
    }

    if (!this.isCurrentGeneration(config.input.conversationId, generation)) {
      pty.kill();
      return this.cancelledSpawn(config.input.conversationId);
    }

    session.pty = pty;
    session.pendingPaste = undefined;
    // A viewer resize that landed while the process was being created was only recorded.
    const currentSize = this.sizeFor(config.input);
    if (currentSize.cols !== spawnSize.cols || currentSize.rows !== spawnSize.rows) {
      pty.resize(currentSize.cols, currentSize.rows);
    }
    // Lifecycle report (spec §7.4): a resume spawn is optimistically 'loaded' (the CLI owns
    // replay; early exit triggers the fresh-fallback respawn below, which reports
    // 'replaced-by-new'); a fresh-fallback respawn means history was not restored; a plain
    // fresh start is not a resume attempt at all. `started` also persists the active intent.
    this.lifecycle.started(config.input.conversationId, {
      conversationId: config.input.conversationId,
      // A resume attempt (re)asserts the handle it spawned with. A fresh spawn's
      // provider-native id is unknown until hook capture, but the caller may declare an
      // emdash-chosen resume handle up front (spec §3.1) — report it so the index holds
      // the handle the session will actually resume by.
      providerSessionId: isResuming
        ? (config.input.sessionId ?? null)
        : (config.input.chosenSessionId ?? null),
      resumeOutcome: isResuming ? 'loaded' : config.resumeFallback ? 'replaced-by-new' : null,
    });
    if (!isResuming) {
      this.agentStates.markInitialPromptSubmitted(
        config.input.conversationId,
        config.input.providerId,
        provider,
        config.input.initialPrompt
      );
    }
    this.syncSessionState({
      conversationId: config.input.conversationId,
      providerId: config.input.providerId,
      cwd: config.input.cwd,
      sessionId: this.currentProviderSessionId(config.input.conversationId, config.input.sessionId),
      status: 'running',
      pid: pty.getPid(),
      ...currentSize,
      resume: isResuming ? { requested: true, outcome: 'resumed' } : resumeState,
      startedAt,
    });
    return ok(undefined);
  }

  /**
   * Running sessions whose process tree is watched for dev servers. A session in tmux (its PTY
   * child is the tmux client) or in WSL (its tree runs in the distro) has no such descendants on
   * this computer, so it simply yields nothing.
   */
  private devServerRoots(): Array<{ id: string; pid: number; cwd: string }> {
    const roots: Array<{ id: string; pid: number; cwd: string }> = [];
    for (const session of Object.values(peek(this.sessionsList.states.list))) {
      if (session.status !== 'running' || session.isRemote) continue;
      if (session.pid === undefined || session.pid <= 0 || !session.cwd) continue;
      roots.push({ id: session.conversationId, pid: session.pid, cwd: session.cwd });
    }
    return roots;
  }

  private upsertDevServer(conversationId: string, server: ProcessTreeServer): void {
    const cwd = peek(this.sessionsList.states.list)[conversationId]?.cwd;
    if (!cwd) return;
    this.devServersList.update((previous) => ({
      ...previous,
      [devServerKey(conversationId, server)]: {
        conversationId,
        cwd,
        protocol: server.protocol,
        host: server.host,
        port: server.port,
        urlPath: server.urlPath,
        pid: server.pid,
        detectedAt: this.clock.now(),
      },
    }));
  }

  private removeDevServer(conversationId: string, server: ProcessTreeServer): void {
    const key = devServerKey(conversationId, server);
    this.devServersList.update((previous) => {
      if (!(key in previous)) return previous;
      const { [key]: _removed, ...rest } = previous;
      return rest;
    });
  }

  private createRetainedSession(conversationId: string): TuiAgentSession {
    return {
      conversationId,
      output: this.outputFor(conversationId).source,
      pty: null,
      config: null,
      provider: null,
    };
  }

  private async preparePromptInput(input: TuiAgentStartInput): Promise<TuiAgentStartInput> {
    if (!input.initialPrompt) return input;
    await this.cleanupPromptSpill(input.conversationId);
    const options = { spillLineBreaks: (this.deps.platform ?? process.platform) === 'win32' };
    const spill = await (
      this.deps.spillPrompt ??
      ((prompt, { spillLineBreaks }) =>
        spillLargePrompt(prompt, {
          spillLineBreaks,
          onError: (error, promptLength) =>
            this.deps.logger.warn('Failed to spill TUI prompt; passing it inline', {
              conversationId: input.conversationId,
              promptLength,
              error: String(error),
            }),
        }))
    )(input.initialPrompt, options);
    if (spill.spilled) this.promptSpills.set(input.conversationId, spill);
    return spill.prompt === input.initialPrompt ? input : { ...input, initialPrompt: spill.prompt };
  }

  private async cleanupPromptSpill(conversationId: string): Promise<void> {
    const spill = this.promptSpills.get(conversationId);
    if (!spill) return;
    this.promptSpills.delete(conversationId);
    try {
      await spill.cleanup();
    } catch (error) {
      this.deps.logger.warn('Failed to remove TUI prompt file', {
        conversationId,
        error: String(error),
      });
    }
  }

  private sessionFor(conversationId: string): TuiAgentSession {
    let session = this.sessions.get(conversationId);
    if (!session) {
      session = this.createRetainedSession(conversationId);
      this.sessions.set(conversationId, session);
    }
    return session;
  }

  private bumpGeneration(conversationId: string): number {
    const next = (this.generations.get(conversationId) ?? 0) + 1;
    this.generations.set(conversationId, next);
    return next;
  }

  private isCurrentGeneration(conversationId: string, generation: number): boolean {
    return this.generations.get(conversationId) === generation;
  }

  private cancelledSpawn(conversationId: string): Result<void, TuiStartError> {
    return err({
      type: 'spawn-failed',
      conversationId,
      message: 'Launch was cancelled by a newer session operation',
    });
  }

  private markSpawnFailed(
    config: TuiSessionConfig,
    resume: TuiSessionState['resume'],
    startedAt: number,
    message: string
  ): void {
    this.syncSessionState({
      conversationId: config.input.conversationId,
      providerId: config.input.providerId,
      cwd: config.input.cwd,
      sessionId: config.input.sessionId,
      status: 'exited',
      cols: config.input.cols,
      rows: config.input.rows,
      resume,
      startedAt,
      exit: { exitCode: null, signal: 'spawn-failed' },
    });
    this.deps.logger.warn('TuiAgentsRuntime: failed to spawn session', {
      conversationId: config.input.conversationId,
      providerId: config.input.providerId,
      message,
    });
  }

  private async launchCurrentConfig(conversationId: string): Promise<void> {
    await this.launchMutex.runExclusive(conversationId, async () => {
      const session = this.sessions.get(conversationId);
      const config = this.configs.get(conversationId);
      if (!session || session.pty || !config || config.intent === 'stopped') return;

      const generation = this.bumpGeneration(conversationId);
      const result = await this.spawnInto(session, config, generation);
      if (result.success) return;

      await this.cleanupPromptSpill(conversationId);
      this.lifecycle.end(conversationId, 'spawn-failed');
      this.deps.logger.warn('TuiAgentsRuntime: respawn/fallback failed', {
        conversationId,
        error: result.error,
      });
    });
  }

  private outputFor(conversationId: string): RetainedOutput {
    let log = this.logs.get(conversationId);
    if (!log) {
      log = { source: new LiveLogSource(this.deps.log), subscribers: 0 };
      this.logs.set(conversationId, log);
    }
    return log;
  }

  private resolveProvider(providerId: string): Result<ResolvedTuiProvider, TuiStartError> {
    const provider = this.deps.agentHost.resolveTuiProvider(providerId);
    if (provider) return ok(provider);
    return this.deps.agentHost.get(providerId)
      ? err({ type: 'no-command', providerId })
      : err({ type: 'unknown-provider', providerId });
  }

  private async prepareHookEnv(
    input: TuiAgentStartInput,
    provider: ResolvedTuiProvider,
    wsl: WslTarget | null = null
  ): Promise<Record<string, string>> {
    if (provider.hooks.kind === 'none') return {};

    // Inside WSL the agent reads its configuration from the distro's home, so the hooks go
    // there, through the distro's file share. They are the host's own hook commands: WSL runs
    // Windows programs, and those reach the hook server on the host's loopback address, which
    // a Linux program in the distro cannot. A configuration directory the user set themselves
    // is left as they set it.
    const configRoot = input.wsl?.configRoot;
    const hookRootEnv =
      wsl && configRoot && !input.providerVars?.[configRoot.env]
        ? { [configRoot.env]: wslHomeShare(wsl, configRoot.directory) }
        : {};
    const hooksAvailable = await this.hookInstaller.ensureHooksInstalled({
      providerId: input.providerId,
      workspacePath: input.cwd,
      env: { ...input.providerVars, ...hookRootEnv },
    });
    if (!hooksAvailable) {
      this.deps.logger.warn(
        'TuiAgentsRuntime: hook installation unavailable; continuing with hook endpoint',
        {
          conversationId: input.conversationId,
          providerId: input.providerId,
        }
      );
    }

    let hook;
    try {
      hook = await this.hookServer.ensureStarted();
    } catch (error) {
      this.deps.logger.warn('TuiAgentsRuntime: hook server unavailable; spawning without hooks', {
        conversationId: input.conversationId,
        providerId: input.providerId,
        error: String(error),
      });
      return {};
    }

    return {
      EMDASH_HOOK_PORT: String(hook.port),
      EMDASH_PTY_ID: input.conversationId,
      EMDASH_HOOK_NONCE: hook.token,
      EMDASH_HOOK_TOKEN: hook.token,
    };
  }

  private syncSessionState(state: TuiSessionState): void {
    const activity = this.lifecycle.activity(state.conversationId);
    const next: TuiSessionState = { ...state, guardedInput: true };
    if (activity.lastInputAt !== null) {
      next.lastInputAt = activity.lastInputAt;
    }
    if (activity.lastOutputAt !== null) {
      next.lastOutputAt = activity.lastOutputAt;
    }
    produceCell(this.sessionsList.states.list, (draft) => {
      // The agent's session-start report belongs to the process it came from: kept while the
      // same process runs, dropped for a new one.
      const reportedAt = draft[state.conversationId]?.sessionReportedAt;
      if (
        next.sessionReportedAt === undefined &&
        reportedAt !== undefined &&
        draft[state.conversationId]?.startedAt === next.startedAt
      ) {
        next.sessionReportedAt = reportedAt;
      }
      draft[state.conversationId] = next;
    });
  }

  private syncSessionActivity(conversationId: string, activity: ActivityFields): void {
    produceCell(this.sessionsList.states.list, (draft) => {
      const current = draft[conversationId];
      if (!current) return;
      if (activity.lastInputAt !== null) current.lastInputAt = activity.lastInputAt;
      if (activity.lastOutputAt !== null) current.lastOutputAt = activity.lastOutputAt;
    });
  }

  private lifecycleSnapshot(
    conversationId: string,
    activity: ActivityFields
  ): SessionSnapshotJudgment | null {
    const config = this.configs.get(conversationId);
    if (!config || config.intent === 'stopped') return null;
    const state = peek(this.sessionsList.states.list)[conversationId];
    const now = this.clock.now();
    const tmuxLastOutputAt = tmuxActivityForInput(this.tmuxActivity, config.input);
    const lastOutputAt = maxNullable(activity.lastOutputAt, tmuxLastOutputAt);
    // Interactive busy window, plus tmux-side liveness: recent output inside the
    // tmux session must keep the key alive exactly as long as the idle policy's
    // output window would (it previously enriched the policy's lastOutputAt).
    const busy =
      (lastOutputAt !== null && now - lastOutputAt < BUSY_OUTPUT_WINDOW_MS) ||
      (tmuxLastOutputAt !== undefined && now - tmuxLastOutputAt < this.tmuxKeepAliveMs);
    return { running: state?.status === 'running', busy };
  }

  private setResumeState(
    conversationId: string,
    resume: NonNullable<TuiSessionState['resume']>
  ): void {
    produceCell(this.sessionsList.states.list, (draft) => {
      const current = draft[conversationId];
      if (current) {
        current.resume = resume;
        return;
      }
      const config = this.configs.get(conversationId);
      if (!config) return;
      draft[conversationId] = {
        conversationId,
        providerId: config.input.providerId,
        cwd: config.input.cwd,
        sessionId: config.input.sessionId,
        status: 'exited',
        cols: config.input.cols,
        rows: config.input.rows,
        resume,
        startedAt: this.clock.now(),
      };
    });
  }

  private markExited(conversationId: string, info: PtyExitInfo | null): void {
    produceCell(this.sessionsList.states.list, (draft) => {
      const current = draft[conversationId];
      if (!current) return;
      current.status = 'exited';
      current.exit = info
        ? { exitCode: info.exitCode, signal: info.signal ?? undefined }
        : undefined;
    });
  }

  /** The size a (re)spawn should use: the latest viewer request, else the launch guess. */
  private sizeFor(input: TuiAgentStartInput): { cols: number; rows: number } {
    return this.requestedSizes.get(input.conversationId) ?? { cols: input.cols, rows: input.rows };
  }

  private updateSessionSize(conversationId: string, cols: number, rows: number): void {
    produceCell(this.sessionsList.states.list, (draft) => {
      const current = draft[conversationId];
      if (!current) return;
      current.cols = cols;
      current.rows = rows;
    });
  }

  private currentProviderSessionId(conversationId: string, fallback: string | null): string | null {
    return peek(this.sessionsList.states.list)[conversationId]?.sessionId ?? fallback;
  }

  private currentResumeState(conversationId: string): TuiSessionState['resume'] {
    return peek(this.sessionsList.states.list)[conversationId]?.resume ?? null;
  }

  /**
   * The distro that will run this agent, or null to run it natively: not on Windows, no distro
   * with the CLI, or WSL did not answer. Never throws; a failed look is remembered for a minute
   * so a missing distro does not cost every launch its timeout.
   */
  private async wslTarget(
    input: TuiAgentStartInput,
    command: AgentCommand
  ): Promise<WslTarget | null> {
    if ((this.deps.platform ?? process.platform) !== 'win32') return null;
    const cliName = wslCliName(command.command);
    if (!cliName) return null;
    const known = this.wslProbes.get(cliName);
    if (known && this.clock.now() - known.at < WSL_PROBE_TTL_MS) return known.target;
    let target: WslTarget | null = null;
    try {
      const { stdout } = await this.deps.exec.exec(
        'wsl.exe',
        ['--exec', 'sh', '-lc', wslProbeLine(cliName)],
        { timeout: WSL_PROBE_TIMEOUT_MS }
      );
      target = parseWslProbe(stdout);
    } catch (error) {
      this.deps.logger.warn('TuiAgentsRuntime: WSL did not answer; launching natively', {
        conversationId: input.conversationId,
        error: String(error),
      });
    }
    if (!target) {
      this.deps.logger.warn(
        'TuiAgentsRuntime: no WSL distro has the agent CLI; launching natively',
        {
          conversationId: input.conversationId,
          cli: cliName,
        }
      );
    }
    this.wslProbes.set(cliName, { at: this.clock.now(), target });
    return target;
  }

  /** The launch through `wsl.exe`, or null when its shell cannot be resolved on this host. */
  private async wslSpawnSpec(
    command: AgentCommand,
    input: TuiAgentStartInput,
    env: Record<string, string>
  ): Promise<{ invocation: PtySpawnSpec['invocation']; inWsl: true } | null> {
    const cliName = wslCliName(command.command);
    if (!cliName) return null;
    try {
      const shellProfile = await resolveTerminalShell({
        intent: 'wsl',
        platform: 'win32',
        env: await this.deps.env(),
      });
      // `wsl.exe` maps the Windows working directory itself. The host's shell setup is a
      // cmd.exe line and has no meaning in the distro, whose login shell sets up its own.
      const resolved = resolveLocalPtySpawn({
        intent: {
          kind: 'run-command',
          cwd: input.cwd,
          command: { kind: 'argv', command: cliName, args: command.args.map(toWslArg) },
          shellProfile,
        },
        platform: 'win32',
        env,
      });
      return { invocation: resolved.invocation, inWsl: true };
    } catch (error) {
      this.deps.logger.warn('TuiAgentsRuntime: wsl.exe is not available; launching natively', {
        conversationId: input.conversationId,
        error: String(error),
      });
      return null;
    }
  }

  private async spawnSpec(
    command: AgentCommand,
    input: TuiAgentStartInput,
    env: Record<string, string>,
    wsl: WslTarget | null = null
  ): Promise<Pick<PtySpawnSpec, 'invocation'> & { inWsl?: boolean }> {
    if (wsl) {
      const inWsl = await this.wslSpawnSpec(command, input, env);
      if (inWsl) return inWsl;
    }
    const platform = this.deps.platform ?? process.platform;
    const shellProfile = await resolveTerminalShell({
      intent: 'system',
      platform,
      env: await this.deps.env(),
    });
    let tmux: { name: string; identity?: string } | undefined;
    if (input.tmux) {
      const resolvedTmux = await resolveTmuxSession(this.deps.exec, {
        identity: input.tmux.identity,
        label: workspaceLabel(input.cwd),
      });
      tmux = {
        name: resolvedTmux.name,
        identity: resolvedTmux.writeIdentity ? input.tmux.identity : undefined,
      };
    }
    const resolved = resolveLocalPtySpawn({
      intent: {
        kind: 'run-command',
        cwd: input.cwd,
        command: { kind: 'argv', command: command.command, args: command.args },
        shellSetup: input.shellSetup,
        shellProfile,
        tmux,
      },
      platform,
      env,
    });
    logLocalPtySpawnWarnings(
      'TuiAgentsRuntime',
      resolved.warnings,
      { conversationId: input.conversationId },
      this.deps.logger
    );
    return { invocation: resolved.invocation };
  }

  private maybeRespawnAfterUnexpectedExit(
    session: TuiAgentSession,
    config: TuiSessionConfig,
    generation: number,
    info: PtyExitInfo
  ): boolean {
    if (config.input.tmux || config.intent === 'stopped') return false;
    if (!this.isUnexpectedExit(info)) return false;
    const current = this.configs.get(config.input.conversationId);
    if (!current || current.intent === 'stopped') return false;

    const attempts = this.unexpectedRespawns.get(config.input.conversationId) ?? 0;
    if (attempts >= MAX_UNEXPECTED_RESPAWNS) return false;
    this.unexpectedRespawns.set(config.input.conversationId, attempts + 1);
    setTimeout(() => {
      if (!this.isCurrentGeneration(config.input.conversationId, generation)) return;
      const active = this.sessions.get(config.input.conversationId);
      const latest = this.configs.get(config.input.conversationId);
      if (!active || active !== session || active.pty || !latest || latest.intent === 'stopped') {
        return;
      }
      const sessionId = this.currentProviderSessionId(
        config.input.conversationId,
        latest.input.sessionId
      );
      if (sessionId) {
        this.configs.set(config.input.conversationId, {
          ...latest,
          input: { ...latest.input, sessionId },
          intent: 'resume',
        });
      }
      void this.launchCurrentConfig(config.input.conversationId);
    }, RESPAWN_DELAY_MS);
    return true;
  }

  private isUnexpectedExit(info: PtyExitInfo): boolean {
    return info.exitCode !== 0 || info.signal !== null;
  }

  private async killTmuxForConfig(config: TuiSessionConfig | undefined): Promise<void> {
    if ((this.deps.platform ?? process.platform) === 'win32') return;
    let sessionName: string | undefined;
    if (config?.input.tmux) {
      const resolved = await resolveTmuxSession(this.deps.exec, {
        identity: config.input.tmux.identity,
        label: workspaceLabel(config.input.cwd),
      });
      sessionName = resolved.exists ? resolved.name : undefined;
    }
    if (!sessionName) return;
    await killTmuxSession(this.deps.exec, sessionName, (error) => {
      this.deps.logger.debug('TuiAgentsRuntime: tmux session not found or already stopped', {
        sessionName,
        error: String(error),
      });
    });
  }

  private normalizePlatformInput(input: TuiAgentStartInput): TuiAgentStartInput {
    if ((this.deps.platform ?? process.platform) !== 'win32' || !input.tmux) return input;
    const { tmux: _tmux, ...normalized } = input;
    return normalized;
  }

  private normalizePersistedInput(input: PersistedTuiAgentStartInput): TuiAgentStartInput {
    const { tmuxSessionName, ...current } = input;
    if (current.tmux || !tmuxSessionName) return this.normalizePlatformInput(current);
    const identity = decodeLegacyTmuxSessionName(tmuxSessionName);
    return this.normalizePlatformInput(identity ? { ...current, tmux: { identity } } : current);
  }
}

function workspaceLabel(path: string): string {
  return path.split(/[\\/]/u).filter(Boolean).at(-1) ?? 'workspace';
}

function tmuxActivityForInput(
  activity: ReadonlyMap<string, number>,
  input: Pick<TuiAgentStartInput, 'cwd' | 'tmux'>
): number | undefined {
  if (!input.tmux) return undefined;
  const byIdentity = activity.get(tmuxIdentityActivityKey(input.tmux.identity));
  return (
    byIdentity ??
    activity.get(makeTmuxSessionName(input.tmux.identity, workspaceLabel(input.cwd))) ??
    activity.get(makeLegacyTmuxSessionName(input.tmux.identity))
  );
}

function maxNullable(a: number | null, b: number | null | undefined): number | null {
  if (a === null) return b ?? null;
  if (b === null || b === undefined) return a;
  return Math.max(a, b);
}

function devServerKey(conversationId: string, server: Pick<ProcessTreeServer, 'port'>): string {
  return `${conversationId}:${server.port}`;
}
