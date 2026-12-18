/**
 * Splits a streamed, NUL-terminated record list (`git ... -z`) into records. Chunks are decoded
 * strings (the exec layer decodes UTF-8 with a streaming decoder), so only the partial record at
 * the end of a chunk has to be carried over to the next one.
 */
export class NulRecordSplitter {
  private carry = '';

  /** Returns every record completed by `chunk`; an unterminated tail waits for the next chunk. */
  push(chunk: string): string[] {
    if (chunk === '') return [];
    const parts = (this.carry + chunk).split('\0');
    this.carry = parts.pop() ?? '';
    return parts.filter((record) => record !== '');
  }

  /** Flushes a final record that was not NUL-terminated. */
  end(): string[] {
    const tail = this.carry;
    this.carry = '';
    return tail === '' ? [] : [tail];
  }
}

/** Splits a complete NUL-separated buffer into its non-empty records. */
export function splitNulRecords(output: string): string[] {
  return output.split('\0').filter((record) => record !== '');
}
