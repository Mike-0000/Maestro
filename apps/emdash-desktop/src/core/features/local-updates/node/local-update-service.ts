import { randomUUID } from 'node:crypto';
import { access, readFile, readdir, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { log } from '@emdash/shared/logger';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import {
  liveWorkspaces,
  workspaceRegistryTable as workspaces,
} from '@core/features/workspaces/api/node/registry';
import type { ChorusHostServices } from '@core/primitives/chorus-host/api/host-services';
import type { ActiveSessionSummary } from '@core/primitives/desktop-host/api/host-contract';
import type { Task } from '@core/primitives/tasks/api';
import type { AppDb } from '@core/services/app-db/node/db';
import { projects, tasks } from '@core/services/app-db/node/schema';
import type { LocalUpdateStatus } from '../api';
import { createCoordinator, defaultStateRoot } from './coordinator/coordinator.mjs';
import {
  acquireDispatchLease,
  readInstallTargetGate,
  releaseInstallTargetGate,
  reserveInstallTargetGate,
  waitForDispatchLeases as waitForSharedDispatchLeases,
} from './coordinator/install-target-gate.mjs';
import { launchInstallWorker, requestInstallWorkerCancel } from './coordinator/install-worker.mjs';

type Coordinator = ReturnType<typeof createCoordinator>;

const EXPECTED_REPOSITORY_ERRORS = [
  'not a git repository',
  'unable to read current working directory',
  'repository folder is unavailable',
];

/**
 * Whether a failure only says the folder is not a reachable Git checkout (a plain folder, a
 * removed folder, an offline network share), which needs no attention. A missing or unreachable
 * folder fails the coordinator's probe before Git starts, so a bare `spawn git ENOENT` means Git
 * itself is missing and stays a warning.
 */
export function isExpectedRepositoryError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, message, stderr } = error as {
    code?: unknown;
    message?: unknown;
    stderr?: unknown;
  };
  if (code === 'REPOSITORY_UNAVAILABLE') return true;
  const text = `${typeof message === 'string' ? message : ''}\n${
    typeof stderr === 'string' ? stderr : ''
  }`.toLocaleLowerCase();
  return EXPECTED_REPOSITORY_ERRORS.some((fragment) => text.includes(fragment));
}

function logReconcileFailure(message: string, error: unknown, context: Record<string, unknown>) {
  if (isExpectedRepositoryError(error)) log.debug(message, { ...context, error });
  else log.warn(message, { ...context, error });
}

const INPUT_DB_BUSY_TIMEOUT_MS = 100;
const INPUT_DB_RETRY_FOR_MS = 30_000;
const SLOW_INPUT_RECORDING_MS = 1_000;

