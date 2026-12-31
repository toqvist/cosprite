import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveIn, kindOf, listTree, agentGuide, seedSamples, ensureWorkspace } from '../server/workspace.mjs';
import { parseSprite, compositeFrame, fromHex, toHex } from '../shared/spritefmt.js';
import { ENGINES } from '../server/projects.mjs';
import { parseScene3d, validateScene3d } from '../shared/scene3d/model.js';
import { sceneContext } from '../shared/scene3d/export.js';
import { loadMeshFromFile } from '../shared/mesh/io.js';
import { validateMesh } from '../shared/mesh/validate.js';
import { PNG } from 'pngjs';

let root;
beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ss-ws-')));
  fs.mkdirSync(path.join(root, 'art'));
  fs.writeFileSync(path.join(root, 'art', 'sheet.json'), JSON.stringify({ frames: { a: { frame: { x: 0, y: 0, w: 1, h: 1 } } }, meta: { image: 'sheet.png' } }));
  fs.writeFileSync(path.join(root, 'art', 'config.json'), '{"a":1}');
});

describe('resolveIn (path safety)', () => {
  it('keeps paths inside the project', () => {
    expect(resolveIn(root, 'art/x.png')).toBe(path.join(root, 'art', 'x.png'));
    expect(resolveIn(root, '/art/x.png')).toBe(path.join(root, 'art', 'x.png'));
  });
  it('rejects escapes with .. and backslashes', () => {
    expect(() => resolveIn(root, '../etc/passwd')).toThrow(/outside/);
    expect(() => resolveIn(root, 'art/../../x')).toThrow(/outside/);
    expect(() => resolveIn(root, '..\\..\\x')).toThrow(/outside/);
  });
  it('rejects NUL bytes', () => { expect(() => resolveIn(root, 'a\0b')).toThrow(/bad path/); });
  it('rejects a symlink that points outside the project', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-out-'));
    fs.symlinkSync(outside, path.join(root, 'link'));
    expect(() => resolveIn(root, 'link/secret.txt')).toThrow(/outside/);
  });
});

describe('asset kinds', () => {
  it.each([
    ['a.sprite.json', 'sprite'], ['a.scene.json', 'scene'], ['a.png', 'image'], ['a.svg', 'vector'], ['a.aseprite', 'aseprite'], ['a.ase', 'aseprite'],
    ['a.wav', 'audio'], ['a.xm', 'tracker'], ['a.mp4', 'video'], ['a.gpl', 'palette'], ['a.ttf', 'font'], ['a.bdf', 'font'], ['a.tmx', 'tilemap'],
    ['a.ldtk', 'tilemap'], ['a.atlas', 'atlas'], ['a.vox', 'model'], ['a.glb', 'model'], ['body.rig3d.json', 'model'], ['body.anim3d.json', 'model'], ['prefab.scene3d.json', 'model'], ['a.md', 'text'], ['a.csv', 'text'], ['a.gd', 'code'], ['a.tscn', 'code'], ['a.xyz', 'file'],
  ])('%s → %s', (name, kind) => expect(kindOf(name)).toBe(kind));

  it('detects sprite-sheet JSON by its contents', async () => {
    const tree = await listTree(root);
    const art = tree.find((n) => n.name === 'art').children;
    expect(art.find((n) => n.name === 'sheet.json').kind).toBe('atlas');
    expect(art.find((n) => n.name === 'config.json').kind).toBe('text');
  });
});

