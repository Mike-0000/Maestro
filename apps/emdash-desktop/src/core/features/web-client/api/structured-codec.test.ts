import { describe, expect, it } from 'vitest';
import { decodeStructured, encodeStructured } from './structured-codec';

const roundTrip = (value: unknown): unknown => decodeStructured(encodeStructured(value));

describe('structured codec', () => {
  it('carries JSON values unchanged', () => {
    const value = { a: 1, b: 'two', c: [true, false, null], d: { nested: { deep: 'x' } } };
    expect(roundTrip(value)).toEqual(value);
  });

  it('keeps what a structured clone keeps and JSON loses', () => {
    const value = {
      missing: undefined,
      list: [1, undefined, 3],
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      negInf: Number.NEGATIVE_INFINITY,
      negZero: -0,
      big: 12345678901234567890n,
      when: new Date(1_700_000_000_000),
      map: new Map<unknown, unknown>([
        ['k', 1],
        [2, { v: undefined }],
      ]),
      set: new Set(['a', 'b']),
      pattern: /a.b/gi,
    };
    const decoded = roundTrip(value) as typeof value;
    expect(Object.hasOwn(decoded, 'missing')).toBe(true);
    expect(decoded.missing).toBeUndefined();
    expect(decoded.list).toEqual([1, undefined, 3]);
    expect(decoded.nan).toBeNaN();
    expect(decoded.inf).toBe(Number.POSITIVE_INFINITY);
    expect(decoded.negInf).toBe(Number.NEGATIVE_INFINITY);
    expect(Object.is(decoded.negZero, -0)).toBe(true);
    expect(decoded.big).toBe(12345678901234567890n);
    expect(decoded.when).toBeInstanceOf(Date);
    expect(decoded.when.getTime()).toBe(1_700_000_000_000);
    expect(decoded.map).toEqual(value.map);
    expect(decoded.set).toEqual(value.set);
    expect(decoded.pattern.source).toBe('a.b');
    expect(decoded.pattern.flags).toBe('gi');
  });

  it('carries binary data out of band, each array with a buffer of its own', () => {
    const bytes = new Uint8Array([1, 2, 3, 250]);
    const floats = new Float64Array([1.5, -2.25]);
    const backing = new Uint8Array([9, 9, 7, 8, 9]);
    const view = backing.subarray(2, 4);
    const decoded = roundTrip({ bytes, floats, view, raw: bytes.buffer }) as {
      bytes: Uint8Array;
      floats: Float64Array;
      view: Uint8Array;
      raw: ArrayBuffer;
    };
    expect(decoded.bytes).toBeInstanceOf(Uint8Array);
    expect([...decoded.bytes]).toEqual([1, 2, 3, 250]);
    expect(decoded.floats).toBeInstanceOf(Float64Array);
    expect([...decoded.floats]).toEqual([1.5, -2.25]);
    expect([...decoded.view]).toEqual([7, 8]);
    expect(decoded.view.buffer.byteLength).toBe(2);
    expect(decoded.raw).toBeInstanceOf(ArrayBuffer);
    expect(decoded.raw.byteLength).toBe(4);
    // JSON text never holds the bytes.
    const encoded = encodeStructured({ big: new Uint8Array(10_000) });
    expect(encoded.byteLength).toBeLessThan(10_200);
  });

  it('carries a Node Buffer as a plain Uint8Array', () => {
    const decoded = roundTrip({ data: Buffer.from('hi') }) as { data: Uint8Array };
    expect(decoded.data).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(decoded.data)).toBe(false);
    expect(new TextDecoder().decode(decoded.data)).toBe('hi');
  });

  it('carries errors with their name, message and cause', () => {
    const error = new TypeError('bad', { cause: { code: 7 } });
    const decoded = roundTrip({ error }) as { error: Error & { cause?: unknown } };
    expect(decoded.error).toBeInstanceOf(Error);
    expect(decoded.error.name).toBe('TypeError');
    expect(decoded.error.message).toBe('bad');
    expect(decoded.error.cause).toEqual({ code: 7 });
  });

  it('cannot be fooled by data that looks like a tag', () => {
    const value = { '~w': 'u', o: 0, l: 999, nested: { '~w': 'v', k: 'Uint8Array' } };
    expect(roundTrip(value)).toEqual(value);
  });

  it('keeps a `__proto__` key as data', () => {
    const value = JSON.parse('{"__proto__": {"polluted": true}, "x": 1}') as Record<
      string,
      unknown
    >;
    const decoded = roundTrip(value) as Record<string, unknown>;
    expect(Object.hasOwn(decoded, '__proto__')).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
  });

  it('refuses what a structured clone refuses, as a DataCloneError', () => {
    expect(() => encodeStructured({ fn: () => {} })).toThrow(
      expect.objectContaining({ name: 'DataCloneError' })
    );
    expect(() => encodeStructured({ s: Symbol('x') })).toThrow(
      expect.objectContaining({ name: 'DataCloneError' })
    );
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(() => encodeStructured(cycle)).toThrow(
      expect.objectContaining({ name: 'DataCloneError' })
    );
  });

  it('allows the same object twice when it is not a cycle', () => {
    const shared = { x: 1 };
    expect(roundTrip({ a: shared, b: shared })).toEqual({ a: { x: 1 }, b: { x: 1 } });
  });

  it('rejects malformed messages', () => {
    expect(() => decodeStructured(new Uint8Array([0, 0]))).toThrow();
    expect(() => decodeStructured(new Uint8Array([0, 0, 0, 50, 123]))).toThrow();
    const lying = new TextEncoder().encode('{"~w":"v","k":"Uint8Array","o":0,"l":100}');
    const message = new Uint8Array(4 + lying.byteLength);
    new DataView(message.buffer).setUint32(0, lying.byteLength);
    message.set(lying, 4);
    expect(() => decodeStructured(message)).toThrow(/out of range/);
    const unknown = new TextEncoder().encode('{"~w":"zzz"}');
    const unknownMessage = new Uint8Array(4 + unknown.byteLength);
    new DataView(unknownMessage.buffer).setUint32(0, unknown.byteLength);
    unknownMessage.set(unknown, 4);
    expect(() => decodeStructured(unknownMessage)).toThrow(/Unknown tag/);
  });

  it('round-trips a Wire call message with a blob chunk', () => {
    const message = {
      kind: 'blob-chunk',
      channel: 'c1',
      seq: 3,
      data: new Uint8Array([5, 6, 7]),
    };
    const decoded = roundTrip(message) as typeof message;
    expect(decoded.kind).toBe('blob-chunk');
    expect([...decoded.data]).toEqual([5, 6, 7]);
  });
});

describe('structured codec limits', () => {
  it('keeps an invalid Date invalid', () => {
    const decoded = roundTrip({ when: new Date(Number.NaN) }) as { when: Date };
    expect(decoded.when).toBeInstanceOf(Date);
    expect(Number.isNaN(decoded.when.getTime())).toBe(true);
  });

  it('refuses a message that references the same bytes twice', () => {
    const text = new TextEncoder().encode(
      JSON.stringify([
        { '~w': 'a', o: 0, l: 4 },
        { '~w': 'a', o: 0, l: 4 },
      ])
    );
    const message = new Uint8Array(4 + text.byteLength + 4);
    new DataView(message.buffer).setUint32(0, text.byteLength);
    message.set(text, 4);
    expect(() => decodeStructured(message)).toThrow(/referenced twice/);
  });
});
