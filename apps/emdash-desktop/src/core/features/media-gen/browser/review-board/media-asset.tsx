import { Button, Spinner } from '@emdash/ui/react/primitives';
import {
  Box,
  ChevronLeft,
  ChevronRight,
  FileX,
  ImageOff,
  Pause,
  Play,
  Repeat,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { observer } from 'mobx-react-lite';
import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react';
import { cn } from '@core/primitives/styling/browser/cn';
import type { ReviewItem } from '../../api/types';
import type { ModelSource, ModelViewerHandle } from '../model-viewer/types';
import { ModelPreview } from './model-preview';
import type { ReviewBoardStore } from './review-board-store';

/** The 3D viewer (and three.js with it) is a chunk of its own, loaded when a model is opened. */
const loadModelViewer = () =>
  // oxlint-disable-next-line emdash/no-dynamic-imports -- Keeps three.js out of the main chunk until a model is opened.
  import('../model-viewer/model-viewer');
const LazyModelViewer = lazy(loadModelViewer);

/** Seconds one frame step moves a video: generated clips are 24–30 fps, so 1/30 never skips. */
export const FRAME_STEP_SECONDS = 1 / 30;

/**
 * The transparency checkerboard, drawn in two neighbouring surface steps so it reads as a quiet
 * texture in both themes rather than the classic grey-and-white grid.
 */
export const CHECKERBOARD_STYLE: CSSProperties = {
  backgroundColor: 'var(--em-surface)',
  backgroundImage:
    'conic-gradient(var(--em-surface-emphasis) 25%, transparent 0 50%, var(--em-surface-emphasis) 0 75%, transparent 0)',
  backgroundSize: '16px 16px',
};

export type ImageZoom = 'fit' | 'actual';

export type VideoPlayerHandle = {
  togglePlay(): void;
  stepFrame(direction: 1 | -1): void;
};

type MediaAssetProps = {
  store: ReviewBoardStore;
  item: ReviewItem;
  /**
   * `tile`: fills the tile's fixed media box. `single`: the only item of a board, as large as the
   * pane allows at its own aspect ratio. `stage`: the lightbox, with zoom and a larger player.
   */
  variant: 'tile' | 'single' | 'stage';
  /** Load only once the media scrolls into view. */
  lazy?: boolean;
  zoom?: ImageZoom;
  playerRef?: Ref<VideoPlayerHandle>;
  /** The 3D viewer of a model on the stage: pinning views, framing. */
  viewerRef?: Ref<ModelViewerHandle>;
  className?: string;
};

/** Shows something only after a short wait, so a fast read never flashes a spinner. */
function useDelayedFlag(active: boolean, delayMs = 400): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!active) {
      setVisible(false);
      return;
    }
    const timer = setTimeout(() => setVisible(true), delayMs);
    return () => clearTimeout(timer);
  }, [active, delayMs]);
  return visible;
}

/**
 * One review item's image, video or 3D model, read through `mediaGen.readAsset` into an object URL
 * owned by the board store. Covers the loading, missing-file and unreadable states in place, so
 * tiles and the lightbox keep their shape whatever the file does. A model shows as a poster on
 * the board (`ModelPreview`, which reads the file only to draw it) and in the viewer on the stage.
 */
