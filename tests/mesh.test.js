import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { parseGLB, readAccessor, serializeGLB, MeshError, eulerToQuat, quatToEuler, trsMatrix } from '../shared/mesh/gltf.js';
import {
  loadMesh, transformMesh, writeMesh, nodeTRS, setNodeTRS, boundsForNodes, serializeMesh,
  addPrimitiveNode, duplicateNode, deleteNodes, applyWorldTransform,
  setMaterial, addMaterialForNode, setMaterialBaseColorTexture, resolveModelUri, relativeModelUri,
  moveVertices, deleteFaces, duplicateFaces, mirrorFaces, transformUVs, offsetUVs, scaleUVs, rotateUVs,
} from '../shared/mesh/model.js';
import { validateMesh } from '../shared/mesh/validate.js';
import { loadMeshFromFile, loadMeshFromFileAsync, writeMeshToFile } from '../shared/mesh/io.js';
import { DRACO_EXT, KTX2_EXT } from '../shared/mesh/extension-constants.js';
import { renderFourView, renderTurntable, projectPoint, VIEW_ORDER } from '../shared/mesh/render.js';
import {
  cubeGLB, cubeGLTF, cubeExternalGLTF, cubeDoc, multiNodeGLB, cubeGeometry, cubeOBJ, cubeMTL,
  cubeKTX2GLB, sparseCubeGLB,
  TEXTURE_BYTES, TEXTURE_PNG_SOLID, TEXTURE_JPEG_SOLID,
} from './helpers/mesh-fixtures.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, '..', 'bin', 'mesh.mjs');
const FIXTURES = path.join(HERE, 'fixtures');
const DRACO_GLB = path.join(FIXTURES, 'cube-draco.glb');
const FBX_CUBE = path.join(FIXTURES, 'cube.fbx');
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

  it('writes required glTF 2.0 POSITION bounds and embedded image mimeType on fixture GLBs', () => {
    const fixtures = [
      { name: 'plain cube', glb: cubeGLB() },
      { name: 'PNG-textured cube', glb: cubeGLB({ textured: true, texture: 'solid' }), mimeType: 'image/png' },
      { name: 'JPEG-textured cube', glb: cubeGLB({ textured: true, texture: 'jpeg' }), mimeType: 'image/jpeg' },
      { name: 'sparse cube', glb: sparseCubeGLB() },
      { name: 'multi-node cube', glb: multiNodeGLB() },
      { name: 'KTX2 cube', glb: cubeKTX2GLB(), mimeType: 'image/ktx2' },
    ];
    for (const { name, glb, mimeType } of fixtures) {
      const { json, bin } = parseGLB(glb);
      for (const mesh of json.meshes || []) {
        for (const prim of mesh.primitives) {
          const posIndex = prim.attributes.POSITION;
          const acc = json.accessors[posIndex];
          expect(acc.min, `${name} POSITION min`).toBeDefined();
          expect(acc.max, `${name} POSITION max`).toBeDefined();
          const values = readAccessor(json, posIndex, [bin]);
          const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
          for (let i = 0; i < values.length; i += 3) {
            for (let c = 0; c < 3; c++) {
              min[c] = Math.min(min[c], values[i + c]);
              max[c] = Math.max(max[c], values[i + c]);
            }
          }
          expect(acc.min, `${name} POSITION min`).toEqual(min);
          expect(acc.max, `${name} POSITION max`).toEqual(max);
        }
      }
      if (mimeType) {
        expect(json.images, `${name} images`).toHaveLength(1);
        expect(json.images[0].bufferView, `${name} image bufferView`).toEqual(expect.any(Number));
        expect(json.images[0].mimeType, `${name} image mimeType`).toBe(mimeType);
      }
    }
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

  it('keeps transformed normals unit under non-unit node scales', () => {
    const model = loadMesh(cubeGLB({
      scale: [2, 0.5, 3],
      rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2],
    }));
    const normals = model.primitives[0].normals;
    for (let i = 0; i < normals.length; i += 3) {
      expect(Math.hypot(normals[i], normals[i + 1], normals[i + 2])).toBeCloseTo(1, 6);
    }
    // Front face (+Z) rotated +90° about Y faces +X; the scale must not change direction or length.
    expect(Array.from(normals.slice(0, 3)).map((v) => Number(v.toFixed(6)))).toEqual([1, 0, 0]);
    expect(validateMesh(model).errors).toEqual([]);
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
    try { loadMesh(JSON.stringify(sparse)); expect.unreachable('malformed sparse data should fail'); } catch (e) { expect(e.code).toBe('bad-accessor'); expect(e.message).toMatch(/sparse data needs indices and values/); }
  });
});

describe('texture loading', () => {
  it('resolves base colour textures from bufferView, data URI and sibling files', () => {
    const embedded = loadMesh(cubeGLB({ textured: true, texture: 'solid' }));
    const base = embedded.materials[0].baseColorTexture;
    expect(base).toMatchObject({ index: 0, texCoord: 0, imageIndex: 0, wrapS: 10497, wrapT: 10497 });
    expect(base.image.mimeType).toBe('image/png');
    expect(Buffer.from(base.image.bytes)).toEqual(TEXTURE_PNG_SOLID);
    expect(embedded.materials[0].alphaCutoff).toBe(0.5);

    const dataUri = loadMesh(cubeGLB({ textured: true, texture: 'jpeg', textureStorage: 'dataUri' }));
    const dj = dataUri.materials[0].baseColorTexture.image;
    expect(dj.mimeType).toBe('image/jpeg');
    expect(dj.uri).toMatch(/^data:image\/jpeg;base64,/);
    expect(Buffer.from(dj.bytes)).toEqual(TEXTURE_JPEG_SOLID);

    const dir = tmp();
    const file = path.join(dir, 'model.gltf');
    fs.writeFileSync(file, cubeGLTF({ textured: true, texture: 'split', textureStorage: 'uri' }));
    fs.writeFileSync(path.join(dir, 'tex.png'), TEXTURE_BYTES.split);
    const external = loadMeshFromFile(file);
    const extImage = external.materials[0].baseColorTexture.image;
    expect(extImage.uri).toBe('tex.png');
    expect(extImage.mimeType).toBe('image/png');
    expect(Buffer.from(extImage.bytes)).toEqual(TEXTURE_BYTES.split);
  });

  it('links sampler wraps (unknown wraps default to REPEAT) and material texCoord', () => {
    const wrapped = loadMesh(cubeGLB({ textured: true, texture: 'solid', wrapS: 33071, wrapT: 33648 }));
    expect(wrapped.materials[0].baseColorTexture).toMatchObject({ wrapS: 33071, wrapT: 33648 });
    const unknown = loadMesh(cubeGLB({ textured: true, texture: 'solid', wrapS: 1234 }));
    expect(unknown.materials[0].baseColorTexture.wrapS).toBe(10497);
    const tc = loadMesh(cubeGLB({ textured: true, texture: 'solid', texCoord: 1 }));
    expect(tc.materials[0].baseColorTexture.texCoord).toBe(1);
  });

  it('records a missing or escaping image path without failing load, validate or info', () => {
    const dir = tmp();
    const file = path.join(dir, 'model.gltf');
    for (const [uri, pattern] of [['../escape.png', /bad path/], ['missing.png', /image not found/]]) {
      const doc = JSON.parse(cubeGLTF({ textured: true }));
      doc.images[0].uri = uri;
      fs.writeFileSync(file, JSON.stringify(doc));
      const model = loadMeshFromFile(file);
      const image = model.materials[0].baseColorTexture.image;
      expect(image.bytes).toBeNull();
      expect(image.error).toMatch(pattern);
      expect(validateMesh(model).ok).toBe(true);
      const info = runCli(['info', file]);
      expect(info.status).toBe(0);
      expect(info.stdout).toContain('textured');
    }
  });
});

