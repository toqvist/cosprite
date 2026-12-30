// Scene3D assembly and export (Node only): compose instances into a renderable model, assemble a
// single GLB with shared meshes and instance nodes, and write engine-folder output. Godot .tscn
// generation is intentionally not done here (planned later per the design card).
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ENGINES } from '../../server/projects.mjs';
import { serializeGLB, sniffImageMime, transformPoint, normalMatrix, transformNormalPreserveLength } from '../mesh/gltf.js';
import { loadMeshFromFile } from '../mesh/io.js';
import { meshBounds } from '../mesh/model.js';
import {
  SCENE3D_FORMAT, Scene3dError, parseScene3d, normalizeRef, validateScene3d,
} from './model.js';
import { instanceBounds, instanceMatrix } from './collision.js';

export const EXPORT_FORMAT = 'cosprite/scene3d-export@1';

/** Context for a scene file: path resolution, existence checks, sidecar reads and cached model loads. */
export function sceneContext(scenePath, { root = null } = {}) {
  const baseDir = path.resolve(root || path.dirname(path.resolve(scenePath)));
  const cache = new Map();
  const resolve = (ref) => path.resolve(baseDir, ref);
  return {
    baseDir,
    resolve,
    exists: (abs) => fs.existsSync(abs),
    readFile: (abs) => (fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null),
    loadModel(thing) {
      const ref = normalizeRef(thing?.model);
      if (!ref.ok) return null;
      const abs = resolve(ref.path);
      if (!fs.existsSync(abs)) return null;
      if (!cache.has(abs)) cache.set(abs, loadMeshFromFile(abs));
      return cache.get(abs);
    },
  };
}

function modelPrimitiveStats(model) {
  let triangles = 0, vertices = 0;
  for (const prim of model?.primitives || []) {
    vertices += Math.floor(prim.positions.length / 3);
    triangles += Math.floor(prim.indices.length / 3);
  }
  return { triangles, vertices };
}

/** World-space primitives for the visible instances, suitable for the software renderer. */
export function composeScene(sceneInput, ctx) {
  const scene = parseScene3d(sceneInput);
  const primitives = [];
  let instances = 0, hidden = 0;
  for (const inst of scene.instances) {
    if (inst.visible === false) { hidden++; continue; }
    const model = ctx.loadModel(inst);
    if (!model) throw new Scene3dError('missing-model', `instance "${inst.id}" has no model "${inst.model}"`);
    instances++;
    const m = instanceMatrix(inst);
    const n3 = normalMatrix(m);
    for (const prim of model.primitives) {
      const srcPos = prim.positions;
      const positions = new Float64Array(srcPos.length);
      for (let i = 0; i + 2 < srcPos.length; i += 3) {
        const p = transformPoint(m, [srcPos[i], srcPos[i + 1], srcPos[i + 2]]);
        positions[i] = p[0]; positions[i + 1] = p[1]; positions[i + 2] = p[2];
      }
      let normals = null;
      if (prim.normals) {
        normals = new Float64Array(prim.normals.length);
        for (let i = 0; i + 2 < prim.normals.length; i += 3) {
          const n = transformNormalPreserveLength(n3, [prim.normals[i], prim.normals[i + 1], prim.normals[i + 2]]);
          normals[i] = n[0]; normals[i + 1] = n[1]; normals[i + 2] = n[2];
        }
      }
      primitives.push({
        positions,
        normals,
        uvs: prim.uvs ? Float64Array.from(prim.uvs) : null,
        indices: Uint32Array.from(prim.indices),
        material: prim.material,
        instance: inst.id,
      });
    }
  }
  const bounds = meshBounds(primitives);
  let triangles = 0, vertices = 0;
  for (const p of primitives) {
    vertices += Math.floor(p.positions.length / 3);
    triangles += Math.floor(p.indices.length / 3);
  }
  return { primitives, bounds, stats: { instances, hidden, triangles, vertices } };
}

// ------------------------------------------------------------------------------------
// GLB assembly

