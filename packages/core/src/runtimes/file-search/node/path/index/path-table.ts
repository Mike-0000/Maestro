import type { PortableRelativePath } from '#primitives/path/api';
import type { PathEntryKind, PathSearchHit } from '#runtimes/file-search/api';
import type { PathIndexPatch } from './path-index-store';

export type PathTableOptions = Readonly<{
  /** Fold path keys for lookups and dedupe. Defaults to true on win32 and darwin. */
  caseInsensitive?: boolean;
}>;

type Entry = {
  path: PortableRelativePath;
  /** `path` with ASCII letters lowercased: the ordering key (SQLite `COLLATE NOCASE`). */
  folded: string;
  /** `path.toLowerCase()`: the matching haystack. Shares `folded`'s string for ASCII paths. */
  lower: string;
  /** Index in `lower` where the basename starts. */
  nameStart: number;
};

/** `refs`: files directly inside plus child directories; the entry goes when it drops to 0. */
type DirectoryEntry = Entry & { refs: number };

type Candidate = { entry: Entry; kind: PathEntryKind; nameHits: number };

type CandidateComparator = (a: Candidate, b: Candidate) => number;

/**
 * In-memory path index for one root: a set of files plus directories derived from them
 * (ref-counted by their direct children). Search is a linear scan with bounded
 * top-K selection, which stays in the low milliseconds for the 200k-entry root cap.
 */
export class PathTable {
  private readonly files = new Map<string, Entry>();
  private readonly directories = new Map<string, DirectoryEntry>();
  private readonly caseInsensitive: boolean;

  private constructor(options: PathTableOptions) {
    this.caseInsensitive = options.caseInsensitive ?? defaultCaseInsensitive();
  }

  static fromFiles(
    files: Iterable<PortableRelativePath>,
    options: PathTableOptions = {}
  ): PathTable {
    const table = new PathTable(options);
    for (const file of files) {
      if (file === '') continue;
      table.addFile(file, table.key(file));
    }
    return table;
  }

  get fileCount(): number {
    return this.files.size;
  }

  hasFile(path: PortableRelativePath): boolean {
    return this.files.has(this.key(path));
  }

  /** Directories are derived from files; the root ('') is never a directory entry. */
  hasDirectory(path: PortableRelativePath): boolean {
    return path !== '' && this.directories.has(this.key(path));
  }

  /**
   * Applies patches in order. Every patch is validated before anything changes, so a rejected
   * batch (a root file, or a replacement file outside its subtree) leaves the table untouched.
   */
  apply(patches: readonly PathIndexPatch[]): void {
    for (const patch of patches) this.validate(patch);
    for (const patch of patches) {
      switch (patch.kind) {
        case 'upsert-file':
          this.upsertFile(patch.path);
          break;
        case 'delete-subtree':
          this.deleteSubtree(patch.path);
          break;
        case 'replace-subtree':
          this.deleteSubtree(patch.path);
          for (const file of patch.files) this.upsertFile(file);
          break;
      }
    }
  }

  /**
   * Treats `query` as literal text. Empty -> every entry of `kinds` in path order. Otherwise the
   * query splits on whitespace, `-`, `_` and `/`; an entry matches when every term is a
   * case-insensitive substring of its path. Ranking: terms found in the basename (desc),
   * basename length, path length, then case-folded path and raw path.
   */
  search(query: string, kinds: readonly PathEntryKind[], limit: number): PathSearchHit[] {
    if (kinds.length < 1) throw new Error('At least one path kind is required');
    const max = Math.floor(limit);
    if (!(max > 0)) return [];

    const normalized = query.trim();
    const terms = normalized ? pathSearchTerms(normalized) : [];
    const top = new TopK(max, normalized ? compareRanked : compareByPath);
    for (const kind of new Set(kinds)) {
      const entries = kind === 'file' ? this.files.values() : this.directories.values();
      if (terms.length === 0) {
        for (const entry of entries) top.offer(entry, kind, 0);
        continue;
      }
      for (const entry of entries) {
        const nameHits = matchNameHits(entry, terms);
        if (nameHits >= 0) top.offer(entry, kind, nameHits);
      }
    }
    return top.items.map(({ entry, kind }) => ({ path: entry.path, kind }));
  }

  private key(path: string): string {
    return this.caseInsensitive ? path.toLowerCase() : path;
  }

  private validate(patch: PathIndexPatch): void {
    switch (patch.kind) {
      case 'upsert-file':
        if (patch.path === '') throw new Error('The root cannot be indexed as a file');
        return;
      case 'delete-subtree':
        return;
      case 'replace-subtree': {
        const subtree = this.key(patch.path);
        const prefix = `${subtree}/`;
        for (const file of patch.files) {
          const fileKey = this.key(file);
          if (file !== '' && (subtree === '' || fileKey === subtree || fileKey.startsWith(prefix)))
            continue;
          throw new Error(`Replacement entry '${file}' is outside subtree '${patch.path}'`);
        }
        return;
      }
    }
  }

  /** A path is never both a file and a directory: whichever the new file conflicts with goes. */
  private upsertFile(path: PortableRelativePath): void {
    const key = this.key(path);
    const existing = this.files.get(key);
    if (existing) {
      if (existing.path !== path) this.files.set(key, this.createEntry(path, key));
      return;
    }
    if (this.directories.has(key)) this.deleteSubtree(path);
    for (let slash = key.indexOf('/'); slash !== -1; slash = key.indexOf('/', slash + 1)) {
      const ancestorKey = key.slice(0, slash);
      if (this.files.has(ancestorKey)) this.removeFile(ancestorKey);
    }
    this.addFile(path, key);
  }

