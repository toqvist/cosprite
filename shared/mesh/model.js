// Normalised triangle mesh model built from glTF 2.0, plus bounds, stats, transform and write helpers.
import {
  MeshError, parseMesh, resolveBuffers, resolveImages, readAccessor, computeWorldMatrices, nodePaths,
  rootNodes, extractMaterials, linkMaterialTextures, defaultMaterial, nodeLocalMatrix, mulMat4, trsMatrix,
  decomposeTRS, transformPoint, normalMatrix, transformNormalPreserveLength, serializeGLB, stringifyGLTF,
} from './gltf.js';

/**
 * Load a `.glb` buffer, `.gltf` text/object or parsed document into a world-space triangle model.
 * Options: `readUri(uri, index)` resolves external buffers, `buffers` supplies them directly,
 * `readImage(uri, index)` resolves external images and `images` maps image URIs to bytes.
 */
export function loadMesh(input, opts = {}) {
  const { json, bin } = parseMesh(input);
  const buffers = resolveBuffers(json, { bin, buffers: opts.buffers, readUri: opts.readUri });
  const resolvedImages = resolveImages(json, buffers, { images: opts.images, readImage: opts.readImage });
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

  function readSkin(node, nodeIndex, attributes, vertexCount) {
    const skin = skins[node.skin];
    if (!skin) throw new MeshError('bad-skin', `node ${nodeIndex} references missing skin ${node.skin}`);
    if (attributes.JOINTS_0 == null || attributes.WEIGHTS_0 == null) {
      throw new MeshError('missing-skin-attributes', `node ${nodeIndex} uses skin ${node.skin} but its primitive has no JOINTS_0/WEIGHTS_0`);
    }
    const sets = [{ j: attributes.JOINTS_0, w: attributes.WEIGHTS_0 }];
    if (attributes.JOINTS_1 != null && attributes.WEIGHTS_1 != null) sets.push({ j: attributes.JOINTS_1, w: attributes.WEIGHTS_1 });
    const influenceCount = sets.length * 4;
    const vertexJoints = new Uint32Array(vertexCount * influenceCount);
    const vertexWeights = new Float64Array(vertexCount * influenceCount);
    sets.forEach((set, si) => {
      const jr = readAccessor(json, set.j, buffers);
      const wr = readAccessor(json, set.w, buffers);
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
      const rawPositions = readAccessor(json, attributes.POSITION, buffers);
      const vertexCount = Math.floor(rawPositions.length / 3);
      const localPositions = Float64Array.from(rawPositions.subarray(0, vertexCount * 3));
      let localNormals = null;
      if (attributes.NORMAL != null) {
        const raw = readAccessor(json, attributes.NORMAL, buffers);
        if (raw.length < vertexCount * 3) throw new MeshError('bad-accessor', `primitive ${pIndex} has too few normals for ${vertexCount} vertices`);
        localNormals = Float64Array.from(raw.subarray(0, vertexCount * 3));
      }
      let uvs = null;
      if (attributes.TEXCOORD_0 != null) {
        const raw = readAccessor(json, attributes.TEXCOORD_0, buffers);
        const uvCount = Math.floor(raw.length / 2);
        uvs = new Float64Array(uvCount * 2);
        for (let i = 0; i < uvCount; i++) { uvs[i * 2] = raw[i * 2]; uvs[i * 2 + 1] = raw[i * 2 + 1]; }
      }
      let indices;
      if (prim.indices != null) {
        const raw = readAccessor(json, prim.indices, buffers);
        indices = Uint32Array.from(raw);
      } else {
        indices = new Uint32Array(vertexCount);
        for (let i = 0; i < vertexCount; i++) indices[i] = i;
      }
      const skinned = node.skin != null;
      const skinData = skinned ? readSkin(node, nodeIndex, attributes, vertexCount) : null;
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
