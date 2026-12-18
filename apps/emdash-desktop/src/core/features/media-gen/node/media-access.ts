import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { isLocalHostRef } from '@emdash/core/primitives/host/api';
import { containsAbsolute, parseNativeAbsolute } from '@emdash/core/primitives/path/api';
import { err, ok, type Result } from '@emdash/shared';
import type { WorkspaceIdentityService } from '@core/features/workspaces/api/node/workspace-identity-service';
import { fileNameOf, mediaKindOfPath, toStoredPath } from '../api/media-paths';
import { MAX_IMAGE_BYTES, MAX_VIDEO_BYTES, type MediaError, type MediaKind } from '../api/types';
import type { LocalCaller, LocatedMedia, MediaAccessPort, MediaCaller } from './ports';

/**
 * Decides which files the media tools and the review board may read. A file is allowed when its
 * real path (symlinks resolved) is inside the agent's workspace folder or the project folder, it
 * is a regular file, it has an image or video extension of an allowed kind, and it is within the
 * size limit for its kind. Every read goes through here, including the renderer's, so a path kept
 * from an earlier run is checked again.
 *
 * Security-sensitive: this is the only bound on what an agent or a window can make Maestro read.
 * The containment logic is copied from `markdown-viewer/node/markdown-access.ts` (slices cannot
 * import each other's node code); keep the two in step.
 */

type WorkspaceRef = { readonly projectId: string; readonly workspaceId: string };
type AccessResult<T> = Result<T, MediaError>;
type Roots = {
  /** The workspace folder as recorded: relative paths are read against it. */
  readonly workspace: string;
  /** The workspace folder with symlinks resolved: stored paths are relative to it. */
  readonly realWorkspace: string;
  /** Allowed folders as recorded and resolved, for the check before the disk is read. */
  readonly spelled: readonly string[];
  /** Allowed folders with symlinks resolved: the real path of a file must be inside one. */
  readonly real: readonly string[];
};

const ALL_KINDS: readonly MediaKind[] = ['image', 'video'];

const OUTSIDE_ROOTS =
  "That file is outside the agent's workspace folder and the project folder, so Maestro will not read it.";

function fail(code: MediaError['code'], message: string): AccessResult<never> {
  return err({ code, message });
}

/**
 * Whether `candidate` is `root` or inside it. Lexical: pass real paths to follow symlinks. A path
 * the parser cannot make sense of (a device path such as `\\.\C:\…`) is inside nothing.
 */
export function isPathInside(root: string, candidate: string): boolean {
  try {
    const parsedRoot = parseNativeAbsolute(root);
    const parsedCandidate = parseNativeAbsolute(candidate);
    return (
      parsedRoot.success &&
      parsedCandidate.success &&
      containsAbsolute(parsedRoot.data, parsedCandidate.data)
    );
  } catch {
    return false;
  }
}

export class MediaAccess implements MediaAccessPort {
  constructor(
    private readonly workspaces: Pick<WorkspaceIdentityService, 'resolve' | 'resolveProject'>
  ) {}

  async localCaller(caller: MediaCaller): Promise<AccessResult<LocalCaller>> {
    const workspaceId = caller.workspaceId;
    if (!workspaceId) {
      return fail(
        'unknown-workspace',
        'This agent session has no workspace folder, so media tools cannot be used here.'
      );
    }
    const workspace = await this.workspacePath({ projectId: caller.projectId, workspaceId });
    if (!workspace.success) return workspace;
    return ok({ ...caller, workspaceId, workspacePath: workspace.data });
  }

  /** The workspace folder with symlinks resolved. */
  async workspacePath(ref: WorkspaceRef): Promise<AccessResult<string>> {
    const roots = await this.roots(ref);
    return roots.success ? ok(roots.data.realWorkspace) : roots;
  }

  async locate(
    ref: WorkspaceRef,
    requestedPath: string,
    kinds: readonly MediaKind[]
  ): Promise<AccessResult<LocatedMedia>> {
    const requested = requestedPath.trim();
    if (!requested || requested.includes('\0')) {
      return fail('invalid-path', 'That is not a usable file path.');
    }
    // Refused by name before anything is looked up, so the tool cannot probe for other files.
    if (!accepts(kinds, requested)) return wrongKind(kinds, requested);
    const roots = await this.roots(ref);
    if (!roots.success) return roots;

    let first: AccessResult<never> | undefined;
    for (const candidate of candidatePaths(roots.data.workspace, requested)) {
      const checked = await checkFile(candidate, roots.data, kinds);
      if (checked.success) return checked;
      first ??= checked;
    }
    return first ?? fail('invalid-path', 'That is not a usable file path.');
  }

