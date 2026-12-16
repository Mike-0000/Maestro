import { ArrowUp, Check, Mic, Square } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { appendDictation } from '../lib/voice-logic';
import { promptOutbox, type PendingPrompt } from '../state/prompt-outbox';
import type { TerminalSession } from '../state/terminal-session';
import { useApp, useVoice } from './app-context';
import { Spinner, TextAction } from './controls';
import { cx } from './hooks';
import { DictationReview } from './VoiceCards';

type ComposerProps = {
  placeholder: string;
  draftKey: string;
  session: TerminalSession | null;
};

const MAX_HEIGHT_PX = 148;

/**
 * The prompt box. Multi-line, grows with its content, and sends with the button; on a
 * hardware keyboard Enter sends and Shift+Enter adds a line, while a phone's Return key
 * always adds a line (there is no Shift to hold). The mic dictates into the box: the words are
 * transcribed on the host and added to the draft, to be read over and sent by hand.
 */
export const Composer = observer(function Composer({
  placeholder,
  draftKey,
  session,
}: ComposerProps) {
  const app = useApp();
  const voice = useVoice();
  const outbox = promptOutbox(app);
  const { queue } = outbox.thread(draftKey);
  const text = outbox.text(draftKey);
  const editing = queue.some((item) => item.status === 'editing');
  const dictation = voice.dictationPhase(draftKey);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const problem = outbox.problem(draftKey, session?.pasteMode() ?? null);
  const canSend = outbox.ready && !!text.trim() && !problem && dictation === 'idle';
  const delivered = outbox.delivered.has(draftKey);
  const [showReceipt, setShowReceipt] = useState(false);

  useEffect(() => {
    setShowReceipt(delivered);
    if (!delivered) return;
    const timer = window.setTimeout(() => setShowReceipt(false), 3_000);
    return () => window.clearTimeout(timer);
  }, [delivered]);

  useLayoutEffect(() => {
    const field = fieldRef.current;
    if (!field) return;
    const top = field.scrollTop;
    field.style.height = 'auto';
    field.style.height = `${Math.min(field.scrollHeight, MAX_HEIGHT_PX)}px`;
    if (top) field.scrollTop = top;
  }, [text]);

  const ready = outbox.ready;
  useEffect(() => {
    if (ready) return () => voice.leaveDictation(draftKey);
  }, [draftKey, ready, voice]);

  const insert = (dictated: string): void => {
    outbox.setText(draftKey, appendDictation(outbox.text(draftKey), dictated));
  };

  const send = (): void => {
    if (canSend) outbox.submit(draftKey, session?.pasteMode() ?? null);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    const hardwareKeyboard = window.matchMedia('(pointer: fine)').matches;
    if (!hardwareKeyboard && !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    if (!event.repeat) send();
  };

  return (
    <>
      {outbox.ready ? <DictationReview draftKey={draftKey} insert={insert} /> : null}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
        className="composer pb-safe-or-2 min-w-0 px-3 pt-1"
      >
        <div role="status" className="scroll-area text-detail max-h-32 text-foreground-muted">
          {outbox.otherTab ? <p className="py-1">Switch to this tab to edit messages.</p> : null}
          {outbox.storageFailed ? (
            <p className="py-1 text-foreground-warning">Changes aren’t saved outside this tab.</p>
          ) : null}
          {queue.map((item, index) => (
            <div
              key={item.operationId}
              className="flex items-center gap-3 border-t border-border-subtle px-1"
            >
              <div className="min-w-0 flex-1 py-1">
                {item.status !== 'editing' ? (
                  <p className="truncate text-foreground">{item.text}</p>
                ) : null}
                <p className="flex items-center gap-1.5">
                  {item.status === 'sending' ? <Spinner className="size-3" /> : null}
                  {item.status === 'waiting' && !app.canSend
                    ? 'Waiting for connection'
                    : STATUS[item.status]}
                </p>
                {item.reason ? <p className="text-foreground-warning">{item.reason}</p> : null}
                {index === 0 &&
                item.status === 'uncertain' &&
                app.canSend &&
                !outbox.canRetry(draftKey, item) ? (
                  <p>Retry unavailable. Check the terminal before sending anything else.</p>
                ) : null}
              </div>
              {(item.status === 'failed' || item.status === 'uncertain') && index === 0 ? (
                <TextAction
                  className="text-detail"
                  disabled={!outbox.canRetry(draftKey, item)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => outbox.retry(draftKey, item)}
                >
                  Retry
                </TextAction>
              ) : null}
              {(item.status === 'waiting' || item.status === 'failed') && !editing ? (
                <TextAction
                  className="text-detail"
                  disabled={dictation !== 'idle'}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    outbox.edit(draftKey, item);
                    fieldRef.current?.focus({ preventScroll: true });
                  }}
                >
                  Edit
                </TextAction>
              ) : null}
              {item.status !== 'sending' ? (
                <TextAction
                  className="text-detail"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => outbox.cancel(draftKey, item)}
                >
                  {item.status === 'uncertain' ? 'Dismiss' : 'Cancel'}
                </TextAction>
              ) : null}
            </div>
          ))}
          {!queue.length && delivered && showReceipt ? (
            <p className="flex items-center gap-1 px-1 pb-1">
              <Check className="size-3.5" aria-hidden="true" /> Delivered
            </p>
          ) : null}
          {problem ? <p className="px-1 py-1">{problem}</p> : null}
        </div>
        <div className="flex items-end gap-1.5">
          <label className="sr-only" htmlFor={`composer-${draftKey}`}>
            Message the agent
          </label>
          <textarea
            id={`composer-${draftKey}`}
            ref={fieldRef}
            value={text}
            readOnly={!outbox.ready}
            onChange={(event) => outbox.setText(draftKey, event.target.value)}
            onKeyDown={onKeyDown}
            rows={1}
            placeholder={
              dictation === 'recording'
                ? 'Listening… tap the mic when you’re done'
                : dictation === 'transcribing'
                  ? 'Transcribing…'
                  : placeholder
            }
            autoCapitalize="sentences"
            autoComplete="off"
            enterKeyHint="enter"
            className="field no-scrollbar text-reading min-h-11 min-w-0 flex-1 resize-none rounded-lg px-3.5 py-2.5"
          />
          <DictateButton
            phase={dictation}
            level={dictation === 'recording' ? voice.level : 0}
            disabled={!outbox.ready || (dictation === 'idle' && !voice.canDictate(draftKey))}
            onPress={() => voice.toggleDictation(draftKey, insert)}
            onCancel={() => voice.cancelDictation(draftKey)}
          />
          <button
            type="submit"
            aria-label="Send"
            disabled={!canSend}
            onMouseDown={(event) => event.preventDefault()}
            className={cx(
              'flex size-11 shrink-0 items-center justify-center rounded-full transition-colors duration-150',
              canSend ? 'bg-primary text-primary-foreground' : 'text-foreground-passive'
            )}
          >
            <ArrowUp className="size-5" strokeWidth={2.25} aria-hidden="true" />
          </button>
        </div>
      </form>
    </>
  );
});

