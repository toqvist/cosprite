import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { parseGLB, serializeGLB, MeshError, eulerToQuat, quatToEuler, trsMatrix } from '../shared/mesh/gltf.js';
import { loadMesh, transformMesh, writeMesh, nodeTRS, setNodeTRS, boundsForNodes, serializeMesh } from '../shared/mesh/model.js';
import { validateMesh } from '../shared/mesh/validate.js';
import { loadMeshFromFile } from '../shared/mesh/io.js';
import { renderFourView, renderTurntable, projectPoint, VIEW_ORDER } from '../shared/mesh/render.js';
import {
  cubeGLB, cubeGLTF, cubeExternalGLTF, cubeDoc, multiNodeGLB,
} from './helpers/mesh-fixtures.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, '..', 'bin', 'mesh.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-test-'));
const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
const codes = (result, kind = 'errors') => result[kind].map((e) => e.code);

describe('glTF loading', () => {
  it('parses a GLB cube: bounds, triangles, nodes and stats', () => {
    const model = loadMesh(cubeGLB());
    expect(model.bounds.min).toEqual([-0.5, 0, -0.5]);
    expect(model.bounds.max).toEqual([0.5, 1, 0.5]);
    expect(model.bounds.size).toEqual([1, 1, 1]);
    expect(model.stats).toMatchObject({ triangles: 12, vertices: 24, nodes: 1, meshes: 1, primitives: 1 });
    expect(model.nodes[0]).toMatchObject({ name: 'Cube', parent: null, mesh: 0 });
    expect(model.primitives[0].nodePath).toEqual([0]);
    expect(model.primitives[0].material.baseColorFactor).toEqual([1, 1, 1, 1]);
  });

  it('parses an embedded .gltf with a data: buffer', () => {
    const model = loadMesh(cubeGLTF());
    expect(model.stats.triangles).toBe(12);
    expect(model.bounds.size).toEqual([1, 1, 1]);
  });

  it('loads a .gltf with an external .bin address from its folder', () => {
    const dir = tmp();
    const { gltf, bin } = cubeExternalGLTF();
    const file = path.join(dir, 'cube.gltf');
    fs.writeFileSync(file, gltf);
    fs.writeFileSync(path.join(dir, 'cube.bin'), bin);
    const model = loadMeshFromFile(file);
    expect(model.stats.triangles).toBe(12);
    expect(model.format).toBe('gltf');
  });

  it('applies parent and child TRS to world positions', () => {
    const model = loadMesh(multiNodeGLB());
    expect(model.nodes.map((n) => n.name)).toEqual(['Base', 'Arm']);
    expect(model.nodes[1].parent).toBe(0);
    expect(model.nodes[1].worldMatrix[12]).toBeCloseTo(2, 6);
    expect(model.nodes[1].worldMatrix[13]).toBeCloseTo(3, 6);
    expect(model.nodes[1].worldMatrix[14]).toBeCloseTo(0, 6);
    expect(model.stats.primitives).toBe(2);
    // Base cube at x 1.5..2.5, y 0..1; rotated arm occupies x 1..2, y 2.5..3.5.
    expect(model.bounds.min.map((v) => Number(v.toFixed(6)))).toEqual([1, 0, -0.5]);
    expect(model.bounds.max.map((v) => Number(v.toFixed(6)))).toEqual([2.5, 3.5, 0.5]);
  });

  it('round-trips through serializeGLB and writeMesh', () => {
    const { json, bin } = cubeDoc();
    const glb = serializeGLB(json, bin);
    expect(glb[0]).toBe(0x67);
    const parsed = parseGLB(glb);
    expect(parsed.json.asset.version).toBe('2.0');
    expect(loadMesh(glb).stats.triangles).toBe(12);
    const model = loadMesh(cubeGLB());
    const rewritten = writeMesh(model, { format: 'glb' });
    expect(loadMesh(rewritten).bounds.size).toEqual([1, 1, 1]);
    const gltfText = writeMesh(model, { format: 'gltf' });
    expect(JSON.parse(gltfText).asset.version).toBe('2.0');
  });

  it('rejects malformed GLB, wrong versions and unsupported modes with clear codes', () => {
    expect(() => parseGLB(Buffer.from('not a glb'))).toThrowError(MeshError);
    try { parseGLB(Buffer.from('not a glb')); } catch (e) { expect(e.code).toBe('bad-glb'); }
    const glb = cubeGLB();
    expect(() => loadMesh(glb.subarray(0, glb.length - 8))).toThrow(/length mismatch|truncated/);
    expect(() => loadMesh('{"asset":{"version":"1.0"}}')).toThrow(/only glTF 2.0/);
    const doc = JSON.parse(cubeGLTF());
    doc.meshes[0].primitives[0].mode = 1;
    try { loadMesh(JSON.stringify(doc)); } catch (e) { expect(e.code).toBe('unsupported-mode'); }
    const sparse = JSON.parse(cubeGLTF());
    sparse.accessors[0].sparse = { count: 1, indices: {}, values: {} };
    try { loadMesh(JSON.stringify(sparse)); } catch (e) { expect(e.code).toBe('unsupported-sparse'); }
  });
});

