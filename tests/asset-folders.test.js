// Request: "cosprite: add folder collapsing to the asset viewer. start folders collapsed, save the folder state between launches".
// Follow-up request: "for the cosprite chevrons: clicking a folder should expand it also".
import { describe, it, expect, beforeEach } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listTree } from '../server/workspace.mjs';
import {
  assetFoldersKey, expandedAfterFolderClick, flatAssets, folderPaths, folderRows,
  loadExpandedFolders, saveExpandedFolders, toggleExpandedFolder,
} from '../src/lib/assetFolders.ts';

const SAMPLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'samples', 'neon-rooftop');
const PROJECT = '/projects/neon-rooftop';

function memoryStorage() {
  const data = new Map();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
  };
}

let tree;
beforeEach(async () => { tree = await listTree(SAMPLE); });

describe('folder tree rows', () => {
  it('starts every folder collapsed, showing only top-level folders', () => {
    const rows = folderRows(tree, new Set());
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.depth === 0)).toBe(true);
    expect(rows.some((r) => r.path === 'characters')).toBe(true);
    expect(rows.some((r) => r.path === 'audio')).toBe(true);
    expect(rows.some((r) => r.path === 'characters/ninja')).toBe(false);
    expect(rows.some((r) => r.path === 'audio/ambience')).toBe(false);
    expect(rows.find((r) => r.path === 'characters')).toMatchObject({ hasChildren: true, count: 5 });
  });

  it('reveals child folders only inside an expanded parent', () => {
    const expanded = new Set(['characters']);
    const rows = folderRows(tree, expanded);
    expect(rows.find((r) => r.path === 'characters/ninja')).toMatchObject({ depth: 1, count: 3 });
    expect(rows.find((r) => r.path === 'characters/demon-knight')).toMatchObject({ depth: 1, count: 2 });
    expect(rows.some((r) => r.path === 'audio/ambience')).toBe(false);
    expect(folderPaths(tree)).toContain('audio/ambience');
  });

  it('expands a folder when its row is clicked and collapses it on a second click', () => {
    const characters = folderRows(tree, new Set()).find((r) => r.path === 'characters');
    expect(characters).toMatchObject({ hasChildren: true });

    const opened = expandedAfterFolderClick(new Set(), characters);
    expect([...opened]).toEqual(['characters']);
    expect(folderRows(tree, opened).some((r) => r.path === 'characters/ninja')).toBe(true);

    const closed = expandedAfterFolderClick(opened, characters);
    expect([...closed]).toEqual([]);
    expect(folderRows(tree, closed).some((r) => r.path === 'characters/ninja')).toBe(false);

    const leaf = folderRows(tree, opened).find((r) => r.path === 'characters/ninja');
    expect(leaf).toMatchObject({ hasChildren: false });
    expect([...expandedAfterFolderClick(opened, leaf)]).toEqual(['characters']);
  });

  it('counts only asset files inside a folder', () => {
    const files = flatAssets(tree);
    expect(files.some((f) => f.path === 'characters/ninja/ninja.sprite.json')).toBe(true);
    expect(files.some((f) => /^(AGENTS|CLAUDE)\.md$/.test(f.path))).toBe(false);
  });
});

describe('saved folder state', () => {
  it('round-trips expanded folders into a fresh launch and defaults new projects to collapsed', () => {
    const storage = memoryStorage();
    let expanded = loadExpandedFolders(PROJECT, storage);
    expect([...expanded]).toEqual([]);

    expanded = toggleExpandedFolder(expanded, 'characters');
    saveExpandedFolders(PROJECT, expanded, storage);

    const relaunched = loadExpandedFolders(PROJECT, storage);
    expect([...relaunched]).toEqual(['characters']);
    const visible = folderRows(tree, relaunched).map((r) => r.path);
    expect(visible).toContain('characters/ninja');
    expect(visible).not.toContain('audio/ambience');

    const otherProject = loadExpandedFolders('/projects/another-game', storage);
    expect([...otherProject]).toEqual([]);

    const collapsed = toggleExpandedFolder(relaunched, 'characters');
    saveExpandedFolders(PROJECT, collapsed, storage);
    expect([...loadExpandedFolders(PROJECT, storage)]).toEqual([]);
  });

  it('recovers from unreadable or malformed saved state as collapsed', () => {
    const broken = memoryStorage();
    broken.setItem(assetFoldersKey(PROJECT), '{not json');
    expect([...loadExpandedFolders(PROJECT, broken)]).toEqual([]);
    broken.setItem(assetFoldersKey(PROJECT), JSON.stringify(['characters', 42, null]));
    expect([...loadExpandedFolders(PROJECT, broken)]).toEqual(['characters']);
    const throwing = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
    expect([...loadExpandedFolders(PROJECT, throwing)]).toEqual([]);
    expect(() => saveExpandedFolders(PROJECT, ['characters'], throwing)).not.toThrow();
  });
});
