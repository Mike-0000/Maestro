import type { EnvSource } from '#primitives/exec/api';
import { createBoundExec, type BoundExec } from '#services/exec/api';

/** `git rev-parse` work-tree detection. */
export const GIT_DETECT_TIMEOUT_MS = 10_000;
/** One `git ls-files` listing of a root or of a batch of subtrees. */
export const GIT_LIST_TIMEOUT_MS = 120_000;
/** One `git check-ignore` batch. */
export const GIT_CHECK_IGNORE_TIMEOUT_MS = 30_000;

/**
 * Repository-selection variables from the user's environment would point every command at
 * another repository (they are set inside git hooks, for example). Each root is resolved from
 * its own working directory instead.
 */
const REPOSITORY_OVERRIDE_VARIABLES = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_PREFIX',
  'GIT_NAMESPACE',
] as const;

/**
 * Prepended to every listing invocation. A repository's own config could name an fsmonitor hook,
 * which git would run as a command while listing; listing never needs one.
 */
export const LISTING_GIT_CONFIG_ARGS: readonly string[] = ['-c', 'core.fsmonitor=false'];

/**
 * Git for path listing: argv only, never a shell. The user's shell env is the base (git needs
 * PATH, HOME and its config), every prompt channel is disabled, the locale is fixed so parsed
 * output is stable, read-only commands never take optional index locks, and pathspecs are
 * literal so file names with glob characters address exactly one path.
 */
export function createListingGitExec(options: {
  cwd: string;
  env: EnvSource;
  gitExecutable?: string;
}): BoundExec {
  const source = options.env;
  const base = createBoundExec({
    file: options.gitExecutable ?? 'git',
    cwd: options.cwd,
    env: async () => {
      const env: NodeJS.ProcessEnv = { ...(await source()) };
      for (const name of REPOSITORY_OVERRIDE_VARIABLES) delete env[name];
      return {
        ...env,
        LC_ALL: 'C',
        LANG: 'C',
        LANGUAGE: 'C',
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        GIT_ASKPASS: '',
        SSH_ASKPASS: '',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_LITERAL_PATHSPECS: '1',
      };
    },
  });
  return withListingGitConfig(base);
}

/** Prefixes every invocation of `base` (and of its `withCwd` copies) with the listing config. */
export function withListingGitConfig(base: BoundExec): BoundExec {
  const args = (rest: readonly string[]): string[] => [...LISTING_GIT_CONFIG_ARGS, ...rest];
  return {
    file: base.file,
    cwd: base.cwd,
    env: base.env,
    exec: (rest, options) => base.exec(args(rest), options),
    execStreaming: (rest, onStdout, options) => base.execStreaming(args(rest), onStdout, options),
    execBuffer: (rest, options) => base.execBuffer(args(rest), options),
    spawn: (rest, options) => base.spawn(args(rest), options),
    withCwd: (cwd) => withListingGitConfig(base.withCwd(cwd)),
  };
}

/**
 * `git check-ignore` rejects literal pathspec magic ("pathspec magic not supported by this
 * command: 'literal'"), so its invocations switch the literal mode back off.
 */
export const CHECK_IGNORE_ENV: NodeJS.ProcessEnv = { GIT_LITERAL_PATHSPECS: '0' };
