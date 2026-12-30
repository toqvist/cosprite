// OBJ and FBX import: maintained three.js loaders parse the source format, then the scene is
// normalised into a plain glTF 2.0 document + binary buffer so every mesh tool and the 3D editor
// work on the converted model. Node and browser share this module.
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { LoadingManager, Texture } from 'three';
import { MeshError, decomposeTRS, sniffImageMime } from './gltf.js';

/** Parse a Wavefront MTL text file into a name → material map (Kd, d/Tr, map_Kd). */
export function parseMTL(text) {
  const out = {};
  let cur = null;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(\S+)(?:\s+(.*))?$/.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const rest = (match[2] || '').trim();
    if (key === 'newmtl') {
      cur = { name: rest || 'material', baseColorFactor: [1, 1, 1, 1], mapUri: null };
      out[cur.name] = cur;
    } else if (!cur) continue;
    else if (key === 'kd') {
      const values = rest.split(/\s+/).map(Number);
      if (values.length >= 3 && values.slice(0, 3).every(Number.isFinite)) {
        cur.baseColorFactor[0] = Math.max(0, Math.min(1, values[0]));
        cur.baseColorFactor[1] = Math.max(0, Math.min(1, values[1]));
        cur.baseColorFactor[2] = Math.max(0, Math.min(1, values[2]));
      }
    } else if (key === 'd') {
      const value = Number(rest.split(/\s+/)[0]);
      if (Number.isFinite(value)) cur.baseColorFactor[3] = Math.max(0, Math.min(1, value));
    } else if (key === 'tr') {
      const value = Number(rest.split(/\s+/)[0]);
      if (Number.isFinite(value)) cur.baseColorFactor[3] = Math.max(0, Math.min(1, 1 - value));
    } else if (key === 'map_kd') {
      cur.mapUri = rest || null;
    }
  }
  return out;
}

/**
 * Convert Wavefront OBJ text into a glTF document and binary buffer.
 * Options: `mtlTexts` maps MTL filenames to text; `imageBytes` or `readImage(uri)` supplies
 * textures referenced by `map_Kd` (textures without bytes are ignored and the material keeps its colour).
 */
export function importOBJ(text, opts = {}) {
  if (typeof text !== 'string' || !text.trim()) throw new MeshError('bad-obj', 'OBJ file is empty');
  const mtlTexts = opts.mtlTexts || {};
  const materialInfo = {};
  const libs = [...String(text).matchAll(/^\s*mtllib\s+(.+)$/gm)].map((m) => m[1].trim());
  for (const lib of libs) {
    const candidates = [...new Set([lib, lib.split(/\s+/).pop(), ...lib.split(/\s+/)])].filter(Boolean);
    for (const name of candidates) {
      const found = mtlTexts[name] ?? mtlTexts[name.split('/').pop()];
      if (typeof found === 'string') {
        Object.assign(materialInfo, parseMTL(found));
        break;
      }
    }
  }
  let group;
  try {
    group = new OBJLoader().parse(text);
  } catch (e) {
    throw new MeshError('bad-obj', `could not parse OBJ file: ${e?.message || e}`);
  }
  return convertThreeScene(group, { ...opts, format: 'obj', generator: 'cosprite-obj-import', materialInfo });
}

/**
 * Convert Binary or ASCII FBX bytes into a glTF document and binary buffer.
 * Uses three's FBXLoader; materials keep their flat base colour and geometry/normals/UVs.
 */
export function importFBX(input, opts = {}) {
  let source = input;
  if (input instanceof Uint8Array || ArrayBuffer.isView(input)) {
    source = input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
  }
  if (typeof source !== 'string' && !(source instanceof ArrayBuffer)) {
    throw new MeshError('bad-fbx', 'FBX input must be an ArrayBuffer/Uint8Array or ASCII text');
  }
  const length = typeof source === 'string' ? source.length : source.byteLength;
  if (!length) throw new MeshError('bad-fbx', 'FBX file is empty');
  // FBXLoader would otherwise ask three's TextureLoader to create DOM images for embedded maps;
  // a stub handler keeps parsing headless (Node and tests) and textures are skipped.
  const manager = new LoadingManager();
  const textureStub = {
    path: '',
    setPath(p) { this.path = p; return this; },
    setCrossOrigin() { return this; },
    setPriority() { return this; },
    setCache() { return this; },
    load() { return new Texture(); },
  };
  manager.addHandler(/.*/, textureStub);
  let group;
  try {
    group = new FBXLoader(manager).parse(source, '');
  } catch (e) {
    const detail = e?.message || String(e);
    const hint = /version/i.test(detail) ? ' (only FBX 7.0+ is supported; re-export it with Blender or Assimp)' : '';
    throw new MeshError('bad-fbx', `could not parse FBX file: ${detail}${hint}`);
  }
  return convertThreeScene(group, { ...opts, format: 'fbx', generator: 'cosprite-fbx-import', materialInfo: opts.materialInfo || {} });
}

