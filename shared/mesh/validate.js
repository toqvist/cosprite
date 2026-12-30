// Structured checks on a loaded mesh: scale, pivot, normals, UVs, topology, materials and extensions.
import { meshBounds, meshStats } from './model.js';
import { DRACO_EXT, KTX2_EXT } from './extension-constants.js';

const round = (v, digits = 3) => Number(Number(v).toFixed(digits));
const NORMAL_TOLERANCE = 1e-3;
const UV_TOLERANCE = 1e-4;
const AREA_EPSILON = 1e-12;

function positionKey(pos, i) {
  // Weld by exact position so vertex seams for normals/UVs do not read as open edges.
  return `${pos[i * 3]},${pos[i * 3 + 1]},${pos[i * 3 + 2]}`;
}

function unitHint(maxDim) {
  if (!(maxDim > 0)) return null;
  if (maxDim <= 0.05) return 'millimetres (very small for a metre-scale scene)';
  if (maxDim <= 2) return 'metres';
  if (maxDim <= 200) return 'centimetres';
  return 'large (check the export scale)';
}

export function validateMesh(model, { watertight = false } = {}) {
  const errors = [], warnings = [];
  const err = (code, path, message, extra = {}) => errors.push({ code, path, message, ...extra });
  const warn = (code, path, message, extra = {}) => warnings.push({ code, path, message, ...extra });
  const prims = model.primitives || [];

  // --- scale and pivot ------------------------------------------------------------
  const bounds = model.bounds || meshBounds(prims);
  let boundsOk = !!bounds;
  if (bounds) {
    for (const key of ['min', 'max']) {
      if (!bounds[key] || bounds[key].some((v) => !Number.isFinite(v))) boundsOk = false;
    }
  }
  let maxDim = null, pivotOffset = null, unit = null;
  if (prims.length === 0) {
    err('no-geometry', 'mesh', 'mesh has no triangle geometry');
    boundsOk = false;
  } else if (!boundsOk) {
    err('no-bounds', 'bounds', 'mesh bounds are missing or contain NaN/non-finite positions');
  } else {
    maxDim = Math.max(bounds.size[0], bounds.size[1], bounds.size[2]);
    unit = unitHint(maxDim);
    if (!(maxDim > 0)) {
      err('zero-bounds', 'bounds', 'mesh bounds have zero size');
    } else {
      pivotOffset = { x: bounds.center[0], y: bounds.min[1], z: bounds.center[2] };
      const distance = Math.hypot(pivotOffset.x, pivotOffset.y, pivotOffset.z);
      if (distance > maxDim * 0.01) {
        warn('pivot-offset', 'bounds', `bottom centre is ${round(distance)} from the origin (${round((distance / maxDim) * 100, 1)}% of the largest dimension)`, { offset: pivotOffset, distance: round(distance) });
      }
    }
  }

  // --- extensions -----------------------------------------------------------------
  const decoded = new Set(model.extensionsDecoded || []);
  const unsupported = (model.extensionsRequired || []).filter((ext) => !decoded.has(ext));
  if (unsupported.length) {
    const hints = [];
    if (unsupported.includes(DRACO_EXT)) hints.push('Draco needs the optional draco3d decoder (npm install draco3d) or options.dracoDecoder');
    if (unsupported.includes(KTX2_EXT)) hints.push('KTX2 needs a Basis Universal transcoder as options.ktx2Decoder');
    const hint = hints.length ? ` (${hints.join('; ')})` : '';
    err('unsupported-extension', 'extensionsRequired', `required extensions are not supported or their decoder is unavailable: ${unsupported.join(', ')}${hint}`, { extensions: unsupported });
  }
  const unusedOptional = (model.extensionsUsed || []).filter((ext) => !decoded.has(ext));
  if (unusedOptional.length) {
    warn('used-extension', 'extensionsUsed', `file uses optional extensions: ${unusedOptional.join(', ')}`, { extensions: unusedOptional });
  }

  // --- material and texture references --------------------------------------------
  const rawMaterials = model.json?.materials || [];
  const textures = model.textures || [];
  const images = model.images || [];
  rawMaterials.forEach((mat, mi) => {
    const refs = [];
    const pbr = mat.pbrMetallicRoughness || {};
    for (const ref of [pbr.baseColorTexture, pbr.metallicRoughnessTexture, mat.normalTexture, mat.occlusionTexture, mat.emissiveTexture]) {
      if (ref && ref.index != null) refs.push(ref.index);
    }
    for (const t of refs) {
      if (!Number.isInteger(t) || t < 0 || t >= textures.length) {
        err('invalid-texture', `materials[${mi}]`, `material references missing texture ${t}`);
      }
    }
  });
  textures.forEach((tex, ti) => {
    if (tex.source != null && (!Number.isInteger(tex.source) || tex.source < 0 || tex.source >= images.length)) {
      err('invalid-image', `textures[${ti}]`, `texture references missing image ${tex.source}`);
    }
    const ktxSource = tex.extensions?.KHR_texture_basisu?.source;
    if (ktxSource != null && (!Number.isInteger(ktxSource) || ktxSource < 0 || ktxSource >= images.length)) {
      err('invalid-image', `textures[${ti}]`, `texture references missing KTX2 image ${ktxSource}`);
    }
  });
  images.forEach((image, ii) => {
    if (image && image.error) {
      const label = image.uri && !String(image.uri).startsWith('data:') ? ` (${image.uri})` : '';
      warn('unresolved-image', `images[${ii}]`, `image ${ii}${label}: ${image.error}`);
    }
  });

  // --- per primitive --------------------------------------------------------------
  prims.forEach((prim, pi) => {
    const path = `primitives[${pi}]`;
    const positions = prim.positions;
    const vertexCount = Math.floor(positions.length / 3);

    if (prim.materialIndex != null && (!Number.isInteger(prim.materialIndex) || prim.materialIndex < 0 || prim.materialIndex >= rawMaterials.length)) {
      err('invalid-material', path, `primitive references missing material ${prim.materialIndex}`);
    }

    // normals
    if (!prim.normals) {
      err('missing-normals', path, 'primitive has no NORMAL attribute');
    } else {
      let bad = 0;
      for (let i = 0; i < vertexCount; i++) {
        const x = prim.normals[i * 3], y = prim.normals[i * 3 + 1], z = prim.normals[i * 3 + 2];
        const len = Math.hypot(x, y, z);
        if (!Number.isFinite(len) || len <= 1e-8 || Math.abs(len - 1) > NORMAL_TOLERANCE) bad++;
      }
      if (bad > 0) err('invalid-normal', path, `${bad} normals are zero-length or not unit length`, { count: bad });
    }

    // UVs
    const textured = !!prim.material?.textured;
    if (!prim.uvs) {
      if (textured) err('textured-without-uvs', path, 'textured material is used without a TEXCOORD_0 attribute');
      else warn('missing-uvs', path, 'primitive has no TEXCOORD_0 attribute');
    } else {
      let outside = 0;
      const uvCount = Math.floor(prim.uvs.length / 2);
      for (let i = 0; i < uvCount; i++) {
        const u = prim.uvs[i * 2], v = prim.uvs[i * 2 + 1];
        if (!Number.isFinite(u) || !Number.isFinite(v) || u < -UV_TOLERANCE || u > 1 + UV_TOLERANCE || v < -UV_TOLERANCE || v > 1 + UV_TOLERANCE) outside++;
      }
      if (outside > 0) warn('uv-out-of-range', path, `${outside} UV coordinates lie outside 0..1`, { count: outside });
    }

    // topology
    const indices = prim.indices;
    if (indices.length % 3 !== 0) {
      err('bad-topology', path, `index count ${indices.length} is not a multiple of 3`);
    }
    let repeated = 0, degenerate = 0, outOfRange = 0;
    const edgeFaces = new Map();
    const triangleCount = Math.floor(indices.length / 3);
    for (let t = 0; t < triangleCount; t++) {
      const a = indices[t * 3], b = indices[t * 3 + 1], c = indices[t * 3 + 2];
      if (a >= vertexCount || b >= vertexCount || c >= vertexCount) { outOfRange++; continue; }
      if (a === b || b === c || a === c) { repeated++; continue; }
      const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
      const bx = positions[b * 3], by = positions[b * 3 + 1], bz = positions[b * 3 + 2];
      const cx = positions[c * 3], cy = positions[c * 3 + 1], cz = positions[c * 3 + 2];
      const ux = bx - ax, uy = by - ay, uz = bz - az;
      const vx = cx - ax, vy = cy - ay, vz = cz - az;
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const area2 = Math.hypot(nx, ny, nz);
      if (!(area2 > AREA_EPSILON)) degenerate++;
      const ka = positionKey(positions, a), kb = positionKey(positions, b), kc = positionKey(positions, c);
      for (const [p, q] of [[ka, kb], [kb, kc], [kc, ka]]) {
        const key = p < q ? p + '|' + q : q + '|' + p;
        edgeFaces.set(key, (edgeFaces.get(key) || 0) + 1);
      }
    }
    if (outOfRange > 0) err('index-out-of-range', path, `${outOfRange} triangles reference vertices outside the primitive`, { count: outOfRange });
    if (repeated > 0) err('repeated-index', path, `${repeated} triangles repeat an index`, { count: repeated });
    if (degenerate > 0) err('degenerate-triangle', path, `${degenerate} zero-area triangles`, { count: degenerate });
    let boundary = 0, nonManifold = 0;
    for (const faces of edgeFaces.values()) {
      if (faces === 1) boundary++;
      else if (faces > 2) nonManifold++;
    }
    if (nonManifold > 0) err('non-manifold-edge', path, `${nonManifold} edges are shared by more than two triangles`, { count: nonManifold });
    if (boundary > 0) {
      if (watertight) err('boundary-edge', path, `${boundary} boundary edges (open mesh or holes)`, { count: boundary });
      else warn('boundary-edge', path, `${boundary} boundary edges (open mesh or holes)`, { count: boundary });
    }
  });

  const stats = {
    ...meshStats(model),
    bounds,
    size: bounds && boundsOk ? bounds.size : null,
    pivotOffset,
    unit,
  };
  return { ok: errors.length === 0, errors, warnings, stats };
}