class BinaryPacker {
  constructor() {
    this.parts = [];
    this.offset = 0;
    this.bufferViews = [];
    this.accessors = [];
  }
  addBufferView(bytes) {
    const view = bytes instanceof Uint8Array ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes);
    const pad = (4 - (view.length % 4)) % 4;
    this.parts.push(view, new Uint8Array(pad));
    const index = this.bufferViews.length;
    this.bufferViews.push({ buffer: 0, byteOffset: this.offset, byteLength: view.length });
    this.offset += view.length + pad;
    return index;
  }
  add(typed, type, componentType, extra = {}) {
    const bytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
    const pad = (4 - (bytes.length % 4)) % 4;
    this.parts.push(bytes, new Uint8Array(pad));
    this.bufferViews.push({ buffer: 0, byteOffset: this.offset, byteLength: bytes.length, target: extra.target });
    this.offset += bytes.length + pad;
    const comps = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[type];
    const acc = { bufferView: this.bufferViews.length - 1, componentType, count: typed.length / comps, type };
    if (extra.min) acc.min = extra.min;
    if (extra.max) acc.max = extra.max;
    this.accessors.push(acc);
    return this.accessors.length - 1;
  }
  finish() {
    const bin = new Uint8Array(this.offset);
    let at = 0;
    for (const part of this.parts) { bin.set(part, at); at += part.length; }
    return bin;
  }
}

function materialKey(mat, textureKey = null) {
  return JSON.stringify([
    mat?.name || 'material',
    mat?.baseColorFactor || [1, 1, 1, 1],
    mat?.alphaMode || 'OPAQUE',
    !!mat?.doubleSided,
    textureKey,
  ]);
}

function writeMaterial(mat, baseColorTexture = null) {
  const out = { name: mat?.name || 'material' };
  const pbr = {
    baseColorFactor: Array.isArray(mat?.baseColorFactor) && mat.baseColorFactor.length === 4 ? [...mat.baseColorFactor] : [1, 1, 1, 1],
  };
  if (baseColorTexture) pbr.baseColorTexture = baseColorTexture;
  out.pbrMetallicRoughness = pbr;
  if (mat?.alphaMode && mat.alphaMode !== 'OPAQUE') out.alphaMode = mat.alphaMode;
  if (mat?.doubleSided) out.doubleSided = true;
  return out;
}

/**
 * Assemble every visible instance into one glTF document with a shared mesh per unique model
 * reference and one node per instance (TRS from the instance transform).
 */