describe('agent guide', () => {
  it('tells the agent where each kind of asset goes for the engine', () => {
    const g = agentGuide('/app', { name: 'Test' }, ENGINES.godot);
    expect(g).toContain('This project: Test (Godot)');
    expect(g).toContain('art/characters/');
    expect(g).toContain('assets/audio/sfx/');
    expect(g).toContain('art/models/');
  });
  it('documents 3D glTF models and the mesh CLI', () => {
    const g = agentGuide('/app', null, null);
    expect(g).toContain('## 3D models');
    expect(g).toContain('*.glb');
    expect(g).toContain('node "/app/bin/mesh.mjs" info');
    expect(g).toContain('node "/app/bin/mesh.mjs" validate');
    expect(g).toContain('node "/app/bin/mesh.mjs" render');
    expect(g).toContain('node "/app/bin/mesh.mjs" gen');
    expect(g).toContain('mesh-handbook');
    expect(g).toContain('mesh-gen');
    expect(g).toContain('.source.json');
  });
  it('documents 3D rigs, clips and the rig3d CLI', () => {
    const g = agentGuide('/app', null, null);
    expect(g).toContain('*.rig3d.json');
    expect(g).toContain('*.anim3d.json');
    expect(g).toContain('## 3D rigs and animation');
    expect(g).toContain('node "/app/bin/rig3d.mjs" info');
    expect(g).toContain('node "/app/bin/rig3d.mjs" apply');
    expect(g).toContain('node "/app/bin/rig3d.mjs" analyze');
    expect(g).toContain('node "/app/bin/rig3d.mjs" render');
    expect(g).toContain('rig3d-build');
    expect(g).toContain('rig3d-animate');
  });
  it('documents 3D prefabs and the scene3d CLI', () => {
    const g = agentGuide('/app', null, null);
    expect(g).toContain('*.scene3d.json');
    expect(g).toContain('## 3D prefabs and export');
    expect(g).toContain('node "/app/bin/scene.mjs" info');
    expect(g).toContain('node "/app/bin/scene.mjs" validate');
    expect(g).toContain('node "/app/bin/scene.mjs" collision');
    expect(g).toContain('node "/app/bin/scene.mjs" lod');
    expect(g).toContain('node "/app/bin/scene.mjs" export');
    expect(g).toContain('node "/app/bin/scene.mjs" render');
    expect(g).toContain('scene3d-export');
  });
  it('gives every engine layout a models folder', () => {
    expect(Object.fromEntries(Object.entries(ENGINES).map(([id, e]) => [id, e.folders.models]))).toEqual({
      none: 'models',
      godot: 'art/models',
      unity: 'Assets/Art/Models',
      unreal: 'Content/Art/Models',
      gamemaker: 'models',
      phaser: 'public/assets/models',
    });
  });
});

