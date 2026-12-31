// Structured checks on a loaded mesh: scale, pivot, normals, UVs, topology, materials and extensions.
import { meshBounds, meshStats } from './model.js';
import { decodeImageData } from './render.js';
import { DRACO_EXT, KTX2_EXT } from './extension-constants.js';

const round = (v, digits = 3) => Number(Number(v).toFixed(digits));
const NORMAL_TOLERANCE = 1e-3;
const UV_TOLERANCE = 1e-4;
const AREA_EPSILON = 1e-12;
const UV_AREA_EPSILON = 1e-12;
const UV_OVERLAP_EPSILON = 1e-9;
const MAX_UV_OVERLAP_PAIRS = 100000;
const NEAREST = 9728;
const NEAREST_MIPMAP_NEAREST = 9984;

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

function computeConnectedParts(prims) {
  const ids = new Map();
  const parent = [];
  const sizes = [];
  const find = (x) => {
    while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
    return x;
  };
  const union = (a, b) => {
    a = find(a); b = find(b);
    if (a === b) return;
    if (sizes[a] < sizes[b]) { const t = a; a = b; b = t; }
    parent[b] = a; sizes[a] += sizes[b];
  };
  const idFor = (key) => {
    let id = ids.get(key);
    if (id === undefined) {
      id = parent.length;
      ids.set(key, id);
      parent.push(id);
      sizes.push(1);
    }
    return id;
  };
  const triangleIds = [];
  for (const prim of prims) {
    const pos = prim.positions;
    const idx = prim.indices || [];
    const vertexCount = Math.floor(pos.length / 3);
    for (let t = 0; t + 2 < idx.length; t += 3) {
      const a = idx[t], b = idx[t + 1], c = idx[t + 2];
      if (a >= vertexCount || b >= vertexCount || c >= vertexCount) continue;
      const ia = idFor(positionKey(pos, a));
      const ib = idFor(positionKey(pos, b));
      const ic = idFor(positionKey(pos, c));
      union(ia, ib);
      union(ib, ic);
      triangleIds.push(ia);
    }
  }
  if (!triangleIds.length) return { count: 0, components: [] };
  const counts = new Map();
  for (const id of triangleIds) {
    const root = find(id);
    counts.set(root, (counts.get(root) || 0) + 1);
  }
  const components = [...counts.values()].sort((a, b) => b - a);
  return { count: components.length, components };
}

function normalizePaletteInput(palette) {
  if (palette == null) return null;
  const list = palette instanceof Set ? [...palette] : palette;
  if (!Array.isArray(list)) return null;
  const out = [];
  const seen = new Set();
  for (const entry of list) {
    let rgb;
    if (typeof entry === 'string') {
      const m = /^#?([0-9a-fA-F]{6})$/.exec(entry.trim());
      if (!m) continue;
      rgb = [parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4, 6), 16)];
    } else if (Array.isArray(entry) && entry.length >= 3) {
      rgb = [Number(entry[0]), Number(entry[1]), Number(entry[2])];
    } else if (entry && typeof entry === 'object' && ['r', 'g', 'b'].every((k) => Number.isFinite(Number(entry[k])))) {
      rgb = [Number(entry.r), Number(entry.g), Number(entry.b)];
    } else continue;
    if (rgb.some((v) => !Number.isFinite(v))) continue;
    const clamped = rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))));
    const packed = (clamped[0] << 16) | (clamped[1] << 8) | clamped[2];
    if (seen.has(packed)) continue;
    seen.add(packed);
    out.push(clamped);
  }
  return out.length ? out : null;
}

const rgbHex = (r, g, b) => '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');

function trianglePairOverlapsUV(a, b, eps) {
  const axes = [
    [a.bx - a.ax, a.by - a.ay], [a.cx - a.bx, a.cy - a.by], [a.ax - a.cx, a.ay - a.cy],
    [b.bx - b.ax, b.by - b.ay], [b.cx - b.bx, b.cy - b.by], [b.ax - b.cx, b.ay - b.cy],
  ];
  for (const [ex, ey] of axes) {
    const len = Math.hypot(ex, ey);
    if (!(len > 0)) continue;
    const nx = -ey / len, ny = ex / len;
    const p = [a.ax, a.bx, a.cx].map((u, i) => u * nx + (i === 0 ? a.ay : i === 1 ? a.by : a.cy) * ny);
    const q = [b.ax, b.bx, b.cx].map((u, i) => u * nx + (i === 0 ? b.ay : i === 1 ? b.by : b.cy) * ny);
    const amin = Math.min(...p), amax = Math.max(...p);
    const bmin = Math.min(...q), bmax = Math.max(...q);
    if (amax <= bmin + eps || bmax <= amin + eps) return false;
  }
  return true;
}