export function assembleSceneGLB(sceneInput, ctx) {
  const scene = parseScene3d(sceneInput);
  const packer = new BinaryPacker();
  const materials = [];
  const materialIndex = new Map();
  const images = [];
  const imageIndexByKey = new Map();
  const textures = [];
  const textureIndexByKey = new Map();
  const samplers = [];
  const samplerIndexByKey = new Map();
  const usedExtensions = new Set();
  const imageInfoCache = new WeakMap();

  const imageInfo = (image) => {
    if (!image || typeof image !== 'object') return null;
    if (imageInfoCache.has(image)) return imageInfoCache.get(image);
    let info = null;
    if (!image.error && image.bytes && image.bytes.length) {
      const bytes = Buffer.from(image.bytes);
      const declared = typeof image.mimeType === 'string' ? image.mimeType.toLowerCase() : null;
      const sniffed = sniffImageMime(bytes);
      const mimeType = sniffed === 'image/png' || sniffed === 'image/jpeg'
        ? sniffed
        : (declared === 'image/png' || declared === 'image/jpeg' ? declared : null);
      if (mimeType) info = { bytes, mimeType, hash: createHash('sha256').update(bytes).digest('hex') };
    }
    imageInfoCache.set(image, info);
    return info;
  };

  const texturePlan = (model, mat) => {
    const ref = mat?.baseColorTexture;
    const info = ref ? imageInfo(ref.image) : null;
    if (!info) return null;
    const samplerSettings = ref.hasSampler
      ? {
          wrapS: ref.wrapS,
          wrapT: ref.wrapT,
          ...(ref.magFilter != null ? { magFilter: ref.magFilter } : {}),
          ...(ref.minFilter != null ? { minFilter: ref.minFilter } : {}),
        }
      : null;
    const samplerKey = samplerSettings
      ? JSON.stringify([samplerSettings.magFilter ?? null, samplerSettings.minFilter ?? null, samplerSettings.wrapS, samplerSettings.wrapT])
      : null;
    const transform = ref.transform && typeof ref.transform === 'object' ? JSON.parse(JSON.stringify(ref.transform)) : null;
    const texCoord = ref.texCoord ?? 0;
    const texCoordDefined = ref.texCoordDefined === true;
    const textureKey = JSON.stringify([info.hash, info.mimeType, samplerKey]);
    const referenceKey = JSON.stringify([textureKey, texCoordDefined, texCoord, transform ? JSON.stringify(transform) : null]);
    const rawMat = mat?.index != null ? model?.json?.materials?.[mat.index] : null;
    const rawRef = rawMat?.pbrMetallicRoughness?.baseColorTexture;
    const rawTex = Number.isInteger(rawRef?.index) ? model?.json?.textures?.[rawRef.index] : null;
    const rawImage = Number.isInteger(rawTex?.source) ? model?.json?.images?.[rawTex.source] : null;
    const rawSampler = rawTex?.sampler != null ? model?.json?.samplers?.[rawTex.sampler] : null;
    return {
      info,
      samplerSettings,
      samplerKey,
      transform,
      texCoord,
      texCoordDefined,
      referenceKey,
      names: {
        image: typeof rawImage?.name === 'string' ? rawImage.name : null,
        texture: typeof rawTex?.name === 'string' ? rawTex.name : null,
        sampler: typeof rawSampler?.name === 'string' ? rawSampler.name : null,
      },
    };
  };

  const registerImage = (plan) => {
    const key = plan.info.mimeType + ':' + plan.info.hash;
    if (imageIndexByKey.has(key)) return imageIndexByKey.get(key);
    const def = { bufferView: packer.addBufferView(plan.info.bytes), mimeType: plan.info.mimeType };
    if (plan.names.image) def.name = plan.names.image;
    const idx = images.length;
    images.push(def);
    imageIndexByKey.set(key, idx);
    return idx;
  };

  const registerSampler = (plan) => {
    if (!plan.samplerSettings) return null;
    if (samplerIndexByKey.has(plan.samplerKey)) return samplerIndexByKey.get(plan.samplerKey);
    const def = { ...plan.samplerSettings };
    if (plan.names.sampler) def.name = plan.names.sampler;
    const idx = samplers.length;
    samplers.push(def);
    samplerIndexByKey.set(plan.samplerKey, idx);
    return idx;
  };

  const registerTexture = (plan, imageIdx, samplerIdx) => {
    const key = JSON.stringify([imageIdx, samplerIdx]);
    if (textureIndexByKey.has(key)) return textureIndexByKey.get(key);
    const def = { source: imageIdx };
    if (samplerIdx != null) def.sampler = samplerIdx;
    if (plan.names.texture) def.name = plan.names.texture;
    const idx = textures.length;
    textures.push(def);
    textureIndexByKey.set(key, idx);
    return idx;
  };

  const materialFor = (mat, model) => {
    const plan = texturePlan(model, mat);
    const key = materialKey(mat, plan ? plan.referenceKey : null);
    if (materialIndex.has(key)) return materialIndex.get(key);
    let baseColorTexture = null;
    if (plan) {
      const imageIdx = registerImage(plan);
      const samplerIdx = registerSampler(plan);
      const textureIdx = registerTexture(plan, imageIdx, samplerIdx);
      baseColorTexture = { index: textureIdx };
      if (plan.texCoordDefined) baseColorTexture.texCoord = plan.texCoord;
      if (plan.transform) {
        baseColorTexture.extensions = { KHR_texture_transform: JSON.parse(JSON.stringify(plan.transform)) };
        usedExtensions.add('KHR_texture_transform');
      }
    }
    const idx = materials.length;
    materials.push(writeMaterial(mat, baseColorTexture));
    materialIndex.set(key, idx);
    return idx;
  };

  const meshes = [];
  const meshByRef = new Map();
  const nodes = [];
  let totalTriangles = 0, totalVertices = 0, uniqueTriangles = 0, uniqueVertices = 0, hidden = 0;
  const visibleBounds = [];

  const meshFor = (refPath, model) => {
    if (meshByRef.has(refPath)) return meshByRef.get(refPath);
    const prims = [];
    for (const prim of model.primitives) {
      const posF32 = Float32Array.from(prim.positions);
      const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < posF32.length; i += 3) {
        for (let c = 0; c < 3; c++) {
          const v = posF32[i + c];
          if (v < min[c]) min[c] = v;
          if (v > max[c]) max[c] = v;
        }
      }
      const attributes = {};
      attributes.POSITION = packer.add(posF32, 'VEC3', 5126, { target: 34962, min, max });
      if (prim.normals) attributes.NORMAL = packer.add(Float32Array.from(prim.normals), 'VEC3', 5126, { target: 34962 });
      if (prim.uvs) attributes.TEXCOORD_0 = packer.add(Float32Array.from(prim.uvs), 'VEC2', 5126, { target: 34962 });
      let maxIndex = 0;
      for (const idx of prim.indices) if (idx > maxIndex) maxIndex = idx;
      const useU32 = maxIndex > 65535;
      const idxTyped = useU32 ? Uint32Array.from(prim.indices) : Uint16Array.from(prim.indices);
      const indices = packer.add(idxTyped, 'SCALAR', useU32 ? 5125 : 5123, { target: 34963 });
      const material = materialFor(prim.material, model);
      prims.push({ attributes, indices, material });
    }
    const mesh = { name: path.posix.basename(refPath).replace(/\.(glb|gltf|obj|fbx)$/i, ''), primitives: prims };
    meshes.push(mesh);
    const idx = meshes.length - 1;
    meshByRef.set(refPath, idx);
    const stats = modelPrimitiveStats(model);
    uniqueTriangles += stats.triangles;
    uniqueVertices += stats.vertices;
    return idx;
  };

  for (const inst of scene.instances) {
    if (inst.visible === false) { hidden++; continue; }
    const ref = normalizeRef(inst.model);
    if (!ref.ok) throw new Scene3dError(ref.code, `instance "${inst.id}": ${ref.message}`);
    const model = ctx.loadModel(inst);
    if (!model) throw new Scene3dError('missing-model', `instance "${inst.id}" has no model "${inst.model}"`);
    const meshIndex = meshFor(ref.path, model);
    const t = inst.transform || {};
    const node = { name: inst.name || inst.id, mesh: meshIndex };
    const p = t.p || [0, 0, 0], r = t.r || [0, 0, 0, 1], s = t.s || [1, 1, 1];
    if (p[0] !== 0 || p[1] !== 0 || p[2] !== 0) node.translation = [...p];
    if (r[0] !== 0 || r[1] !== 0 || r[2] !== 0 || r[3] !== 1) node.rotation = [...r];
    if (s[0] !== 1 || s[1] !== 1 || s[2] !== 1) node.scale = [...s];
    nodes.push({ instance: inst.id, ...node });
    const stats = modelPrimitiveStats(model);
    totalTriangles += stats.triangles;
    totalVertices += stats.vertices;
    const b = instanceBounds(inst, model);
    if (b) visibleBounds.push(b);
  }

  const bounds = boundsOfBounds(visibleBounds);
  const bin = packer.finish();
  const json = {
    asset: { version: '2.0', generator: 'cosprite-scene3d' },
    scene: 0,
    scenes: [{ name: scene.meta?.name || scene.meta?.title || 'Scene', nodes: nodes.map((_, i) => i) }],
    nodes: nodes.map(({ instance, ...node }) => node),
    meshes,
    materials,
  };
  if (usedExtensions.size) json.extensionsUsed = [...usedExtensions].sort();
  if (textures.length) json.textures = textures;
  if (images.length) json.images = images;
  if (samplers.length) json.samplers = samplers;
  json.buffers = [{ byteLength: bin.length }];
  json.bufferViews = packer.bufferViews;
  json.accessors = packer.accessors;
  const glb = serializeGLB(json, bin);
  const stats = {
    instances: nodes.length,
    hidden,
    meshes: meshes.length,
    materials: materials.length,
    triangles: totalTriangles,
    vertices: totalVertices,
    uniqueTriangles,
    uniqueVertices,
    bounds,
  };
  if (images.length || textures.length || samplers.length) {
    stats.images = images.length;
    stats.textures = textures.length;
    stats.samplers = samplers.length;
  }
  return {
    glb: Buffer.from(glb),
    json,
    bin,
    nodes,
    bounds,
    stats,
  };
}