export const MediaAsset = observer(function MediaAsset({
  store,
  item,
  variant,
  lazy = false,
  zoom = 'fit',
  playerRef,
  viewerRef,
  className,
}: MediaAssetProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const missing = store.isMissing(item.id);
  const state = store.asset(item.path);
  const isModel = item.kind === 'model';
  const modelPreview = isModel && variant !== 'stage';

  // The viewer on the stage keeps the model's parts in memory until it closes.
  useEffect(() => {
    if (!isModel || variant !== 'stage' || missing) return;
    return store.holdModel(item.path);
  }, [store, item.path, isModel, variant, missing]);

  useEffect(() => {
    if (missing || modelPreview) return;
    const box = boxRef.current;
    if (!lazy || !box || typeof IntersectionObserver === 'undefined') {
      store.loadAsset(item.path);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          store.loadAsset(item.path);
          observer.disconnect();
        }
      },
      { rootMargin: '200px' }
    );
    observer.observe(box);
    return () => observer.disconnect();
  }, [store, item.path, lazy, missing, modelPreview]);

  const loading = !missing && !modelPreview && (!state || state.status === 'loading');
  const showSpinner = useDelayedFlag(loading);
  const isImage = item.kind === 'image';
  const modelSource = isModel && state?.status === 'ready' ? store.modelSource(item) : null;

  let content: ReactNode;
  if (missing) {
    content = (
      <MediaNotice
        icon={<FileX className="size-5" aria-hidden />}
        title="File not found"
        detail={item.path}
      />
    );
  } else if (modelPreview) {
    content = (
      <ModelPreview store={store} item={item} variant={variant === 'single' ? 'single' : 'tile'} />
    );
  } else if (state?.status === 'error') {
    content = (
      <MediaNotice
        icon={<ImageOff className="size-5" aria-hidden />}
        title={
          isModel
            ? 'This model cannot be shown'
            : isImage
              ? 'This image cannot be shown'
              : 'This video cannot be shown'
        }
        detail={state.message}
        action={
          <Button variant="text" size="xs" onClick={() => store.reloadAsset(item.path)}>
            Try again
          </Button>
        }
      />
    );
  } else if (modelSource) {
    content = (
      <ModelStage
        source={modelSource}
        label={item.label ?? item.caption ?? modelSource.name}
        viewerRef={viewerRef}
      />
    );
  } else if (state?.status === 'ready') {
    content = isImage ? (
      <ImageView
        src={state.url}
        alt={item.label ?? item.caption ?? ''}
        zoom={variant === 'single' ? 'intrinsic' : zoom}
      />
    ) : (
      <VideoPlayer
        src={state.url}
        label={item.label ?? 'Video'}
        size={variant === 'stage' ? 'stage' : 'tile'}
        ref={playerRef}
      />
    );
  } else {
    content = showSpinner ? (
      <div className="flex size-full items-center justify-center">
        <Spinner size="sm" aria-label="Loading" />
      </div>
    ) : null;
  }

  const mediaState = missing ? 'missing' : (state?.status ?? 'idle');
  if (variant === 'single') {
    // The image keeps its own aspect ratio and size (up to most of the pane's height), so a lone
    // wide banner is not lost in a tall box; anything else gets a steady box of its own.
    const intrinsic = isImage && state?.status === 'ready';
    return (
      <div
        ref={boxRef}
        className={cn('relative flex w-full justify-center bg-surface-sunken', className)}
        data-media-state={mediaState}
      >
        {intrinsic ? (
          content
        ) : (
          <div className={cn('w-full', isImage || missing ? 'h-60' : 'h-[min(62vh,40rem)]')}>
            {content}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      ref={boxRef}
      className={cn('relative size-full min-h-0 min-w-0', className)}
      style={isImage && !missing ? CHECKERBOARD_STYLE : undefined}
      data-media-state={mediaState}
    >
      {content}
    </div>
  );
});

function MediaNotice({
  icon,
  title,
  detail,
  action,
}: {
  icon: ReactNode;
  title: string;
  detail?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex size-full min-h-40 flex-col items-center justify-center gap-1.5 bg-surface-sunken p-4 text-center">
      <span className="text-foreground-passive">{icon}</span>
      <span className="text-sm text-foreground-muted">{title}</span>
      {detail ? (
        <span className="line-clamp-2 max-w-full font-mono text-tiny break-all text-foreground-passive">
          {detail}
        </span>
      ) : null}
      {action}
    </div>
  );
}

type ViewerBoundaryProps = {
  children: ReactNode;
  fallback: (error: Error) => ReactNode;
};

/** Catches a viewer chunk that failed to load or a viewer that threw while starting. */
class ViewerBoundary extends Component<ViewerBoundaryProps, { error: Error | null }> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown): { error: Error } {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override render(): ReactNode {
    return this.state.error ? this.props.fallback(this.state.error) : this.props.children;
  }
}

function DelayedSpinner({ label }: { label: string }) {
  const visible = useDelayedFlag(true);
  return (
    <div className="flex size-full items-center justify-center">
      {visible ? <Spinner size="sm" aria-label={label} /> : null}
    </div>
  );
}

/**
 * The interactive 3D viewer on the lightbox stage, from its own lazily loaded chunk. "Try again"
 * after a failure mounts a fresh viewer, and loads the chunk afresh when that was what failed.
 */
function ModelStage({
  source,
  label,
  viewerRef,
}: {
  source: ModelSource;
  label: string;
  viewerRef?: Ref<ModelViewerHandle>;
}) {
  const [attempt, setAttempt] = useState(0);
  // A rejected lazy() import stays rejected, so a retry needs a new lazy component.
  const Viewer = useMemo(
    () => (attempt === 0 ? LazyModelViewer : lazy(loadModelViewer)),
    [attempt]
  );
  return (
    <ViewerBoundary
      key={attempt}
      fallback={(error) => (
        <MediaNotice
          icon={<Box className="size-5" aria-hidden />}
          title="The 3D viewer could not start"
          detail={error.message}
          action={
            <Button variant="text" size="xs" onClick={() => setAttempt((value) => value + 1)}>
              Try again
            </Button>
          }
        />
      )}
    >
      <Suspense fallback={<DelayedSpinner label="Opening the 3D viewer" />}>
        <Viewer source={source} label={label} ref={viewerRef} className="size-full" />
      </Suspense>
    </ViewerBoundary>
  );
}

