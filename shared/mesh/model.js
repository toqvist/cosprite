// Normalised triangle mesh model built from glTF 2.0, plus bounds, stats, transform and write helpers.
import {
  MeshError, parseMesh, resolveBuffers, resolveImages, readAccessor, computeWorldMatrices, nodePaths,
  rootNodes, extractMaterials, linkMaterialTextures, defaultMaterial, nodeLocalMatrix, mulMat4, trsMatrix,
  decomposeTRS, transformPoint, normalMatrix, transformNormalPreserveLength, serializeGLB, stringifyGLTF,
  identityMat4, invertMat4, toBytes, imageDataUri,
} from './gltf.js';
import { decodeDracoPrimitive, DRACO_EXT, KTX2_EXT } from './extensions.js';

/**
 * Load a `.glb` buffer, `.gltf` text/object or parsed document into a world-space triangle model.
 * Options: `readUri(uri, index)` resolves external buffers, `buffers` supplies them directly,
 * `readImage(uri, index)` resolves external images and `images` maps image URIs to bytes.
 */
export function loadMesh(input, opts = {}) {
  const { json, bin } = parseMesh(input);
  const buffers = resolveBuffers(json, { bin, buffers: opts.buffers, readUri: opts.readUri });
  const dracoDecoder = opts.dracoDecoder ?? opts.decoders?.draco ?? null;
  const ktx2Decoder = opts.ktx2Decoder ?? opts.decoders?.ktx2 ?? null;
  const resolvedImages = resolveImages(json, buffers, { images: opts.images, readImage: opts.readImage, ktx2Decoder });
  const decodedExtensions = new Set();
  if (resolvedImages.some((image) => image.ktx2 && image.decoded)) decodedExtensions.add(KTX2_EXT);
  if ((json.extensionsRequired || []).includes(KTX2_EXT)) {
    const failed = resolvedImages.find((image) => image.ktx2 && image.error);
    if (failed?.missingDecoder) throw new MeshError('decoder-unavailable', failed.error);
    if (failed) throw new MeshError('bad-image', `KTX2 image ${failed.index} could not be decoded: ${failed.error}`);
  }
  const materials = extractMaterials(json);
  linkMaterialTextures(materials, json, resolvedImages);
  const fallback = defaultMaterial();
  const { worlds, parentOf } = computeWorldMatrices(json);
  const paths = nodePaths(json);
  const rawNodes = json.nodes || [];
  const skins = (json.skins || []).map((skin, si) => {
    const joints = (skin.joints || []).map((j) => {
      if (!Number.isInteger(j) || j < 0 || j >= rawNodes.length) throw new MeshError('bad-skin', `skin ${si} references missing joint node ${j}`);
      return j;
    });
    let inverseBind;
    if (skin.inverseBindMatrices != null) {
      inverseBind = readAccessor(json, skin.inverseBindMatrices, buffers);
      if (inverseBind.length !== joints.length * 16) {
        throw new MeshError('bad-skin', `skin ${si} has ${joints.length} joints but ${inverseBind.length / 16} inverse bind matrices`);
      }
    } else {
      inverseBind = new Float64Array(joints.length * 16);
      for (let j = 0; j < joints.length; j++) { inverseBind[j * 16] = 1; inverseBind[j * 16 + 5] = 1; inverseBind[j * 16 + 10] = 1; inverseBind[j * 16 + 15] = 1; }
    }
    return { index: si, name: skin.name || `skin_${si}`, joints, inverseBind, skeleton: skin.skeleton ?? null };
  });
  const nodes = rawNodes.map((node, index) => ({
    index,
    name: node.name || `node_${index}`,
    parent: parentOf[index] >= 0 ? parentOf[index] : null,
    path: paths[index],
    mesh: node.mesh ?? null,
    skin: node.skin ?? null,
    translation: node.translation ? [...node.translation] : [0, 0, 0],
    rotation: node.rotation ? [...node.rotation] : [0, 0, 0, 1],
    scale: node.scale ? [...node.scale] : [1, 1, 1],
    localMatrix: nodeLocalMatrix(node),
    worldMatrix: worlds[index],
  }));

  function readSkin(node, nodeIndex, attributes, vertexCount, getAttr) {
    const skin = skins[node.skin];
    if (!skin) throw new MeshError('bad-skin', `node ${nodeIndex} references missing skin ${node.skin}`);
    if (attributes.JOINTS_0 == null || attributes.WEIGHTS_0 == null) {
      throw new MeshError('missing-skin-attributes', `node ${nodeIndex} uses skin ${node.skin} but its primitive has no JOINTS_0/WEIGHTS_0`);
    }
    const sets = [{ j: attributes.JOINTS_0, w: attributes.WEIGHTS_0, ji: 'JOINTS_0', wi: 'WEIGHTS_0' }];
    if (attributes.JOINTS_1 != null && attributes.WEIGHTS_1 != null) sets.push({ j: attributes.JOINTS_1, w: attributes.WEIGHTS_1, ji: 'JOINTS_1', wi: 'WEIGHTS_1' });
    const influenceCount = sets.length * 4;
    const vertexJoints = new Uint32Array(vertexCount * influenceCount);
    const vertexWeights = new Float64Array(vertexCount * influenceCount);
    sets.forEach((set, si) => {
      const jr = getAttr(set.j, set.ji);
      const wr = getAttr(set.w, set.wi);
      if (jr.length < vertexCount * 4 || wr.length < vertexCount * 4) {
        throw new MeshError('bad-skin', `node ${nodeIndex} skin attributes have ${jr.length / 4} entries for ${vertexCount} vertices`);
      }
      for (let i = 0; i < vertexCount; i++) {
        for (let k = 0; k < 4; k++) {
          const ji = Math.trunc(jr[i * 4 + k]);
          const w = wr[i * 4 + k];
          if (!Number.isFinite(w) || w < 0) throw new MeshError('bad-skin', `node ${nodeIndex} vertex ${i} has an invalid skin weight`);
          if (w !== 0 && (ji < 0 || ji >= skin.joints.length)) {
            throw new MeshError('bad-skin', `node ${nodeIndex} vertex ${i} references missing skin joint ${ji}`);
          }
          vertexJoints[i * influenceCount + si * 4 + k] = Math.max(0, ji);
          vertexWeights[i * influenceCount + si * 4 + k] = w;
        }
      }
    });
    return { skinIndex: node.skin, joints: skin.joints, inverseBind: skin.inverseBind, influenceCount, vertexJoints, vertexWeights };
  }

  function writeSkinnedVertex(skinData, mats, fallbackWorld, local, i, outP, outN, localNormals) {
    const infl = skinData.influenceCount;
    let sum = 0;
    for (let k = 0; k < infl; k++) sum += skinData.vertexWeights[i * infl + k];
    const localPos = [local[i * 3], local[i * 3 + 1], local[i * 3 + 2]];
    if (!(sum > 1e-12)) {
      const p = transformPoint(fallbackWorld, localPos);
      outP[i * 3] = p[0]; outP[i * 3 + 1] = p[1]; outP[i * 3 + 2] = p[2];
      if (outN && localNormals) {
        const n = transformNormalPreserveLength(normalMatrix(fallbackWorld), [localNormals[i * 3], localNormals[i * 3 + 1], localNormals[i * 3 + 2]]);
        outN[i * 3] = n[0]; outN[i * 3 + 1] = n[1]; outN[i * 3 + 2] = n[2];
      }
      return;
    }
    const M = new Float64Array(16);
    for (let k = 0; k < infl; k++) {
      const w = skinData.vertexWeights[i * infl + k];
      if (!w) continue;
      const m = mats[skinData.vertexJoints[i * infl + k]];
      for (let c = 0; c < 16; c++) M[c] += (w / sum) * m[c];
    }
    const p = transformPoint(M, localPos);
    outP[i * 3] = p[0]; outP[i * 3 + 1] = p[1]; outP[i * 3 + 2] = p[2];
    if (outN && localNormals) {
      const n = transformNormalPreserveLength(normalMatrix(M), [localNormals[i * 3], localNormals[i * 3 + 1], localNormals[i * 3 + 2]]);
      outN[i * 3] = n[0]; outN[i * 3 + 1] = n[1]; outN[i * 3 + 2] = n[2];
    }
  }

  const primitives = [];
  const meshes = json.meshes || [];
  rawNodes.forEach((node, nodeIndex) => {
    if (node.mesh == null) return;
    const mesh = meshes[node.mesh];
    if (!mesh) throw new MeshError('invalid-mesh', `node ${nodeIndex} references missing mesh ${node.mesh}`);
    const world = worlds[nodeIndex];
    const n3 = normalMatrix(world);
    for (let pIndex = 0; pIndex < (mesh.primitives || []).length; pIndex++) {
      const prim = mesh.primitives[pIndex];
      const attributes = prim.attributes || {};
      if (attributes.POSITION == null) throw new MeshError('missing-position', `mesh ${node.mesh} primitive ${pIndex} has no POSITION attribute`);
      const mode = prim.mode ?? 4;
      if (mode !== 4) throw new MeshError('unsupported-mode', `mesh ${node.mesh} primitive ${pIndex} uses mode ${mode}; only TRIANGLES (4) is supported`);
      const dracoData = decodeDracoPrimitive(json, buffers, prim, primitives.length, dracoDecoder);
      if (dracoData) decodedExtensions.add(DRACO_EXT);
      const getAttr = (accessorIndex, semantic) => {
        if (dracoData && semantic && dracoData.attributes[semantic] != null) return dracoData.attributes[semantic];
        return readAccessor(json, accessorIndex, buffers);
      };
      const rawPositions = getAttr(attributes.POSITION, 'POSITION');
      const vertexCount = Math.floor(rawPositions.length / 3);
      const localPositions = Float64Array.from(rawPositions.subarray(0, vertexCount * 3));
      let localNormals = null;
      if (attributes.NORMAL != null) {
        const raw = getAttr(attributes.NORMAL, 'NORMAL');
        if (raw.length < vertexCount * 3) throw new MeshError('bad-accessor', `primitive ${pIndex} has too few normals for ${vertexCount} vertices`);
        localNormals = Float64Array.from(raw.subarray(0, vertexCount * 3));
      }
      let uvs = null;
      if (attributes.TEXCOORD_0 != null) {
        const raw = getAttr(attributes.TEXCOORD_0, 'TEXCOORD_0');
        const uvCount = Math.floor(raw.length / 2);
        uvs = new Float64Array(uvCount * 2);
        for (let i = 0; i < uvCount; i++) { uvs[i * 2] = raw[i * 2]; uvs[i * 2 + 1] = raw[i * 2 + 1]; }
      }
      let indices;
      if (prim.indices != null) {
        const raw = dracoData?.indices ?? readAccessor(json, prim.indices, buffers);
        indices = Uint32Array.from(raw);
      } else {
        indices = new Uint32Array(vertexCount);
        for (let i = 0; i < vertexCount; i++) indices[i] = i;
      }
      const skinned = node.skin != null;
      const skinData = skinned ? readSkin(node, nodeIndex, attributes, vertexCount, getAttr) : null;
      const positions = new Float64Array(vertexCount * 3);
      const normals = localNormals ? new Float64Array(vertexCount * 3) : null;
      if (skinned) {
        const mats = skinData.joints.map((nodeIdx, j) => mulMat4(worlds[nodeIdx], skinData.inverseBind.subarray(j * 16, j * 16 + 16)));
        for (let i = 0; i < vertexCount; i++) writeSkinnedVertex(skinData, mats, world, localPositions, i, positions, normals, localNormals);
      } else {
        for (let i = 0; i < vertexCount; i++) {
          const p = transformPoint(world, [localPositions[i * 3], localPositions[i * 3 + 1], localPositions[i * 3 + 2]]);
          positions[i * 3] = p[0]; positions[i * 3 + 1] = p[1]; positions[i * 3 + 2] = p[2];
        }
        if (localNormals) {
          for (let i = 0; i < vertexCount; i++) {
            const n = transformNormalPreserveLength(n3, [localNormals[i * 3], localNormals[i * 3 + 1], localNormals[i * 3 + 2]]);
            normals[i * 3] = n[0]; normals[i * 3 + 1] = n[1]; normals[i * 3 + 2] = n[2];
          }
        }
      }
      const materialIndex = prim.material ?? null;
      const material = materialIndex != null && materials[materialIndex] ? materials[materialIndex] : fallback;
      primitives.push({
        index: primitives.length,
        nodeIndex,
        nodeName: nodes[nodeIndex].name,
        nodePath: paths[nodeIndex],
        meshIndex: node.mesh,
        primitiveIndex: pIndex,
        positions,
        normals,
        uvs,
        indices,
        materialIndex,
        material,
        localPositions,
        localNormals,
        skinned,
        skinIndex: node.skin ?? null,
        skin: skinData,
      });
    }
  });

  const model = {
    json, bin, buffers,
    nodes, primitives, materials, skins,
    textures: json.textures || [],
    images: resolvedImages,
    extensionsRequired: json.extensionsRequired || [],
    extensionsUsed: json.extensionsUsed || [],
    extensionsDecoded: [...decodedExtensions],
  };
  model.bounds = meshBounds(primitives);
  model.stats = meshStats(model);
  return model;
}