function boundsOfBounds(list) {
  if (!list.length) return null;
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const b of list) {
    for (let c = 0; c < 3; c++) {
      if (b.min[c] < min[c]) min[c] = b.min[c];
      if (b.max[c] > max[c]) max[c] = b.max[c];
    }
  }
  return {
    min, max,
    size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
    center: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2],
  };
}

// ------------------------------------------------------------------------------------
// Export to files and engine folders

function engineStub(scene, { engine, engineName, stem, glbRel, assembled }) {
  const visible = scene.instances.filter((inst) => inst.visible !== false);
  const notes = engine === 'godot'
    ? 'Import the GLB into Godot; a .tscn scene export is planned for later.'
    : `Import the GLB into ${engineName || engine}; this manifest lists the instances for placement.`;
  return {
    format: EXPORT_FORMAT,
    engine,
    engineName: engineName || engine,
    scene: stem,
    glb: glbRel,
    generator: 'cosprite-scene3d',
    nodes: assembled.nodes.map((n) => ({
      name: n.name,
      instance: n.instance,
      mesh: scene.instances.find((i) => i.id === n.instance)?.model ?? null,
      translation: n.translation || [0, 0, 0],
      rotation: n.rotation || [0, 0, 0, 1],
      scale: n.scale || [1, 1, 1],
    })),
    collision: scene.collision,
    lods: scene.lods,
    stats: {
      instances: visible.length,
      triangles: assembled.stats.triangles,
      vertices: assembled.stats.vertices,
      bounds: assembled.stats.bounds,
    },
    notes,
  };
}

