import { StateGlyph } from '@emdash/ui/react/components';
import { Button } from '@emdash/ui/react/primitives';
import { Bot, Hand } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { actorName } from '@core/features/browser/api/browser/task-app-browsers';
import { taskBrowserControl } from '@core/features/browser/api/browser/task-browser-control';
import { getTaskAppBrowsers } from '@core/features/browser/contributions/browser/app-stores';

/**
 * Who may use a task-view browser tab: the developer alone ("You") or also the task's agents and
 * the conductor ("Agents"). Handing it to agents moves the tab to the task's isolated profile
 * first (the same path as the consent prompt); taking it back ends any agent lease in main.
 */
export const BrowserAgentToggle = observer(function BrowserAgentToggle({
  browserId,
  devServerUrls,
}: {
  browserId: string;
  devServerUrls: readonly string[];
}) {
  const agents = taskBrowserControl.control(browserId) === 'agents';
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      aria-pressed={agents}
      onClick={() => {
        if (agents) taskBrowserControl.takeBack(browserId);
        else void taskBrowserControl.handOver(browserId, devServerUrls);
      }}
      title={
        agents
          ? 'Agents and the conductor may use this browser. Click to take it back.'
          : "Only you use this browser. Click to let this task's agents and the conductor use it (it moves to the task's isolated profile, without your logins)."
      }
      className="shrink-0 gap-1 px-1.5 text-tiny"
    >
      {agents ? <Bot className="size-3.5" /> : <Hand className="size-3.5" />}
      {agents ? 'Agents' : 'You'}
    </Button>
  );
});

/**
 * Shown while agents may use the tab: who is driving it right now (a model holding the control
 * lease, with its last action) and the developer's ways to stop it or take the tab back.
 */
export const BrowserAgentBanner = observer(function BrowserAgentBanner({
  browserId,
}: {
  browserId: string;
}) {
  const browsers = getTaskAppBrowsers();
  const agents = taskBrowserControl.control(browserId) === 'agents';
  const lease = browsers.leases.get(browserId);
  const leased = lease !== undefined && browsers.isLeased(browserId);
  if (!agents && !leased) return null;
  const label = leased
    ? (browsers.activity.get(browserId) ?? `${actorName(lease.actor)} is driving the app`)
    : null;
  return (
    <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border-subtle px-3 py-1 text-xs text-foreground-muted">
      {label ? (
        <span className="flex min-w-0 items-center gap-1.5 text-foreground">
          <StateGlyph state="working" size="sm" />
          <span className="truncate">{label}</span>
        </span>
      ) : (
        <span>This task&apos;s agents can see and use this browser (isolated profile).</span>
      )}
      <span className="flex shrink-0 items-center gap-1">
        {leased && (
          <Button type="button" variant="text" onClick={() => void browsers.stopLease(browserId)}>
            Stop
          </Button>
        )}
        {agents && (
          <Button
            type="button"
            variant="text"
            onClick={() => taskBrowserControl.takeBack(browserId)}
          >
            Take back
          </Button>
        )}
      </span>
    </div>
  );
});