function ImageView({
  src,
  alt,
  zoom,
}: {
  src: string;
  alt: string;
  zoom: ImageZoom | 'intrinsic';
}) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <MediaNotice
        icon={<ImageOff className="size-5" aria-hidden />}
        title="This image cannot be shown"
        detail="The file is not an image this window can decode."
      />
    );
  }
  if (zoom === 'intrinsic') {
    // The checkerboard sits on the image itself, so it shows only behind transparent pixels.
    return (
      <img
        src={src}
        alt={alt}
        draggable={false}
        onError={() => setFailed(true)}
        style={CHECKERBOARD_STYLE}
        className="block h-auto max-h-[min(70vh,48rem)] w-auto max-w-full select-none"
      />
    );
  }
  if (zoom === 'actual') {
    return (
      <div className="size-full overflow-auto">
        <img
          src={src}
          alt={alt}
          draggable={false}
          onError={() => setFailed(true)}
          className="m-auto block max-w-none"
        />
      </div>
    );
  }
  return (
    <img
      src={src}
      alt={alt}
      draggable={false}
      onError={() => setFailed(true)}
      className="size-full object-contain select-none"
    />
  );
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const whole = Math.floor(seconds);
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

/** Tenths make frame steps visible in the time readout of the lightbox. */
function formatPreciseTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00.0';
  const tenths = Math.floor((seconds % 1) * 10);
  return `${formatTime(seconds)}.${tenths}`;
}

type VideoPlayerProps = {
  src: string;
  label: string;
  size: 'tile' | 'stage';
  ref?: Ref<VideoPlayerHandle>;
};

/**
 * A video with an always-visible control bar under the picture: play and pause, frame steps,
 * a scrub track, the time, loop and sound. Loops and starts muted, so a board of clips can play
 * side by side without noise. `,` and `.` step a frame while focus is inside the player.
 */
