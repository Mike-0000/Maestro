import { Button, Select } from '@emdash/ui/react/primitives';
import { Pause, Play } from 'lucide-react';
import { useCallback, useSyncExternalStore } from 'react';
import { cn } from '@core/primitives/styling/browser/cn';
import type { AnimationSnapshot, ViewerSnapshot } from './types';
import { Hint, VIEWER_KEYS } from './viewer-toolbar';

/** The part of the engine the bar drives; the engine satisfies it structurally. */
export type AnimationControls = {
  subscribe(listener: () => void): () => void;
  getSnapshot(): ViewerSnapshot;
  selectClip(index: number): void;
  setPlaying(playing: boolean): void;
  seek(seconds: number): void;
  setSpeed(speed: number): void;
};

const SPEEDS = [0.25, 0.5, 1, 2] as const;

/** Arrow keys on the scrub track move one frame at 30 fps, like the video player. */
const SCRUB_STEP_SECONDS = 1 / 30;

function formatSpeed(speed: number): string {
  return `${speed}×`;
}

/** Minutes, seconds and tenths: walk and run cycles are often under two seconds long. */
export function formatClipTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00.0';
  const tenthsTotal = Math.floor(seconds * 10 + 1e-6);
  const whole = Math.floor(tenthsTotal / 10);
  const tenths = tenthsTotal % 10;
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  return `${minutes}:${String(rest).padStart(2, '0')}.${tenths}`;
}

/**
 * Clip playback at the bottom of the stage, shown only when the file has clips: play and pause,
 * the clip, a scrub track, the time and the speed. The same order and look as the board's video
 * control bar, floated over the viewport. It subscribes to the engine on its own, so the 10 Hz
 * time updates re-render this bar and nothing else. Clips always loop.
 */
export function AnimationBar({
  engine,
  className,
}: {
  engine: AnimationControls;
  className?: string;
}) {
  const subscribe = useCallback((listener: () => void) => engine.subscribe(listener), [engine]);
  const getAnimation = useCallback(() => engine.getSnapshot().animation, [engine]);
  const animation = useSyncExternalStore(subscribe, getAnimation);
  if (!animation || animation.clips.length === 0) return null;
  return <AnimationBarContent engine={engine} animation={animation} className={className} />;
}

function AnimationBarContent({
  engine,
  animation,
  className,
}: {
  engine: AnimationControls;
  animation: AnimationSnapshot;
  className?: string;
}) {
  const { clips, active, playing, time, duration, speed } = animation;
  const clipName = clips[active] || `Clip ${active + 1}`;
  const progress = duration > 0 ? Math.min(100, (time / duration) * 100) : 0;

  return (
    <div
      role="group"
      aria-label="Animation"
      className={cn(
        'surface-elevated pointer-events-auto flex h-9 items-center gap-0.5 rounded-lg border border-border-subtle bg-surface/90 px-1 shadow-sm',
        className
      )}
    >
      <Hint
        label={playing ? 'Pause' : 'Play'}
        keys={VIEWER_KEYS.play}
        side="top"
        render={
          <Button
            variant="ghost"
            size="sm"
            icon
            aria-label={playing ? 'Pause' : 'Play'}
            onClick={() => engine.setPlaying(!playing)}
          />
        }
      >
        {playing ? (
          <Pause className="size-4" fill="currentColor" aria-hidden />
        ) : (
          <Play className="size-4" fill="currentColor" aria-hidden />
        )}
      </Hint>
      {clips.length > 1 ? (
        <Select.Root
          value={String(active)}
          onValueChange={(next) => {
            if (next !== null) engine.selectClip(Number(next));
          }}
        >
          <Select.Trigger
            size="xs"
            aria-label="Animation clip"
            className="max-w-40 min-w-0 shrink justify-between gap-1 text-foreground"
          >
            <Select.Value>
              <span className="truncate">{clipName}</span>
            </Select.Value>
          </Select.Trigger>
          <Select.Content side="top" align="start" className="max-h-72">
            {clips.map((clip, index) => (
              // Clip names are not unique in every file, so the index is the value.
              <Select.Item key={index} value={String(index)}>
                {clip || `Clip ${index + 1}`}
              </Select.Item>
            ))}
          </Select.Content>
        </Select.Root>
      ) : (
        <span
          className="max-w-40 min-w-0 shrink truncate px-1.5 text-xs text-foreground"
          title={clipName}
        >
          {clipName}
        </span>
      )}
      <ClipScrubTrack
        label={clipName}
        time={time}
        duration={duration}
        progress={progress}
        onSeek={(seconds) => engine.seek(seconds)}
      />
      <span className="hidden shrink-0 px-1 text-tiny text-foreground-passive tabular-nums @[30rem]/viewer:inline">
        {formatClipTime(time)} / {formatClipTime(duration)}
      </span>
      <Select.Root
        value={String(speed)}
        onValueChange={(next) => {
          if (next !== null) engine.setSpeed(Number(next));
        }}
      >
        <Select.Trigger
          size="xs"
          showChevron={false}
          aria-label="Playback speed"
          className="w-11 px-1 tabular-nums"
        >
          <Select.Value>{formatSpeed(speed)}</Select.Value>
        </Select.Trigger>
        <Select.Content side="top" align="end">
          {SPEEDS.map((value) => (
            <Select.Item key={value} value={String(value)} className="tabular-nums">
              {formatSpeed(value)}
            </Select.Item>
          ))}
        </Select.Content>
      </Select.Root>
    </div>
  );
}

/**
 * The video player's scrub track, rebuilt here (the board's is not exported and lives in the
 * main chunk): a thin rail with the played part filled, a knob on hover or focus, and a native
 * range input on top for pointer and arrow-key seeking.
 */
function ClipScrubTrack({
  label,
  time,
  duration,
  progress,
  onSeek,
}: {
  label: string;
  time: number;
  duration: number;
  progress: number;
  onSeek: (seconds: number) => void;
}) {
  return (
    <div className="group/scrub relative mx-1 flex h-6 min-w-12 flex-1 items-center rounded-sm has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring">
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
        step={SCRUB_STEP_SECONDS}
        value={Math.min(time, duration > 0 ? duration : 0)}
        disabled={duration <= 0}
        aria-label={`Seek ${label}`}
        aria-valuetext={`${formatClipTime(time)} of ${formatClipTime(duration)}`}
        onChange={(event) => onSeek(Number(event.currentTarget.value))}
        className="absolute inset-0 size-full cursor-pointer appearance-none opacity-0 disabled:cursor-default"
      />
    </div>
  );
}