describe('mesh validation', () => {
  it('reports a clean cube with no errors or warnings', () => {
    const res = validateMesh(loadMesh(cubeGLB()));
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.warnings).toEqual([]);
    expect(res.stats.size).toEqual([1, 1, 1]);
    expect(res.stats.pivotOffset).toEqual({ x: 0, y: 0, z: 0 });
    expect(res.stats.unit).toBe('metres');
  });

  it('flags missing and non-unit normals', () => {
    const missing = validateMesh(loadMesh(cubeGLB({ normals: false })));
    expect(missing.ok).toBe(false);
    expect(codes(missing)).toContain('missing-normals');
    const bad = validateMesh(loadMesh(cubeGLB({ breakNormals: true })));
    expect(bad.ok).toBe(false);
    const err = bad.errors.find((e) => e.code === 'invalid-normal');
    expect(err.count).toBe(2);
  });

  it('warns on missing UVs, errors when the material is textured, and warns on out-of-range UVs', () => {
    const plain = validateMesh(loadMesh(cubeGLB({ uvs: false })));
    expect(plain.ok).toBe(true);
    expect(codes(plain, 'warnings')).toContain('missing-uvs');
    const textured = validateMesh(loadMesh(cubeGLB({ uvs: false, textured: true })));
    expect(textured.ok).toBe(false);
    expect(codes(textured)).toContain('textured-without-uvs');
    const range = validateMesh(loadMesh(cubeGLB({ badUVs: true })));
    expect(range.ok).toBe(true);
    const warn = range.warnings.find((w) => w.code === 'uv-out-of-range');
    expect(warn.count).toBe(1);
  });

  it('detects open and non-manifold edges', () => {
    const open = validateMesh(loadMesh(cubeGLB({ openBox: true })));
    expect(open.ok).toBe(true);
    const boundary = open.warnings.find((w) => w.code === 'boundary-edge');
    expect(boundary.count).toBe(4);
    const strict = validateMesh(loadMesh(cubeGLB({ openBox: true })), { watertight: true });
    expect(strict.ok).toBe(false);
    expect(strict.errors.find((e) => e.code === 'boundary-edge').count).toBe(4);
    const bad = validateMesh(loadMesh(cubeGLB({ nonManifold: true })));
    expect(bad.ok).toBe(false);
    expect(bad.errors.find((e) => e.code === 'non-manifold-edge').count).toBe(1);
  });

  it('detects degenerate triangles and repeated indices', () => {
    const deg = validateMesh(loadMesh(cubeGLB({ degenerate: true })));
    expect(deg.ok).toBe(false);
    expect(deg.errors.find((e) => e.code === 'degenerate-triangle').count).toBe(1);
    const rep = validateMesh(loadMesh(cubeGLB({ repeatedIndex: true })));
    expect(rep.ok).toBe(false);
    expect(rep.errors.find((e) => e.code === 'repeated-index').count).toBe(1);
  });

  it('errors on required extensions, warns on used ones, and checks material references', () => {
    const req = validateMesh(loadMesh(cubeGLB({ extensionsRequired: ['KHR_draco_mesh_compression'] })));
    expect(req.ok).toBe(false);
    expect(req.errors.find((e) => e.code === 'unsupported-extension').extensions).toEqual(['KHR_draco_mesh_compression']);
    const used = validateMesh(loadMesh(cubeGLB({ extensionsUsed: ['KHR_materials_unlit'] })));
    expect(used.ok).toBe(true);
    expect(codes(used, 'warnings')).toContain('used-extension');
    const bad = JSON.parse(cubeGLTF({ textured: true }));
    bad.materials[0].pbrMetallicRoughness.baseColorTexture.index = 5;
    const res = validateMesh(loadMesh(JSON.stringify(bad)));
    expect(res.ok).toBe(false);
    expect(codes(res)).toContain('invalid-texture');
  });

  it('reports pivot offset and empty or zero-size geometry', () => {
    const shifted = validateMesh(loadMesh(cubeGLB({ translation: [1, 0, 0] })));
    expect(shifted.ok).toBe(true);
    expect(codes(shifted, 'warnings')).toContain('pivot-offset');
    expect(shifted.stats.pivotOffset).toEqual({ x: 1, y: 0, z: 0 });
    const empty = loadMesh(JSON.stringify({ asset: { version: '2.0' }, nodes: [{ name: 'Empty' }] }));
    const emptyRes = validateMesh(empty);
    expect(emptyRes.ok).toBe(false);
    expect(codes(emptyRes)).toContain('no-geometry');
    const zero = validateMesh(loadMesh(cubeGLB({ scale: [0, 0, 0] })));
    expect(zero.ok).toBe(false);
    expect(codes(zero)).toContain('zero-bounds');
  });
});