/** Axis-aligned bounds of world-space primitive positions, or null when there are none. */
export function meshBounds(primitives) {
  let any = false, nan = false;
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const prim of primitives || []) {
    const pos = prim.positions;
    for (let i = 0; i + 2 < pos.length; i += 3) {
      any = true;
      for (let c = 0; c < 3; c++) {
        const v = pos[i + c];
        if (!Number.isFinite(v)) { nan = true; continue; }
        if (v < min[c]) min[c] = v;
        if (v > max[c]) max[c] = v;
      }
    }
  }
  if (!any) return null;
  if (nan || min.some((v) => !Number.isFinite(v)) || max.some((v) => !Number.isFinite(v))) {
    return { min: [NaN, NaN, NaN], max: [NaN, NaN, NaN], size: [NaN, NaN, NaN], center: [NaN, NaN, NaN] };
  }
  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const center = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  return { min, max, size, center };
}

/** Editable local TRS of a node. A node with `matrix` is decomposed so edits can write TRS fields. */
export function nodeTRS(node) {
  if (!node || typeof node !== 'object') throw new MeshError('bad-node', 'node does not exist');
  if (Array.isArray(node.matrix) && node.matrix.length === 16) return decomposeTRS(Float64Array.from(node.matrix));
  return {
    translation: node.translation ? [...node.translation] : [0, 0, 0],
    rotation: node.rotation ? [...node.rotation] : [0, 0, 0, 1],
    scale: node.scale ? [...node.scale] : [1, 1, 1],
  };
}