describe('sample project', () => {
  const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  it('seeds the Neon Rooftop sample with sprites, scenes, audio and fonts', async () => {
    const dst = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ss-sample-')));
    await seedSamples(dst, appDir);
    for (const f of ['characters/ninja/ninja.sprite.json', 'characters/ninja/ninja-tpose.sprite.json', 'characters/demon-knight/demon-knight.sprite.json', 'scenes/01-rooftop-duel.scene.json',
      'effects/rain-near.sprite.json', 'audio/music/rooftop-theme.mp3', 'fonts/rooftop-3x5.fnt', 'palettes/neon-rooftop.gpl', 'data/fight-cues.json',
      'models/ninja.glb', 'models/neon-rooftop-3d.scene3d.json', 'models/neon-rooftop-3d.glb', 'models/ledge-opening-3d.scene3d.json', 'models/ledge-opening-3d.glb']) {
      expect(fs.existsSync(path.join(dst, f)), f).toBe(true);
    }
    const ninja = parseSprite(fs.readFileSync(path.join(dst, 'characters/ninja/ninja.sprite.json'), 'utf8'));
    expect(ninja.tags.map((t) => t.name)).toContain('wall-run');
  });
  it('ships a 64x64 T-pose turnaround sprite for the ninja with front, right, back and left views', () => {
    const dir = path.join(appDir, 'samples', 'neon-rooftop');
    const tpose = parseSprite(fs.readFileSync(path.join(dir, 'characters/ninja/ninja-tpose.sprite.json'), 'utf8'));
    expect(tpose.width).toBe(64);
    expect(tpose.height).toBe(64);
    expect(tpose.frames).toHaveLength(4);
    expect(tpose.tags.map((t) => t.name)).toEqual(['front', 'right', 'back', 'left']);
    const ninja = parseSprite(fs.readFileSync(path.join(dir, 'characters/ninja/ninja.sprite.json'), 'utf8'));
    const ninjaPalette = new Set(ninja.palette);
    const filmPalette = new Set(fs.readFileSync(path.join(dir, 'palettes/neon-rooftop.hex'), 'utf8').trim().split(/\s+/).map((h) => fromHex('#' + h)));
    for (const colour of tpose.palette) expect(ninjaPalette.has(colour) || filmPalette.has(colour), toHex(colour)).toBe(true);
    const views = tpose.tags.map((tag) => {
      const cel = compositeFrame(tpose, tag.from);
      let minX = tpose.width, maxX = -1, minY = tpose.height, maxY = -1, cyan = 0;
      for (let y = 0; y < tpose.height; y++) for (let x = 0; x < tpose.width; x++) {
        const v = cel[y * tpose.width + x];
        if (!(v >>> 24)) continue;
        minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
        if (toHex(v) === '#3ce6ffff') cyan++;
      }
      const edgeY = (x) => { for (let y = 0; y < tpose.height; y++) if (cel[y * tpose.width + x] >>> 24) return y; return -1; };
      return { name: tag.name, minX, maxX, minY, maxY, cyan, leftY: edgeY(minX), rightY: edgeY(maxX) };
    });
    for (const v of views) expect(v.maxY, v.name).toBe(59);
    for (const name of ['front', 'back']) {
      const v = views.find((x) => x.name === name);
      expect(v.maxX - v.minX + 1, name + ' arm span').toBeGreaterThanOrEqual(60);
      expect(v.leftY, name + ' left hand height').toBeGreaterThanOrEqual(27);
      expect(v.leftY, name + ' left hand height').toBeLessThanOrEqual(35);
      expect(Math.abs(v.leftY - v.rightY), name + ' level hands').toBeLessThanOrEqual(2);
    }
    expect(views.find((x) => x.name === 'front').cyan).toBeGreaterThan(0);
    expect(views.find((x) => x.name === 'back').cyan).toBe(0);
    for (const name of ['right', 'left']) {
      const v = views.find((x) => x.name === name);
      expect(v.maxX - v.minX + 1, name + ' profile width').toBeLessThan(40);
      expect(v.maxY - v.minY + 1, name + ' profile height').toBeGreaterThan(v.maxX - v.minX + 1);
    }
  });
  it('ships a valid 3D rooftop demo in the sample models folder', () => {
    const dir = path.join(appDir, 'samples', 'neon-rooftop');
    const modelsDir = path.join(dir, 'models');
    const scenePath = path.join(modelsDir, 'neon-rooftop-3d.scene3d.json');
    const scene = parseScene3d(fs.readFileSync(scenePath, 'utf8'));
    const check = validateScene3d(scene, sceneContext(scenePath));
    expect(check.errors).toEqual([]);
    expect(check.ok).toBe(true);
    expect(scene.instances.some((i) => i.model === 'ninja.glb')).toBe(true);
    for (const f of fs.readdirSync(modelsDir).filter((n) => n.endsWith('.glb'))) {
      const result = validateMesh(loadMeshFromFile(path.join(modelsDir, f)), { watertight: true });
      expect(result.errors, f).toEqual([]);
      expect(result.warnings, f).toEqual([]);
    }
  });
  it('ships a single watertight palette-textured 3D ninja with non-overlapping UVs', () => {
    const dir = path.join(appDir, 'samples', 'neon-rooftop');
    const modelsDir = path.join(dir, 'models');
    const ninja = loadMeshFromFile(path.join(modelsDir, 'ninja.glb'));
    const check = validateMesh(ninja, { watertight: true });
    expect(check.errors).toEqual([]);
    expect(check.warnings).toEqual([]);
    expect(ninja.images).toHaveLength(1);
    expect(ninja.images[0].mimeType).toBe('image/png');
    expect(ninja.primitives).toHaveLength(1);
    for (const prim of ninja.primitives) {
      expect(prim.material?.textured).toBe(true);
      expect(prim.material?.baseColorTexture?.image?.bytes.length).toBeGreaterThan(0);
      expect(prim.uvs?.length).toBe((prim.positions.length / 3) * 2);
    }
    const texRef = ninja.json.materials[0].pbrMetallicRoughness.baseColorTexture;
    const sampler = ninja.json.samplers[ninja.json.textures[texRef.index].sampler];
    expect(sampler.magFilter).toBe(9728);
    expect(sampler.minFilter).toBe(9728);

    const tpose = parseSprite(fs.readFileSync(path.join(dir, 'characters/ninja/ninja-tpose.sprite.json'), 'utf8'));
    const viewBounds = (name) => {
      const cel = compositeFrame(tpose, tpose.tags.find((t) => t.name === name).from);
      let minX = tpose.width, maxX = -1, minY = tpose.height, maxY = -1;
      for (let y = 0; y < tpose.height; y++) for (let x = 0; x < tpose.width; x++) {
        if (!(cel[y * tpose.width + x] >>> 24)) continue;
        minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      }
      return { width: maxX - minX + 1, height: maxY - minY + 1 };
    };
    const front = viewBounds('front');
    const side = viewBounds('right');
    const box = ninja.bounds;
    expect(box.size[1]).toBeCloseTo(2.3462, 2);
    for (const [i, size] of [[0, 2.5099], [1, 2.3462], [2, 1.0564]]) expect(Math.abs(box.size[i] - size), `size[${i}]`).toBeLessThan(0.01);
    expect(box.min[1]).toBeCloseTo(0, 3);
    expect((box.min[0] + box.max[0]) / 2).toBeCloseTo(0, 3);
    expect((box.min[2] + box.max[2]) / 2).toBeCloseTo(0, 3);
    expect(Math.abs(box.size[0] / box.size[1] - front.width / front.height)).toBeLessThan(0.05);
    expect(Math.abs(box.size[2] / box.size[1] - side.width / side.height)).toBeLessThan(0.05);

    // one connected component across welded positions
    const parent = new Map();
    const find = (key) => {
      while (parent.get(key) !== key) { parent.set(key, parent.get(parent.get(key))); key = parent.get(key); }
      return key;
    };
    const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent.set(a, b); };
    for (const prim of ninja.primitives) {
      const p = prim.positions;
      const key = (i) => `${p[i * 3]},${p[i * 3 + 1]},${p[i * 3 + 2]}`;
      for (let i = 0; i < p.length / 3; i++) if (!parent.has(key(i))) parent.set(key(i), key(i));
      for (let t = 0; t < prim.indices.length / 3; t++) {
        union(key(prim.indices[t * 3]), key(prim.indices[t * 3 + 1]));
        union(key(prim.indices[t * 3 + 1]), key(prim.indices[t * 3 + 2]));
      }
    }
    const roots = new Set([...parent.keys()].map(find));
    expect(roots.size).toBe(1);

    // every opaque texture pixel is exactly one of the 12 turnaround palette colours
    const palette = [...new Set(tpose.palette.map((v) => toHex(v).toLowerCase()).filter((h) => h.slice(7, 9) !== '00').map((h) => h.slice(0, 7)))];
    expect(palette).toHaveLength(12);
    const paletteSet = new Set(palette);
    const texture = PNG.sync.read(Buffer.from(ninja.images[0].bytes));
    const used = new Set();
    for (let i = 0; i < texture.width * texture.height; i++) {
      if (!texture.data[i * 4 + 3]) continue;
      const hex = '#' + [0, 1, 2].map((k) => texture.data[i * 4 + k].toString(16).padStart(2, '0')).join('');
      expect(paletteSet.has(hex), hex).toBe(true);
      used.add(hex);
    }
    for (const hex of palette) expect(used.has(hex), hex).toBe(true);

    // UV triangles stay inside 0..1, have equal non-zero area and never overlap
    const prim = ninja.primitives[0];
    const uvs = prim.uvs;
    const tris = [];
    for (let t = 0; t < prim.indices.length / 3; t++) {
      const A = [uvs[prim.indices[t * 3] * 2], uvs[prim.indices[t * 3] * 2 + 1]];
      const B = [uvs[prim.indices[t * 3 + 1] * 2], uvs[prim.indices[t * 3 + 1] * 2 + 1]];
      const C = [uvs[prim.indices[t * 3 + 2] * 2], uvs[prim.indices[t * 3 + 2] * 2 + 1]];
      for (const p of [A, B, C]) { expect(p[0]).toBeGreaterThanOrEqual(0); expect(p[0]).toBeLessThanOrEqual(1); expect(p[1]).toBeGreaterThanOrEqual(0); expect(p[1]).toBeLessThanOrEqual(1); }
      const area = Math.abs((B[0] - A[0]) * (C[1] - A[1]) - (C[0] - A[0]) * (B[1] - A[1])) / 2;
      tris.push({ A, B, C, area, minU: Math.min(A[0], B[0], C[0]), maxU: Math.max(A[0], B[0], C[0]), minV: Math.min(A[1], B[1], C[1]), maxV: Math.max(A[1], B[1], C[1]) });
    }
    const areas = tris.map((t) => t.area);
    expect(Math.min(...areas)).toBeGreaterThan(0);
    expect(Math.max(...areas) / Math.min(...areas)).toBeLessThanOrEqual(2);
    const EPS = 1e-9;
    const separated = (t1, t2, poly) => {
      for (let i = 0; i < 3; i++) {
        const p = poly[i], q = poly[(i + 1) % 3];
        const ax = -(q[1] - p[1]), ay = q[0] - p[0];
        const proj = (v) => ax * v[0] + ay * v[1];
        const a = [t1.A, t1.B, t1.C].map(proj), b = [t2.A, t2.B, t2.C].map(proj);
        if (Math.max(...a) <= Math.min(...b) + EPS || Math.max(...b) <= Math.min(...a) + EPS) return true;
      }
      return false;
    };
    const sorted = [...tris].sort((a, b) => a.minU - b.minU);
    const active = [];
    let overlaps = 0;
    for (const t of sorted) {
      for (let i = active.length - 1; i >= 0; i--) {
        const o = active[i];
        if (o.maxU <= t.minU + EPS) { active.splice(i, 1); continue; }
        if (o.maxV <= t.minV + EPS || o.minV >= t.maxV - EPS) continue;
        if (!separated(o, t, [o.A, o.B, o.C]) && !separated(o, t, [t.A, t.B, t.C])) overlaps++;
      }
      active.push(t);
    }
    expect(overlaps).toBe(0);
  });
  it('ships a valid 3D ledge-opening scene with 21 instances over 17 models', () => {
    const dir = path.join(appDir, 'samples', 'neon-rooftop');
    const modelsDir = path.join(dir, 'models');
    const scenePath = path.join(modelsDir, 'ledge-opening-3d.scene3d.json');
    const scene = parseScene3d(fs.readFileSync(scenePath, 'utf8'));
    const check = validateScene3d(scene, sceneContext(scenePath));
    expect(check.errors).toEqual([]);
    expect(check.ok).toBe(true);
    expect(scene.instances).toHaveLength(21);
    expect(new Set(scene.instances.map((i) => i.model)).size).toBe(17);
    expect(scene.instances.some((i) => i.model === 'ledge-ninja.glb')).toBe(true);
    const newModels = fs.readdirSync(modelsDir).filter((n) => n.startsWith('ledge-') && n.endsWith('.glb') && n !== 'ledge-opening-3d.glb');
    expect(newModels).toHaveLength(14);
    for (const f of [...newModels, 'tower-tall.glb', 'tower.glb', 'tower-short.glb']) {
      const result = validateMesh(loadMeshFromFile(path.join(modelsDir, f)), { watertight: true });
      expect(result.errors, f).toEqual([]);
      expect(result.warnings, f).toEqual([]);
    }
  });
  it('maps an embedded palette texture onto the ledge ninja', () => {
    const ninja = loadMeshFromFile(path.join(appDir, 'samples', 'neon-rooftop', 'models', 'ledge-ninja.glb'));
    expect(ninja.images).toHaveLength(1);
    expect(ninja.images[0].mimeType).toBe('image/png');
    expect(ninja.images[0].bytes.length).toBeGreaterThan(0);
    expect(ninja.primitives.length).toBeGreaterThan(0);
    for (const prim of ninja.primitives) {
      expect(prim.material?.textured).toBe(true);
      expect(prim.material?.baseColorTexture?.image?.bytes.length).toBeGreaterThan(0);
      expect(prim.uvs?.length).toBeGreaterThan(0);
    }
  });
  it('every scene object points at a sprite that exists, with a real animation tag', async () => {
    const dir = path.join(appDir, 'samples', 'neon-rooftop');
    for (const f of fs.readdirSync(path.join(dir, 'scenes'))) {
      const scene = JSON.parse(fs.readFileSync(path.join(dir, 'scenes', f), 'utf8'));
      expect(scene.viewport.width * 9).toBe(scene.viewport.height * 16);
      for (const o of scene.objects) {
        const sp = path.join(dir, o.sprite);
        expect(fs.existsSync(sp), o.sprite).toBe(true);
        if (o.animation) expect(parseSprite(fs.readFileSync(sp, 'utf8')).tags.map((t) => t.name), `${f} ${o.name}`).toContain(o.animation);
      }
    }
  });
});