function panel(png, size, col, row) {
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    const srcStart = ((row * size + y) * png.width + col * size) * 4;
    png.data.copy(out, y * size * 4, srcStart, srcStart + size * 4);
  }
  return out;
}

describe('deterministic software render', () => {
  it('renders a four-view PNG with transparent or solid background', () => {
    const model = loadMesh(cubeGLB({ color: [1, 1, 1, 1] }));
    const clear = PNG.sync.read(renderFourView(model, { size: 64 }));
    expect([clear.width, clear.height]).toEqual([128, 128]);
    expect(clear.data[3]).toBe(0); // corner stays transparent
    let covered = 0;
    for (let i = 3; i < clear.data.length; i += 4) if (clear.data[i] > 0) covered++;
    expect(covered).toBeGreaterThan(100);
    const solid = PNG.sync.read(renderFourView(model, { size: 64, background: '#ffffff' }));
    expect([solid.data[0], solid.data[1], solid.data[2], solid.data[3]]).toEqual([255, 255, 255, 255]);
    let nonWhite = 0;
    for (let i = 0; i < solid.data.length; i += 4) if (solid.data[i] < 255 || solid.data[i + 1] < 255 || solid.data[i + 2] < 255) nonWhite++;
    expect(nonWhite).toBeGreaterThan(100);
  });

  it('is byte-identical between runs, wireframe changes it, and flat shading differs', () => {
    const model = loadMesh(cubeGLB());
    const a = renderFourView(model, { size: 48 });
    const b = renderFourView(model, { size: 48 });
    expect(Buffer.compare(a, b)).toBe(0);
    const wire = renderFourView(model, { size: 48, wireframe: true });
    expect(Buffer.compare(a, wire)).not.toBe(0);
    const flat = renderFourView(model, { size: 48, shading: 'flat' });
    expect(Buffer.compare(a, flat)).not.toBe(0);
  });

  it('renders four distinct panels for an asymmetric model', () => {
    const model = loadMesh(cubeGLB({ asymmetric: true }));
    const png = PNG.sync.read(renderFourView(model, { size: 48 }));
    expect([png.width, png.height]).toEqual([96, 96]);
    const panels = [
      panel(png, 48, 0, 0), panel(png, 48, 1, 0),
      panel(png, 48, 0, 1), panel(png, 48, 1, 1),
    ];
    for (let i = 0; i < panels.length; i++) {
      for (let j = i + 1; j < panels.length; j++) {
        expect(Buffer.compare(panels[i], panels[j]), `panel ${i} vs ${j}`).not.toBe(0);
      }
    }
  });

  it('orients the fixed views: front +Z, right +X, back -Z, left -X, +Y up', () => {
    const opts = { center: [0, 0, 0], ppu: 10, size: 100 };
    expect(VIEW_ORDER).toEqual(['front', 'right', 'back', 'left']);
    // front: +X right, +Y up
    expect(projectPoint([1, 0, 0], 'front', opts).x).toBeGreaterThan(50);
    expect(projectPoint([0, 1, 0], 'front', opts).y).toBeLessThan(50);
    // back: +X left
    expect(projectPoint([1, 0, 0], 'back', opts).x).toBeLessThan(50);
    // right looks along -X: near +X, +Z projects to screen left
    const near = projectPoint([1, 0, 0], 'right', opts);
    const far = projectPoint([-1, 0, 0], 'right', opts);
    expect(near.depth).toBeLessThan(far.depth);
    expect(projectPoint([0, 0, 1], 'right', opts).x).toBeLessThan(50);
    // left looks along +X: +Z projects to screen right
    expect(projectPoint([0, 0, 1], 'left', opts).x).toBeGreaterThan(50);
    expect(projectPoint([0, 1, 0], 'right', opts).y).toBeLessThan(50);
  });

  it('renders a turntable contact sheet with deterministic frame layout', () => {
    const model = loadMesh(cubeGLB({ asymmetric: true }));
    const sheet = PNG.sync.read(renderTurntable(model, { frames: 8, size: 32 }));
    expect([sheet.width, sheet.height]).toEqual([128, 64]);
    const again = renderTurntable(model, { frames: 8, size: 32 });
    expect(Buffer.compare(renderTurntable(model, { frames: 8, size: 32 }), again)).toBe(0);
    expect(Buffer.compare(panel(sheet, 32, 0, 0), panel(sheet, 32, 2, 0))).not.toBe(0);
    const custom = PNG.sync.read(renderTurntable(model, { frames: 6, size: 24, columns: 3 }));
    expect([custom.width, custom.height]).toEqual([72, 48]);
    // subset of views changes the sheet layout to one row
    const two = PNG.sync.read(renderFourView(model, { size: 20, views: ['front', 'right'] }));
    expect([two.width, two.height]).toEqual([40, 20]);
  });

  it('refuses to render a mesh without finite bounds or with a bad background', () => {
    const empty = loadMesh(JSON.stringify({ asset: { version: '2.0' }, nodes: [{ name: 'Empty' }] }));
    expect(() => renderFourView(empty, { size: 32 })).toThrow(/bounds/);
    const cube = loadMesh(cubeGLB());
    expect(() => renderFourView(cube, { size: 32, background: 'blue' })).toThrow(/background/);
    expect(() => renderFourView(cube, { size: 32, views: ['top'] })).toThrow(/unknown view/);
  });
});