  resolveStored(ref: WorkspaceRef, stored: string): Promise<AccessResult<LocatedMedia>> {
    return this.locate(ref, stored, ALL_KINDS);
  }

  private async roots(ref: WorkspaceRef): Promise<AccessResult<Roots>> {
    const workspace = await this.workspaces.resolve(ref.workspaceId);
    if (!workspace || workspace.projectId !== ref.projectId) {
      return fail('unknown-workspace', 'Maestro no longer knows this workspace.');
    }
    if (!isLocalHostRef(workspace.host)) {
      return fail(
        'remote-workspace',
        'This workspace is on another machine; media tools only work with workspaces on this computer.'
      );
    }
    const realWorkspace = await realpath(workspace.path).catch(() => null);
    if (realWorkspace === null) {
      return fail('unknown-workspace', 'The workspace folder is no longer on disk.');
    }
    const project = await this.workspaces.resolveProject(ref.projectId);
    const projectPath = project && isLocalHostRef(project.host) ? project.path : null;
    const realProject = projectPath ? await realpath(projectPath).catch(() => null) : null;
    const real = [realWorkspace, ...(realProject ? [realProject] : [])];
    const spelled = [workspace.path, ...(projectPath ? [projectPath] : []), ...real];
    return ok({ workspace: workspace.path, realWorkspace, spelled, real });
  }
}

function accepts(kinds: readonly MediaKind[], file: string): boolean {
  const kind = mediaKindOfPath(file);
  return kind !== null && kinds.includes(kind);
}

function wrongKind(kinds: readonly MediaKind[], file: string): AccessResult<never> {
  const name = fileNameOf(file);
  const wanted =
    kinds.length === 1 && kinds[0] === 'image'
      ? 'an image (.png, .jpg, .jpeg, .webp, .gif)'
      : kinds.length === 1 && kinds[0] === 'video'
        ? 'a video (.mp4, .webm, .mov)'
        : 'an image or a video (.png, .jpg, .jpeg, .webp, .gif, .mp4, .webm, .mov)';
  return fail('not-media', `"${name}" is not ${wanted}.`);
}

/**
 * Where a path may point, most likely first: an absolute path as given (and, on Windows, its Git
 * Bash spelling), else the path read against the workspace folder.
 */
function candidatePaths(workspace: string, requested: string): string[] {
  const absolute = [
    ...driveSpelling(requested),
    ...(path.isAbsolute(requested) ? [path.resolve(requested)] : []),
  ];
  return absolute.length > 0 ? absolute : [path.resolve(workspace, requested)];
}

/**
 * On Windows, a shell such as Git Bash writes `C:\repo\a.png` as `/c/repo/a.png`. Node would read
 * that as `\c\repo\a.png` on the current drive, so the drive spelling is tried first.
 */
function driveSpelling(requested: string): string[] {
  if (process.platform !== 'win32') return [];
  const match = /^[/\\]([a-z])[/\\](.*)$/iu.exec(requested);
  return match ? [path.resolve(`${match[1]}:\\${match[2]}`)] : [];
}

async function checkFile(
  candidate: string,
  roots: Roots,
  kinds: readonly MediaKind[]
): Promise<AccessResult<LocatedMedia>> {
  // A path that is plainly elsewhere is refused without touching the disk.
  if (!roots.spelled.some((root) => isPathInside(root, candidate))) {
    return fail('outside-roots', OUTSIDE_ROOTS);
  }
  let real: string;
  try {
    real = await realpath(candidate);
  } catch (error) {
    return isMissing(error)
      ? fail('not-found', `There is no file at ${candidate}.`)
      : fail('unreadable', `${candidate} could not be read.`);
  }
  // A link inside an allowed folder may lead out of it, or to a file of another kind.
  if (!roots.real.some((root) => isPathInside(root, real))) {
    return fail('outside-roots', OUTSIDE_ROOTS);
  }
  if (!accepts(kinds, real)) return wrongKind(kinds, real);
  const kind = mediaKindOfPath(real);
  if (kind === null) return wrongKind(kinds, real);
  let size: number;
  try {
    const info = await stat(real);
    if (!info.isFile()) return fail('invalid-path', `${candidate} is not a file.`);
    size = info.size;
  } catch {
    return fail('unreadable', `${candidate} could not be read.`);
  }
  const limit = kind === 'image' ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES;
  if (size > limit) {
    return fail(
      'too-large',
      `${fileNameOf(real)} is ${megabytes(size)}; Maestro reads ${kind}s up to ${megabytes(limit)}.`
    );
  }
  return ok({ path: real, stored: toStoredPath(roots.realWorkspace, real), kind, size });
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function megabytes(bytes: number): string {
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}
