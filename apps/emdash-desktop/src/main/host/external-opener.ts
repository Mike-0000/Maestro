import { shell } from 'electron';

/** What the caller knows about the URL it opens. */
export type ExternalOpenHint = {
  /**
   * The page will send the browser back to this port on this computer's loopback (for example
   * an OAuth redirect to `http://127.0.0.1:<port>/callback`).
   */
  loopbackPort?: number;
};

export type ExternalOpener = (url: string, hint?: ExternalOpenHint) => Promise<void>;

/** This computer's own browser. */
export const defaultExternalOpener: ExternalOpener = (url) => shell.openExternal(url);

let override: ExternalOpener | undefined;

/**
 * Opens a URL in the browser of the person using this app. That is this computer's browser,
 * unless full-access (owner) clients are attached, in which case the owner bridge picks the
 * device: the client that asked, or the one the developer used last.
 */
export function openExternalForUser(url: string, hint?: ExternalOpenHint): Promise<void> {
  return override ? override(url, hint) : defaultExternalOpener(url, hint);
}

/** Set only while owner sessions are attached; `undefined` restores the default. */
export function setExternalOpenerOverride(opener: ExternalOpener | undefined): void {
  override = opener;
}