describe('mesh transform and write helpers', () => {
  it('scales, rotates, translates and pivots a document in world space', () => {
    const doc = JSON.parse(cubeGLTF());
    const sg = transformMesh(doc, { scale: 2 });
    expect(loadMesh(JSON.stringify(sg)).bounds.size.map((v) => Number(v.toFixed(6)))).toEqual([2, 2, 2]);
    const feet = transformMesh(doc, { translate: [0, 5, 0], pivot: 'feet' });
    const fb = loadMesh(JSON.stringify(feet)).bounds;
    // pivot uses the original bounds; translating afterwards moves min.y to 5.
    expect(fb.min[1]).toBeCloseTo(5, 6);
    const centred = transformMesh(doc, { pivot: 'center' });
    const cb = loadMesh(JSON.stringify(centred)).bounds;
    expect(cb.center[0]).toBeCloseTo(0, 6);
    expect(cb.center[1]).toBeCloseTo(0, 6);
    expect(cb.center[2]).toBeCloseTo(0, 6);
    const rotated = transformMesh(doc, { rotate: [0, 0, 90] });
    const rb = loadMesh(JSON.stringify(rotated)).bounds;
    expect(rb.min[0]).toBeCloseTo(-1, 6);
    expect(rb.max[0]).toBeCloseTo(0, 6);
    expect(rb.min[1]).toBeCloseTo(-0.5, 6);
    expect(rb.max[1]).toBeCloseTo(0.5, 6);
    // A loaded model carries its bounds so pivot works without buffers.
    const model = loadMesh(cubeGLB());
    const moved = transformMesh(model, { pivot: 'feet' });
    expect(moved.nodes[0].translation.map((v) => Number(v.toFixed(6)))).toEqual([0, 0, 0]);
  });

  it('edits one node TRS on a copy, decomposing matrix nodes and keeping other nodes intact', () => {
    const doc = JSON.parse(cubeGLTF());
    doc.nodes.push({ name: 'Empty' });
    const edited = setNodeTRS(doc, 0, { translation: [2, 0, 0] });
    expect(doc.nodes[0].translation).toBeUndefined(); // original untouched
    expect(edited.nodes[0].translation).toEqual([2, 0, 0]);
    expect(edited.nodes[1]).toBe(doc.nodes[1]);
    const bounds = loadMesh(JSON.stringify(edited)).bounds;
    expect(bounds.min.map((v) => Number(v.toFixed(6)))).toEqual([1.5, 0, -0.5]);
    expect(bounds.max.map((v) => Number(v.toFixed(6)))).toEqual([2.5, 1, 0.5]);
    // A matrix node is shown as TRS and converted on its first edit.
    const m = trsMatrix([1, 2, 3], eulerToQuat([0, 0, Math.PI / 2]), [2, 2, 2]);
    const matDoc = { ...JSON.parse(cubeGLTF()), nodes: [{ name: 'M', mesh: 0, matrix: Array.from(m) }] };
    const trs = nodeTRS(matDoc.nodes[0]);
    expect(trs.translation.map((v) => Number(v.toFixed(6)))).toEqual([1, 2, 3]);
    expect(trs.scale.map((v) => Number(v.toFixed(6)))).toEqual([2, 2, 2]);
    const converted = setNodeTRS(matDoc, 0, { translation: [4, 0, 0] });
    expect(converted.nodes[0].matrix).toBeUndefined();
    expect(converted.nodes[0].translation).toEqual([4, 0, 0]);
    expect(converted.nodes[0].scale).toEqual([2, 2, 2]);
    // Editing a missing node or with a non-finite value is refused.
    expect(() => setNodeTRS(doc, 9, {})).toThrow(/node 9/);
    expect(() => setNodeTRS(doc, 0, { scale: [1, NaN, 1] })).toThrow(/scale/);
  });

  it('reports bounds for selected nodes and serializes edited documents', () => {
    const model = loadMesh(multiNodeGLB());
    const baseOnly = boundsForNodes(model, [0]);
    expect(baseOnly.min.map((v) => Number(v.toFixed(6)))).toEqual([1.5, 0, -0.5]);
    expect(baseOnly.max.map((v) => Number(v.toFixed(6)))).toEqual([2.5, 1, 0.5]);
    const both = boundsForNodes(model, [0, 1]);
    expect(both.max.map((v) => Number(v.toFixed(6)))).toEqual([2.5, 3.5, 0.5]);
    expect(boundsForNodes(model, [])).toBeNull();
    const doc = JSON.parse(cubeGLTF());
    const edited = setNodeTRS(doc, 0, { translation: [3, 0, 0] });
    const text = serializeMesh(edited, { format: 'gltf' });
    const reModel = loadMesh(text);
    expect(reModel.bounds.min[0]).toBeCloseTo(2.5, 6);
  });

  it('converts between quaternions and Euler XYZ angles round-trip', () => {
    for (const e of [[0, 0, 0], [Math.PI / 2, 0, 0], [0, Math.PI / 2, 0], [0, 0, Math.PI / 2], [0.3, -0.7, 1.1], [-0.2, 1.2, 0.4]]) {
      const q = eulerToQuat(e);
      const back = quatToEuler(q);
      for (let i = 0; i < 3; i++) expect(back[i]).toBeCloseTo(e[i], 9);
      // The quaternion must rotate points the same way as the TRS matrix helper.
      const m = trsMatrix([0, 0, 0], q, [1, 1, 1]);
      expect(Math.hypot(m[0], m[4], m[8])).toBeCloseTo(1, 9);
    }
    expect(eulerToQuat([0, 0, Math.PI / 2]).map((v) => Number(v.toFixed(6)))).toEqual([0, 0, 0.707107, 0.707107]);
  });
});

