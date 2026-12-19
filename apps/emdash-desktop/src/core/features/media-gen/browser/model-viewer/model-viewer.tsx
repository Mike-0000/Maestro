import { Button, toast } from '@emdash/ui/react/primitives';
import { FileWarning, MonitorX } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
} from 'react';
import { formatBytes } from '@core/primitives/formatting/browser/formatBytes';
import { cn } from '@core/primitives/styling/browser/cn';
import { AnimationBar } from './animation-bar';
import { DEFAULT_VIEWER_SETTINGS, ModelViewerEngine } from './engine/model-viewer-engine';
import { LightingPopover } from './lighting-popover';
import { StatsPanel } from './stats-panel';
import type {
  BackgroundChoice,
  ModelViewerProps,
  ModelStats,
  ViewerSettings,
  ViewerSnapshot,
  ViewerStatus,
  ViewDirection,
} from './types';
import { ViewerLoading, ViewerNotice, useDelayedFlag } from './viewer-notice';
import {
  BACKGROUNDS,
  DISPLAY_MODES,
  VIEWPORT_CHECKER_STYLE,
  ViewerToolbar,
} from './viewer-toolbar';

/**
 * What the chrome around the canvas renders from. Animation time is left out on purpose: it
 * changes ten times a second while a clip plays, and only the animation bar needs it.
 */
type ChromeSnapshot = {
  readonly status: ViewerStatus;
  readonly settings: ViewerSettings;
  readonly stats: ModelStats | null;
  readonly activeVariant: string | null;
  readonly warnings: readonly string[];
  readonly hasAnimation: boolean;
};

function toChrome(snapshot: ViewerSnapshot): ChromeSnapshot {
  return {
    status: snapshot.status,
    settings: snapshot.settings,
    stats: snapshot.stats,
    activeVariant: snapshot.activeVariant,
    warnings: snapshot.warnings,
    hasAnimation: (snapshot.animation?.clips.length ?? 0) > 0,
  };
}

function sameChrome(a: ChromeSnapshot, b: ChromeSnapshot): boolean {
  return (
    a.status === b.status &&
    a.settings === b.settings &&
    a.stats === b.stats &&
    a.activeVariant === b.activeVariant &&
    a.warnings === b.warnings &&
    a.hasAnimation === b.hasAnimation
  );
}

