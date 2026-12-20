import { open, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { hostRefEquals, isLocalHostRef } from '@emdash/core/primitives/host/api';
import { containsAbsolute, parseNativeAbsolute } from '@emdash/core/primitives/path/api';
import { err, ok, type Result } from '@emdash/shared';
import type {
  WorkspaceIdentity,
  WorkspaceIdentityService,
} from '@core/features/workspaces/api/node/workspace-identity-service';
import type { WorkspaceFileAccessError } from '../api/contract';
import { isViewableImagePath } from '../api/open-file-tool';
import { isSecretFileName } from '../api/secret-files';

/**
 * Decides which files an agent (or the conductor) may open in the editor for the developer to
 * edit or look at. A file is allowed when it is inside the agent's working directory or the
 * project folder, with symlinks resolved, is a regular file, is not larger than the editor opens,
 * and is text or a raster image the editor shows as a picture (by extension: see
 * `VIEWABLE_IMAGE_EXTENSIONS`). Other binary files are refused. Any name is allowed, dotfiles such as `.env.local` included. A file with other hard links is
 * refused, since realpath cannot show where its other names are. Containment is checked on real
 * paths, but the path handed back is spelled from the recorded workspace or project folder (which
 * may itself sit behind a symlink, such as `/home` -> `/var/home`), so the editor keys it the same
 * way as the file tree and the task view do. With `create`, a missing text file is
 * created empty when its folder (symlinks resolved) is inside those folders; folders are never
 * created, and an image is never created (an empty one would only show an error).
 *
 * Remote workspaces (SSH): agent sessions that can call `open_file` are local, so only the
 * conductor's `checkFile` reaches a remote workspace. The files runtime that could stat a remote
 * host is only reachable through the runtime broker, which this check does not have, so a remote
 * path gets a lexical containment check only: no symlink resolution, no size or binary check and
 * no creation (`create` is ignored). The editor itself reports a missing, binary or too-large
 * file when it reads it over the host connection.
 *
 * Security-sensitive: this is the only bound on what an agent can make the editor open.
 */

/**
 * Largest file the editor opens. Mirrors the files runtime's content limit (`DEFAULT_MAX_BYTES`
 * in packages/core/src/runtimes/files/node/fs/metadata.ts, not exported): the editor classifies
 * anything larger as too-large, so offering it would only show an error.
 */
export const MAX_EDITABLE_BYTES = 200 * 1024;

/**
 * Largest image the editor shows. Mirrors `IMAGE_PREVIEW_MAX_BYTES` in
 * core/features/files/api/browser/file-content.ts, which reads images up to this size and reports
 * a larger one as an error.
 */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** How much of a file is read to tell text from binary, as Git does. */
const BINARY_SNIFF_BYTES = 8 * 1024;

type WorkspaceRef = { readonly projectId: string; readonly workspaceId: string };
type AccessResult<T> = Result<T, WorkspaceFileAccessError>;
/** An allowed folder as the workspace registry records it, and with symlinks resolved. */
type Root = { readonly recorded: string; readonly real: string };
export type CheckedWorkspaceFile = { path: string; name: string; created: boolean };

const OUTSIDE_ROOTS =
  "That file is outside the agent's working directory and the project folder, so it cannot be opened.";

function fail(code: WorkspaceFileAccessError['code'], message: string): AccessResult<never> {
  return err({ code, message });
}

/** Whether `candidate` is `root` or inside it. Lexical: pass real paths to follow symlinks. */
function isInside(root: string, candidate: string): boolean {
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

export class WorkspaceFileAccess {
  constructor(
    private readonly workspaces: Pick<WorkspaceIdentityService, 'resolve' | 'resolveProject'>
  ) {}

  async checkFile(
    input: WorkspaceRef & { path: string; create?: boolean }
  ): Promise<AccessResult<CheckedWorkspaceFile>> {
    const requested = input.path.trim();
    if (!requested || requested.includes('\0')) {
      return fail('invalid-path', 'That is not a usable file path.');
    }
    const workspace = await this.workspaces.resolve(input.workspaceId);
    if (!workspace || workspace.projectId !== input.projectId) {
      return fail('unknown-workspace', 'Maestro no longer knows the workspace this file is in.');
    }
    const project = await this.workspaces.resolveProject(input.projectId);
    if (!isLocalHostRef(workspace.host)) {
      return checkRemote(workspace, project, requested);
    }
    return checkLocal(workspace, project, requested, input.create === true);
  }
}

async function checkLocal(
  workspace: WorkspaceIdentity,
  project: WorkspaceIdentity | null,
  requested: string,
  create: boolean
): Promise<AccessResult<CheckedWorkspaceFile>> {
  const recorded = [
    workspace.path,
    ...(project && isLocalHostRef(project.host) ? [project.path] : []),
  ];
  // Workspace first: a file reachable from both is spelled from the workspace folder.
  const resolved = await Promise.all(
    recorded.map(async (root): Promise<Root | null> => {
      const real = await realpath(root).catch(() => null);
      return real === null ? null : { recorded: root, real };
    })
  );
  const roots = resolved.filter((root): root is Root => root !== null);
  if (roots.length === 0) {
    return fail('unknown-workspace', 'The workspace folder is no longer on disk.');
  }
  const spelledRoots = [...recorded, ...roots.map((root) => root.real)];
  const candidate = path.isAbsolute(requested)
    ? path.resolve(requested)
    : path.resolve(workspace.path, requested);

  // A path that is plainly elsewhere is refused without touching the disk.
  if (!spelledRoots.some((root) => isInside(root, candidate))) {
    return fail('outside-roots', OUTSIDE_ROOTS);
  }
  let real: string;
  try {
    real = await realpath(candidate);
  } catch (error) {
    if (!isMissing(error)) return fail('unreadable', `${candidate} could not be read.`);
    if (!create) return fail('not-found', `There is no file at ${candidate}.`);
    if (isViewableImagePath(candidate)) {
      return fail(
        'create-failed',
        `${path.basename(candidate)} is an image, so it cannot be created empty; only text files can.`
      );
    }
    return createEmpty(candidate, roots);
  }
  // A link inside an allowed folder may lead out of it.
  const spelled = inRecordedSpelling(roots, real);
  if (spelled === null) return fail('outside-roots', OUTSIDE_ROOTS);
  const name = path.basename(real);
  let size: number;
  try {
    const info = await stat(real);
    if (!info.isFile()) return fail('not-a-file', `${candidate} is not a file.`);
    // A hard link shares its contents with a path realpath cannot see, possibly outside the
    // allowed folders, so the containment check above would mean nothing for it.
    if (info.nlink > 1) {
      return fail(
        'outside-roots',
        `${name} has other hard links, so Maestro cannot tell whether it is inside the working directory or the project folder; it cannot be opened.`
      );
    }
    size = info.size;
  } catch {
    return fail('unreadable', `${candidate} could not be read.`);
  }
  // An image is shown, not edited: its bytes are binary by nature and it may be larger. The
  // extension of the real file decides, so a link named .png cannot carry another binary in.
  if (isViewableImagePath(real)) {
    if (size > MAX_IMAGE_BYTES) {
      return fail(
        'too-large',
        `${name} is ${megabytes(size)}; the editor shows images up to ${megabytes(MAX_IMAGE_BYTES)}.`
      );
    }
    return ok({ path: spelled, name, created: false });
  }
  if (size > MAX_EDITABLE_BYTES) {
    return fail(
      'too-large',
      `${name} is ${kilobytes(size)}; the editor opens files up to ${kilobytes(MAX_EDITABLE_BYTES)}.`
    );
  }
  const binary = await looksBinary(real);
  if (binary === null) return fail('unreadable', `${candidate} could not be read.`);
  if (binary) {
    return fail(
      'binary',
      `${name} is a binary file, so the editor cannot show it; only text files and images open.`
    );
  }
  return ok({ path: spelled, name, created: false });
}

/**
 * The path as the workspace registry spells it: `real` (symlinks resolved) moved back onto the
 * recorded folder whose real path holds it, so the editor, file tree and viewers key the file the
 * same way they key every other file in the workspace. Null when no allowed folder holds it.
 */
function inRecordedSpelling(roots: readonly Root[], real: string): string | null {
  const root = roots.find((candidate) => isInside(candidate.real, real));
  if (!root) return null;
  const relative = path.relative(root.real, real);
  return relative ? path.join(root.recorded, relative) : root.recorded;
}

/**
 * Creates an empty file at `candidate`. Its folder must exist and, symlinks resolved, be inside
 * an allowed folder. The file is created exclusively, so an existing file or a dangling link is
 * never written through.
 */
async function createEmpty(
  candidate: string,
  roots: readonly Root[]
): Promise<AccessResult<CheckedWorkspaceFile>> {
  const name = path.basename(candidate);
  const parent = path.dirname(candidate);
  let realParent: string;
  try {
    realParent = await realpath(parent);
  } catch (error) {
    return isMissing(error)
      ? fail(
          'create-failed',
          `${name} could not be created because the folder ${parent} does not exist.`
        )
      : fail('create-failed', `${name} could not be created because ${parent} could not be read.`);
  }
  const spelledParent = inRecordedSpelling(roots, realParent);
  if (spelledParent === null) return fail('outside-roots', OUTSIDE_ROOTS);
  // Created through the real folder; reported in the recorded spelling.
  const target = path.join(realParent, name);
  try {
    await writeFile(target, '', {
      flag: 'wx',
      // Secrets go in `.env`-style files: keep them readable by the developer only.
      ...(isSecretFileName(name) ? { mode: 0o600 } : {}),
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === 'EEXIST'
      ? fail('create-failed', `${name} could not be created because something is already there.`)
      : fail('create-failed', `${name} could not be created in ${parent}.`);
  }
  return ok({ path: path.join(spelledParent, name), name, created: true });
}

/**
 * A workspace on another machine: lexical containment only (see the module comment). The path
 * is normalized in the remote host's own style before it is compared.
 */
function checkRemote(
  workspace: WorkspaceIdentity,
  project: WorkspaceIdentity | null,
  requested: string
): AccessResult<CheckedWorkspaceFile> {
  const workspaceRoot = parseNativeAbsolute(workspace.path);
  if (!workspaceRoot.success) {
    return fail('unknown-workspace', 'Maestro no longer knows where this workspace is.');
  }
  const style = workspaceRoot.data.root.kind === 'posix' ? path.posix : path.win32;
  const candidate = style.resolve(workspace.path, requested);
  const roots = [
    workspace.path,
    ...(project && hostRefEquals(project.host, workspace.host) ? [project.path] : []),
  ];
  if (!roots.some((root) => isInside(root, candidate))) {
    return fail('outside-roots', OUTSIDE_ROOTS);
  }
  const name = style.basename(candidate);
  if (!name) return fail('not-a-file', `${candidate} is not a file.`);
  return ok({ path: candidate, name, created: false });
}

/** True when the start of the file has a NUL byte; null when it could not be read. */
async function looksBinary(file: string): Promise<boolean | null> {
  try {
    const handle = await open(file, 'r');
    try {
      const buffer = Buffer.alloc(BINARY_SNIFF_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, BINARY_SNIFF_BYTES, 0);
      return buffer.subarray(0, bytesRead).includes(0);
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function kilobytes(bytes: number): string {
  return `${Math.ceil(bytes / 1024)} KB`;
}

function megabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
