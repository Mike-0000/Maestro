import type { SettingsPageTab } from '@core/features/settings/contributions/views';
import { settingsPageContributions } from '@core/manifests/browser/settings-page-contributions';
import { detectPlatformContext } from '@core/primitives/keybindings/api';

export type SettingsSearchEntry = {
  /** Stable kebab-case id; for SettingRow-backed settings it equals slugifySettingLabel(label). */
  id: string;
  /** The visible label of the setting in the UI. */
  label: string;
  tab: Exclude<SettingsPageTab, 'docs'>;
  description?: string;
  /** Extra terms (synonyms, provider names) that should also match this entry. */
  keywords?: string[];
};

/** Derives a stable search-entry id from a visible label. */
export function slugifySettingLabel(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

const trayIconLabel =
  detectPlatformContext().os === 'mac'
    ? 'Show Maestro in the menu bar'
    : 'Show Maestro in the system tray';

export const SETTINGS_SEARCH_INDEX: SettingsSearchEntry[] = [
  // Voice & Conductor
  {
    id: 'chorus-api-keys',
    label: 'Voice & conductor API keys',
    tab: 'chorus',
    description:
      'Keys for the conductor, speech-to-text, the Grok Voice line, and optional Gemini speech output.',
    keywords: [
      'anthropic',
      'claude',
      'openai',
      'deepgram',
      'gemini',
      'xai',
      'grok',
      'tts',
      'api key',
      'voice',
    ],
  },
  {
    id: 'chorus-speech-engine',
    label: 'Speech-to-text engine',
    tab: 'chorus',
    description: 'Transcribe with OpenAI, Deepgram, or a local whisper.cpp server.',
    keywords: ['stt', 'whisper', 'microphone', 'dictation', 'push to talk', 'shortcut'],
  },
  {
    id: 'chorus-spoken-output',
    label: 'Voice for replies',
    tab: 'chorus',
    description: 'Read replies aloud with the Windows voice, Kitten Mini, or a Gemini voice.',
    keywords: [
      'spoken output',
      'tts',
      'text to speech',
      'gemini',
      'openrouter',
      'vertex',
      'google cloud',
      'custom voice',
      'kitten',
      'model',
      'spoken replies',
      'voice',
    ],
  },
  {
    id: 'chorus-conductor',
    label: 'Conductor',
    tab: 'chorus',
    description: 'Model, reasoning effort, plans, calls from agents, and the daily token budget.',
    keywords: ['model', 'effort', 'plan', 'budget', 'tokens', 'calls', 'answer', 'pick up'],
  },
  {
    id: 'spawn-windows-in-a-project-sub-canvas',
    // The id keeps the old label's slug, so links to this entry still resolve.
    label: "Open new windows in their project's region",
    tab: 'chorus',
    description: 'New agents and browsers go to a region named after their project.',
    keywords: ['canvas', 'region', 'sub-canvas', 'subcanvas', 'project', 'spawn', 'group'],
  },
  // Media generation
  {
    id: 'media-generation',
    label: 'Media generation',
    tab: 'media',
    description:
      'Let agents generate images and video through OpenRouter, with models and a daily limit.',
    keywords: ['image', 'video', 'openrouter', 'generate', 'review'],
  },
  // General
  {
    id: 'version',
    label: 'Version',
    tab: 'general',
    description: 'App version and updates.',
    keywords: ['update', 'upgrade', 'restart', 'release'],
  },
  {
    id: 'usage-data',
    label: 'Usage data',
    tab: 'general',
    description: 'Help improve Maestro by sending anonymous usage data.',
    keywords: ['analytics', 'posthog', 'privacy', 'telemetry', 'tracking'],
  },
  {
    id: 'auto-generate-task-names',
    label: 'Auto-generate task names',
    tab: 'general',
    description: 'Automatically suggests a task name when creating a new task.',
  },
  {
    id: 'auto-approve-by-default',
    label: 'Auto-approve by default',
    tab: 'general',
    description: 'Skip permission prompts for supported agents when creating new tasks.',
    keywords: ['permissions', 'yolo'],
  },
  {
    id: 'auto-trust-worktree-directories',
    label: 'Auto-trust worktree directories',
    tab: 'general',
    description: 'Skip the folder trust prompt in supported CLIs for new tasks.',
    keywords: ['trust', 'claude code', 'copilot'],
  },
  {
    id: 'create-branch-and-worktree-by-default',
    label: 'Create branch and worktree by default',
    tab: 'general',
    description: 'Start new From Branch tasks in a dedicated task branch and worktree.',
    keywords: ['git'],
  },
  {
    id: 'preserve-task-name-capitalization',
    label: 'Preserve task name capitalization',
    tab: 'general',
    description: 'Keep uppercase letters in generated and manually entered task names.',
    keywords: ['lowercase', 'uppercase'],
  },
  {
    id: 'include-issue-context-by-default',
    label: 'Include issue context by default',
    tab: 'general',
    description: 'Add the selected issue to the initial agent prompt.',
  },
  {
    id: 'enable-tmux',
    label: 'Enable tmux',
    tab: 'general',
    description: 'Run agent sessions and terminals in tmux sessions by default.',
    keywords: ['multiplexer'],
  },
  {
    id: 'notifications',
    label: 'Notifications',
    tab: 'general',
    description: 'Get notified when agents need your attention.',
    keywords: ['alerts'],
  },
  {
    id: 'sound',
    label: 'Sound',
    tab: 'general',
    description: 'Play audio cues for agent events.',
    keywords: ['audio', 'notifications'],
  },
  {
    id: 'custom-sound',
    label: 'Custom sound',
    tab: 'general',
    description: 'Use an audio file instead of the built-in cue.',
    keywords: ['audio', 'notifications'],
  },
  {
    id: 'sound-timing',
    label: 'Sound timing',
    tab: 'general',
    description: 'When to play sounds.',
    keywords: ['audio', 'notifications', 'unfocused'],
  },
  {
    id: 'os-notifications',
    label: 'OS notifications',
    tab: 'general',
    description: 'Show system banners when agents need attention or finish.',
    keywords: ['banner', 'system'],
  },
  {
    id: 'emdash-account',
    label: 'Emdash account',
    tab: 'general',
    description: 'Create an Emdash account to automatically connect GitHub using OAuth2.',
    keywords: ['sign in', 'sign out', 'login', 'logout', 'oauth'],
  },

  // Agents
  {
    id: 'agents',
    label: 'Agents',
    tab: 'clis-models',
    description: 'Manage installed CLI agents and their configuration.',
    keywords: ['claude', 'codex', 'copilot', 'cursor', 'gemini', 'cli'],
  },
  {
    id: 'claude-accounts',
    label: 'Claude accounts',
    tab: 'claude-accounts',
    description: 'Sign in to more than one Claude subscription and pick the one new agents use.',
    keywords: [
      'subscription',
      'login',
      'sign in',
      'default account',
      'switch account',
      'max',
      'pro',
    ],
  },
  {
    id: 'claude-usage',
    label: 'Claude usage',
    tab: 'claude-accounts',
    description: 'Weekly and 5-hour usage for each Claude account.',
    keywords: ['limits', 'quota', 'weekly', 'reset', 'opus', 'sonnet'],
  },
  {
    id: 'codex-accounts',
    label: 'ChatGPT accounts',
    tab: 'codex-accounts',
    description:
      'Sign in to more than one ChatGPT subscription for Codex and pick the one new agents use.',
    keywords: [
      'codex',
      'openai',
      'subscription',
      'login',
      'sign in',
      'default account',
      'switch account',
      'plus',
      'pro',
    ],
  },
  {
    id: 'codex-usage',
    label: 'ChatGPT usage',
    tab: 'codex-accounts',
    description: 'Weekly and 5-hour usage for each ChatGPT account.',
    keywords: ['codex', 'limits', 'quota', 'weekly', 'reset'],
  },
  {
    id: 'omp-accounts',
    label: 'Oh My Pi accounts',
    tab: 'omp-accounts',
    description:
      'Choose the preferred ChatGPT account for Oh My Pi agents; Oh My Pi uses another only while it is at its limit.',
    keywords: [
      'oh my pi',
      'omp',
      'chatgpt',
      'openai',
      'preferred account',
      'subscription',
      'login',
      'sign in',
      'default account',
      'switch account',
      'automatic',
    ],
  },
  {
    id: 'omp-usage',
    label: 'Oh My Pi usage',
    tab: 'omp-accounts',
    description: "Weekly and 5-hour usage for each of Oh My Pi's ChatGPT accounts.",
    keywords: ['oh my pi', 'omp', 'chatgpt', 'limits', 'quota', 'weekly', 'reset'],
  },
  {
    id: 'mcp',
    label: 'MCP',
    tab: 'mcp',
    description: 'Manage local MCP servers available to agents.',
    keywords: ['model context protocol', 'servers', 'tools'],
  },
  {
    id: 'skills',
    label: 'Skills',
    tab: 'skills',
    description: 'Manage reusable local agent skills.',
    keywords: ['skill modules', 'agents'],
  },
  {
    id: 'addons',
    label: 'Add-ons',
    tab: 'addons',
    description: 'Install skills, worker agents, and instructions into your coding agents.',
    keywords: ['vibe', 'director mode', 'claude.md', 'instructions', 'sub-agents'],
  },

  // Integrations
  {
    id: 'integrations',
    label: 'Integrations',
    tab: 'integrations',
    description: 'Connect issue trackers and source control providers.',
    keywords: ['github', 'gitlab', 'linear', 'jira', 'issues', 'connect'],
  },

  // Connections
  {
    id: 'ssh-connections',
    label: 'Machines',
    tab: 'connections',
    description: 'Reusable remote hosts for SSH projects.',
    keywords: ['remote', 'host'],
  },

  // Remote access
  {
    id: 'remote-access',
    label: 'Remote access',
    tab: 'remote-access',
    description: "Reach this computer's agents from your phone or another computer.",
    keywords: [
      'phone',
      'mobile',
      'browser',
      'pair',
      'pairing code',
      'devices',
      'tailscale',
      'port',
    ],
  },
  {
    id: 'request-triggers',
    label: 'Request triggers',
    tab: 'remote-access',
    description: 'Let another service start agents on this computer over HTTP.',
    keywords: ['api', 'token', 'webhook', 'automation', 'on demand'],
  },

  // Repository
  {
    id: 'branch-prefix',
    label: 'Branch prefix',
    tab: 'repository',
    description: 'Leave empty to create branches without a prefix.',
    keywords: ['git'],
  },
  {
    id: 'random-branch-suffix',
    label: 'Random branch suffix',
    tab: 'repository',
    description: 'Add a random suffix to branch names.',
    keywords: ['git'],
  },
  {
    id: 'auto-push-on-create',
    label: 'Auto-push on create',
    tab: 'repository',
    description: 'Push the new branch to the selected project remote and set upstream.',
    keywords: ['git', 'remote', 'upstream'],
  },
  // Local workspaces
  {
    id: 'task-worktree-storage',
    label: 'Workspaces',
    tab: 'workspaces-local',
    description: 'Review task worktree usage and remove stale task worktrees.',
    keywords: ['disk', 'cleanup', 'storage', 'worktrees'],
  },

  // Conversations
  {
    id: 'conversations',
    label: 'Conversations',
    tab: 'conversations',
    description: 'Every conversation record on this machine, including unlinked ones.',
    keywords: ['chats', 'sessions', 'orphaned', 'history', 'agents'],
  },

  // Prompts
  {
    id: 'prompts',
    label: 'Prompts',
    tab: 'prompts',
    description: 'Manage reusable prompts for tasks and conversations.',
    keywords: ['prompt library', 'snippets'],
  },

  // System
  {
    id: 'system',
    label: 'System',
    tab: 'system',
    description: 'Review local resource utilization and system dependencies.',
    keywords: ['cpu', 'memory', 'disk', 'dependencies', 'git', 'tmux'],
  },

  // Interface
  {
    id: slugifySettingLabel(trayIconLabel),
    label: trayIconLabel,
    tab: 'interface',
    description: 'Keep quick access to Maestro while agents run in the background.',
    keywords: ['menu bar', 'system tray', 'task bar', 'icon', 'hide', 'disable'],
  },
  {
    id: 'color-mode',
    label: 'Color mode',
    tab: 'interface',
    description: 'Choose how Maestro looks.',
    keywords: ['theme', 'dark mode', 'light mode', 'appearance', 'system'],
  },
  {
    id: 'default-terminal-shell',
    label: 'Default terminal shell',
    tab: 'interface',
    description: 'Used for new local terminals.',
    keywords: ['bash', 'zsh', 'fish'],
  },
  {
    id: 'terminal-font',
    label: 'Terminal font',
    tab: 'interface',
    description: 'Choose the font family for the terminal.',
    keywords: ['font family', 'menlo'],
  },
  {
    id: 'terminal-font-size',
    label: 'Terminal font size',
    tab: 'interface',
    description: 'Adjust the font size used by terminal sessions and CLI agents.',
    keywords: ['text size', 'zoom'],
  },
  {
    id: 'auto-copy-selected-text',
    label: 'Auto-copy selected text',
    tab: 'interface',
    description: 'Automatically copy text to clipboard when you select it in the terminal.',
    keywords: ['clipboard', 'terminal'],
  },
  {
    id: 'use-option-as-meta-key',
    label: 'Use Option as Meta key',
    tab: 'interface',
    description: 'Treat the Option key as the Meta key in the terminal.',
    keywords: ['macos', 'alt', 'terminal'],
  },
  {
    id: 'left-sidebar-line-changes',
    label: 'Sidebar line changes',
    tab: 'interface',
    description: 'Show added and removed line counts for tasks in the left sidebar.',
    keywords: ['diff'],
  },
  {
    id: 'left-sidebar-pr-status',
    label: 'Sidebar pull request status',
    tab: 'interface',
    description: 'Show the merge and check state of task pull requests in the left sidebar.',
    keywords: ['pull request', 'pr', 'github'],
  },
  {
    id: 'left-sidebar-timestamps',
    label: 'Sidebar timestamps',
    tab: 'interface',
    description: 'Show the relative task timestamp in the left sidebar.',
    keywords: ['time'],
  },
  {
    id: 'resource-monitor',
    label: 'Resource monitor',
    tab: 'interface',
    description: 'Track CPU and memory usage for running agents.',
    keywords: ['cpu', 'memory', 'performance'],
  },
  {
    id: 'context-bar',
    label: 'Hide the context bar',
    tab: 'interface',
    description: 'Remove the on-screen context trigger.',
    keywords: ['context bar'],
  },
  {
    id: 'keyboard-shortcuts',
    label: 'Keyboard shortcuts',
    tab: 'interface',
    description: 'Rebind, reset, or remove app keyboard shortcuts.',
    keywords: ['hotkeys', 'keybindings', 'rebind'],
  },
  {
    id: 'open-in-tools',
    label: 'Open in menu',
    tab: 'interface',
    description: 'Show or hide installed editors and tools in the Open in menu.',
    keywords: ['open in', 'editor', 'hidden tools'],
  },
  // Browser
  {
    id: 'default-browser-profile',
    label: 'Default browser profile',
    tab: 'browser',
    description: 'New browser tabs open with this profile.',
    keywords: ['isolated'],
  },
  {
    id: 'disable-cors-for-localhost',
    label: 'Disable CORS for localhost',
    tab: 'browser',
    description: 'Allow localhost pages in Maestro browser tabs to call APIs without CORS headers.',
    keywords: ['cross-origin'],
  },
  {
    id: 'browser-profiles',
    label: 'Browser profiles',
    tab: 'browser',
    description: 'Each profile keeps its own cookies and logins, shared across tasks.',
    keywords: ['cookies', 'logins'],
  },
  {
    id: 'browsing-data',
    label: 'Browsing data',
    tab: 'browser',
    description: 'Clear cookies, cached files, and site data from the in-app browser.',
    keywords: ['cookies', 'cache', 'clear', 'site data'],
  },
];

function normalizeQuery(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

function entryMatchesTokens(entry: SettingsSearchEntry, tokens: string[]): boolean {
  const haystack = [entry.label, entry.description ?? '', ...(entry.keywords ?? [])]
    .join(' ')
    .toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

/** All index entries matching the query. An empty/whitespace query matches nothing. */
export function searchSettings(
  query: string,
  index: SettingsSearchEntry[] = SETTINGS_SEARCH_INDEX
): SettingsSearchEntry[] {
  const tokens = normalizeQuery(query);
  if (tokens.length === 0) return [];
  return index.filter((entry) => entryMatchesTokens(entry, tokens));
}

/** Tabs containing at least one match, in sidebar order. */
export function matchedTabsForQuery(
  query: string,
  index: SettingsSearchEntry[] = SETTINGS_SEARCH_INDEX
): SettingsPageTab[] {
  const matchedTabs = new Set(searchSettings(query, index).map((entry) => entry.tab));
  return settingsPageContributions
    .filter((page) => matchedTabs.has(page.id))
    .map((page) => page.id);
}