describe('agent guide ownership', () => {
  const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const fresh = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cosprite-guide-'));
  it('rewrites an AGENTS.md written under the old Sprite Studio name', async () => {
    const dir = fresh();
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Sprite Studio workspace\n\nold guide\n');
    await ensureWorkspace(dir, appDir);
    const text = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
    expect(text.startsWith('# cosprite workspace')).toBe(true);
    expect(text).not.toContain('old guide');
  });
  it('leaves a team-written AGENTS.md alone and only links the guide', async () => {
    const dir = fresh();
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Our game\n\nteam rules\n');
    await ensureWorkspace(dir, appDir);
    const text = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
    expect(text.startsWith('# Our game')).toBe(true);
    expect(text).toContain('.studio/agent-guide.md');
  });
});

describe('seeded skills after the app folder moves', () => {
  it('repoints a stale CLI path and old format IDs but keeps the user\'s edits', async () => {
    const { refreshSkill } = await import('../server/skills.mjs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosprite-skill-'));
    const file = path.join(dir, 'SKILL.md');
    fs.writeFileSync(file, 'my note\n`node "/gone/sprite-studio/bin/sprite.mjs" info x` in sprite-studio/sprite@1\n`node "/gone/cosprite/bin/mesh.mjs" info y`\n');
    await refreshSkill(file, '/new/cosprite/bin/sprite.mjs');
    const text = fs.readFileSync(file, 'utf8');
    expect(text).toContain('my note');
    expect(text).toContain('node "/new/cosprite/bin/sprite.mjs" info x');
    expect(text).toContain('node "/new/cosprite/bin/mesh.mjs" info y');
    expect(text).toContain('cosprite/sprite@1');
    expect(text).not.toContain('sprite-studio');
  });
});
