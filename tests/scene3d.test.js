import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { loadMesh } from '../shared/mesh/model.js';
import { trsMatrix, invertMat4, transformPoint } from '../shared/mesh/gltf.js';
import { validateMesh } from '../shared/mesh/validate.js';
import {
  SCENE3D_FORMAT, Scene3dError, createScene3d, parseScene3d, stringifyScene3d, normalizeRef, resolveSceneRef,
  validateScene3d, describeScene3d, sceneRefForPath, addSceneInstance, updateSceneInstance, replaceSceneInstanceModel,
  duplicateSceneInstances, removeSceneInstances, addSceneCollider, updateSceneCollider, removeSceneCollider,
  addSceneLod, updateSceneLod, removeSceneLod, transformSceneInstances,
} from '../shared/scene3d/model.js';
import { collisionReport, computeCollider, shapesIntersect, instanceBounds } from '../shared/scene3d/collision.js';
import { lodReport, selectLod, sortLevels } from '../shared/scene3d/lod.js';
import {
  EXPORT_FORMAT, sceneContext, composeScene, assembleSceneGLB, exportScene,
} from '../shared/scene3d/export.js';
import { ENGINES } from '../server/projects.mjs';
import { cubeGLB, cubeGLTF, cubeOBJ, TEXTURE_BYTES, TEXTURE_PNG_SOLID } from './helpers/mesh-fixtures.js';
import { skinnedGLB, barRig, anim3d, cleanSpinClip } from './helpers/rig3d-fixtures.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, '..', 'bin', 'scene.mjs');
const FBX_CUBE = path.join(HERE, 'fixtures', 'cube.fbx');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'scene3d-test-'));
const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
const near = (v, d = 6) => Number(Number(v).toFixed(d));
const codes = (res, kind = 'errors') => res[kind].map((e) => e.code);

function put(dir, rel, data) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, data);
  return abs;
}

function baseScene() {
  return {
    format: SCENE3D_FORMAT,
    units: 'm',
    instances: [
      { id: 'a', name: 'Cube A', model: 'models/cube.glb', transform: { p: [0, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] }, visible: true },
      { id: 'b', name: 'Cube B', model: 'models/cube.glb', transform: { p: [3, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] }, visible: true },
    ],
    collision: [
      { id: 'a_box', instance: 'a', type: 'box' },
      { id: 'b_box', instance: 'b', type: 'box' },
    ],
    lods: [],
    meta: { name: 'Test scene' },
  };
}

function makeProject(mutate = null, opts = {}) {
  const dir = tmp();
  put(dir, path.join('models', 'cube.glb'), cubeGLB());
  put(dir, path.join('models', 'low.glb'), cubeGLB({ openBox: true }));
  const scene = baseScene();
  if (opts.scene) Object.assign(scene, opts.scene);
  if (mutate) mutate(scene, dir);
  const file = put(dir, 'main.scene3d.json', JSON.stringify(scene, null, 2));
  return { dir, file, scene };
}

describe('scene3d format', () => {
  it('creates, parses, orders and round-trips a scene3d document', () => {
    const fresh = createScene3d();
    expect(fresh).toEqual({ format: SCENE3D_FORMAT, units: 'm', instances: [], collision: [], lods: [], meta: {} });
    const doc = baseScene();
    const text = stringifyScene3d(doc);
    expect(text.indexOf('"format"')).toBeLessThan(text.indexOf('"units"'));
    expect(text.indexOf('"units"')).toBeLessThan(text.indexOf('"instances"'));
    expect(text.indexOf('"instances"')).toBeLessThan(text.indexOf('"collision"'));
    expect(text.indexOf('"collision"')).toBeLessThan(text.indexOf('"lods"'));
    expect(parseScene3d(text)).toEqual(parseScene3d(doc));
    expect(parseScene3d(text).meta).toEqual({ name: 'Test scene' });
  });

  it('fills identity transforms and visible defaults without hiding bad values', () => {
    const doc = parseScene3d({
      format: SCENE3D_FORMAT,
      instances: [{ id: 'a', model: 'models/cube.glb' }, { id: 'b', model: 'models/cube.glb', visible: false, transform: { p: [1, 2, 3] } }],
    });
    expect(doc.units).toBe('m');
    expect(doc.collision).toEqual([]);
    expect(doc.lods).toEqual([]);
    expect(doc.instances[0].transform).toEqual({ p: [0, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] });
    expect(doc.instances[0].visible).toBe(true);
    expect(doc.instances[1].visible).toBe(false);
    expect(doc.instances[1].transform).toEqual({ p: [1, 2, 3], r: [0, 0, 0, 1], s: [1, 1, 1] });
  });

  it('rejects wrong formats and malformed JSON with clear codes', () => {
    try { parseScene3d('{"format":"cosprite/scene@1"}'); } catch (e) { expect(e).toBeInstanceOf(Scene3dError); expect(e.code).toBe('bad-format'); }
    expect(() => parseScene3d('{"format":"cosprite/scene@1"}')).toThrow(/expected format/);
    expect(() => parseScene3d('{not json')).toThrow(/invalid scene3d JSON/);
    expect(() => parseScene3d([])).toThrow(/scene3d must be a JSON object/);
  });

  it('normalises relative references and rejects absolute or escaping ones', () => {
    expect(normalizeRef('models/hero.glb')).toEqual({ ok: true, path: 'models/hero.glb' });
    expect(normalizeRef('models/../models/hero.glb')).toEqual({ ok: true, path: 'models/hero.glb' });
    expect(normalizeRef('models\\hero.glb')).toEqual({ ok: true, path: 'models/hero.glb' });
    expect(normalizeRef('../secret.glb')).toMatchObject({ ok: false, code: 'escaping-ref' });
    expect(normalizeRef('/etc/passwd')).toMatchObject({ ok: false, code: 'absolute-ref' });
    expect(normalizeRef('https://example.test/hero.glb')).toMatchObject({ ok: false, code: 'absolute-ref' });
    expect(normalizeRef('models/a\0b.glb')).toMatchObject({ ok: false, code: 'bad-ref' });
    expect(normalizeRef('')).toMatchObject({ ok: false, code: 'bad-ref' });
  });

  it('resolves references relative to the scene folder and rejects escapes', () => {
    expect(resolveSceneRef('scenes/demo.scene3d.json', 'models/cube.glb')).toEqual({ ok: true, path: 'scenes/models/cube.glb' });
    expect(resolveSceneRef('demo.scene3d.json', 'models/../models/cube.glb')).toEqual({ ok: true, path: 'models/cube.glb' });
    expect(resolveSceneRef('scenes/demo.scene3d.json', '../secret.glb')).toMatchObject({ ok: false, code: 'escaping-ref' });
    expect(resolveSceneRef('scenes/demo.scene3d.json', '/abs/cube.glb')).toMatchObject({ ok: false, code: 'absolute-ref' });
    expect(resolveSceneRef('../outside/demo.scene3d.json', 'cube.glb')).toMatchObject({ ok: false, code: 'escaping-ref' });
    expect(resolveSceneRef('/outside/demo.scene3d.json', 'cube.glb')).toMatchObject({ ok: false, code: 'bad-path' });
  });

  it('describes instances, transforms and counts', () => {
    const d = describeScene3d(baseScene());
    expect(d.format).toBe(SCENE3D_FORMAT);
    expect(d.instances.map((i) => i.id)).toEqual(['a', 'b']);
    expect(d.instances[0].transform).toEqual({ p: [0, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] });
    expect(d.collision).toHaveLength(2);
  });
});

