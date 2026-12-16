import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { TuiInputGuard } from '@emdash/core/runtimes/tui-agents/api';
import type {
  RemoteControlError,
  RemoteDeviceWireContract,
  RemoteSubmitPromptInput,
} from '@emdash/core/services/remote-control/api';
import { err, ok, type Result } from '@emdash/shared';
import type { ContractImpl } from '@emdash/wire/rpc';

const RECEIPT_LIMIT = 512;
const IN_FLIGHT_LIMIT = 16;
const QUEUE_LIMIT = 128;
const QUEUE_CHARS = 2_000_000;
const SUBMIT_DELAY_MS = 80;
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

interface Operation {
  bootId?: string;
  operationId?: string;
}

type Outcome<T = void> = Result<T, RemoteControlError>;
type Receipt = { digest: string; result: Promise<Outcome<unknown>> };

function uncertain(message: string): Outcome<never> {
  return err({ type: 'uncertain', message });
}

function refused(message: string): Outcome<never> {
  return err({ type: 'failed', message });
}

/**
 * One ledger per authenticated pairing, not per socket. The boot id fences a lost ledger. A
 * fixed-size Bloom filter remembers evicted ids until then: a false positive asks for review,
 * never another execution. Neither prompts nor transcripts are kept in completed receipts.
 */
class Receipts {
  private readonly running = new Map<string, Receipt>();
  private readonly completed = new Map<string, Receipt>();
  private expired?: Uint8Array;

  constructor(private readonly bootId: string) {}

  run<T>(
    verb: 'start' | 'prompt' | 'say',
    input: Operation,
    execute: () => Outcome<T> | Promise<Outcome<T>>
  ): Promise<Outcome<T>> {
    if (!input.operationId && !input.bootId) return this.execute(execute);
    if (input.bootId !== this.bootId || !input.operationId) {
      return Promise.resolve(
        uncertain('The host restarted. Check the outcome before sending again.')
      );
    }
    const id = input.operationId.toLowerCase();
    // Wire parses fields in schema order. Include the verb to reject cross-method id reuse.
    const digest = createHash('sha256').update(verb).update(JSON.stringify(input)).digest('hex');
    const prior = this.running.get(id) ?? this.completed.get(id);
    if (prior) {
      // The same verb and validated input have the same result type.
      if (prior.digest === digest) return prior.result as Promise<Outcome<T>>;
      return Promise.resolve(
        uncertain('This delivery id was already used for a different action.')
      );
    }
    if (this.expired && this.expiredId(id, false)) {
      return Promise.resolve(
        uncertain('This receipt expired. Check the outcome before resending.')
      );
    }
    if (this.running.size >= IN_FLIGHT_LIMIT) {
      return Promise.resolve(refused('Too many sends are in progress. Try again shortly.'));
    }
    // Start synchronously so a later raw key cannot pass a prompt on the same Wire turn.
    const result = this.execute(execute);
    const receipt = { digest, result };
    this.running.set(id, receipt);
    void result.then(() => {
      this.running.delete(id);
      this.completed.set(id, receipt);
      if (this.completed.size <= RECEIPT_LIMIT) return;
      const oldest = this.completed.keys().next().value!;
      this.completed.delete(oldest);
      this.expiredId(oldest, true);
    });
    return result;
  }

  private async execute<T>(work: () => Outcome<T> | Promise<Outcome<T>>): Promise<Outcome<T>> {
    try {
      return await work();
    } catch {
      // A broken downstream link can lose the reply after delivery. Don't cache an exception
      // (it may include user input), and never give the device permission to blindly resend.
      return uncertain('Delivery could not be confirmed. Check the host before sending again.');
    }
  }

  private expiredId(id: string, insert: boolean): boolean {
    const bits = (this.expired ??= new Uint8Array(1 << 17));
    const hash = createHash('sha256').update(id).digest();
    for (let offset = 0; offset < hash.length; offset += 4) {
      const position = hash.readUInt32LE(offset) & 0xfffff;
      const index = position >>> 3;
      const mask = 1 << (position & 7);
      if (insert) bits[index] = bits[index]! | mask;
      else if (!(bits[index]! & mask)) return false;
    }
    return true;
  }
}

export type TerminalWrite = {
  conversationId: string;
  data: string;
  guard?: TuiInputGuard;
};

/** Accept exactly one paste, not a sequence of terminal commands or a nested paste. */
function safePaste(data: string): boolean {
  const bracketed = data.startsWith(PASTE_START) && data.endsWith(PASTE_END);
  const body = bracketed ? data.slice(PASTE_START.length, -PASTE_END.length) : data;
  if (!body.trim()) return false;
  for (let i = 0; i < body.length; i++) {
    const code = body.charCodeAt(i);
    if (code === 13 && bracketed) continue;
    if (code < 32 || (code >= 127 && code <= 159)) return false;
  }
  return true;
}

