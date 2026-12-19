import {
  Button,
  DropdownMenu,
  Kbd,
  Popover,
  Select,
  Toggle,
  Tooltip,
} from '@emdash/ui/react/primitives';
import {
  Ellipsis,
  Focus,
  Globe,
  Grid3x3,
  House,
  Info,
  Keyboard,
  Microscope,
  SwatchBook,
  TriangleAlert,
} from 'lucide-react';
import type { CSSProperties, ReactElement, ReactNode } from 'react';
import { cn } from '@core/primitives/styling/browser/cn';
import type { BackgroundChoice, DisplayMode, ModelStats, ViewerSettings } from './types';

export const DISPLAY_MODES: readonly { value: DisplayMode; label: string; hint: string }[] = [
  { value: 'shaded', label: 'Shaded', hint: 'Materials and lighting as authored' },
  { value: 'base-color', label: 'Base colour', hint: 'Textures without lighting' },
  { value: 'clay', label: 'Clay', hint: 'Grey material, shape and normal maps only' },
  { value: 'normals', label: 'Normals', hint: 'Surface direction as colour' },
  { value: 'uv-checker', label: 'UV checker', hint: 'Labelled grid to spot stretching and flips' },
];

/**
 * The viewport colours behind the model. These belong to the canvas content, not the UI theme:
 * they mirror the engine's clear colours so the swatches show what the canvas will draw.
 */
const BACKGROUND_SWATCH: Record<Exclude<BackgroundChoice, 'checker'>, string> = {
  dark: '#262626',
  grey: '#6b6b6b',
  light: '#e6e6e6',
};

export const BACKGROUNDS: readonly { value: BackgroundChoice; label: string }[] = [
  { value: 'dark', label: 'Dark' },
  { value: 'grey', label: 'Grey' },
  { value: 'light', label: 'Light' },
  { value: 'checker', label: 'Transparent' },
];

/**
 * The board's transparency checkerboard (two neighbouring surface steps), defined here rather
 * than imported from the board's media-asset module, which lazy-loads this viewer.
 */
export const VIEWPORT_CHECKER_STYLE: CSSProperties = {
  backgroundColor: 'var(--em-surface)',
  backgroundImage:
    'conic-gradient(var(--em-surface-emphasis) 25%, transparent 0 50%, var(--em-surface-emphasis) 0 75%, transparent 0)',
  backgroundSize: '16px 16px',
};

const DEFAULT_VARIANT = '__default__';

/** Every key the viewer answers to, for tooltips and the shortcuts card. */
export const VIEWER_KEYS = {
  frame: ['F'],
  frameAlt: ['.'],
  reset: ['Home'],
  display: ['Z'],
  wireframe: ['W'],
  texels: ['T'],
  grid: ['G'],
  background: ['B'],
  info: ['N'],
  play: ['Space'],
  shortcuts: ['?'],
  front: ['1'],
  right: ['3'],
  top: ['7'],
  opposite: ['Ctrl'],
} as const;

function Keys({ keys }: { keys: readonly string[] }) {
  return (
    <span className="inline-flex items-center gap-0.5">
      {keys.map((key) => (
        <Kbd key={key}>{key}</Kbd>
      ))}
    </span>
  );
}

/**
 * A kit tooltip that names the control and its key. `render` is the control itself (a Button,
 * Toggle, or another trigger such as `Popover.Trigger`), so the tooltip composes with it.
 */
export function Hint({
  label,
  keys,
  render,
  side = 'bottom',
  note,
  children,
}: {
  label: string;
  keys?: readonly string[];
  render: ReactElement;
  side?: 'top' | 'bottom';
  /** A second, quieter line: related keys that have no button of their own. */
  note?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger render={render}>{children}</Tooltip.Trigger>
      <Tooltip.Content side={side} className="flex flex-col items-start gap-1">
        <span className="flex items-center gap-2">
          {label}
          {keys && keys.length > 0 ? <Keys keys={keys} /> : null}
        </span>
        {note ? <span className="text-tiny text-foreground-muted">{note}</span> : null}
      </Tooltip.Content>
    </Tooltip.Root>
  );
}

