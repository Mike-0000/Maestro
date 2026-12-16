import {
  ArrowBigUp,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowRightToLine,
  ArrowUp,
  CornerDownLeft,
} from 'lucide-react';
import { useEffect, useRef, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import type { TerminalKey } from '../lib/terminal-keys';
import { cx } from './hooks';

type KeyBarProps = {
  disabled: boolean;
  /** Offer one-tap answers (y / n / 1 / 2 / 3) while the agent is waiting on a prompt. */
  showReplies: boolean;
  onKey(key: TerminalKey): void;
  onText(text: string): void;
};

const QUICK_REPLIES = ['y', 'n', '1', '2', '3'] as const;

const REPEAT_DELAY_MS = 380;
const REPEAT_INTERVAL_MS = 75;

/**
 * The keys a phone keyboard does not have. Tapping one never takes focus from the composer,
 * so the on-screen keyboard stays exactly as it was.
 */
export function KeyBar({ disabled, showReplies, onKey, onText }: KeyBarProps) {
  return (
    <fieldset
      disabled={disabled}
      aria-label="Terminal keys"
      className="keybar no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto px-3 pt-1 pb-1 disabled:opacity-45"
    >
      {showReplies ? (
        <>
          {QUICK_REPLIES.map((reply) => (
            <KeyButton
              key={reply}
              label={`Send ${reply}`}
              tone="reply"
              onPress={() => onText(reply)}
            >
              {reply}
            </KeyButton>
          ))}
          <span aria-hidden="true" className="w-2 shrink-0" />
        </>
      ) : null}
      <KeyButton label="Escape" onPress={() => onKey('escape')}>
        esc
      </KeyButton>
      <KeyButton label="Enter" onPress={() => onKey('enter')}>
        <CornerDownLeft className="size-4" aria-hidden="true" />
      </KeyButton>
      <KeyButton label="Tab" onPress={() => onKey('tab')}>
        <ArrowRightToLine className="size-4" aria-hidden="true" />
      </KeyButton>
      <KeyButton label="Shift Tab" onPress={() => onKey('shift-tab')}>
        <ArrowBigUp className="size-4" aria-hidden="true" />
        <ArrowRightToLine className="-ml-0.5 size-4" aria-hidden="true" />
      </KeyButton>
      <KeyButton label="Up arrow" repeat={!disabled} onPress={() => onKey('up')}>
        <ArrowUp className="size-4" aria-hidden="true" />
      </KeyButton>
      <KeyButton label="Down arrow" repeat={!disabled} onPress={() => onKey('down')}>
        <ArrowDown className="size-4" aria-hidden="true" />
      </KeyButton>
      <KeyButton label="Left arrow" repeat={!disabled} onPress={() => onKey('left')}>
        <ArrowLeft className="size-4" aria-hidden="true" />
      </KeyButton>
      <KeyButton label="Right arrow" repeat={!disabled} onPress={() => onKey('right')}>
        <ArrowRight className="size-4" aria-hidden="true" />
      </KeyButton>
      <span aria-hidden="true" className="w-2 shrink-0" />
      <KeyButton label="Control C, interrupt" onPress={() => onKey('ctrl-c')}>
        ctrl c
      </KeyButton>
    </fieldset>
  );
}

type KeyButtonProps = {
  label: string;
  /** A one-tap answer reads at full strength; the keys stay muted. */
  tone?: 'key' | 'reply';
  /** Holding the key repeats it, like a hardware keyboard. */
  repeat?: boolean;
  onPress(): void;
  children: ReactNode;
};

const KEY_TONES: Record<NonNullable<KeyButtonProps['tone']>, string> = {
  key: 'text-foreground-muted',
  reply: 'font-medium text-foreground',
};

function tick(): void {
  try {
    navigator.vibrate?.(6);
  } catch {
    // Haptics are a nicety.
  }
}

function KeyButton({ label, tone = 'key', repeat = false, onPress, children }: KeyButtonProps) {
  const timers = useRef<{ delay?: number; interval?: number; repeated: boolean }>({
    repeated: false,
  });
  const pressRef = useRef(onPress);
  pressRef.current = onPress;

  const stop = (): void => {
    window.clearTimeout(timers.current.delay);
    window.clearInterval(timers.current.interval);
  };
  useEffect(() => {
    if (!repeat) return;
    window.addEventListener('blur', stop);
    document.addEventListener('visibilitychange', stop);
    return () => {
      stop();
      window.removeEventListener('blur', stop);
      document.removeEventListener('visibilitychange', stop);
    };
  }, [repeat]);

  const onPointerDown = (event: PointerEvent<HTMLButtonElement>): void => {
    if (!repeat || event.button !== 0) return;
    stop();
    timers.current.repeated = false;
    timers.current.delay = window.setTimeout(() => {
      timers.current.repeated = true;
      pressRef.current();
      timers.current.interval = window.setInterval(() => pressRef.current(), REPEAT_INTERVAL_MS);
    }, REPEAT_DELAY_MS);
  };

  const onClick = (): void => {
    // A hold already sent its keys; the click that ends it must not send one more.
    if (timers.current.repeated) {
      timers.current.repeated = false;
      return;
    }
    tick();
    onPress();
  };

  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      // Keeps focus (and the on-screen keyboard) where it is.
      onMouseDown={(event: MouseEvent) => event.preventDefault()}
      onPointerDown={onPointerDown}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      onContextMenu={(event) => event.preventDefault()}
      onClick={onClick}
      className={cx(
        'inline-flex h-11 min-w-11 shrink-0 items-center justify-center rounded-md bg-surface-emphasis px-3 font-mono text-detail',
        'transition-colors duration-100 hover:text-foreground active:bg-surface-selected',
        KEY_TONES[tone]
      )}
    >
      {children}
    </button>
  );
}