  private deleteSubtree(path: PortableRelativePath): void {
    if (path === '') {
      this.files.clear();
      this.directories.clear();
      return;
    }
    const key = this.key(path);
    if (this.files.has(key)) this.removeFile(key);
    if (!this.directories.has(key)) return;

    const prefix = `${key}/`;
    const doomed: string[] = [];
    for (const fileKey of this.files.keys()) {
      if (fileKey.startsWith(prefix)) doomed.push(fileKey);
    }
    for (const fileKey of doomed) this.removeFile(fileKey);
  }

  private addFile(path: PortableRelativePath, key: string): void {
    if (this.files.has(key)) return;
    this.files.set(key, this.createEntry(path, key));
    this.retainDirectory(path, key);
  }

  /** Adds one reference to the parent directory of `path`, creating ancestors as needed. */
  private retainDirectory(path: string, key: string): void {
    // Lowercasing can change string length but never the slashes, so the last slash of the path
    // and of its key delimit the same parent.
    let pathSlash = path.lastIndexOf('/');
    let keySlash = key.lastIndexOf('/');
    while (pathSlash !== -1 && keySlash !== -1) {
      const directoryKey = key.slice(0, keySlash);
      const directory = this.directories.get(directoryKey);
      if (directory) {
        directory.refs += 1;
        return;
      }
      const directoryPath = path.slice(0, pathSlash) as PortableRelativePath;
      this.directories.set(directoryKey, {
        ...this.createEntry(directoryPath, directoryKey),
        refs: 1,
      });
      pathSlash = path.lastIndexOf('/', pathSlash - 1);
      keySlash = key.lastIndexOf('/', keySlash - 1);
    }
  }

  private removeFile(key: string): void {
    if (!this.files.delete(key)) return;
    let slash = key.lastIndexOf('/');
    while (slash !== -1) {
      const directoryKey = key.slice(0, slash);
      const directory = this.directories.get(directoryKey);
      if (!directory) return;
      directory.refs -= 1;
      if (directory.refs > 0) return;
      this.directories.delete(directoryKey);
      slash = key.lastIndexOf('/', slash - 1);
    }
  }

  private createEntry(path: PortableRelativePath, key: string): Entry {
    const lowered = this.caseInsensitive ? key : path.toLowerCase();
    const lower = lowered === path ? path : lowered;
    // Only non-ASCII text can make ASCII folding differ from full lowercasing.
    const folded = /[\u0080-\uffff]/u.test(path) ? foldAscii(path) : lower;
    return { path, folded, lower, nameStart: lower.lastIndexOf('/') + 1 };
  }
}

/** Bounded, always-sorted selection of the best `limit` candidates (binary insertion). */
class TopK {
  readonly items: Candidate[] = [];
  /** Reused for the reject check so non-qualifying matches allocate nothing. */
  private readonly probe: Candidate;

  constructor(
    private readonly limit: number,
    private readonly compare: CandidateComparator
  ) {
    this.probe = { entry: undefined as unknown as Entry, kind: 'file', nameHits: 0 };
  }

  offer(entry: Entry, kind: PathEntryKind, nameHits: number): void {
    const items = this.items;
    const probe = this.probe;
    probe.entry = entry;
    probe.kind = kind;
    probe.nameHits = nameHits;
    if (items.length >= this.limit && this.compare(probe, items[items.length - 1]!) >= 0) return;

    let low = 0;
    let high = items.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.compare(items[middle]!, probe) <= 0) low = middle + 1;
      else high = middle;
    }
    items.splice(low, 0, { entry, kind, nameHits });
    if (items.length > this.limit) items.pop();
  }
}

/** -1 when some term is missing; otherwise how many terms occur inside the basename. */
function matchNameHits(entry: Entry, terms: readonly string[]): number {
  const { lower, nameStart } = entry;
  let nameHits = 0;
  for (const term of terms) {
    const index = lower.indexOf(term);
    if (index === -1) return -1;
    if (index >= nameStart || lower.indexOf(term, nameStart) !== -1) nameHits += 1;
  }
  return nameHits;
}

function compareByPath(a: Candidate, b: Candidate): number {
  return (
    compareStrings(a.entry.folded, b.entry.folded) || compareStrings(a.entry.path, b.entry.path)
  );
}

function compareRanked(a: Candidate, b: Candidate): number {
  if (a.nameHits !== b.nameHits) return b.nameHits - a.nameHits;
  const aName = a.entry.lower.length - a.entry.nameStart;
  const bName = b.entry.lower.length - b.entry.nameStart;
  if (aName !== bName) return aName - bName;
  if (a.entry.path.length !== b.entry.path.length) return a.entry.path.length - b.entry.path.length;
  return compareByPath(a, b);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function pathSearchTerms(query: string): string[] {
  const terms = query
    .split(/[\s\-_/]+/u)
    .map((term) => term.trim().toLowerCase())
    .filter(Boolean);
  return terms.length > 0 ? terms : [query.toLowerCase()];
}

function foldAscii(value: string): string {
  return value.replace(/[A-Z]/gu, (character) => character.toLowerCase());
}

function defaultCaseInsensitive(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin';
}
