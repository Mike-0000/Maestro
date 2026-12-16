/** What a browser download needs from the page, injectable for tests. */
export type BrowserDownloadEnv = {
  createAnchor: () => { href: string; download: string; click: () => void };
  createObjectURL: (blob: Blob) => string;
  revokeObjectURL: (url: string) => void;
  schedule: (fn: () => void, ms: number) => void;
};

const defaultEnv = (): BrowserDownloadEnv => ({
  createAnchor: () => document.createElement('a'),
  createObjectURL: (blob) => URL.createObjectURL(blob),
  revokeObjectURL: (url) => URL.revokeObjectURL(url),
  schedule: (fn, ms) => void setTimeout(fn, ms),
});

/**
 * Starts an ordinary browser download of `bytes`, so the file lands in the browser's Downloads
 * folder on the computer the person sits at. The browser picks a unique name itself.
 */
export function downloadBytesInBrowser(
  args: { name: string; bytes: Uint8Array; mimeType?: string },
  env: BrowserDownloadEnv = defaultEnv()
): void {
  // Copy into a fresh ArrayBuffer: the bytes may view a larger (or shared) buffer.
  const buffer = new ArrayBuffer(args.bytes.byteLength);
  new Uint8Array(buffer).set(args.bytes);
  const blob = new Blob([buffer], { type: args.mimeType || 'application/octet-stream' });
  const url = env.createObjectURL(blob);
  const link = env.createAnchor();
  link.href = url;
  link.download = args.name.split(/[\\/]/).pop() || 'download';
  link.click();
  // Revoking at once can cancel the download in some browsers; give it time to start.
  env.schedule(() => env.revokeObjectURL(url), 60_000);
}
