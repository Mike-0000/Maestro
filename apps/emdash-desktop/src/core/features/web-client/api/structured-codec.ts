// A structured-clone-compatible codec for the web client's owner link. The desktop Wire contract
// was written for Electron's MessagePort, which structured-clones every message, so values such
// as `undefined`, `Uint8Array`, `Date`, `Map` and errors cross it unchanged. A Maestro client
// carries that over the network with `v8.serialize`; a browser has no V8 serializer, so this
// codec does the same job with JSON plus a binary tail that holds every typed array's bytes.
//
// One encoded message is:
//
//   u32 (big-endian) length of the JSON text | UTF-8 JSON text | concatenated binary chunks
//
// Values JSON cannot express are written as tagged objects `{ "~w": <tag>, ... }`. A plain object
// that happens to own a `~w` key is itself wrapped (`{ "~w": "o", v: [...entries] }`), so a tag
// can never be forged by data. Cycles and shared references are not supported: Wire messages are
// trees, and a cycle fails the encode the way an unclonable value fails a structured clone.

const TAG = '~w';
const HEADER_BYTES = 4;

type Tagged = { [TAG]: string; [key: string]: unknown };

/** Typed-array constructors by name, as far as this runtime knows them. */
const TYPED_ARRAYS: Record<string, (buffer: ArrayBuffer) => ArrayBufferView> = {
  Uint8Array: (buffer) => new Uint8Array(buffer),
  Uint8ClampedArray: (buffer) => new Uint8ClampedArray(buffer),
  Int8Array: (buffer) => new Int8Array(buffer),
  Uint16Array: (buffer) => new Uint16Array(buffer),
  Int16Array: (buffer) => new Int16Array(buffer),
  Uint32Array: (buffer) => new Uint32Array(buffer),
  Int32Array: (buffer) => new Int32Array(buffer),
  Float32Array: (buffer) => new Float32Array(buffer),
  Float64Array: (buffer) => new Float64Array(buffer),
  BigInt64Array: (buffer) => new BigInt64Array(buffer),
  BigUint64Array: (buffer) => new BigUint64Array(buffer),
};

/** Thrown for a value a structured clone would refuse; transports name it `DataCloneError`. */
export class StructuredCodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DataCloneError';
  }
}

