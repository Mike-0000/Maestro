import { Notification } from 'electron';
import type {
  EmitNotificationDelivery,
  NotificationSink,
} from '@core/services/notifications/api/ports';
import { focusAppFromNotification } from '@main/host/window';

export function createSystemNotificationSink(
  emitDelivery: EmitNotificationDelivery,
  options: {
    /**
     * The viewer a click on this computer's banner is addressed to (the host window's), so a
     * client page elsewhere does not navigate too. Unaddressed when omitted or null.
     */
    viewerId?: () => string | null;
  } = {}
): NotificationSink {
  const active = new Map<string, Notification>();

  return {
    id: 'system',
    deliver({ notification, summary }) {
      if (!Notification.isSupported()) return;

      active.get(notification.groupKey)?.close();

      const banner = new Notification({
        title: summary.title,
        body: summary.body,
        silent: true,
      });
      active.set(notification.groupKey, banner);

      const release = () => {
        if (active.get(notification.groupKey) === banner) {
          active.delete(notification.groupKey);
        }
      };
      banner.on('close', release);
      banner.on('failed', release);
      banner.on('click', () => {
        focusAppFromNotification();
        release();
        const viewerId = options.viewerId?.() ?? null;
        emitDelivery({
          type: 'open',
          notificationId: notification.id,
          target: notification.target,
          ...(viewerId ? { viewerId } : {}),
        });
      });

      banner.show();
    },
  };
}
