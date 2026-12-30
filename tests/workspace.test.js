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
import jpeg from 'jpeg-js';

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
  it('textures the 3D ninja with the T-pose turnaround palette', () => {
    const dir = path.join(appDir, 'samples', 'neon-rooftop');
    const modelsDir = path.join(dir, 'models');
    const ninja = loadMeshFromFile(path.join(modelsDir, 'ninja.glb'));
    expect(ninja.images).toHaveLength(1);
    expect(ninja.images[0].mimeType).toBe('image/jpeg');
    expect(ninja.images[0].bytes.length).toBeGreaterThan(100000);
    expect(ninja.primitives).toHaveLength(1);
    for (const prim of ninja.primitives) {
      expect(prim.material?.textured).toBe(true);
      expect(prim.material?.baseColorTexture?.image?.bytes.length).toBeGreaterThan(0);
      expect(prim.uvs?.length).toBe((prim.positions.length / 3) * 2);
    }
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
    expect(box.min[1]).toBeCloseTo(0, 3);
    expect((box.min[0] + box.max[0]) / 2).toBeCloseTo(0, 3);
    expect((box.min[2] + box.max[2]) / 2).toBeCloseTo(0, 3);
    expect(Math.abs(box.size[0] / box.size[1] - front.width / front.height)).toBeLessThan(0.05);
    expect(Math.abs(box.size[2] / box.size[1] - side.width / side.height)).toBeLessThan(0.05);
    const texture = jpeg.decode(ninja.images[0].bytes, { useTArray: true, formatAsRGBA: true });
    const palette = fs.readFileSync(path.join(dir, 'palettes/ninja.hex'), 'utf8').trim().split(/\s+/)
      .map((hex) => [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)]);
    const hits = palette.map(() => 0);
    for (let y = 0; y < texture.height; y += 4) for (let x = 0; x < texture.width; x += 4) {
      const i = (y * texture.width + x) * 4;
      let best = 0;
      let bestDist = Infinity;
      for (let k = 0; k < palette.length; k++) {
        const dr = texture.data[i] - palette[k][0], dg = texture.data[i + 1] - palette[k][1], db = texture.data[i + 2] - palette[k][2];
        const dist = dr * dr + dg * dg + db * db;
        if (dist < bestDist) { best = k; bestDist = dist; }
      }
      hits[best]++;
    }
    for (let k = 0; k < palette.length; k++) {
      const hex = palette[k].map((c) => c.toString(16).padStart(2, '0')).join('');
      expect(hits[k], '#' + hex).toBeGreaterThan(100);
    }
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