describe('scene3d validation', () => {
  it('accepts a clean scene with existing models and relative sidecars', () => {
    const { dir, file } = makeProject((scene, dir) => {
      put(dir, path.join('models', 'bar.glb'), skinnedGLB());
      put(dir, path.join('models', 'bar.rig3d.json'), JSON.stringify(barRig(), null, 2));
      put(dir, path.join('models', 'bar.anim3d.json'), JSON.stringify(anim3d([cleanSpinClip()]), null, 2));
      scene.instances.push({ id: 'bar', model: 'models/bar.glb', rig: 'models/bar.rig3d.json', clip: 'spin' });
      scene.lods.push({ id: 'a_hi', instance: 'a', model: 'models/cube.glb', maxDistance: 10 });
    });
    const ctx = sceneContext(file);
    const res = validateScene3d(parseScene3d(fs.readFileSync(file, 'utf8')), ctx);
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.warnings).toEqual([]);
    expect(res.counts).toEqual({ instances: 3, collision: 2, lods: 1 });
  });

  it('accepts OBJ and FBX model references alongside glTF', () => {
    const { dir, file } = makeProject((scene, dir) => {
      put(dir, 'models/cube.obj', cubeOBJ());
      put(dir, 'models/cube.fbx', fs.readFileSync(FBX_CUBE));
      scene.instances[0].model = 'models/cube.obj';
      scene.instances[1].model = 'models/cube.fbx';
    });
    const scene = parseScene3d(fs.readFileSync(file, 'utf8'));
    const ctx = sceneContext(file);
    const res = validateScene3d(scene, ctx);
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    for (const inst of scene.instances) {
      const model = ctx.loadModel(inst);
      expect(model.stats.triangles).toBe(12);
      expect(model.bounds.size).toEqual([1, 1, 1]);
    }
  });

  it('reports missing models, escaping references and duplicate ids', () => {
    const dir = tmp();
    put(dir, 'models/cube.glb', cubeGLB());
    const scene = baseScene();
    scene.instances[0].model = 'models/missing.glb';
    scene.instances[1].model = '../escape.glb';
    scene.instances.push({ id: 'a', model: 'models/cube.glb' });
    const file = put(dir, 'main.scene3d.json', JSON.stringify(scene));
    const res = validateScene3d(parseScene3d(scene), sceneContext(file));
    expect(res.ok).toBe(false);
    expect(codes(res)).toContain('missing-model');
    expect(codes(res)).toContain('escaping-ref');
    expect(codes(res)).toContain('duplicate-instance');
    expect(res.errors.find((e) => e.code === 'missing-model').path).toBe('instances[0].model');
    expect(res.errors.find((e) => e.code === 'escaping-ref').path).toBe('instances[1].model');
  });

  it('reports bad transforms, collider references and shape specs', () => {
    const { file } = makeProject((scene) => {
      scene.instances[0].transform = { p: [0, 0], r: [0, 0, 0, 0], s: [1, 1, 1] };
      scene.collision = [
        { id: 'c1', instance: 'ghost', type: 'box' },
        { id: 'c2', instance: 'a', type: 'capsule' },
        { id: 'c3', instance: 'a', type: 'box', size: [0, 1, 1] },
        { id: 'c4', instance: 'a', type: 'sphere', radius: -1 },
        { id: 'c5', instance: 'a', type: 'convex', points: [[0, 0, 0], [1, 0, 0]] },
        { id: 'c2', instance: 'a', type: 'box' },
      ];
    });
    const res = validateScene3d(parseScene3d(fs.readFileSync(file, 'utf8')), sceneContext(file));
    expect(res.ok).toBe(false);
    for (const code of ['bad-transform', 'collider-instance', 'bad-collider-type', 'bad-collider-size', 'bad-collider-radius', 'bad-collider-points', 'duplicate-collider']) {
      expect(codes(res), code).toContain(code);
    }
  });

  it('reports missing rigs, sidecars and unknown clips', () => {
    const dir = tmp();
    put(dir, 'models/bar.glb', skinnedGLB());
    put(dir, 'models/bar.rig3d.json', JSON.stringify(barRig()));
    put(dir, 'models/bar.anim3d.json', JSON.stringify(anim3d([cleanSpinClip()])));
    const scene = {
      format: SCENE3D_FORMAT,
      instances: [
        { id: 'ok', model: 'models/bar.glb', rig: 'models/bar.rig3d.json', clip: 'spin' },
        { id: 'noclip', model: 'models/bar.glb', clip: 'ghost' },
        { id: 'norig', model: 'models/bar.glb', rig: 'models/none.rig3d.json' },
      ],
    };
    const file = put(dir, 'main.scene3d.json', JSON.stringify(scene));
    const res = validateScene3d(parseScene3d(scene), sceneContext(file));
    expect(res.ok).toBe(false);
    expect(codes(res)).toContain('unknown-clip');
    expect(codes(res)).toContain('missing-rig');
    expect(res.errors.some((e) => e.code === 'unknown-clip' && e.path === 'instances[1].clip')).toBe(true);
  });

  it('reports LOD references, distances and duplicate distance warnings', () => {
    const { file } = makeProject((scene) => {
      scene.lods = [
        { id: 'missing', instance: 'a', model: 'models/nope.glb', maxDistance: 5 },
        { id: 'ghost', instance: 'ghost', model: 'models/cube.glb', maxDistance: 10 },
        { id: 'bad_dist', instance: 'a', model: 'models/cube.glb', maxDistance: 0 },
        { id: 'dup1', instance: 'a', model: 'models/cube.glb', maxDistance: 20 },
        { id: 'dup2', instance: 'a', model: 'models/cube.glb', maxDistance: 20 },
      ];
    });
    const res = validateScene3d(parseScene3d(fs.readFileSync(file, 'utf8')), sceneContext(file));
    expect(res.ok).toBe(false);
    for (const code of ['missing-lod-model', 'lod-instance', 'bad-lod-distance']) expect(codes(res), code).toContain(code);
    expect(codes(res, 'warnings')).toContain('duplicate-lod-distance');
  });
});

describe('scene3d collision', () => {
  it('computes box, sphere and convex colliders from known instance bounds', () => {
    const { file, scene } = makeProject((s) => {
      s.collision = [
        { id: 'a_box', instance: 'a', type: 'box' },
        { id: 'a_sphere', instance: 'a', type: 'sphere' },
        { id: 'a_sphere2', instance: 'a', type: 'sphere', radius: 0.75, center: [0, 0.25, 0] },
        { id: 'a_hull', instance: 'a', type: 'convex' },
        { id: 'a_hull4', instance: 'a', type: 'convex', points: [[-0.5, 0, -0.5], [0.5, 0, -0.5], [0, 1, 0.5], [0, 0.5, 0.5]] },
        { id: 'b_box', instance: 'b', type: 'box', size: [2, 2, 2] },
      ];
    });
    const report = collisionReport(scene, sceneContext(file));
    expect(report.ok).toBe(true);
    const byId = Object.fromEntries(report.colliders.map((c) => [c.id, c]));
    expect(byId.a_box.bounds.min).toEqual([-0.5, 0, -0.5]);
    expect(byId.a_box.bounds.max).toEqual([0.5, 1, 0.5]);
    expect(byId.a_box.center).toEqual([0, 0.5, 0]);
    expect(byId.a_box.size).toEqual([1, 1, 1]);
    expect(byId.a_sphere.center).toEqual([0, 0.5, 0]);
    expect(byId.a_sphere.radius).toBeCloseTo(Math.sqrt(0.75), 6);
    expect(byId.a_sphere2.center).toEqual([0, 0.75, 0]);
    expect(byId.a_sphere2.radius).toBe(0.75);
    expect(byId.a_hull.vertexCount).toBe(8);
    expect(byId.a_hull.bounds.size).toEqual([1, 1, 1]);
    expect(byId.a_hull4.vertexCount).toBe(4);
    // b is at x=3, size 2x2x2 (explicit local size centred on the mesh bounds centre [3, 0.5, 0]).
    expect(byId.b_box.center).toEqual([3, 0.5, 0]);
    expect(byId.b_box.bounds.min).toEqual([2, -0.5, -1]);
    expect(byId.b_box.bounds.max).toEqual([4, 1.5, 1]);
    expect(report.overlaps).toEqual([]);
  });

  it('detects and clears overlaps for every shape combination', () => {
    const make = (bPos, types) => {
      const { file, scene } = makeProject((s) => {
        s.instances[1].transform.p = bPos;
        s.collision = [{ id: 'ca', instance: 'a', type: types[0] }, { id: 'cb', instance: 'b', type: types[1] }];
      });
      return collisionReport(scene, sceneContext(file));
    };
    expect(make([0.75, 0, 0], ['box', 'box']).overlaps.map((o) => [o.a, o.b])).toEqual([['ca', 'cb']]);
    expect(make([1.1, 0, 0], ['box', 'box']).overlaps).toEqual([]);
    expect(make([0.75, 0, 0], ['convex', 'convex']).overlaps).toHaveLength(1);
    expect(make([1.5, 0, 0], ['convex', 'convex']).overlaps).toEqual([]);
    expect(make([0.75, 0, 0], ['convex', 'box']).overlaps).toHaveLength(1);
    expect(make([1.5, 0, 0], ['convex', 'box']).overlaps).toEqual([]);
    // sphere radius 0.6 on a and b: centre distance 1.0 < 1.2 overlaps, 1.3 does not.
    const spherePair = (x) => {
      const { file, scene } = makeProject((s) => {
        s.instances[1].transform.p = [x, 0, 0];
        s.collision = [
          { id: 'sa', instance: 'a', type: 'sphere', radius: 0.6 },
          { id: 'sb', instance: 'b', type: 'sphere', radius: 0.6 },
        ];
      });
      return collisionReport(scene, sceneContext(file));
    };
    expect(spherePair(1.0).overlaps).toHaveLength(1);
    expect(spherePair(1.3).overlaps).toEqual([]);
    // box a (x -0.5..0.5) vs sphere b radius 0.6 centred at [x, 0.5, 0]: reaches x=0.4 at x=1 (overlap), 0.6 at x=1.2 (clear).
    const boxSphere = (x) => {
      const { file, scene } = makeProject((s) => {
        s.instances[1].transform.p = [x, 0, 0];
        s.collision = [{ id: 'ba', instance: 'a', type: 'box' }, { id: 'sb', instance: 'b', type: 'sphere', radius: 0.6 }];
      });
      return collisionReport(scene, sceneContext(file));
    };
    expect(boxSphere(1.0).overlaps).toHaveLength(1);
    expect(boxSphere(1.2).overlaps).toEqual([]);
  });

  it('reports missing models as errors and skips their colliders', () => {
    const dir = tmp();
    put(dir, 'models/cube.glb', cubeGLB());
    const scene = baseScene();
    scene.instances[0].model = 'models/gone.glb';
    const file = put(dir, 'main.scene3d.json', JSON.stringify(scene));
    const report = collisionReport(scene, sceneContext(file));
    expect(report.ok).toBe(false);
    expect(codes(report)).toContain('missing-model');
    expect(report.colliders.map((c) => c.id)).toEqual(['b_box']);
  });

  it('uses identity world transforms and shape support directly', () => {
    const unit = { type: 'box', min: [0, 0, 0], max: [1, 1, 1] };
    const point = { type: 'sphere', center: [1.5, 0.5, 0.5], radius: 0.6 };
    const far = { type: 'sphere', center: [2.5, 0.5, 0.5], radius: 0.6 };
    expect(shapesIntersect(unit, point)).toBe(true);
    expect(shapesIntersect(unit, far)).toBe(false);
    const { file, scene } = makeProject();
    const bounds = instanceBounds(scene.instances[0], loadMesh(cubeGLB()));
    expect(bounds.min).toEqual([-0.5, 0, -0.5]);
    expect(computeCollider({ id: 'x', instance: 'a', type: 'box' }, scene.instances[0], loadMesh(cubeGLB())).collider.center).toEqual([0, 0.5, 0]);
  });
});

