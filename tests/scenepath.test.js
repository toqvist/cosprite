import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveSceneSpritePath } from '../shared/scenepath.js';
import { listTree, seedSamples } from '../server/workspace.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCENE = '01-rooftop-duel.scene.json';
const PROJECT_DIR = 'Graphics/cosprite_samples/neon-rooftop';

function filePaths(nodes, out = new Set()) {
  for (const n of nodes) {
    if (n.type === 'file') out.add(n.path);
    if (n.children) filePaths(n.children, out);
  }
  return out;
}

function sceneObjects(scenePath) {
  return JSON.parse(fs.readFileSync(path.join(root, scenePath), 'utf8')).objects;
}

let root;
beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-scenepath-'));
  await seedSamples(root, repoRoot);
  const nested = path.join(root, PROJECT_DIR);
  fs.mkdirSync(nested, { recursive: true });
  await seedSamples(nested, repoRoot);
});

describe('scene sprite path resolution', () => {
  // The asset library is opened as a workspace with the sample nested inside it; the scene's
  // sprite paths are relative to the nested project folder, not the workspace root.
  it('finds sprites for a scene opened inside a larger workspace', async () => {
    const files = filePaths(await listTree(root));
    const scenePath = `${PROJECT_DIR}/scenes/${SCENE}`;
    const objects = sceneObjects(scenePath);
    expect(objects.length).toBeGreaterThan(0);
    for (const o of objects) {
      expect(resolveSceneSpritePath(scenePath, o.sprite, files)).toBe(`${PROJECT_DIR}/${o.sprite}`);
    }
  });

  it('keeps root-relative sprite paths working when the scene is at the workspace root', async () => {
    const files = filePaths(await listTree(root));
    const scenePath = `scenes/${SCENE}`;
    const objects = sceneObjects(scenePath);
    for (const o of objects) {
      expect(resolveSceneSpritePath(scenePath, o.sprite, files)).toBe(o.sprite);
    }
  });

  it('resolves a sprite added from the asset browser by its workspace path', async () => {
    const files = filePaths(await listTree(root));
    const scenePath = `${PROJECT_DIR}/scenes/${SCENE}`;
    const ref = `${PROJECT_DIR}/characters/ninja/ninja.sprite.json`;
    expect(files.has(ref)).toBe(true);
    expect(resolveSceneSpritePath(scenePath, ref, files)).toBe(ref);
  });
});
