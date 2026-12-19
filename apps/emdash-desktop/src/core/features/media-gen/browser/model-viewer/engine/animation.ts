// Animation clips through one AnimationMixer. Loop is always on; changing clips stops the
// previous action. Morph-target (shape key) clips use the same path.
import {
  type AnimationAction,
  type AnimationClip,
  AnimationMixer,
  LoopRepeat,
  type Object3D,
} from 'three';

export class ClipPlayer {
  private readonly mixer: AnimationMixer;
  private action: AnimationAction | null = null;
  private activeIndex = 0;
  private playing = false;
  private speed = 1;

  constructor(
    root: Object3D,
    private readonly clips: readonly AnimationClip[]
  ) {
    this.mixer = new AnimationMixer(root);
    if (clips.length > 0) this.select(0);
  }

  get names(): string[] {
    return this.clips.map((clip, index) => clip.name || `Clip ${index + 1}`);
  }

  get active(): number {
    return this.activeIndex;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  get time(): number {
    return this.action?.time ?? 0;
  }

  get duration(): number {
    return this.clips[this.activeIndex]?.duration ?? 0;
  }

  get playbackSpeed(): number {
    return this.speed;
  }

  select(index: number): void {
    const clip = this.clips[index];
    if (!clip) return;
    this.action?.stop();
    this.activeIndex = index;
    const action = this.mixer.clipAction(clip);
    action.reset();
    action.setLoop(LoopRepeat, Infinity);
    action.play();
    action.paused = !this.playing;
    this.action = action;
    this.mixer.timeScale = this.speed;
    this.mixer.update(0);
  }

  setPlaying(playing: boolean): void {
    this.playing = playing && this.action !== null;
    if (this.action) this.action.paused = !this.playing;
  }

  seek(seconds: number): void {
    if (!this.action) return;
    const duration = this.duration;
    this.action.time = duration > 0 ? Math.min(Math.max(seconds, 0), duration) : 0;
    this.mixer.update(0);
  }

  setSpeed(speed: number): void {
    this.speed = speed > 0 && Number.isFinite(speed) ? speed : 1;
    this.mixer.timeScale = this.speed;
  }

  /** Advances by `deltaSeconds` of wall time; returns true when something moved. */
  advance(deltaSeconds: number): boolean {
    if (!this.playing || !this.action) return false;
    this.mixer.update(deltaSeconds);
    return true;
  }

  dispose(): void {
    this.mixer.stopAllAction();
    for (const clip of this.clips) this.mixer.uncacheClip(clip);
    this.mixer.uncacheRoot(this.mixer.getRoot());
    this.action = null;
  }
}
