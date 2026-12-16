import type { Unsubscribe } from '@emdash/shared';
import { systemClock, type Clock, type TimerHandle } from '@emdash/shared/scheduling';
import type { WireMessage } from '../protocol';

export type SocketOutput = {
  send(bytes: Uint8Array): unknown;
  readonly bufferedAmount?: number;
  onDrain?(cb: () => void): Unsubscribe;
  close(): void;
};

type Frame = {
  bytes: Uint8Array;
  interactive: boolean;
  requestId?: string;
  topic?: string;
  next?: Frame;
};

const MIN_WINDOW = 8 * 1024;
const MAX_WINDOW = 128 * 1024;
const MAX_PENDING_BYTES = 32 * 1024 * 1024;
const MAX_PENDING_FRAMES = 4096;
const STALL_MS = 10_000;
const POLL_MS = 8;
const MAX_INTERACTIVE_BURST = 16;

/**
 * Schedules already-encoded whole messages on one physical socket. Never keep a
 * caller's mutable message, split a frame, or carry a queue over to a new peer.
 * Only a topic's head is eligible: an echo cannot jump its own snapshot, earlier
 * output, gap or error. Requests (including cancellation) and blob frames each
 * stay FIFO. A periodic bulk turn prevents sustained typing from starving them.
 */
export class WireSocketWriter {
  private readonly interactive = new Set<Frame>();
  private readonly bulk = new Set<Frame>();
  private readonly tails = new Map<string, Frame>();
  private readonly unsent = new Map<string, Frame>();
  private readonly offDrain?: Unsubscribe;
  private pendingBytes = 0;
  private pendingFrames = 0;
  private burst = 0;
  private window = 32 * 1024;
  private written = 0;
  private windowStart = 0;
  private blockedAt: number | undefined;
  private waitingForDrain = false;
  private wake?: TimerHandle;
  private disposed = false;

  constructor(
    private readonly output: SocketOutput,
    private readonly clock: Clock = systemClock,
    private readonly close: () => void = () => output.close()
  ) {
    this.offDrain = output.onDrain?.(() => {
      if (!this.waitingForDrain) return;
      this.waitingForDrain = false;
      this.wake?.dispose();
      this.resume();
    });
  }

  post(message: WireMessage, bytes: Uint8Array, orderedTopic?: string): void {
    if (this.disposed) throw new Error('WebSocket is closed');
    if (message.kind === 'cancel') {
      const request = this.unsent.get(message.id);
      if (request) {
        // A deadline or abort won before the socket accepted the request. Do
        // not execute the command just to deliver its cancellation afterwards.
        this.unsent.delete(message.id);
        this.interactive.delete(request);
        this.pendingFrames--;
        this.pendingBytes -= request.bytes.byteLength;
        if (!this.pendingFrames) {
          this.wake?.dispose();
          this.wake = undefined;
          this.blockedAt = undefined;
          this.burst = 0;
        }
        return;
      }
    }
    const now = this.clock.now();
    if (this.pendingFrames === 0 && !this.pressured()) {
      if (now - this.windowStart >= POLL_MS) {
        this.windowStart = now;
        this.written = 0;
      }
      if (this.written < this.window) {
        this.write(bytes);
        return;
      }
    }
    if (
      this.pendingFrames >= MAX_PENDING_FRAMES ||
      this.pendingBytes + bytes.byteLength > MAX_PENDING_BYTES
    ) {
      this.disconnect();
      throw new Error('WebSocket send queue exceeded its limit');
    }
    const topic =
      message.kind === 'update' || message.kind === 'topic-gap' || message.kind === 'topic-error'
        ? message.topic
        : orderedTopic;
    const frame: Frame = { bytes, topic, interactive: isInteractive(message, bytes.byteLength) };
    if (message.kind === 'call' || message.kind === 'snapshot' || message.kind === 'attach') {
      frame.requestId = message.id;
      this.unsent.set(message.id, frame);
    }
    const tail = topic === undefined ? undefined : this.tails.get(topic);
    if (tail) tail.next = frame;
    else (frame.interactive ? this.interactive : this.bulk).add(frame);
    if (topic !== undefined) this.tails.set(topic, frame);
    this.pendingBytes += bytes.byteLength;
    this.pendingFrames++;
    if (!this.wake) this.schedule(now);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.offDrain?.();
    this.wake?.dispose();
    this.interactive.clear();
    this.bulk.clear();
    this.tails.clear();
    this.unsent.clear();
    this.pendingFrames = 0;
    this.pendingBytes = 0;
  }