export function createLocalUpdateService(
  db: AppDb,
  host: ChorusHostServices,
  dependencies: { getActiveSessionSummary(): Promise<ActiveSessionSummary> }
) {
  const coordinator: Coordinator = createCoordinator();
  // For work on the main thread while someone waits on it: never block on another writer, retry.
  const inputCoordinator: Coordinator = createCoordinator({
    busyTimeoutMs: INPUT_DB_BUSY_TIMEOUT_MS,
  });
  const inputRecordings = new Map<string, { rerun: boolean; done: Promise<void> }>();
  const stateRoot = defaultStateRoot();
  const processOwnerId = randomUUID();
  let activeDispatchLeases = 0;
  const dispatchDrainWaiters = new Set<() => void>();

  function createDispatchLease(): () => void {
    activeDispatchLeases += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeDispatchLeases -= 1;
      if (activeDispatchLeases === 0) {
        for (const resolve of dispatchDrainWaiters) resolve();
        dispatchDrainWaiters.clear();
      }
    };
  }

  async function waitForDispatchLeases(): Promise<void> {
    if (activeDispatchLeases > 0) {
      await new Promise<void>((resolveWait) => dispatchDrainWaiters.add(resolveWait));
    }
    await waitForSharedDispatchLeases(stateRoot);
  }

  async function assertInstallTargetAvailable(): Promise<void> {
    const gate = await readInstallTargetGate(stateRoot);
    if (gate) {
      throw new Error(
        `Maestro installation is reserved for candidate ${gate.candidateId}; new sessions are paused.`
      );
    }
  }

  async function completeInstallResults(repositoryPath: string): Promise<void> {
    const resultRoot = join(stateRoot, 'InstallResults');
    const files = await readdir(resultRoot).catch(() => []);
    const status = await coordinator.status(repositoryPath);
    const gate = await readInstallTargetGate(stateRoot);
    const sameRepository =
      gate &&
      resolve(gate.repositoryPath).toLocaleLowerCase() ===
        resolve(repositoryPath).toLocaleLowerCase();
    const cancelledMarker = gate
      ? join(stateRoot, 'InstallJobs', `${gate.candidateId}.json.cancelled`)
      : null;
    const hasCancelledMarker = cancelledMarker
      ? await access(cancelledMarker).then(
          () => true,
          () => false
        )
      : false;
    if (
      gate &&
      sameRepository &&
      !status.applyingCandidateId &&
      (status.installedCandidateId === gate.candidateId ||
        status.candidate?.state === 'failed' ||
        status.candidate?.state === 'cancelled' ||
        status.candidate?.state === 'rolled-back' ||
        hasCancelledMarker)
    ) {
      await releaseInstallTargetGate({
        stateRoot,
        ownerId: gate.ownerId,
        repositoryPath,
        candidateId: gate.candidateId,
      });
      return;
    }
    if (
      gate &&
      sameRepository &&
      !status.applyingCandidateId &&
      gate.ownerId !== processOwnerId &&
      status.candidate?.id === gate.candidateId &&
      ['promoted', 'scheduled'].includes(status.candidate.state) &&
      !(await access(join(stateRoot, 'InstallJobs', `${gate.candidateId}.json`)).then(
        () => true,
        () => false
      ))
    ) {
      await releaseInstallTargetGate({
        stateRoot,
        ownerId: gate.ownerId,
        repositoryPath,
        candidateId: gate.candidateId,
      });
      return;
    }
    if (!status.applyingCandidateId) return;
    const cancellationPath = join(
      stateRoot,
      'InstallJobs',
      `${status.applyingCandidateId}.json.cancelled`
    );
    if (
      await access(cancellationPath).then(
        () => true,
        () => false
      )
    ) {
      await coordinator.cancelApply({
        repositoryPath,
        candidateId: status.applyingCandidateId,
      });
      const cancelledGate = await readInstallTargetGate(stateRoot);
      if (cancelledGate?.candidateId === status.applyingCandidateId && sameRepository) {
        await releaseInstallTargetGate({
          stateRoot,
          ownerId: cancelledGate.ownerId,
          repositoryPath,
          candidateId: cancelledGate.candidateId,
        });
      }
      return;
    }
    for (const file of files.filter((entry) => entry.endsWith('.json'))) {
      const result = await readFile(join(resultRoot, file), 'utf8')
        .then(
          (value) =>
            JSON.parse(value) as {
              status?:
                | 'installed'
                | 'failed'
                | 'cancelled'
                | 'rolled-back'
                | 'rollback-failed'
                | 'rollback-needs-recovery'
                | 'install-needs-recovery';
              candidateId?: string;
              repositoryPath?: string;
              health?: Record<string, unknown>;
              error?: string;
            }
        )
        .catch(() => null);
      if (
        !result ||
        result.candidateId !== status.applyingCandidateId ||
        !result.repositoryPath ||
        resolve(result.repositoryPath).toLocaleLowerCase() !==
          resolve(repositoryPath).toLocaleLowerCase()
      )
        continue;
      if (result.status === 'installed' && result.health) {
        await coordinator.finishApply({
          repositoryPath,
          candidateId: result.candidateId,
          health: result.health,
        });
      } else if (result.status === 'failed') {
        await coordinator.failCandidate({
          repositoryPath,
          candidateId: result.candidateId,
          error: result.error ?? 'The install worker failed without an error summary.',
        });
      } else if (result.status === 'install-needs-recovery') {
        const recoveryError =
          result.error ?? 'Install replacement stopped before recovery could be verified.';
        if (
          status.candidate?.state !== 'recovery-required' ||
          status.candidate.error !== recoveryError
        ) {
          await coordinator.markCandidateNeedsRecovery({
            repositoryPath,
            candidateId: result.candidateId,
            error: recoveryError,
          });
        }
        return;
      } else if (result.status === 'cancelled') {
        await coordinator.cancelApply({ repositoryPath, candidateId: result.candidateId });
      } else if (result.status === 'rolled-back' && result.health) {
        await coordinator.finishRollback({
          repositoryPath,
          candidateId: result.candidateId,
          health: result.health,
        });
      } else if (result.status === 'rollback-failed') {
        await coordinator.failRollback({
          repositoryPath,
          candidateId: result.candidateId,
          error: result.error ?? 'Rollback needs manual recovery.',
        });
      } else if (result.status === 'rollback-needs-recovery') {
        const recoveryError =
          result.error ?? 'Rollback stopped after replacement began; manual recovery is required.';
        if (status.candidate?.error !== recoveryError) {
          await coordinator.markRollbackNeedsRecovery({
            repositoryPath,
            candidateId: result.candidateId,
            error: recoveryError,
          });
        }
        return;
      }
      if (gate && sameRepository && gate.candidateId === result.candidateId) {
        await releaseInstallTargetGate({
          stateRoot,
          ownerId: gate.ownerId,
          repositoryPath,
          candidateId: gate.candidateId,
        });
      }
      await unlink(join(stateRoot, 'InstallJobs', `${result.candidateId}.json`)).catch(
        () => undefined
      );
      return;
    }
    const candidateId = status.applyingCandidateId;
    const jobPath = join(stateRoot, 'InstallJobs', `${candidateId}.json`);
    const job = await readFile(jobPath, 'utf8')
      .then((raw) => JSON.parse(raw) as Record<string, unknown>)
      .catch(() => null);
    if (
      job?.mode === 'rollback' &&
      typeof job.nonce === 'string' &&
      typeof job.repositoryPath === 'string' &&
      resolve(job.repositoryPath).toLocaleLowerCase() ===
        resolve(repositoryPath).toLocaleLowerCase() &&
      typeof job.jobId === 'string' &&
      typeof job.previousBuild === 'object' &&
      job.previousBuild !== null &&
      host.delivery.installRoot
    ) {
      const previousBuild = job.previousBuild as Record<string, unknown>;
      const [receipt, provenance, journal] = await Promise.all([
        readFile(join(stateRoot, 'startup-receipts', `${job.nonce}.json`), 'utf8')
          .then((raw) => JSON.parse(raw) as Record<string, unknown>)
          .catch(() => null),
        readFile(join(host.delivery.installRoot, 'resources', 'build-provenance.json'), 'utf8')
          .then((raw) => JSON.parse(raw) as Record<string, unknown>)
          .catch(() => null),
        readFile(join(stateRoot, 'InstallJournals', `${job.jobId}.json`), 'utf8')
          .then((raw) => JSON.parse(raw) as Record<string, unknown>)
          .catch(() => null),
      ]);
      if (
        receipt &&
        provenance &&
        previousBuild.deliveryProtocol === 1 &&
        receipt.nonce === job.nonce &&
        receipt.commit === previousBuild.commit &&
        receipt.buildId === previousBuild.buildId &&
        receipt.version === previousBuild.version &&
        receipt.processId === process.pid &&
        provenance.deliveryProtocol === 1 &&
        provenance.commit === previousBuild.commit &&
        provenance.buildId === previousBuild.buildId &&
        provenance.version === previousBuild.version &&
        typeof receipt.readyAt === 'string'
      ) {
        const details = (journal?.details ?? {}) as Record<string, unknown>;
        await coordinator.finishRollback({
          repositoryPath,
          candidateId,
          health: {
            nonce: job.nonce,
            commit: previousBuild.commit,
            buildId: previousBuild.buildId,
            readyAt: receipt.readyAt,
            processId: receipt.processId,
            retainedCurrentInstall: details.failedRoot ?? null,
            postUpdateProfile: details.postProfileRoot ?? null,
          },
        });
        const recoveredGate = await readInstallTargetGate(stateRoot);
        if (recoveredGate?.candidateId === candidateId) {
          await releaseInstallTargetGate({
            stateRoot,
            ownerId: recoveredGate.ownerId,
            repositoryPath,
            candidateId,
          });
        }
        await unlink(jobPath).catch(() => undefined);
      }
      return;
    }
    if (
      !job ||
      typeof job.nonce !== 'string' ||
      typeof job.commit !== 'string' ||
      typeof job.buildId !== 'string' ||
      typeof job.artifactDigest !== 'string' ||
      typeof job.manifestPath !== 'string' ||
      typeof job.repositoryPath !== 'string' ||
      resolve(job.repositoryPath).toLocaleLowerCase() !==
        resolve(repositoryPath).toLocaleLowerCase()
    ) {
      return;
    }
    const [receipt, manifest, journal] = await Promise.all([
      readFile(join(stateRoot, 'startup-receipts', `${job.nonce}.json`), 'utf8')
        .then((raw) => JSON.parse(raw) as Record<string, unknown>)
        .catch(() => null),
      readFile(job.manifestPath, 'utf8')
        .then((raw) => JSON.parse(raw) as Record<string, unknown>)
        .catch(() => null),
      readFile(join(stateRoot, 'InstallJournals', `${candidateId}.json`), 'utf8')
        .then((raw) => JSON.parse(raw) as Record<string, unknown>)
        .catch(() => null),
    ]);
    if (
      !receipt ||
      !manifest ||
      receipt.nonce !== job.nonce ||
      receipt.commit !== job.commit ||
      receipt.buildId !== job.buildId ||
      receipt.processId !== process.pid ||
      manifest.commit !== job.commit ||
      manifest.buildId !== job.buildId ||
      manifest.artifactDigest !== job.artifactDigest ||
      receipt.version !== manifest.version ||
      typeof receipt.readyAt !== 'string'
    ) {
      return;
    }
    const journalDetails = journal?.details as Record<string, unknown> | undefined;
    const journalBackupRootValue = journal?.backupRoot;
    const journalBackupRoot =
      typeof journalBackupRootValue === 'string' ? journalBackupRootValue : null;
    const journalProfileBackupValue = journalDetails?.profileBackup;
    const journalProfileBackup =
      typeof journalProfileBackupValue === 'string' ? journalProfileBackupValue : null;
    const health = {
      nonce: job.nonce,
      commit: job.commit,
      buildId: job.buildId,
      artifactDigest: job.artifactDigest,
      readyAt: receipt.readyAt,
      processId: receipt.processId,
      backupRoot:
        journalBackupRoot ??
        join(resolve(host.delivery.installRoot ?? ''), `..`, `Chorus.backup-${candidateId}`),
      profileBackup: journalProfileBackup,
    };
    await coordinator.finishApply({ repositoryPath, candidateId, health });
    const recoveredGate = await readInstallTargetGate(stateRoot);
    if (
      recoveredGate &&
      recoveredGate.candidateId === candidateId &&
      resolve(recoveredGate.repositoryPath).toLocaleLowerCase() ===
        resolve(repositoryPath).toLocaleLowerCase()
    ) {
      await releaseInstallTargetGate({
        stateRoot,
        ownerId: recoveredGate.ownerId,
        repositoryPath,
        candidateId,
      });
    }
  }

  async function localRepository(projectId: string): Promise<string> {
    const [project] = await db
      .select({ path: workspaces.path, location: workspaces.location })
      .from(projects)
      .leftJoin(workspaces, eq(projects.repositoryWorkspaceId, workspaces.id))
      .where(and(eq(projects.id, projectId), isNull(projects.deletedAt), liveWorkspaces()))
      .limit(1);
    if (!project) throw new Error('The selected Maestro project is unavailable.');
    if (!project.path || project.location !== 'local') {
      throw new Error('Local installation updates require a local Git project.');
    }
    return project.path;
  }

  async function taskWorkspace(projectId: string, taskId: string) {
    const [task] = await db
      .select({
        id: tasks.id,
        name: tasks.name,
        workspaceId: tasks.workspaceId,
        archivedAt: tasks.archivedAt,
      })
      .from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId), isNull(tasks.deletedAt)))
      .limit(1);
    if (!task || task.archivedAt) return null;
    if (!task.workspaceId) return null;
    const [workspace] = await db
      .select({ path: workspaces.path, location: workspaces.location })
      .from(workspaces)
      .where(and(eq(workspaces.id, task.workspaceId), liveWorkspaces()))
      .limit(1);
    if (!workspace?.path || workspace.location !== 'local') return null;
    return { task, path: workspace.path };
  }

  async function joinTask(
    projectId: string,
    repositoryPath: string,
    taskId: string,
    using: Coordinator = coordinator
  ) {
    const workspace = await taskWorkspace(projectId, taskId);
    if (!workspace) return false;
    try {
      await access(workspace.path);
      await using.join({
        repositoryPath,
        projectId,
        taskId,
        taskName: workspace.task.name,
        worktreePath: workspace.path,
      });
      return true;
    } catch (error) {
      // A pending worktree is enrolled synchronously at its first agent dispatch.
      if (error instanceof Error && error.message.includes('ENOENT')) return false;
      throw error;
    }
  }

  /**
   * Withdraws enrolled work whose Chorus task was archived or deleted without the coordinator
   * hearing about it (tasks archived before this reconciliation existed, or a lost background
   * hook). Coordinator state is shared by every Chorus clone on this machine, so a task that is
   * merely absent from this profile's database is withdrawn only once its worktree is gone too.
   */
  async function reconcileMembership(repositoryPath: string): Promise<void> {
    const current = await coordinator.status(repositoryPath);
    if (!current.enabled) return;
    const working = current.tasks.filter((task) => task.state === 'working');
    if (working.length === 0) return;
    const rows = await db
      .select({
        id: tasks.id,
        projectId: tasks.projectId,
        archivedAt: tasks.archivedAt,
        deletedAt: tasks.deletedAt,
      })
      .from(tasks)
      .where(
        inArray(
          tasks.id,
          working.map((task) => task.taskId)
        )
      );
    for (const { task, reason } of await findRetiredTasks(working, rows, pathExists)) {
      try {
        await coordinator.retire({ repositoryPath, taskId: task.taskId, reason });
      } catch (error) {
        log.warn('local updates: stale task withdrawal failed', { taskId: task.taskId, error });
      }
    }
  }

  async function status(projectId: string): Promise<LocalUpdateStatus> {
    const repositoryPath = await localRepository(projectId);
    await reconcileMembership(repositoryPath).catch((error) => {
      log.warn('local updates: task membership reconciliation failed', { projectId, error });
    });
    const pendingGate = await readInstallTargetGate(stateRoot);
    if (
      pendingGate &&
      resolve(pendingGate.repositoryPath).toLocaleLowerCase() !==
        resolve(repositoryPath).toLocaleLowerCase()
    ) {
      await completeInstallResults(pendingGate.repositoryPath);
    }
    await completeInstallResults(repositoryPath);
    const [delivery, targetGate] = await Promise.all([
      coordinator.status(repositoryPath),
      readInstallTargetGate(stateRoot),
    ]);
    return {
      ...delivery,
      targetInstallGate: targetGate
        ? {
            projectId: targetGate.projectId,
            candidateId: targetGate.candidateId,
            commit: targetGate.commit,
            phase: targetGate.phase,
            createdAt: targetGate.createdAt,
          }
        : null,
    };
  }

  async function enable(projectId: string): Promise<LocalUpdateStatus> {
    if (!host.delivery.installRoot) {
      throw new Error(
        'Local installation replacement is available only in the packaged Windows app.'
      );
    }
    const repositoryPath = await localRepository(projectId);
    await coordinator.configure({
      repositoryPath,
      projectId,
      mainRef: 'refs/heads/chorus/main',
      installTarget: host.delivery.installRoot,
    });
    const rows = await db
      .select({ id: tasks.id, archivedAt: tasks.archivedAt })
      .from(tasks)
      .where(and(eq(tasks.projectId, projectId), isNull(tasks.deletedAt)));
    for (const row of rows) {
      if (!row.archivedAt) await joinTask(projectId, repositoryPath, row.id);
    }
    return status(projectId);
  }

  async function prepare(
    projectId: string,
    policy: 'snapshot' | 'follow-project',
    taskIds?: string[]
  ) {
    const repositoryPath = await localRepository(projectId);
    const current = await coordinator.status(repositoryPath);
    if (!current.enabled)
      throw new Error('Enable the Maestro delivery coordinator before preparing an update.');
    return coordinator.prepare({ repositoryPath, policy, taskIds: taskIds ?? null });
  }

  async function resume(projectId: string, candidateId: string) {
    const repositoryPath = await localRepository(projectId);
    return coordinator.resumeCandidate({ repositoryPath, candidateId });
  }

  async function validate(projectId: string, candidateId: string) {
    const repositoryPath = await localRepository(projectId);
    const result = await coordinator.validateCandidate({ repositoryPath, candidateId });
    if (!result.validated) {
      throw new Error(result.error ?? 'Validation failed.');
    }
    return result;
  }

  async function promote(projectId: string, candidateId: string) {
    const repositoryPath = await localRepository(projectId);
    return coordinator.promote({ repositoryPath, candidateId });
  }

  async function pushBackup(projectId: string, candidateId: string) {
    const repositoryPath = await localRepository(projectId);
    return coordinator.pushBackup({ repositoryPath, candidateId });
  }

  async function schedule(projectId: string, candidateId: string) {
    const repositoryPath = await localRepository(projectId);
    if (!host.delivery.installRoot || !host.delivery.installWorkerPath) {
      throw new Error(
        'This Maestro updates from the release feed. Publish with /push, then choose Download and Restart.'
      );
    }
    const pendingGate = await readInstallTargetGate(stateRoot);
    if (pendingGate) await completeInstallResults(pendingGate.repositoryPath);
    const before = await coordinator.status(repositoryPath);
    if (
      pendingGate &&
      resolve(pendingGate.repositoryPath).toLocaleLowerCase() ===
        resolve(repositoryPath).toLocaleLowerCase() &&
      pendingGate.candidateId === candidateId &&
      before.applyingCandidateId === candidateId
    ) {
      return {
        scheduled: true,
        applying: true,
        candidateId,
        alreadyScheduled: true,
        requiresManualQuit: true,
      };
    }
    const candidate = before.candidate;
    if (
      !candidate ||
      candidate.id !== candidateId ||
      !['promoted', 'scheduled'].includes(candidate.state) ||
      !candidate.validation ||
      !candidate.commit
    ) {
      throw new Error('Promote the currently validated Maestro candidate before installing it.');
    }
    const reservation = await reserveInstallTargetGate({
      stateRoot,
      ownerId: processOwnerId,
      repositoryPath,
      projectId,
      candidateId,
      commit: candidate.commit,
    });
    if (!reservation.owned) {
      return {
        scheduled: true,
        applying: before.applyingCandidateId === candidateId,
        candidateId,
        alreadyScheduled: true,
        requiresManualQuit: true,
      };
    }
    try {
      await waitForDispatchLeases();
      const sessions = await dependencies.getActiveSessionSummary();
      if (sessions.incomplete) {
        throw new Error(
          'Maestro could not confirm that all local and remote sessions are idle. Try again when session status is available.'
        );
      }
      const activeCount =
        sessions.acpSessions +
        sessions.localTuiSessions +
        sessions.remoteSessions +
        sessions.terminals;
      if (activeCount > 0) {
        throw new Error(
          `Wait for all Maestro sessions and terminals to stop before installing (${activeCount} still active).`
        );
      }
      if (candidate.state === 'promoted') {
        await coordinator.schedule({ repositoryPath, candidateId, restartPolicy: 'manual' });
      }
      await coordinator.beginApply({ repositoryPath, candidateId });
      const launchNonce = randomUUID();
      const receipt = candidate.validation;
      if (
        !('artifactRoot' in receipt) ||
        !receipt.artifactRoot ||
        !('manifestPath' in receipt) ||
        !receipt.manifestPath ||
        !('artifactDigest' in receipt) ||
        !receipt.artifactDigest ||
        !('buildId' in receipt) ||
        !receipt.buildId
      ) {
        throw new Error('The validated candidate is missing its Windows package receipt.');
      }
      await launchInstallWorker({
        stateRoot,
        workerPath: host.delivery.installWorkerPath,
        job: {
          mode: 'install',
          candidateId,
          nonce: launchNonce,
          repositoryId: before.repositoryId,
          repositoryPath,
          mainRef: 'refs/heads/chorus/main',
          base: candidate.commit,
          stateRoot,
          installRoot: host.delivery.installRoot,
          profileRoot: host.delivery.profileRoot,
          artifactRoot: receipt.artifactRoot,
          manifestPath: receipt.manifestPath,
          artifactDigest: receipt.artifactDigest,
          buildId: receipt.buildId,
          commit: candidate.commit,
        },
      });
    } catch (error) {
      const current = await coordinator.status(repositoryPath).catch(() => null);
      if (current?.applyingCandidateId === candidateId) {
        await coordinator.failCandidate({
          repositoryPath,
          candidateId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      await releaseInstallTargetGate({
        stateRoot,
        ownerId: processOwnerId,
        repositoryPath,
        candidateId,
      });
      throw error;
    }
    return { scheduled: true, applying: true, candidateId, requiresManualQuit: true };
  }

  async function cancel(projectId: string, candidateId: string) {
    const repositoryPath = await localRepository(projectId);
    await completeInstallResults(repositoryPath);
    const current = await coordinator.status(repositoryPath);
    if (current.applyingCandidateId === candidateId) {
      const gate = await readInstallTargetGate(stateRoot);
      if (
        !gate ||
        gate.candidateId !== candidateId ||
        resolve(gate.repositoryPath).toLocaleLowerCase() !==
          resolve(repositoryPath).toLocaleLowerCase()
      ) {
        throw new Error('The active install has no matching cancelable target reservation.');
      }
      const cancellation = await requestInstallWorkerCancel({ stateRoot, candidateId });
      if (!cancellation.cancelled) {
        throw new Error('The installer has begun replacing files; let it finish or recover it.');
      }
      await coordinator.cancelApply({ repositoryPath, candidateId });
      await releaseInstallTargetGate({
        stateRoot,
        ownerId: gate.ownerId,
        repositoryPath,
        candidateId,
      });
      return { cancelled: true, candidateId, beforeReplacement: true };
    }
    return coordinator.cancel({ repositoryPath, candidateId });
  }

  async function rollback(projectId: string, candidateId: string, restoreProfile: true) {
    if (restoreProfile !== true)
      throw new Error('Rollback requires explicit consent to restore the matched profile backup.');
    const repositoryPath = await localRepository(projectId);
    if (!host.delivery.installRoot || !host.delivery.installWorkerPath) {
      throw new Error(
        'This Maestro updates from the release feed and cannot roll back locally. Publish a fixed build with /push.'
      );
    }
    const pendingGate = await readInstallTargetGate(stateRoot);
    if (pendingGate) await completeInstallResults(pendingGate.repositoryPath);
    const before = await coordinator.status(repositoryPath);
    const candidate = before.candidate;
    if (
      !candidate ||
      candidate.id !== candidateId ||
      candidate.state !== 'installed' ||
      !candidate.health?.backupRoot ||
      candidate.health.previousBuild?.deliveryProtocol !== 1
    ) {
      throw new Error('A compatible retained Maestro install is not available for rollback.');
    }
    const reservation = await reserveInstallTargetGate({
      stateRoot,
      ownerId: processOwnerId,
      repositoryPath,
      projectId,
      candidateId,
      commit: candidate.commit ?? '',
    });
    if (!reservation.owned) {
      throw new Error(
        `Maestro install target is already reserved by candidate ${reservation.gate.candidateId}.`
      );
    }
    try {
      await waitForDispatchLeases();
      const sessions = await dependencies.getActiveSessionSummary();
      if (sessions.incomplete) {
        throw new Error(
          'Maestro could not verify that every session is idle; rollback is blocked.'
        );
      }
      const activeCount =
        sessions.acpSessions +
        sessions.localTuiSessions +
        sessions.remoteSessions +
        sessions.terminals;
      if (activeCount > 0) {
        throw new Error(
          `Wait for all Maestro sessions and terminals to stop before rollback (${activeCount} active).`
        );
      }

      await coordinator.beginRollback({ repositoryPath, candidateId });
      const jobId = `rollback-${candidateId}-${randomUUID()}`;
      await launchInstallWorker({
        stateRoot,
        workerPath: host.delivery.installWorkerPath,
        job: {
          mode: 'rollback',
          jobId,
          candidateId,
          nonce: randomUUID(),
          repositoryId: before.repositoryId,
          repositoryPath,
          stateRoot,
          installRoot: host.delivery.installRoot,
          profileRoot: host.delivery.profileRoot,
          restoreProfile,
          backupRoot: candidate.health.backupRoot,
          profileBackup: candidate.health.profileBackup ?? null,
          previousBuild: candidate.health.previousBuild,
          commit: candidate.commit,
          buildId: candidate.health.buildId,
        },
      });
    } catch (error) {
      const current = await coordinator.status(repositoryPath).catch(() => null);
      if (current?.applyingCandidateId === candidateId) {
        await coordinator.failRollback({
          repositoryPath,
          candidateId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      await releaseInstallTargetGate({
        stateRoot,
        ownerId: processOwnerId,
        repositoryPath,
        candidateId,
      });
      throw error;
    }
    return {
      rollbackScheduled: true,
      candidateId,
      previousVersion: candidate.health.previousBuild.version,
      requiresManualQuit: true,
    };
  }

  async function onTaskCreated(task: Task): Promise<void> {
    if (task.archivedAt) return;
    const repositoryPath = await localRepository(task.projectId).catch(() => null);
    if (!repositoryPath) return;
    const current = await coordinator.status(repositoryPath).catch(() => null);
    if (!current?.enabled) return;
    await joinTask(task.projectId, repositoryPath, task.id);
  }

  /**
   * Enrolls a task once its worktree exists. Task creation usually runs before provisioning, so
   * the `task:created` join finds no worktree yet and this is the first point it can succeed.
   */
  async function onTaskWorkspaceReady(taskId: string): Promise<void> {
    const [task] = await db
      .select({ projectId: tasks.projectId, archivedAt: tasks.archivedAt })
      .from(tasks)
      .where(and(eq(tasks.id, taskId), isNull(tasks.deletedAt)))
      .limit(1);
    if (!task || task.archivedAt) return;
    const repositoryPath = await localRepository(task.projectId).catch(() => null);
    if (!repositoryPath) return;
    const current = await coordinator.status(repositoryPath).catch(() => null);
    if (!current?.enabled || current.tasks.some((entry) => entry.taskId === taskId)) return;
    await joinTask(task.projectId, repositoryPath, taskId);
  }

  async function onTaskRetired(
    projectId: string,
    taskId: string,
    reason: 'archived' | 'deleted'
  ): Promise<void> {
    const repositoryPath = await localRepository(projectId).catch(() => null);
    if (!repositoryPath) return;
    const current = await coordinator.status(repositoryPath).catch(() => null);
    if (!current?.enabled || !current.tasks.some((task) => task.taskId === taskId)) return;
    await coordinator.retire({ repositoryPath, taskId, reason });
  }

  /** Re-enrolls a task restored from the archive; other task updates leave membership alone. */
  async function onTaskUpdated(task: Task): Promise<void> {
    if (task.archivedAt) return;
    const repositoryPath = await localRepository(task.projectId).catch(() => null);
    if (!repositoryPath) return;
    const current = await coordinator.status(repositoryPath).catch(() => null);
    if (!current?.enabled) return;
    const enrolled = current.tasks.find((entry) => entry.taskId === task.id);
    if (enrolled && enrolled.withdrawnReason !== 'archived') return;
    await joinTask(task.projectId, repositoryPath, task.id);
  }

  async function resolveTaskBase(projectId: string): Promise<string | null> {
    const repositoryPath = await localRepository(projectId).catch(() => null);
    if (!repositoryPath) return null;
    const current = await coordinator.status(repositoryPath).catch(() => null);
    return current?.enabled ? 'chorus/main' : null;
  }

  /** Takes a dispatch lease, or throws if an install has new work paused. Touches no Git. */
  async function enterDispatch(projectId: string): Promise<() => void> {
    const release = createDispatchLease();
    let releaseShared: (() => void) | undefined;
    try {
      releaseShared = await acquireDispatchLease({ stateRoot, ownerId: processOwnerId });
      // An install worker that gave up (failed, timed out, cancelled) leaves its result on disk;
      // consume it here so a long-running app does not keep new sessions paused until restart.
      const heldGate = await readInstallTargetGate(stateRoot);
      if (heldGate) {
        await completeInstallResults(heldGate.repositoryPath).catch((error) => {
          logReconcileFailure('local updates: install result reconciliation failed', error, {
            projectId,
          });
        });
      }
      await assertInstallTargetAvailable();
      return combineReleases(releaseShared, release);
    } catch (error) {
      releaseShared?.();
      release();
      throw error;
    }
  }

  async function recordWorkStarted(projectId: string, taskId: string): Promise<() => void> {
    const release = await enterDispatch(projectId);
    try {
      const repositoryPath = await localRepository(projectId).catch(() => null);
      if (!repositoryPath) return release;
      const current = await coordinator.status(repositoryPath).catch(() => null);
      if (!current?.enabled) return release;
      const joined = await joinTask(projectId, repositoryPath, taskId);
      if (!joined)
        throw new Error('Maestro cannot start this agent until its local Git worktree is ready.');
      await coordinator.invalidate({ repositoryPath, taskId });
      await assertInstallTargetAvailable();
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  /**
   * For Enter in a running agent, where someone is waiting on the key. Checks only that an install
   * has not paused new work, then lets the input go while the coordinator records it behind. The
   * returned function says the input was delivered. The lease is held until that and the recording
   * are both done, so an install or a new candidate waits for the recording to land.
   */
  async function recordInputSubmitted(projectId: string, taskId: string): Promise<() => void> {
    const release = await enterDispatch(projectId);
    let pending = 2;
    const finish = (): void => {
      pending -= 1;
      if (pending === 0) release();
    };
    void recordInputInBackground(projectId, taskId).finally(finish);
    let delivered = false;
    return () => {
      if (delivered) return;
      delivered = true;
      finish();
    };
  }

  /** Enter pressed again while a recording runs shares it, and earns one more pass after it. */
  function recordInputInBackground(projectId: string, taskId: string): Promise<void> {
    const running = inputRecordings.get(taskId);
    if (running) {
      running.rerun = true;
      return running.done;
    }
    const entry = { rerun: false, done: Promise.resolve() };
    inputRecordings.set(taskId, entry);
    entry.done = (async () => {
      const startedAt = Date.now();
      try {
        do {
          entry.rerun = false;
          await recordInputWithRetry(projectId, taskId);
        } while (entry.rerun);
      } catch (error) {
        log.warn('local updates: recording submitted input failed', { projectId, taskId, error });
      } finally {
        inputRecordings.delete(taskId);
        const elapsedMs = Date.now() - startedAt;
        if (elapsedMs >= SLOW_INPUT_RECORDING_MS) {
          log.warn('local updates: recording submitted input was slow', { taskId, elapsedMs });
        }
      }
    })();
    return entry.done;
  }

  async function recordInputWithRetry(projectId: string, taskId: string): Promise<void> {
    const giveUpAt = Date.now() + INPUT_DB_RETRY_FOR_MS;
    for (let delayMs = 200; ; delayMs = Math.min(delayMs * 2, 2_000)) {
      try {
        return await recordInput(projectId, taskId);
      } catch (error) {
        if (!isDatabaseBusy(error) || Date.now() >= giveUpAt) throw error;
        await new Promise((resolveWait) => setTimeout(resolveWait, delayMs));
      }
    }
  }

  async function recordInput(projectId: string, taskId: string): Promise<void> {
    const repositoryPath = await localRepository(projectId).catch(() => null);
    if (!repositoryPath) return;
    const current = await inputCoordinator.status(repositoryPath).catch((error: unknown) => {
      if (isDatabaseBusy(error)) throw error;
      return null;
    });
    if (!current?.enabled) return;
    const joined = await joinTask(projectId, repositoryPath, taskId, inputCoordinator);
    if (!joined) return;
    await inputCoordinator.invalidate({ repositoryPath, taskId });
  }

  async function reconcile(): Promise<void> {
    const localProjects = await db
      .select({ id: projects.id, path: workspaces.path })
      .from(projects)
      .innerJoin(workspaces, eq(projects.repositoryWorkspaceId, workspaces.id))
      .where(and(isNull(projects.deletedAt), liveWorkspaces(), eq(workspaces.location, 'local')));
    for (const project of localProjects) {
      if (!project.path) continue;
      // Folders that are not Git checkouts or do not answer (an offline network share) cannot take
      // part in local updates; skip them before anything else starts Git in them.
      const identified = await coordinator.repositoryIdentity(project.path).then(
        () => true,
        (error: unknown) => {
          logReconcileFailure('local updates: project skipped', error, { projectId: project.id });
          return false;
        }
      );
      if (!identified) continue;
      await completeInstallResults(project.path).catch((error) => {
        log.warn('local updates: install result reconciliation failed', {
          projectId: project.id,
          error,
        });
      });
      const current = await coordinator.status(project.path).catch(() => null);
      if (!current?.enabled) continue;
      await reconcileMembership(project.path).catch((error) => {
        log.warn('local updates: task membership reconciliation failed', {
          projectId: project.id,
          error,
        });
      });
      const rows = await db
        .select({ id: tasks.id, archivedAt: tasks.archivedAt })
        .from(tasks)
        .where(and(eq(tasks.projectId, project.id), isNull(tasks.deletedAt)));
      for (const row of rows) {
        if (row.archivedAt) continue;
        try {
          await joinTask(project.id, project.path, row.id);
        } catch (error) {
          log.warn('local updates: task reconciliation failed', {
            projectId: project.id,
            taskId: row.id,
            error,
          });
        }
      }
    }
  }

  return {
    status,
    enable,
    prepare,
    resume,
    validate,
    promote,
    pushBackup,
    schedule,
    cancel,
    rollback,
    onTaskCreated,
    onTaskRetired,
    onTaskUpdated,
    onTaskWorkspaceReady,
    resolveTaskBase,
    recordWorkStarted,
    recordInputSubmitted,
    reconcile,
  };
}

type EnrolledTask = { taskId: string; projectId: string; worktreePath: string };
type TaskRow = {
  id: string;
  projectId: string;
  archivedAt: string | null;
  deletedAt: string | null;
};

/**
 * Picks enrolled tasks whose Chorus task has been archived or deleted. A task missing from this
 * profile's database may belong to another Chorus clone, so it counts as deleted only when its
 * worktree is gone as well.
 */
export async function findRetiredTasks<T extends EnrolledTask>(
  enrolled: T[],
  rows: TaskRow[],
  exists: (path: string) => Promise<boolean>
): Promise<Array<{ task: T; reason: 'archived' | 'deleted' }>> {
  const rowsById = new Map(rows.map((row) => [row.id, row]));
  const retired: Array<{ task: T; reason: 'archived' | 'deleted' }> = [];
  for (const task of enrolled) {
    const row = rowsById.get(task.taskId);
    if (row) {
      if (row.projectId !== task.projectId) continue;
      if (row.deletedAt) retired.push({ task, reason: 'deleted' });
      else if (row.archivedAt) retired.push({ task, reason: 'archived' });
    } else if (!(await exists(task.worktreePath))) {
      retired.push({ task, reason: 'deleted' });
    }
  }
  return retired;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function isDatabaseBusy(error: unknown): boolean {
  return error instanceof Error && /database is (locked|busy)/i.test(error.message);
}

function combineReleases(...releases: Array<() => void>): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const release of releases) release();
  };
}

export type LocalUpdateService = ReturnType<typeof createLocalUpdateService>;