function BackgroundSwatch({ value, className }: { value: BackgroundChoice; className?: string }) {
  const style: CSSProperties =
    value === 'checker'
      ? { ...VIEWPORT_CHECKER_STYLE, backgroundSize: '6px 6px' }
      : { backgroundColor: BACKGROUND_SWATCH[value] };
  return (
    <span
      aria-hidden
      className={cn(
        'inline-block size-3 shrink-0 rounded-full ring-1 ring-foreground/35',
        className
      )}
      style={style}
    />
  );
}

/** A quiet gap between groups: the house style separates with space, not rules. */
function GroupGap() {
  return <span aria-hidden className="w-1.5 shrink-0" />;
}

const ICON = 'size-3.5';

export type ViewerToolbarProps = {
  settings: ViewerSettings;
  /** The lighting popover, composed by the viewer so the two files do not import each other. */
  lighting: ReactNode;
  stats: ModelStats | null;
  activeVariant: string | null;
  warningCount: number;
  infoOpen: boolean;
  shortcutsOpen: boolean;
  hasAnimation: boolean;
  onShortcutsOpenChange: (open: boolean) => void;
  onToggleInfo: () => void;
  onShowWarnings: () => void;
  onUpdate: (patch: Partial<ViewerSettings>) => void;
  onSetVariant: (name: string | null) => void;
  onFrame: () => void;
  onReset: () => void;
};

/**
 * The viewport's tool row, floating at the top left of the stage: display mode and wireframe,
 * lighting, background, grid and the other view toggles, then camera actions and the info panel.
 * One row always; below 40rem of stage the secondary toggles fold into a "More" menu.
 */
