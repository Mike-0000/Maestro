/**
 * Files that hold secrets by convention, in any case: `.env` and `.env.<anything>` (`.env.local`,
 * `.env.production`), direnv's `.envrc`, and names ending in `.env` (`prod.env`, `app.env`). The
 * editor keeps no crash-recovery copy of their unsaved text, so values a developer types into one
 * never sit in the app's database.
 */
export function isSecretFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === '.env' || lower.startsWith('.env.') || lower === '.envrc' || lower.endsWith('.env')
  );
}

/** `isSecretFileName` for the last segment of a path (either separator) or a resource URI. */
export function isSecretFilePath(path: string): boolean {
  const last = path.split(/[\\/]/).pop() ?? '';
  let name = last;
  try {
    name = decodeURIComponent(last);
  } catch {
    // A plain path segment holding a stray '%': use it as it is.
  }
  return isSecretFileName(name);
}