function align4(n) { return (n + 3) & ~3; }

function typedBytes(typed) {
  return new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
}

function convertThreeScene(root, opts) {
  const format = opts.format || 'mesh';
  root.updateMatrixWorld(true);
  const meshes = [];
  root.traverse((obj) => {
    if (obj?.isMesh && obj.geometry?.attributes?.position) meshes.push(obj);
  });
  if (!meshes.length) throw new MeshError(`bad-${format}`, `${format.toUpperCase()} file contains no triangle mesh geometry`);

  const parts = [];
  const bufferViews = [];
  const accessors = [];
  let byteLength = 0;
  const addView = (typed, target) => {
    const bytes = typedBytes(typed);
    const pad = align4(bytes.length) - bytes.length;
    parts.push(bytes, new Uint8Array(pad));
    bufferViews.push({ buffer: 0, byteOffset: byteLength, byteLength: bytes.length, ...(target ? { target } : {}) });
    byteLength += bytes.length + pad;
    return bufferViews.length - 1;
  };
  const addAccessor = (typed, type, componentType, extra = {}) => {
    const bufferView = addView(typed, extra.target);
    const comps = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 }[type];
    const acc = { bufferView, componentType, count: Math.floor(typed.length / comps), type };
    if (extra.min) acc.min = extra.min;
    if (extra.max) acc.max = extra.max;
    if (extra.normalized) acc.normalized = true;
    accessors.push(acc);
    return accessors.length - 1;
  };

  const readAttribute = (attr, comps) => {
    const count = attr.count;
    const out = new Float32Array(count * comps);
    for (let i = 0; i < count; i++) {
      out[i * comps] = attr.getX(i);
      if (comps > 1) out[i * comps + 1] = attr.getY(i);
      if (comps > 2) out[i * comps + 2] = attr.getZ(i);
      if (comps > 3) out[i * comps + 3] = attr.getW(i);
    }
    return out;
  };

  const materials = [];
  const materialIndexMap = new Map();
  const textures = [];
  const images = [];
  const textureRefs = new Map();
  const imageBytesMap = opts.imageBytes || {};
  const readMaterial = (mat) => {
    const name = mat?.name || 'material';
    const override = opts.materialInfo?.[name || ''];
    let factor = [1, 1, 1, 1];
    if (override) {
      factor = [...override.baseColorFactor];
    } else if (mat?.color && typeof mat.color.r === 'number') {
      factor = [mat.color.r, mat.color.g, mat.color.b, Number.isFinite(mat.opacity) ? mat.opacity : 1];
    } else if (Number.isFinite(mat?.opacity)) {
      factor = [1, 1, 1, mat.opacity];
    }
    factor = factor.map((v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.min(1, Number(v))) : 1));
    let mapBytes = null;
    const mapUri = override?.mapUri || null;
    if (mapUri) {
      if (Object.prototype.hasOwnProperty.call(imageBytesMap, mapUri)) mapBytes = imageBytesMap[mapUri];
      else if (typeof opts.readImage === 'function') {
        try { mapBytes = opts.readImage(mapUri); } catch { mapBytes = null; }
      }
    }
    const mimeType = mapBytes ? sniffImageMime(mapBytes) : null;
    const key = JSON.stringify([name, factor, mimeType ? mapUri : null]);
    if (materialIndexMap.has(key)) return materialIndexMap.get(key);
    const def = {
      name,
      pbrMetallicRoughness: { baseColorFactor: factor, metallicFactor: 0, roughnessFactor: 0.85 },
    };
    if (mat?.transparent || factor[3] < 1) def.alphaMode = 'BLEND';
    if (mat?.side === 2) def.doubleSided = true;
    if (mapBytes && mimeType) {
      let texIndex;
      const imageKey = `${mimeType}:${mapUri}`;
      if (textureRefs.has(imageKey)) texIndex = textureRefs.get(imageKey);
      else {
        const imageView = addView(mapBytes);
        images.push({ bufferView: imageView, mimeType });
        textures.push({ source: images.length - 1 });
        texIndex = textures.length - 1;
        textureRefs.set(imageKey, texIndex);
      }
      def.pbrMetallicRoughness.baseColorTexture = { index: texIndex };
    }
    materials.push(def);
    const index = materials.length - 1;
    materialIndexMap.set(key, index);
    return index;
  };

  const gltfMeshes = [];
  const nodes = [];
  const meshLevel = (mesh) => {
    const geom = mesh.geometry;
    if (!geom.getAttribute('normal')) geom.computeVertexNormals();
    const posAttr = geom.getAttribute('position');
    const positions = readAttribute(posAttr, 3);
    if (!positions.length) return;
    for (let i = 0; i < positions.length; i++) {
      if (!Number.isFinite(positions[i])) throw new MeshError(`bad-${format}`, `${format.toUpperCase()} mesh has non-finite vertex positions`);
    }
    let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < positions.length; i += 3) {
      for (let c = 0; c < 3; c++) {
        const v = positions[i + c];
        if (v < min[c]) min[c] = v;
        if (v > max[c]) max[c] = v;
      }
    }
    const attributes = {};
    attributes.POSITION = addAccessor(positions, 'VEC3', 5126, { target: 34962, min, max });
    const normalAttr = geom.getAttribute('normal');
    if (normalAttr) {
      const normals = readAttribute(normalAttr, 3);
      for (let i = 0; i < normals.length; i += 3) {
        const len = Math.hypot(normals[i], normals[i + 1], normals[i + 2]);
        if (Number.isFinite(len) && len > 1e-12) {
          normals[i] /= len; normals[i + 1] /= len; normals[i + 2] /= len;
        }
      }
      attributes.NORMAL = addAccessor(normals, 'VEC3', 5126, { target: 34962 });
    }
    const uvAttr = geom.getAttribute('uv');
    if (uvAttr) {
      const uvs = readAttribute(uvAttr, 2);
      attributes.TEXCOORD_0 = addAccessor(uvs, 'VEC2', 5126, { target: 34962 });
    }

    const indexAttr = geom.index;
    let indices;
    if (indexAttr) {
      indices = new Uint32Array(indexAttr.count);
      for (let i = 0; i < indexAttr.count; i++) indices[i] = indexAttr.getX(i);
    } else {
      indices = new Uint32Array(posAttr.count);
      for (let i = 0; i < posAttr.count; i++) indices[i] = i;
    }

    const materialArray = Array.isArray(mesh.material) ? mesh.material : null;
    const groups = geom.groups?.length
      ? geom.groups.filter((g) => g.count >= 3)
      : [{ start: 0, count: indices.length, materialIndex: 0 }];
    const primitives = [];
    for (const group of groups) {
      const start = Math.max(0, group.start | 0);
      const end = Math.min(indices.length, start + (group.count | 0));
      if (end - start < 3) continue;
      const count = end - start - ((end - start) % 3);
      if (!count) continue;
      const sliced = indices.subarray(start, start + count);
      let maxIndex = 0;
      for (let i = 0; i < sliced.length; i++) if (sliced[i] > maxIndex) maxIndex = sliced[i];
      const use16 = maxIndex <= 65535;
      const idxTyped = use16 ? Uint16Array.from(sliced) : Uint32Array.from(sliced);
      const indexAccessor = addAccessor(idxTyped, 'SCALAR', use16 ? 5123 : 5125, { target: 34963 });
      const mat = materialArray ? materialArray[group.materialIndex || 0] : mesh.material;
      const material = mat ? readMaterial(mat) : null;
      primitives.push({
        attributes,
        indices: indexAccessor,
        ...(material != null ? { material } : {}),
      });
    }
    if (!primitives.length) return;
    gltfMeshes.push({ name: mesh.name || `mesh_${gltfMeshes.length}`, primitives });
    const meshIndex = gltfMeshes.length - 1;
    const matrix = mesh.matrixWorld?.elements;
    const node = { name: mesh.name || `node_${nodes.length}`, mesh: meshIndex };
    if (matrix && matrix.length === 16) {
      const trs = decomposeTRS(Float64Array.from(matrix));
      const isIdentity = trs.translation.every((v) => Math.abs(v) < 1e-9)
        && trs.rotation.every((v, i) => Math.abs(v - (i === 3 ? 1 : 0)) < 1e-9)
        && trs.scale.every((v) => Math.abs(v - 1) < 1e-9);
      if (!isIdentity) {
        if (trs.translation.some((v) => Math.abs(v) >= 1e-9)) node.translation = trs.translation;
        if (trs.rotation.some((v, i) => Math.abs(v - (i === 3 ? 1 : 0)) >= 1e-9)) node.rotation = trs.rotation;
        if (trs.scale.some((v) => Math.abs(v - 1) >= 1e-9)) node.scale = trs.scale;
      }
    }
    nodes.push(node);
  };

  for (const mesh of meshes) meshLevel(mesh);
  if (!gltfMeshes.length) throw new MeshError(`bad-${format}`, `${format.toUpperCase()} file contains no triangle mesh geometry`);

  const bin = new Uint8Array(byteLength);
  let at = 0;
  for (const part of parts) { bin.set(part, at); at += part.length; }
  const json = {
    asset: { version: '2.0', generator: opts.generator || `cosprite-${format}-import` },
    scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes,
    meshes: gltfMeshes,
    buffers: [{ byteLength: bin.length }],
    bufferViews,
    accessors,
  };
  if (materials.length) json.materials = materials;
  if (textures.length) {
    json.textures = textures;
    json.images = images;
  }
  return { json, bin };
}