/**
 * Copy of a glTF document with one node's local TRS patched. Only the nodes array and the edited
 * node are cloned, so history snapshots share the rest of the document. A `matrix` node becomes
 * TRS on its first edit.
 */
export function setNodeTRS(json, index, patch = {}) {
  const nodes = json?.nodes || [];
  if (!Number.isInteger(index) || index < 0 || index >= nodes.length) {
    throw new MeshError('bad-node', `node ${index} does not exist`);
  }
  const base = nodeTRS(nodes[index]);
  const pick = (value, fallback, len, name) => {
    if (value == null) return fallback;
    if (!Array.isArray(value) || value.length !== len || value.some((v) => !Number.isFinite(Number(v)))) {
      throw new MeshError('bad-transform', `${name} must be ${len} finite numbers`);
    }
    return value.map(Number);
  };
  const translation = pick(patch.translation, base.translation, 3, 'translation');
  const rotation = pick(patch.rotation, base.rotation, 4, 'rotation');
  const qlen = Math.hypot(...rotation);
  const normalized = qlen > 0 ? rotation.map((v) => v / qlen) : [0, 0, 0, 1];
  const scale = pick(patch.scale, base.scale, 3, 'scale');
  const node = { ...nodes[index], translation, rotation: normalized, scale };
  delete node.matrix;
  return { ...json, nodes: nodes.map((n, i) => (i === index ? node : n)) };
}

const PRIMITIVE_NAMES = { box: 'Box', sphere: 'Sphere', plane: 'Plane' };
export const PRIMITIVE_KINDS = Object.keys(PRIMITIVE_NAMES);

function align4(n) { return (n + 3) & ~3; }

