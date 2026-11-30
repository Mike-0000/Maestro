import { describe, expect, it } from 'vitest';
import {
  fileNameOf,
  workspaceFileToolbarState,
  type WorkspaceFileFlags,
} from './workspace-file-state';

const clean: WorkspaceFileFlags = {
  ready: true,
  dirty: false,
  saving: false,
  readOnly: false,
  conflicted: false,
};

describe('workspaceFileToolbarState', () => {
  it('offers nothing for a clean file', () => {
    expect(workspaceFileToolbarState(clean, null)).toEqual({
      canSave: false,
      canRevert: false,
      saveDisabledReason: null,
      caption: null,
    });
  });

  it('saves and reverts an edited file', () => {
    expect(workspaceFileToolbarState({ ...clean, dirty: true }, null)).toEqual({
      canSave: true,
      canRevert: true,
      saveDisabledReason: null,
      caption: 'Unsaved',
    });
  });

  it('holds both while a save is under way', () => {
    const state = workspaceFileToolbarState({ ...clean, dirty: true, saving: true }, null);
    expect(state.canSave).toBe(false);
    expect(state.canRevert).toBe(false);
    expect(state.caption).toBe('Saving…');
  });

  it('turns save off with the reason when live actions are off', () => {
    const state = workspaceFileToolbarState({ ...clean, dirty: true }, 'Host is offline');
    expect(state.canSave).toBe(false);
    expect(state.saveDisabledReason).toBe('Host is offline');
    expect(state.canRevert).toBe(true);
  });

  it('leaves a conflict to its banner', () => {
    const state = workspaceFileToolbarState({ ...clean, dirty: true, conflicted: true }, null);
    expect(state.canSave).toBe(false);
    expect(state.saveDisabledReason).toMatch(/changed on disk/);
  });

  it('never saves a read-only file', () => {
    const state = workspaceFileToolbarState({ ...clean, readOnly: true, dirty: true }, null);
    expect(state.canSave).toBe(false);
    expect(state.canRevert).toBe(false);
    expect(state.caption).toBe('Read-only');
  });

  it('says nothing until the file is loaded', () => {
    const state = workspaceFileToolbarState({ ...clean, ready: false, dirty: true }, 'Offline');
    expect(state).toEqual({
      canSave: false,
      canRevert: false,
      saveDisabledReason: null,
      caption: null,
    });
  });
});

describe('fileNameOf', () => {
  it('takes the last segment of either separator', () => {
    expect(fileNameOf('/repo/.env.local')).toBe('.env.local');
    expect(fileNameOf('C:\\repo\\config.json')).toBe('config.json');
    expect(fileNameOf('plain')).toBe('plain');
  });
});