type Queue = { tail: Promise<Outcome>; count: number; chars: number; blocked: boolean };

/** One input lane per conversation across all paired devices. Ordinary keys never hit the DB. */
export function createRemoteDelivery(options: {
  bootId: string;
  remote: ContractImpl<RemoteDeviceWireContract['remote']>;
  write(input: TerminalWrite): Promise<Outcome>;
  canWrite(conversationId: string, sessionStartedAt: number, prompt: boolean): boolean;
}): (authorized: () => boolean) => ContractImpl<RemoteDeviceWireContract['remote']> {
  const { remote, write, canWrite } = options;
  const queues = new Map<string, Queue>();

  function ordered(
    { conversationId, data }: TerminalWrite,
    work: () => Promise<Outcome>
  ): Promise<Outcome> {
    const queue = queues.get(conversationId);
    if (queue && (queue.count >= QUEUE_LIMIT || queue.chars + data.length > QUEUE_CHARS)) {
      return Promise.resolve(refused('The terminal input queue is full.'));
    }
    // A failed paste may still be sitting in the terminal. Fence the entire waiting lane,
    // not just its next item: even the last queued Enter could otherwise submit stale text.
    const deliver = async (): Promise<Outcome> => {
      if (queue?.blocked) return refused('Check the previous input in the terminal first.');
      try {
        return await work();
      } catch {
        return uncertain('The terminal did not confirm input. Check it before resending.');
      }
    };
    const result = queue ? queue.tail.then(deliver) : deliver();
    const lane = queue ?? { tail: result, count: 0, chars: 0, blocked: false };
    lane.tail = result;
    lane.count++;
    lane.chars += data.length;
    if (!queue) queues.set(conversationId, lane);
    void result.then((outcome) => {
      if (!outcome.success && outcome.error.type === 'uncertain') lane.blocked = true;
      lane.chars -= data.length;
      if (--lane.count === 0) queues.delete(conversationId);
    });
    return result;
  }

  async function submit(
    input: RemoteSubmitPromptInput,
    authorized: () => boolean
  ): Promise<Outcome> {
    const { conversationId, data, sessionStartedAt } = input;
    if (!authorized() || !canWrite(conversationId, sessionStartedAt, true)) {
      return refused('The session changed or needs your attention. Check the terminal first.');
    }
    const guard = { promptId: randomUUID(), sessionStartedAt };
    const pasted = await write({ conversationId, data, guard });
    if (!pasted.success) return pasted;
    await delay(SUBMIT_DELAY_MS);
    if (authorized() && canWrite(conversationId, sessionStartedAt, true)) {
      const entered = await write({ conversationId, data: '\r', guard });
      if (entered.success) return ok<void>();
    }
    return uncertain('Pasted, but Enter was not confirmed. Check the terminal before resending.');
  }

  return (authorized) => {
    const receipts = new Receipts(options.bootId);
    // Bound raw input across lanes too: a burst targeting many different conversations should
    // not retain a full per-lane allowance for every one of them.
    let pendingKeys = 0;
    let pendingChars = 0;
    const { startAgent, voice } = remote;
    const say = voice?.say;
    return {
      ...remote,
      ping: () => undefined,
      startAgent:
        startAgent &&
        ((input, meta) => receipts.run('start', input, () => startAgent(input, meta))),
      voice: {
        ...voice,
        say: say && ((input, meta) => receipts.run('say', input, () => say(input, meta))),
      },
      sendInput: async (input, { signal }) => {
        const { conversationId, data, bootId, sessionStartedAt } = input;
        if (pendingKeys >= QUEUE_LIMIT || pendingChars + data.length > QUEUE_CHARS) {
          return refused('The terminal input queue is full.');
        }
        pendingKeys++;
        pendingChars += data.length;
        try {
          return await ordered(input, async () => {
            if (signal?.aborted || !authorized()) return refused('The connection closed.');
            if (!bootId && sessionStartedAt === undefined) return write(input);
            if (
              bootId !== options.bootId ||
              sessionStartedAt === undefined ||
              !canWrite(conversationId, sessionStartedAt, false)
            ) {
              return refused('The terminal session changed. Open it again before typing.');
            }
            return write({ conversationId, data, guard: { sessionStartedAt } });
          });
        } finally {
          pendingKeys--;
          pendingChars -= data.length;
        }
      },
      submitPrompt: (input) =>
        receipts.run('prompt', input, () => {
          if (!safePaste(input.data)) return refused('Only a single plain-text paste can be sent.');
          return ordered(input, () => submit(input, authorized));
        }),
    };
  };
}