const STATUS: Record<PendingPrompt['status'], string> = {
  editing: 'Editing · Send to save',
  waiting: 'Waiting for earlier messages',
  sending: 'Sending…',
  uncertain: 'Delivery uncertain',
  failed: 'Failed',
};

function DictateButton({
  phase,
  level,
  disabled,
  onPress,
  onCancel,
}: {
  phase: 'idle' | 'starting' | 'recording' | 'transcribing';
  level: number;
  disabled: boolean;
  onPress(): void;
  onCancel(): void;
}) {
  const recording = phase === 'recording' || phase === 'starting';
  const label =
    phase === 'transcribing'
      ? 'Transcribing. Tap to cancel'
      : recording
        ? 'Finish dictating'
        : 'Dictate into the message';
  return (
    <span className="relative flex size-11 shrink-0 items-center justify-center">
      {phase === 'recording' ? (
        <span
          aria-hidden="true"
          className="absolute inset-0 rounded-full bg-accent/25 motion-safe:transition-transform motion-safe:duration-100"
          style={{ transform: `scale(${1.08 + level * 0.4})` }}
        />
      ) : null}
      <button
        type="button"
        aria-label={label}
        title={label}
        aria-pressed={recording}
        disabled={disabled}
        // Dictating must not dismiss the on-screen keyboard.
        onMouseDown={(event) => event.preventDefault()}
        onClick={phase === 'transcribing' ? onCancel : onPress}
        className={cx(
          'relative flex size-11 items-center justify-center rounded-full transition-colors duration-150 disabled:opacity-40',
          recording
            ? 'bg-foreground text-foreground-inverse'
            : 'text-foreground-muted hover:bg-surface-hover hover:text-foreground active:bg-surface-hover'
        )}
      >
        {phase === 'transcribing' ? (
          <Spinner />
        ) : recording ? (
          <Square className="size-3.5 fill-current" aria-hidden="true" />
        ) : (
          <Mic className="size-5" aria-hidden="true" />
        )}
      </button>
    </span>
  );
}