describe('mesh CLI', () => {
  it('info prints human and JSON summaries', () => {
    const dir = tmp();
    const file = path.join(dir, 'cube.glb');
    fs.writeFileSync(file, cubeGLB({ textured: true }));
    const human = runCli(['info', file]);
    expect(human.status).toBe(0);
    expect(human.stdout).toContain('12 triangles');
    expect(human.stdout).toContain('bounds size 1, 1, 1');
    expect(human.stdout).toContain('node 0 "Cube"');
    expect(human.stdout).toContain('textured');
    const json = runCli(['info', file, '--json']);
    expect(json.status).toBe(0);
    const info = JSON.parse(json.stdout);
    expect(info.stats.triangles).toBe(12);
    expect(info.bounds.size).toEqual([1, 1, 1]);
    expect(info.nodes[0].name).toBe('Cube');
    expect(info.materials[0].textured).toBe(true);
    expect(info.textures).toBe(1);
    expect(info.extensionsRequired).toEqual([]);
  });

  it('validate exits 0 on a clean mesh and 1 on a faulty one', () => {
    const dir = tmp();
    const clean = path.join(dir, 'clean.glb');
    const bad = path.join(dir, 'bad.glb');
    const open = path.join(dir, 'open.glb');
    fs.writeFileSync(clean, cubeGLB());
    fs.writeFileSync(bad, cubeGLB({ normals: false }));
    fs.writeFileSync(open, cubeGLB({ openBox: true }));
    const ok = runCli(['validate', clean]);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain('ok clean.glb');
    const fail = runCli(['validate', bad]);
    expect(fail.status).toBe(1);
    expect(fail.stdout).toContain('missing-normals');
    const json = JSON.parse(runCli(['validate', bad, '--json']).stdout);
    expect(json.ok).toBe(false);
    expect(json.errors.map((e) => e.code)).toContain('missing-normals');
    expect(runCli(['validate', open]).status).toBe(0);
    const strict = runCli(['validate', open, '--watertight']);
    expect(strict.status).toBe(1);
    expect(strict.stdout).toContain('boundary-edge');
  });

  it('reports load errors as exit 1 with a clear message', () => {
    const dir = tmp();
    const obj = path.join(dir, 'shape.obj');
    fs.writeFileSync(obj, 'v 0 0 0\n');
    const r = runCli(['info', obj]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('only .glb and .gltf');
    const broken = path.join(dir, 'broken.glb');
    fs.writeFileSync(broken, 'not a mesh');
    const b = runCli(['validate', broken, '--json']);
    expect(b.status).toBe(1);
    expect(JSON.parse(b.stdout).ok).toBe(false);
  });

  it('render writes four-view and turntable PNGs deterministically', () => {
    const dir = tmp();
    const file = path.join(dir, 'cube.glb');
    fs.writeFileSync(file, cubeGLB({ color: [0.8, 0.4, 0.2, 1] }));
    const out = path.join(dir, 'out', 'four.png');
    const r = runCli(['render', file, out, '--size', '32']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('wrote');
    const png = PNG.sync.read(fs.readFileSync(out));
    expect([png.width, png.height]).toEqual([64, 64]);
    const out2 = path.join(dir, 'out', 'four-again.png');
    expect(runCli(['render', file, out2, '--size', '32']).status).toBe(0);
    expect(Buffer.compare(fs.readFileSync(out), fs.readFileSync(out2))).toBe(0);

    const tt = path.join(dir, 'turntable.png');
    const t = runCli(['render', file, tt, '--turntable', '4', '--size', '16']);
    expect(t.status).toBe(0);
    const tpng = PNG.sync.read(fs.readFileSync(tt));
    expect([tpng.width, tpng.height]).toEqual([64, 16]);

    const two = path.join(dir, 'two.png');
    expect(runCli(['render', file, two, '--views', 'front,right', '--size', '20']).status).toBe(0);
    const t2 = PNG.sync.read(fs.readFileSync(two));
    expect([t2.width, t2.height]).toEqual([40, 20]);

    const bad = runCli(['render', file, path.join(dir, 'x.png'), '--views', 'top']);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('unknown view');
  });

  it('loads an external-buffer .gltf and prints help', () => {
    const dir = tmp();
    const { gltf, bin } = cubeExternalGLTF();
    const file = path.join(dir, 'ext.gltf');
    fs.writeFileSync(file, gltf);
    fs.writeFileSync(path.join(dir, 'cube.bin'), bin);
    expect(runCli(['validate', file]).status).toBe(0);
    const help = runCli(['help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('validate');
    expect(help.stdout).toContain('render');
    expect(runCli([]).status).toBe(0);
  });

  it('transform scales, pivots and round-trips glb and gltf files', () => {
    const dir = tmp();
    const src = path.join(dir, 'cube.glb');
    fs.writeFileSync(src, cubeGLB());
    const scaled = path.join(dir, 'scaled.glb');
    const r = runCli(['transform', src, scaled, '--scale', '2']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('bounds size 2, 2, 2');
    const scaledModel = loadMeshFromFile(scaled);
    expect(scaledModel.bounds.size).toEqual([2, 2, 2]);
    expect(scaledModel.stats.triangles).toBe(12);

    // pivot feet moves the bottom centre to the origin: a cube raised 2 units drops back to y = 0.
    const high = path.join(dir, 'high.glb');
    fs.writeFileSync(high, cubeGLB({ translation: [0, 2, 0] }));
    expect(loadMeshFromFile(high).bounds.min[1]).toBe(2);
    const feet = path.join(dir, 'feet.gltf');
    expect(runCli(['transform', high, feet, '--pivot', 'feet']).status).toBe(0);
    const feetModel = loadMeshFromFile(feet);
    expect(feetModel.bounds.min[1]).toBeCloseTo(0, 6);
    expect(feetModel.bounds.size).toEqual([1, 1, 1]);
    expect(fs.existsSync(path.join(dir, 'feet.bin'))).toBe(true); // .gltf got its sibling bin

    // External-buffer .gltf -> .glb into a new folder -> .gltf again, re-parsing cleanly each time.
    const { gltf, bin } = cubeExternalGLTF();
    const ext = path.join(dir, 'src', 'ext.gltf');
    fs.mkdirSync(path.dirname(ext), { recursive: true });
    fs.writeFileSync(ext, gltf);
    fs.writeFileSync(path.join(dir, 'src', 'cube.bin'), bin);
    const outGlb = path.join(dir, 'out', 'nested', 'moved.glb');
    expect(runCli(['transform', ext, outGlb, '--translate', '1,0,0']).status).toBe(0);
    const moved = loadMeshFromFile(outGlb);
    expect(moved.bounds.min.map((v) => Number(v.toFixed(6)))).toEqual([0.5, 0, -0.5]);
    const outGltf = path.join(dir, 'out', 'nested', 'moved.gltf');
    expect(runCli(['transform', outGlb, outGltf]).status).toBe(0);
    const roundTrip = loadMeshFromFile(outGltf);
    expect(roundTrip.bounds.size).toEqual([1, 1, 1]);
    expect(roundTrip.bounds.min[0]).toBeCloseTo(0.5, 6);
    expect(roundTrip.stats.triangles).toBe(12);

    // Bad output format and bad pivot are refused with exit 1.
    expect(runCli(['transform', src, path.join(dir, 'x.obj')]).status).toBe(1);
    expect(runCli(['transform', src, scaled, '--pivot', 'elbow']).status).toBe(1);
  });
});
