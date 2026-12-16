import {
  REMOTE_MAX_UTTERANCE_BYTES,
  type RemoteVoiceEvent,
  type RemoteVoiceState,
} from '@emdash/core/services/remote-control/api';
import { ReplicaState, type StateStore } from '@emdash/wire/live';
import { createImmutableMobxStore } from '@emdash/wire/mobx';
import { makeAutoObservable, reaction, runInAction } from 'mobx';
import { bytesToBase64, concatBytes, meterLevel, wavBytesFor } from '../lib/audio-codec';
import { AudioSession } from '../lib/audio-session';
import { MicError, MicRecorder, type MicErrorKind } from '../lib/mic-recorder';
import { SpeechOutput } from '../lib/speech-output';
import { randomUuid } from '../lib/uuid';
import {
  AttentionBatcher,
  detectReply,
  formatElapsed,
  IDLE_CAPTURE,
  MAX_UTTERANCE_MS,
  MIN_UTTERANCE_MS,
  newlyNeedingAttention,
  reduceCapture,
  type CaptureEvent,
  type CaptureIntent,
  type CaptureMode,
  type CaptureState,
  type ReplyCursor,
} from '../lib/voice-logic';
import type { RemoteApi } from '../lib/wire-link';
import type { AppStore } from './app-store';
import { VoiceDrafts, type VoiceNote } from './voice-drafts';

type VoiceApi = { remote: Pick<RemoteApi['remote'], 'voice'> };
type VoiceHost = Pick<
  AppStore,
  | 'canSend'
  | 'deviceKey'
  | 'hostName'
  | 'linkUpAt'
  | 'overview'
  | 'readLocal'
  | 'removeLocal'
  | 'saveLocal'
  | 'toast'
> & { readonly api: VoiceApi | null };

/** Only live work. A recording waiting for review is a draft, never a scheduled send. */
export type VoiceStage = 'idle' | 'transcribing' | 'sending';

/** Something that went wrong on this device or on the way to the host, shown in the HUD. */
export type VoiceNotice = {
  kind:
    | 'mic-insecure'
    | 'mic-denied'
    | 'mic-missing'
    | 'mic-busy'
    | 'mic-failed'
    | 'too-short'
    | 'silent'
    | 'too-long'
    | 'host-unavailable'
    | 'offline'
    | 'failed';
  title: string;
  body: string;
};

const HUD_RETRY_MS = 1_500;
/** Number of bars in the recording waveform. */
export const WAVEFORM_BARS = 36;
/** Audio is streamed for live transcription in batches of about this long. */
const STREAM_BATCH_BYTES = 6_400; // 200 ms of 16 kHz PCM16
/** A recording whose loudest moment is below this is a microphone delivering silence. */
const SILENT_PEAK = 0.0015;
/** Fall back to the complete recording instead of building an unbounded live stream backlog. */
const MAX_PENDING_BATCHES = 16;
const LIVE = { requireConnected: true } as const;
/** After the link comes up, a changed reply is treated as old news for this long. */
const SETTLE_MS = 2_500;
/** How long this device counts as waiting for the conductor's answer to what it sent. */
const AWAIT_REPLY_MS = 45_000;

const MUTED_KEY = 'maestro.voice.muted';
const ATTENTION_KEY = 'maestro.voice.attention';

function readFlag(key: string, fallback: boolean): boolean {
  try {
    const stored = window.localStorage.getItem(key);
    return stored === null ? fallback : stored === '1';
  } catch {
    return fallback;
  }
}

function writeFlag(key: string, value: boolean): void {
  try {
    window.localStorage.setItem(key, value ? '1' : '0');
  } catch {
    // Private browsing: the choice lasts for this visit only.
  }
}

function haptic(pattern: number | number[]): void {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    // Haptics are a nicety.
  }
}

type Stream = {
  /** Resolves once the host has said whether it can transcribe live. */
  opening: Promise<void>;
  id: string | null;
  /** PCM waiting to be batched, and batches waiting for the stream id. */
  buffered: Uint8Array[];
  bufferedBytes: number;
  queued: string[];
  pending: Set<Promise<void>>;
  broken: boolean;
};

function decisionIn(text: string): 'yes' | 'no' | null {
  const answer = text
    .trim()
    .replace(/[.!?,]+$/, '')
    .toLowerCase();
  if (/^(yes|yeah|yep|yup|approve|confirm|go ahead|do it)$/.test(answer)) return 'yes';
  if (/^(no|nope|deny|cancel|reject|stop|never ?mind)$/.test(answer)) return 'no';
  return null;
}

/**
 * Voice mode: this device as the host conductor's microphone, speaker and heads-up display.
 * Owns recording, the path from a recording to the conductor, spoken replies, and the notices
 * about agents that start waiting.
 */
export class VoiceStore {
  readonly drafts: VoiceDrafts;
  received = false;
  private answeredTarget: string | null = null;
  capture: CaptureState = IDLE_CAPTURE;
  stage: VoiceStage = 'idle';
  /** The finger is in the cancel zone: releasing now discards the recording. */
  cancelArmed = false;
  /** Smoothed microphone level, 0..1. */
  level = 0;
  /** Recent levels, oldest first, for the waveform. */
  levels: number[] = Array<number>(WAVEFORM_BARS).fill(0);
  elapsedMs = 0;
  /** Live transcript while the host is transcribing as you speak. */
  partial = '';
  /** What this device last said or typed, shown until the host's display catches up. */
  heard = '';
  notice: VoiceNotice | null = null;
  speaking = false;
  muted = readFlag(MUTED_KEY, false);
  announceAttention = readFlag(ATTENTION_KEY, true);
  responding = false;
  /** The composer a dictation in progress belongs to. */
  dictationKey: string | null = null;

