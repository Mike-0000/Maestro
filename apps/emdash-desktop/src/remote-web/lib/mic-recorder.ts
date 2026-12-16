import { concatBytes, createDownsampler, pcm16Bytes, rms, STT_SAMPLE_RATE } from './audio-codec';

/** Posts mono samples to the page in batches of about 40 ms. */
const WORKLET_SOURCE = `
class MaestroCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = [];
    this.size = 0;
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) {
      this.buffer.push(new Float32Array(channel));
      this.size += channel.length;
      if (this.size >= 2048) {
        const out = new Float32Array(this.size);
        let offset = 0;
        for (const chunk of this.buffer) { out.set(chunk, offset); offset += chunk.length; }
        this.port.postMessage(out, [out.buffer]);
        this.buffer = [];
        this.size = 0;
      }
    }
    return true;
  }
}
registerProcessor('maestro-capture', MaestroCaptureProcessor);
`;

/**
 * - `insecure`: the page is on plain http, where browsers do not expose the microphone at all.
 * - `unsupported`: this browser has no microphone API.
 * - `denied`: the person, or the system, refused access.
 * - `no-device`: there is no microphone.
 * - `busy`: another app holds the microphone.
 */
export type MicErrorKind = 'insecure' | 'unsupported' | 'denied' | 'no-device' | 'busy' | 'failed';

export class MicError extends Error {
  constructor(readonly kind: MicErrorKind) {
    super(`Microphone unavailable: ${kind}`);
    this.name = 'MicError';
  }
}

export type MicRecorderEvents = {
  /** RMS level (0..1) of each captured chunk and the time recorded so far. */
  onLevel(level: number, elapsedMs: number): void;
  /** Each chunk as 16 kHz PCM16 bytes, for live transcription. */
  onPcm(pcm: Uint8Array<ArrayBuffer>): void;
  /** Disjoint PCM16 segments, including the tail when stop() is called. */
  onSegment(pcm: Uint8Array<ArrayBuffer>, elapsedMs: number): void;
  onInterrupted(): void;
};

type Graph = {
  stream: MediaStream;
  source: MediaStreamAudioSourceNode;
  tap: Tap;
  sink: GainNode;
  listeners: AbortController;
};

type Tap = { node: AudioNode; detach(): void };

function classify(error: unknown): MicErrorKind {
  const name = error instanceof DOMException ? error.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'denied';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'no-device';
  if (name === 'NotReadableError' || name === 'AbortError') return 'busy';
  return 'failed';
}

/** Why the microphone cannot even be asked for, or null when it can. */
export function micBlocker(): MicErrorKind | null {
  if (typeof navigator.mediaDevices?.getUserMedia === 'function') return null;
  return window.isSecureContext ? 'unsupported' : 'insecure';
}

/**
 * Records one utterance at a time. The microphone is held only while recording: `stop` and
 * `cancel` release it at once, so the phone's recording indicator goes out between utterances.
 */
export class MicRecorder {
  private graph: Graph | null = null;
  private chunks: Uint8Array[] = [];
  private segmentSamples = 0;
  private opening: MediaStream | null = null;
  private samples = 0;
  private peak = 0;
  /** Bumped by every open and release, so a slow `open` can tell it has been superseded. */
  private generation = 0;
  private readonly workletReady = new WeakMap<AudioContext, Promise<void>>();

  constructor(
    private readonly audio: () => AudioContext,
    private readonly events: MicRecorderEvents
  ) {}

  get isOpen(): boolean {
    return this.graph !== null;
  }