export function ViewerToolbar({
  settings,
  lighting,
  stats,
  activeVariant,
  warningCount,
  infoOpen,
  shortcutsOpen,
  hasAnimation,
  onShortcutsOpenChange,
  onToggleInfo,
  onShowWarnings,
  onUpdate,
  onSetVariant,
  onFrame,
  onReset,
}: ViewerToolbarProps) {
  const variants = stats?.variants ?? [];
  const display = DISPLAY_MODES.find((mode) => mode.value === settings.display) ?? DISPLAY_MODES[0];
  const background = BACKGROUNDS.find((entry) => entry.value === settings.background);

  return (
    <div className="pointer-events-none flex min-w-0 items-start gap-2">
      <div
        role="group"
        aria-label="Viewer tools"
        className="surface-elevated pointer-events-auto flex h-8 min-w-0 shrink-0 items-center gap-0.5 rounded-lg border border-border-subtle bg-surface/90 p-[3px] shadow-sm"
      >
        <Select.Root
          value={settings.display}
          onValueChange={(next) => {
            if (next) onUpdate({ display: next as DisplayMode });
          }}
        >
          <Hint
            label="Display mode"
            keys={VIEWER_KEYS.display}
            render={
              <Select.Trigger
                size="xs"
                aria-label="Display mode"
                className="min-w-0 justify-between gap-1 text-foreground"
              />
            }
          >
            <Select.Value>{display.label}</Select.Value>
          </Hint>
          <Select.Content align="start" className="min-w-52">
            {DISPLAY_MODES.map((mode) => (
              <Select.Item key={mode.value} value={mode.value}>
                <span className="flex flex-col py-0.5">
                  <span>{mode.label}</span>
                  <span className="text-tiny text-foreground-passive">{mode.hint}</span>
                </span>
              </Select.Item>
            ))}
          </Select.Content>
        </Select.Root>
        <Hint
          label="Wireframe"
          keys={VIEWER_KEYS.wireframe}
          render={
            <Toggle
              size="xs"
              icon
              aria-label="Wireframe"
              pressed={settings.wireframe}
              onPressedChange={(pressed) => onUpdate({ wireframe: pressed })}
            />
          }
        >
          <Globe className={ICON} aria-hidden />
        </Hint>

        <GroupGap />
        {lighting}
        {/* Wide stages show the secondary toggles inline; narrow ones fold them into "More". */}
        <div className="hidden items-center gap-0.5 @[40rem]/viewer:flex">
          <Select.Root
            value={settings.background}
            onValueChange={(next) => {
              if (next) onUpdate({ background: next as BackgroundChoice });
            }}
          >
            <Hint
              label={`Background: ${background?.label ?? ''}`}
              keys={VIEWER_KEYS.background}
              render={
                <Select.Trigger
                  size="xs"
                  showChevron={false}
                  aria-label="Background"
                  className="w-6 px-0"
                />
              }
            >
              <Select.Value>
                <BackgroundSwatch value={settings.background} />
              </Select.Value>
            </Hint>
            <Select.Content align="start" className="min-w-36">
              {BACKGROUNDS.map((entry) => (
                <Select.Item key={entry.value} value={entry.value}>
                  <span className="flex items-center gap-2">
                    <BackgroundSwatch value={entry.value} />
                    {entry.label}
                  </span>
                </Select.Item>
              ))}
            </Select.Content>
          </Select.Root>
          <Hint
            label="Grid"
            keys={VIEWER_KEYS.grid}
            render={
              <Toggle
                size="xs"
                icon
                aria-label="Grid"
                pressed={settings.grid}
                onPressedChange={(pressed) => onUpdate({ grid: pressed })}
              />
            }
          >
            <Grid3x3 className={ICON} aria-hidden />
          </Hint>
          <Hint
            label="Show texels"
            keys={VIEWER_KEYS.texels}
            render={
              <Toggle
                size="xs"
                icon
                aria-label="Show texels"
                pressed={settings.showTexels}
                onPressedChange={(pressed) => onUpdate({ showTexels: pressed })}
              />
            }
          >
            <Microscope className={ICON} aria-hidden />
          </Hint>
          <Hint
            label="Supersample 2×: sharper edges, more GPU work"
            render={
              <Toggle
                size="xs"
                aria-label="Supersample 2×"
                pressed={settings.supersample}
                onPressedChange={(pressed) => onUpdate({ supersample: pressed })}
                className="px-1.5 text-tiny tabular-nums"
              />
            }
          >
            2×
          </Hint>
          {variants.length > 0 ? (
            <Select.Root
              value={activeVariant ?? DEFAULT_VARIANT}
              onValueChange={(next) => {
                if (next) onSetVariant(next === DEFAULT_VARIANT ? null : next);
              }}
            >
              <Hint
                label="Material variant"
                render={
                  <Select.Trigger
                    size="xs"
                    aria-label="Material variant"
                    className="max-w-36 min-w-0 gap-1"
                  />
                }
              >
                <SwatchBook className={ICON} aria-hidden />
                <Select.Value>
                  <span className="truncate">{activeVariant ?? 'Default'}</span>
                </Select.Value>
              </Hint>
              <Select.Content align="start">
                <Select.Item value={DEFAULT_VARIANT}>Default</Select.Item>
                {variants.map((name) => (
                  <Select.Item key={name} value={name}>
                    {name}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          ) : null}
        </div>
        <MoreMenu
          settings={settings}
          variants={variants}
          activeVariant={activeVariant}
          onUpdate={onUpdate}
          onSetVariant={onSetVariant}
        />

        <GroupGap />
        <Hint
          label="Frame the model"
          keys={[...VIEWER_KEYS.frame, ...VIEWER_KEYS.frameAlt]}
          render={
            <Button variant="ghost" size="xs" icon aria-label="Frame the model" onClick={onFrame} />
          }
        >
          <Focus className={ICON} aria-hidden />
        </Hint>
        <Hint
          label="Reset view"
          keys={VIEWER_KEYS.reset}
          note={
            <span className="flex items-center gap-1">
              <Keys keys={['1', '3', '7']} /> front, right, top · with <Kbd>Ctrl</Kbd> the opposite
              side
            </span>
          }
          render={
            <Button variant="ghost" size="xs" icon aria-label="Reset view" onClick={onReset} />
          }
        >
          <House className={ICON} aria-hidden />
        </Hint>

        <GroupGap />
        <Hint
          label="Model info"
          keys={VIEWER_KEYS.info}
          render={
            <Toggle
              size="xs"
              icon
              aria-label="Model info"
              pressed={infoOpen}
              onPressedChange={onToggleInfo}
            />
          }
        >
          <Info className={ICON} aria-hidden />
        </Hint>
        <ShortcutsPopover
          open={shortcutsOpen}
          onOpenChange={onShortcutsOpenChange}
          hasAnimation={hasAnimation}
        />
      </div>
      {warningCount > 0 ? (
        <div className="surface-elevated pointer-events-auto flex h-8 shrink-0 items-center rounded-lg border border-border-subtle bg-surface/90 p-[3px] shadow-sm">
          <Hint
            label="Show warnings"
            render={
              <Button
                variant="ghost"
                size="xs"
                aria-label={`${warningCount} ${warningCount === 1 ? 'warning' : 'warnings'}`}
                onClick={onShowWarnings}
                className="gap-1 px-1.5 tabular-nums"
              />
            }
          >
            <TriangleAlert className={cn(ICON, 'text-foreground-warning')} aria-hidden />
            {warningCount}
          </Hint>
        </div>
      ) : null}
    </div>
  );
}

/** The secondary toggles on a narrow stage: the same settings as the inline controls. */
function MoreMenu({
  settings,
  variants,
  activeVariant,
  onUpdate,
  onSetVariant,
}: {
  settings: ViewerSettings;
  variants: readonly string[];
  activeVariant: string | null;
  onUpdate: (patch: Partial<ViewerSettings>) => void;
  onSetVariant: (name: string | null) => void;
}) {
  return (
    <DropdownMenu.Root>
      <Hint
        label="More view options"
        render={
          <DropdownMenu.Trigger
            render={
              <Button
                variant="ghost"
                size="xs"
                icon
                aria-label="More view options"
                className="@[40rem]/viewer:hidden"
              />
            }
          />
        }
      >
        <Ellipsis className={ICON} aria-hidden />
      </Hint>
      <DropdownMenu.Content align="start" width="content" className="min-w-48">
        <DropdownMenu.CheckboxItem
          checked={settings.grid}
          onCheckedChange={(checked) => onUpdate({ grid: checked })}
        >
          Grid
          <DropdownMenu.Shortcut>G</DropdownMenu.Shortcut>
        </DropdownMenu.CheckboxItem>
        <DropdownMenu.CheckboxItem
          checked={settings.showTexels}
          onCheckedChange={(checked) => onUpdate({ showTexels: checked })}
        >
          Show texels
          <DropdownMenu.Shortcut>T</DropdownMenu.Shortcut>
        </DropdownMenu.CheckboxItem>
        <DropdownMenu.CheckboxItem
          checked={settings.supersample}
          onCheckedChange={(checked) => onUpdate({ supersample: checked })}
        >
          Supersample 2×
        </DropdownMenu.CheckboxItem>
        <DropdownMenu.Separator />
        <DropdownMenu.Group>
          <DropdownMenu.Label>Background</DropdownMenu.Label>
          <DropdownMenu.RadioGroup
            value={settings.background}
            onValueChange={(next) => onUpdate({ background: next as BackgroundChoice })}
          >
            {BACKGROUNDS.map((entry) => (
              <DropdownMenu.RadioItem key={entry.value} value={entry.value} closeOnClick={false}>
                <BackgroundSwatch value={entry.value} />
                {entry.label}
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Group>
        {variants.length > 0 ? (
          <>
            <DropdownMenu.Separator />
            <DropdownMenu.Group>
              <DropdownMenu.Label>Material variant</DropdownMenu.Label>
              <DropdownMenu.RadioGroup
                value={activeVariant ?? DEFAULT_VARIANT}
                onValueChange={(next) =>
                  onSetVariant(next === DEFAULT_VARIANT ? null : (next as string))
                }
              >
                <DropdownMenu.RadioItem value={DEFAULT_VARIANT} closeOnClick={false}>
                  Default
                </DropdownMenu.RadioItem>
                {variants.map((name) => (
                  <DropdownMenu.RadioItem key={name} value={name} closeOnClick={false}>
                    {name}
                  </DropdownMenu.RadioItem>
                ))}
              </DropdownMenu.RadioGroup>
            </DropdownMenu.Group>
          </>
        ) : null}
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  );
}

const MOUSE_ROWS: readonly { gesture: string; action: string }[] = [
  { gesture: 'Drag, middle-drag', action: 'Orbit' },
  { gesture: 'Right-drag, Shift-drag', action: 'Pan' },
  { gesture: 'Scroll', action: 'Zoom toward the pointer' },
  { gesture: 'Double-click', action: 'Orbit around that point' },
];

function keyRows(hasAnimation: boolean): readonly { keys: readonly string[]; action: string }[] {
  return [
    { keys: [...VIEWER_KEYS.frame, ...VIEWER_KEYS.frameAlt], action: 'Frame the model' },
    { keys: VIEWER_KEYS.reset, action: 'Reset view' },
    { keys: VIEWER_KEYS.front, action: 'Front view' },
    { keys: VIEWER_KEYS.right, action: 'Right view' },
    { keys: VIEWER_KEYS.top, action: 'Top view' },
    { keys: [...VIEWER_KEYS.opposite, '1 3 7'], action: 'Back, left, bottom view' },
    { keys: VIEWER_KEYS.display, action: 'Next display mode' },
    { keys: VIEWER_KEYS.wireframe, action: 'Wireframe' },
    { keys: VIEWER_KEYS.texels, action: 'Show texels' },
    { keys: VIEWER_KEYS.grid, action: 'Grid' },
    { keys: VIEWER_KEYS.background, action: 'Next background' },
    { keys: VIEWER_KEYS.info, action: 'Model info' },
    ...(hasAnimation ? [{ keys: VIEWER_KEYS.play, action: 'Play or pause' }] : []),
    { keys: VIEWER_KEYS.shortcuts, action: 'These shortcuts' },
  ];
}

/** The visible key map: every mouse gesture and key the viewer answers to. */
function ShortcutsPopover({
  open,
  onOpenChange,
  hasAnimation,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hasAnimation: boolean;
}) {
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Hint
        label="Mouse and keys"
        keys={VIEWER_KEYS.shortcuts}
        render={
          <Popover.Trigger
            render={<Button variant="ghost" size="xs" icon aria-label="Mouse and keys" />}
          />
        }
      >
        <Keyboard className={ICON} aria-hidden />
      </Hint>
      <Popover.Content align="end" className="w-80 gap-3 p-3">
        <Popover.Title className="text-sm">Mouse and keys</Popover.Title>
        <dl className="grid grid-cols-[9rem_1fr] items-baseline gap-x-3 gap-y-1.5 text-xs">
          {MOUSE_ROWS.map((row) => (
            <div key={row.gesture} className="contents">
              <dt className="text-foreground">{row.gesture}</dt>
              <dd className="text-foreground-muted">{row.action}</dd>
            </div>
          ))}
        </dl>
        <dl className="grid grid-cols-[9rem_1fr] items-center gap-x-3 gap-y-1.5 text-xs">
          {keyRows(hasAnimation).map((row) => (
            <div key={row.action} className="contents">
              <dt>
                <Keys keys={row.keys} />
              </dt>
              <dd className="text-foreground-muted">{row.action}</dd>
            </div>
          ))}
        </dl>
        <p className="text-tiny text-foreground-passive">
          View keys work on the numpad or the number row. Keys work while the viewer has focus;
          click the model first.
        </p>
      </Popover.Content>
    </Popover.Root>
  );
}
