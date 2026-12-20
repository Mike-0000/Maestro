import { observer } from 'mobx-react-lite';
import { useCallback, useLayoutEffect } from 'react';
import { browserTabMounts } from '@core/features/browser/api/browser/browser-tab-mounts';
import { BrowserSurface } from '@core/features/browser/contributions/browser/browser-surface';
import { usePreviewServers } from '@core/features/workbench/api/browser/task-composition-context';
import {
  cycleNextTabCommand,
  cyclePreviousTabCommand,
} from '@core/features/workbench/contributions/commands';
import { usePaneContext } from '@core/primitives/workbench-shell/browser/tabs/pane-context';
import { BrowserAgentBanner, BrowserAgentToggle } from './browser-agent-controls';

/** Browser task tab: a `BrowserSurface` wired to its pane's tab cycling and dev servers. */
export const BrowserPane = observer(function BrowserPane({
  browserId,
  visible,
}: {
  browserId: string;
  visible: boolean;
}) {
  const { scopeInstance } = usePaneContext();
  // While this tab's page is mounted, the background host gives the browser up to it.
  useLayoutEffect(() => browserTabMounts.mount(browserId), [browserId]);
  const previewServers = usePreviewServers();
  const cycleTab = useCallback(
    (direction: 'next' | 'previous') => {
      const command = direction === 'next' ? cycleNextTabCommand : cyclePreviousTabCommand;
      void scopeInstance?.getCommand(command)?.execute(undefined, 'keybinding');
    },
    [scopeInstance]
  );
  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* While agents may use the tab the developer always sees so, who drives it, and how to
          stop it or take it back. */}
      <BrowserAgentBanner browserId={browserId} />
      <div className="min-h-0 flex-1">
        <BrowserSurface
          browserId={browserId}
          visible={visible}
          devServerUrls={previewServers.urls}
          onCycleTab={cycleTab}
          toolbarControls={
            <BrowserAgentToggle browserId={browserId} devServerUrls={previewServers.urls} />
          }
        />
      </div>
    </div>
  );
});
