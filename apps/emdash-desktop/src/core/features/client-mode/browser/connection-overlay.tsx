import { Button, Spinner } from '@emdash/ui/react/primitives';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { ClientSessionStatus } from '../api/client-session-contract';
import { BlockedPanel } from './blocked-panel';
import { attemptLabel, hostLabel, RECONNECT_GRACE_MS } from './client-session-format';
import {
  getClientSessionStore,
  useClientSession,
  type ClientSession,
} from './client-session-store';
import type { ClientUpdatesPort } from './client-update';
import { QuitAction, StatePanel, useSessionAction } from './state-panel';

export type ConnectionOverlayProps = {
  session?: ClientSession;
  windowChrome?: ReactNode;
  /** How long before the status adds stale-data details. It never takes focus on a drop. */
  graceMs?: number;
  getUpdatesClient?: () => Promise<ClientUpdatesPort>;
};

const FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';
const LOCAL =
  '[data-client-local], [data-connection-overlay], [data-client-connection-pill], [data-slot="dialog-content"]:has([data-client-local])';
const ACTION = [
  '[data-tone="destructive"]',
  '[data-variant="destructive"]',
  '[data-slot="permission-band"] button',
  '[data-slot="queued-prompts-band"] button',
  'button[aria-label="Send"]',
  'button[aria-label="Send message"]',
  'button[aria-label="Queue message"]',
].join(', ');
const PROMPT = '.ProseMirror, textarea[aria-label="Message the conductor"]';

/**
 * Prevent optimistic actions (especially clearing a draft on submit) before the app sees them.
 * The network hop independently rejects writes, including non-DOM calls and a racing disconnect.
 * Keep native editing, selection, scrolling, copy and local navigation available.
 */
function guardStaleInput(event: Event): void {
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest(LOCAL)) return;
  if (event instanceof KeyboardEvent) {
    if (event.isComposing || (event.key !== 'Enter' && event.key !== ' ')) return;
    const submit = event.key === 'Enter' && !event.shiftKey && target?.closest(PROMPT);
    if (!submit && !target?.closest(ACTION)) return;
  } else if (!target?.closest(ACTION)) {
    return;
  }
  event.preventDefault();
  event.stopImmediatePropagation();
}