describe('scene3d LODs', () => {
  it('sorts levels and selects by distance, falling back to the last level', () => {
    const levels = [{ id: 'lo' }, { id: 'mid', maxDistance: 25 }, { id: 'hi', maxDistance: 10 }];
    expect(sortLevels(levels).map((l) => l.id)).toEqual(['hi', 'mid', 'lo']);
    expect(selectLod(levels, 0).id).toBe('hi');
    expect(selectLod(levels, 10).id).toBe('hi');
    expect(selectLod(levels, 10.5).id).toBe('mid');
    expect(selectLod(levels, 25).id).toBe('mid');
    expect(selectLod(levels, 100).id).toBe('lo');
    const bounded = [{ id: 'hi', maxDistance: 10 }, { id: 'mid', maxDistance: 25 }];
    expect(selectLod(bounded, 100).id).toBe('mid');
    expect(selectLod([], 5)).toBeNull();
  });

  it('reports triangle counts per level and picks levels at sampled distances', () => {
    const { file, scene } = makeProject((s) => {
      s.lods = [
        { id: 'cube_far', instance: 'a', model: 'models/low.glb' },
        { id: 'cube_hi', instance: 'a', model: 'models/cube.glb', maxDistance: 10 },
        { id: 'cube_lo', instance: 'a', model: 'models/low.glb', maxDistance: 25 },
      ];
    });
    const report = lodReport(scene, { ...sceneContext(file), distances: [0, 10, 11, 25, 26] });
    expect(report.ok).toBe(true);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0].instance).toBe('a');
    expect(report.groups[0].levels.map((l) => [l.id, l.triangles])).toEqual([['cube_hi', 12], ['cube_lo', 10], ['cube_far', 10]]);
    expect(report.selections.map((s) => s.lod)).toEqual(['cube_hi', 'cube_hi', 'cube_lo', 'cube_lo', 'cube_far']);
    expect(report.selections.map((s) => s.triangles)).toEqual([12, 12, 10, 10, 10]);
  });

  it('groups unnamed LOD levels under default and surfaces model load errors', () => {
    const { file, scene } = makeProject((s) => {
      s.lods = [{ id: 'shared', model: 'models/cube.glb' }];
    });
    const ctx = sceneContext(file);
    const report = lodReport(scene, { ...ctx, distances: [0] });
    expect(report.ok).toBe(true);
    expect(report.groups[0].instance).toBe('default');
    const failed = lodReport(scene, { ...ctx, loadModel: () => { throw new Error('broken mesh'); } });
    expect(failed.ok).toBe(false);
    expect(codes(failed)).toContain('lod-model-load');
    expect(failed.errors[0].message).toContain('broken mesh');
  });
});