  private hudStore: StateStore<RemoteVoiceState> | null = null;
  private hudReplica: ReplicaState<RemoteVoiceState> | null = null;
  private hudReady = false;
  private unsubscribeEvents: (() => void) | null = null;
  private api: VoiceApi | null = null;

  private readonly audio = new AudioSession();
  private readonly recorder: MicRecorder;
  private readonly speech: SpeechOutput;
  private readonly attention: AttentionBatcher;

  private stream: Stream | null = null;
  private pressedAt = 0;
  private maxTimer: ReturnType<typeof setTimeout> | undefined;
  /** Bumped whenever the work in flight is abandoned; late results check it. */
  private job = 0;
  /** Bind an answer to the question visible when speaking or typing started. */
  private captureTarget: string | null = null;
  private typedTarget: string | null = null;
  private reviewOnly = false;
  private transcription: AbortController | null = null;
  private preview: AudioBufferSourceNode | null = null;
  private previewJob = 0;
  previewing: string | null = null;
  private dictationSink: ((text: string) => void) | null = null;

  private replyCursor: ReplyCursor = null;
  /** The turn last seen on the display, to notice when a new one begins. */
  private lastTurn: { utterance: string; phase: RemoteVoiceState['phase'] } | null = null;
  private awaitingReply = false;
  private awaitingTimer: ReturnType<typeof setTimeout> | undefined;
  /** The reply that was on the display when this device last spoke; hidden until replaced. */
  private supersededReplyAt: number | null = null;
  private dismissedHostError: string | null = null;
  private waitingAgents: Set<string> | null = null;
  private queuedAnnouncement: string | null = null;
  private waveformTick = 0;

  constructor(private readonly app: VoiceHost) {
    this.drafts = new VoiceDrafts(app);
    this.recorder = new MicRecorder(() => this.audio.context(), {
      onLevel: (level, elapsedMs) => this.onLevel(level, elapsedMs),
      onPcm: (pcm) => this.onPcm(pcm),
      onSegment: (pcm, ms) => {
        this.drafts.append(this.dictationKey, pcm, ms, this.captureTarget !== null);
      },
      onInterrupted: () => this.interrupt(),
    });
    this.speech = new SpeechOutput(
      this.audio,
      {
        start: async (requestId, text) => {
          const api = this.api;
          if (!api || !this.app.canSend) return false;
          return (await api.remote.voice.speak({ requestId, text }, LIVE)).success;
        },
        stop: (requestId) => {
          void this.api?.remote.voice.stopSpeaking({ requestId }, LIVE).catch(() => {});
        },
      },
      (speaking) => this.onSpeakingChange(speaking)
    );
    this.attention = new AttentionBatcher((sentence) => this.announce(sentence));
    makeAutoObservable<
      VoiceStore,
      | 'app'
      | 'hudStore'
      | 'hudReplica'
      | 'unsubscribeEvents'
      | 'api'
      | 'audio'
      | 'recorder'
      | 'speech'
      | 'attention'
      | 'stream'
      | 'pressedAt'
      | 'maxTimer'
      | 'job'
      | 'preview'
      | 'transcription'
      | 'dictationSink'
      | 'replyCursor'
      | 'lastTurn'
      | 'awaitingTimer'
      | 'waitingAgents'
      | 'queuedAnnouncement'
      | 'waveformTick'
    >(this, {
      app: false,
      hudStore: false,
      hudReplica: false,
      unsubscribeEvents: false,
      api: false,
      audio: false,
      recorder: false,
      speech: false,
      attention: false,
      stream: false,
      pressedAt: false,
      maxTimer: false,
      job: false,
      preview: false,
      transcription: false,
      dictationSink: false,
      replyCursor: false,
      lastTurn: false,
      awaitingTimer: false,
      waitingAgents: false,
      queuedAnnouncement: false,
      waveformTick: false,
    });
  }