/** Only a refusal or removal locks the workspace. Retrying it must not reveal private content. */
export function ConnectionOverlay({
  session = getClientSessionStore(),
  windowChrome,
  graceMs = RECONNECT_GRACE_MS,
  getUpdatesClient,
}: ConnectionOverlayProps) {
  const { status } = useClientSession(session);
  const phase = status?.phase;
  const linking = phase === 'connecting' || phase === 'reconnecting';
  const refused = phase === 'blocked' || phase === 'unpaired';
  const [locked, setLocked] = useState(false);
  const blocking = refused || (linking && locked);
  const card = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  useLayoutEffect(() => {
    if (!linking) setLocked(refused);
  }, [linking, refused]);

  // Installed before workspace shortcuts. Read the store at dispatch, not the last render.
  useLayoutEffect(() => {
    const controller = new AbortController();
    const guard = (event: Event) => {
      const current = session.getSnapshot().status?.phase;
      if (!current || current === 'connected') return;
      const dialog = card.current;
      if (!dialog) {
        guardStaleInput(event);
        return;
      }
      if (!(event instanceof KeyboardEvent)) return;
      event.stopImmediatePropagation();
      if (event.type !== 'keydown' || event.key !== 'Tab') return;
      const controls = dialog.querySelectorAll<HTMLElement>(FOCUSABLE);
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (document.activeElement === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    };
    for (const name of ['keydown', 'pointerdown', 'mousedown', 'click']) {
      window.addEventListener(name, guard, { capture: true, signal: controller.signal });
    }
    return () => controller.abort();
  }, [session]);

  useLayoutEffect(() => {
    const dialog = card.current;
    if (!dialog || !blocking) return;
    // Native modal inertness also covers portalled menus and dialogs from before the refusal.
    const previous = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      // React can remove the dialog before close(), losing native focus restoration.
      if (previous instanceof HTMLElement && previous.isConnected) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [blocking]);

  if (!status || phase === 'connected') return null;
  if (!blocking) return <ReconnectBanner session={session} status={status} graceMs={graceMs} />;

  return (
    <dialog
      ref={card}
      role="alertdialog"
      data-connection-overlay="blocking"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onCancel={(event) => event.preventDefault()}
      className="fixed inset-0 m-0 h-full max-h-none w-full max-w-none items-center justify-center overflow-y-auto bg-background p-4 text-foreground open:flex"
    >
      {windowChrome}
      <div className="surface-elevated my-auto w-full max-w-130 rounded-xl bg-(--em-surface) p-6 text-sm ring-1 ring-border-subtle">
        {linking ? (
          <CheckingAccess session={session} titleId={titleId} descriptionId={descriptionId} />
        ) : phase === 'blocked' ? (
          <BlockedPanel
            session={session}
            status={status}
            variant="dialog"
            titleId={titleId}
            descriptionId={descriptionId}
            getUpdatesClient={getUpdatesClient}
          />
        ) : (
          <UnpairedPanel session={session} titleId={titleId} descriptionId={descriptionId} />
        )}
      </div>
    </dialog>
  );
}

function ReconnectBanner({
  session,
  status,
  graceMs,
}: {
  session: ClientSession;
  status: ClientSessionStatus;
  graceMs: number;
}) {
  const [stale, setStale] = useState(false);
  const action = useSessionAction();
  useEffect(() => {
    const timer = setTimeout(() => setStale(true), graceMs);
    return () => clearTimeout(timer);
  }, [graceMs]);

  return (
    <div
      data-connection-overlay="banner"
      className="surface-elevated pointer-events-none fixed top-1.5 left-1/2 z-9990 flex min-h-7 max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-2 rounded-md bg-(--em-surface) px-2.5 text-xs text-foreground ring-1 ring-border-subtle motion-safe:animate-in motion-safe:duration-300 motion-safe:fade-in"
    >
      <Spinner size="sm" className="shrink-0 text-foreground-passive" />
      <span role="status" className="truncate">
        {stale
          ? 'Reconnecting · Showing last known state'
          : `Reconnecting to ${hostLabel(status.host)}…`}
      </span>
      {stale && status.attempt > 0 ? (
        <span className="hidden shrink-0 text-foreground-muted tabular-nums sm:inline">
          {attemptLabel(status.attempt)}
        </span>
      ) : null}
      {action.error ? <span role="alert">{action.error}</span> : null}
      <Button
        type="button"
        variant="text"
        size="xs"
        className="pointer-events-auto shrink-0 [-webkit-app-region:no-drag]"
        disabled={action.pending !== null}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => action.run('retry', () => session.retryNow())}
      >
        Retry now
      </Button>
    </div>
  );
}

type LockedPanelProps = { session: ClientSession; titleId: string; descriptionId: string };

function CheckingAccess({ session, titleId, descriptionId }: LockedPanelProps) {
  const action = useSessionAction();
  return (
    <StatePanel
      variant="dialog"
      titleId={titleId}
      descriptionId={descriptionId}
      title="Checking access…"
      description="The workspace stays locked until the host confirms access."
      error={action.error}
      primary={
        <Button
          type="button"
          variant="primary"
          disabled={action.pending !== null}
          onClick={() => action.run('retry', () => session.retryNow())}
        >
          Retry now
        </Button>
      }
      secondary={<QuitAction session={session} disabled={action.pending !== null} />}
    />
  );
}

function UnpairedPanel({ session, titleId, descriptionId }: LockedPanelProps) {
  const action = useSessionAction();
  return (
    <StatePanel
      variant="dialog"
      titleId={titleId}
      descriptionId={descriptionId}
      title="This client is no longer paired"
      description="Its host was forgotten. Restart the client to pair it with a host again."
      error={action.error}
      primary={
        <Button
          type="button"
          variant="primary"
          disabled={action.pending !== null}
          onClick={() => action.run('relaunch', () => session.relaunch())}
        >
          Restart the client
        </Button>
      }
      secondary={<QuitAction session={session} disabled={action.pending !== null} />}
    />
  );
}
