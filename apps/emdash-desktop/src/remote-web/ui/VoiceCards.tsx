import type { RemoteVoicePending, RemoteVoicePlan } from '@emdash/core/services/remote-control/api';
import { MicOff, Play, Square, TriangleAlert, WifiOff, X } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useEffect, type ReactNode } from 'react';
import { formatElapsed } from '../lib/voice-logic';
import type { VoiceNote } from '../state/voice-drafts';
import type { VoiceNotice } from '../state/voice-store';
import { useApp, useVoice } from './app-context';
import { Button, IconButton } from './controls';
import { StateMark, type StateMarkState } from './StatusIndicator';

/**
 * One card in the voice panel, the phone's HudCard: the panel's emphasis step, one hairline,
 * the same radius and padding for every kind, so the stack reads as one family.
 */
function VoiceCard({
  label,
  role,
  children,
}: {
  label?: string;
  role?: 'alert';
  children: ReactNode;
}) {
  return (
    <section
      aria-label={label}
      role={role}
      className="animate-pop-in rounded-lg border border-border-subtle bg-surface-emphasis px-4 py-3"
    >
      {children}
    </section>
  );
}

/** The card's first line: a state mark or a quiet icon, the title, quiet facts. */
function CardHeader({
  glyph,
  title,
  meta,
  action,
}: {
  glyph: ReactNode;
  title: ReactNode;
  meta?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex items-start gap-2.5">
      <span className="flex h-[1.375rem] w-4 shrink-0 items-center justify-center">{glyph}</span>
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
        <h3 className="text-body min-w-0 font-semibold break-words text-foreground">{title}</h3>
        {meta ? (
          <span className="text-caption shrink-0 text-foreground-passive tabular-nums">{meta}</span>
        ) : null}
      </div>
      {action}
    </div>
  );
}

/** Something the conductor will do only on an explicit yes. */
export const PendingCard = observer(function PendingCard({
  pending,
}: {
  pending: RemoteVoicePending;
}) {
  const voice = useVoice();
  return (
    <VoiceCard label="Confirmation needed">
      <CardHeader glyph={<StateMark state="needs-you" />} title={pending.label} />
      <p className="text-detail mt-1 pl-[1.625rem] text-foreground-muted">
        Nothing runs until you answer.
      </p>
      <div className="mt-3 flex gap-2">
        <Button
          variant="ghost"
          className="flex-1"
          disabled={!voice.canRespond(pending.targetId)}
          onClick={() => void voice.respond('no', pending.targetId)}
        >
          No
        </Button>
        <Button
          variant="primary"
          className="flex-1"
          disabled={!voice.canRespond(pending.targetId)}
          onClick={() => void voice.respond('yes', pending.targetId)}
        >
          Yes
        </Button>
      </div>
    </VoiceCard>
  );
});

