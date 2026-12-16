import type { FileTreeNode } from '@emdash/ui/react/components';
import { describe, expect, it } from 'vitest';
import { canDownloadFileTreeNode } from './download-menu';

function node(overrides: Partial<FileTreeNode>): FileTreeNode {
  return {
    id: 'n',
    path: '/repo/a',
    name: 'a',
    parentId: null,
    parentPath: null,
    depth: 0,
    type: 'file',
    ...overrides,
  };
}

describe('canDownloadFileTreeNode', () => {
  it('offers Download for files', () => {
    expect(canDownloadFileTreeNode(node({ type: 'file', name: 'image.png' }))).toBe(true);
  });

  it('offers Download for links to files', () => {
    expect(canDownloadFileTreeNode(node({ type: 'symlink', symlinkTargetKind: 'file' }))).toBe(
      true
    );
  });

  it('hides Download for folders and links to folders', () => {
    expect(canDownloadFileTreeNode(node({ type: 'directory' }))).toBe(false);
    expect(canDownloadFileTreeNode(node({ type: 'symlink', symlinkTargetKind: 'directory' }))).toBe(
      false
    );
  });
});