describe('scene3d composition and export', () => {
  it('composes visible instances into world-space geometry with typed coordinates', () => {
    const { file, scene } = makeProject((s) => {
      s.instances[1].transform = { p: [3, 0, 0], r: [0, Math.SQRT1_2, 0, Math.SQRT1_2], s: [1, 1, 1] };
      s.instances.push({ id: 'hidden', model: 'models/cube.glb', transform: { p: [10, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] }, visible: false });
    });
    const composed = composeScene(scene, sceneContext(file));
    expect(composed.primitives).toHaveLength(2);
    expect(composed.stats).toEqual({ instances: 2, hidden: 1, triangles: 24, vertices: 48 });
    expect(composed.bounds.min).toEqual([-0.5, 0, -0.5]);
    expect(composed.bounds.max).toEqual([3.5, 1, 0.5]);
    // First vertex of the cube fixture is (-0.5, 0, 0.5); rotated +90° about Y -> (0.5, 0, 0.5), then p=[3,0,0].
    expect([0, 1, 2].map((i) => near(composed.primitives[1].positions[i]))).toEqual([3.5, 0, 0.5]);
  });

  it('assembles a deterministic GLB with shared meshes, instance nodes and exact bounds', () => {
    const { file, scene } = makeProject((s) => {
      s.instances.push({ id: 'hidden', model: 'models/cube.glb', transform: { p: [10, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] }, visible: false });
    });
    const ctx = sceneContext(file);
    const a = assembleSceneGLB(scene, ctx);
    const b = assembleSceneGLB(scene, ctx);
    expect(Buffer.compare(a.glb, b.glb)).toBe(0);
    expect(a.stats).toMatchObject({ instances: 2, hidden: 1, meshes: 1, triangles: 24, vertices: 48, uniqueTriangles: 12, uniqueVertices: 24 });
    expect(a.json.meshes).toHaveLength(1);
    expect(a.json.nodes.map((n) => n.name)).toEqual(['Cube A', 'Cube B']);
    expect(a.json.nodes[0].translation).toBeUndefined();
    expect(a.json.nodes[1].translation).toEqual([3, 0, 0]);
    expect(a.json.scenes[0].nodes).toEqual([0, 1]);
    const parsed = loadMesh(a.glb);
    expect(parsed.stats).toMatchObject({ nodes: 2, meshes: 1, triangles: 24, vertices: 48 });
    expect(parsed.bounds.min).toEqual([-0.5, 0, -0.5]);
    expect(parsed.bounds.max).toEqual([3.5, 1, 0.5]);
    expect(parsed.bounds.size).toEqual([4, 1, 1]);
    expect(a.json.images).toBeUndefined();
    expect(a.json.textures).toBeUndefined();
    expect(a.json.samplers).toBeUndefined();
    expect(a.json.materials[0].pbrMetallicRoughness.baseColorTexture).toBeUndefined();
  });

  it('handles .gltf models and scales instance nodes in the assembled GLB', () => {
    const dir = tmp();
    put(dir, 'models/cube.gltf', cubeGLTF());
    const scene = {
      format: SCENE3D_FORMAT,
      instances: [
        { id: 'g', model: 'models/cube.gltf', transform: { p: [0, 0, 0], r: [0, 0, 0, 1], s: [2, 2, 2] } },
      ],
    };
    const file = put(dir, 'main.scene3d.json', JSON.stringify(scene));
    const ctx = sceneContext(file);
    const assembled = assembleSceneGLB(scene, ctx);
    const parsed = loadMesh(assembled.glb);
    expect(parsed.bounds.min).toEqual([-1, 0, -1]);
    expect(parsed.bounds.max).toEqual([1, 2, 1]);
    expect(parsed.bounds.size).toEqual([2, 2, 2]);
  });

  it('exports unit normals for non-unit and non-uniform instance scales that pass mesh validation', () => {
    const { dir, file } = makeProject((s) => {
      s.instances[0].transform = { p: [0, 0, 0], r: [0, 0, 0, 1], s: [2, 0.5, 3] };
      s.instances[1].transform = { p: [3, 0, 0], r: [0, Math.SQRT1_2, 0, Math.SQRT1_2], s: [0.5, 2, 1] };
    });
    const out = path.join(dir, 'scaled.glb');
    const report = exportScene(file, out);
    expect(report.ok).toBe(true);
    const model = loadMesh(fs.readFileSync(out));
    const validation = validateMesh(model);
    expect(validation.ok).toBe(true);
    expect(validation.errors).toEqual([]);
    for (const prim of model.primitives) {
      for (let i = 0; i < prim.normals.length; i += 3) {
        expect(Math.hypot(prim.normals[i], prim.normals[i + 1], prim.normals[i + 2])).toBeCloseTo(1, 5);
      }
    }
    const composed = composeScene(parseScene3d(fs.readFileSync(file, 'utf8')), sceneContext(file));
    for (const prim of composed.primitives) {
      for (let i = 0; i < prim.normals.length; i += 3) {
        expect(Math.hypot(prim.normals[i], prim.normals[i + 1], prim.normals[i + 2])).toBeCloseTo(1, 5);
      }
    }
  });

  it('writes a single GLB file deterministically and rejects invalid scenes without writing', () => {
    const { dir, file } = makeProject();
    const out = path.join(dir, 'out', 'prefab.glb');
    const r1 = exportScene(file, out);
    expect(r1.ok).toBe(true);
    expect(r1.errors).toEqual([]);
    expect(r1.mode).toBe('glb');
    expect(r1.files).toEqual([out]);
    expect(fs.existsSync(out)).toBe(true);
    const first = fs.readFileSync(out);
    const parsed = loadMesh(first);
    expect(parsed.stats.triangles).toBe(24);
    expect(parsed.bounds.min).toEqual([-0.5, 0, -0.5]);
    expect(parsed.bounds.max).toEqual([3.5, 1, 0.5]);
    const r2 = exportScene(file, out);
    expect(r2.ok).toBe(true);
    expect(Buffer.compare(first, fs.readFileSync(out))).toBe(0);

    const badFile = put(dir, 'bad.scene3d.json', JSON.stringify({
      format: SCENE3D_FORMAT,
      instances: [{ id: 'x', model: 'models/missing.glb' }],
    }));
    const badOut = path.join(dir, 'bad.glb');
    const bad = exportScene(badFile, badOut);
    expect(bad.ok).toBe(false);
    expect(codes(bad)).toContain('missing-model');
    expect(fs.existsSync(badOut)).toBe(false);
  });

  it('exports a textured scene to GLB with images, textures, samplers and baseColorTexture', () => {
    const dir = tmp();
    put(dir, 'models/cube.glb', cubeGLB({ textured: true, texture: 'solid', wrapS: 33071, wrapT: 33648 }));
    const scene = {
      format: SCENE3D_FORMAT, units: 'm',
      instances: [
        { id: 'a', model: 'models/cube.glb' },
        { id: 'b', model: 'models/cube.glb', transform: { p: [3, 0, 0] } },
      ],
    };
    const file = put(dir, 'main.scene3d.json', JSON.stringify(scene));
    const out = path.join(dir, 'out', 'textured.glb');
    const report = exportScene(file, out);
    expect(report.ok).toBe(true);
    expect(report.stats).toMatchObject({ materials: 1, images: 1, textures: 1, samplers: 1 });
    const model = loadMesh(fs.readFileSync(out));
    expect(model.json.images).toEqual([{ bufferView: expect.any(Number), mimeType: 'image/png' }]);
    expect(model.json.images[0].uri).toBeUndefined();
    expect(model.json.textures).toEqual([{ source: 0, sampler: 0 }]);
    expect(model.json.samplers).toEqual([{ wrapS: 33071, wrapT: 33648 }]);
    expect(model.json.materials).toHaveLength(1);
    expect(model.json.materials[0].pbrMetallicRoughness.baseColorTexture).toEqual({ index: 0 });
    const prim = model.primitives[0];
    expect(prim.uvs).toBeTruthy();
    expect(prim.material.baseColorTexture).toMatchObject({
      index: 0, texCoord: 0, imageIndex: 0, wrapS: 33071, wrapT: 33648,
    });
    expect(prim.material.baseColorTexture.image.mimeType).toBe('image/png');
    expect(Buffer.from(prim.material.baseColorTexture.image.bytes)).toEqual(TEXTURE_PNG_SOLID);
  });

  it('preserves sampler filters, texCoord, texture transform and external .gltf images', () => {
    const dir = tmp();
    const doc = JSON.parse(cubeGLTF({ textured: true, texture: 'split', textureStorage: 'uri' }));
    doc.textures = [{ source: 0, sampler: 0, name: 'splitTex' }];
    doc.samplers = [{ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33648 }];
    doc.materials[0].pbrMetallicRoughness.baseColorTexture = {
      index: 0,
      texCoord: 1,
      extensions: {
        KHR_texture_transform: { offset: [0.25, 0.5], scale: [2, 2], rotation: 0.5, texCoord: 1 },
      },
    };
    put(dir, 'models/cube.gltf', JSON.stringify(doc, null, 2));
    put(dir, 'models/tex.png', TEXTURE_BYTES.split);
    const scene = {
      format: SCENE3D_FORMAT, units: 'm',
      instances: [{ id: 'a', model: 'models/cube.gltf' }],
    };
    const file = put(dir, 'main.scene3d.json', JSON.stringify(scene));
    const report = exportScene(file, path.join(dir, 'textured.glb'));
    expect(report.ok).toBe(true);
    const model = loadMesh(fs.readFileSync(report.glb));
    expect(model.json.images).toHaveLength(1);
    expect(model.json.images[0].mimeType).toBe('image/png');
    expect(model.json.images[0].uri).toBeUndefined();
    expect(model.json.textures).toEqual([{ source: 0, sampler: 0, name: 'splitTex' }]);
    expect(model.json.samplers).toEqual([{ wrapS: 33071, wrapT: 33648, magFilter: 9729, minFilter: 9987 }]);
    expect(model.json.materials[0].pbrMetallicRoughness.baseColorTexture).toEqual({
      index: 0,
      texCoord: 1,
      extensions: {
        KHR_texture_transform: { offset: [0.25, 0.5], scale: [2, 2], rotation: 0.5, texCoord: 1 },
      },
    });
    expect(model.json.extensionsUsed).toEqual(['KHR_texture_transform']);
    const base = model.materials[0].baseColorTexture;
    expect(base).toMatchObject({ texCoord: 1, wrapS: 33071, wrapT: 33648, magFilter: 9729, minFilter: 9987 });
    expect(base.transform).toEqual({ offset: [0.25, 0.5], scale: [2, 2], rotation: 0.5, texCoord: 1 });
    expect(Buffer.from(base.image.bytes)).toEqual(TEXTURE_BYTES.split);
  });

  it('deduplicates images, textures and samplers but keeps materials with different textures apart', () => {
    const dir = tmp();
    put(dir, 'models/solid.glb', cubeGLB({ textured: true, texture: 'solid', wrapS: 33071, wrapT: 33648 }));
    put(dir, 'models/solid-copy.glb', cubeGLB({ textured: true, texture: 'solid', wrapS: 33071, wrapT: 33648 }));
    put(dir, 'models/split.glb', cubeGLB({ textured: true, texture: 'split', wrapS: 33071, wrapT: 33648 }));
    const scene = {
      format: SCENE3D_FORMAT, units: 'm',
      instances: [
        { id: 'a', model: 'models/solid.glb' },
        { id: 'b', model: 'models/solid-copy.glb', transform: { p: [2, 0, 0] } },
        { id: 'c', model: 'models/split.glb', transform: { p: [4, 0, 0] } },
      ],
    };
    const file = put(dir, 'main.scene3d.json', JSON.stringify(scene));
    const assembled = assembleSceneGLB(scene, sceneContext(file));
    expect(assembled.json.images).toHaveLength(2);
    expect(assembled.json.textures).toHaveLength(2);
    expect(assembled.json.samplers).toHaveLength(1);
    expect(assembled.json.materials).toHaveLength(2);
    expect(assembled.json.materials.map((m) => m.name)).toEqual(['textured', 'textured']);
    const textureRefs = assembled.json.materials.map((m) => m.pbrMetallicRoughness.baseColorTexture.index);
    expect(new Set(textureRefs).size).toBe(2);
    expect(assembled.json.textures.map((t) => t.sampler)).toEqual([0, 0]);
    const model = loadMesh(assembled.glb);
    const bytesByMaterial = new Map(model.primitives.map((p) => [p.materialIndex, Buffer.from(p.material.baseColorTexture.image.bytes)]));
    expect(bytesByMaterial.get(0)).toEqual(TEXTURE_PNG_SOLID);
    expect(bytesByMaterial.get(1)).toEqual(TEXTURE_BYTES.split);
  });

  it('embeds in-folder external image URIs and refuses escaping ones', () => {
    const dir = tmp();
    const escaping = JSON.parse(cubeGLTF({ textured: true, texture: 'split', textureStorage: 'uri' }));
    escaping.images[0].uri = '../secret.png';
    put(dir, 'models/ok.gltf', cubeGLTF({ textured: true, texture: 'split', textureStorage: 'uri' }));
    put(dir, 'models/tex.png', TEXTURE_BYTES.split);
    put(dir, 'models/bad.gltf', JSON.stringify(escaping));
    put(dir, 'secret.png', TEXTURE_PNG_SOLID);
    const scene = {
      format: SCENE3D_FORMAT, units: 'm',
      instances: [
        { id: 'ok', model: 'models/ok.gltf' },
        { id: 'bad', model: 'models/bad.gltf', transform: { p: [2, 0, 0] } },
      ],
    };
    const file = put(dir, 'main.scene3d.json', JSON.stringify(scene));
    const out = path.join(dir, 'out.glb');
    const report = exportScene(file, out);
    expect(report.ok).toBe(true);
    const model = loadMesh(fs.readFileSync(out));
    expect(model.json.images).toHaveLength(1);
    expect(model.json.materials.map((m) => !!m.pbrMetallicRoughness.baseColorTexture)).toEqual([true, false]);
    expect(Buffer.from(model.materials[0].baseColorTexture.image.bytes)).toEqual(TEXTURE_BYTES.split);
    expect(model.materials[1].baseColorTexture).toBeNull();
  });

  it('embeds textures in engine-folder GLB exports', () => {
    const dir = tmp();
    put(dir, 'models/cube.glb', cubeGLB({ textured: true, texture: 'solid' }));
    const scene = {
      format: SCENE3D_FORMAT, units: 'm',
      instances: [{ id: 'a', model: 'models/cube.glb' }],
    };
    const file = put(dir, 'main.scene3d.json', JSON.stringify(scene));
    const outDir = path.join(dir, 'export-godot');
    const report = exportScene(file, outDir, { engine: 'godot' });
    expect(report.ok).toBe(true);
    const stub = JSON.parse(fs.readFileSync(report.stub, 'utf8'));
    expect(path.resolve(path.dirname(report.stub), stub.glb)).toBe(report.glb);
    const model = loadMesh(fs.readFileSync(report.glb));
    expect(model.json.images).toHaveLength(1);
    expect(model.json.textures).toEqual([{ source: 0 }]);
    expect(model.materials[0].baseColorTexture.index).toBe(0);
    expect(Buffer.from(model.materials[0].baseColorTexture.image.bytes)).toEqual(TEXTURE_PNG_SOLID);
  });

  it('writes engine folders following ENGINES and a scene stub manifest', () => {
    const { dir, file } = makeProject();
    for (const [engine, def] of Object.entries(ENGINES)) {
      const outDir = path.join(dir, 'export-' + engine);
      const report = exportScene(file, outDir, { engine });
      expect(report.ok, engine).toBe(true);
      expect(report.engine).toBe(engine);
      const glbPath = path.join(outDir, ...def.folders.models.split('/'), 'main.glb');
      const stubPath = path.join(outDir, ...def.folders.scenes.split('/'), 'main.scene3d.export.json');
      expect(report.files).toEqual([glbPath, stubPath]);
      expect(fs.existsSync(glbPath), `${engine} glb`).toBe(true);
      expect(fs.existsSync(stubPath), `${engine} stub`).toBe(true);
      const stub = JSON.parse(fs.readFileSync(stubPath, 'utf8'));
      expect(stub.format).toBe(EXPORT_FORMAT);
      expect(stub.engine).toBe(engine);
      expect(path.resolve(path.dirname(stubPath), stub.glb)).toBe(glbPath);
      expect(stub.nodes.map((n) => n.instance)).toEqual(['a', 'b']);
      expect(stub.collision).toHaveLength(2);
      expect(stub.stats).toMatchObject({ instances: 2, triangles: 24 });
      const parsed = loadMesh(fs.readFileSync(glbPath));
      expect(parsed.stats.triangles).toBe(24);
      expect(parsed.bounds.min).toEqual([-0.5, 0, -0.5]);
      expect(parsed.bounds.max).toEqual([3.5, 1, 0.5]);
    }
  });

  it('rejects unknown engines and non-glb file targets, and honours --dry', () => {
    const { dir, file } = makeProject();
    const unknown = path.join(dir, 'unknown-engine');
    const r = exportScene(file, unknown, { engine: 'nope' });
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain('unknown-engine');
    expect(fs.existsSync(unknown)).toBe(false);
    const jsonOut = exportScene(file, path.join(dir, 'scene.json'));
    expect(jsonOut.ok).toBe(false);
    expect(codes(jsonOut)).toContain('bad-output');
    const dryDir = path.join(dir, 'dry');
    const dry = exportScene(file, dryDir, { engine: 'godot', dry: true });
    expect(dry.ok).toBe(true);
    expect(dry.files).toHaveLength(2);
    expect(fs.existsSync(dryDir)).toBe(false);
  });
});