/** The conductor's plan: approval before anything starts, then a line of progress. */
export const PlanCard = observer(function PlanCard({ plan }: { plan: RemoteVoicePlan }) {
  const voice = useVoice();
  if (plan.status === 'cancelled') return null;
  const count = plan.subtasks.length;
  const agents = `${count} ${count === 1 ? 'agent' : 'agents'}`;

  if (plan.status !== 'proposed') {
    const running = plan.status === 'running';
    const mark: StateMarkState = running ? 'working' : 'done';
    return (
      <VoiceCard label={running ? 'Plan running' : 'Plan finished'}>
        <CardHeader
          glyph={<StateMark state={mark} />}
          title={running ? 'Plan running' : 'Plan finished'}
          meta={running ? agents : undefined}
        />
        <p className="text-detail mt-0.5 truncate pl-[1.625rem] text-foreground-muted">
          {plan.goal}
        </p>
      </VoiceCard>
    );
  }

  return (
    <VoiceCard label="Proposed plan">
      <CardHeader glyph={<StateMark state="needs-you" />} title="Plan to approve" meta={agents} />
      <p className="text-body mt-0.5 pl-[1.625rem] break-words text-foreground-body">{plan.goal}</p>
      <ol className="mt-3 flex flex-col gap-2.5 pl-[1.625rem]">
        {plan.subtasks.map((subtask, index) => (
          <li key={`${subtask.name}:${subtask.detail}`} className="flex gap-2.5">
            <span className="text-caption w-3 shrink-0 text-right leading-[1.375rem] text-foreground-passive tabular-nums">
              {index + 1}
            </span>
            <div className="min-w-0">
              <p className="text-body break-words text-foreground">{subtask.name}</p>
              {subtask.detail ? (
                <p className="text-detail line-clamp-3 break-words text-foreground-muted">
                  {subtask.detail}
                </p>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
      <p className="text-detail mt-3 pl-[1.625rem] text-foreground-muted">
        Each agent gets its own worktree and branch.
      </p>
      <div className="mt-3 flex gap-2">
        <Button
          variant="ghost"
          className="flex-1"
          disabled={!voice.canRespond(plan.targetId)}
          onClick={() => void voice.respond('no', plan.targetId)}
        >
          Discard
        </Button>
        <Button
          variant="primary"
          className="flex-[1.4]"
          disabled={!voice.canRespond(plan.targetId)}
          onClick={() => void voice.respond('yes', plan.targetId)}
        >
          <Play className="size-4" aria-hidden="true" />
          Start {agents}
        </Button>
      </div>
    </VoiceCard>
  );
});

/** A recovered dictation belongs to its original composer, never the conductor. */
export const DictationReview = observer(function DictationReview({
  draftKey,
  insert,
}: {
  draftKey: string;
  insert(text: string): void;
}) {
  const voice = useVoice();
  const { deviceKey } = useApp();
  const ready = voice.drafts.notes.has(null);
  useEffect(() => {
    if (ready) void voice.drafts.load(draftKey);
  }, [ready, draftKey, voice, deviceKey]);
  const note = voice.drafts.notes.get(draftKey);
  const active = voice.dictationKey === draftKey;
  if (!note && !active) return null;
  return (
    <div className="scroll-area max-h-[38%] shrink-0 px-3 pt-2">
      {active ? (
        <div className="flex items-center gap-2">
          <p role="status" className="text-detail flex-1 px-1 text-foreground-muted">
            {voice.stage === 'transcribing'
              ? 'Transcribing dictation…'
              : voice.keepForReview
                ? 'Recording dictation for review…'
                : 'Recording dictation…'}
          </p>
          {voice.isRecording ? (
            <IconButton label="Discard dictation" onClick={() => voice.cancelDictation(draftKey)}>
              <X className="size-4" />
            </IconButton>
          ) : null}
        </div>
      ) : note ? (
        <RecordingReview draftKey={draftKey} note={note} insert={insert} />
      ) : null}
      {voice.drafts.storageFailed ? <StorageWarning /> : null}
    </div>
  );
});

export function StorageWarning() {
  return (
    <p role="alert" className="text-detail px-1 py-1 text-foreground-warning">
      Couldn’t save voice changes on this device. Keep this page open.
    </p>
  );
}

type ReviewProps = { note: VoiceNote } & (
  | { draftKey: null; insert?: never }
  | { draftKey: string; insert(text: string): void }
);

export const RecordingReview = observer(function RecordingReview({
  note,
  draftKey,
  insert,
}: ReviewProps) {
  const voice = useVoice();
  const app = useApp();
  const { text, delivery, operation } = note;
  const uncertain = delivery === 'uncertain' || delivery === 'unverifiable';
  const restarted = !!operation && app.canSend && app.overview?.host.bootId !== operation.bootId;
  const playing = voice.previewing === note.id;
  const title = uncertain
    ? 'Delivery uncertain'
    : delivery === 'failed'
      ? 'Not received'
      : text !== undefined
        ? insert
          ? 'Review dictation'
          : 'Review before sending'
        : 'Recorded · not sent';

  return (
    <VoiceCard label={title}>
      <CardHeader
        glyph={<StateMark state="needs-you" />}
        title={title}
        meta={note.parts ? formatElapsed(note.durationMs) : undefined}
        action={
          note.parts ? (
            <IconButton
              label={playing ? 'Stop playback' : 'Listen to recording'}
              className="-my-2.5 -mr-2"
              disabled={voice.isRecording}
              onClick={() => {
                if (playing) voice.stopPreview();
                else void voice.playRecording(draftKey, note);
              }}
            >
              {playing ? <Square className="size-4" /> : <Play className="size-4" />}
            </IconButton>
          ) : null
        }
      />
      {text !== undefined ? (
        <textarea
          rows={2}
          aria-label={insert ? 'Dictation transcript' : 'Command for review'}
          className="field text-reading mt-3 w-full resize-none rounded-md px-3 py-2"
          autoComplete="off"
          maxLength={insert ? undefined : 20_000}
          value={text}
          readOnly={uncertain || note.answerOnly}
          onChange={(event) => voice.drafts.edit(draftKey, event.target.value)}
        />
      ) : null}
      <p role="status" className="text-detail mt-2 break-words text-foreground-muted">
        {restarted
          ? 'The host restarted. Check the conductor before giving this command again.'
          : note.answerOnly
            ? 'Saved answers are never sent. Review the current request and use its buttons.'
            : uncertain
              ? 'The command may already have arrived. Check the conductor first. Dismissing won’t undo it.'
              : !voice.available && !insert
                ? 'Waiting for a connection. Nothing will send automatically.'
                : text === undefined
                  ? 'Transcribe to review the words first.'
                  : insert
                    ? 'Add the words to your draft without sending.'
                    : 'Edit the words here or discard them.'}
      </p>
      {note.error ? (
        <p className="text-detail mt-1 break-words text-foreground-warning">{note.error}</p>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-1">
        <Button variant="ghost" onClick={() => voice.drafts.discard(draftKey)}>
          {uncertain ? 'Dismiss' : 'Discard'}
        </Button>
        {text === undefined ? (
          <Button
            className="flex-1"
            variant="primary"
            disabled={!voice.available || !voice.canRecord}
            onClick={() => void voice.transcribe(draftKey, note)}
          >
            Transcribe
          </Button>
        ) : insert ? (
          <Button
            className="flex-1"
            variant="primary"
            disabled={!text.trim()}
            onClick={() => {
              if (voice.drafts.notes.get(draftKey) !== note) return;
              insert(text.trim());
              voice.drafts.discard(draftKey);
            }}
          >
            Add to draft
          </Button>
        ) : note.answerOnly || restarted || delivery === 'unverifiable' ? null : (
          <Button
            className="flex-1"
            variant="primary"
            disabled={!voice.canRetry(note)}
            onClick={() => void voice.sendReviewed(note)}
          >
            {delivery ? 'Retry' : 'Send'}
          </Button>
        )}
      </div>
    </VoiceCard>
  );
});

function noticeIcon(kind: VoiceNotice['kind'] | 'host'): ReactNode {
  // A warning glyph, never a fill: the words carry the rest.
  const className = 'size-4 shrink-0 text-foreground-warning';
  if (kind.startsWith('mic-') || kind === 'silent') {
    return <MicOff className={className} aria-hidden="true" />;
  }
  if (kind === 'offline') return <WifiOff className={className} aria-hidden="true" />;
  return <TriangleAlert className={className} aria-hidden="true" />;
}

/** A dismissable problem: something on this device, on the way to the host, or on the host. */
export function ProblemCard({
  kind,
  title,
  body,
  onDismiss,
}: {
  kind: VoiceNotice['kind'] | 'host';
  title: string;
  body: string;
  onDismiss(): void;
}) {
  return (
    <VoiceCard role="alert">
      <CardHeader
        glyph={noticeIcon(kind)}
        title={title}
        action={
          // Out of the line's height, so the body sits under the title as in the other cards.
          <IconButton label="Dismiss" className="-my-2.5 -mr-2.5" onClick={onDismiss}>
            <X className="size-4" aria-hidden="true" />
          </IconButton>
        }
      />
      <p className="text-detail mt-0.5 pl-[1.625rem] break-words text-foreground-muted">{body}</p>
    </VoiceCard>
  );
}