/** Bytes for a base64 data URI (browser btoa or Node Buffer, so this stays pure ESM). */
function encodeBase64(bytes) {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function uniqueNodeName(taken, desired) {
  let name = desired;
  let n = 2;
  while (taken.has(name)) name = `${desired} ${n++}`;
  return name;
}

function boxGeometry() {
  const positions = [], normals = [], uvs = [], indices = [];
  const faces = [
    { normal: [0, 0, 1], corners: [[-0.5, -0.5, 0.5], [0.5, -0.5, 0.5], [0.5, 0.5, 0.5], [-0.5, 0.5, 0.5]] },
    { normal: [0, 0, -1], corners: [[0.5, -0.5, -0.5], [-0.5, -0.5, -0.5], [-0.5, 0.5, -0.5], [0.5, 0.5, -0.5]] },
    { normal: [1, 0, 0], corners: [[0.5, -0.5, 0.5], [0.5, -0.5, -0.5], [0.5, 0.5, -0.5], [0.5, 0.5, 0.5]] },
    { normal: [-1, 0, 0], corners: [[-0.5, -0.5, -0.5], [-0.5, -0.5, 0.5], [-0.5, 0.5, 0.5], [-0.5, 0.5, -0.5]] },
    { normal: [0, 1, 0], corners: [[-0.5, 0.5, 0.5], [0.5, 0.5, 0.5], [0.5, 0.5, -0.5], [-0.5, 0.5, -0.5]] },
    { normal: [0, -1, 0], corners: [[-0.5, -0.5, -0.5], [0.5, -0.5, -0.5], [0.5, -0.5, 0.5], [-0.5, -0.5, 0.5]] },
  ];
  const faceUvs = [[0, 0], [1, 0], [1, 1], [0, 1]];
  for (const face of faces) {
    const base = positions.length / 3;
    face.corners.forEach((corner, ci) => {
      positions.push(...corner);
      normals.push(...face.normal);
      uvs.push(...faceUvs[ci]);
    });
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return { positions, normals, uvs, indices };
}

function sphereGeometry(radius = 0.5, segments = 16, stacks = 10) {
  const positions = [], normals = [], uvs = [], indices = [];
  // Tangents along +phi and rows from top to bottom put outward faces in this winding.
  const top = 0;
  positions.push(0, radius, 0); normals.push(0, 1, 0); uvs.push(0.5, 1);
  const rings = [];
  for (let r = 1; r < stacks; r++) {
    const theta = (Math.PI * r) / stacks;
    const sinT = Math.sin(theta), cosT = Math.cos(theta);
    rings.push(positions.length / 3);
    for (let s = 0; s <= segments; s++) {
      // The seam column repeats the first position exactly so welded edges close.
      const phi = (2 * Math.PI * (s === segments ? 0 : s)) / segments;
      const nx = sinT * Math.cos(phi), ny = cosT, nz = sinT * Math.sin(phi);
      positions.push(nx * radius, ny * radius, nz * radius);
      normals.push(nx, ny, nz);
      uvs.push(s / segments, 1 - r / stacks);
    }
  }
  const bottom = positions.length / 3;
  positions.push(0, -radius, 0); normals.push(0, -1, 0); uvs.push(0.5, 0);
  const first = rings[0];
  for (let s = 0; s < segments; s++) indices.push(top, first + s + 1, first + s);
  for (let r = 0; r < rings.length - 1; r++) {
    const upper = rings[r], lower = rings[r + 1];
    for (let s = 0; s < segments; s++) {
      const au = upper + s, bu = upper + s + 1, al = lower + s, bl = lower + s + 1;
      indices.push(bu, bl, al, bu, al, au);
    }
  }
  const last = rings[rings.length - 1];
  for (let s = 0; s < segments; s++) indices.push(last + s + 1, bottom, last + s);
  return { positions, normals, uvs, indices };
}

function planeGeometry() {
  return {
    positions: [-0.5, 0, 0.5, 0.5, 0, 0.5, 0.5, 0, -0.5, -0.5, 0, -0.5],
    normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
    uvs: [0, 0, 1, 0, 1, 1, 0, 1],
    indices: [0, 1, 2, 0, 2, 3],
  };
}

/** Positions, normals, UVs and triangle indices for a unit primitive centred on its origin. */
export function createPrimitiveGeometry(kind) {
  const k = String(kind || '').toLowerCase();
  if (k === 'box') return boxGeometry();
  if (k === 'sphere') return sphereGeometry();
  if (k === 'plane') return planeGeometry();
  throw new MeshError('bad-primitive', `unknown primitive "${kind}" (use box, sphere or plane)`);
}

/**
 * Append a unit primitive node (box, sphere or plane) to a glTF document. The geometry bytes are
 * appended to buffer 0, aligned to 4 bytes, so existing accessors stay valid. Returns the new
 * document together with the updated buffer bytes; `bin` is set for GLB-style buffers and
 * `buffers` is the resolved buffer array.
 */
export function addPrimitiveNode(input, kind, opts = {}) {
  const model = input && input.json && input.primitives ? input : null;
  const json = model ? input.json : input;
  if (!json || typeof json !== 'object') throw new MeshError('bad-input', 'addPrimitiveNode expects a glTF document or loaded model');
  const k = String(kind || '').toLowerCase();
  if (!PRIMITIVE_NAMES[k]) throw new MeshError('bad-primitive', `unknown primitive "${kind}" (use box, sphere or plane)`);
  const geom = createPrimitiveGeometry(k);
  const binIn = opts.bin !== undefined ? opts.bin : (model ? model.bin : null);
  const buffersIn = opts.buffers !== undefined ? opts.buffers : (model ? model.buffers : null);
  const bufferDefs = json.buffers || [];
  const resolved = bufferDefs.length ? resolveBuffers(json, { bin: binIn, buffers: buffersIn, readUri: opts.readUri }) : [];
  const baseBytes = resolved[0] ? toBytes(resolved[0]) : new Uint8Array(0);
  const start = align4(baseBytes.length);
  const baseAccessors = json.accessors || [];
  const baseBufferViews = json.bufferViews || [];
  const newAccessors = [], newBufferViews = [], parts = [];
  let local = start;
  const addAccessor = (typed, type, componentType, extra = {}) => {
    const bytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
    const pad = align4(bytes.length) - bytes.length;
    const viewIndex = baseBufferViews.length + newBufferViews.length;
    const view = { buffer: 0, byteOffset: local, byteLength: bytes.length };
    if (extra.target != null) view.target = extra.target;
    newBufferViews.push(view);
    parts.push(bytes, new Uint8Array(pad));
    local += bytes.length + pad;
    const acc = { bufferView: viewIndex, componentType, count: typed.length / (type === 'VEC3' ? 3 : type === 'VEC2' ? 2 : 1), type };
    if (extra.min) acc.min = extra.min;
    if (extra.max) acc.max = extra.max;
    newAccessors.push(acc);
    return baseAccessors.length + newAccessors.length - 1;
  };
  const boundsMin = [Infinity, Infinity, Infinity], boundsMax = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < geom.positions.length; i += 3) {
    for (let c = 0; c < 3; c++) {
      const v = geom.positions[i + c];
      if (v < boundsMin[c]) boundsMin[c] = v;
      if (v > boundsMax[c]) boundsMax[c] = v;
    }
  }
  const position = addAccessor(new Float32Array(geom.positions), 'VEC3', 5126, { target: 34962, min: boundsMin, max: boundsMax });
  const normal = addAccessor(new Float32Array(geom.normals), 'VEC3', 5126, { target: 34962 });
  const uv = addAccessor(new Float32Array(geom.uvs), 'VEC2', 5126, { target: 34962 });
  const maxIndex = geom.indices.reduce((m, v) => Math.max(m, v), 0);
  const indexArray = maxIndex > 65535 ? new Uint32Array(geom.indices) : new Uint16Array(geom.indices);
  const indices = addAccessor(indexArray, 'SCALAR', indexArray instanceof Uint32Array ? 5125 : 5123, { target: 34963 });

  const total = local;
  const newBuffer = new Uint8Array(total);
  newBuffer.set(baseBytes, 0);
  let at = start;
  for (const part of parts) { newBuffer.set(part, at); at += part.length; }
  const newBuffers = resolved.slice();
  newBuffers[0] = newBuffer;

  let outBuffers;
  if (bufferDefs.length) {
    outBuffers = bufferDefs.map((def, i) => {
      if (i !== 0) return def;
      const next = { ...def, byteLength: total };
      if (typeof next.uri === 'string' && next.uri.startsWith('data:')) {
        const comma = next.uri.indexOf(',');
        const head = comma >= 0 ? next.uri.slice(0, comma) : 'data:application/octet-stream';
        const meta = /;base64/i.test(head) ? head : head + ';base64';
        next.uri = `${meta},${encodeBase64(newBuffer)}`;
      }
      return next;
    });
  } else {
    const def = { byteLength: total };
    // A .gltf document with no buffers needs a self-contained URI; GLB callers pass a bin chunk.
    if (binIn == null) def.uri = `data:application/octet-stream;base64,${encodeBase64(newBuffer)}`;
    outBuffers = [def];
  }

  const taken = new Set((json.nodes || []).map((n) => n?.name).filter(Boolean));
  const name = uniqueNodeName(taken, opts.name || PRIMITIVE_NAMES[k]);
  const node = { name, mesh: (json.meshes || []).length };
  const vec = (value, len, label) => {
    if (value == null) return null;
    if (!Array.isArray(value) || value.length !== len || value.some((v) => !Number.isFinite(Number(v)))) {
      throw new MeshError('bad-transform', `${label} must be ${len} finite numbers`);
    }
    return value.map(Number);
  };
  const translation = vec(opts.translation, 3, 'translation');
  const rotation = vec(opts.rotation, 4, 'rotation');
  const scale = vec(opts.scale, 3, 'scale');
  if (translation) node.translation = translation;
  if (rotation) node.rotation = rotation;
  if (scale) node.scale = scale;
  const nodeIndex = (json.nodes || []).length;
  const mesh = { name: PRIMITIVE_NAMES[k], primitives: [{ attributes: { POSITION: position, NORMAL: normal, TEXCOORD_0: uv }, indices }] };
  let outScenes = json.scenes;
  let outScene = json.scene;
  if (Array.isArray(json.scenes) && json.scenes.length) {
    const sceneIndex = Number.isInteger(json.scene) && json.scenes[json.scene] ? json.scene : 0;
    outScenes = json.scenes.map((sc, i) => (i === sceneIndex ? { ...sc, nodes: [...(sc.nodes || []), nodeIndex] } : sc));
  } else {
    outScenes = [{ nodes: [nodeIndex] }];
    outScene = 0;
  }
  const doc = {
    ...json,
    nodes: [...(json.nodes || []), node],
    meshes: [...(json.meshes || []), mesh],
    accessors: [...baseAccessors, ...newAccessors],
    bufferViews: [...baseBufferViews, ...newBufferViews],
    buffers: outBuffers,
    scenes: outScenes,
  };
  if (outScene !== undefined) doc.scene = outScene;
  const noUri = !outBuffers[0] || outBuffers[0].uri == null;
  const bin = binIn != null || model?.bin != null || noUri ? newBuffer : null;
  return { doc, bin, buffers: newBuffers };
}

/**
 * Copy one node and its descendant subtree, appending the copies to the same parent (or scene).
 * The new root node index is the first appended node (the old node count).
 */
export function duplicateNode(json, index) {
  const nodes = json?.nodes || [];
  if (!Number.isInteger(index) || index < 0 || index >= nodes.length) {
    throw new MeshError('bad-node', `node ${index} does not exist`);
  }
  const order = [], seen = new Set();
  const walk = (i) => {
    if (seen.has(i) || i < 0 || i >= nodes.length) return;
    seen.add(i);
    order.push(i);
    for (const c of nodes[i].children || []) walk(c);
  };
  walk(index);
  const map = new Map(order.map((old, k) => [old, nodes.length + k]));
  const clones = order.map((old) => {
    const src = nodes[old];
    const clone = { ...src };
    if (Array.isArray(src.children)) clone.children = src.children.map((c) => map.get(c) ?? c);
    for (const key of ['translation', 'rotation', 'scale', 'matrix']) {
      if (Array.isArray(src[key])) clone[key] = [...src[key]];
    }
    return clone;
  });
  const rootClone = map.get(index);
  const taken = new Set([...nodes.map((n) => n?.name), ...clones.map((n) => n?.name)].filter(Boolean));
  const base = nodes[index].name || `node_${index}`;
  clones[0].name = uniqueNodeName(taken, `${base} copy`);
  const outNodes = [...nodes, ...clones];
  let parent = -1;
  for (let i = 0; i < nodes.length; i++) {
    if ((nodes[i].children || []).includes(index)) { parent = i; break; }
  }
  let outScenes = json.scenes;
  if (parent >= 0) {
    outNodes[parent] = { ...outNodes[parent], children: [...(outNodes[parent].children || []), rootClone] };
  } else {
    let placed = false;
    if (Array.isArray(json.scenes)) {
      outScenes = json.scenes.map((sc) => {
        const list = sc?.nodes || [];
        if (list.includes(index)) { placed = true; return { ...sc, nodes: [...list, rootClone] }; }
        return sc;
      });
    }
    if (!placed) {
      if (Array.isArray(outScenes) && outScenes.length) {
        const sceneIndex = Number.isInteger(json.scene) && outScenes[json.scene] ? json.scene : 0;
        outScenes = outScenes.map((sc, i) => (i === sceneIndex ? { ...sc, nodes: [...(sc.nodes || []), rootClone] } : sc));
      } else {
        outScenes = [{ nodes: [rootClone] }];
      }
    }
  }
  const out = { ...json, nodes: outNodes };
  if (outScenes !== undefined) out.scenes = outScenes;
  if (out.scenes && json.scene === undefined && !Array.isArray(json.scenes)) out.scene = 0;
  return out;
}

/**
 * Remove the selected nodes and their descendants, remapping scene, child, skin and animation
 * node references. Nodes used as skin joints are refused so the skin stays valid.
 */
export function deleteNodes(json, indices) {
  const nodes = json?.nodes || [];
  const list = (Array.isArray(indices) ? indices : [indices]).filter((v) => Number.isInteger(v));
  if (!list.length) return json;
  for (const i of list) {
    if (i < 0 || i >= nodes.length) throw new MeshError('bad-node', `node ${i} does not exist`);
  }
  const remove = new Set();
  const collect = (i) => {
    if (remove.has(i)) return;
    remove.add(i);
    for (const c of nodes[i].children || []) collect(c);
  };
  for (const i of list) collect(i);
  for (let si = 0; si < (json.skins || []).length; si++) {
    const skin = json.skins[si];
    for (const j of skin.joints || []) {
      if (remove.has(j)) throw new MeshError('skinned-node', `node ${j} is a skin joint and cannot be deleted`);
    }
    if (skin.skeleton != null && remove.has(skin.skeleton)) {
      throw new MeshError('skinned-node', `node ${skin.skeleton} is a skin skeleton and cannot be deleted`);
    }
  }
  const map = new Map(), kept = [];
  nodes.forEach((node, i) => {
    if (remove.has(i)) return;
    map.set(i, kept.length);
    kept.push({ ...node });
  });
  for (const node of kept) {
    if (Array.isArray(node.children)) {
      node.children = node.children.filter((c) => map.has(c)).map((c) => map.get(c));
      if (!node.children.length) delete node.children;
    }
  }
  const out = { ...json, nodes: kept };
  if (Array.isArray(json.scenes)) {
    out.scenes = json.scenes.map((sc) => {
      const next = { ...sc };
      const listOut = (sc?.nodes || []).filter((n) => map.has(n)).map((n) => map.get(n));
      if (listOut.length) next.nodes = listOut;
      else delete next.nodes;
      return next;
    });
  }
  if (Array.isArray(json.skins)) {
    out.skins = json.skins.map((skin) => {
      const next = { ...skin };
      if (Array.isArray(skin.joints)) next.joints = skin.joints.map((j) => (map.has(j) ? map.get(j) : j));
      if (skin.skeleton != null) next.skeleton = map.has(skin.skeleton) ? map.get(skin.skeleton) : skin.skeleton;
      return next;
    });
  }
  if (Array.isArray(json.animations)) {
    out.animations = json.animations.map((anim) => {
      const next = { ...anim };
      if (Array.isArray(anim.channels)) {
        next.channels = anim.channels
          .filter((ch) => ch?.target?.node == null || map.has(ch.target.node))
          .map((ch) => (ch?.target?.node != null ? { ...ch, target: { ...ch.target, node: map.get(ch.target.node) } } : ch));
      }
      return next;
    });
  }
  return out;
}

/**
 * Apply a 4×4 world-space matrix to the selected nodes and their current world transforms,
 * converting each result back to local TRS relative to its parent. Selected descendants ride
 * their selected ancestor so a group move applies once.
 */
export function applyWorldTransform(json, indices, matrix) {
  const nodes = json?.nodes || [];
  const list = [...new Set((Array.isArray(indices) ? indices : [indices]).filter((v) => Number.isInteger(v)))];
  if (!list.length) return json;
  for (const i of list) {
    if (i < 0 || i >= nodes.length) throw new MeshError('bad-node', `node ${i} does not exist`);
  }
  const m = Array.from(matrix || []).map(Number);
  if (m.length !== 16 || m.some((v) => !Number.isFinite(v))) {
    throw new MeshError('bad-transform', 'world matrix must be 16 finite numbers');
  }
  const M = Float64Array.from(m);
  const { worlds, parentOf } = computeWorldMatrices(json);
  const chosen = new Set(list);
  const roots = list.filter((i) => {
    let p = parentOf[i];
    while (p >= 0) {
      if (chosen.has(p)) return false;
      p = parentOf[p];
    }
    return true;
  });
  let out = json;
  for (const i of roots) {
    const parent = parentOf[i];
    const world = mulMat4(M, worlds[i]);
    const local = parent >= 0 ? mulMat4(invertMat4(worlds[parent]), world) : world;
    const trs = decomposeTRS(local);
    out = setNodeTRS(out, i, { translation: trs.translation, rotation: trs.rotation, scale: trs.scale });
  }
  return out;
}

/** Resolve a relative glTF URI against a project-relative model path, refusing URLs and escapes above the project root. */
export function resolveModelUri(modelPath, uri) {
  if (typeof uri !== 'string' || !uri) throw new MeshError('bad-path', 'empty relative path');
  if (uri.includes('\0')) throw new MeshError('bad-path', 'path contains a NUL byte');
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(uri)) throw new MeshError('bad-path', `not a relative path: ${uri}`);
  let decoded = uri;
  try { decoded = decodeURIComponent(uri); } catch {}
  const parts = String(modelPath || '').replace(/\\/g, '/').split('/').slice(0, -1).filter((s) => s && s !== '.');
  for (const seg of decoded.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!parts.length) throw new MeshError('bad-path', `path escapes the project: ${uri}`);
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join('/');
}