describe('material and texture editing', () => {
  it('edits material properties on a copy and round-trips through the glTF writer', () => {
    const doc = JSON.parse(cubeGLTF({ color: [0.5, 0.5, 0.5, 1] }));
    const edited = setMaterial(doc, 0, { name: 'Painted', baseColorFactor: [0.2, 0.4, 0.6, 1], alphaMode: 'BLEND', doubleSided: true });
    expect(doc.materials[0].name).toBe('colour'); // the input document is untouched
    expect(doc.materials[0].alphaMode).toBeUndefined();
    expect(edited.materials[0]).toMatchObject({ name: 'Painted', alphaMode: 'BLEND', doubleSided: true });

    const model = loadMesh(serializeMesh(edited, { format: 'gltf' }));
    expect(model.materials[0]).toMatchObject({ name: 'Painted', alphaMode: 'BLEND', doubleSided: true });
    expect(model.materials[0].baseColorFactor).toEqual([0.2, 0.4, 0.6, 1]);
    expect(validateMesh(model).ok).toBe(true);
    const png = PNG.sync.read(renderFourView(model, { size: 64, shading: 'flat', views: ['front'] }));
    const original = PNG.sync.read(renderFourView(loadMesh(JSON.stringify(doc)), { size: 64, shading: 'flat', views: ['front'] }));
    expect(pixelAt(png, 32, 32)).not.toEqual(pixelAt(original, 32, 32));

    expect(() => setMaterial(doc, 5, {})).toThrow(/material 5/);
    expect(() => setMaterial(doc, 0, { alphaMode: 'SOLID' })).toThrow(/alphaMode/);
    expect(() => setMaterial(doc, 0, { baseColorFactor: [2, 0, 0, 1] })).toThrow(/baseColorFactor/);
    expect(() => setMaterial(doc, 0, { doubleSided: 'yes' })).toThrow(/doubleSided/);
    expect(() => setMaterial(doc, 0, { name: 4 })).toThrow(/name/);
  });

  it('creates a material for an untextured node without one', () => {
    const { json, bin } = cubeDoc();
    expect(json.materials).toBeUndefined();
    const added = addMaterialForNode(json, 0, { name: 'Paint', baseColorFactor: [0.8, 0.2, 0.2, 1] });
    expect(added.index).toBe(0);
    expect(json.materials).toBeUndefined();
    const model = loadMesh(serializeMesh(added.doc, { format: 'glb', bin }));
    expect(model.materials[0]).toMatchObject({ name: 'Paint', baseColorFactor: [0.8, 0.2, 0.2, 1] });
    expect(model.primitives[0].materialIndex).toBe(0);
    expect(model.primitives[0].material.name).toBe('Paint');
    expect(() => addMaterialForNode(json, 9, {})).toThrow(/node 9/);
  });

  it('assigns an external project image beside the model, saves, reloads and renders it', () => {
    const dir = tmp();
    const imgFile = path.join(dir, 'textures', 'wood.png');
    fs.mkdirSync(path.dirname(imgFile), { recursive: true });
    fs.writeFileSync(imgFile, TEXTURE_BYTES.solid);
    const { json, bin } = cubeDoc({ color: [1, 1, 1, 1] });
    const rel = relativeModelUri('models/prop.gltf', 'models/textures/wood.png');
    expect(rel).toBe('textures/wood.png');
    const edited = setMaterialBaseColorTexture(json, 0, { uri: rel, mimeType: 'image/png' });
    expect(edited.images).toEqual([{ uri: 'textures/wood.png', mimeType: 'image/png' }]);
    expect(edited.materials[0].pbrMetallicRoughness.baseColorTexture).toEqual({ index: 0 });
    const gltf = JSON.parse(serializeMesh(edited, { format: 'gltf' }));
    gltf.buffers[0].uri = 'data:application/octet-stream;base64,' + Buffer.from(bin).toString('base64');
    const modelFile = path.join(dir, 'prop.gltf');
    fs.writeFileSync(modelFile, JSON.stringify(gltf));

    const model = loadMeshFromFile(modelFile);
    const ref = model.materials[0].baseColorTexture;
    expect(ref.image.uri).toBe('textures/wood.png');
    expect(Buffer.from(ref.image.bytes)).toEqual(TEXTURE_BYTES.solid);
    expect(validateMesh(model).errors).toEqual([]);
    const png = PNG.sync.read(renderFourView(model, { size: 64, shading: 'flat', views: ['front'] }));
    expect(pixelAt(png, 32, 32)).toEqual([51, 102, 153, 255]);
  });

  it('embeds an image from elsewhere in the project, replaces it cleanly and clears the slot', () => {
    const { json, bin } = cubeDoc({ color: [1, 1, 1, 1] });
    const embedded = setMaterialBaseColorTexture(json, 0, { bytes: TEXTURE_BYTES.split, mimeType: 'image/png' });
    expect(embedded.images).toHaveLength(1);
    expect(embedded.images[0].uri).toMatch(/^data:image\/png;base64,/);
    const embeddedModel = loadMesh(serializeMesh(embedded, { format: 'glb', bin }));
    expect(Buffer.from(embeddedModel.materials[0].baseColorTexture.image.bytes)).toEqual(TEXTURE_BYTES.split);
    expect(validateMesh(embeddedModel).errors).toEqual([]);
    const splitPng = PNG.sync.read(renderFourView(embeddedModel, { size: 64, shading: 'flat', views: ['front'] }));
    expect(pixelAt(splitPng, 20, 32)[0]).toBeGreaterThan(pixelAt(splitPng, 20, 32)[2]);
    expect(pixelAt(splitPng, 44, 32)[2]).toBeGreaterThan(pixelAt(splitPng, 44, 32)[0]);

    // Replacing an embedded image with a sibling external file reuses its image entry.
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'wood.png'), TEXTURE_BYTES.solid);
    const replaced = setMaterialBaseColorTexture(embedded, 0, { uri: 'wood.png', mimeType: 'image/png' });
    expect(replaced.images).toHaveLength(1);
    expect(replaced.images[0]).toEqual({ uri: 'wood.png', mimeType: 'image/png' });
    const modelFile = path.join(dir, 'box.glb');
    fs.writeFileSync(modelFile, serializeMesh(replaced, { format: 'glb', bin }));
    const model = loadMeshFromFile(modelFile);
    expect(model.materials[0].baseColorTexture.image.uri).toBe('wood.png');
    expect(Buffer.from(model.materials[0].baseColorTexture.image.bytes)).toEqual(TEXTURE_BYTES.solid);
    const png = PNG.sync.read(renderFourView(model, { size: 64, shading: 'flat', views: ['front'] }));
    expect(pixelAt(png, 32, 32)).toEqual([51, 102, 153, 255]);

    const cleared = setMaterialBaseColorTexture(replaced, 0, null);
    expect(cleared.materials[0].pbrMetallicRoughness.baseColorTexture).toBeUndefined();
    const clearedModel = loadMesh(serializeMesh(cleared, { format: 'glb', bin }));
    expect(clearedModel.materials[0].textured).toBe(false);
    expect(clearedModel.materials[0].baseColorTexture).toBeNull();
    const flatPng = renderFourView(clearedModel, { size: 64, shading: 'flat', views: ['front'] });
    expect(Buffer.compare(Buffer.from(flatPng), Buffer.from(renderFourView(model, { size: 64, shading: 'flat', views: ['front'] })))).not.toBe(0);
  });

  it('refreshes validation when adding or clearing a texture on a mesh without UVs', () => {
    const { json, bin } = cubeDoc({ color: [1, 1, 1, 1], uvs: false });
    const before = validateMesh(loadMesh(serializeMesh(json, { format: 'glb', bin })));
    expect(before.ok).toBe(true);
    expect(codes(before, 'warnings')).toContain('missing-uvs');
    const textured = setMaterialBaseColorTexture(json, 0, { bytes: TEXTURE_BYTES.solid, mimeType: 'image/png' });
    const withTex = validateMesh(loadMesh(serializeMesh(textured, { format: 'glb', bin })));
    expect(withTex.ok).toBe(false);
    expect(codes(withTex)).toContain('textured-without-uvs');
    const cleared = validateMesh(loadMesh(serializeMesh(setMaterialBaseColorTexture(textured, 0, null), { format: 'glb', bin })));
    expect(cleared.ok).toBe(true);
    expect(codes(cleared, 'warnings')).toContain('missing-uvs');
    expect(codes(cleared)).not.toContain('textured-without-uvs');
  });

  it('resolves texture paths relative to the model and refuses escaping or missing ones', () => {
    const doc = JSON.parse(cubeGLTF({ color: [1, 1, 1, 1] }));
    expect(relativeModelUri('models/box.gltf', 'assets/wood.png')).toBe('../assets/wood.png');
    expect(relativeModelUri('models/box.gltf', 'models/wood.png')).toBe('wood.png');
    expect(() => relativeModelUri('models/box.gltf', '../outside.png')).toThrow(/escapes the project/);
    expect(() => relativeModelUri('models/box.gltf', '/abs.png')).toThrow(/not a relative path/);
    expect(resolveModelUri('models/box.gltf', '../assets/wood.png')).toBe('assets/wood.png');
    expect(() => resolveModelUri('models/box.gltf', '../../outside.png')).toThrow(/escapes the project/);
    expect(() => setMaterialBaseColorTexture(doc, 0, { uri: '../outside.png' })).toThrow(/escapes the model folder/);
    expect(() => setMaterialBaseColorTexture(doc, 0, { uri: '/etc/passwd' })).toThrow(/relative to the model/);
    expect(() => setMaterialBaseColorTexture(doc, 0, { uri: 'https://example.com/a.png' })).toThrow(/relative to the model/);
    expect(() => setMaterialBaseColorTexture(doc, 0, { bytes: Buffer.from('not an image') })).toThrow(/PNG and JPEG/);
    expect(() => setMaterialBaseColorTexture(doc, 0, {})).toThrow(/image/);

    const dir = tmp();
    const file = path.join(dir, 'model.gltf');
    const bad = JSON.parse(cubeGLTF({ textured: true }));
    bad.images[0].uri = '../escape.png';
    fs.writeFileSync(file, JSON.stringify(bad));
    const model = loadMeshFromFile(file);
    const res = validateMesh(model);
    expect(res.ok).toBe(true);
    const warning = res.warnings.find((w) => w.code === 'unresolved-image');
    expect(warning?.message).toMatch(/bad path/);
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

describe('mesh quality gate for palette-bound art', () => {
  const PALETTE = [[255, 0, 0], [0, 255, 0], [0, 0, 255]];
  const makePng = (width, height, pixels) => {
    const png = new PNG({ width, height });
    png.data = Buffer.alloc(width * height * 4);
    for (let p = 0; p < width * height; p++) {
      const color = pixels[p % pixels.length];
      png.data[p * 4] = color[0];
      png.data[p * 4 + 1] = color[1];
      png.data[p * 4 + 2] = color[2];
      png.data[p * 4 + 3] = 255;
    }
    return PNG.sync.write(png);
  };
  const cleanCubeOpts = () => ({
    nonOverlappingUVs: true,
    textured: true,
    textureBytes: makePng(2, 2, PALETTE.slice(0, 2)),
    magFilter: 9728,
    minFilter: 9728,
  });

  it('passes a clean palette-textured model with nearest sampling and watertight geometry', () => {
    const model = loadMesh(cubeGLB(cleanCubeOpts()));
    const result = validateMesh(model, { watertight: true, quality: true, palette: PALETTE });
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.stats.quality).toMatchObject({
      connectedParts: 1,
      uvOverlapPairs: 0,
      uvOverlapTriangles: 0,
      offPalettePixels: 0,
      opaqueTexturePixels: 4,
      jpegTextures: 0,
      nonNearestSamplers: 0,
    });
  });

  it('fails on more than one connected part', () => {
    const result = validateMesh(loadMesh(multiNodeGLB()), { quality: true });
    expect(result.ok).toBe(false);
    const loose = result.errors.find((e) => e.code === 'multiple-components');
    expect(loose).toBeDefined();
    expect(loose.count).toBe(2);
    expect(loose.components).toEqual([12, 12]);
    expect(result.stats.quality.connectedParts).toBe(2);
    expect(codes(result)).not.toContain('uv-overlap');
  });

  it('fails on texture-space overlap between triangles', () => {
    const model = loadMesh(cubeGLB({
      textured: true,
      textureBytes: makePng(2, 2, [PALETTE[0]]),
      magFilter: 9728,
      minFilter: 9728,
    }));
    const result = validateMesh(model, { quality: true });
    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['uv-overlap']);
    expect(result.stats.quality.uvOverlapPairs).toBeGreaterThan(0);
    expect(result.stats.quality.uvOverlapTriangles).toBe(12);
  });

  it('fails on opaque texture pixels outside the given palette', () => {
    const offPalettePng = makePng(2, 2, [[51, 102, 153]]);
    const model = loadMesh(cubeGLB({
      nonOverlappingUVs: true,
      textured: true,
      textureBytes: offPalettePng,
      magFilter: 9728,
      minFilter: 9728,
    }));
    const result = validateMesh(model, { quality: true, palette: PALETTE });
    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['off-palette-texture']);
    const issue = result.errors[0];
    expect(issue.offPalette).toBe(4);
    expect(issue.opaquePixels).toBe(4);
    expect(issue.example).toBe('#336699');
    expect(result.stats.quality.offPalettePixels).toBe(4);
  });

  it('fails on JPEG texture encoding for flat-colour art', () => {
    const model = loadMesh(cubeGLB({
      nonOverlappingUVs: true,
      textured: true,
      texture: 'jpeg',
      magFilter: 9728,
      minFilter: 9728,
    }));
    const result = validateMesh(model, { quality: true });
    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['texture-encoding']);
    expect(result.stats.quality.jpegTextures).toBe(1);
  });

  it('fails on linear filtering and on a missing sampler', () => {
    const linear = loadMesh(cubeGLB({
      nonOverlappingUVs: true,
      textured: true,
      texture: 'solid',
      magFilter: 9729,
      minFilter: 9729,
    }));
    const linearResult = validateMesh(linear, { quality: true });
    expect(linearResult.ok).toBe(false);
    expect(codes(linearResult)).toEqual(['texture-filter']);
    expect(linearResult.stats.quality.nonNearestSamplers).toBe(1);

    const missing = loadMesh(cubeGLB({ nonOverlappingUVs: true, textured: true, texture: 'solid' }));
    const missingResult = validateMesh(missing, { quality: true });
    expect(codes(missingResult)).toEqual(['texture-filter']);
    expect(missingResult.stats.quality.nonNearestSamplers).toBe(1);
  });

  it('runs the quality gate from the CLI with --json and --watertight', () => {
    const dir = tmp();
    const palettePath = path.join(dir, 'palette.png');
    fs.writeFileSync(palettePath, makePng(2, 2, PALETTE));
    const clean = path.join(dir, 'clean.glb');
    fs.writeFileSync(clean, cubeGLB(cleanCubeOpts()));
    const viaQuality = runCli(['quality', clean, '--palette', palettePath, '--watertight', '--json']);
    expect(viaQuality.status).toBe(0);
    const parsed = JSON.parse(viaQuality.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.stats.quality).toMatchObject({ connectedParts: 1, offPalettePixels: 0, uvOverlapPairs: 0 });
    const viaValidate = runCli(['validate', clean, '--quality', '--palette', palettePath, '--watertight', '--json']);
    expect(viaValidate.status).toBe(0);
    expect(JSON.parse(viaValidate.stdout).ok).toBe(true);

    const open = path.join(dir, 'open.glb');
    fs.writeFileSync(open, cubeGLB({ ...cleanCubeOpts(), openBox: true }));
    const openOk = runCli(['quality', open, '--palette', palettePath]);
    expect(openOk.status).toBe(0);
    expect(openOk.stdout).toContain('ok open.glb');
    const openStrict = runCli(['quality', open, '--palette', palettePath, '--watertight']);
    expect(openStrict.status).toBe(1);
    expect(openStrict.stdout).toContain('boundary-edge');

    const dirty = path.join(dir, 'dirty.glb');
    fs.writeFileSync(dirty, cubeGLB({ nonOverlappingUVs: true, textured: true, texture: 'jpeg', magFilter: 9728, minFilter: 9728 }));
    const fail = runCli(['quality', dirty, '--json']);
    expect(fail.status).toBe(1);
    const failJson = JSON.parse(fail.stdout);
    expect(failJson.ok).toBe(false);
    expect(failJson.errors.map((e) => e.code)).toContain('texture-encoding');
    const human = runCli(['quality', dirty]);
    expect(human.stdout).toContain('error texture-encoding');
    expect(human.stdout).toContain('quality:');
  });

  it('rebakes a dirty model into a small PNG palette atlas with one palette command', () => {
    const dir = tmp();
    const input = path.join(dir, 'dirty.glb');
    fs.writeFileSync(input, cubeGLB({ textured: true, texture: 'jpeg', magFilter: 9729, minFilter: 9729 }));
    const palettePath = path.join(dir, 'palette.hex');
    fs.writeFileSync(palettePath, PALETTE.map(([r, g, b]) => [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')).join('\n') + '\n');
    const out = path.join(dir, 'palette-output.glb');
    const res = runCli(['palette', input, out, '--palette', palettePath, '--size', '64', '--cell', '4', '--json']);
    expect(res.status).toBe(0);
    const info = JSON.parse(res.stdout);
    expect(info.path).toBe(out);
    expect(info.triangles).toBe(12);
    expect(info.paletteColours).toBe(3);
    expect(info.atlas.width).toBeLessThanOrEqual(32);
    expect(info.atlas.height).toBeLessThanOrEqual(32);
    expect(info.usedColours).toBeGreaterThan(0);
    expect(info.views).toEqual(['front', 'right', 'back', 'left']);

    const model = loadMeshFromFile(out);
    expect(model.images).toHaveLength(1);
    expect(model.images[0].mimeType).toBe('image/png');
    expect(model.images[0].bytes.length).toBeLessThan(1024);
    const texture = model.materials[0].baseColorTexture;
    expect(texture.magFilter).toBe(9728);
    expect(texture.minFilter).toBe(9728);
    const png = PNG.sync.read(Buffer.from(model.images[0].bytes));
    expect([png.width, png.height]).toEqual([info.atlas.width, info.atlas.height]);
    const allowed = new Set(PALETTE.map(([r, g, b]) => (r << 16) | (g << 8) | b));
    for (let p = 0; p < png.width * png.height; p++) {
      const i = p * 4;
      expect(allowed.has((png.data[i] << 16) | (png.data[i + 1] << 8) | png.data[i + 2])).toBe(true);
    }

    const check = validateMesh(model, { watertight: true, quality: true, palette: PALETTE });
    expect(check.errors).toEqual([]);
    expect(check.warnings).toEqual([]);
    expect(check.ok).toBe(true);
    expect(check.stats.quality).toMatchObject({
      connectedParts: 1,
      uvOverlapPairs: 0,
      offPalettePixels: 0,
      jpegTextures: 0,
      nonNearestSamplers: 0,
    });
    const render = renderFourView(model, { size: 32 });
    expect(render.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  });
});

const pixelAt = (png, x, y) => Array.from(png.data.slice((y * png.width + x) * 4, (y * png.width + x) * 4 + 4));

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

  it('samples a PNG base colour texture and multiplies it by baseColorFactor', () => {
    const white = loadMesh(cubeGLB({ textured: true, texture: 'solid' }));
    const png = PNG.sync.read(renderFourView(white, { size: 64, shading: 'flat', views: ['front'] }));
    expect(pixelAt(png, 32, 32)).toEqual([51, 102, 153, 255]);

    const tinted = loadMesh(cubeGLB({ textured: true, texture: 'solid', color: [1, 0.5, 1, 1] }));
    const tpng = PNG.sync.read(renderFourView(tinted, { size: 64, shading: 'flat', views: ['front'] }));
    expect(pixelAt(tpng, 32, 32)).toEqual([51, 51, 153, 255]);
  });

  it('keeps textures:false byte-identical to the flat base-colour render', () => {
    const plain = loadMesh(cubeGLB({ color: [1, 1, 1, 1] }));
    const baseline = renderFourView(plain, { size: 32 });
    const textured = loadMesh(cubeGLB({ textured: true, texture: 'solid' }));
    const off = renderFourView(textured, { size: 32, textures: false });
    expect(Buffer.compare(Buffer.from(off), Buffer.from(baseline))).toBe(0);
    const on = renderFourView(textured, { size: 32 });
    expect(Buffer.compare(Buffer.from(on), Buffer.from(off))).not.toBe(0);
    const again = renderFourView(textured, { size: 32 });
    expect(Buffer.compare(Buffer.from(on), Buffer.from(again))).toBe(0);
  });

  it('applies sampler wrap modes to UVs outside 0..1', () => {
    const opts = { textured: true, texture: 'split', uvMultiply: [2, 1] };
    const repeat = loadMesh(cubeGLB({ ...opts, wrapS: 10497 }));
    const clamp = loadMesh(cubeGLB({ ...opts, wrapS: 33071 }));
    const rpng = PNG.sync.read(renderFourView(repeat, { size: 64, shading: 'flat', views: ['front'] }));
    const cpng = PNG.sync.read(renderFourView(clamp, { size: 64, shading: 'flat', views: ['front'] }));
    // At x=39 the UV u is ~1.26: REPEAT wraps into the red half, CLAMP samples the blue edge.
    expect(pixelAt(rpng, 39, 32)).toEqual([255, 0, 0, 255]);
    expect(pixelAt(cpng, 39, 32)).toEqual([0, 0, 255, 255]);
  });

  it('decodes a JPEG base colour texture', () => {
    const model = loadMesh(cubeGLB({ textured: true, texture: 'jpeg' }));
    const png = PNG.sync.read(renderFourView(model, { size: 64, shading: 'flat', views: ['front'] }));
    const px = pixelAt(png, 32, 32);
    expect(px[3]).toBe(255);
    const expected = [200, 100, 50];
    for (let i = 0; i < 3; i++) expect(Math.abs(px[i] - expected[i])).toBeLessThanOrEqual(15);
  });

  it('warns once and falls back to flat colour on missing UVs or images', () => {
    const noUv = loadMesh(cubeGLB({ textured: true, texture: 'solid', uvs: false, color: [0.8, 0.4, 0.2, 1] }));
    const uvWarnings = [];
    const uvPng = PNG.sync.read(renderFourView(noUv, { size: 32, shading: 'flat', onWarning: (m) => uvWarnings.push(m) }));
    expect(uvWarnings).toEqual(['primitive 0 has no TEXCOORD_0; using base colour']);
    expect(pixelAt(uvPng, 16, 16)).toEqual([204, 102, 51, 255]);

    const missing = loadMesh(cubeGLB({ textured: true }));
    const imgWarnings = [];
    const imgPng = PNG.sync.read(renderFourView(missing, { size: 32, shading: 'flat', onWarning: (m) => imgWarnings.push(m) }));
    expect(imgWarnings).toEqual(['texture 0 (tex.png): image not found; using base colour']);
    expect(pixelAt(imgPng, 16, 16)).toEqual([255, 255, 255, 255]);

    const offWarnings = [];
    renderFourView(missing, { size: 32, textures: false, onWarning: (m) => offWarnings.push(m) });
    expect(offWarnings).toEqual([]);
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

describe('mesh authoring mutations', () => {
  it('adds box, sphere and plane primitives with valid buffers, normals and serialized round-trip', () => {
    const expectedSize = { box: [1, 1, 1], sphere: [1, 1, 1], plane: [1, 0, 1] };
    const expectedTriangles = { box: 12, sphere: 288, plane: 2 };
    for (const kind of ['box', 'sphere', 'plane']) {
      const source = cubeDoc();
      const originalNodes = source.json.nodes.length;
      const added = addPrimitiveNode(source.json, kind, { bin: source.bin, buffers: [source.bin] });
      expect(source.json.nodes.length).toBe(originalNodes); // source document is untouched
      expect(added.doc.nodes.length).toBe(2);
      expect(added.doc.nodes[1].mesh).toBe(1);
      expect(added.doc.meshes.length).toBe(2);
      expect(added.bin).toBeInstanceOf(Uint8Array);
      expect(added.buffers[0].byteLength).toBe(added.doc.buffers[0].byteLength);
      const model = loadMesh(serializeMesh(added.doc, { format: 'glb', bin: added.bin }));
      expect(model.stats.nodes).toBe(2);
      expect(model.stats.meshes).toBe(2);
      expect(model.stats.triangles).toBe(12 + expectedTriangles[kind]);
      expect(model.stats.vertices).toBeGreaterThan(24);
      const prim = model.primitives.find((p) => p.nodeIndex === 1);
      expect(prim).toBeTruthy();
      expect(prim.normals).toBeTruthy();
      for (let i = 0; i < prim.normals.length; i += 3) {
        expect(Math.hypot(prim.normals[i], prim.normals[i + 1], prim.normals[i + 2])).toBeCloseTo(1, 5);
      }
      expect(prim.uvs).toBeTruthy();
      // The primitive keeps its original world size when added at the origin.
      const addedBounds = boundsForNodes(model, [1]);
      expect(addedBounds.size.map((v) => Number(v.toFixed(4)))).toEqual(expectedSize[kind]);
      const validation = validateMesh(model);
      expect(validation.errors).toEqual([]);
    }
  });

  it('appends primitive bytes to an embedded data URI and an external .gltf buffer', () => {
    const gltfDoc = JSON.parse(cubeGLTF());
    const edit = addPrimitiveNode(gltfDoc, 'sphere', { translation: [0, 2, 0] });
    expect(edit.doc.buffers[0].uri).toMatch(/^data:.*;base64,/);
    const fromText = loadMesh(serializeMesh(edit.doc, { format: 'gltf' }));
    expect(fromText.stats.nodes).toBe(2);
    expect(fromText.bounds.max[1]).toBeCloseTo(2.5, 6);
    expect(validateMesh(fromText).errors).toEqual([]);

    const dir = tmp();
    const { gltf, bin } = cubeExternalGLTF();
    const file = path.join(dir, 'cube.gltf');
    fs.writeFileSync(file, gltf);
    fs.writeFileSync(path.join(dir, 'cube.bin'), bin);
    const model = loadMeshFromFile(file);
    const before = fs.statSync(path.join(dir, 'cube.bin')).size;
    const added = addPrimitiveNode(model, 'box', { translation: [3, 0, 0] });
    expect(added.doc.buffers[0].uri).toBe('cube.bin');
    const out = path.join(dir, 'edited.gltf');
    writeMeshToFile(out, added);
    expect(fs.statSync(path.join(dir, 'cube.bin')).size).toBeGreaterThan(before);
    const reloaded = loadMeshFromFile(out);
    expect(reloaded.stats.nodes).toBe(2);
    expect(reloaded.bounds.max[0]).toBeCloseTo(3.5, 6);
    expect(validateMesh(reloaded).errors).toEqual([]);
  });

  it('duplicates a node subtree into the same parent and remaps children', () => {
    const { json, bin } = parseGLB(multiNodeGLB());
    const rootCopy = duplicateNode(json, 0);
    expect(json.nodes.length).toBe(2); // original untouched
    expect(rootCopy.nodes.length).toBe(4);
    expect(rootCopy.nodes[2].name).toBe('Base copy');
    expect(rootCopy.nodes[2].children).toEqual([3]);
    expect(rootCopy.nodes[3].translation).toEqual([0, 3, 0]);
    expect(rootCopy.scenes[0].nodes).toEqual([0, 2]);
    const rootModel = loadMesh(serializeGLB(rootCopy, bin));
    expect(rootModel.stats.nodes).toBe(4);
    expect(rootModel.bounds.max[1]).toBeCloseTo(3.5, 6);
    expect(validateMesh(rootModel).errors).toEqual([]);

    const childCopy = duplicateNode(json, 1);
    expect(childCopy.nodes.length).toBe(3);
    expect(childCopy.nodes[0].children).toEqual([1, 2]);
    expect(childCopy.nodes[2].name).toBe('Arm copy');
    expect(childCopy.nodes[2].translation).toEqual([0, 3, 0]);
    const childModel = loadMesh(serializeGLB(childCopy, bin));
    expect(childModel.stats.nodes).toBe(3);
    expect(validateMesh(childModel).errors).toEqual([]);
    expect(() => duplicateNode(json, 9)).toThrow(/node 9/);
  });

  it('deletes nodes and descendants and remaps scene, child and animation references', () => {
    const doc = JSON.parse(cubeGLTF());
    doc.nodes = [
      { name: 'A', mesh: 0 },
      { name: 'B', mesh: 0, children: [2] },
      { name: 'C', mesh: 0 },
    ];
    doc.scenes = [{ nodes: [0, 1] }];
    doc.animations = [{ channels: [{ target: { node: 0 } }, { target: { node: 1 } }, { target: { node: 2 } }], samplers: [] }];
    const deleted = deleteNodes(doc, [0]);
    expect(doc.nodes.length).toBe(3); // original untouched
    expect(deleted.nodes.map((n) => n.name)).toEqual(['B', 'C']);
    expect(deleted.nodes[0].children).toEqual([1]);
    expect(deleted.scenes[0].nodes).toEqual([0]);
    expect(deleted.animations[0].channels.map((c) => c.target.node)).toEqual([0, 1]);
    const model = loadMesh(serializeMesh(deleted, { format: 'gltf' }));
    expect(model.stats.nodes).toBe(2);
    expect(validateMesh(model).errors).toEqual([]);

    const leaf = deleteNodes(doc, [2]);
    expect(leaf.nodes[1].children).toBeUndefined();
    expect(() => deleteNodes(doc, [7])).toThrow(/node 7/);
    doc.skins = [{ joints: [1] }];
    expect(() => deleteNodes(doc, [1])).toThrow(/skin joint/);
  });

  it('applies world-space move, rotate and scale to local node transforms', () => {
    const { json } = parseGLB(multiNodeGLB());
    const moved = applyWorldTransform(json, [1], trsMatrix([1, 0, 0], [0, 0, 0, 1], [1, 1, 1]));
    expect(json.nodes[1].translation).toEqual([0, 3, 0]); // original untouched
    expect(moved.nodes[1].translation.map((v) => Number(v.toFixed(6)))).toEqual([1, 3, 0]);
    expect(moved.nodes[1].rotation.map((v) => Number(v.toFixed(6)))).toEqual([0, 0, Math.SQRT1_2, Math.SQRT1_2].map((v) => Number(v.toFixed(6))));

    // Selecting parent and child moves the group once: the child rides its parent.
    const group = applyWorldTransform(json, [0, 1], trsMatrix([0, 1, 0], [0, 0, 0, 1], [1, 1, 1]));
    expect(group.nodes[0].translation.map((v) => Number(v.toFixed(6)))).toEqual([2, 1, 0]);
    expect(group.nodes[1].translation).toEqual([0, 3, 0]);

    const cube = JSON.parse(cubeGLTF());
    const rotated = applyWorldTransform(cube, [0], trsMatrix([0, 0, 0], eulerToQuat([0, Math.PI / 2, 0]), [1, 1, 1]));
    expect(rotated.nodes[0].rotation.map((v) => Number(v.toFixed(6)))).toEqual([0, Math.SQRT1_2, 0, Math.SQRT1_2].map((v) => Number(v.toFixed(6))));
    const scaled = applyWorldTransform(cube, [0], trsMatrix([1, 2, 3], [0, 0, 0, 1], [2, 3, 4]));
    expect(scaled.nodes[0].scale).toEqual([2, 3, 4]);
    expect(scaled.nodes[0].translation).toEqual([1, 2, 3]);
    const round = loadMesh(serializeMesh(scaled, { format: 'gltf' }));
    expect(round.bounds.size).toEqual([2, 3, 4]);
    expect(validateMesh(round).errors).toEqual([]);
    expect(() => applyWorldTransform(cube, [0], [1, 2, 3])).toThrow(/matrix/);
    expect(applyWorldTransform(cube, [], trsMatrix([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]))).toBe(cube);
  });
});

describe('mesh and UV editing', () => {
  const target = { nodeIndex: 0, primitiveIndex: 0 };
  const fromDoc = (input) => ({ bin: input.bin, buffers: [input.bin] });
  const reload = (result) => loadMesh(serializeMesh(result.doc, { format: 'glb', bin: result.bin }));
  const expectUnitNormals = (prim) => {
    expect(prim.normals).toBeTruthy();
    for (let i = 0; i < prim.normals.length; i += 3) {
      expect(Math.hypot(prim.normals[i], prim.normals[i + 1], prim.normals[i + 2])).toBeCloseTo(1, 5);
    }
  };

  it('moves selected vertices, updates bounds, normals and leaves the source untouched', () => {
    const source = cubeDoc();
    const originalAccessorCount = source.json.accessors.length;
    const moved = moveVertices(source, target, Array.from({ length: 24 }, (_, i) => i), [1, 2, 3], fromDoc(source));
    expect(source.json.accessors.length).toBe(originalAccessorCount);
    expect(source.json.meshes[0].primitives[0].attributes.POSITION).toBe(0);
    const model = reload(moved);
    expect(model.bounds.min).toEqual([0.5, 2, 2.5]);
    expect(model.bounds.max).toEqual([1.5, 3, 3.5]);
    const prim = model.primitives[0];
    expectUnitNormals(prim);
    const validation = validateMesh(model);
    expect(validation.errors).toEqual([]);
    expect(validation.warnings.map((w) => w.code)).toEqual(['pivot-offset']);
    const accessor = moved.doc.accessors[moved.doc.meshes[0].primitives[0].attributes.POSITION];
    expect(accessor.min).toEqual([0.5, 2, 2.5]);
    expect(accessor.max).toEqual([1.5, 3, 3.5]);
  });

  it('recomputes normals when a single vertex moves and keeps them unit length', () => {
    const source = cubeDoc();
    // Vertex 16 is a top-face corner; moving it tilts both top triangles.
    const moved = moveVertices(source, target, [16], [0, 1, 0], fromDoc(source));
    const model = reload(moved);
    const prim = model.primitives[0];
    expectUnitNormals(prim);
    expect(prim.positions[16 * 3 + 1]).toBeCloseTo(2, 6);
    const topNormals = [16, 17, 18, 19].map((v) => [prim.normals[v * 3], prim.normals[v * 3 + 1], prim.normals[v * 3 + 2]]);
    expect(topNormals.some((n) => Math.abs(n[2]) > 0.05 || Math.abs(n[0]) > 0.05)).toBe(true);
    expect(validateMesh(model).errors).toEqual([]);
  });

  it('deletes selected faces and compacts vertices, indices, normals and UVs consistently', () => {
    const source = cubeDoc();
    const deleted = deleteFaces(source, target, [0, 1], fromDoc(source));
    const model = reload(deleted);
    expect(model.stats.triangles).toBe(10);
    expect(model.stats.vertices).toBe(20);
    const prim = model.primitives[0];
    expect(prim.indices.length).toBe(30);
    expect(prim.uvs.length).toBe(40);
    expect(prim.normals.length).toBe(60);
    for (const i of prim.indices) expect(i).toBeLessThan(20);
    expect(model.bounds.size).toEqual([1, 1, 1]);
    expectUnitNormals(prim);
    const validation = validateMesh(model);
    expect(validation.errors).toEqual([]);
    expect(validation.warnings.map((w) => w.code)).toContain('boundary-edge');
  });

  it('duplicates selected faces with an offset and validates overlapping copies as non-manifold', () => {
    const source = cubeDoc();
    const copied = duplicateFaces(source, target, [0, 1], { offset: [0, 0, 1], ...fromDoc(source) });
    expect(copied.faceIndices).toEqual([12, 13]);
    expect(copied.vertexIndices).toEqual([24, 25, 26, 27]);
    const model = reload(copied);
    expect(model.stats.triangles).toBe(14);
    expect(model.stats.vertices).toBe(28);
    expect(model.bounds.max[2]).toBeCloseTo(1.5, 6);
    const prim = model.primitives[0];
    expectUnitNormals(prim);
    expect(Array.from(model.primitives[0].normals.slice(24 * 3, 25 * 3))).toEqual([0, 0, 1]);
    expect(validateMesh(model).errors).toEqual([]);

    // Duplicating in place leaves coincident faces: validation must flag the shared edges.
    const overlap = duplicateFaces(source, target, [0, 1], fromDoc(source));
    const overlapModel = reload(overlap);
    expect(overlapModel.stats.triangles).toBe(14);
    expect(validateMesh(overlapModel).errors.map((e) => e.code)).toContain('non-manifold-edge');
  });

  it('mirrors selected faces across a plane with flipped winding and normals', () => {
    const source = cubeDoc();
    // Face 4/5 is the +X side; mirroring across x = 1 moves it to x = 1.5.
    const mirrored = mirrorFaces(source, target, [4, 5], { axis: 'x', plane: 1, ...fromDoc(source) });
    expect(mirrored.faceIndices).toEqual([12, 13]);
    expect(mirrored.vertexIndices).toEqual([24, 25, 26, 27]);
    const model = reload(mirrored);
    expect(model.stats.triangles).toBe(14);
    expect(model.stats.vertices).toBe(28);
    expect(model.bounds.max[0]).toBeCloseTo(1.5, 6);
    const prim = model.primitives[0];
    expectUnitNormals(prim);
    for (const v of [24, 25, 26, 27]) {
      expect([prim.normals[v * 3], prim.normals[v * 3 + 1], prim.normals[v * 3 + 2]]).toEqual([-1, 0, 0]);
      expect(prim.positions[v * 3]).toBeCloseTo(1.5, 6);
    }
    // The appended triangles keep outward winding: their geometric normal points to -X.
    const face = Array.from(prim.indices.slice(12 * 3, 13 * 3));
    const p = (v) => [prim.positions[v * 3], prim.positions[v * 3 + 1], prim.positions[v * 3 + 2]];
    const [a, b, c] = face.map(p);
    const cross = [
      (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]),
      (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]),
      (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]),
    ];
    expect(cross[0]).toBeLessThan(0);
    expect(validateMesh(model).errors).toEqual([]);

    const inPlace = mirrorFaces(source, target, [4, 5], { axis: 'x', plane: 1, keepOriginal: false, ...fromDoc(source) });
    const flipped = reload(inPlace);
    expect(flipped.stats.triangles).toBe(12);
    expect(flipped.stats.vertices).toBe(24);
    expect(flipped.bounds.max[0]).toBeCloseTo(1.5, 6);
    expectUnitNormals(flipped.primitives[0]);
  });

  it('offsets, scales and rotates UVs of selected faces only', () => {
    const source = cubeDoc();
    const shifted = offsetUVs(source, target, [0, 1], [0.25, -0.5], fromDoc(source));
    let model = reload(shifted);
    expect(model.stats.vertices).toBe(24);
    expect(Array.from(model.primitives[0].uvs.slice(0, 8)).map((v) => Number(v.toFixed(5)))).toEqual([0.25, -0.5, 1.25, -0.5, 1.25, 0.5, 0.25, 0.5]);
    // Unselected faces keep their original UVs.
    expect(Array.from(model.primitives[0].uvs.slice(8, 16)).map((v) => Number(v.toFixed(5)))).toEqual([0, 0, 1, 0, 1, 1, 0, 1]);
    expect(validateMesh(model).warnings.map((w) => w.code)).toContain('uv-out-of-range');

    const scaled = scaleUVs(source, target, [0, 1], [0.5, 0.5], fromDoc(source));
    model = reload(scaled);
    expect(Array.from(model.primitives[0].uvs.slice(0, 8)).map((v) => Number(v.toFixed(5)))).toEqual([0.25, 0.25, 0.75, 0.25, 0.75, 0.75, 0.25, 0.75]);
    expect(validateMesh(model).errors).toEqual([]);

    const round5 = (v) => { const r = Number(v.toFixed(5)); return Object.is(r, -0) ? 0 : r; };
    const rotated = rotateUVs(source, target, [0, 1], 90, fromDoc(source));
    model = reload(rotated);
    expect(Array.from(model.primitives[0].uvs.slice(0, 8)).map(round5)).toEqual([1, 0, 1, 1, 0, 1, 0, 0]);
    expect(validateMesh(model).errors).toEqual([]);

    const combined = transformUVs(source, target, [0, 1], { offset: [0.1, 0], scale: 0.5, rotate: 180, pivot: [0.5, 0.5] }, fromDoc(source));
    const comboModel = reload(combined);
    expect(Array.from(comboModel.primitives[0].uvs.slice(0, 8)).map(round5)).toEqual([0.85, 0.75, 0.35, 0.75, 0.35, 0.25, 0.85, 0.25]);
  });

  it('splits shared vertices when editing UVs of one triangle so unselected faces keep their UVs', () => {
    const source = cubeDoc();
    // Triangle 0 shares vertices 0 and 2 with unselected triangle 1.
    const edited = scaleUVs(source, target, [0], 0.5, fromDoc(source));
    const model = reload(edited);
    expect(model.stats.vertices).toBe(26);
    const prim = model.primitives[0];
    const faceUv = (face) => Array.from(prim.indices.slice(face * 3, face * 3 + 3)).flatMap((v) => [prim.uvs[v * 2], prim.uvs[v * 2 + 1]]).map((v) => Number(v.toFixed(5)));
    // Triangle 1 keeps its original three UV corners.
    expect(faceUv(1)).toEqual([0, 0, 1, 1, 0, 1]);
    const original = [0, 0, 1, 0, 1, 1];
    const centroid = [2 / 3, 1 / 3];
    const expected = original.map((v, i) => Number((centroid[i % 2] + (v - centroid[i % 2]) * 0.5).toFixed(5)));
    expect(faceUv(0)).toEqual(expected);
    expectUnitNormals(prim);
    expect(validateMesh(model).errors).toEqual([]);
  });

  it('rejects invalid indices, targets, transforms and missing UVs without changing the source', () => {
    const source = cubeDoc();
    const opts = fromDoc(source);
    const jsonBefore = JSON.stringify(source.json);
    for (const fn of [
      () => moveVertices(source, target, [24], [1, 0, 0], opts),
      () => moveVertices(source, target, [-1], [1, 0, 0], opts),
      () => moveVertices(source, target, [1.5], [1, 0, 0], opts),
      () => deleteFaces(source, target, [12], opts),
      () => duplicateFaces(source, target, [-2], opts),
      () => mirrorFaces(source, target, [99], opts),
      () => offsetUVs(source, target, [24], [0, 0], opts),
      () => scaleUVs(source, target, [12], [0.5, 0.5], opts),
      () => rotateUVs(source, target, [0], Number.NaN, opts),
      () => moveVertices(source, target, [0], [Number.NaN, 0, 0], opts),
      () => mirrorFaces(source, target, [0], { axis: 'w', ...opts }),
      () => moveVertices(source, { nodeIndex: 9, primitiveIndex: 0 }, [0], [1, 0, 0], opts),
      () => moveVertices(source, { nodeIndex: 0, primitiveIndex: 2 }, [0], [1, 0, 0], opts),
    ]) {
      expect(fn).toThrow(MeshError);
    }
    const codes = [
      (() => { try { moveVertices(source, target, [24], [1, 0, 0], opts); } catch (e) { return e.code; } })(),
      (() => { try { deleteFaces(source, target, [12], opts); } catch (e) { return e.code; } })(),
      (() => { try { mirrorFaces(source, target, [0], { axis: 'w', ...opts }); } catch (e) { return e.code; } })(),
      (() => { try { moveVertices(source, { nodeIndex: 9, primitiveIndex: 0 }, [0], [1, 0, 0], opts); } catch (e) { return e.code; } })(),
      (() => { try { moveVertices(source, { nodeIndex: 0, primitiveIndex: 2 }, [0], [1, 0, 0], opts); } catch (e) { return e.code; } })(),
    ];
    expect(codes).toEqual(['bad-index', 'bad-index', 'bad-axis', 'bad-node', 'bad-primitive']);
    expect(JSON.stringify(source.json)).toBe(jsonBefore);

    const noUv = cubeDoc({ uvs: false });
    expect(() => offsetUVs(noUv, target, [0], [0.1, 0], fromDoc(noUv))).toThrow(/TEXCOORD_0/);
    try { offsetUVs(noUv, target, [0], [0.1, 0], fromDoc(noUv)); } catch (e) { expect(e.code).toBe('missing-uvs'); }
  });

  it('reports degenerate triangles after moving vertices and round-trips external buffers', () => {
    const source = cubeDoc();
    // Move vertex 0 onto vertex 1: triangle 0 collapses to zero area.
    const collapsed = moveVertices(source, target, [0], [1, 0, 0], fromDoc(source));
    const model = reload(collapsed);
    expect(validateMesh(model).errors.map((e) => e.code)).toContain('degenerate-triangle');

    const { gltf, bin } = cubeExternalGLTF();
    const doc = JSON.parse(gltf);
    const edited = offsetUVs(doc, target, [0, 1], [0.2, 0], { buffers: [new Uint8Array(bin)] });
    expect(edited.doc.buffers[0].uri).toBe('cube.bin');
    expect(edited.buffers[0].byteLength).toBeGreaterThan(bin.byteLength);
    expect(doc.buffers[0].byteLength).toBe(bin.byteLength);
    const reloaded = loadMesh(edited.doc, { buffers: edited.buffers });
    expect(reloaded.primitives[0].uvs[0]).toBeCloseTo(0.2, 5);
    expect(reloaded.stats.triangles).toBe(12);
    expect(validateMesh(reloaded).errors).toEqual([]);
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
    expect(r.stderr).toContain('OBJ file contains no triangle mesh geometry');
    const stl = path.join(dir, 'shape.stl');
    fs.writeFileSync(stl, 'solid x');
    expect(runCli(['info', stl]).stderr).toContain('only .glb, .gltf, .obj and .fbx');
    const badFbx = path.join(dir, 'bad.fbx');
    fs.writeFileSync(badFbx, 'not an fbx');
    expect(runCli(['info', badFbx]).stderr).toMatch(/could not parse FBX file.*FBX 7\.0\+/);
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

  it('render accepts --texture/--no-texture and warns on missing textures', () => {
    const dir = tmp();
    const textured = path.join(dir, 'chest.glb');
    const plain = path.join(dir, 'plain.glb');
    fs.writeFileSync(textured, cubeGLB({ textured: true, texture: 'solid' }));
    fs.writeFileSync(plain, cubeGLB({ color: [1, 1, 1, 1] }));
    const on = path.join(dir, 'on.png');
    const explicit = path.join(dir, 'explicit.png');
    const off = path.join(dir, 'off.png');
    const base = path.join(dir, 'base.png');
    expect(runCli(['render', plain, base, '--size', '32']).status).toBe(0);
    expect(runCli(['render', textured, on, '--size', '32']).status).toBe(0);
    expect(runCli(['render', textured, explicit, '--size', '32', '--texture']).status).toBe(0);
    const noTex = runCli(['render', textured, off, '--size', '32', '--no-texture']);
    expect(noTex.status).toBe(0);
    expect(noTex.stderr).toBe('');
    expect(Buffer.compare(fs.readFileSync(on), fs.readFileSync(explicit))).toBe(0);
    expect(Buffer.compare(fs.readFileSync(on), fs.readFileSync(off))).not.toBe(0);
    expect(Buffer.compare(fs.readFileSync(off), fs.readFileSync(base))).toBe(0);

    const missing = path.join(dir, 'missing.glb');
    fs.writeFileSync(missing, cubeGLB({ textured: true }));
    const missOut = path.join(dir, 'missing.png');
    const miss = runCli(['render', missing, missOut, '--size', '32']);
    expect(miss.status).toBe(0);
    expect(miss.stderr).toContain('warning: texture 0 (tex.png): image not found; using base colour');
    expect(fs.existsSync(missOut)).toBe(true);
    const silent = runCli(['render', missing, path.join(dir, 'missing-off.png'), '--size', '32', '--no-texture']);
    expect(silent.status).toBe(0);
    expect(silent.stderr).toBe('');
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
    expect(help.stdout).toContain('--no-texture');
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

describe('sparse accessors', () => {
  it('decodes a sparse POSITION accessor with no base bufferView', () => {
    const model = loadMesh(sparseCubeGLB());
    expect(model.stats).toMatchObject({ triangles: 12, vertices: 24 });
    expect(model.bounds.min).toEqual([-0.5, 0, -0.5]);
    expect(model.bounds.max).toEqual([0.5, 1, 0.5]);
    expect(validateMesh(model).errors).toEqual([]);
  });

  it('rejects a sparse index outside the accessor count', () => {
    try {
      loadMesh(sparseCubeGLB({ badIndex: true }));
      expect.unreachable('out-of-range sparse index should fail');
    } catch (e) {
      expect(e.code).toBe('bad-accessor');
      expect(e.message).toContain('is outside 0..23');
    }
  });
});

describe('OBJ and FBX import', () => {
  it('reads an OBJ with its MTL colour and base-colour texture', () => {
    const dir = tmp();
    const obj = path.join(dir, 'cube.obj');
    fs.writeFileSync(obj, cubeOBJ({ mtllib: 'cube.mtl', material: 'CubeMat' }));
    fs.writeFileSync(path.join(dir, 'cube.mtl'), cubeMTL({ texture: 'tex.png' }));
    fs.writeFileSync(path.join(dir, 'tex.png'), TEXTURE_PNG_SOLID);
    const model = loadMeshFromFile(obj);
    expect(model.format).toBe('obj');
    expect(model.stats).toMatchObject({ triangles: 12, nodes: 1, materials: 1, textures: 1 });
    expect(model.bounds.size).toEqual([1, 1, 1]);
    expect(model.materials[0].baseColorFactor).toEqual([0.8, 0.4, 0.2, 1]);
    expect(model.materials[0].baseColorTexture.image.mimeType).toBe('image/png');
    expect(Buffer.from(model.materials[0].baseColorTexture.image.bytes)).toEqual(TEXTURE_PNG_SOLID);
    expect(validateMesh(model).errors).toEqual([]);

    const info = runCli(['info', obj, '--json']);
    expect(info.status).toBe(0);
    expect(JSON.parse(info.stdout)).toMatchObject({ format: 'obj', stats: { triangles: 12, vertices: 36 } });
    expect(runCli(['validate', obj]).status).toBe(0);
    const png = path.join(dir, 'out.png');
    expect(runCli(['render', obj, png, '--size', '32']).status).toBe(0);
    expect(PNG.sync.read(fs.readFileSync(png)).width).toBe(64);

    // transform defaults imported OBJ output to <stem>.glb beside the source.
    const transformed = runCli(['transform', obj, '--scale', '2']);
    expect(transformed.status).toBe(0);
    const exported = path.join(dir, 'cube.glb');
    expect(fs.existsSync(exported)).toBe(true);
    const after = loadMeshFromFile(exported);
    expect(after.bounds.size).toEqual([2, 2, 2]);
    expect(after.stats.triangles).toBe(12);
  });

  it('reads a binary FBX cube and exports it to GLB', () => {
    const dir = tmp();
    const fbx = path.join(dir, 'cube.fbx');
    fs.copyFileSync(FBX_CUBE, fbx);
    const model = loadMeshFromFile(fbx);
    expect(model.format).toBe('fbx');
    expect(model.stats).toMatchObject({ triangles: 12, nodes: 1 });
    expect(model.bounds.size).toEqual([1, 1, 1]);
    expect(validateMesh(model).errors).toEqual([]);

    const info = runCli(['info', fbx, '--json']);
    expect(info.status).toBe(0);
    expect(JSON.parse(info.stdout)).toMatchObject({ format: 'fbx', stats: { triangles: 12 } });
    expect(runCli(['validate', fbx]).status).toBe(0);
    expect(runCli(['render', fbx, path.join(dir, 'fbx.png'), '--size', '32']).status).toBe(0);
    expect(runCli(['transform', fbx, '--translate', '1,0,0']).status).toBe(0);
    const glb = path.join(dir, 'cube.glb');
    expect(fs.existsSync(glb)).toBe(true);
    expect(loadMeshFromFile(glb).bounds.min.map((v) => Number(v.toFixed(6)))).toEqual([0.5, 0, -0.5]);
  });
});

describe('compressed glTF extensions', () => {
  it('decodes a real Draco-compressed GLB and reports the decoded extension', async () => {
    const model = await loadMeshFromFileAsync(DRACO_GLB);
    expect(model.stats).toMatchObject({ triangles: 12, vertices: 24 });
    expect(model.bounds.size).toEqual([1, 1, 1]);
    expect(model.extensionsRequired).toEqual([DRACO_EXT]);
    expect(model.extensionsDecoded).toContain(DRACO_EXT);
    expect(validateMesh(model).errors).toEqual([]);
    const cli = runCli(['validate', DRACO_GLB, '--json']);
    expect(cli.status).toBe(0);
    expect(JSON.parse(cli.stdout).ok).toBe(true);
    const png = path.join(tmp(), 'draco.png');
    expect(runCli(['render', DRACO_GLB, png, '--size', '32']).status).toBe(0);
    expect(PNG.sync.read(fs.readFileSync(png)).width).toBe(64);
  });

  it('accepts an injected Draco decoder and errors clearly when none is available', () => {
    const { json, bin } = cubeDoc();
    const doc = JSON.parse(JSON.stringify(json));
    doc.bufferViews.push({ buffer: 0, byteOffset: 0, byteLength: bin.length });
    doc.meshes[0].primitives[0].extensions = {
      KHR_draco_mesh_compression: {
        bufferView: doc.bufferViews.length - 1,
        attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
      },
    };
    doc.extensionsUsed = [DRACO_EXT];
    doc.extensionsRequired = [DRACO_EXT];
    const glb = serializeGLB(doc, bin);
    try {
      loadMesh(glb);
      expect.unreachable('missing Draco decoder should fail');
    } catch (e) {
      expect(e.code).toBe('decoder-unavailable');
      expect(e.message).toMatch(/draco3d|options\.dracoDecoder/);
    }
    const geom = cubeGeometry();
    const shifted = new Float32Array(geom.positions);
    for (let i = 0; i < shifted.length; i += 3) shifted[i] += 2;
    let seen = null;
    const model = loadMesh(glb, {
      dracoDecoder: (ctx) => {
        seen = ctx;
        return {
          attributes: {
            POSITION: shifted,
            NORMAL: new Float32Array(geom.normals),
            TEXCOORD_0: new Float32Array(geom.uvs),
          },
          indices: new Uint32Array(geom.indices),
        };
      },
    });
    expect(seen.bytes.length).toBeGreaterThan(0);
    expect(model.bounds.min[0]).toBeCloseTo(1.5, 6);
    expect(model.bounds.max[0]).toBeCloseTo(2.5, 6);
    expect(model.extensionsDecoded).toContain(DRACO_EXT);
    const checked = validateMesh(model);
    expect(checked.errors).toEqual([]);
    expect(codes(checked, 'warnings')).not.toContain('used-extension');
  });

  it('decodes an uncompressed KTX2 texture via KHR_texture_basisu and renders it', () => {
    const model = loadMesh(cubeKTX2GLB());
    expect(model.extensionsRequired).toEqual([KTX2_EXT]);
    expect(model.extensionsDecoded).toContain(KTX2_EXT);
    const image = model.materials[0].baseColorTexture.image;
    expect(image).toMatchObject({ ktx2: true, decoded: true, width: 8, height: 8 });
    expect(Array.from(image.rgba.slice(0, 4))).toEqual([51, 102, 153, 255]);
    expect(validateMesh(model).errors).toEqual([]);
    const ktxPng = renderFourView(model, { size: 32 });
    const pngPng = renderFourView(loadMesh(cubeGLB({ textured: true, texture: 'solid' })), { size: 32 });
    expect(Buffer.compare(ktxPng, pngPng)).toBe(0);

    const dir = tmp();
    const file = path.join(dir, 'ktx.glb');
    fs.writeFileSync(file, cubeKTX2GLB());
    expect(runCli(['validate', file]).status).toBe(0);
    const out = path.join(dir, 'ktx.png');
    expect(runCli(['render', file, out, '--size', '32']).status).toBe(0);
    expect(PNG.sync.read(fs.readFileSync(out)).width).toBe(64);
  });

  it('uses an injected KTX2 transcoder for Basis images and reports a missing one', () => {
    const basis = cubeKTX2GLB({ basis: true });
    try {
      loadMesh(basis);
      expect.unreachable('missing Basis transcoder should fail');
    } catch (e) {
      expect(e.code).toBe('decoder-unavailable');
      expect(e.message).toMatch(/Basis Universal.*options\.ktx2Decoder/);
    }
    const rgba = new Uint8Array(8 * 8 * 4).fill(255);
    let seen = null;
    const model = loadMesh(basis, {
      ktx2Decoder: (ctx) => {
        seen = ctx;
        return { width: 8, height: 8, rgba };
      },
    });
    expect(seen.bytes[0]).toBe(0xab); // KTX2 magic byte
    expect(model.extensionsDecoded).toContain(KTX2_EXT);
    expect(model.materials[0].baseColorTexture.image.rgba).toBe(rgba);
    expect(validateMesh(model).errors).toEqual([]);

    // Optional (not required) Basis images load with a warning and a clear image error.
    const optional = loadMesh(cubeKTX2GLB({ basis: true, required: false }));
    expect(optional.materials[0].baseColorTexture.image.error).toMatch(/Basis Universal/);
    const res = validateMesh(optional);
    expect(res.ok).toBe(true);
    expect(codes(res, 'warnings')).toContain('used-extension');
  });
});