  /** Follows the session and the page's lifecycle. Returns the teardown. */
  start(): () => void {
    const stopDevice = reaction(
      () => this.app.deviceKey,
      (device) => {
        this.detach();
        this.cancelTalking();
        this.stopPreview();
        this.answeredTarget = null;
        this.notice = null;
        this.received = false;
        this.drafts.connect(device);
      },
      { fireImmediately: true }
    );
    const stopApi = reaction(
      () => (this.app.canSend ? this.app.api : null),
      (api) => (api ? this.attach(api) : this.detach()),
      { fireImmediately: true }
    );
    const stopHud = reaction(
      () => this.hud,
      (hud) => {
        if (hud) this.onHud(hud);
      }
    );
    const stopAgents = reaction(
      () => this.app.overview?.agents ?? null,
      (agents) => {
        if (!agents) {
          this.waitingAgents = null;
          this.attention.clear();
          return;
        }
        const { waiting, names } = newlyNeedingAttention(this.waitingAgents, agents);
        this.waitingAgents = waiting;
        this.attention.add(names);
      },
      { fireImmediately: true }
    );
    const background = (): void => {
      this.interrupt();
      this.drafts.flush();
      this.stopSpeaking();
    };
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') this.audio.resume();
      else background();
    };
    const stopPreview = reaction(
      () => {
        if (!this.previewing) return false;
        for (const note of this.drafts.notes.values()) {
          if (note?.id === this.previewing) return false;
        }
        return true;
      },
      (gone) => {
        if (gone) this.stopPreview();
      }
    );
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('freeze', background);
    window.addEventListener('pagehide', background);
    return () => {
      stopDevice();
      stopApi();
      stopHud();
      stopAgents();
      stopPreview();
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('freeze', background);
      window.removeEventListener('pagehide', background);
      background();
      this.detach();
      this.drafts.connect(null);
    };
  }

  // ── Derived ────────────────────────────────────────────────────────────────

  /** The host conductor's display; null until it has loaded. */
  get hud(): RemoteVoiceState | null {
    if (!this.hudReady || !this.hudStore) return null;
    return this.hudStore.current();
  }

  get hudOpen(): boolean {
    return this.drafts.open;
  }

  get available(): boolean {
    return this.app.canSend && this.hud?.available === true;
  }

  get hasDecision(): boolean {
    return !!this.hud?.pending || this.hud?.plan?.status === 'proposed';
  }

  private get targetId(): string | null {
    const hud = this.hud;
    if (hud?.pending) return hud.pending.targetId ?? null;
    return hud?.plan?.status === 'proposed' ? (hud.plan.targetId ?? null) : null;
  }

  canRespond(targetId: string | undefined): boolean {
    return (
      !!targetId &&
      this.available &&
      targetId === this.targetId &&
      targetId !== this.answeredTarget &&
      !this.responding &&
      !this.isRecording &&
      this.stage === 'idle'
    );
  }

  get canRecord(): boolean {
    return !this.isRecording && !this.responding && this.stage === 'idle';
  }

  get keepForReview(): boolean {
    return (
      this.reviewOnly ||
      !this.available ||
      (this.commandRecording && this.targetId !== this.captureTarget)
    );
  }

  canDictate(key: string | null): boolean {
    return this.canRecord && this.drafts.notes.get(key) === null;
  }

  get canSendCommand(): boolean {
    return (
      this.available && !!this.app.overview?.host.bootId && !this.hasDecision && this.canRecord
    );
  }

  get canSubmitTyped(): boolean {
    if (this.hasDecision) {
      return !!decisionIn(this.drafts.typed) && this.canRespond(this.typedTarget ?? undefined);
    }
    return (
      this.canSendCommand &&
      this.drafts.notes.get(null) === null &&
      !(this.drafts.typedAnswer && decisionIn(this.drafts.typed))
    );
  }

  canRetry(note: VoiceNote): boolean {
    return (
      this.canSendCommand &&
      !!note.text?.trim() &&
      note.text.length <= 20_000 &&
      !note.answerOnly &&
      note.delivery !== 'unverifiable' &&
      (!note.operation || note.operation.bootId === this.app.overview?.host.bootId)
    );
  }

  get isRecording(): boolean {
    return this.capture.phase !== 'idle';
  }

  /** Recording, or working on a recording, for the conductor (not a dictation). */
  get commandActive(): boolean {
    return (
      (this.capture.phase !== 'idle' && this.capture.intent === 'command') ||
      (this.stage !== 'idle' && this.dictationKey === null)
    );
  }

  /** A recording for the conductor is open or opening. */
  get commandRecording(): boolean {
    return this.capture.phase !== 'idle' && this.capture.intent === 'command';
  }

  get recordingMode(): CaptureMode | null {
    return this.capture.phase === 'idle' ? null : this.capture.mode;
  }

  get elapsedLabel(): string {
    return formatElapsed(this.elapsedMs);
  }

  /** The conductor is working on something, or has yet to react to what this device sent. */
  get thinking(): boolean {
    return this.awaitingReply || (this.hud !== null && this.hud.phase !== 'idle');
  }

  /** What was said, as far as anyone knows: this device's own words first. */
  get utterance(): string {
    return this.heard || this.hud?.lastUtterance || '';
  }

  /** The conductor's latest reply, unless this device has since said something new. */
  get reply(): string {
    const hud = this.hud;
    if (!hud || hud.replyAt === this.supersededReplyAt) return '';
    return hud.reply;
  }

  get hostError(): string | null {
    const error = this.hud?.error ?? null;
    return error && error !== this.dismissedHostError ? error : null;
  }

  /** Something on the display wants an answer or is in progress, for the mic button's badge. */
  get needsLook(): boolean {
    return (
      !!this.drafts.notes.get(null) || !!this.drafts.typed || this.hasDecision || this.thinking
    );
  }

  dictationPhase(key: string): 'idle' | 'starting' | 'recording' | 'transcribing' {
    if (this.dictationKey !== key) return 'idle';
    if (this.capture.phase !== 'idle') return this.capture.phase;
    return this.stage === 'idle' ? 'idle' : 'transcribing';
  }

  // ── HUD ────────────────────────────────────────────────────────────────────

  openHud(): void {
    this.drafts.setOpen(true);
  }

  closeHud(): void {
    if (this.commandActive) this.interrupt();
    this.stopPreview();
    this.drafts.setOpen(false);
  }

  dismissNotice(): void {
    this.notice = null;
  }

  dismissHostError(): void {
    this.dismissedHostError = this.hud?.error ?? null;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    writeFlag(MUTED_KEY, muted);
    if (muted) {
      this.queuedAnnouncement = null;
      this.speech.stop();
    }
  }

  setAnnounceAttention(on: boolean): void {
    this.announceAttention = on;
    writeFlag(ATTENTION_KEY, on);
    if (!on) this.queuedAnnouncement = null;
  }

  /** Says a sample with the voice replies will use. Call from a tap, which also unlocks audio. */
  testVoice(): void {
    this.audio.unlock();
    this.speech.speak('This is how Maestro sounds on this device.', this.hud?.speech ?? 'device');
  }

  setTyped(text: string): void {
    if (!this.drafts.typed.trim()) this.typedTarget = this.available ? this.targetId : null;
    this.drafts.setTyped(text, !!this.typedTarget);
  }

  /** Reads the reply on the display aloud because the person asked, muted or not. */
  readReplyAloud(): void {
    const reply = this.reply;
    if (!reply) return;
    this.audio.unlock();
    this.queuedAnnouncement = null;
    this.speech.speak(reply, this.hud?.speech ?? 'device');
  }

  stopSpeaking(): void {
    this.queuedAnnouncement = null;
    this.speech.stop();
    this.stopPreview();
  }

  stopPreview(): void {
    this.previewJob += 1;
    this.previewing = null;
    this.preview?.stop();
    this.preview = null;
  }

  /** Review locally, including offline. Nothing is uploaded by playback. */
  async playRecording(key: string | null, note: VoiceNote): Promise<void> {
    this.stopSpeaking();
    this.audio.unlock();
    this.previewing = note.id;
    const job = this.previewJob;
    try {
      const context = this.audio.context();
      const wav = await this.drafts.wav(key, note);
      if (job !== this.previewJob) return;
      if (!wav) throw new Error('Recording incomplete');
      const buffer = await context.decodeAudioData(wav.buffer);
      if (job !== this.previewJob) return;
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      source.onended = () => {
        if (this.preview === source) this.stopPreview();
      };
      source.start();
      this.preview = source;
    } catch {
      if (job !== this.previewJob) return;
      this.stopPreview();
      this.app.toast('Couldn’t play this recording on this device.', 'error');
    }
  }

  // ── Talking ────────────────────────────────────────────────────────────────

  /**
   * The mic was pressed (finger or key). Starts recording at once: holding records until the
   * release, and a press too short to hold speech becomes tap-to-talk. Must run inside the user
   * gesture, because this is where audio playback is unlocked for the replies to come.
   */
  pressStart(): void {
    this.audio.unlock();
    this.stopSpeaking();
    const reviewing = !this.hudOpen && (!!this.drafts.typed || this.hasDecision);
    this.openHud();
    if (reviewing || !this.canDictate(null)) return;
    this.pressedAt = performance.now();
    this.cancelArmed = false;
    haptic(10);
    this.dispatch({ type: 'begin', mode: 'hold', intent: 'command' });
  }

  /** The finger moved into or out of the cancel zone. */
  pressArm(cancel: boolean): void {
    if (this.cancelArmed === cancel || this.recordingMode !== 'hold') return;
    this.cancelArmed = cancel;
    haptic(6);
  }

  /** The press ended. `latch` turns a quick tap into tap-to-talk instead of dropping it. */
  pressEnd(options: { cancel?: boolean; latch: boolean }): void {
    if (this.recordingMode !== 'hold') return;
    const cancel = options.cancel === true || this.cancelArmed;
    this.cancelArmed = false;
    this.dispatch({
      type: 'release',
      heldMs: performance.now() - this.pressedAt,
      cancel,
      latch: options.latch,
    });
  }

  /** Tap-to-talk from the keyboard or an assistive tap: start, or finish and send. */
  toggleTalk(): void {
    if (this.commandRecording) {
      this.finishTalking();
      return;
    }
    this.audio.unlock();
    this.stopSpeaking();
    const reviewing = !this.hudOpen && (!!this.drafts.typed || this.hasDecision);
    this.openHud();
    if (reviewing || !this.canDictate(null)) return;
    haptic(10);
    this.dispatch({ type: 'begin', mode: 'tap', intent: 'command' });
  }

  /** Ends the recording and sends it. */
  finishTalking(): void {
    if (this.capture.phase === 'idle') return;
    haptic(8);
    this.dispatch({ type: 'finish' });
  }

  /** A deliberate discard, unlike closing the panel or losing the microphone. */
  cancelTalking(): void {
    if (this.isRecording) this.dispatch({ type: 'cancel' });
    else if (this.stage === 'transcribing') this.interrupt();
  }

  /** Retain captured audio. Never finish an interrupted utterance on the user's behalf. */
  interrupt(): void {
    this.typedTarget = null;
    this.reviewOnly = true;
    if (this.capture.phase === 'recording') this.dispatch({ type: 'finish' });
    else if (this.capture.phase === 'starting') this.dispatch({ type: 'cancel' });
    else if (this.stage === 'transcribing') {
      this.job += 1;
      this.transcription?.abort();
      this.transcription = null;
      this.abortStream();
      this.stage = 'idle';
      this.partial = '';
      this.endDictation();
    }
  }

  async sendTyped(): Promise<void> {
    const text = this.drafts.typed.trim();
    if (!text || !this.canSubmitTyped || document.visibilityState !== 'visible') return;
    this.audio.unlock();
    this.stopSpeaking();
    this.dismissNotice();
    // Move this exact draft into the delivery record. A later acknowledgement never touches
    // the field, even if the person has typed the very same text again.
    const id = this.drafts.typedId;
    const target = this.typedTarget;
    this.setTyped('');
    if (this.hasDecision) {
      const answer = decisionIn(text);
      if (answer && target) await this.respond(answer, target);
      return;
    }
    await this.say({ id, parts: 0, durationMs: 0, text });
  }

  async sendReviewed(note: VoiceNote): Promise<void> {
    if (this.drafts.notes.get(null) !== note || !this.canRetry(note)) return;
    this.audio.unlock();
    this.stopSpeaking();
    await this.say(note);
  }

  /** The caller supplies the id from the rendered card or the start of the utterance. */
  async respond(decision: 'yes' | 'no', targetId: string | undefined): Promise<void> {
    const api = this.api;
    if (!api || !targetId || !this.canRespond(targetId) || document.visibilityState !== 'visible') {
      return;
    }
    this.audio.unlock();
    this.stopSpeaking();
    const job = ++this.job;
    this.responding = true;
    this.received = false;
    this.answeredTarget = targetId;
    try {
      const result = await api.remote.voice.respond({ decision, targetId }, LIVE);
      runInAction(() => {
        if (job !== this.job) return;
        if (result.success) this.received = true;
        else if (result.error.type === 'uncertain') {
          this.setNotice('offline', 'Answer not confirmed', result.error.message);
        } else {
          this.answeredTarget = null;
          this.reportHostFailure(result.error.type, result.error.message);
        }
      });
    } catch {
      if (job === this.job) {
        this.setNotice(
          'offline',
          'Answer not confirmed',
          'Check the current request. No answer will be replayed.'
        );
      }
    } finally {
      runInAction(() => {
        if (job === this.job) this.responding = false;
      });
    }
  }

  // ── Dictation ──────────────────────────────────────────────────────────────

  /**
   * Starts dictating into a text field, or finishes a dictation already running for it. The
   * transcript goes to `insert`; it is not sent anywhere and never reaches the conductor.
   */
  toggleDictation(key: string, insert: (text: string) => void): void {
    if (this.dictationKey === key) {
      if (this.capture.phase !== 'idle') this.finishTalking();
      return;
    }
    if (!this.canDictate(key)) return;
    this.audio.unlock();
    this.stopSpeaking();
    haptic(10);
    this.dictationKey = key;
    this.dictationSink = insert;
    this.dispatch({ type: 'begin', mode: 'tap', intent: 'dictation' });
  }

  cancelDictation(key: string): void {
    if (this.dictationKey === key) this.cancelTalking();
  }

  leaveDictation(key: string): void {
    if (this.dictationKey === key) this.interrupt();
    if (this.drafts.notes.get(key)?.id === this.previewing) this.stopPreview();
  }

  // ── Capture machinery ──────────────────────────────────────────────────────

  private dispatch(event: CaptureEvent): void {
    const before = this.capture;
    // Don't wait indefinitely for a permission prompt that is no longer wanted.
    const { state, effect } =
      before.phase === 'starting' && event.type === 'cancel'
        ? { state: IDLE_CAPTURE, effect: 'discard' }
        : reduceCapture(before, event);
    this.capture = state;
    if (effect === 'open') void this.openMic();
    else if (effect === 'finish' && before.phase !== 'idle') this.finishCapture(before.intent);
    else if (effect === 'discard') this.discardCapture();
    if (state.phase === 'idle') {
      clearTimeout(this.maxTimer);
      this.cancelArmed = false;
      if (effect !== 'finish' && before.phase !== 'idle' && before.intent === 'dictation') {
        this.dictationKey = null;
        this.dictationSink = null;
      }
    }
  }

  private async openMic(): Promise<void> {
    const intent = this.capture.phase === 'idle' ? 'command' : this.capture.intent;
    const job = ++this.job;
    this.notice = null;
    this.received = false;
    this.captureTarget = intent === 'command' ? this.targetId : null;
    this.reviewOnly =
      !this.available || (intent === 'command' && this.hasDecision && !this.captureTarget);
    this.partial = '';
    this.level = 0;
    this.levels = Array<number>(WAVEFORM_BARS).fill(0);
    this.elapsedMs = 0;
    this.stream = intent === 'command' ? this.openStream() : null;
    try {
      await this.recorder.open();
    } catch (error) {
      if (job !== this.job) return;
      this.abortStream();
      const kind = error instanceof MicError ? error.kind : 'failed';
      runInAction(() => {
        if (this.capture.phase !== 'starting') return;
        this.dispatch({ type: 'failed' });
        this.reportMicError(kind, intent);
      });
      return;
    }
    runInAction(() => {
      if (job !== this.job || this.capture.phase !== 'starting') return;
      this.maxTimer = setTimeout(() => this.interrupt(), MAX_UTTERANCE_MS);
      this.dispatch({ type: 'opened' });
    });
  }

  private discardCapture(): void {
    this.job += 1;
    this.recorder.cancel();
    this.drafts.discard(this.dictationKey);
    this.abortStream();
    this.partial = '';
    this.level = 0;
  }

  private finishCapture(intent: CaptureIntent): void {
    const recording = this.recorder.stop();
    this.level = 0;
    const reject = (kind: VoiceNotice['kind'], title: string, body: string): void => {
      this.abortStream();
      this.partial = '';
      this.drafts.discard(this.dictationKey);
      this.report(intent, kind, title, body);
      this.endDictation();
    };
    const note = this.drafts.notes.get(this.dictationKey);
    if (
      note &&
      (this.keepForReview ||
        (intent === 'command' && this.targetId !== this.captureTarget) ||
        document.visibilityState !== 'visible')
    ) {
      this.abortStream();
      this.partial = '';
      this.endDictation();
      return;
    }
    if (!note || recording.durationMs < MIN_UTTERANCE_MS) {
      reject(
        'too-short',
        'That was too short',
        'Hold the mic while you speak, or tap it once and tap again when you’re done.'
      );
      return;
    }
    if (recording.peak < SILENT_PEAK) {
      reject(
        'silent',
        'No sound from the microphone',
        'The microphone was open but silent. Check that it isn’t muted or in use by a call.'
      );
      return;
    }
    if (wavBytesFor(recording.durationMs) > REMOTE_MAX_UTTERANCE_BYTES) {
      reject(
        'too-long',
        'That recording is too long',
        'Recordings can be up to about five minutes. Say it in shorter parts.'
      );
      return;
    }
    void this.transcribe(this.dictationKey, note, true);
  }

  /** A restored recording only becomes editable text. It never submits or inserts itself. */
  async transcribe(key: string | null, note: VoiceNote, fresh = false): Promise<void> {
    const api = this.api;
    if (!api || !this.available || !this.canRecord || this.drafts.notes.get(key) !== note) return;
    this.stopPreview();
    const job = ++this.job;
    const current = (): boolean => this.job === job && this.drafts.notes.get(key) === note;
    const controller = new AbortController();
    this.transcription = controller;
    this.dictationKey = key;
    this.stage = 'transcribing';
    let text: string | null = null;
    let error: string | undefined;
    try {
      text = await this.closeStream();
      if (text === null && current() && this.available) {
        const wav = await this.drafts.wav(key, note);
        if (!wav || wav.byteLength > REMOTE_MAX_UTTERANCE_BYTES) {
          error = 'The recording is incomplete or too large to transcribe.';
        } else if (current() && this.available && document.visibilityState === 'visible') {
          const result = await api.remote.voice.transcribe(
            {},
            {
              name: 'utterance.wav',
              mimeType: 'audio/wav',
              size: wav.byteLength,
              source: (async function* () {
                yield wav;
              })(),
            },
            { ...LIVE, signal: controller.signal }
          );
          if (result.success) text = result.data.text;
          else error = result.error.message;
        }
      }
    } catch {
      error = 'Transcription was interrupted. The recording is still here.';
    }

    runInAction(() => {
      if (this.job !== job) return;
      this.transcription = null;
      this.partial = '';
      this.stage = 'idle';
      const insert = this.dictationSink;
      this.endDictation();
      if (!current()) return;
      const heard = text?.trim();
      if (!heard) {
        void this.drafts.put(key, {
          ...note,
          error: error ?? 'No speech detected. Listen before retrying.',
        });
        return;
      }
      const reviewed = { ...note, text: heard, error: undefined };
      if (!fresh || !this.available || document.visibilityState !== 'visible') {
        void this.drafts.put(key, reviewed);
      } else if (key !== null) {
        if (insert) {
          insert(heard);
          this.drafts.discard(key);
        } else void this.drafts.put(key, reviewed);
      } else if (this.captureTarget || this.hasDecision || note.answerOnly) {
        const decision = decisionIn(heard);
        if (decision && this.captureTarget && this.canRespond(this.captureTarget)) {
          this.drafts.discard(key);
          void this.respond(decision, this.captureTarget);
        } else {
          void this.drafts.put(key, {
            ...reviewed,
            answerOnly: note.answerOnly || !!decision,
            error: 'Not sent. Check the current request and answer it directly.',
          });
        }
      } else if (this.canRetry(reviewed)) {
        void this.say(reviewed);
      } else {
        void this.drafts.put(key, reviewed);
      }
    });
  }

  /** Journal the exact operation before handing it off. Only an explicit retry reuses it. */
  private async say(note: VoiceNote): Promise<void> {
    const text = note.text?.trim();
    const api = this.api;
    const bootId = this.app.overview?.host.bootId;
    if (!api || !bootId || !text || !this.canRetry(note)) return;
    const job = ++this.job;
    this.stage = 'sending';
    this.received = false;
    this.reviewOnly = false;
    // A definitive refusal is itself a cached result. A lost reply, in contrast, must use
    // that very same receipt so an explicit retry can't execute the command twice.
    const operation =
      note.delivery === 'failed'
        ? { operationId: randomUuid(), bootId }
        : (note.operation ?? { operationId: note.revision ?? note.id, bootId });
    const sending: VoiceNote = { ...note, operation, delivery: 'uncertain', error: undefined };
    await this.drafts.put(null, sending);
    if (this.job !== job) return;
    if (
      this.drafts.notes.get(null) !== sending ||
      this.reviewOnly ||
      !this.available ||
      this.app.overview?.host.bootId !== bootId ||
      this.hasDecision ||
      document.visibilityState !== 'visible'
    ) {
      runInAction(() => {
        this.stage = 'idle';
        if (this.drafts.notes.get(null) === sending) void this.drafts.put(null, note);
      });
      return;
    }

    // A reply may reach the display before the receipt comes back.
    const superseded = this.supersededReplyAt;
    runInAction(() => {
      this.supersededReplyAt = this.hud?.replyAt ?? null;
      this.dismissedHostError = this.hud?.error ?? null;
      this.setAwaiting(true);
    });
    try {
      const result = await api.remote.voice.say({ text, ...operation }, LIVE);
      runInAction(() => {
        if (this.job !== job) return;
        this.stage = 'idle';
        if (this.drafts.notes.get(null) !== sending) return;
        if (result.success) {
          this.received = true;
          this.heard = text;
          this.drafts.discard(null);
          return;
        }
        this.supersededReplyAt = superseded;
        this.setAwaiting(false);
        void this.drafts.put(null, {
          ...sending,
          delivery: result.error.type === 'uncertain' ? 'unverifiable' : 'failed',
          error: result.error.message,
        });
      });
    } catch {
      // The receipt, not necessarily the command, was lost. Leave the journal uncertain.
      runInAction(() => {
        if (this.job !== job) return;
        this.stage = 'idle';
        this.supersededReplyAt = superseded;
        this.setAwaiting(false);
      });
    }
  }

  private endDictation(): void {
    if (this.capture.phase !== 'idle') return;
    this.dictationKey = null;
    this.dictationSink = null;
  }

  // ── Live transcription ─────────────────────────────────────────────────────

  private openStream(): Stream | null {
    const api = this.api;
    if (!api || !this.available || this.hud?.transcriptionReady === false) return null;
    const stream: Stream = {
      opening: Promise.resolve(),
      id: null,
      buffered: [],
      bufferedBytes: 0,
      queued: [],
      pending: new Set(),
      broken: false,
    };
    stream.opening = api.remote.voice.openStream({}, LIVE).then(
      (result) => {
        const id = result.success ? result.data.streamId : null;
        if (!id) {
          stream.broken = true;
          stream.queued = [];
          return;
        }
        if (this.stream !== stream || stream.broken) {
          void api.remote.voice.abortStream({ streamId: id }, LIVE).catch(() => {});
          return;
        }
        stream.id = id;
        for (const pcm of stream.queued.splice(0)) this.pushAudio(stream, pcm);
      },
      () => {
        stream.broken = true;
        stream.queued = [];
      }
    );
    return stream;
  }

  private onPcm(pcm: Uint8Array<ArrayBuffer>): void {
    const stream = this.stream;
    if (!stream || stream.broken) return;
    stream.buffered.push(pcm);
    stream.bufferedBytes += pcm.byteLength;
    if (stream.bufferedBytes >= STREAM_BATCH_BYTES) this.flushStream(stream);
  }

  private flushStream(stream: Stream): void {
    if (stream.bufferedBytes === 0 || stream.broken) return;
    if (stream.pending.size + stream.queued.length >= MAX_PENDING_BATCHES) {
      stream.broken = true;
      stream.queued = [];
      return;
    }
    const encoded = bytesToBase64(concatBytes(stream.buffered));
    stream.buffered = [];
    stream.bufferedBytes = 0;
    if (stream.id) this.pushAudio(stream, encoded);
    else stream.queued.push(encoded);
  }

  private pushAudio(stream: Stream, pcm: string): void {
    const api = this.api;
    if (!api || !stream.id) return;
    const sent = api.remote.voice.pushAudio({ streamId: stream.id, pcm }, LIVE).then(
      (result) => {
        if (!result.success) stream.broken = true;
      },
      () => {
        stream.broken = true;
      }
    );
    stream.pending.add(sent);
    void sent.then(() => stream.pending.delete(sent));
  }

  /** The live stream's final text, or null when the recording has to be uploaded instead. */
  private async closeStream(): Promise<string | null> {
    const stream = this.stream;
    const api = this.api;
    if (!stream || !api) return null;
    await stream.opening;
    if (this.stream !== stream) return null;
    this.flushStream(stream);
    // A partial upload must not produce an apparently valid, truncated command.
    await Promise.all(stream.pending);
    if (this.stream !== stream) return null;
    this.stream = null;
    if (!stream.id) return null;
    const streamId = stream.id;
    if (stream.broken) {
      void api.remote.voice.abortStream({ streamId }, LIVE).catch(() => {});
      return null;
    }
    try {
      const result = await api.remote.voice.closeStream({ streamId }, LIVE);
      // An empty live transcript is not trusted: the upload gets a second opinion.
      return result.success && result.data.text.trim() ? result.data.text : null;
    } catch {
      return null;
    }
  }

  private abortStream(): void {
    const stream = this.stream;
    this.stream = null;
    if (!stream) return;
    stream.broken = true;
    if (stream.id) {
      void this.api?.remote.voice.abortStream({ streamId: stream.id }, LIVE).catch(() => {});
    }
  }

  private onLevel(level: number, elapsedMs: number): void {
    runInAction(() => {
      if (this.capture.phase === 'idle') return;
      const scaled = meterLevel(level);
      this.level = this.level * 0.55 + scaled * 0.45;
      this.elapsedMs = elapsedMs;
      // Two chunks a bar, so the waveform spans about three seconds.
      this.waveformTick += 1;
      const last = this.levels.length - 1;
      if (this.waveformTick % 2 === 0) this.levels = [...this.levels.slice(1), scaled];
      else this.levels[last] = Math.max(this.levels[last] ?? 0, scaled);
    });
  }

  // ── Notices ────────────────────────────────────────────────────────────────

  private setNotice(kind: VoiceNotice['kind'], title: string, body: string): void {
    this.notice = { kind, title, body };
  }

  /** A command's problems show in the HUD; a dictation has no HUD, so they go to a toast. */
  private report(
    intent: CaptureIntent,
    kind: VoiceNotice['kind'],
    title: string,
    body: string
  ): void {
    if (intent === 'command') this.setNotice(kind, title, body);
    else this.app.toast(`${title}. ${body}`, 'error');
  }

  private reportHostFailure(type: string, message: string): void {
    if (type === 'unavailable') {
      this.setNotice(
        'host-unavailable',
        `Open Maestro on ${this.app.hostName}`,
        'Its window has to be open to take commands.'
      );
    } else {
      this.setNotice('failed', 'That didn’t work', message);
    }
  }

  private reportMicError(kind: MicErrorKind, intent: CaptureIntent): void {
    const typing = intent === 'command' ? ' You can still type.' : '';
    switch (kind) {
      case 'insecure':
        this.report(
          intent,
          'mic-insecure',
          'The microphone needs a secure address',
          `Browsers only allow the microphone on https pages. Open Maestro through its https address (your Tailscale or tunnel link) to talk.${typing}`
        );
        return;
      case 'denied':
        this.report(
          intent,
          'mic-denied',
          'Microphone access is off',
          `Allow the microphone for this site in your browser’s site settings, then try again.${typing}`
        );
        return;
      case 'no-device':
        this.report(
          intent,
          'mic-missing',
          'No microphone found',
          `This device has no microphone the browser can use.${typing}`
        );
        return;
      case 'busy':
        this.report(
          intent,
          'mic-busy',
          'The microphone is busy',
          `Another app is using it, perhaps a call. Close that and try again.${typing}`
        );
        return;
      case 'unsupported':
      case 'failed':
        this.report(
          intent,
          'mic-failed',
          'Couldn’t open the microphone',
          `This browser did not provide a microphone.${typing}`
        );
    }
  }

  // ── Display and speech ─────────────────────────────────────────────────────

  private onHud(hud: RemoteVoiceState): void {
    const settling = Date.now() - this.app.linkUpAt < SETTLE_MS;
    const { cursor, fresh, speak } = detectReply(this.replyCursor, hud, {
      settling,
      awaiting: this.awaitingReply,
    });
    this.replyCursor = cursor;
    // A new turn has begun (from this device, another one, or the host itself): the reply on
    // the display answers the previous turn, so it steps aside until a new one arrives.
    const turn = this.lastTurn;
    this.lastTurn = { utterance: hud.lastUtterance, phase: hud.phase };
    const began =
      turn !== null &&
      (turn.utterance !== hud.lastUtterance || (turn.phase === 'idle' && hud.phase !== 'idle'));
    if (began && !fresh) this.supersededReplyAt = hud.replyAt;
    // The host has caught up with what this device said; its wording wins from here.
    if (this.heard && hud.lastUtterance && fresh) this.heard = '';
    if (fresh || hud.pending !== null || hud.plan?.status === 'proposed' || hud.error !== null) {
      this.setAwaiting(false);
    }
    if (hud.error === null) this.dismissedHostError = null;
    if (speak) this.speakReply(speak, hud.speech);
  }

  private speakReply(text: string, mode: RemoteVoiceState['speech']): void {
    if (this.muted || this.previewing || this.capture.phase !== 'idle') return;
    if (document.visibilityState !== 'visible') return;
    this.queuedAnnouncement = null;
    this.speech.speak(text, mode);
  }

  /** "<task> needs you": local to this device, never over a recording or a reply. */
  private announce(sentence: string): void {
    if (!this.announceAttention || this.muted || this.previewing || this.isRecording) return;
    if (document.visibilityState !== 'visible') return;
    if (this.speaking) {
      this.queuedAnnouncement = sentence;
      return;
    }
    this.speech.speak(sentence, this.hud?.speech ?? 'device');
  }

  private onSpeakingChange(speaking: boolean): void {
    runInAction(() => {
      this.speaking = speaking;
    });
    if (speaking) return;
    const queued = this.queuedAnnouncement;
    this.queuedAnnouncement = null;
    if (queued) this.announce(queued);
  }

  private setAwaiting(awaiting: boolean): void {
    clearTimeout(this.awaitingTimer);
    this.awaitingReply = awaiting;
    if (!awaiting) return;
    this.awaitingTimer = setTimeout(() => {
      runInAction(() => {
        this.awaitingReply = false;
      });
    }, AWAIT_REPLY_MS);
  }

  // ── Host link ──────────────────────────────────────────────────────────────

  private attach(api: VoiceApi): void {
    if (this.api === api) return;
    this.detach();
    this.api = api;
    this.followHud(api);
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    api.remote.voice.events.subscribe(undefined, { onEvent: (event) => this.onEvent(event) }).then(
      (stop) => {
        if (cancelled) stop();
        else unsubscribe = stop;
      },
      () => {
        // Without events there are no live partials and no host speech; replies still arrive
        // through the display and are spoken with the device voice after the usual wait.
      }
    );
    this.unsubscribeEvents = () => {
      cancelled = true;
      unsubscribe?.();
    };
  }

  private onEvent(event: RemoteVoiceEvent): void {
    if (event.type !== 'partial') {
      this.speech.handleEvent(event);
      return;
    }
    if (this.stream?.id !== event.streamId) return;
    runInAction(() => {
      this.partial = event.text;
    });
  }

  private followHud(api: VoiceApi): void {
    if (this.api !== api) return;
    const store = createImmutableMobxStore<RemoteVoiceState>();
    const replica = new ReplicaState<RemoteVoiceState>(
      api.remote.voice.state.state(undefined, 'hud'),
      { store }
    );
    this.hudStore = store;
    this.hudReplica = replica;
    replica.ready.then(
      () =>
        runInAction(() => {
          if (this.hudReplica === replica) this.hudReady = true;
        }),
      () => {
        void replica.dispose().catch(() => {});
        if (this.hudReplica !== replica) return;
        setTimeout(() => this.followHud(api), HUD_RETRY_MS);
      }
    );
  }

  private detach(): void {
    this.typedTarget = null;
    if (this.isRecording) {
      // Keep recording across a network handover, but require review even if it comes back.
      this.reviewOnly = true;
      this.abortStream();
    } else {
      this.interrupt();
      this.job += 1;
    }
    if (this.responding) {
      this.setNotice(
        'offline',
        'Answer not confirmed',
        'Check the current request. No answer will be replayed.'
      );
      this.responding = false;
    }
    this.speech.stop();
    this.attention.clear();
    this.unsubscribeEvents?.();
    this.unsubscribeEvents = null;
    const replica = this.hudReplica;
    this.hudReplica = null;
    this.hudStore = null;
    this.hudReady = false;
    void replica?.dispose().catch(() => {});
    this.api = null;
    this.stage = 'idle';
    this.replyCursor = null;
    this.lastTurn = null;
    this.supersededReplyAt = null;
    this.heard = '';
    this.partial = '';
    this.endDictation();
    this.queuedAnnouncement = null;
    this.setAwaiting(false);
  }
}