/** Encodes one value the way a structured clone would carry it. */
export function encodeStructured(value: unknown): Uint8Array<ArrayBuffer> {
  const chunks: Uint8Array[] = [];
  let binaryLength = 0;
  const ancestors = new Set<object>();

  const addBinary = (bytes: Uint8Array): { o: number; l: number } => {
    const at = binaryLength;
    chunks.push(bytes);
    binaryLength += bytes.byteLength;
    return { o: at, l: bytes.byteLength };
  };

  const encode = (input: unknown, path: string): unknown => {
    switch (typeof input) {
      case 'string':
      case 'boolean':
        return input;
      case 'number':
        if (Number.isFinite(input)) return Object.is(input, -0) ? { [TAG]: 'n', v: '-0' } : input;
        return { [TAG]: 'n', v: String(input) };
      case 'undefined':
        return { [TAG]: 'u' };
      case 'bigint':
        return { [TAG]: 'b', v: input.toString() };
      case 'function':
      case 'symbol':
        throw new StructuredCodecError(`'${path}' is a ${typeof input} and cannot be cloned`);
    }
    if (input === null) return null;
    const object = input as object;
    if (ancestors.has(object)) {
      throw new StructuredCodecError(`'${path}' is a circular reference`);
    }
    ancestors.add(object);
    try {
      return encodeObject(object, path);
    } finally {
      ancestors.delete(object);
    }
  };

  const encodeObject = (object: object, path: string): unknown => {
    if (Array.isArray(object)) {
      const out: unknown[] = Array.from({ length: object.length });
      for (let index = 0; index < object.length; index += 1) {
        out[index] = encode(object[index], `${path}[${index}]`);
      }
      return out;
    }
    if (ArrayBuffer.isView(object)) {
      const bytes = new Uint8Array(object.buffer, object.byteOffset, object.byteLength);
      const kind = object instanceof DataView ? 'DataView' : object.constructor.name;
      if (kind !== 'DataView' && !(kind in TYPED_ARRAYS) && kind !== 'Buffer') {
        throw new StructuredCodecError(`'${path}' is a ${kind}, which cannot be cloned`);
      }
      // A Node Buffer arrives as a plain Uint8Array, as after a structured clone.
      return { [TAG]: 'v', k: kind === 'Buffer' ? 'Uint8Array' : kind, ...addBinary(bytes) };
    }
    if (object instanceof ArrayBuffer) {
      return { [TAG]: 'a', ...addBinary(new Uint8Array(object)) };
    }
    if (object instanceof Date) return { [TAG]: 'd', v: String(object.getTime()) };
    if (object instanceof RegExp) return { [TAG]: 'r', s: object.source, f: object.flags };
    if (object instanceof Map) {
      const entries: unknown[] = [];
      let index = 0;
      for (const [key, entry] of object) {
        entries.push([encode(key, `${path}.<key:${index}>`), encode(entry, `${path}.<${index}>`)]);
        index += 1;
      }
      return { [TAG]: 'm', v: entries };
    }
    if (object instanceof Set) {
      const entries: unknown[] = [];
      let index = 0;
      for (const entry of object) {
        entries.push(encode(entry, `${path}.<${index}>`));
        index += 1;
      }
      return { [TAG]: 's', v: entries };
    }
    if (object instanceof Error) {
      const encoded: Tagged = {
        [TAG]: 'e',
        name: object.name,
        message: object.message,
      };
      if (object.stack !== undefined) encoded.stack = object.stack;
      if ('cause' in object && object.cause !== undefined) {
        encoded.cause = encode(object.cause, `${path}.cause`);
      }
      return encoded;
    }
    if (object instanceof Boolean || object instanceof Number || object instanceof String) {
      return encode(object.valueOf(), path);
    }
    const prototype = Object.getPrototypeOf(object) as unknown;
    if (prototype !== Object.prototype && prototype !== null) {
      // A structured clone copies own enumerable properties of ordinary objects; class instances
      // lose their prototype the same way here. Platform objects (Blob, MessagePort) cannot cross.
      if (isPlatformObject(object)) {
        throw new StructuredCodecError(`'${path}' cannot be cloned over the web link`);
      }
    }
    const entries = Object.entries(object);
    const out: Record<string, unknown> = {};
    for (const [key, entry] of entries) defineEntry(out, key, encode(entry, appendPath(path, key)));
    if (Object.hasOwn(out, TAG)) {
      return { [TAG]: 'o', v: Object.entries(out) };
    }
    return out;
  };

  const json = JSON.stringify(encode(value, 'value'));
  const text = new TextEncoder().encode(json);
  const message = new Uint8Array(HEADER_BYTES + text.byteLength + binaryLength);
  new DataView(message.buffer).setUint32(0, text.byteLength);
  message.set(text, HEADER_BYTES);
  let offset = HEADER_BYTES + text.byteLength;
  for (const chunk of chunks) {
    message.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return message;
}

/** Decodes one message from {@link encodeStructured}; every typed array gets its own buffer. */
export function decodeStructured(message: Uint8Array): unknown {
  if (message.byteLength < HEADER_BYTES) throw new StructuredCodecError('Message is too short');
  const view = new DataView(message.buffer, message.byteOffset, message.byteLength);
  const textLength = view.getUint32(0);
  const binaryStart = HEADER_BYTES + textLength;
  if (binaryStart > message.byteLength) throw new StructuredCodecError('Message is truncated');
  const text = new TextDecoder().decode(message.subarray(HEADER_BYTES, binaryStart));
  const binary = message.subarray(binaryStart);

  // The encoder references each byte once, so copying more than the tail holds is malformed (and
  // would let one message allocate without bound).
  let copied = 0;
  const slice = (tagged: Tagged): ArrayBuffer => {
    const offset = tagged.o;
    const length = tagged.l;
    if (
      typeof offset !== 'number' ||
      typeof length !== 'number' ||
      !Number.isInteger(offset) ||
      !Number.isInteger(length) ||
      offset < 0 ||
      length < 0 ||
      offset + length > binary.byteLength
    ) {
      throw new StructuredCodecError('Binary reference out of range');
    }
    copied += length;
    if (copied > binary.byteLength) throw new StructuredCodecError('Binary data referenced twice');
    // Copy explicitly: a Node `Buffer`'s `slice` is a view into the whole message.
    const copy = new Uint8Array(length);
    copy.set(binary.subarray(offset, offset + length));
    return copy.buffer;
  };

  const decode = (input: unknown): unknown => {
    if (input === null || typeof input !== 'object') return input;
    if (Array.isArray(input)) return input.map(decode);
    const record = input as Record<string, unknown>;
    if (!Object.hasOwn(record, TAG)) {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(record)) defineEntry(out, key, decode(entry));
      return out;
    }
    const tagged = record as Tagged;
    switch (tagged[TAG]) {
      case 'u':
        return undefined;
      case 'n':
        return Number(tagged.v);
      case 'b':
        return BigInt(String(tagged.v));
      case 'd':
        return new Date(Number(tagged.v));
      case 'r':
        return new RegExp(String(tagged.s), String(tagged.f));
      case 'a':
        return slice(tagged);
      case 'v': {
        const buffer = slice(tagged);
        if (tagged.k === 'DataView') return new DataView(buffer);
        const create = TYPED_ARRAYS[String(tagged.k)];
        if (!create) throw new StructuredCodecError(`Unknown typed array '${String(tagged.k)}'`);
        return create(buffer);
      }
      case 'm':
        return new Map(
          asArray(tagged.v).map((pair) => {
            const [key, entry] = asArray(pair);
            return [decode(key), decode(entry)] as const;
          })
        );
      case 's':
        return new Set(asArray(tagged.v).map(decode));
      case 'e': {
        const error = new Error(String(tagged.message ?? ''));
        error.name = String(tagged.name ?? 'Error');
        if (typeof tagged.stack === 'string') error.stack = tagged.stack;
        if (Object.hasOwn(tagged, 'cause')) {
          Object.defineProperty(error, 'cause', {
            value: decode(tagged.cause),
            writable: true,
            configurable: true,
          });
        }
        return error;
      }
      case 'o': {
        const out: Record<string, unknown> = {};
        for (const pair of asArray(tagged.v)) {
          const [key, entry] = asArray(pair);
          defineEntry(out, String(key), decode(entry));
        }
        return out;
      }
      default:
        throw new StructuredCodecError(`Unknown tag '${String(tagged[TAG])}'`);
    }
  };

  return decode(JSON.parse(text));
}

/** Assigns an own property, even `__proto__`, without touching the prototype chain. */
function defineEntry(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new StructuredCodecError('Malformed message');
  return value;
}

function isPlatformObject(object: object): boolean {
  const name = (object.constructor as { name?: unknown } | undefined)?.name;
  return (
    name === 'Blob' ||
    name === 'File' ||
    name === 'MessagePort' ||
    name === 'ReadableStream' ||
    name === 'WritableStream' ||
    name === 'Promise' ||
    name === 'WeakMap' ||
    name === 'WeakSet'
  );
}

function appendPath(path: string, key: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}
