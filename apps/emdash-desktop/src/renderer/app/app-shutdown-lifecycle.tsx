import { Spinner, toast } from '@emdash/ui/react/primitives';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getAgentRosterStore } from '@core/features/agent-roster/contributions/browser/app-stores';
import { openFileStore } from '@core/features/editor/api/browser/open-file-store/open-file-store';
import { useOpenModal } from '@core/manifests/browser/modal-api';
import type { ActiveSessionSummary } from '@core/primitives/desktop-host/api/host-contract';
import { log } from '@core/primitives/logging/browser/logger';
import { useMementoClient } from '@core/primitives/mementos/react';
import { modalStore } from '@core/primitives/modals/react/modal-store';
import { getDesktopWireClient } from '@renderer/lib/runtime/desktop-wire-client';

export function AppShutdownLifecycle() {
  const mementoClient = useMementoClient();
  const openUnsavedChangesModal = useOpenModal('quitUnsavedChangesModal');
  const openConfirmQuitModal = useOpenModal('confirmActionModal');
  const activeRequestId = useRef<string | null>(null);
  const shutdownStarted = useRef(false);
  const [shuttingDown, setShuttingDown] = useState(false);
  const [showOverlay, setShowOverlay] = useState(false);

  const runQuitGuards = useCallback(
    async (requestId: string, summary: ActiveSessionSummary): Promise<boolean> => {
      // All dirty buffers — file tabs and editable diffs alike — live in the
      // app-global OpenFileStore.
      const dirtyCount = openFileStore.dirtyEntries().length;
      if (dirtyCount > 0) {
        const outcome = await openUnsavedChangesModal({ count: dirtyCount });
        if (!outcome.success || activeRequestId.current !== requestId) return false;

        try {
          if (outcome.data === 'save-all') {
            const allSaved = await openFileStore.saveAllDirty();
            if (!allSaved) {
              toast.error('Could not save all files', {
                description: 'Resolve any file conflicts and try quitting again.',
              });
              return false;
            }
          } else {
            openFileStore.discardAllDirty();
          }
        } catch (error) {
          log.error('Failed to resolve unsaved files before quit:', error);
          toast.error('Could not resolve unsaved files', {
            description: 'Your changes were kept. Try quitting again.',
          });
          return false;
        }
      }

      if (activeRequestId.current !== requestId) return false;
      const confirmation = await openConfirmQuitModal({
        title: 'Quit Maestro?',
        description: `${describeShutdownImpact(summary)}${describeRunningAgents()}`,
        confirmLabel: 'Quit',
      });
      return confirmation.success && activeRequestId.current === requestId;
    },
    [openConfirmQuitModal, openUnsavedChangesModal]
  );

  const handleConfirmationRequest = useCallback(
    async (requestId: string, summary: ActiveSessionSummary): Promise<void> => {
      activeRequestId.current = requestId;
      const confirmed = await runQuitGuards(requestId, summary);
      if (activeRequestId.current === requestId) activeRequestId.current = null;
      const client = await getDesktopWireClient();
      await client.host.resolveQuitConfirmation({ requestId, confirmed });
    },
    [runQuitGuards]
  );

  const handleShutdownStarted = useCallback(async (): Promise<void> => {
    if (shutdownStarted.current) return;
    shutdownStarted.current = true;
    setShuttingDown(true);
    const client = await getDesktopWireClient();
    try {
      await mementoClient.flush();
    } catch (error) {
      log.error('Failed to flush mementos during shutdown:', error);
    } finally {
      await client.host.ackShutdownFlush();
    }
  }, [mementoClient]);

  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    void getDesktopWireClient().then(async (client) => {
      const nextUnsubscribe = await client.host.events.subscribe(undefined, {
        onEvent: (event) => {
          if (event.type === 'quit-confirmation-requested') {
            void handleConfirmationRequest(event.requestId, event.summary);
          } else if (event.type === 'quit-confirmation-cancelled') {
            if (activeRequestId.current !== event.requestId) return;
            activeRequestId.current = null;
            modalStore.dismissAll('passive');
          } else if (event.type === 'shutdown-started') {
            void handleShutdownStarted();
          }
        },
        onGap: () => {
          log.warn('Host event stream gap during shutdown lifecycle');
        },
      });
      if (disposed) {
        nextUnsubscribe();
        return;
      }
      unsubscribe = nextUnsubscribe;
      await client.host.shutdownReady();
    });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [handleConfirmationRequest, handleShutdownStarted]);

  useEffect(() => {
    if (!shuttingDown) return;
    const timer = setTimeout(() => setShowOverlay(true), 500);
    return () => clearTimeout(timer);
  }, [shuttingDown]);

  return showOverlay ? <ShutdownOverlay /> : null;
}

function ShutdownOverlay() {
  const overlay = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const blockInput = (event: KeyboardEvent): void => {
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener('keydown', blockInput, true);
    overlay.current?.focus();
    return () => window.removeEventListener('keydown', blockInput, true);
  }, []);

  return (
    <div
      ref={overlay}
      role="alertdialog"
      aria-modal="true"
      aria-label="Shutting down Maestro"
      tabIndex={-1}
      // The app's own content surface covers everything while it closes: a passive spinner, one
      // line of what is happening and one muted line of why it takes a moment.
      className="fixed inset-0 z-9999 flex items-center justify-center bg-background outline-none motion-safe:animate-in motion-safe:duration-300 motion-safe:fade-in"
    >
      <div className="flex flex-col items-center text-center">
        <Spinner className="text-foreground-passive" />
        <p className="mt-4 text-sm text-foreground">Shutting down…</p>
        <p className="mt-1 text-xs text-foreground-muted">
          Stopping sessions and saving your layout.
        </p>
      </div>
    </div>
  );
}

/** Names the running agents so the user knows exactly what quitting interrupts. */
function describeRunningAgents(): string {
  const roster = getAgentRosterStore();
  const running = roster.entries.filter((entry) => entry.sessionActive);
  if (running.length === 0) return '';
  const names = running
    .slice(0, 6)
    .map((entry) => `${roster.spokenName(entry.conversationId)} (${entry.taskName})`);
  const more = running.length > 6 ? ` and ${running.length - 6} more` : '';
  return ` Running: ${names.join(', ')}${more}. You can resume them from their tasks after restarting.`;
}

function describeShutdownImpact(summary: ActiveSessionSummary): string {
  const localAgents = summary.acpSessions + summary.localTuiSessions;
  const impacts: string[] = [];
  if (localAgents > 0) {
    impacts.push(`${localAgents} running agent ${localAgents === 1 ? 'session' : 'sessions'}`);
  }
  if (summary.terminals > 0) {
    impacts.push(`${summary.terminals} ${summary.terminals === 1 ? 'terminal' : 'terminals'}`);
  }

  const stopped =
    impacts.length > 0
      ? `${summary.incomplete ? 'At least ' : ''}${impacts.join(' and ')} may be stopped.`
      : summary.incomplete
        ? 'Running agent sessions and terminals may be stopped.'
        : 'Background services and automations will stop.';
  const remote =
    summary.remoteSessions > 0
      ? ` ${summary.incomplete ? 'At least ' : ''}${summary.remoteSessions} remote ${summary.remoteSessions === 1 ? 'session' : 'sessions'} will keep running.`
      : '';
  return `${stopped}${remote}`;
}
