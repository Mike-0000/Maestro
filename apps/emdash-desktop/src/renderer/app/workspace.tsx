import { Toaster } from '@emdash/ui/react/primitives';
import { BackgroundAppBrowserHost } from '@core/features/browser/contributions/browser/background-app-browser-host';
import { ConductorHud } from '@core/features/conductor/browser/hud/conductor-hud';
import { TaskWindowsHost } from '@core/features/tasks/contributions/browser/task-windows-host';
import { LeftSidebar } from '@core/features/workbench/browser/sidebar/left-sidebar';
import { WindowScope } from '@core/features/workbench/browser/window-scope';
import {
  useWorkspaceSlots,
  useWorkspaceViewParams,
} from '@core/primitives/navigation/browser/navigation-hooks';
import { useTheme } from '@core/primitives/theme/browser';
import { BrowserShortcutForwarding, KeybindingDispatcherMount } from '@renderer/lib/keybindings';
import { WorkspaceContentLayout, WorkspaceLayout } from '@renderer/lib/layout/workspace-layout';

export function Workspace() {
  useTheme();
  const { WrapView, TitlebarSlot, MainPanel } = useWorkspaceSlots();
  const { params } = useWorkspaceViewParams();

  return (
    <WindowScope>
      <BrowserShortcutForwarding />
      <KeybindingDispatcherMount />
      <WorkspaceLayout
        leftSidebar={<LeftSidebar />}
        mainContent={
          <WrapView {...params}>
            <WorkspaceContentLayout titlebarSlot={<TitlebarSlot />} mainPanel={<MainPanel />} />
          </WrapView>
        }
      />
      <BackgroundAppBrowserHost />
      <ConductorHud />
      <TaskWindowsHost />
      <Toaster />
    </WindowScope>
  );
}
