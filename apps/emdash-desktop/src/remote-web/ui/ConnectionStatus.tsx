import { observer } from 'mobx-react-lite';
import { formatRelativeTime } from '../lib/relative-time';
import { useApp } from './app-context';
import { cx } from './hooks';

/** Uses the existing header line so a connection change never moves the terminal or composer. */
export const ConnectionStatus = observer(function ConnectionStatus({
  className,
}: {
  className?: string;
}) {
  const app = useApp();
  const stale = app.lastSyncedAt > 0 && !app.canSend;
  const age = stale ? formatRelativeTime(app.lastSyncedAt, app.now) : '';
  const updated = app.api ? 'Updated' : 'Saved';
  const offline = !navigator.onLine || (app.staleSince > 0 && app.now - app.staleSince >= 10_000);
  let status: string;
  if (app.slow) status = 'Slow connection';
  else if (app.canSend) status = 'Connected';
  else if (app.linkUp) status = 'Syncing…';
  else if (offline) status = 'Offline';
  else status = app.linkStatus === 'connecting' ? 'Connecting…' : 'Reconnecting…';
  return (
    <span
      role="status"
      aria-live="polite"
      className={cx('min-w-0 truncate', className)}
      title={stale ? `Last synced ${new Date(app.lastSyncedAt).toLocaleString()}` : undefined}
    >
      {status}
      {stale ? ` · ${updated} ${age === 'now' ? 'just now' : `${age} ago`}` : ''}
    </span>
  );
});