/** Relative URI from a model file's folder to another project-relative path (e.g. `../assets/wood.png` or `tex/wood.png`). */
export function relativeModelUri(modelPath, targetPath) {
  if (typeof targetPath !== 'string' || !targetPath) throw new MeshError('bad-path', 'empty image path');
  if (targetPath.includes('\0')) throw new MeshError('bad-path', 'image path contains a NUL byte');
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(targetPath)) throw new MeshError('bad-path', `not a relative path: ${targetPath}`);
  const raw = targetPath.replace(/\\/g, '/');
  if (raw.startsWith('/')) throw new MeshError('bad-path', `not a relative path: ${targetPath}`);
  const target = [];
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!target.length) throw new MeshError('bad-path', `path escapes the project: ${targetPath}`);
      target.pop();
    } else {
      target.push(seg);
    }
  }
  if (!target.length) throw new MeshError('bad-path', 'empty image path');
  const dir = String(modelPath || '').replace(/\\/g, '/').split('/').slice(0, -1).filter((s) => s && s !== '.');
  let common = 0;
  while (common < dir.length && common < target.length && dir[common] === target[common]) common++;
  const rel = [...Array(dir.length - common).fill('..'), ...target.slice(common)];
  return rel.map((seg) => (seg === '..' ? seg : encodeURIComponent(seg))).join('/');
}

