import { ChevronDown } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useId, type FormEvent, type ReactNode } from 'react';
import { mostRecentProjectId } from '../lib/agent-groups';
import { promptOutbox } from '../state/prompt-outbox';
import { useApp, useRouter } from './app-context';
import { Button, Spinner, TextAction } from './controls';
import { Sheet } from './Sheet';

const PROMPT_MAX = 100_000;

/** Starts a new agent on the host: pick a project and an agent, say what to do. */
export const NewAgentSheet = observer(function NewAgentSheet() {
  const app = useApp();
  const router = useRouter();
  const formId = useId();
  const promptId = useId();
  const overview = app.overview;
  const projects = overview?.projects ?? [];
  const providers = overview?.providers ?? [];

  const outbox = promptOutbox(app);
  const { projectId: projectChoice, providerId: providerChoice, prompt, attempt } = outbox.newAgent;
  const busy = attempt?.status === 'sending';
  const uncertain = attempt?.status === 'uncertain';
  const locked = busy || uncertain;

  // Defaults are derived until the user chooses, so they are right even if the overview
  // arrives after the sheet opens (a deep link to /new).
  const projectId =
    projectChoice ??
    (app.projectFilter && projects.some((project) => project.id === app.projectFilter)
      ? app.projectFilter
      : mostRecentProjectId(
          app.agents,
          projects.map((project) => project.id)
        ));
  const providerId =
    providerChoice ??
    (overview?.defaultProviderId &&
    providers.some((provider) => provider.id === overview.defaultProviderId)
      ? overview.defaultProviderId
      : (providers[0]?.id ?? null));

  const close = (): void => router.back();
  const draft = { projectId, providerId, prompt };
  const hostChanged = attempt && attempt.bootId !== overview?.host.bootId;
  const missingProject = !projects.some((project) => project.id === projectId);
  const missingProvider = !!providerId && !providers.some((provider) => provider.id === providerId);
  const canStart =
    outbox.ready &&
    app.canSend &&
    !!app.api &&
    !!overview?.host.bootId &&
    !!prompt.trim() &&
    !hostChanged &&
    !busy &&
    !missingProject &&
    !missingProvider;

  const start = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!canStart) return;
    const route = router.route;
    const conversationId = await outbox.startAgent(draft);
    if (!conversationId) return;
    // Closing the sheet or switching agents while starting must not steal the new screen.
    if (router.route === route) router.replace({ name: 'agent', conversationId });
    else app.toast('Agent started.');
  };

  return (
    <Sheet
      title="New agent"
      description={`Runs on ${app.hostName}.`}
      onClose={close}
      footer={
        <Button
          type="submit"
          form={formId}
          variant="primary"
          block
          busy={busy}
          disabled={!canStart}
        >
          {busy ? 'Starting…' : attempt ? 'Retry' : 'Start agent'}
        </Button>
      }
    >
      {outbox.otherTab ? (
        <p className="text-body py-8 text-center text-foreground-muted">
          Switch to this tab to edit the request.
        </p>
      ) : !overview || !outbox.ready ? (
        <div className="flex h-40 items-center justify-center text-foreground-passive">
          <Spinner className="size-5" />
        </div>
      ) : projects.length === 0 ? (
        <p className="text-body py-8 text-center text-balance text-foreground-muted">
          There are no projects on {app.hostName} yet. Add one in Maestro on your computer first.
        </p>
      ) : (
        <form id={formId} onSubmit={(event) => void start(event)} className="flex flex-col gap-5">
          <div>
            <label htmlFor={promptId} className="text-body text-foreground">
              What should it do?
            </label>
            <textarea
              id={promptId}
              value={prompt}
              readOnly={locked}
              maxLength={PROMPT_MAX}
              onChange={(event) => outbox.updateNewAgent({ ...draft, prompt: event.target.value })}
              rows={5}
              autoFocus
              data-autofocus
              placeholder="Describe the task…"
              autoCapitalize="sentences"
              className="field text-reading mt-1.5 block w-full resize-none rounded-md px-3.5 py-3"
            />
          </div>

          <Picker
            label="Project"
            value={projectId ?? ''}
            disabled={locked}
            onChange={(value) => outbox.updateNewAgent({ ...draft, projectId: value })}
            options={projects.map((project) => ({
              value: project.id,
              label: project.local ? project.name : `${project.name} (remote)`,
            }))}
          />
          {providers.length > 0 || missingProvider ? (
            <Picker
              label="Agent"
              value={providerId ?? ''}
              disabled={locked}
              onChange={(value) => outbox.updateNewAgent({ ...draft, providerId: value })}
              options={providers.map((provider) => ({ value: provider.id, label: provider.name }))}
            />
          ) : null}

          <div role="status" className="text-detail -mt-2 text-foreground-muted">
            {outbox.storageFailed ? (
              <p className="text-foreground-warning">Changes aren’t saved outside this tab.</p>
            ) : null}
            {!app.canSend ? (
              <p>You can write offline. Start the agent once connected.</p>
            ) : !overview.host.bootId ? (
              <p>Update Maestro on your computer before starting an agent.</p>
            ) : missingProject || missingProvider ? (
              <p>Choose an available project and agent.</p>
            ) : null}
            {attempt?.reason ? (
              <p className="text-foreground-warning">
                {uncertain ? 'Start uncertain. ' : 'Failed. '}
                {attempt.reason}
              </p>
            ) : null}
            {hostChanged ? (
              <p>The host restarted. Check the agent list before starting again.</p>
            ) : null}
            {!busy && (uncertain || hostChanged) ? (
              <TextAction className="text-detail" onClick={() => outbox.updateNewAgent(draft)}>
                Edit as a new request
              </TextAction>
            ) : null}
          </div>
        </form>
      )}
    </Sheet>
  );
});

type PickerProps = {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  disabled: boolean;
  onChange(value: string): void;
  hint?: ReactNode;
};

/** A native select, styled: on a phone nothing beats the system picker wheel. */
function Picker({ label, value, options, disabled, onChange, hint }: PickerProps) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="text-body text-foreground">
        {label}
      </label>
      <div className="relative mt-1.5">
        <select
          id={id}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          className="field text-reading h-12 w-full appearance-none truncate rounded-md pr-10 pl-3.5"
        >
          {!options.some((option) => option.value === value) ? (
            <option value={value} disabled>
              Unavailable
            </option>
          ) : null}
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <ChevronDown
          className="pointer-events-none absolute top-1/2 right-3.5 size-4 -translate-y-1/2 text-foreground-passive"
          aria-hidden="true"
        />
      </div>
      {hint}
    </div>
  );
}