function findUvOverlapPairs(tris) {
  if (tris.length < 2) return { pairs: 0, triangles: 0, capped: false };
  const order = tris.map((tri, index) => ({ tri, index })).sort((a, b) => a.tri.minX - b.tri.minX);
  const hit = new Set();
  let pairs = 0;
  let capped = false;
  for (let i = 0; i < order.length && !capped; i++) {
    const a = order[i].tri;
    for (let j = i + 1; j < order.length; j++) {
      const b = order[j].tri;
      if (b.minX >= a.maxX - UV_OVERLAP_EPSILON) break;
      if (b.maxY <= a.minY + UV_OVERLAP_EPSILON || a.maxY <= b.minY + UV_OVERLAP_EPSILON) continue;
      if (!trianglePairOverlapsUV(a, b, UV_OVERLAP_EPSILON)) continue;
      pairs++;
      hit.add(order[i].index);
      hit.add(order[j].index);
      if (pairs >= MAX_UV_OVERLAP_PAIRS) { capped = true; break; }
    }
  }
  return { pairs, triangles: hit.size, capped };
}

function collectUvGroups(prims) {
  const groups = new Map();
  const seenMeshPrims = new Set();
  prims.forEach((prim, pi) => {
    const mat = prim.material;
    const ref = mat?.baseColorTexture;
    if (!mat?.textured || !ref || !prim.uvs) return;
    const meshKey = `${prim.meshIndex}:${prim.primitiveIndex}`;
    if (seenMeshPrims.has(meshKey)) return;
    seenMeshPrims.add(meshKey);
    const key = ref.imageIndex != null ? `image:${ref.imageIndex}` : `texture:${ref.index}`;
    let group = groups.get(key);
    if (!group) {
      group = { path: ref.imageIndex != null ? `images[${ref.imageIndex}]` : `textures[${ref.index}]`, tris: [] };
      groups.set(key, group);
    }
    const uvs = prim.uvs;
    const uvCount = Math.floor(uvs.length / 2);
    const idx = prim.indices;
    for (let t = 0; t + 2 < idx.length; t += 3) {
      const ia = idx[t], ib = idx[t + 1], ic = idx[t + 2];
      if (ia >= uvCount || ib >= uvCount || ic >= uvCount) continue;
      const ax = uvs[ia * 2], ay = uvs[ia * 2 + 1];
      const bx = uvs[ib * 2], by = uvs[ib * 2 + 1];
      const cx = uvs[ic * 2], cy = uvs[ic * 2 + 1];
      if (![ax, ay, bx, by, cx, cy].every(Number.isFinite)) continue;
      const area2 = Math.abs((bx - ax) * (cy - ay) - (cx - ax) * (by - ay));
      if (!(area2 > UV_AREA_EPSILON)) continue;
      group.tris.push({
        ax, ay, bx, by, cx, cy,
        minX: Math.min(ax, bx, cx), maxX: Math.max(ax, bx, cx),
        minY: Math.min(ay, by, cy), maxY: Math.max(ay, by, cy),
        primIndex: pi, face: t / 3,
      });
    }
  });
  return [...groups.values()].filter((g) => g.tris.length > 1);
}

function checkTextureQuality(model, err) {
  const checkedTextures = new Set();
  const checkedImages = new Set();
  let jpegTextures = 0;
  let nonNearestSamplers = 0;
  for (const mat of model.materials || []) {
    const ref = mat.baseColorTexture;
    if (!ref) continue;
    if (!checkedTextures.has(ref.index)) {
      checkedTextures.add(ref.index);
      const nearestMag = ref.magFilter === NEAREST;
      const nearestMin = ref.minFilter === NEAREST || ref.minFilter === NEAREST_MIPMAP_NEAREST;
      if (!ref.hasSampler || !nearestMag || !nearestMin) {
        nonNearestSamplers++;
        err('texture-filter', `textures[${ref.index}]`, 'base-colour sampler is not nearest (missing or linear filtering); flat-colour and palette art need magFilter 9728 and minFilter 9728 or 9984', {
          sampler: ref.hasSampler ? true : false,
          magFilter: ref.magFilter,
          minFilter: ref.minFilter,
        });
      }
    }
    const imageIndex = ref.imageIndex;
    if (imageIndex == null || checkedImages.has(imageIndex)) continue;
    const image = model.images?.[imageIndex];
    if (!image) continue;
    checkedImages.add(imageIndex);
    const mime = String(image.mimeType || '').toLowerCase();
    const magicJpeg = image.bytes && image.bytes.length >= 3 && image.bytes[0] === 0xff && image.bytes[1] === 0xd8 && image.bytes[2] === 0xff;
    if (mime === 'image/jpeg' || magicJpeg) {
      jpegTextures++;
      err('texture-encoding', `images[${imageIndex}]`, 'base-colour texture is JPEG; flat-colour and palette art need lossless PNG', { mimeType: image.mimeType || 'image/jpeg' });
    }
  }
  return { jpegTextures, nonNearestSamplers };
}