const MATERIAL_ALPHA_MODES = new Set(['OPAQUE', 'MASK', 'BLEND']);

function applyMaterialPatch(material, patch = {}) {
  if (!material || typeof material !== 'object' || Array.isArray(material)) {
    throw new MeshError('bad-material', 'material does not exist');
  }
  if (patch == null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new MeshError('bad-material', 'material patch must be an object');
  }
  const next = { ...material };
  if (patch.name !== undefined) {
    if (typeof patch.name !== 'string') throw new MeshError('bad-material', 'material name must be a string');
    const name = patch.name.trim();
    if (name) next.name = name;
    else delete next.name;
  }
  if (patch.baseColorFactor !== undefined) {
    const f = patch.baseColorFactor;
    if (!Array.isArray(f) || f.length !== 4 || f.some((v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1)) {
      throw new MeshError('bad-material', 'baseColorFactor must be four numbers between 0 and 1');
    }
    next.pbrMetallicRoughness = { ...(material.pbrMetallicRoughness || {}), baseColorFactor: f.slice() };
  }
  if (patch.alphaMode !== undefined) {
    const mode = String(patch.alphaMode).toUpperCase();
    if (!MATERIAL_ALPHA_MODES.has(mode)) {
      throw new MeshError('bad-material', `unknown alphaMode "${patch.alphaMode}" (use OPAQUE, MASK or BLEND)`);
    }
    next.alphaMode = mode;
  }
  if (patch.doubleSided !== undefined) {
    if (typeof patch.doubleSided !== 'boolean') throw new MeshError('bad-material', 'doubleSided must be true or false');
    next.doubleSided = patch.doubleSided;
  }
  return next;
}

/** Copy of a glTF document with one material's name, base colour factor, alpha mode or double-sided flag patched. */
export function setMaterial(json, index, patch = {}) {
  const materials = json?.materials || [];
  if (!Number.isInteger(index) || index < 0 || index >= materials.length) {
    throw new MeshError('bad-material', `material ${index} does not exist`);
  }
  return { ...json, materials: materials.map((m, i) => (i === index ? applyMaterialPatch(m, patch) : m)) };
}

/**
 * Copy of a glTF document with a new material assigned to the node's mesh primitives that have
 * none. Returns the document and the new material's index.
 */
export function addMaterialForNode(json, nodeIndex, patch = {}) {
  const nodes = json?.nodes || [];
  if (!Number.isInteger(nodeIndex) || nodeIndex < 0 || nodeIndex >= nodes.length) {
    throw new MeshError('bad-node', `node ${nodeIndex} does not exist`);
  }
  const meshIndex = nodes[nodeIndex].mesh;
  if (meshIndex == null) throw new MeshError('bad-node', `node ${nodeIndex} has no mesh`);
  const meshes = json.meshes || [];
  const mesh = meshes[meshIndex];
  if (!mesh) throw new MeshError('invalid-mesh', `node ${nodeIndex} references missing mesh ${meshIndex}`);
  const materials = json.materials || [];
  const index = materials.length;
  const material = applyMaterialPatch({}, patch);
  const primitives = (mesh.primitives || []).map((prim) => (prim.material == null ? { ...prim, material: index } : prim));
  const nextMesh = { ...mesh, primitives };
  return {
    doc: { ...json, materials: [...materials, material], meshes: meshes.map((m, i) => (i === meshIndex ? nextMesh : m)) },
    index,
  };
}

function materialTextureIndices(mat) {
  const pbr = mat?.pbrMetallicRoughness || {};
  const out = [];
  for (const ref of [pbr.baseColorTexture, pbr.metallicRoughnessTexture, mat?.normalTexture, mat?.occlusionTexture, mat?.emissiveTexture]) {
    if (ref && Number.isInteger(ref.index)) out.push(ref.index);
  }
  return out;
}

/**
 * Copy of a glTF document with a material's base-colour texture set, replaced or cleared. `image`
 * is null to clear, `{ uri, mimeType? }` for an external file relative to the model folder, or
 * `{ bytes, mimeType? }` to embed the image as a data URI.
 */
export function setMaterialBaseColorTexture(json, materialIndex, image) {
  const materials = json?.materials || [];
  if (!Number.isInteger(materialIndex) || materialIndex < 0 || materialIndex >= materials.length) {
    throw new MeshError('bad-material', `material ${materialIndex} does not exist`);
  }
  const mat = materials[materialIndex];
  const pbr = { ...(mat.pbrMetallicRoughness || {}) };
  if (image == null) {
    delete pbr.baseColorTexture;
    const nextMat = { ...mat, pbrMetallicRoughness: pbr };
    return { ...json, materials: materials.map((m, i) => (i === materialIndex ? nextMat : m)) };
  }
  if (typeof image === 'string') image = { uri: image };
  if (!image || typeof image !== 'object') throw new MeshError('bad-image', 'texture image must be null, a relative uri or image bytes');
  let imageDef;
  if (image.uri != null) {
    const uri = String(image.uri);
    if (!uri) throw new MeshError('bad-path', 'image path is empty');
    if (uri.includes('\0')) throw new MeshError('bad-path', 'image path contains a NUL byte');
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(uri)) throw new MeshError('bad-path', `image path must be relative to the model: ${uri}`);
    if (uri.startsWith('/') || uri.startsWith('\\')) throw new MeshError('bad-path', `image path must be relative to the model: ${uri}`);
    let decoded = uri;
    try { decoded = decodeURIComponent(uri); } catch {}
    if (decoded.replace(/\\/g, '/').split('/').includes('..')) {
      throw new MeshError('bad-path', `image path escapes the model folder: ${uri}`);
    }
    imageDef = { uri, ...(image.mimeType ? { mimeType: String(image.mimeType).toLowerCase() } : {}) };
  } else if (image.bytes != null) {
    imageDef = { uri: imageDataUri(image.bytes) };
  } else {
    throw new MeshError('bad-image', 'texture image needs a relative uri or image bytes');
  }

  const images = [...(json.images || [])];
  const textures = [...(json.textures || [])];
  const currentRef = pbr.baseColorTexture;
  const currentTexIndex = currentRef && Number.isInteger(currentRef.index) ? currentRef.index : null;
  const currentTex = currentTexIndex != null ? textures[currentTexIndex] : null;
  const currentImageIndex = currentTex && Number.isInteger(currentTex.source) ? currentTex.source : null;

  // Reuse an image entry with the same uri; otherwise overwrite the one this material alone uses
  // so repeated replacements do not grow the document.
  let imageIndex = images.findIndex((def) => def && def.uri === imageDef.uri);
  if (imageIndex < 0 && currentImageIndex != null && images[currentImageIndex]) {
    const sharedByTexture = textures.some((tex, ti) => ti !== currentTexIndex && tex && tex.source === currentImageIndex);
    const sharedByMaterial = (json.materials || []).some((other, mi) => mi !== materialIndex && currentTexIndex != null && materialTextureIndices(other).includes(currentTexIndex));
    if (!sharedByTexture && !sharedByMaterial) {
      images[currentImageIndex] = imageDef;
      imageIndex = currentImageIndex;
    }
  }
  if (imageIndex < 0) {
    imageIndex = images.length;
    images.push(imageDef);
  }
  let texIndex = currentTexIndex != null && currentTex && currentTex.source === imageIndex ? currentTexIndex : -1;
  if (texIndex < 0) texIndex = textures.findIndex((tex) => tex && tex.source === imageIndex);
  if (texIndex < 0) {
    texIndex = textures.length;
    textures.push({ source: imageIndex });
  }
  pbr.baseColorTexture = { index: texIndex, ...(currentRef && currentRef.texCoord ? { texCoord: currentRef.texCoord } : {}) };
  const nextMat = { ...mat, pbrMetallicRoughness: pbr };
  return {
    ...json,
    images,
    textures,
    materials: materials.map((m, i) => (i === materialIndex ? nextMat : m)),
  };
}

