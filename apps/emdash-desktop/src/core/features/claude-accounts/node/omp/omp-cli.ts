import {
  buildAllowlistedAgentEnv,
  currentAgentEnvPlatform,
  mergeAgentEnvLayers,
} from '@emdash/core/primitives/agent-env/api';
import { createBoundExec, ExecError } from '@emdash/core/services/exec/api';
import { applyOmpAccountEnv, OMP_CHATGPT_PROVIDER } from '../../api/node/omp-launch';

/**
 * The only Oh My Pi CLI commands Maestro runs for the accounts feature, with their fixed
 * arguments and time limits. Nothing a user typed reaches them, no shell is involved, and none
 * of them signs in, prints a credential or writes Oh My Pi's store: `usage` and `config get`
 * read, `usage invalidate` drops Oh My Pi's own usage cache, and `dry-balance` resolves accounts
 * without calling a model.
 */
export const OMP_CLI_COMMANDS = {
  usage: { args: ['usage', '--json', '-p', OMP_CHATGPT_PROVIDER], timeoutMs: 20_000 },
  'usage-invalidate': {
    args: ['usage', 'invalidate', '-p', OMP_CHATGPT_PROVIDER],
    timeoutMs: 5_000,
  },
  version: { args: ['--version'], timeoutMs: 5_000 },
  'dry-balance': { args: ['dry-balance', '--count', '1', '--json'], timeoutMs: 15_000 },
  'user-policies': { args: ['config', 'get', 'auth.accountPolicies', '--json'], timeoutMs: 5_000 },
} as const satisfies Record<string, { args: readonly string[]; timeoutMs: number }>;

export type OmpCliCommand = keyof typeof OMP_CLI_COMMANDS;

export type OmpCliResult = { exitCode: number | null; stdout: string; stderr: string };

export type OmpCliRunOptions = {
  /**
   * An overlay to load for this run, added to `PI_CONFIG_FILES` exactly as a launch adds it.
   * Used by `dry-balance` to check that Oh My Pi accepts an overlay.
   */
  overlayPath?: string;
};

export type OmpCliRunner = {
  /**
   * Runs one of {@link OMP_CLI_COMMANDS}. Rejects only when the command could not be run at
   * all or ran out of time (the child is killed); a non-zero exit is an answer.
   */
  run(command: OmpCliCommand, options?: OmpCliRunOptions): Promise<OmpCliResult>;
  /** The environment the CLI runs with (and that tells where Oh My Pi keeps its sessions). */
  env(): Promise<Record<string, string>>;
};

export type OmpCliRunnerDeps = {
  /** Absolute path of the `omp` CLI (host dependency `oh-my-pi`), or null when not installed. */
  resolveCli(): Promise<string | null>;
  /** The app's own environment; only the agent allowlist of it reaches the CLI. */
  processEnv: Readonly<Record<string, string | undefined>>;
  /** What the user set for Oh My Pi in Settings, applied over the allowlist. */
  providerEnv(): Promise<Record<string, string>>;
  homeDir: string;
  platform?: NodeJS.Platform;
};

export function createOmpCliRunner(deps: OmpCliRunnerDeps): OmpCliRunner {
  const platform = deps.platform ?? process.platform;
  return {
    env: () => ompCliEnv(deps),
    async run(command, options = {}) {
      // Looked up in the table so no other subcommand can ever be run through here.
      const spec = Object.hasOwn(OMP_CLI_COMMANDS, command) ? OMP_CLI_COMMANDS[command] : null;
      if (!spec) throw new Error('Not an Oh My Pi command Maestro runs');
      const cli = await deps.resolveCli();
      if (!cli) throw new Error('The Oh My Pi CLI is not installed');
      let env = await ompCliEnv(deps);
      if (options.overlayPath) {
        env = applyOmpAccountEnv(
          env,
          { accountId: 'check', overlayPath: options.overlayPath },
          deps.processEnv.PI_CONFIG_FILES,
          platform === 'win32' ? ';' : ':'
        ).env;
      }
      try {
        const { stdout, stderr } = await createBoundExec({
          file: cli,
          cwd: deps.homeDir,
          env,
          platform,
        }).exec([...spec.args], {
          timeoutMs: spec.timeoutMs,
          windowsHide: true,
          killSignal: 'SIGKILL',
        });
        return { exitCode: 0, stdout, stderr };
      } catch (error) {
        if (error instanceof ExecError && error.exitCode !== null) {
          return { exitCode: error.exitCode, stdout: error.stdout, stderr: error.stderr };
        }
        throw new Error('The Oh My Pi CLI could not be run', { cause: error });
      }
    },
  };
}

/** The agent allowlist of the app's environment, then the user's Oh My Pi settings. */
export async function ompCliEnv(
  deps: Pick<OmpCliRunnerDeps, 'processEnv' | 'providerEnv' | 'homeDir'>
): Promise<Record<string, string>> {
  return mergeAgentEnvLayers(
    currentAgentEnvPlatform(),
    buildAllowlistedAgentEnv(deps.processEnv, { homeDir: deps.homeDir }),
    await deps.providerEnv()
  );
}