function checkTexturePalette(model, paletteColors, err) {
  const allowed = new Set(paletteColors.map(([r, g, b]) => (r << 16) | (g << 8) | b));
  const checkedImages = new Set();
  let offPalettePixels = 0;
  let opaqueTexturePixels = 0;
  for (const mat of model.materials || []) {
    const ref = mat.baseColorTexture;
    if (!ref || ref.imageIndex == null || checkedImages.has(ref.imageIndex)) continue;
    checkedImages.add(ref.imageIndex);
    const image = model.images?.[ref.imageIndex];
    if (!image) continue;
    const decoded = decodeImageData(image);
    if (decoded.error) continue;
    const { width, height, data } = decoded;
    let off = 0;
    let opaque = 0;
    let example = null;
    const distinct = new Set();
    let capped = false;
    for (let p = 0; p < width * height; p++) {
      const i = p * 4;
      if (data[i + 3] === 0) continue;
      opaque++;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const packed = (r << 16) | (g << 8) | b;
      if (allowed.has(packed)) continue;
      off++;
      if (!example) example = rgbHex(r, g, b);
      if (distinct.size < 1024) distinct.add(packed);
      else capped = true;
    }
    opaqueTexturePixels += opaque;
    offPalettePixels += off;
    if (off > 0) {
      const countLabel = capped ? `>${distinct.size}` : `${distinct.size}`;
      err('off-palette-texture', `images[${ref.imageIndex}]`, `${off} of ${opaque} opaque texture pixels are outside the palette (${countLabel} distinct colours, e.g. ${example})`, {
        image: ref.imageIndex,
        offPalette: off,
        opaquePixels: opaque,
        distinctColours: distinct.size,
        distinctCapped: capped,
        example,
      });
    }
  }
  return { offPalettePixels, opaqueTexturePixels };
}

export function validateMesh(model, { watertight = false, quality = false, palette = null } = {}) {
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

  // --- quality gates (opt-in) ------------------------------------------------------
  let qualityInfo = null;
  const paletteColors = palette != null ? normalizePaletteInput(palette) : null;
  if (quality || paletteColors) {
    qualityInfo = {
      connectedParts: null,
      uvOverlapPairs: null,
      uvOverlapTriangles: null,
      offPalettePixels: null,
      opaqueTexturePixels: null,
      jpegTextures: null,
      nonNearestSamplers: null,
    };
    if (quality) {
      const connected = computeConnectedParts(prims);
      qualityInfo.connectedParts = connected.count;
      if (connected.count > 1) {
        err('multiple-components', 'mesh', `mesh has ${connected.count} connected parts; join loose parts into one mesh`, {
          count: connected.count,
          components: connected.components.slice(0, 20),
        });
      }
      let totalPairs = 0;
      let totalTriangles = 0;
      for (const group of collectUvGroups(prims)) {
        const overlap = findUvOverlapPairs(group.tris);
        if (!overlap.pairs) continue;
        totalPairs += overlap.pairs;
        totalTriangles += overlap.triangles;
        const pairWord = overlap.pairs === 1 ? 'pair overlaps' : 'pairs overlap';
        err('uv-overlap', group.path, `${overlap.pairs}${overlap.capped ? '+' : ''} triangle ${pairWord} in texture space (${overlap.triangles} triangles)`, {
          pairs: overlap.pairs,
          triangles: overlap.triangles,
          ...(overlap.capped ? { capped: true } : {}),
        });
      }
      qualityInfo.uvOverlapPairs = totalPairs;
      qualityInfo.uvOverlapTriangles = totalTriangles;
      const style = checkTextureQuality(model, err);
      qualityInfo.jpegTextures = style.jpegTextures;
      qualityInfo.nonNearestSamplers = style.nonNearestSamplers;
    }
    if (paletteColors) {
      const purity = checkTexturePalette(model, paletteColors, err);
      qualityInfo.offPalettePixels = purity.offPalettePixels;
      qualityInfo.opaqueTexturePixels = purity.opaqueTexturePixels;
    }
  }

  const stats = {
    ...meshStats(model),
    bounds,
    size: bounds && boundsOk ? bounds.size : null,
    pivotOffset,
    unit,
    ...(qualityInfo ? { quality: qualityInfo } : {}),
  };
  return { ok: errors.length === 0, errors, warnings, stats };
}