/** World-space bounds of the primitives that belong to the given node indices. */
export function boundsForNodes(model, indices) {
  const set = indices instanceof Set ? indices : new Set(indices || []);
  return meshBounds((model?.primitives || []).filter((p) => set.has(p.nodeIndex)));
}

/** Serialize an editable glTF document as `.glb` bytes or `.gltf` text. */
export function serializeMesh(doc, { format = 'glb', bin = null } = {}) {
  if (format === 'gltf') return stringifyGLTF(doc);
  if (format !== 'glb') throw new MeshError('bad-format', `unknown mesh format "${format}" (use glb or gltf)`);
  const copy = JSON.parse(JSON.stringify(doc));
  if (copy.buffers?.length === 1 && bin) delete copy.buffers[0].uri;
  return serializeGLB(copy, bin);
}

export function meshStats(model) {
  const prims = model.primitives || [];
  let vertices = 0, triangles = 0;
  for (const p of prims) {
    vertices += Math.floor(p.positions.length / 3);
    triangles += Math.floor(p.indices.length / 3);
  }
  return {
    nodes: (model.nodes || []).length,
    meshes: (model.json?.meshes || []).length,
    primitives: prims.length,
    vertices,
    triangles,
    materials: (model.materials || []).length,
    textures: (model.textures || []).length,
    images: (model.images || []).length,
  };
}

