import { makeAutoObservable, observable, runInAction } from 'mobx';
import { base64ToBytes, bytesToBase64, wavFromPcm } from '../lib/audio-codec';
import { randomUuid } from '../lib/uuid';
import type { AppStore } from './app-store';

/** null is the conductor. Dictations never share its send path or another composer's draft. */
type Destination = string | null;

export type VoiceNote = {
  id: string;
  parts: number;
  durationMs: number;
  /** A saved answer can be listened to, but must never answer a later prompt. */
  answerOnly?: boolean;
  text?: string;
  revision?: string;
  operation?: { operationId: string; bootId: string };
  delivery?: 'failed' | 'uncertain' | 'unverifiable';
  error?: string;
};

type SavedDraft = {
  note?: VoiceNote;
  typed?: string;
  typedId?: string;
  typedAnswer?: boolean;
  open?: boolean;
};
type LocalStore = Pick<AppStore, 'deviceKey' | 'readLocal' | 'saveLocal' | 'removeLocal'>;

function draftKey(destination: Destination): string {
  return destination === null ? 'voice' : `voice:dictation:${destination}`;
}

function segmentKey(id: string, index: number): string {
  return `voice:pcm:${id}:${index}`;
}

/**
 * Only the small index changes as a recording grows. Each segment is written once to the
 * paired device's encrypted store; same-key writes and removes are ordered there. An index
 * recovered mid-recording or mid-send is always for review, never a queue of work to run.
 */
export class VoiceDrafts {
  typed = '';
  typedId = '';
  typedAnswer = false;
  open = false;
  storageFailed = false;
  readonly notes = observable.map<Destination, VoiceNote | null>(undefined, { deep: false });
  private readonly segments = new Map<string, Uint8Array>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly dirty = new Set<Destination>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private channel: BroadcastChannel | null = null;
  private device: string | null = null;

  constructor(private readonly app: LocalStore) {
    makeAutoObservable<
      VoiceDrafts,
      'app' | 'segments' | 'pending' | 'dirty' | 'timer' | 'channel' | 'device'
    >(this, {
      app: false,
      notes: false,
      segments: false,
      pending: false,
      dirty: false,
      timer: false,
      channel: false,
      device: false,
    });
  }

  connect(device: string | null): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.dirty.clear();
    this.segments.clear();
    this.pending.clear();
    this.notes.clear();
    this.open = false;
    this.typed = '';
    this.typedId = '';
    this.typedAnswer = false;
    this.storageFailed = false;
    this.channel?.close();
    this.channel = null;
    this.device = device;
    if (!device) return;
    if (typeof BroadcastChannel === 'function') {
      const channel = new BroadcastChannel('maestro.voice.discard');
      this.channel = channel;
      channel.onmessage = ({ data }) => {
        if (channel !== this.channel) return;
        for (const [key, note] of this.notes) {
          if (note && note.id === data) this.forget(key, note, false);
        }
      };
    }
    void this.load(null);
  }

  async load(key: Destination): Promise<void> {
    const device = this.device;
    if (!device || this.notes.has(key)) return;
    const saved = await this.app.readLocal<SavedDraft>(draftKey(key));
    runInAction(() => {
      if (device !== this.device || this.notes.has(key)) return;
      this.notes.set(key, saved?.note ?? null);
      if (key === null) {
        this.typed = saved?.typed ?? '';
        this.typedId = saved?.typedId ?? '';
        this.typedAnswer = saved?.typedAnswer ?? false;
        this.open ||= saved?.open ?? false;
      }
    });
  }

  setTyped(text: string, answering: boolean): void {
    if (!this.typed.trim() || !text.trim()) this.typedAnswer = answering && !!text.trim();
    this.typed = text;
    this.typedId = text ? randomUuid() : '';
    this.schedule(null);
  }

  setOpen(open: boolean): void {
    this.open = open;
    this.schedule(null);
  }

  edit(key: Destination, text: string): void {
    const note = this.notes.get(key);
    if (
      !note ||
      note.answerOnly ||
      note.delivery === 'uncertain' ||
      note.delivery === 'unverifiable'
    ) {
      return;
    }
    this.notes.set(key, {
      ...note,
      text,
      revision: randomUuid(),
      operation: undefined,
      delivery: undefined,
      error: undefined,
    });
    this.schedule(key);
  }

  private schedule(key: Destination): void {
    this.dirty.add(key);
    this.timer ??= setTimeout(() => this.flush(), 80);
  }

  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const key of this.dirty) void this.save(key);
  }

  put(key: Destination, note: VoiceNote): Promise<void> {
    this.notes.set(key, note);
    return this.save(key);
  }

  private async save(key: Destination): Promise<void> {
    this.dirty.delete(key);
    const note = this.notes.get(key);
    if (note === undefined) return;
    // Never commit an index that needs a still-uncommitted tail to recover after a reload.
    const pending = note && this.pending.get(note.id);
    if (pending) await pending;
    if (!this.device || this.device !== this.app.deviceKey || this.notes.get(key) !== note) return;
    const saved: SavedDraft = { note: note ?? undefined };
    if (key === null) {
      saved.typed = this.typed;
      saved.typedId = this.typedId;
      saved.typedAnswer = this.typedAnswer;
      saved.open = this.open;
    }
    const name = draftKey(key);
    return this.track(
      note || saved.typed || saved.open
        ? this.app.saveLocal(name, saved)
        : this.app.removeLocal(name)
    );
  }

  private async track(write: Promise<void>): Promise<void> {
    const device = this.device;
    try {
      await write;
    } catch {
      runInAction(() => {
        if (device === this.device) this.storageFailed = true;
      });
    }
  }

  append(key: Destination, pcm: Uint8Array, durationMs: number, answerOnly: boolean): void {
    if (!this.device || this.device !== this.app.deviceKey) return;
    const previous = this.notes.get(key);
    const id = previous?.id ?? randomUuid();
    const index = previous?.parts ?? 0;
    const name = segmentKey(id, index);
    this.segments.set(name, pcm);
    const write = this.track(
      this.app.saveLocal(name, bytesToBase64(pcm)).then(() => {
        this.segments.delete(name);
      })
    );
    const prior = this.pending.get(id);
    const committed = prior ? Promise.all([prior, write]).then(() => undefined) : write;
    this.pending.set(id, committed);
    void committed.then(() => {
      if (this.pending.get(id) === committed) this.pending.delete(id);
    });
    void this.put(key, { id, durationMs, parts: index + 1, answerOnly });
  }

  /** A missing segment must not turn a command into a different, shorter command. */
  async wav(key: Destination, note: VoiceNote): Promise<Uint8Array<ArrayBuffer> | null> {
    const parts: Uint8Array[] = [];
    for (let index = 0; index < note.parts; index++) {
      const name = segmentKey(note.id, index);
      let part = this.segments.get(name);
      if (!part) {
        const encoded = await this.app.readLocal<string>(name);
        if (!encoded || this.notes.get(key)?.id !== note.id) return null;
        part = base64ToBytes(encoded);
      }
      parts.push(part);
    }
    return wavFromPcm(parts);
  }

  discard(key: Destination): void {
    const note = this.notes.get(key);
    if (!note) return;
    this.forget(key, note, true);
    this.channel?.postMessage(note.id);
  }

  private forget(key: Destination, note: VoiceNote, remove: boolean): void {
    this.notes.set(key, null);
    if (remove) void this.save(key);
    for (let index = 0; index < note.parts; index++) {
      const name = segmentKey(note.id, index);
      this.segments.delete(name);
      if (remove && this.device === this.app.deviceKey) void this.track(this.app.removeLocal(name));
    }
  }
}