describe('scene CLI', () => {
  it('info and validate exit 0 on a clean scene and 1 on errors', () => {
    const { dir, file } = makeProject();
    const info = runCli(['info', file, '--json']);
    expect(info.status).toBe(0);
    const parsed = JSON.parse(info.stdout);
    expect(parsed.counts).toEqual({ instances: 2, collision: 2, lods: 0, visible: 2 });
    expect(parsed.instances.map((i) => i.triangles)).toEqual([12, 12]);
    expect(parsed.checks.ok).toBe(true);
    const ok = runCli(['validate', file]);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain('ok main.scene3d.json');

    const bad = put(dir, 'bad.scene3d.json', JSON.stringify({
      format: SCENE3D_FORMAT,
      instances: [{ id: 'x', model: 'models/missing.glb' }],
    }));
    const fail = runCli(['validate', bad]);
    expect(fail.status).toBe(1);
    expect(fail.stdout).toContain('missing-model');
    expect(runCli(['info', bad]).status).toBe(1);
  });

  it('collision reports overlaps and honours --fail-on-overlap', () => {
    const { file } = makeProject();
    const clean = runCli(['collision', file, '--json']);
    expect(clean.status).toBe(0);
    expect(JSON.parse(clean.stdout).overlaps).toEqual([]);

    const overlapFile = makeProject((s) => {
      s.instances[1].transform.p = [0.75, 0, 0];
    }).file;
    const found = runCli(['collision', overlapFile, '--json']);
    expect(found.status).toBe(0);
    const report = JSON.parse(found.stdout);
    expect(report.overlaps).toHaveLength(1);
    expect(report.overlaps[0]).toMatchObject({ a: 'a_box', b: 'b_box', instances: ['a', 'b'] });
    expect(runCli(['collision', overlapFile, '--fail-on-overlap']).status).toBe(1);
  });

  it('lod reports selection at a distance', () => {
    const { file } = makeProject((s) => {
      s.lods = [
        { id: 'cube_hi', instance: 'a', model: 'models/cube.glb', maxDistance: 10 },
        { id: 'cube_lo', instance: 'a', model: 'models/low.glb', maxDistance: 25 },
        { id: 'cube_far', instance: 'a', model: 'models/low.glb' },
      ];
    });
    const res = runCli(['lod', file, '--distance', '11', '--json']);
    expect(res.status).toBe(0);
    const report = JSON.parse(res.stdout);
    expect(report.selections).toEqual([{ instance: 'a', distance: 11, lod: 'cube_lo', triangles: 10 }]);
  });

  it('export writes engine folders and reports its stats', () => {
    const { dir, file } = makeProject();
    const outDir = path.join(dir, 'export');
    const res = runCli(['export', file, outDir, '--engine', 'godot', '--json']);
    expect(res.status).toBe(0);
    const report = JSON.parse(res.stdout);
    expect(report.ok).toBe(true);
    expect(report.engine).toBe('godot');
    expect(report.files).toEqual([
      path.join(outDir, 'art', 'models', 'main.glb'),
      path.join(outDir, 'art', 'layouts', 'main.scene3d.export.json'),
    ]);
    for (const f of report.files) expect(fs.existsSync(f), f).toBe(true);
    const textOut = path.join(dir, 'export-text');
    const textRun = runCli(['export', file, textOut, '--engine', 'none']);
    expect(textRun.status).toBe(0);
    expect(textRun.stdout).toContain('wrote');
    expect(fs.existsSync(path.join(textOut, 'models', 'main.glb'))).toBe(true);
    const guide = runCli(['export', file, path.join(dir, 'bad'), '--engine', 'nope']);
    expect(guide.status).toBe(1);
    expect(guide.stderr).toContain('unknown engine');
  });

  it('render writes a deterministic non-empty four-view PNG and a single view', () => {
    const { dir, file } = makeProject();
    const out1 = path.join(dir, 'four-a.png');
    const out2 = path.join(dir, 'four-b.png');
    const r1 = runCli(['render', file, out1, '--size', '64']);
    expect(r1.status).toBe(0);
    expect(runCli(['render', file, out2, '--size', '64']).status).toBe(0);
    expect(Buffer.compare(fs.readFileSync(out1), fs.readFileSync(out2))).toBe(0);
    const png = PNG.sync.read(fs.readFileSync(out1));
    expect([png.width, png.height]).toEqual([128, 128]);
    let opaque = 0;
    for (let i = 3; i < png.data.length; i += 4) if (png.data[i] > 0) opaque++;
    expect(opaque).toBeGreaterThan(0);

    const single = path.join(dir, 'front.png');
    expect(runCli(['render', file, single, '--view', 'front', '--size', '64']).status).toBe(0);
    expect([PNG.sync.read(fs.readFileSync(single)).width, PNG.sync.read(fs.readFileSync(single)).height]).toEqual([64, 64]);
  });

  it('render samples base colour textures by default and shades flat with --no-texture', () => {
    const dir = tmp();
    put(dir, path.join('models', 'cube.glb'), cubeGLB({ textured: true, texture: 'solid' }));
    put(dir, path.join('models', 'plain.glb'), cubeGLB());
    const sceneFor = (model) => ({
      format: SCENE3D_FORMAT, units: 'm', collision: [], lods: [], meta: {},
      instances: [{ id: 'a', model, transform: { p: [0, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] }, visible: true }],
    });
    const textured = put(dir, 'tex.scene3d.json', JSON.stringify(sceneFor('models/cube.glb')));
    const plain = put(dir, 'plain.scene3d.json', JSON.stringify(sceneFor('models/plain.glb')));
    const on = path.join(dir, 'on.png');
    const off = path.join(dir, 'off.png');
    const base = path.join(dir, 'base.png');
    expect(runCli(['render', textured, on, '--view', 'front', '--size', '64']).status).toBe(0);
    const offRun = runCli(['render', textured, off, '--view', 'front', '--size', '64', '--no-texture']);
    expect(offRun.status).toBe(0);
    expect(offRun.stderr).toBe('');
    expect(runCli(['render', plain, base, '--view', 'front', '--size', '64']).status).toBe(0);
    expect(Buffer.compare(fs.readFileSync(on), fs.readFileSync(off))).not.toBe(0);
    expect(Buffer.compare(fs.readFileSync(off), fs.readFileSync(base))).toBe(0);
    const png = PNG.sync.read(fs.readFileSync(on));
    const px = [0, 1, 2, 3].map((k) => png.data[(32 * png.width + 32) * 4 + k]);
    expect(px[2]).toBeGreaterThan(px[0]); // blue dominates the [51,102,153] texture
    expect(px[3]).toBe(255);
  });
});

