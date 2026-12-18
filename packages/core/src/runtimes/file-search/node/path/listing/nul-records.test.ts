import { describe, expect, it } from 'vitest';
import { NulRecordSplitter, splitNulRecords } from './nul-records';

describe('NulRecordSplitter', () => {
  it('carries a record split across chunk boundaries', () => {
    const splitter = new NulRecordSplitter();
    expect(splitter.push('H src/a.ts\0H src/b')).toEqual(['H src/a.ts']);
    expect(splitter.push('.ts\0? new')).toEqual(['H src/b.ts']);
    expect(splitter.push('.ts\0')).toEqual(['? new.ts']);
    expect(splitter.end()).toEqual([]);
  });

  it('keeps multibyte characters intact', () => {
    const splitter = new NulRecordSplitter();
    expect(splitter.push('H caf')).toEqual([]);
    expect(splitter.push('é/日本.md\0')).toEqual(['H café/日本.md']);
  });

  it('flushes an unterminated tail and skips empty records', () => {
    const splitter = new NulRecordSplitter();
    expect(splitter.push('\0\0a\0b')).toEqual(['a']);
    expect(splitter.end()).toEqual(['b']);
    expect(splitter.end()).toEqual([]);
  });
});

describe('splitNulRecords', () => {
  it('splits a buffer with a trailing NUL', () => {
    expect(splitNulRecords('a\0b c\0')).toEqual(['a', 'b c']);
    expect(splitNulRecords('')).toEqual([]);
  });
});