export function VideoPlayer({ src, label, size, ref }: VideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(0);
  const [duration, setDuration] = useState(0);
  const [loop, setLoop] = useState(true);
  const [muted, setMuted] = useState(true);
  const [failed, setFailed] = useState(false);
  const stage = size === 'stage';

  // Smooth time while playing: `timeupdate` only fires about four times a second.
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const tick = () => {
      const video = videoRef.current;
      if (video) setCurrent(video.currentTime);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing]);

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused || video.ended) {
      void video.play().catch(() => setPlaying(false));
    } else {
      video.pause();
    }
  }, []);

  const stepFrame = useCallback((direction: 1 | -1) => {
    const video = videoRef.current;
    if (!video) return;
    video.pause();
    const end = Number.isFinite(video.duration) ? video.duration : video.currentTime;
    const next = Math.min(end, Math.max(0, video.currentTime + direction * FRAME_STEP_SECONDS));
    video.currentTime = next;
    setCurrent(next);
  }, []);

  useImperativeHandle(ref, () => ({ togglePlay, stepFrame }), [togglePlay, stepFrame]);

  const seek = (value: number) => {
    const video = videoRef.current;
    if (!video) return;
    video.currentTime = value;
    setCurrent(value);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target instanceof HTMLTextAreaElement) return;
    if (event.key === ',' || event.key === '.') {
      event.preventDefault();
      event.stopPropagation();
      stepFrame(event.key === '.' ? 1 : -1);
    }
  };

  if (failed) {
    return (
      <MediaNotice
        icon={<ImageOff className="size-5" aria-hidden />}
        title="This video cannot be played"
        detail="Its format or codec is not one this window can decode."
      />
    );
  }

  const progress = duration > 0 ? Math.min(100, (current / duration) * 100) : 0;
  const controlSize = stage ? 'sm' : 'xs';
  const iconClass = stage ? 'size-4' : 'size-3.5';

  return (
    <div
      className="@container/player flex size-full min-h-0 flex-col bg-surface-sunken"
      onKeyDown={onKeyDown}
      role="group"
      aria-label={`${label} player`}
    >
      <div className="relative min-h-0 flex-1">
        {/* Clicking the picture plays and pauses; the bar below carries the same control. */}
        <video
          ref={videoRef}
          src={src}
          aria-label={label}
          className="absolute inset-0 size-full object-contain"
          playsInline
          preload="auto"
          loop={loop}
          muted={muted}
          onClick={togglePlay}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onLoadedMetadata={(event) => setDuration(event.currentTarget.duration)}
          onDurationChange={(event) => setDuration(event.currentTarget.duration)}
          onTimeUpdate={(event) => setCurrent(event.currentTarget.currentTime)}
          onError={() => setFailed(true)}
        />
        {!playing && current === 0 ? (
          <button
            type="button"
            tabIndex={-1}
            aria-hidden
            onClick={togglePlay}
            className={cn(
              'absolute top-1/2 left-1/2 flex -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-surface-elevated/85 text-foreground shadow-sm transition-colors hover:bg-surface-elevated',
              stage ? 'size-14' : 'size-10'
            )}
          >
            <Play className={stage ? 'ml-0.5 size-6' : 'ml-0.5 size-4'} fill="currentColor" />
          </button>
        ) : null}
      </div>
      <div
        className={cn(
          'flex shrink-0 items-center bg-surface-emphasis',
          stage ? 'h-10 gap-1 px-2' : 'h-8 gap-0.5 px-1'
        )}
      >
        <Button
          variant="ghost"
          size={controlSize}
          icon
          aria-label={playing ? 'Pause' : 'Play'}
          onClick={togglePlay}
        >
          {playing ? (
            <Pause className={iconClass} fill="currentColor" />
          ) : (
            <Play className={iconClass} fill="currentColor" />
          )}
        </Button>
        <Button
          variant="ghost"
          size={controlSize}
          icon
          aria-label="Previous frame"
          title="Previous frame (,)"
          onClick={() => stepFrame(-1)}
          className={stage ? undefined : 'hidden @[15rem]/player:inline-flex'}
        >
          <ChevronLeft className={iconClass} />
        </Button>
        <Button
          variant="ghost"
          size={controlSize}
          icon
          aria-label="Next frame"
          title="Next frame (.)"
          onClick={() => stepFrame(1)}
          className={stage ? undefined : 'hidden @[15rem]/player:inline-flex'}
        >
          <ChevronRight className={iconClass} />
        </Button>
        <ScrubTrack
          label={label}
          current={current}
          duration={duration}
          progress={progress}
          onSeek={seek}
        />
        <span
          className={cn(
            'shrink-0 px-1 text-tiny text-foreground-passive tabular-nums',
            stage ? undefined : 'hidden @[12rem]/player:inline'
          )}
        >
          {stage ? formatPreciseTime(current) : formatTime(current)} / {formatTime(duration)}
        </span>
        <Button
          variant="ghost"
          size={controlSize}
          icon
          aria-label="Loop"
          aria-pressed={loop}
          title={loop ? 'Looping' : 'Loop'}
          onClick={() => setLoop((value) => !value)}
          className={loop ? 'text-foreground' : undefined}
        >
          <Repeat className={iconClass} />
        </Button>
        <Button
          variant="ghost"
          size={controlSize}
          icon
          aria-label={muted ? 'Unmute' : 'Mute'}
          onClick={() => setMuted((value) => !value)}
        >
          {muted ? <VolumeX className={iconClass} /> : <Volume2 className={iconClass} />}
        </Button>
      </div>
    </div>
  );
}

function ScrubTrack({
  label,
  current,
  duration,
  progress,
  onSeek,
}: {
  label: string;
  current: number;
  duration: number;
  progress: number;
  onSeek: (value: number) => void;
}) {
  return (
    <div className="group/scrub relative mx-1 flex h-6 min-w-8 flex-1 items-center rounded-sm has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring">
      <div className="h-1 w-full overflow-hidden rounded-full bg-border">
        <div className="h-full bg-foreground-muted" style={{ width: `${progress}%` }} />
      </div>
      <div
        aria-hidden
        className="pointer-events-none absolute size-2.5 -translate-x-1/2 rounded-full bg-foreground opacity-0 transition-opacity group-hover/scrub:opacity-100 group-has-[:focus-visible]/scrub:opacity-100"
        style={{ left: `${progress}%` }}
      />
      <input
        type="range"
        min={0}
        max={duration > 0 ? duration : 0}
        step={FRAME_STEP_SECONDS}
        value={Math.min(current, duration > 0 ? duration : 0)}
        disabled={duration <= 0}
        aria-label={`Seek ${label}`}
        aria-valuetext={`${formatTime(current)} of ${formatTime(duration)}`}
        onChange={(event) => onSeek(Number(event.currentTarget.value))}
        className="absolute inset-0 size-full cursor-pointer appearance-none opacity-0 disabled:cursor-default"
      />
    </div>
  );
}
