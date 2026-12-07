import { homedir } from 'node:os';
import { app } from 'electron';

// The Electron side of the owner tier, kept out of the tier itself so it can be tested without
// Electron.

export function electronHostDetails(): {
  isPackaged: boolean;
  resourcesPath: string | undefined;
  platform: string;
  arch: string;
  homeDir: string;
} {
  return {
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    platform: process.platform,
    arch: process.arch,
    homeDir: homedir(),
  };
}
