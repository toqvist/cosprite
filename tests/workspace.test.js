import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveIn, kindOf, listTree, agentGuide, seedSamples, ensureWorkspace } from '../server/workspace.mjs';
import { parseSprite } from '../shared/spritefmt.js';
import { ENGINES } from '../server/projects.mjs';
import { parseScene3d, validateScene3d } from '../shared/scene3d/model.js';
import { sceneContext } from '../shared/scene3d/export.js';
import { loadMeshFromFile } from '../shared/mesh/io.js';
import { validateMesh } from '../shared/mesh/validate.js';
import { parseRig3d } from '../shared/rig3d/model.js';
import { parseAnim3d, findClip } from '../shared/rig3d/clips.js';
import { evaluateFrame } from '../shared/rig3d/evaluate.js';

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
    for (const f of ['characters/ninja/ninja.sprite.json', 'characters/demon-knight/demon-knight.sprite.json', 'scenes/01-rooftop-duel.scene.json',
      'effects/rain-near.sprite.json', 'audio/music/rooftop-theme.mp3', 'fonts/rooftop-3x5.fnt', 'palettes/neon-rooftop.gpl', 'data/fight-cues.json',
      'models/ninja.glb', 'models/neon-rooftop-3d.scene3d.json', 'models/neon-rooftop-3d.glb', 'models/ledge-opening-3d.scene3d.json', 'models/ledge-opening-3d.glb']) {
      expect(fs.existsSync(path.join(dst, f)), f).toBe(true);
    }
    const ninja = parseSprite(fs.readFileSync(path.join(dst, 'characters/ninja/ninja.sprite.json'), 'utf8'));
    expect(ninja.tags.map((t) => t.name)).toContain('wall-run');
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
      // The Tripo-generated ninja is one mesh split into palette primitives, so material seams leave boundary edges in it and in the merged scene that contains it.
      const hasMaterialSeams = f === 'ninja.glb' || f === 'neon-rooftop-3d.glb';
      const result = validateMesh(loadMeshFromFile(path.join(modelsDir, f)), { watertight: !hasMaterialSeams });
      expect(result.errors, f).toEqual([]);
      if (hasMaterialSeams) expect(result.warnings.every((w) => w.code === 'boundary-edge'), f).toBe(true);
      else expect(result.warnings, f).toEqual([]);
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
    expect(scene.instances.some((i) => i.model === 'ledge-ninja-perch.glb')).toBe(true);
    expect(scene.instances.some((i) => i.model === 'ledge-ninja.glb')).toBe(false);
    const newModels = fs.readdirSync(modelsDir).filter((n) => n.startsWith('ledge-') && n.endsWith('.glb') && n !== 'ledge-opening-3d.glb');
    expect(newModels).toHaveLength(15);
    for (const f of [...newModels, 'tower-tall.glb', 'tower.glb', 'tower-short.glb']) {
      const result = validateMesh(loadMeshFromFile(path.join(modelsDir, f)), { watertight: true });
      expect(result.errors, f).toEqual([]);
      expect(result.warnings, f).toEqual([]);
    }
  });
  it('rigs a neutral T-pose ledge ninja and poses it into the perched bake', () => {
    const modelsDir = path.join(appDir, 'samples', 'neon-rooftop', 'models');
    const ninja = loadMeshFromFile(path.join(modelsDir, 'ledge-ninja.glb'));
    // Neutral T-pose: arms straight out along X span wider than the 1.75 m height.
    expect(ninja.bounds.size[1]).toBeCloseTo(1.75, 3);
    expect(ninja.bounds.size[0]).toBeGreaterThan(1.8);
    expect(ninja.skins).toHaveLength(1);
    expect(ninja.primitives.every((p) => p.skinned)).toBe(true);
    const rig = parseRig3d(fs.readFileSync(path.join(modelsDir, 'ledge-ninja.rig3d.json'), 'utf8'));
    expect(rig.skeleton.joints.map((j) => j.id)).toEqual(expect.arrayContaining([
      'hips', 'spine', 'neck', 'head', 'upperarm_l', 'upperarm_r', 'thigh_l', 'thigh_r',
    ]));
    const anim = parseAnim3d(fs.readFileSync(path.join(modelsDir, 'ledge-ninja.anim3d.json'), 'utf8'));
    const clip = findClip(anim, 'perch');
    expect(clip).toBeTruthy();
    expect(clip.tracks.length).toBeGreaterThan(0);
    const spanX = (pose) => {
      let min = Infinity, max = -Infinity;
      for (const prim of pose.model.primitives) {
        for (let i = 0; i < prim.positions.length; i += 3) {
          if (prim.positions[i] < min) min = prim.positions[i];
          if (prim.positions[i] > max) max = prim.positions[i];
        }
      }
      return max - min;
    };
    const rest = evaluateFrame(ninja, rig, anim, null, 0, { mesh: true, firstClip: false });
    const perch = evaluateFrame(ninja, rig, anim, 'perch', 0, { mesh: true });
    expect(spanX(rest)).toBeGreaterThan(1.8);
    expect(spanX(perch)).toBeLessThan(1.3);
  });
  it('maps an embedded palette texture onto the ledge ninja and its perched bake', () => {
    for (const file of ['ledge-ninja.glb', 'ledge-ninja-perch.glb']) {
      const ninja = loadMeshFromFile(path.join(appDir, 'samples', 'neon-rooftop', 'models', file));
      expect(ninja.images, file).toHaveLength(1);
      expect(ninja.images[0].mimeType, file).toBe('image/png');
      expect(ninja.images[0].bytes.length, file).toBeGreaterThan(0);
      expect(ninja.primitives.length, file).toBeGreaterThan(0);
      for (const prim of ninja.primitives) {
        expect(prim.material?.textured, file).toBe(true);
        expect(prim.material?.baseColorTexture?.image?.bytes.length, file).toBeGreaterThan(0);
        expect(prim.uvs?.length, file).toBeGreaterThan(0);
      }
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
