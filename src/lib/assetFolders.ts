// The Assets panel shows top-level folders first and nested folders only inside an expanded parent.
// The expanded set is saved per project, so a first launch or a new project starts collapsed.
import { ASSET_KINDS, type TreeNode } from './api';

export interface FolderRow {
  path: string;
  name: string;
  depth: number;
  count: number;
  hasChildren: boolean;
}

export interface FolderStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const STORAGE_PREFIX = 'assetFoldersExpanded';

export function assetFoldersKey(project: string): string {
  return project ? `${STORAGE_PREFIX}:${project}` : STORAGE_PREFIX;
}

function browserStorage(): FolderStorage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

export function loadExpandedFolders(project: string, storage: FolderStorage | null = browserStorage()): Set<string> {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(assetFoldersKey(project)) || '[]');
    return new Set(Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === 'string') : []);
  } catch { return new Set(); }
}

export function saveExpandedFolders(project: string, expanded: Iterable<string>, storage: FolderStorage | null = browserStorage()): void {
  try { storage?.setItem(assetFoldersKey(project), JSON.stringify([...expanded])); } catch {}
}

export function toggleExpandedFolder(expanded: ReadonlySet<string>, path: string): Set<string> {
  const next = new Set(expanded);
  if (next.has(path)) next.delete(path); else next.add(path);
  return next;
}

/** Clicking a folder row selects it and toggles its children; leaf folders only select. */
export function expandedAfterFolderClick(expanded: ReadonlySet<string>, row: Pick<FolderRow, 'path' | 'hasChildren'>): Set<string> {
  return row.hasChildren ? toggleExpandedFolder(expanded, row.path) : new Set(expanded);
}

export function folderRows(nodes: TreeNode[], expanded: ReadonlySet<string>, depth = 0, out: FolderRow[] = []): FolderRow[] {
  for (const n of nodes) {
    if (n.type !== 'dir') continue;
    const children = n.children || [];
    out.push({
      path: n.path, name: n.name, depth,
      count: flatAssets(children).length,
      hasChildren: children.some((c) => c.type === 'dir'),
    });
    if (expanded.has(n.path)) folderRows(children, expanded, depth + 1, out);
  }
  return out;
}

export function folderPaths(nodes: TreeNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    if (n.type !== 'dir') continue;
    out.push(n.path);
    folderPaths(n.children || [], out);
  }
  return out;
}

export function flatAssets(nodes: TreeNode[], out: TreeNode[] = []): TreeNode[] {
  for (const n of nodes) {
    if (n.type === 'file' && n.kind && ASSET_KINDS.includes(n.kind) && !/^(AGENTS|CLAUDE)\.md$/.test(n.path)) out.push(n);
    if (n.children) flatAssets(n.children, out);
  }
  return out;
}
