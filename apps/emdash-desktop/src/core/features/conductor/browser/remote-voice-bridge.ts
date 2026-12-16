import { comparer, reaction } from 'mobx';
import type { CanvasStore } from '@core/features/canvas/api/browser/stores/canvas-store';
import {
  remoteConductorCommandSchema,
  type RemoteConductorCommand,
  type RemoteConductorSnapshot,
} from '@core/features/remote-access/api';
import { getRemoteAccessClient } from '@core/features/remote-access/api/browser/client';
import { brainRole } from '@core/features/viewers/api/browser/brain-role';
import { onBrainCommand } from '@core/features/viewers/api/browser/relay';
import { log } from '@core/primitives/logging/browser/logger';
import type { ConductorStore } from './conductor-store';
import { buildRoster } from './roster';

const PUBLISH_DELAY_MS = 80;
const SUBTASK_DETAIL_CHARS = 200;
const VOCABULARY_LIMIT = 200;

// IDs are scoped to the current object and lease, not a label, plan summary or reused counter.
// Re-arming a confirmation replaces its object, so an old card cannot answer the new prompt.
const targets = new WeakMap<object, string>();

function targetId(target: object, epoch: number): string {
  let id = targets.get(target);
  if (!id) {
    id = crypto.randomUUID();
    targets.set(target, id);
  }
  return `${epoch}:${id}`;
}

/** The conductor's heads-up display, in the shape paired devices mirror. */
export function conductorSnapshot(
  conductor: ConductorStore,
  canvas: CanvasStore,
  brain: Pick<RemoteConductorSnapshot, 'viewerId' | 'epoch' | 'channel'>
): RemoteConductorSnapshot {
  const plan = conductor.plans.plan;
  return {
    ...brain,
    phase: conductor.phase,
    activity: conductor.activity,
    lastUtterance: conductor.lastUtterance,
    reply: conductor.reply,
    replyAt: conductor.replyAt,
    error: conductor.error?.message ?? null,
    pending: conductor.pending
      ? {
          ...(!conductor.pending.held
            ? { targetId: targetId(conductor.pending, brain.epoch) }
            : {}),
          id: conductor.pending.id,
          label: conductor.pending.label,
          kind: conductor.pending.kind,
          startedAt: conductor.pending.startedAt,
          durationMs: conductor.pending.durationMs,
        }
      : null,
    plan: plan
      ? {
          ...(plan.status === 'proposed' ? { targetId: targetId(plan, brain.epoch) } : {}),
          goal: plan.goal,
          status: plan.status,
          subtasks: plan.subtasks.map((subtask) => ({
            name: subtask.title,
            detail: subtask.prompt.slice(0, SUBTASK_DETAIL_CHARS),
          })),
        }
      : null,
    agentNames: buildRoster(canvas)
      .filter((agent) => !agent.hidden)
      .map((agent) => agent.name),
    vocabulary: conductor.vocabulary().slice(0, VOCABULARY_LIMIT),
  };
}

/** Accept synchronously, before any await or generic utterance queue can change the target. */
export function runRemoteConductorCommand(
  conductor: ConductorStore,
  command: RemoteConductorCommand
): boolean {
  if (conductor.isView) return false;
  const pending = conductor.pending;
  const plan = conductor.plans.plan;
  if (command.type === 'utterance') {
    // A busy conductor queues typed input. A queued "yes" must never answer a later request.
    if (pending || plan?.status === 'proposed' || conductor.busy) return false;
    void conductor
      .handleUtterance(command.text, 'typed')
      .catch((error: unknown) => log.warn('remote voice: command failed', { error }));
    return true;
  }
  if (pending) {
    const now = Date.now();
    if (
      pending.held ||
      now < pending.armedAt ||
      now >= pending.startedAt + pending.durationMs ||
      command.targetId !== targetId(pending, command.epoch)
    ) {
      return false;
    }
    if (command.decision === 'yes') conductor.confirmPending();
    else conductor.cancelPending();
    return true;
  }
  if (plan?.status !== 'proposed' || command.targetId !== targetId(plan, command.epoch)) {
    return false;
  }
  if (command.decision === 'yes') {
    void conductor.plans
      .approve()
      .catch((error: unknown) => log.warn('remote voice: plan launch failed', { error }));
  } else conductor.plans.cancel();
  return true;
}

/** Only this lease's brain can publish the HUD or acknowledge a command through its inbox. */
export function startRemoteVoiceBridge(
  conductor: ConductorStore,
  canvas: CanvasStore,
  role = brainRole
): () => void {
  const channel = crypto.randomUUID();
  const stopCommands = onBrainCommand(channel, (payload) => {
    const command = remoteConductorCommandSchema.safeParse(payload);
    if (!command.success || !role.isBrain || command.data.epoch !== role.epoch) {
      return false;
    }
    return runRemoteConductorCommand(conductor, command.data);
  });

  const stopPublishing = reaction(
    () => {
      const { epoch, viewerId } = role;
      if (epoch === null || !role.isBrain) return null;
      return conductorSnapshot(conductor, canvas, { channel, viewerId, epoch });
    },
    (snapshot) => {
      if (!snapshot) return;
      void getRemoteAccessClient()
        .then((client) => client.publishConductorState(snapshot))
        .catch((error: unknown) => log.warn('remote voice: publishing state failed', { error }));
    },
    { fireImmediately: true, delay: PUBLISH_DELAY_MS, equals: comparer.structural }
  );

  return () => {
    stopPublishing();
    stopCommands();
  };
}
