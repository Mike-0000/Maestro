import { isOpenableFileTreeNode, type FileTreeNode } from '@emdash/ui/react/components';

/**
 * Whether the file tree's context menu offers "Download" for a row: files and links to files.
 * Folders are not downloadable.
 */
export function canDownloadFileTreeNode(node: FileTreeNode): boolean {
  return isOpenableFileTreeNode(node);
}
