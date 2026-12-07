import type { SoundEvent } from '@core/primitives/agents/api';
import { runNotificationOpenHandler } from '@core/primitives/notifications/browser/open-handlers';
import { viewerId as thisViewerId } from '@core/primitives/viewer/browser/viewer-identity';
import { getNotificationsClient } from '@core/services/notifications/api/client';
import type { NotificationDeliveryEvent } from '@core/services/notifications/api/schemas';

/** Plays a notification sound; injected by the host bootstrap (sound playback lives outside this service). */
export type PlayNotificationSound = (sound: SoundEvent, dedupeKey?: string) => void;

/** Who this page is among the host's viewers. */
export type DeliveryViewer = {
  viewerId: string;
  /** This page should play sounds: it is the active viewer, or nobody is known to be. */
  playsSounds(): boolean;
};

let soundGate: () => boolean = () => true;

/**
 * Sounds play on the active viewer only (one device of several makes the noise). The viewers
 * domain sets the gate (services cannot import features); until it does, every page plays them.
 */
export function setNotificationSoundGate(gate: (() => boolean) | null): void {
  soundGate = gate ?? (() => true);
}

const defaultViewer: DeliveryViewer = {
  viewerId: thisViewerId,
  playsSounds: () => soundGate(),
};

let cleanup: (() => void) | null = null;

/** Handles one delivery event on this page; exported for tests. */
export function handleDeliveryEvent(
  event: NotificationDeliveryEvent,
  playSound: PlayNotificationSound,
  viewer: DeliveryViewer = defaultViewer
): void {
  if (event.type === 'sound') {
    if (viewer.playsSounds()) playSound(event.sound, event.notificationId);
    return;
  }
  // A banner click navigates only the page it happened on.
  if (event.viewerId !== undefined && event.viewerId !== viewer.viewerId) return;
  runNotificationOpenHandler(event.target, event.notificationId);
}

export function initNotificationDeliveryListener(playSound: PlayNotificationSound): () => void {
  if (cleanup) return cleanup;

  let disposed = false;
  let unsubscribe: (() => void) | null = null;

  void getNotificationsClient()
    .then((client) =>
      client.delivery.subscribe(undefined, {
        onEvent(event) {
          handleDeliveryEvent(event, playSound);
        },
        onGap() {},
        onError() {},
      })
    )
    .then((nextUnsubscribe) => {
      if (disposed) {
        nextUnsubscribe();
        return;
      }
      unsubscribe = nextUnsubscribe;
    })
    .catch(() => {});

  cleanup = () => {
    disposed = true;
    unsubscribe?.();
    unsubscribe = null;
    cleanup = null;
  };
  return cleanup;
}
