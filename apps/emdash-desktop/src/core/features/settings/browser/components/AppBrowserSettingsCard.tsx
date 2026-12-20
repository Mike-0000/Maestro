import { SettingsSection } from '@emdash/ui/react/patterns';
import { Switch } from '@emdash/ui/react/primitives';
import { useAppSettingsKey } from '@core/features/settings/api/browser/use-app-settings-key';
import { SettingRow } from './SettingRow';

/** The task app browser (a browser tab in each task's own view) and who may watch or drive it. */
export function AppBrowserSettingsCard() {
  const { value, update, isLoading, isSaving } = useAppSettingsKey('canvasBrowser');
  const disabled = isLoading || isSaving || !value;
  const off = disabled || value?.enabled === false;

  return (
    <SettingsSection title="App browser">
      <SettingRow
        title="Let agents and the conductor use the app browser"
        description="A task's running app opens in a browser tab in the task's own view (Run app, Show app, agents' requests). Agents can keep using it while you are elsewhere."
        control={
          <Switch
            checked={value?.enabled ?? true}
            disabled={disabled}
            aria-label="Let agents and the conductor use the app browser"
            onCheckedChange={(next) => update({ enabled: next })}
          />
        }
      />
      <SettingRow
        title="Coding agents can use their task's app"
        description="Agents get Maestro browser tools for their own task's browser tab: screenshots and page structure any time, clicking and typing once the tab is set to Agents. New agent sessions pick this up."
        control={
          <Switch
            checked={value?.agentControl ?? true}
            disabled={off}
            aria-label="Coding agents can use their task's app"
            onCheckedChange={(next) => update({ agentControl: next })}
          />
        }
      />
      <SettingRow
        title="Conductor can use apps"
        description="The conductor can look at and use apps in browser tabs set to Agents."
        control={
          <Switch
            checked={value?.conductorControl ?? true}
            disabled={off}
            aria-label="Conductor can use apps"
            onCheckedChange={(next) => update({ conductorControl: next })}
          />
        }
      />
      <SettingRow
        title="Conductor can open public websites"
        description="When you ask for one, the conductor can open an https site on the public internet in a task's browser tab. You confirm each new site, private-network addresses stay blocked, and coding agents never get this. Agent tabs use their own profile, without your logins."
        control={
          <Switch
            checked={value?.conductorPublicWeb ?? false}
            disabled={off || value?.conductorControl === false}
            aria-label="Conductor can open public websites"
            onCheckedChange={(next) => update({ conductorPublicWeb: next })}
          />
        }
      />
    </SettingsSection>
  );
}