  /** Opens the microphone and starts recording. Throws a {@link MicError}. */
  async open(): Promise<void> {
    this.release();
    const generation = this.generation;
    const blocker = micBlocker();
    if (blocker) throw new MicError(blocker);

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (error) {
      throw new MicError(classify(error));
    }
    const abandon = (): void => {
      for (const track of stream.getTracks()) track.stop();
    };
    if (generation !== this.generation) {
      abandon();
      return;
    }

    this.opening = stream;
    try {
      const context = this.audio();
      if (context.state !== 'running') await context.resume();
      if (generation !== this.generation) return;
      const downsampleChunk = createDownsampler(context.sampleRate, STT_SAMPLE_RATE);
      const onChunk = (chunk: Float32Array): void => {
        if (generation !== this.generation) return;
        const resampled = downsampleChunk(chunk);
        if (resampled.length === 0) return;
        const level = rms(resampled);
        const pcm = pcm16Bytes(resampled);
        this.chunks.push(pcm);
        this.samples += resampled.length;
        this.segmentSamples += resampled.length;
        this.peak = Math.max(this.peak, level);
        this.events.onPcm(pcm);
        // Save the first quarter second promptly; after that, write just once a second.
        const first = this.samples === this.segmentSamples;
        if (this.segmentSamples >= STT_SAMPLE_RATE / (first ? 4 : 1)) this.flushSegment();
        this.events.onLevel(level, (this.samples / STT_SAMPLE_RATE) * 1000);
      };
      const tap = await this.createTap(context, onChunk);
      if (generation !== this.generation) {
        tap.detach();
        return;
      }
      const source = context.createMediaStreamSource(stream);
      // Safari only runs nodes that lead to the destination, so the tap drains into a muted gain.
      const sink = context.createGain();
      sink.gain.value = 0;
      source.connect(tap.node);
      tap.node.connect(sink);
      sink.connect(context.destination);
      const listeners = new AbortController();
      const { signal } = listeners;
      this.graph = { stream, source, tap, sink, listeners };
      const interrupted = (): void => this.events.onInterrupted();
      const tracks = stream.getAudioTracks();
      for (const track of tracks) {
        track.addEventListener('ended', interrupted, { signal });
        track.addEventListener('mute', interrupted, { signal });
      }
      const check = (): void => {
        if (context.state !== 'running' || tracks.some((track) => track.readyState === 'ended')) {
          interrupted();
        }
      };
      context.addEventListener('statechange', check, { signal });
      check();
    } catch {
      abandon();
      throw new MicError('failed');
    } finally {
      if (this.opening === stream) this.opening = null;
    }
  }

  private flushSegment(): void {
    if (!this.segmentSamples) return;
    const pcm = concatBytes(this.chunks);
    this.chunks = [];
    this.segmentSamples = 0;
    this.events.onSegment(pcm, Math.round((this.samples / STT_SAMPLE_RATE) * 1000));
  }

  /** Ends the recording. The last segment reaches the journal before the mic closes. */
  stop(): { durationMs: number; peak: number } {
    this.flushSegment();
    const durationMs = Math.round((this.samples / STT_SAMPLE_RATE) * 1000);
    const peak = this.peak;
    this.release();
    return { durationMs, peak };
  }

  /** Drops the recording and releases the microphone. */
  cancel(): void {
    this.release();
  }

  private async createTap(
    context: AudioContext,
    onChunk: (chunk: Float32Array) => void
  ): Promise<Tap> {
    if (typeof AudioWorkletNode === 'function') {
      try {
        let ready = this.workletReady.get(context);
        if (!ready) {
          const url = URL.createObjectURL(
            new Blob([WORKLET_SOURCE], { type: 'application/javascript' })
          );
          ready = context.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
          this.workletReady.set(context, ready);
        }
        await ready;
        const node = new AudioWorkletNode(context, 'maestro-capture', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
          channelCountMode: 'explicit',
        });
        node.port.onmessage = (event: MessageEvent<Float32Array>) => onChunk(event.data);
        return {
          node,
          detach: () => {
            node.port.onmessage = null;
          },
        };
      } catch {
        this.workletReady.delete(context);
      }
    }
    // Older WebViews: the deprecated main-thread processor still captures correctly.
    const processor = context.createScriptProcessor(2048, 1, 1);
    processor.onaudioprocess = (event) => {
      onChunk(new Float32Array(event.inputBuffer.getChannelData(0)));
    };
    return {
      node: processor,
      detach: () => {
        processor.onaudioprocess = null;
      },
    };
  }

  private release(): void {
    this.generation += 1;
    const graph = this.graph;
    this.graph = null;
    this.chunks = [];
    this.segmentSamples = 0;
    this.samples = 0;
    this.peak = 0;
    if (this.opening) {
      for (const track of this.opening.getTracks()) track.stop();
      this.opening = null;
    }
    if (!graph) return;
    graph.listeners.abort();
    graph.tap.detach();
    graph.source.disconnect();
    graph.tap.node.disconnect();
    graph.sink.disconnect();
    for (const track of graph.stream.getTracks()) track.stop();
  }
}