/**
 * Export a scene3d file to a single `.glb` path or to an engine-shaped directory.
 * `out` ending in `.glb` writes only that file; any other path is treated as an export root with
 * `ENGINES[engine].folders.models` and `.folders.scenes`. Returns a report; validation errors
 * produce `{ ok: false }` without writing files.
 */
export function exportScene(scenePath, out, { engine = 'none', root = null, dry = false, scene = null, context = null } = {}) {
  const sceneDoc = scene || parseScene3d(fs.readFileSync(scenePath, 'utf8'));
  const ctx = context || sceneContext(scenePath, { root });
  const validation = validateScene3d(sceneDoc, ctx);
  const warnings = [...validation.warnings];
  if (!validation.ok) return { ok: false, errors: validation.errors, warnings, files: [] };

  const assembled = assembleSceneGLB(sceneDoc, ctx);
  const outStr = String(out || '');
  const stem = path.basename(scenePath).replace(/\.scene3d\.json$/i, '').replace(/\.json$/i, '');

  if (/\.glb$/i.test(outStr)) {
    const glbPath = path.resolve(outStr);
    if (!dry) {
      fs.mkdirSync(path.dirname(glbPath), { recursive: true });
      fs.writeFileSync(glbPath, assembled.glb);
    }
    return {
      ok: true, errors: [], mode: 'glb', engine: null, glb: glbPath, stub: null, files: [glbPath],
      stats: assembled.stats, warnings,
    };
  }
  if (/\.(gltf|json)$/i.test(outStr)) {
    return {
      ok: false,
      errors: [{ code: 'bad-output', path: 'out', message: 'export writes a .glb file or a directory, not a .gltf/.json file' }],
      warnings,
      files: [],
    };
  }

  const engineDef = ENGINES[engine];
  if (!engineDef) {
    return {
      ok: false,
      errors: [{ code: 'unknown-engine', path: 'engine', message: `unknown engine "${engine}" (use ${Object.keys(ENGINES).join(', ')})` }],
      warnings,
      files: [],
    };
  }
  const outDir = path.resolve(outStr);
  const modelsDir = path.join(outDir, ...engineDef.folders.models.split('/'));
  const scenesDir = path.join(outDir, ...engineDef.folders.scenes.split('/'));
  const glbPath = path.join(modelsDir, `${stem}.glb`);
  const stubPath = path.join(scenesDir, `${stem}.scene3d.export.json`);
  const glbRel = path.relative(scenesDir, glbPath).split(path.sep).join('/');
  const stub = engineStub(sceneDoc, { engine, engineName: engineDef.name, stem, glbRel, assembled });
  if (!dry) {
    fs.mkdirSync(modelsDir, { recursive: true });
    fs.mkdirSync(scenesDir, { recursive: true });
    fs.writeFileSync(glbPath, assembled.glb);
    fs.writeFileSync(stubPath, JSON.stringify(stub, null, 2) + '\n');
  }
  return {
    ok: true, errors: [], mode: 'dir', engine, outDir, glb: glbPath, stub: stubPath,
    files: [glbPath, stubPath], stats: assembled.stats, warnings,
  };
}

/** Parse a scene3d file from disk. */
export function loadScene3dFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { throw new Scene3dError('not-found', `cannot read ${file}: ${e.message}`); }
  return parseScene3d(text);
}

export { SCENE3D_FORMAT };
