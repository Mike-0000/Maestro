import type { CommandContext } from '@emdash/core/services/agent-plugins/api/plugins';
import {
  definePlugin,
  registerPluginBehavior,
} from '@emdash/core/services/agent-plugins/api/plugins';
import {
  buildStandardCommand,
  createFileDropPlugin,
  passthroughMcpAdapter,
} from '@emdash/core/services/agent-plugins/api/plugins/helpers';
import { envConfigRoot } from '@emdash/core/services/agent-plugins/api/plugins/helpers';
import { createNativeAcpBehavior } from '../../helpers/acp-stdio';
import {
  MAESTRO_CONDUCTOR_POLICY,
  MAESTRO_FILE_TOOLS_POLICY,
  MAESTRO_OMP_PEERS_POLICY,
} from '../../helpers/maestro-guidance';
import { ompAuthStatus } from './auth';
import { icon } from './icon';
import { OH_MY_PI_EXTENSION_CONTENT } from './plugin-file';

const OH_MY_PI_EXTENSION_PATH = 'extensions/emdash-hook.ts';

/** Everything Maestro appends to Oh My Pi's system prompt. */
export const OMP_SYSTEM_PROMPT_APPEND = `${MAESTRO_CONDUCTOR_POLICY} ${MAESTRO_OMP_PEERS_POLICY} ${MAESTRO_FILE_TOOLS_POLICY}`;

const SYSTEM_PROMPT_FLAG = /^--(append-)?system-prompt(-template)?(=|$)/;

/**
 * Puts Maestro's guidance ahead of the user's extra args, in the `=` form so the text stays one
 * argument (and never reads as the initial prompt). A user who sets their own system prompt in
 * "Additional parameters" keeps it untouched. OMP reads an `--append-system-prompt` value that
 * names an existing file as that file; this text never does.
 */
export function withMaestroGuidance(extraArgs: string[] = []): string[] {
  if (extraArgs.some((arg) => SYSTEM_PROMPT_FLAG.test(arg))) return extraArgs;
  return [`--append-system-prompt=${OMP_SYSTEM_PROMPT_APPEND}`, ...extraArgs];
}

export const plugin = definePlugin(
  {
    id: 'oh-my-pi',
    name: 'Oh My Pi',
    description:
      'Terminal-first coding agent with LSP, debugger, subagents, browser tools, and ACP support.',
    websiteUrl: 'https://omp.sh',
  },
  {
    acp: {
      kind: 'supported',
    },
    auth: {
      kind: 'supported',
      methods: [
        {
          kind: 'cli-login',
          id: 'omp-login-openai-codex',
          name: 'Sign in with ChatGPT',
          args: ['login', 'openai-codex'],
          description: 'Open the Oh My Pi ChatGPT sign-in in a terminal.',
        },
      ],
    },
    hooks: {
      kind: 'plugin',
      scope: 'global',
      // 'start' comes from the root session's agent_start, so "working" follows omp's own turns
      // rather than any Enter typed into its terminal (menus, selectors).
      supportedEvents: ['session', 'start', 'stop'],
    },
    hostDependency: {
      id: 'oh-my-pi',
      binaryNames: ['omp'],
      installCommands: {
        macos: [
          {
            method: 'curl',
            command: 'curl -fsSL https://omp.sh/install | sh',
            recommended: true,
          },
          {
            method: 'homebrew',
            command: 'brew install can1357/tap/omp',
            updateCommand: 'brew upgrade can1357/tap/omp',
            uninstallCommand: 'brew uninstall can1357/tap/omp',
          },
          {
            method: 'other',
            label: 'Bun',
            command: 'bun install -g @oh-my-pi/pi-coding-agent',
            updateCommand: 'bun install -g @oh-my-pi/pi-coding-agent',
            uninstallCommand: 'bun remove -g @oh-my-pi/pi-coding-agent',
          },
        ],
        linux: [
          {
            method: 'curl',
            command: 'curl -fsSL https://omp.sh/install | sh',
            recommended: true,
          },
          {
            method: 'other',
            label: 'Bun',
            command: 'bun install -g @oh-my-pi/pi-coding-agent',
            updateCommand: 'bun install -g @oh-my-pi/pi-coding-agent',
            uninstallCommand: 'bun remove -g @oh-my-pi/pi-coding-agent',
          },
        ],
        windows: [
          {
            method: 'powershell',
            command: 'irm https://omp.sh/install.ps1 | iex',
            recommended: true,
          },
          {
            method: 'other',
            label: 'Bun',
            command: 'bun install -g @oh-my-pi/pi-coding-agent',
            updateCommand: 'bun install -g @oh-my-pi/pi-coding-agent',
            uninstallCommand: 'bun remove -g @oh-my-pi/pi-coding-agent',
          },
        ],
      },
      installDocs: 'https://omp.sh/docs/quickstart',
      updates: {
        kind: 'supported',
        releaseSource: { kind: 'github', repo: 'can1357/oh-my-pi' },
        update: { kind: 'package-manager' },
      },
      uninstall: { kind: 'package-manager' },
    },
    mcp: {
      kind: 'supported',
      scope: 'global',
      supportedTransports: ['stdio', 'http'],
    },
    plugins: {
      kind: 'file-drop',
      scope: 'global',
    },
    prompt: {
      kind: 'argv',
      flag: '',
    },
    sessions: {
      kind: 'resumable',
    },
  },
  { icon }
);

export const provider = registerPluginBehavior(plugin, {
  acp: createNativeAcpBehavior(() => ({
    args: ['acp'],
  })),
  auth: {
    checkStatus: ompAuthStatus,
  },
  prompt: {
    buildCommand: (ctx: CommandContext) =>
      buildStandardCommand(
        { ...ctx, extraArgs: withMaestroGuidance(ctx.extraArgs) },
        {
          initialPromptFlag: '',
          resumeFlag: '--session',
          sessionIdFlag: '--session',
          sessionIdOnResumeOnly: true,
          modelFlag: '--model',
        }
      ),
  },
  mcp: {
    // OMP's user MCP file (<agent dir>/mcp.json) uses the canonical `mcpServers` shape.
    ...passthroughMcpAdapter('.omp/agent/mcp.json'),
    // OMP has no per-invocation MCP flag, but every `--extension` directory is also an extension
    // package whose `mcp.json` it loads. The host's per-session directory holds only that file,
    // so nothing is written to the worktree or the OMP config and the token stays out of argv.
    // The `=` form keeps the path a single argument.
    sessionArgs: (launch) => {
      const dir = launch.configPath.replace(/[\\/][^\\/]*$/, '');
      return dir && dir !== launch.configPath ? [`--extension=${dir}`] : [];
    },
  },
  plugins: createFileDropPlugin({
    // OMP's documented hierarchy: PI_CODING_AGENT_DIR points at the agent dir
    // directly; otherwise PI_CONFIG_DIR overrides the `.omp` config dir and
    // the `agent` subdirectory is appended.
    resolveConfigRoot: (context) =>
      context.env.PI_CODING_AGENT_DIR
        ? envConfigRoot('PI_CODING_AGENT_DIR', '.omp/agent')(context)
        : `${envConfigRoot('PI_CONFIG_DIR', '.omp')(context)}/agent`,
    relativePath: OH_MY_PI_EXTENSION_PATH,
    content: OH_MY_PI_EXTENSION_CONTENT,
  }),
});
