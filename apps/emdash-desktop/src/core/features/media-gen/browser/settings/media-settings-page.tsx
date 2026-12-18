import { PageLayout, SettingsRow, SettingsSection } from '@emdash/ui/react/patterns';
import { Button, Input, Select, Switch } from '@emdash/ui/react/primitives';
import { useCallback, useEffect, useState } from 'react';
import { log } from '@core/primitives/logging/browser/logger';
import { getMediaGenClient } from '../../api/browser/client';
import type { MediaKind, MediaModel, MediaSettings, MediaStatus } from '../../api/types';

const FRAME_ENGINE_LABELS: Record<MediaStatus['frameEngine'], string> = {
  chromium: 'Built-in decoder',
  ffmpeg: 'ffmpeg',
  none: 'Not available on this computer',
};

function errorSentence(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? `${fallback} ${error.message}` : fallback;
}

export function MediaSettingsPage() {
  const [status, setStatus] = useState<MediaStatus | null>(null);
  const [message, setMessage] = useState('');

  const refresh = useCallback(async () => {
    try {
      const client = await getMediaGenClient();
      setStatus(await client.getStatus());
      setMessage('');
    } catch (error: unknown) {
      log.warn('media gen: reading settings failed', { error });
      setMessage(errorSentence(error, 'The settings could not be read.'));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const update = useCallback(async (patch: Partial<MediaSettings>) => {
    try {
      const client = await getMediaGenClient();
      setStatus(await client.updateSettings(patch));
      setMessage('');
    } catch (error: unknown) {
      log.warn('media gen: saving settings failed', { error });
      setMessage(errorSentence(error, 'The change was not saved.'));
    }
  }, []);

  const settings = status?.settings;
  const usage = status?.usageToday;

  return (
    <div className="pb-16">
      <PageLayout.Header
        sticky
        draggable
        title="Media generation"
        description={
          message ||
          'Let agents make images and video through OpenRouter and show them to you for review.'
        }
      />
      <div className="flex flex-col gap-10">
        <SettingsSection title="API key">
          <ApiKeyRow present={status?.hasKey} onSaved={setStatus} />
        </SettingsSection>

        <SettingsSection title="Agents">
          <SettingsRow
            label="Let agents generate images and video"
            description="Applies to agent sessions started afterwards; also needs an OpenRouter key."
            control={
              <Switch
                checked={settings?.enabled ?? false}
                disabled={!settings}
                onCheckedChange={(enabled) => void update({ enabled })}
              />
            }
          />
        </SettingsSection>

        <SettingsSection title="Models">
          <ModelRow
            kind="image"
            label="Default image model"
            description="Used when an agent does not name a model."
            value={settings?.defaultImageModel ?? ''}
            disabled={!settings}
            onChange={(defaultImageModel) => void update({ defaultImageModel })}
          />
          <ModelRow
            kind="image"
            label="Fallback image model"
            description="Used when the default image model fails and the agent didn't name a model. Leave empty for no fallback."
            value={settings?.fallbackImageModel ?? ''}
            disabled={!settings}
            allowEmpty
            onChange={(fallbackImageModel) => void update({ fallbackImageModel })}
          />
          <ModelRow
            kind="video"
            label="Default video model"
            description="Used when an agent does not name a model; empty means agents must name one."
            value={settings?.defaultVideoModel ?? ''}
            disabled={!settings}
            allowEmpty
            onChange={(defaultVideoModel) => void update({ defaultVideoModel })}
          />
        </SettingsSection>

        <SettingsSection title="Limits">
          <SettingsRow
            label="Daily spending limit in US dollars"
            description={
              usage
                ? `${status?.overBudget ? "Over today's limit: agents cannot generate until tomorrow or a higher limit. " : ''}Spent today: $${usage.usd.toFixed(2)} on ${usage.images} images and ${usage.videos} videos. 0 means no limit.`
                : '0 means no limit.'
            }
            control={
              <CommitInput
                value={String(settings?.dailyUsd ?? 10)}
                ariaLabel="Daily media spending limit in US dollars"
                className="w-20"
                onCommit={(value) => {
                  const dailyUsd = Number.parseFloat(value);
                  if (dailyUsd >= 0 && dailyUsd <= 1000) void update({ dailyUsd });
                }}
              />
            }
          />
          <SettingsRow
            label="Images per call"
            description="The most images an agent may ask for at once, from 1 to 8."
            control={
              <CommitInput
                value={String(settings?.maxImagesPerCall ?? 4)}
                ariaLabel="Most images per call"
                className="w-20"
                onCommit={(value) => {
                  const maxImagesPerCall = Number.parseInt(value, 10);
                  if (maxImagesPerCall >= 1 && maxImagesPerCall <= 8)
                    void update({ maxImagesPerCall });
                }}
              />
            }
          />
          <SettingsRow
            label="Longest video in seconds"
            description="The longest clip an agent may ask for, from 1 to 60 seconds."
            control={
              <CommitInput
                value={String(settings?.maxVideoSeconds ?? 10)}
                ariaLabel="Longest video in seconds"
                className="w-20"
                onCommit={(value) => {
                  const maxVideoSeconds = Number.parseInt(value, 10);
                  if (maxVideoSeconds >= 1 && maxVideoSeconds <= 60)
                    void update({ maxVideoSeconds });
                }}
              />
            }
          />
        </SettingsSection>

        <SettingsSection title="Video frames">
          <SettingsRow
            label="Frame extraction"
            description={
              status?.frameEngine === 'none'
                ? 'Agents cannot turn videos into frames to look at.'
                : 'How videos are turned into frames agents can look at.'
            }
            control={
              <span className="text-sm text-foreground-muted">
                {status ? FRAME_ENGINE_LABELS[status.frameEngine] : ''}
              </span>
            }
          />
        </SettingsSection>
      </div>
    </div>
  );
}

/** The shared OpenRouter key: stored once, used here and by Voice & Conductor. */
function ApiKeyRow({
  present,
  onSaved,
}: {
  present: boolean | undefined;
  onSaved: (status: MediaStatus) => void;
}) {
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const description = 'The same key Voice & Conductor uses; changing it here changes it there.';
  const save = async (value: string | null) => {
    setSaving(true);
    setMessage('');
    try {
      const client = await getMediaGenClient();
      onSaved(await client.setApiKey({ value }));
      setDraft('');
    } catch (error: unknown) {
      setMessage(errorSentence(error, 'The key was not saved.'));
    } finally {
      setSaving(false);
    }
  };
  return (
    <SettingsRow
      layout="stacked"
      label={
        <>
          OpenRouter
          <span
            className={
              present
                ? 'ml-2 text-xs font-normal text-foreground-muted'
                : 'ml-2 text-xs font-normal text-foreground-passive'
            }
          >
            {present ? 'Saved' : 'Not set'}
          </span>
        </>
      }
      description={message ? `${description} ${message}` : description}
      control={
        <div className="flex w-full items-center gap-4">
          <div className="max-w-md min-w-0 flex-1">
            <Input
              type="password"
              autoComplete="off"
              spellCheck={false}
              aria-label="OpenRouter API key"
              placeholder={present ? 'Paste a new key to replace it' : 'Paste your key'}
              value={draft}
              disabled={saving}
              onChange={(event) => setDraft(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && draft.trim()) void save(draft.trim());
              }}
            />
          </div>
          <Button
            variant="text"
            size="xs"
            disabled={saving || !draft.trim()}
            onClick={() => void save(draft.trim())}
          >
            Save
          </Button>
          {present && (
            <Button variant="text" size="xs" disabled={saving} onClick={() => void save(null)}>
              Clear
            </Button>
          )}
        </div>
      }
    />
  );
}

/** A model picked from OpenRouter's list, or typed by id when it is not listed. */
function ModelRow({
  kind,
  label,
  description,
  value,
  disabled,
  allowEmpty = false,
  onChange,
}: {
  kind: MediaKind;
  label: string;
  description: string;
  value: string;
  disabled: boolean;
  allowEmpty?: boolean;
  onChange: (model: string) => void;
}) {
  const [models, setModels] = useState<readonly MediaModel[]>([]);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState('');

  const load = useCallback(
    async (refresh: boolean) => {
      setLoading(true);
      try {
        const client = await getMediaGenClient();
        const result = await client.listModels({ kind, ...(refresh ? { refresh } : {}) });
        if (result.success) {
          setModels(result.data.models);
          setMessage('');
        } else {
          setMessage(result.error.message);
        }
      } catch (error: unknown) {
        setMessage(errorSentence(error, 'The model list could not be loaded.'));
      } finally {
        setLoading(false);
      }
    },
    [kind]
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const current = models.find((model) => model.id === value);
  return (
    <SettingsRow
      layout="stacked"
      label={label}
      description={message ? `${description} ${message}` : description}
      control={
        <div className="flex w-full flex-wrap items-center gap-4">
          <Select.Root
            value={current ? current.id : ''}
            disabled={disabled || models.length === 0}
            onValueChange={(next) => {
              if (next) onChange(next);
            }}
          >
            <Select.Trigger appearance="input" className="w-72" aria-label={label}>
              <Select.Value>
                {current
                  ? `${current.name} · ${current.priceNote}`
                  : models.length === 0
                    ? 'No models listed'
                    : 'Choose a model'}
              </Select.Value>
            </Select.Trigger>
            <Select.Content align="end">
              {models.map((model) => (
                <Select.Item key={model.id} value={model.id}>
                  {`${model.name} · ${model.priceNote}`}
                </Select.Item>
              ))}
            </Select.Content>
          </Select.Root>
          <CommitInput
            value={value}
            ariaLabel={`${label} id`}
            placeholder="Or type a model id"
            allowEmpty={allowEmpty}
            onCommit={onChange}
          />
          <Button variant="text" size="xs" disabled={loading} onClick={() => void load(true)}>
            Refresh
          </Button>
        </div>
      }
    />
  );
}

function CommitInput({
  value,
  ariaLabel,
  placeholder,
  className = 'w-56',
  allowEmpty = false,
  onCommit,
}: {
  value: string;
  ariaLabel: string;
  placeholder?: string;
  className?: string;
  allowEmpty?: boolean;
  onCommit: (value: string) => void;
}) {
  return (
    <Input
      key={value}
      defaultValue={value}
      aria-label={ariaLabel}
      placeholder={placeholder}
      className={className}
      onBlur={(event) => {
        const next = event.currentTarget.value.trim();
        if ((next || allowEmpty) && next !== value) onCommit(next);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur();
      }}
    />
  );
}