describe('scene3d editing operations', () => {
  const errCode = (fn) => {
    try { fn(); return null; }
    catch (e) { return e instanceof Scene3dError ? e.code : `unexpected:${e}`; }
  };

  it('adds, updates, duplicates and removes instances without mutating the input', () => {
    const scene = parseScene3d(stringifyScene3d(baseScene()));
    const snapshot = JSON.stringify(scene);
    const added = addSceneInstance(scene, { model: 'models/cube.glb' });
    expect(JSON.stringify(scene)).toBe(snapshot);
    expect(added.instances.map((i) => i.id)).toEqual(['a', 'b', 'cube']);
    expect(added.instances[2]).toEqual({
      id: 'cube', model: 'models/cube.glb',
      transform: { p: [0, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] }, visible: true,
    });
    const second = addSceneInstance(added, { model: 'models/cube.glb' });
    expect(second.instances.map((i) => i.id)).toEqual(['a', 'b', 'cube', 'cube_2']);
    expect(second.instances[3].id).toBe(addSceneInstance(added, { model: 'models/cube.glb' }).instances[3].id);
    const explicit = addSceneInstance(scene, {
      id: 'hero', name: 'Hero', model: 'models/low.glb', transform: { p: [1, 2, 3] }, visible: false,
    });
    expect(explicit.instances[2]).toEqual({
      id: 'hero', name: 'Hero', model: 'models/low.glb',
      transform: { p: [1, 2, 3], r: [0, 0, 0, 1], s: [1, 1, 1] }, visible: false,
    });
    expect(errCode(() => addSceneInstance(scene, { id: 'a', model: 'models/cube.glb' }))).toBe('duplicate-instance');
    expect(errCode(() => addSceneInstance(scene, { model: '../escape.glb' }))).toBe('escaping-ref');
    expect(errCode(() => addSceneInstance(scene, { model: '/abs/cube.glb' }))).toBe('absolute-ref');
    expect(errCode(() => addSceneInstance(scene, { model: 'models/cube.png' }))).toBe('bad-model-format');
    expect(errCode(() => addSceneInstance(scene, { model: 'models/cube.glb', transform: { p: [1, 2] } }))).toBe('bad-transform');
    expect(errCode(() => addSceneInstance(scene, { model: 'models/cube.glb', transform: { r: [0, 0, 0, 0] } }))).toBe('bad-transform');

    const rotated = updateSceneInstance(scene, 'a', {
      name: 'Moved', visible: false, transform: { p: [1, 2, 3], r: [0, 0, Math.SQRT1_2, Math.SQRT1_2], s: [2, 2, 2] },
    });
    expect(rotated.instances[0]).toEqual({
      id: 'a', name: 'Moved', model: 'models/cube.glb',
      transform: { p: [1, 2, 3], r: [0, 0, Math.SQRT1_2, Math.SQRT1_2], s: [2, 2, 2] }, visible: false,
    });
    expect(scene.instances[0].name).toBe('Cube A');
    expect(scene.instances[0].transform.p).toEqual([0, 0, 0]);
    const partial = updateSceneInstance(rotated, 'a', { transform: { p: [4, 5, 6] } });
    expect(partial.instances[0].transform).toEqual({
      p: [4, 5, 6], r: [0, 0, Math.SQRT1_2, Math.SQRT1_2], s: [2, 2, 2],
    });
    const renamed = updateSceneInstance(partial, 'a', { name: null });
    expect(renamed.instances[0].name).toBeUndefined();
    expect(errCode(() => updateSceneInstance(scene, 'ghost', { visible: true }))).toBe('unknown-instance');
    expect(errCode(() => updateSceneInstance(scene, 'a', { transform: { s: [1, 1, 1], r: [0, 0, 0, 0] } }))).toBe('bad-transform');
    expect(updateSceneInstance(scene, 'a', { transform: { r: [0, 0, 0, 2] } }).instances[0].transform.r).toEqual([0, 0, 0, 1]);

    const replaced = replaceSceneInstanceModel(scene, 'b', 'models/low.glb');
    expect(replaced.instances[1].model).toBe('models/low.glb');
    expect(errCode(() => replaceSceneInstanceModel(scene, 'b', 'models/cube.png'))).toBe('bad-model-format');

    const withLods = addSceneLod(addSceneLod(scene, { instance: 'a', model: 'models/cube.glb', maxDistance: 10 }), { model: 'models/low.glb', maxDistance: 60 });
    const dup = duplicateSceneInstances(withLods, ['a']);
    expect(dup.instances.map((i) => i.id)).toEqual(['a', 'b', 'a_2']);
    expect(dup.instances[2]).toEqual({
      id: 'a_2', name: 'Cube A copy', model: 'models/cube.glb',
      transform: { p: [0, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] }, visible: true,
    });
    expect(dup.collision.map((c) => c.id)).toEqual(['a_box', 'b_box', 'a_2_box']);
    expect(dup.collision[2]).toEqual({ id: 'a_2_box', instance: 'a_2', type: 'box' });
    expect(dup.lods).toEqual([
      { id: 'a_lod', instance: 'a', model: 'models/cube.glb', maxDistance: 10 },
      { id: 'default_lod', model: 'models/low.glb', maxDistance: 60 },
      { id: 'a_2_lod', instance: 'a_2', model: 'models/cube.glb', maxDistance: 10 },
    ]);
    expect(duplicateSceneInstances(withLods, ['a'])).toEqual(dup);
    expect(withLods.instances.map((i) => i.id)).toEqual(['a', 'b']);

    const removed = removeSceneInstances(dup, ['a_2', 'b']);
    expect(removed.instances.map((i) => i.id)).toEqual(['a']);
    expect(removed.collision.map((c) => c.id)).toEqual(['a_box']);
    expect(removed.lods).toEqual([{ id: 'a_lod', instance: 'a', model: 'models/cube.glb', maxDistance: 10 }, { id: 'default_lod', model: 'models/low.glb', maxDistance: 60 }]);
    expect(removeSceneInstances(dup, [])).toEqual(dup);
  });

  it('edits box, sphere and convex colliders and keeps invalid data visible to validation', () => {
    const { file } = makeProject((s) => { s.collision = []; });
    const parsed = parseScene3d(fs.readFileSync(file, 'utf8'));
    let doc = addSceneCollider(parsed, { instance: 'a', type: 'box' });
    expect(doc.collision[0]).toEqual({ id: 'a_box', instance: 'a', type: 'box' });
    doc = updateSceneCollider(doc, 'a_box', { size: [2, 1, 1], center: [0, 0.5, 0] });
    doc = addSceneCollider(doc, { instance: 'a', type: 'sphere' });
    doc = updateSceneCollider(doc, 'a_sphere', { radius: 0.75, center: [0, 1, 0] });
    doc = addSceneCollider(doc, { instance: 'b', type: 'convex' });
    doc = updateSceneCollider(doc, 'b_convex', { points: [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]] });
    expect(doc.collision).toEqual([
      { id: 'a_box', instance: 'a', type: 'box', size: [2, 1, 1], center: [0, 0.5, 0] },
      { id: 'a_sphere', instance: 'a', type: 'sphere', radius: 0.75, center: [0, 1, 0] },
      { id: 'b_convex', instance: 'b', type: 'convex', points: [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]] },
    ]);
    expect(validateScene3d(doc, sceneContext(file)).ok).toBe(true);

    const cleared = updateSceneCollider(doc, 'a_box', { center: null });
    expect(cleared.collision[0]).toEqual({ id: 'a_box', instance: 'a', type: 'box', size: [2, 1, 1] });
    const switched = updateSceneCollider(cleared, 'a_box', { type: 'sphere', radius: 1 });
    expect(switched.collision[0]).toEqual({ id: 'a_box', instance: 'a', type: 'sphere', radius: 1 });
    const switchedBack = updateSceneCollider(switched, 'a_box', { type: 'box' });
    expect(switchedBack.collision[0]).toEqual({ id: 'a_box', instance: 'a', type: 'box' });
    const secondBox = addSceneCollider(doc, { instance: 'a', type: 'box' });
    expect(secondBox.collision.at(-1)).toEqual({ id: 'a_box_2', instance: 'a', type: 'box' });

    expect(codes(validateScene3d(updateSceneCollider(doc, 'a_box', { size: [0, 1, 1] }), sceneContext(file)))).toContain('bad-collider-size');
    expect(errCode(() => updateSceneCollider(doc, 'a_box', { size: [1, 1] }))).toBe('bad-collider-size');
    expect(codes(validateScene3d(updateSceneCollider(doc, 'a_sphere', { radius: -1 }), sceneContext(file)))).toContain('bad-collider-radius');
    expect(codes(validateScene3d(updateSceneCollider(doc, 'b_convex', { points: [[0, 0, 0], [1, 0, 0]] }), sceneContext(file)))).toContain('bad-collider-points');

    expect(errCode(() => addSceneCollider(doc, { instance: 'ghost', type: 'box' }))).toBe('collider-instance');
    expect(errCode(() => addSceneCollider(doc, { instance: 'a', type: 'capsule' }))).toBe('bad-collider-type');
    expect(errCode(() => addSceneCollider(doc, { id: 'a_box', instance: 'a', type: 'box' }))).toBe('duplicate-collider');
    expect(errCode(() => updateSceneCollider(doc, 'nope', { radius: 1 }))).toBe('unknown-collider');
    expect(errCode(() => removeSceneCollider(doc, 'nope'))).toBe('unknown-collider');
    const removed = removeSceneCollider(doc, 'a_box');
    expect(removed.collision.map((c) => c.id)).toEqual(['a_sphere', 'b_convex']);
    expect(doc.collision).toHaveLength(3);
  });

  it('edits LOD level lists, model references and distances with validation', () => {
    const { file } = makeProject();
    const parsed = parseScene3d(fs.readFileSync(file, 'utf8'));
    let doc = addSceneLod(parsed, { instance: 'a', model: 'models/cube.glb', maxDistance: 10 });
    doc = addSceneLod(doc, { instance: 'a', model: 'models/low.glb' });
    doc = addSceneLod(doc, { model: 'models/cube.glb', maxDistance: 50 });
    expect(doc.lods).toEqual([
      { id: 'a_lod', instance: 'a', model: 'models/cube.glb', maxDistance: 10 },
      { id: 'a_lod_2', instance: 'a', model: 'models/low.glb' },
      { id: 'default_lod', model: 'models/cube.glb', maxDistance: 50 },
    ]);
    doc = updateSceneLod(doc, 'a_lod', { model: 'models/low.glb', maxDistance: 25 });
    expect(doc.lods[0]).toEqual({ id: 'a_lod', instance: 'a', model: 'models/low.glb', maxDistance: 25 });
    doc = updateSceneLod(doc, 'a_lod_2', { maxDistance: 40, instance: 'b' });
    expect(doc.lods[1]).toEqual({ id: 'a_lod_2', instance: 'b', model: 'models/low.glb', maxDistance: 40 });
    doc = updateSceneLod(doc, 'a_lod_2', { instance: null, maxDistance: null });
    expect(doc.lods[1]).toEqual({ id: 'a_lod_2', model: 'models/low.glb' });
    expect(validateScene3d(doc, sceneContext(file)).ok).toBe(true);

    const duplicateDistance = addSceneLod(doc, { instance: 'a', model: 'models/cube.glb', maxDistance: 25 });
    expect(codes(validateScene3d(duplicateDistance, sceneContext(file)), 'warnings')).toContain('duplicate-lod-distance');
    expect(codes(validateScene3d(updateSceneLod(doc, 'a_lod', { maxDistance: 0 }), sceneContext(file)))).toContain('bad-lod-distance');
    expect(codes(validateScene3d(updateSceneLod(doc, 'a_lod', { maxDistance: -3 }), sceneContext(file)))).toContain('bad-lod-distance');
    const group = doc.lods.filter((lod) => lod.instance === 'a');
    expect(sortLevels(group).map((l) => l.id)).toEqual(['a_lod']);

    expect(errCode(() => addSceneLod(doc, { instance: 'ghost', model: 'models/cube.glb' }))).toBe('lod-instance');
    expect(errCode(() => addSceneLod(doc, { instance: 'a', model: '../escape.glb' }))).toBe('escaping-ref');
    expect(errCode(() => addSceneLod(doc, { instance: 'a', model: 'models/cube.png' }))).toBe('bad-model-format');
    expect(errCode(() => addSceneLod(doc, { id: 'a_lod', model: 'models/cube.glb' }))).toBe('duplicate-lod');
    expect(errCode(() => updateSceneLod(doc, 'a_lod', { maxDistance: '10' }))).toBe('bad-lod-distance');
    expect(errCode(() => updateSceneLod(doc, 'a_lod', { instance: 'ghost' }))).toBe('lod-instance');
    expect(errCode(() => updateSceneLod(doc, 'nope', { maxDistance: 1 }))).toBe('unknown-lod');
    expect(errCode(() => removeSceneLod(doc, 'nope'))).toBe('unknown-lod');
    const removed = removeSceneLod(doc, 'a_lod_2');
    expect(removed.lods.map((l) => l.id)).toEqual(['a_lod', 'default_lod']);
    expect(doc.lods).toHaveLength(3);
  });

  it('applies world matrices and resolves scene-folder references', () => {
    const scene = parseScene3d(stringifyScene3d(baseScene()));
    const moved = transformSceneInstances(scene, ['a'], trsMatrix([2, 5, -1]));
    expect(moved.instances[0].transform).toEqual({ p: [2, 5, -1], r: [0, 0, 0, 1], s: [1, 1, 1] });
    expect(moved.instances[1].transform.p).toEqual([3, 0, 0]);
    expect(scene.instances[0].transform.p).toEqual([0, 0, 0]);

    const scaledSource = updateSceneInstance(scene, 'a', { transform: { p: [1, 2, 3] } });
    const scaled = transformSceneInstances(scaledSource, ['a'], trsMatrix([0, 0, 0], [0, 0, 0, 1], [2, 3, 4]));
    expect(scaled.instances[0].transform).toEqual({ p: [2, 6, 12], r: [0, 0, 0, 1], s: [2, 3, 4] });

    const q = Math.SQRT1_2;
    const rotatedMatrix = trsMatrix([2, 0, 0], [0, q, 0, q], [2, 2, 2]);
    const combined = transformSceneInstances(scaledSource, ['a'], rotatedMatrix);
    const back = transformSceneInstances(combined, ['a'], invertMat4(rotatedMatrix));
    expect(back.instances[0].transform.p.map((v) => near(v, 5))).toEqual([1, 2, 3]);
    expect(back.instances[0].transform.r.map((v) => near(v, 5))).toEqual([0, 0, 0, 1]);
    expect(back.instances[0].transform.s.map((v) => near(v, 5))).toEqual([1, 1, 1]);
    const turned = transformSceneInstances(scene, ['a'], trsMatrix([0, 0, 0], [0, q, 0, q]));
    expect(near(Math.abs(turned.instances[0].transform.r[1]), 6)).toBe(near(q, 6));
    expect(near(Math.abs(turned.instances[0].transform.r[3]), 6)).toBe(near(q, 6));
    const rotatedPoint = transformPoint(rotatedMatrix, [1, 2, 3]);
    expect(combined.instances[0].transform.p.map((v) => near(v))).toEqual(rotatedPoint.map((v) => near(v)));

    expect(errCode(() => transformSceneInstances(scene, ['ghost'], trsMatrix([1, 0, 0])))).toBe('unknown-instance');
    expect(errCode(() => transformSceneInstances(scene, ['a'], [1, 2, 3]))).toBe('bad-transform');
    expect(transformSceneInstances(scene, [], trsMatrix([1, 0, 0]))).toEqual(scene);

    expect(sceneRefForPath('scenes/demo.scene3d.json', 'scenes/models/cube.glb')).toEqual({ ok: true, path: 'models/cube.glb' });
    expect(sceneRefForPath('models/demo.scene3d.json', 'models/cube.glb')).toEqual({ ok: true, path: 'cube.glb' });
    expect(sceneRefForPath('scenes/demo.scene3d.json', 'scenes/models/low.glb')).toEqual({ ok: true, path: 'models/low.glb' });
    expect(sceneRefForPath('scenes/demo.scene3d.json', 'other/cube.glb').code).toBe('escaping-ref');
    expect(sceneRefForPath('scenes/demo.scene3d.json', '/abs/cube.glb').code).toBe('absolute-ref');
    expect(sceneRefForPath('scenes/demo.scene3d.json', 'scenes').code).toBe('bad-ref');
    expect(sceneRefForPath('/abs/demo.scene3d.json', 'models/cube.glb').code).toBe('bad-path');
    expect(sceneRefForPath('../demo.scene3d.json', 'models/cube.glb').code).toBe('escaping-ref');

    const { file } = makeProject((s) => { s.instances = s.instances.slice(0, 1); s.collision = []; });
    const parsed = parseScene3d(fs.readFileSync(file, 'utf8'));
    const added = addSceneInstance(parsed, { model: 'models/low.glb', transform: { p: [1, 0, 0], r: [0, q, 0, q] } });
    const placed = transformSceneInstances(added, [added.instances[1].id], trsMatrix([2, 0, 0], [0, q, 0, q], [2, 2, 2]));
    expect(validateScene3d(placed, sceneContext(file)).ok).toBe(true);
  });

  it('round-trips edited scenes canonically and keeps them valid', () => {
    const { file } = makeProject();
    const original = parseScene3d(fs.readFileSync(file, 'utf8'));
    const originalText = JSON.stringify(original);
    let edited = addSceneInstance(original, { model: 'models/low.glb', name: 'Low cube', transform: { p: [1, 2, 3], r: [0, Math.SQRT1_2, 0, Math.SQRT1_2] } });
    const id = edited.instances.at(-1).id;
    edited = updateSceneInstance(edited, id, { transform: { s: [2, 2, 2] }, visible: true });
    edited = addSceneCollider(edited, { instance: 'a', type: 'sphere' });
    edited = updateSceneCollider(edited, 'a_sphere', { radius: 1.5, center: [0, 1, 0] });
    edited = addSceneLod(edited, { instance: id, model: 'models/cube.glb', maxDistance: 20 });
    expect(JSON.stringify(original)).toBe(originalText);
    expect(validateScene3d(edited, sceneContext(file)).ok).toBe(true);

    const text = stringifyScene3d(edited);
    const parsed = parseScene3d(text);
    expect(parsed).toEqual(JSON.parse(JSON.stringify(edited)));
    expect(parsed.instances.at(-1)).toEqual({
      id, name: 'Low cube', model: 'models/low.glb',
      transform: { p: [1, 2, 3], r: [0, Math.SQRT1_2, 0, Math.SQRT1_2], s: [2, 2, 2] }, visible: true,
    });
    expect(parsed.collision.at(-1)).toEqual({ id: 'a_sphere', instance: 'a', type: 'sphere', radius: 1.5, center: [0, 1, 0] });
    expect(parsed.lods.at(-1)).toEqual({ id: `${id}_lod`, instance: id, model: 'models/cube.glb', maxDistance: 20 });
    expect(validateScene3d(parsed, sceneContext(file)).ok).toBe(true);
    expect(stringifyScene3d(parsed)).toBe(text);
    expect(JSON.stringify(edited)).toBe(JSON.stringify(JSON.parse(stringifyScene3d(edited))));
  });
});
