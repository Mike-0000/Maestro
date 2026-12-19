import { Button, Popover, Select, Switch } from '@emdash/ui/react/primitives';
import { RotateCcw, RotateCw, Sun } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import type { EnvironmentChoice, ToneMappingChoice, ViewerSettings } from './types';
import { Hint } from './viewer-toolbar';

const ENVIRONMENTS: readonly { value: EnvironmentChoice; label: string }[] = [
  { value: 'studio', label: 'Studio' },
  { value: 'flat', label: 'Flat' },
];

const TONE_MAPPINGS: readonly { value: ToneMappingChoice; label: string; hint: string }[] = [
  { value: 'neutral', label: 'Neutral', hint: 'Khronos PBR Neutral, keeps base colours' },
  { value: 'agx', label: 'AgX', hint: 'Blender’s default view transform' },
  { value: 'none', label: 'None', hint: 'Blender’s Standard, clips highlights' },
];

const EXPOSURE_STOPS = [-2, -1, -0.5, 0, 0.5, 1, 2] as const;
const LIGHT_STEP_DEG = 45;

export function formatStops(stops: number): string {
  if (stops === 0) return '0 EV';
  return `${stops > 0 ? '+' : '−'}${Math.abs(stops)} EV`;
}

/** Degrees folded into (−180, 180], so the readout never grows past a half turn. */
export function normalizeAngle(degrees: number): number {
  const folded = ((((degrees + 180) % 360) + 360) % 360) - 180;
  return folded === -180 ? 180 : folded;
}

function Row({
  label,
  htmlFor,
  children,
}: {
  label: string;
  htmlFor?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex h-7 items-center justify-between gap-3">
      <label htmlFor={htmlFor} className="text-xs text-foreground-muted">
        {label}
      </label>
      {children}
    </div>
  );
}

const LIGHTING_KEYS = [
  'environment',
  'lightAngleDeg',
  'exposureStops',
  'toneMapping',
  'modelLights',
] as const satisfies readonly (keyof ViewerSettings)[];

/**
 * Environment, light angle, exposure, tone mapping and the file's own lights, behind one
 * toolbar button. The kit has no slider, so exposure is a stepped Select and the light angle a
 * pair of 45° buttons around a readout.
 */
export function LightingPopover({
  settings,
  defaults,
  hasModelLights,
  onUpdate,
}: {
  settings: ViewerSettings;
  defaults: ViewerSettings;
  hasModelLights: boolean;
  onUpdate: (patch: Partial<ViewerSettings>) => void;
}) {
  const id = useId();
  const angle = normalizeAngle(settings.lightAngleDeg);
  const isDefault = LIGHTING_KEYS.every((key) => settings[key] === defaults[key]);
  const tone = TONE_MAPPINGS.find((entry) => entry.value === settings.toneMapping);

  return (
    <Popover.Root>
      <Hint
        label="Lighting"
        render={
          <Popover.Trigger
            render={<Button variant="ghost" size="xs" icon aria-label="Lighting" />}
          />
        }
      >
        <Sun className="size-3.5" aria-hidden />
      </Hint>
      <Popover.Content align="start" className="w-68 gap-1 p-3">
        <Popover.Title className="mb-1.5 text-sm">Lighting</Popover.Title>
        <Row label="Environment" htmlFor={`${id}-env`}>
          <Select.Root
            value={settings.environment}
            onValueChange={(next) => {
              if (next) onUpdate({ environment: next as EnvironmentChoice });
            }}
          >
            <Select.Trigger id={`${id}-env`} size="xs" className="w-32 justify-between">
              <Select.Value>
                {ENVIRONMENTS.find((entry) => entry.value === settings.environment)?.label}
              </Select.Value>
            </Select.Trigger>
            <Select.Content align="end">
              {ENVIRONMENTS.map((entry) => (
                <Select.Item key={entry.value} value={entry.value}>
                  {entry.label}
                </Select.Item>
              ))}
            </Select.Content>
          </Select.Root>
        </Row>
        <Row label="Light angle">
          <div
            role="group"
            aria-label="Light angle"
            className="flex w-32 items-center justify-between"
          >
            <Button
              variant="ghost"
              size="xs"
              icon
              aria-label={`Turn the light ${LIGHT_STEP_DEG}° left`}
              title={`Turn ${LIGHT_STEP_DEG}° left`}
              onClick={() => onUpdate({ lightAngleDeg: settings.lightAngleDeg - LIGHT_STEP_DEG })}
            >
              <RotateCcw className="size-3.5" aria-hidden />
            </Button>
            <output aria-live="polite" className="text-xs text-foreground tabular-nums">
              {angle}°
            </output>
            <Button
              variant="ghost"
              size="xs"
              icon
              aria-label={`Turn the light ${LIGHT_STEP_DEG}° right`}
              title={`Turn ${LIGHT_STEP_DEG}° right`}
              onClick={() => onUpdate({ lightAngleDeg: settings.lightAngleDeg + LIGHT_STEP_DEG })}
            >
              <RotateCw className="size-3.5" aria-hidden />
            </Button>
          </div>
        </Row>
        <Row label="Exposure" htmlFor={`${id}-exposure`}>
          <Select.Root
            value={String(settings.exposureStops)}
            onValueChange={(next) => {
              if (next !== null) onUpdate({ exposureStops: Number(next) });
            }}
          >
            <Select.Trigger
              id={`${id}-exposure`}
              size="xs"
              className="w-32 justify-between tabular-nums"
            >
              <Select.Value>{formatStops(settings.exposureStops)}</Select.Value>
            </Select.Trigger>
            <Select.Content align="end">
              {EXPOSURE_STOPS.map((stops) => (
                <Select.Item key={stops} value={String(stops)} className="tabular-nums">
                  {formatStops(stops)}
                </Select.Item>
              ))}
            </Select.Content>
          </Select.Root>
        </Row>
        <Row label="Tone mapping" htmlFor={`${id}-tone`}>
          <Select.Root
            value={settings.toneMapping}
            onValueChange={(next) => {
              if (next) onUpdate({ toneMapping: next as ToneMappingChoice });
            }}
          >
            <Select.Trigger id={`${id}-tone`} size="xs" className="w-32 justify-between">
              <Select.Value>{tone?.label}</Select.Value>
            </Select.Trigger>
            <Select.Content align="end" className="min-w-60">
              {TONE_MAPPINGS.map((entry) => (
                <Select.Item key={entry.value} value={entry.value}>
                  <span className="flex flex-col py-0.5">
                    <span>{entry.label}</span>
                    <span className="text-tiny text-foreground-passive">{entry.hint}</span>
                  </span>
                </Select.Item>
              ))}
            </Select.Content>
          </Select.Root>
        </Row>
        {hasModelLights ? (
          <Row label="Lights in the file" htmlFor={`${id}-lights`}>
            <div className="flex w-32 justify-end">
              <Switch
                id={`${id}-lights`}
                size="sm"
                checked={settings.modelLights}
                onCheckedChange={(checked) => onUpdate({ modelLights: checked })}
              />
            </div>
          </Row>
        ) : null}
        <div className="mt-1.5 flex justify-end">
          <Button
            variant="text"
            size="xs"
            disabled={isDefault}
            onClick={() =>
              onUpdate({
                environment: defaults.environment,
                lightAngleDeg: defaults.lightAngleDeg,
                exposureStops: defaults.exposureStops,
                toneMapping: defaults.toneMapping,
                modelLights: defaults.modelLights,
              })
            }
          >
            Reset lighting
          </Button>
        </div>
      </Popover.Content>
    </Popover.Root>
  );
}