/** The engine's snapshot minus animation time, stable while nothing the chrome shows changes. */
function useChromeSnapshot(engine: ModelViewerEngine | null): ChromeSnapshot | null {
  const cache = useRef<{
    engine: ModelViewerEngine | null;
    source: ViewerSnapshot | null;
    value: ChromeSnapshot | null;
  }>({ engine: null, source: null, value: null });
  const subscribe = useCallback(
    (listener: () => void) => (engine ? engine.subscribe(listener) : () => {}),
    [engine]
  );
  const getSnapshot = useCallback((): ChromeSnapshot | null => {
    if (!engine) return null;
    const source = engine.getSnapshot();
    const cached = cache.current;
    if (cached.engine === engine && cached.source === source) return cached.value;
    const next = toChrome(source);
    const value =
      cached.engine === engine && cached.value && sameChrome(cached.value, next)
        ? cached.value
        : next;
    cache.current = { engine, source, value };
    return value;
  }, [engine]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

function isTextEntry(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  return target instanceof HTMLInputElement && target.type !== 'range';
}

function nextOf<T>(values: readonly T[], current: T): T {
  const index = values.indexOf(current);
  return values[(index + 1) % values.length] ?? values[0];
}

/**
 * The geometry the engine's ResizeObserver depends on, inline so it holds without the app's
 * utility CSS: the canvas must never size its container, or resizing the drawing buffer would
 * grow the container and loop.
 */
const FILL_STYLE: CSSProperties = { position: 'relative', width: '100%', height: '100%' };
const CANVAS_STYLE: CSSProperties = {
  position: 'absolute',
  inset: 0,
  width: '100%',
  height: '100%',
  display: 'block',
};

/** Physical keys for the view directions; `event.code` is the same with NumLock on or off. */
const VIEW_KEYS: Readonly<Record<string, ViewDirection>> = {
  Numpad1: 'front',
  Digit1: 'front',
  Numpad3: 'right',
  Digit3: 'right',
  Numpad7: 'top',
  Digit7: 'top',
};

/** Whether the developer has touched a model this session; the gesture hint shows until then. */
let gestureHintDismissed = false;

const CANVAS_HELP =
  'Drag to orbit, right-drag or Shift-drag to pan, scroll to zoom, double-click a point to orbit around it.';

/**
 * The interactive 3D viewer of the review lightbox: a WebGL canvas driven by
 * `ModelViewerEngine`, with a DCC-style overlay around it (tools at the top left, model info on
 * the right, clip playback at the bottom) that leaves the middle of the stage to the model.
 * Keys work while focus is anywhere inside the viewer; see `VIEWER_KEYS`.
 *
 * "Try again" and "Reload viewer" remount the canvas and the engine: a canvas whose context was
 * lost cannot get a new one.
 */
export default function ModelViewer({ source, label, ref, className }: ModelViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null);
  const [generation, setGeneration] = useState(0);
  const [engine, setEngine] = useState<ModelViewerEngine | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [infoOpen, setInfoOpen] = useState(false);
  const [focusWarnings, setFocusWarnings] = useState(0);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [showGestureHint, setShowGestureHint] = useState(!gestureHintDismissed);
  const sourceRef = useRef(source);
  sourceRef.current = source;

  // One engine per canvas; disposing it frees the GPU memory and the decoder workers.
  useEffect(() => {
    const container = containerRef.current;
    if (!canvas || !container) return;
    let created: ModelViewerEngine;
    try {
      created = new ModelViewerEngine({ canvas, container });
    } catch (error) {
      setStartError(error instanceof Error ? error.message : String(error));
      return;
    }
    setStartError(null);
    setEngine(created);
    return () => {
      setEngine((current) => (current === created ? null : current));
      created.dispose();
    };
  }, [canvas]);

  useEffect(() => {
    if (!engine) return;
    // Failures land in the snapshot as an error status; the promise only needs a catch.
    engine.load(sourceRef.current).catch(() => {});
  }, [engine, source.url]);

  const chrome = useChromeSnapshot(engine);
  const status = chrome?.status ?? null;
  const ready = status?.kind === 'ready';

  // The lightbox focuses its stage, which holds this viewer; take focus from that ancestor once
  // the model is up, so the viewer's keys work without a click first. Focus elsewhere (the
  // comment box, a button) is left alone.
  useEffect(() => {
    if (!ready) return;
    const container = containerRef.current;
    const active = document.activeElement;
    if (!container || !active) return;
    if (active === document.body || (active !== container && active.contains(container))) {
      container.focus({ preventScroll: true });
    }
  }, [ready]);

  useImperativeHandle(
    ref,
    () => ({
      captureView: () =>
        engine
          ? engine.captureView()
          : Promise.reject(new Error('The 3D viewer is still starting.')),
      frame: () => engine?.frame(),
      resetView: () => engine?.resetView(),
    }),
    [engine]
  );

  const reload = () => {
    setEngine(null);
    setStartError(null);
    setGeneration((value) => value + 1);
  };

  const dismissGestureHint = () => {
    if (!showGestureHint) return;
    gestureHintDismissed = true;
    setShowGestureHint(false);
  };

  const update = useCallback((patch: Partial<ViewerSettings>) => engine?.update(patch), [engine]);

  const toggleInfo = () => setInfoOpen((open) => !open);
  const showWarnings = () => {
    setInfoOpen(true);
    setFocusWarnings((value) => value + 1);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!engine || !chrome || chrome.status.kind !== 'ready' || event.defaultPrevented) return;
    const target = event.target;
    // React bubbles events out of portals (select lists, popovers); only keys typed inside the
    // viewer's own DOM count, and never while typing.
    if (!(target instanceof Node) || !event.currentTarget.contains(target)) return;
    if (isTextEntry(target)) return;
    // Blender's view keys: numpad 1, 3, 7 (by physical key, so NumLock does not matter) or the
    // digit row on keyboards without a numpad; Ctrl looks from the opposite side.
    const view = VIEW_KEYS[event.code];
    if (view && !event.altKey && !event.metaKey && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) engine.setViewDirection(view, event.ctrlKey);
      dismissGestureHint();
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const onSurface = target === event.currentTarget || target === canvas;
    const { settings } = chrome;
    let handled = true;
    switch (event.key) {
      case 'f':
      case 'F':
      case '.':
        engine.frame();
        break;
      case 'Home':
        engine.resetView();
        break;
      case 'z':
      case 'Z':
        if (event.repeat) break;
        update({
          display: nextOf(
            DISPLAY_MODES.map((mode) => mode.value),
            settings.display
          ),
        });
        break;
      case 'w':
      case 'W':
        if (!event.repeat) update({ wireframe: !settings.wireframe });
        break;
      case 't':
      case 'T':
        if (!event.repeat) update({ showTexels: !settings.showTexels });
        break;
      case 'g':
      case 'G':
        if (!event.repeat) update({ grid: !settings.grid });
        break;
      case 'b':
      case 'B':
        if (event.repeat) break;
        update({
          background: nextOf<BackgroundChoice>(
            BACKGROUNDS.map((entry) => entry.value),
            settings.background
          ),
        });
        break;
      case 'n':
      case 'N':
        if (!event.repeat) toggleInfo();
        break;
      case '?':
        if (!event.repeat) setShortcutsOpen((open) => !open);
        break;
      case ' ': {
        // Space on a focused button presses it; only the viewport itself plays and pauses.
        const animation = engine.getSnapshot().animation;
        if (!onSurface || !animation || event.repeat) {
          handled = false;
          break;
        }
        engine.setPlaying(!animation.playing);
        break;
      }
      default:
        handled = false;
    }
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
      dismissGestureHint();
    }
  };

  const copyDetails = (message: string) => {
    const text = `${label}\n${source.name} (${source.format.toUpperCase()}, ${formatBytes(source.bytes)})\n${message}`;
    void navigator.clipboard
      .writeText(text)
      .then(() => toast('Details copied'))
      .catch(() => toast.error('The details could not be copied'));
  };

  const loading = !startError && (!status || status.kind === 'loading');
  const showLoading = useDelayedFlag(loading);
  const background = chrome?.settings.background;
  const hasAnimation = ready && (chrome?.hasAnimation ?? false);

  let centre = null;
  if (startError) {
    centre = (
      <ViewerNotice
        icon={<MonitorX className="size-5" aria-hidden />}
        title="The 3D viewer could not start"
        detail={startError}
        actions={
          <>
            <Button variant="text" size="xs" onClick={reload}>
              Try again
            </Button>
            <Button variant="text" size="xs" onClick={() => copyDetails(startError)}>
              Copy details
            </Button>
          </>
        }
      />
    );
  } else if (status?.kind === 'error') {
    const message = status.message;
    centre = (
      <ViewerNotice
        icon={<FileWarning className="size-5" aria-hidden />}
        title="This model cannot be shown"
        detail={message}
        actions={
          <>
            <Button variant="text" size="xs" onClick={reload}>
              Try again
            </Button>
            <Button variant="text" size="xs" onClick={() => copyDetails(message)}>
              Copy details
            </Button>
          </>
        }
      />
    );
  } else if (status?.kind === 'context-lost') {
    centre = (
      <ViewerNotice
        icon={<MonitorX className="size-5" aria-hidden />}
        title="The graphics card reset"
        detail="The graphics card reset or ran out of memory while showing this model."
        actions={
          <Button variant="text" size="xs" onClick={reload}>
            Reload viewer
          </Button>
        }
      />
    );
  } else if (loading && showLoading) {
    centre = (
      <ViewerLoading
        phase={status?.kind === 'loading' ? status.phase : 'reading'}
        name={source.name}
        bytes={source.bytes}
      />
    );
  }

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      data-viewer-status={startError ? 'error' : (status?.kind ?? 'starting')}
      className={cn('@container/viewer relative size-full overflow-hidden outline-none', className)}
      style={{
        ...FILL_STYLE,
        ...(background === 'checker' ? VIEWPORT_CHECKER_STYLE : undefined),
      }}
    >
      <canvas
        key={generation}
        ref={setCanvas}
        tabIndex={0}
        role="application"
        aria-roledescription="3D viewer"
        aria-label={`${label}. ${CANVAS_HELP}`}
        onPointerDown={dismissGestureHint}
        onWheel={dismissGestureHint}
        style={CANVAS_STYLE}
        className={cn(
          'absolute inset-0 block size-full touch-none outline-none select-none',
          'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
          !ready && 'invisible'
        )}
      />

      {ready && chrome ? (
        <div className="pointer-events-none absolute inset-0">
          <div className="absolute top-3 right-3 left-3 flex">
            <ViewerToolbar
              settings={chrome.settings}
              lighting={
                <LightingPopover
                  settings={chrome.settings}
                  defaults={DEFAULT_VIEWER_SETTINGS}
                  hasModelLights={chrome.stats?.hasModelLights ?? false}
                  onUpdate={update}
                />
              }
              stats={chrome.stats}
              activeVariant={chrome.activeVariant}
              warningCount={chrome.warnings.length}
              infoOpen={infoOpen}
              shortcutsOpen={shortcutsOpen}
              hasAnimation={hasAnimation}
              onShortcutsOpenChange={setShortcutsOpen}
              onToggleInfo={toggleInfo}
              onShowWarnings={showWarnings}
              onUpdate={update}
              onSetVariant={(name) => engine?.setVariant(name)}
              onFrame={() => engine?.frame()}
              onReset={() => engine?.resetView()}
            />
          </div>

          {infoOpen && chrome.stats ? (
            <StatsPanel
              stats={chrome.stats}
              warnings={chrome.warnings}
              fileName={source.name}
              focusWarnings={focusWarnings}
              onClose={() => setInfoOpen(false)}
              className={cn(
                // Narrow: under the toolbar, full width, over the lightbox's item arrows. Wide: a
                // column on the right, inset so the next-item arrow at the stage edge stays clear.
                'absolute top-14 right-3 left-3 z-10 @[40rem]/viewer:z-auto',
                '@[40rem]/viewer:top-3 @[40rem]/viewer:right-14 @[40rem]/viewer:left-auto @[40rem]/viewer:w-80',
                hasAnimation ? 'bottom-15' : 'bottom-3'
              )}
            />
          ) : null}

          {showGestureHint && !infoOpen ? (
            <p
              aria-hidden
              className={cn(
                'surface-elevated absolute left-1/2 max-w-[calc(100%-1.5rem)] -translate-x-1/2 truncate rounded-full bg-surface/85 px-3 py-1 text-tiny text-foreground-muted',
                hasAnimation ? 'bottom-15' : 'bottom-3'
              )}
            >
              <span className="@[40rem]/viewer:hidden">Drag to orbit · Scroll to zoom</span>
              <span className="hidden @[40rem]/viewer:inline">
                Drag to orbit · Right-drag to pan · Scroll to zoom · Double-click to orbit a point
              </span>
            </p>
          ) : null}

          {hasAnimation && engine ? (
            <div className="absolute inset-x-3 bottom-3 flex justify-center">
              <AnimationBar engine={engine} className="w-full max-w-xl" />
            </div>
          ) : null}
        </div>
      ) : null}

      {centre ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
          <div className="pointer-events-auto flex w-full justify-center">{centre}</div>
        </div>
      ) : null}
    </div>
  );
}