export function pivotPoint(bounds, pivot = 'origin') {
  if (!bounds || !bounds.min || !Number.isFinite(bounds.min[0])) return null;
  if (pivot === 'origin') return [0, 0, 0];
  if (pivot === 'center') return [...bounds.center];
  if (pivot === 'feet') return [bounds.center[0], bounds.min[1], bounds.center[2]];
  throw new MeshError('bad-pivot', `unknown pivot "${pivot}" (use origin, feet or center)`);
}

const DEG = Math.PI / 180;

function rotationMatrix(deg) {
  const [rx, ry, rz] = deg.map((v) => (Number(v) || 0) * DEG);
  const cx = Math.cos(rx), sx = Math.sin(rx);
  const cy = Math.cos(ry), sy = Math.sin(ry);
  const cz = Math.cos(rz), sz = Math.sin(rz);
  const mx = new Float64Array([1, 0, 0, 0, 0, cx, sx, 0, 0, -sx, cx, 0, 0, 0, 0, 1]);
  const my = new Float64Array([cy, 0, -sy, 0, 0, 1, 0, 0, sy, 0, cy, 0, 0, 0, 0, 1]);
  const mz = new Float64Array([cz, sz, 0, 0, -sz, cz, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  // Applied X, then Y, then Z.
  return mulMat4(mz, mulMat4(my, mx));
}

function translationMatrix(t) {
  return new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, t[0], t[1], t[2], 1]);
}

function scaleMatrix(s) {
  return new Float64Array([s[0], 0, 0, 0, 0, s[1], 0, 0, 0, 0, s[2], 0, 0, 0, 0, 1]);
}

function vec3Option(value, name, fallback) {
  if (value == null) return [...fallback];
  if (typeof value === 'number') return [value, value, value];
  if (!Array.isArray(value) || value.length !== 3 || value.some((v) => !Number.isFinite(Number(v)))) {
    throw new MeshError('bad-option', `${name} must be a number or three numbers`);
  }
  return value.map(Number);
}

/**
 * Return a copy of a glTF document with scale/rotate/translate applied in world space and an
 * optional pivot moved to the origin first. Accepts a loaded model or a glTF JSON document.
 */
export function transformMesh(input, options = {}) {
  const model = input && input.json && input.primitives ? input : null;
  const json = model ? model.json : input;
  if (!json || typeof json !== 'object') throw new MeshError('bad-input', 'transformMesh expects a glTF document or loaded model');
  const scale = vec3Option(options.scale, 'scale', [1, 1, 1]);
  const rotate = vec3Option(options.rotate, 'rotate', [0, 0, 0]);
  const translate = vec3Option(options.translate, 'translate', [0, 0, 0]);
  const pivot = options.pivot || 'origin';
  const bounds = options.bounds || (model ? model.bounds : null);
  let pivotOffset = [0, 0, 0];
  if (pivot !== 'origin') {
    const known = bounds || loadMesh(json, options).bounds;
    const point = pivotPoint(known, pivot);
    if (!point) throw new MeshError('no-bounds', `cannot pivot "${pivot}" a mesh without finite bounds`);
    pivotOffset = point;
  }
  let W = mulMat4(translationMatrix(translate), mulMat4(rotationMatrix(rotate), scaleMatrix(scale)));
  if (pivot !== 'origin') W = mulMat4(W, translationMatrix([-pivotOffset[0], -pivotOffset[1], -pivotOffset[2]]));
  const out = JSON.parse(JSON.stringify(json));
  const { parentOf } = computeWorldMatrices(out);
  for (const r of rootNodes(out, parentOf)) {
    const node = out.nodes?.[r];
    if (!node) continue;
    const next = mulMat4(W, nodeLocalMatrix(node));
    const trs = decomposeTRS(next);
    delete node.matrix;
    node.translation = trs.translation;
    node.rotation = trs.rotation;
    node.scale = trs.scale;
  }
  return out;
}

/** Serialize a glTF document (or loaded model) as GLB bytes or `.gltf` JSON text. */
export function writeMesh(input, { format = 'glb', bin = null } = {}) {
  const model = input && input.json && input.primitives ? input : null;
  const doc = JSON.parse(JSON.stringify(model ? model.json : input));
  if (format === 'gltf') return stringifyGLTF(doc);
  if (format !== 'glb') throw new MeshError('bad-format', `unknown mesh format "${format}" (use glb or gltf)`);
  let bytes = bin || model?.bin || null;
  if (!bytes && model?.buffers?.length === 1) bytes = model.buffers[0];
  if (bytes && doc.buffers?.length === 1) delete doc.buffers[0].uri;
  return serializeGLB(doc, bytes);
}
