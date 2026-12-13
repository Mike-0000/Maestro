import { spawn } from 'node:child_process';
import {
  buildAllowlistedAgentEnv,
  currentAgentEnvPlatform,
  mergeAgentEnvLayers,
} from '@emdash/core/primitives/agent-env/api';
import type { NativeInvocation } from '@emdash/core/primitives/exec/api';
import { createBoundExec, ExecError, planExecutableLaunch } from '@emdash/core/services/exec/api';
import { recordSpawn } from '@emdash/shared/perf';
import { applyCodexAccountEnv, type CodexAccountLaunch } from '../../api/node/codex-launch';
import type { CodexAppServerProcess } from './codex-app-server';

const CLI_TIMEOUT_MS = 15_000;

/** Codex prints `login status` on standard error, so both streams are kept. */
export type CodexCliResult = { exitCode: number | null; stdout: string; stderr: string };

/**
 * Runs the Codex CLI for an account: under the account's `CODEX_HOME` (and the shared
 * `CODEX_SQLITE_HOME`) for an extra account, or as the app would run Codex anyway for the
 * primary one (`launch` null). Arguments are fixed by the callers (`login status`, `logout`,
 * `--version`, `app-server`); nothing a user typed reaches them, and no shell is involved.
 */
export type CodexCliRunner = {
  /** Rejects only when the command could not be run at all; a non-zero exit is an answer. */
  run(args: string[], launch: CodexAccountLaunch | null): Promise<CodexCliResult>;
  /** A long-running child with piped standard streams (`app-server`). */
  spawn(args: string[], launch: CodexAccountLaunch | null): Promise<CodexAppServerProcess>;
};

export type CodexCliRunnerDeps = {
  /** Absolute path of the Codex CLI, or null when it is not installed. */
  resolveCli(): Promise<string | null>;
  /** The app's own environment; only the agent allowlist of it reaches the CLI. */
  processEnv: Readonly<Record<string, string | undefined>>;
  /** What the user set for Codex in Settings, applied over the allowlist. */
  providerEnv(): Promise<Record<string, string>>;
  homeDir: string;
  platform?: NodeJS.Platform;
};

export function createCodexCliRunner(deps: CodexCliRunnerDeps): CodexCliRunner {
  const platform = deps.platform ?? process.platform;
  const prepare = async (launch: CodexAccountLaunch | null) => {
    const cli = await deps.resolveCli();
    if (!cli) throw new Error('The Codex CLI is not installed');
    return { cli, env: await codexCliEnv(deps, launch) };
  };

  return {
    async run(args, launch) {
      const { cli, env } = await prepare(launch);
      try {
        const { stdout, stderr } = await createBoundExec({
          file: cli,
          cwd: deps.homeDir,
          env,
          platform,
        }).exec(args, { timeoutMs: CLI_TIMEOUT_MS, windowsHide: true, killSignal: 'SIGKILL' });
        return { exitCode: 0, stdout, stderr };
      } catch (error) {
        if (error instanceof ExecError && error.exitCode !== null) {
          return { exitCode: error.exitCode, stdout: error.stdout, stderr: error.stderr };
        }
        throw new Error('The Codex CLI could not be run', { cause: error });
      }
    },

    async spawn(args, launch) {
      const { cli, env } = await prepare(launch);
      const plan = planExecutableLaunch({
        platform,
        command: cli,
        args,
        cwd: deps.homeDir,
        env,
      });
      const child = childProcessLaunch(plan.invocation);
      recordSpawn('agent', child.executable);
      // The shared launch planner decided the program and arguments (a `.cmd` shim runs
      // through cmd.exe with its arguments quoted); no shell is asked to interpret anything.
      // `windowsHide` keeps a console window from opening next to the packaged app.
      return spawn(child.executable, child.args, {
        cwd: plan.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: child.windowsVerbatimArguments,
      });
    },
  };
}

/**
 * The child's whole environment: the agent allowlist of the app's environment, then the
 * user's Codex settings, then (for an extra account) the account's homes, with the API keys
 * that would outrank its sign-in removed.
 */
export async function codexCliEnv(
  deps: Pick<CodexCliRunnerDeps, 'processEnv' | 'providerEnv' | 'homeDir'>,
  launch: CodexAccountLaunch | null
): Promise<Record<string, string>> {
  const base = mergeAgentEnvLayers(
    currentAgentEnvPlatform(),
    buildAllowlistedAgentEnv(deps.processEnv, { homeDir: deps.homeDir }),
    await deps.providerEnv()
  );
  // `applyCodexAccountEnv` drops the overrides from the variables it is given; this is the
  // whole environment, so dropping a name here removes it for good.
  return launch ? applyCodexAccountEnv(base, launch).env : base;
}

/**
 * The spawn arguments for a planned invocation. The same mapping as `toChildProcessLaunch` in
 * `@emdash/core` (`primitives/exec/node`), which that package does not export to the app.
 */
function childProcessLaunch(invocation: NativeInvocation): {
  executable: string;
  args: string[];
  windowsVerbatimArguments: boolean;
} {
  switch (invocation.kind) {
    case 'argv':
      return {
        executable: invocation.executable,
        args: [...invocation.argv],
        windowsVerbatimArguments: false,
      };
    case 'windows-command-line':
      return {
        executable: invocation.executable,
        args: [invocation.rawArguments],
        windowsVerbatimArguments: true,
      };
  }
}