  private pressured(): boolean {
    return this.waitingForDrain || (this.output.bufferedAmount ?? 0) >= this.window;
  }

  private write(bytes: Uint8Array): void {
    try {
      this.waitingForDrain = this.output.send(bytes) === false;
      this.written += bytes.byteLength;
    } catch (error) {
      this.disconnect();
      throw error;
    }
  }

  private schedule(now: number): void {
    // Node signals drain; a WHATWG socket only exposes bufferedAmount. Even
    // sockets reporting zero get a turn boundary between large bursts.
    const blocked = this.pressured();
    if (blocked) this.blockedAt ??= now;
    const delay = this.waitingForDrain && this.offDrain ? STALL_MS : blocked ? POLL_MS : 0;
    this.wake = this.clock.schedule(delay, () => this.resume(), { unref: true });
  }

  private resume(): void {
    this.wake = undefined;
    if (this.disposed || !this.pendingFrames) return;
    // Some adapters report pressure but cannot notify drain. Probe again
    // after a poll, still respecting any native buffered bytes.
    if (!this.offDrain) this.waitingForDrain = false;
    const now = this.clock.now();
    const wait = this.blockedAt === undefined ? 0 : now - this.blockedAt;
    if (wait >= STALL_MS) {
      this.disconnect();
      return;
    }
    if (this.pressured()) {
      this.schedule(now);
      return;
    }
    // Slow drains shrink the native backlog; a healthy link earns larger bursts.
    this.window =
      wait > POLL_MS
        ? Math.max(MIN_WINDOW, this.window / 2)
        : Math.min(MAX_WINDOW, this.window + MIN_WINDOW);
    this.blockedAt = undefined;
    this.windowStart = now;
    this.written = 0;
    while (this.pendingFrames && this.written < this.window && !this.pressured()) {
      const urgent =
        this.interactive.size > 0 && (this.bulk.size === 0 || this.burst < MAX_INTERACTIVE_BURST);
      const queue = urgent ? this.interactive : this.bulk;
      const frame = queue.values().next().value!;
      queue.delete(frame);
      this.burst = urgent ? this.burst + 1 : 0;
      this.pendingFrames--;
      this.pendingBytes -= frame.bytes.byteLength;
      if (frame.requestId !== undefined) this.unsent.delete(frame.requestId);
      if (frame.next) (frame.next.interactive ? this.interactive : this.bulk).add(frame.next);
      else if (frame.topic !== undefined) this.tails.delete(frame.topic);
      try {
        this.write(frame.bytes);
      } catch {
        // write closed this physical socket; there is no synchronous caller here.
        return;
      }
    }
    if (this.pendingFrames) this.schedule(now);
    else this.burst = 0;
  }

  private disconnect(): void {
    this.dispose();
    this.close();
  }
}

function isInteractive(message: WireMessage, bytes: number): boolean {
  switch (message.kind) {
    case 'call':
    case 'cancel':
    case 'attach':
    case 'detach':
    case 'snapshot':
    case 'topic-gap':
    case 'topic-error':
      return true;
    case 'result':
      return bytes <= 16 * 1024;
    case 'update': {
      const delta = message.update.delta;
      return (
        bytes <= MIN_WINDOW &&
        typeof delta === 'object' &&
        delta !== null &&
        ('chunk' in delta || 'event' in delta)
      );
    }
    default:
      return false;
  }
}
