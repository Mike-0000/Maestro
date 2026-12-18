import { readFile as readFileFromDisk } from 'node:fs/promises';
import path from 'node:path';
import ignore, { type Ignore } from 'ignore';
import { portableRelativePathParts, type PortableRelativePath } from '#primitives/path/api';
import { nodeErrorCode } from '../../node-errors';

/** Per-directory ignore files, read in this order; later rules win within one directory. */
export const IGNORE_FILE_NAMES = ['.gitignore', '.ignore'] as const;

export type IgnoreRulesOptions = Readonly<{
  /** Canonical native root the rules are evaluated against. */
  rootPath: string;
  /** Pattern case folding. Default: on for win32 and darwin, as git's `core.ignorecase`. */
  caseInsensitive?: boolean;
  readFile?: (filePath: string) => Promise<string>;
  onError?: (context: string, error: unknown) => void;
}>;

/**
 * Gitignore semantics for a walked tree: `<root>/.git/info/exclude`, then for every directory
 * from the root down its `.gitignore` and `.ignore`. A path is tested against each level with a
 * path relative to that level; the deepest level with a matching rule decides, and a matching
 * negation (`!keep.log`) re-includes. Like git, a file below an ignored directory cannot be
 * re-included: callers prune ignored directories (or ask `hasIgnoredAncestor`).
 */
export class IgnoreRules {
  private readonly rootPath: string;
  private readonly caseInsensitive: boolean;
  private readonly readFile: (filePath: string) => Promise<string>;
  private readonly onError: ((context: string, error: unknown) => void) | undefined;
  /** Directory -> its compiled rules, `null` when it has none. Keys are folded when needed. */
  private readonly levels = new Map<string, Ignore | null>();
  private readonly pending = new Map<string, Promise<void>>();
  private rootExtras: Promise<void> | undefined;
  private resolvedRootExtras: Ignore | null = null;
  private reportedReadError = false;

  constructor(options: IgnoreRulesOptions) {
    this.rootPath = options.rootPath;
    this.caseInsensitive =
      options.caseInsensitive ?? (process.platform === 'win32' || process.platform === 'darwin');
    this.readFile = options.readFile ?? ((filePath) => readFileFromDisk(filePath, 'utf8'));
    this.onError = options.onError;
  }

  /** Loads `<root>/.git/info/exclude` once; must run before any evaluation. */
  async loadRootExtras(): Promise<void> {
    this.rootExtras ??= this.readRules([path.join(this.rootPath, '.git', 'info', 'exclude')]).then(
      (rules) => {
        this.resolvedRootExtras = rules;
      }
    );
    await this.rootExtras;
  }

  /**
   * Loads one directory's ignore files. `present` names the ignore files a directory listing
   * showed, so the walker never issues reads that can only fail with ENOENT; without it both
   * files are tried.
   */
  async loadDirectory(
    directory: PortableRelativePath,
    present: readonly string[] = IGNORE_FILE_NAMES
  ): Promise<void> {
    const key = this.key(directory);
    if (this.levels.has(key)) return;
    let loading = this.pending.get(key);
    if (!loading) {
      const files = IGNORE_FILE_NAMES.filter((name) => present.includes(name)).map((name) =>
        path.join(this.rootPath, ...portableRelativePathParts(directory), name)
      );
      loading = this.readRules(files).then((rules) => {
        this.levels.set(key, rules);
        this.pending.delete(key);
      });
      this.pending.set(key, loading);
    }
    await loading;
  }

  /** Loads the rules of every directory that can affect `target` (its ancestors and the root). */
  async loadAncestors(target: PortableRelativePath): Promise<void> {
    await this.loadRootExtras();
    const parts = portableRelativePathParts(target);
    const directories: PortableRelativePath[] = [''] as PortableRelativePath[];
    for (let index = 1; index < parts.length; index += 1) {
      directories.push(parts.slice(0, index).join('/') as PortableRelativePath);
    }
    await Promise.all(directories.map((directory) => this.loadDirectory(directory)));
  }

  /**
   * Evaluates `target` itself against the loaded levels above it. Ancestors are not evaluated:
   * the walker never descends into an ignored directory.
   */
  isIgnored(target: PortableRelativePath, isDirectory: boolean): boolean {
    if (target === '') return false;
    const parts = portableRelativePathParts(target);
    const suffix = isDirectory ? '/' : '';
    let ignored = this.testLevel(this.resolvedRootExtras, target + suffix) ?? false;
    for (let depth = 0; depth < parts.length; depth += 1) {
      const directory = parts.slice(0, depth).join('/');
      const rules = this.levels.get(this.key(directory));
      if (!rules) continue;
      const result = this.testLevel(rules, parts.slice(depth).join('/') + suffix);
      if (result !== undefined) ignored = result;
    }
    return ignored;
  }

  /** True when a directory above `target` is ignored. Requires `loadAncestors(target)`. */
  hasIgnoredAncestor(target: PortableRelativePath): boolean {
    const parts = portableRelativePathParts(target);
    for (let index = 1; index < parts.length; index += 1) {
      if (this.isIgnored(parts.slice(0, index).join('/') as PortableRelativePath, true)) {
        return true;
      }
    }
    return false;
  }

  private testLevel(rules: Ignore | null, relative: string): boolean | undefined {
    if (!rules) return undefined;
    try {
      const result = rules.test(relative);
      if (result.unignored) return false;
      if (result.ignored) return true;
      return undefined;
    } catch {
      // `ignore` rejects names it cannot represent as a relative path; git cannot match them
      // either, so they are never ignored.
      return undefined;
    }
  }

  private async readRules(files: readonly string[]): Promise<Ignore | null> {
    const contents: string[] = [];
    for (const file of files) {
      try {
        contents.push(await this.readFile(file));
      } catch (error) {
        const code = nodeErrorCode(error);
        if (code === 'ENOENT' || code === 'ENOTDIR') continue;
        if (!this.reportedReadError) {
          this.reportedReadError = true;
          this.onError?.('file-search ignore file unreadable; its rules are skipped', error);
        }
      }
    }
    if (contents.length === 0) return null;
    const rules = ignore({ ignorecase: this.caseInsensitive });
    for (const content of contents) rules.add(content);
    return rules;
  }

  private key(directory: string): string {
    return this.caseInsensitive ? directory.toLowerCase() : directory;
  }
}
