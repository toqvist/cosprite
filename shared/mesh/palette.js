// Palette-bound texture workflow for flat/pixel-art 3D assets: project faces onto four orthographic
// views, quantize the rendered colour to a sprite palette and write a small PNG palette atlas with
// a nearest sampler. Node-only (palette files and PNG encoding); uses the shared renderer.
import fs from 'node:fs';
import { PNG } from 'pngjs';
import { MeshError, readAccessor } from './gltf.js';
import { renderFrameRGBA, projectPoint, VIEW_ORDER } from './render.js';

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const VIEW_OUTWARD = {
  front: [0, 0, 1],
  right: [1, 0, 0],
  back: [0, 0, -1],
  left: [-1, 0, 0],
};
const BARY_SAMPLES = [
  [1 / 3, 1 / 3, 1 / 3],
  [0.6, 0.2, 0.2], [0.2, 0.6, 0.2], [0.2, 0.2, 0.6],
  [0.46, 0.46, 0.08], [0.46, 0.08, 0.46], [0.08, 0.46, 0.46],
];

const clampByte = (v) => Math.max(0, Math.min(255, Math.round(Number(v))));
const isPngBytes = (bytes) => bytes && bytes.length >= 8 && PNG_MAGIC.every((b, i) => bytes[i] === b);
const rgbHex = (r, g, b) => '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');

function parseHexToken(token) {
  const m = /^#?([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$/.exec(String(token).trim());
  if (!m) return null;
  let hex = m[1];
  if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
  return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
}

function parseColorEntry(entry) {
  if (typeof entry === 'string') return parseHexToken(entry);
  if (Array.isArray(entry) && entry.length >= 3) {
    const rgb = [Number(entry[0]), Number(entry[1]), Number(entry[2])];
    return rgb.every(Number.isFinite) ? rgb.map(clampByte) : null;
  }
  if (entry && typeof entry === 'object') {
    if (typeof entry.hex === 'string') return parseHexToken(entry.hex);
    const rgb = [Number(entry.r), Number(entry.g), Number(entry.b)];
    if (rgb.every(Number.isFinite)) return rgb.map(clampByte);
  }
  return null;
}

function dedupeColors(colors) {
  const out = [];
  const seen = new Set();
  for (const rgb of colors) {
    if (!rgb) continue;
    const q = rgb.map(clampByte);
    const packed = (q[0] << 16) | (q[1] << 8) | q[2];
    if (seen.has(packed)) continue;
    seen.add(packed);
    out.push(q);
  }
  return out;
}

/** Parse a palette from `.hex`, `.gpl`, JSON, whitespace/comma separated hex lists or RGB lines. */
export function parsePaletteText(text) {
  const raw = String(text ?? '').trim();
  if (!raw) throw new MeshError('bad-palette', 'palette is empty');
  if (raw.startsWith('[') || raw.startsWith('{')) {
    let data;
    try { data = JSON.parse(raw); } catch (e) { throw new MeshError('bad-palette', `palette JSON could not be parsed: ${e.message}`); }
    const list = Array.isArray(data) ? data
      : Array.isArray(data.colors) ? data.colors
      : Array.isArray(data.palette) ? data.palette : null;
    if (!list) throw new MeshError('bad-palette', 'palette JSON needs an array of colours (or a colors/palette array)');
    const colors = dedupeColors(list.map(parseColorEntry));
    if (!colors.length) throw new MeshError('bad-palette', 'palette JSON has no readable colours');
    return colors;
  }
  const colors = [];
  for (const lineRaw of raw.split(/\r?\n/)) {
    const line = lineRaw.trim();
    if (!line) continue;
    if (/^gimp palette$/i.test(line) || /^(name|columns)\s*:/i.test(line)) continue;
    const gpl = /^(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})(?:\s+.*)?$/.exec(line);
    if (gpl) {
      const rgb = [Number(gpl[1]), Number(gpl[2]), Number(gpl[3])];
      if (rgb.every((v) => v <= 255)) colors.push(rgb);
      continue;
    }
    for (const token of line.split(/[\s,;]+/)) {
      if (!token) continue;
      const hex = parseHexToken(token.replace(/^["'[]+|["'\]]+$/g, ''));
      if (hex) colors.push(hex);
    }
  }
  const deduped = dedupeColors(colors);
  if (!deduped.length) throw new MeshError('bad-palette', 'palette has no readable colours');
  return deduped;
}

/** Read the distinct opaque colours from a palette PNG (for example a swatch atlas). */
export function parsePalettePng(bytes) {
  let png;
  try { png = PNG.sync.read(Buffer.from(bytes)); }
  catch (e) { throw new MeshError('bad-palette', `palette PNG could not be decoded: ${e.message}`); }
  const colors = [];
  const seen = new Set();
  for (let p = 0; p < png.width * png.height; p++) {
    const i = p * 4;
    if (png.data[i + 3] === 0) continue;
    const r = png.data[i], g = png.data[i + 1], b = png.data[i + 2];
    const packed = (r << 16) | (g << 8) | b;
    if (seen.has(packed)) continue;
    seen.add(packed);
    colors.push([r, g, b]);
  }
  if (!colors.length) throw new MeshError('bad-palette', 'palette PNG has no opaque pixels');
  return colors;
}

/** Load a palette from a file path (PNG/hex/gpl/json/text), inline hex list or colour array. */
export function loadPaletteSource(source) {
  if (Array.isArray(source)) {
    const colors = dedupeColors(source.map(parseColorEntry));
    if (!colors.length) throw new MeshError('bad-palette', 'palette needs at least one colour');
    return colors;
  }
  if (source instanceof Uint8Array) {
    return isPngBytes(source) ? parsePalettePng(source) : parsePaletteText(Buffer.from(source).toString('utf8'));
  }
  if (typeof source !== 'string' || !source.trim()) throw new MeshError('bad-palette', 'a palette is required');
  const value = source.trim();
  let exists = false;
  try { exists = fs.existsSync(value) && fs.statSync(value).isFile(); } catch {}
  if (exists) {
    const bytes = fs.readFileSync(value);
    return isPngBytes(bytes) ? parsePalettePng(bytes) : parsePaletteText(bytes.toString('utf8'));
  }
  try {
    return parsePaletteText(value);
  } catch (e) {
    if (/[./\\]/.test(value) || /^[\w-]+$/.test(value)) throw new MeshError('bad-palette', `palette file not found or unreadable: ${value}`);
    throw e;
  }
}

export function nearestPaletteIndex(rgb, palette) {
  const [r, g, b] = rgb;
  let best = 0;
  let bestDistance = Infinity;
  for (let i = 0; i < palette.length; i++) {
    const [pr, pg, pb] = palette[i];
    const dr = r - pr, dg = g - pg, db = b - pb;
    const distance = dr * dr + dg * dg + db * db;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = i;
      if (distance === 0) break;
    }
  }
  return best;
}

function pickView(p0, p1, p2) {
  const ux = p1[0] - p0[0], uy = p1[1] - p0[1], uz = p1[2] - p0[2];
  const vx = p2[0] - p0[0], vy = p2[1] - p0[1], vz = p2[2] - p0[2];
  let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz);
  if (len > 1e-12) { nx /= len; ny /= len; nz /= len; }
  else { nx = 0; ny = 0; nz = 1; }
  let best = 'front';
  let bestDot = -Infinity;
  for (const view of VIEW_ORDER) {
    const outward = VIEW_OUTWARD[view];
    const dot = nx * outward[0] + ny * outward[1] + nz * outward[2];
    if (dot > bestDot + 1e-12) { bestDot = dot; best = view; }
  }
  return best;
}

function framePixel(frame, x, y) {
  const px = Math.floor(x), py = Math.floor(y);
  if (px < 0 || py < 0 || px >= frame.width || py >= frame.height) return null;
  const i = (py * frame.width + px) * 4;
  if (frame.data[i + 3] === 0) return null;
  return [frame.data[i], frame.data[i + 1], frame.data[i + 2]];
}

function sampleTriangleColor(p0, p1, p2, view, views, frameInfo) {
  let r = 0, g = 0, b = 0, count = 0;
  const frame = views[view];
  for (const [wa, wb, wc] of BARY_SAMPLES) {
    const world = [
      p0[0] * wa + p1[0] * wb + p2[0] * wc,
      p0[1] * wa + p1[1] * wb + p2[1] * wc,
      p0[2] * wa + p1[2] * wb + p2[2] * wc,
    ];
    const p = projectPoint(world, view, frameInfo);
    const c = framePixel(frame, p.x, p.y);
    if (c) { r += c[0]; g += c[1]; b += c[2]; count++; }
  }
  if (!count) {
    const world = [(p0[0] + p1[0] + p2[0]) / 3, (p0[1] + p1[1] + p2[1]) / 3, (p0[2] + p1[2] + p2[2]) / 3];
    const p = projectPoint(world, view, frameInfo);
    let found = null;
    for (let radius = 1; radius <= 3 && !found; radius++) {
      for (let dy = -radius; dy <= radius && !found; dy++) {
        for (let dx = -radius; dx <= radius && !found; dx++) {
          found = framePixel(frame, p.x + dx, p.y + dy);
        }
      }
    }
    if (found) { r = found[0]; g = found[1]; b = found[2]; count = 1; }
  }
  return count ? [r / count, g / count, b / count] : null;
}

function faceNormal(localPositions, a, b, c) {
  const ax = localPositions[a * 3], ay = localPositions[a * 3 + 1], az = localPositions[a * 3 + 2];
  const ux = localPositions[b * 3] - ax, uy = localPositions[b * 3 + 1] - ay, uz = localPositions[b * 3 + 2] - az;
  const vx = localPositions[c * 3] - ax, vy = localPositions[c * 3 + 1] - ay, vz = localPositions[c * 3 + 2] - az;
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz);
  return len > 1e-12 ? [nx / len, ny / len, nz / len] : [0, 1, 0];
}

/**
 * Re-texture a static mesh for palette-bound art. Each face is projected onto one of the four
 * orthographic views, its colour quantized to the palette and written to a small PNG swatch atlas
 * (one flat palette colour per swatch, nearest sampler) to which every triangle maps.
 */
export function paletteModel(model, { palette, viewSize = 128, cellSize = 8 } = {}) {
  const colors = dedupeColors((Array.isArray(palette) ? palette : []).map(parseColorEntry));
  if (!colors.length) throw new MeshError('bad-palette', 'palette needs at least one colour');
  const size = Number.isInteger(viewSize) && viewSize >= 16 && viewSize <= 2048 ? viewSize : 128;
  const cell = Number.isInteger(cellSize) && cellSize >= 1 && cellSize <= 64 ? cellSize : 8;
  const b = model.bounds;
  if (!b || !b.min || !b.max || [...b.min, ...b.max].some((v) => !Number.isFinite(v))) {
    throw new MeshError('no-bounds', 'cannot re-texture a mesh without finite bounds');
  }
  const maxDim = Math.max(b.size[0], b.size[1], b.size[2]);
  if (!(maxDim > 0)) throw new MeshError('zero-bounds', 'cannot re-texture a mesh with zero-size bounds');
  if ((model.skins || []).length || (model.primitives || []).some((p) => p.skinned)) {
    throw new MeshError('unsupported-mesh', 'palette re-texture supports static meshes; unbind the rig first');
  }
  const original = model.json;
  if ((original?.animations || []).length) throw new MeshError('unsupported-mesh', 'palette re-texture supports static meshes; remove animations first');
  for (const mesh of original?.meshes || []) {
    for (const prim of mesh.primitives || []) {
      if (Array.isArray(prim.targets) && prim.targets.length) throw new MeshError('unsupported-mesh', 'palette re-texture does not support morph targets');
      if (prim.extensions?.KHR_draco_mesh_compression) throw new MeshError('unsupported-mesh', 'palette re-texture does not support compressed primitives; save an uncompressed GLB first');
    }
  }

  const views = {};
  for (const view of VIEW_ORDER) {
    views[view] = renderFrameRGBA(model, { size, background: 'transparent', shading: 'flat', wireframe: false, view, textures: true, onWarning: () => {} });
  }
  const frameInfo = { center: b.center, ppu: size / (maxDim * 1.1), size };

  const cols = Math.ceil(Math.sqrt(colors.length));
  const rows = Math.ceil(colors.length / cols);
  const atlasW = cols * cell, atlasH = rows * cell;
  const atlas = new PNG({ width: atlasW, height: atlasH });
  for (let i = 0; i < atlasW * atlasH; i++) {
    atlas.data[i * 4] = colors[0][0];
    atlas.data[i * 4 + 1] = colors[0][1];
    atlas.data[i * 4 + 2] = colors[0][2];
    atlas.data[i * 4 + 3] = 255;
  }
  colors.forEach(([r, g, bl], idx) => {
    const cx = (idx % cols) * cell, cy = Math.floor(idx / cols) * cell;
    for (let y = 0; y < cell; y++) {
      for (let x = 0; x < cell; x++) {
        const i = ((cy + y) * atlasW + cx + x) * 4;
        atlas.data[i] = r; atlas.data[i + 1] = g; atlas.data[i + 2] = bl; atlas.data[i + 3] = 255;
      }
    }
  });
  const atlasBytes = PNG.sync.write(atlas);
  const swatchUV = colors.map((_, idx) => {
    const cx = (idx % cols) * cell, cy = Math.floor(idx / cols) * cell;
    return [(cx + cell * 0.5) / atlasW, (cy + cell * 0.5) / atlasH];
  });

  const parts = [];
  const bufferViews = [];
  const accessors = [];
  let byteLength = 0;
  const align4 = (n) => (n + 3) & ~3;
  const addView = (bytes, target) => {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const pad = align4(data.length) - data.length;
    const view = { buffer: 0, byteOffset: byteLength, byteLength: data.length };
    if (target != null) view.target = target;
    bufferViews.push(view);
    parts.push(data);
    if (pad) parts.push(new Uint8Array(pad));
    byteLength += data.length + pad;
    return bufferViews.length - 1;
  };
  const addAccessor = (typed, type, componentType, extra = {}) => {
    const data = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
    const view = addView(data, extra.target);
    const comps = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[type] || 1;
    const acc = { bufferView: view, componentType, count: typed.length / comps, type };
    if (extra.min) acc.min = extra.min;
    if (extra.max) acc.max = extra.max;
    accessors.push(acc);
    return accessors.length - 1;
  };

  const buffers = model.buffers || [];
  const meshPrimMap = new Map();
  for (const prim of model.primitives || []) {
    const key = `${prim.meshIndex}:${prim.primitiveIndex}`;
    if (!meshPrimMap.has(key)) meshPrimMap.set(key, prim);
  }
  let totalTriangles = 0;
  const usedColours = new Set();

  const readAttr = (primDef, semantic) => {
    const index = primDef.attributes?.[semantic];
    return index != null ? readAccessor(original, index, buffers) : null;
  };

  const newMeshes = (original.meshes || []).map((mesh, mi) => {
    const primitives = (mesh.primitives || []).map((primDef, pi) => {
      const mp = meshPrimMap.get(`${mi}:${pi}`) || null;
      const attrs = primDef.attributes || {};
      if (attrs.POSITION == null) throw new MeshError('missing-position', `mesh ${mi} primitive ${pi} has no POSITION attribute`);
      const localPositions = mp?.localPositions || readAttr(primDef, 'POSITION');
      const localNormals = mp ? mp.localNormals : readAttr(primDef, 'NORMAL');
      const indices = mp?.indices || (primDef.indices != null
        ? Uint32Array.from(readAccessor(original, primDef.indices, buffers))
        : Uint32Array.from({ length: Math.floor(localPositions.length / 3) }, (_, i) => i));
      const worldPositions = mp?.positions || localPositions;
      const vertexCount = Math.floor(localPositions.length / 3);
      for (const index of indices) {
        if (!Number.isInteger(index) || index < 0 || index >= vertexCount) throw new MeshError('bad-topology', `mesh ${mi} primitive ${pi} references vertex ${index} outside 0..${vertexCount - 1}`);
      }
      const triangleCount = Math.floor(indices.length / 3);
      if (!triangleCount) throw new MeshError('bad-topology', `mesh ${mi} primitive ${pi} has no triangles`);
      const outPos = new Float32Array(triangleCount * 9);
      const outNorm = new Float32Array(triangleCount * 9);
      const outUv = new Float32Array(triangleCount * 6);
      const outIdx = new Uint32Array(triangleCount * 3);
      const factor = mp?.material?.baseColorFactor || [1, 1, 1, 1];
      const fallback = [factor[0] * 255, factor[1] * 255, factor[2] * 255];
      for (let t = 0; t < triangleCount; t++) {
        const tri = [indices[t * 3], indices[t * 3 + 1], indices[t * 3 + 2]];
        const world = tri.map((v) => [worldPositions[v * 3], worldPositions[v * 3 + 1], worldPositions[v * 3 + 2]]);
        const view = pickView(world[0], world[1], world[2]);
        const sampled = sampleTriangleColor(world[0], world[1], world[2], view, views, frameInfo) || fallback;
        const paletteIndex = nearestPaletteIndex(sampled, colors);
        usedColours.add(paletteIndex);
        const uv = swatchUV[paletteIndex];
        let normal = null;
        if (!localNormals) normal = faceNormal(localPositions, tri[0], tri[1], tri[2]);
        for (let k = 0; k < 3; k++) {
          const v = tri[k];
          const dst = (t * 3 + k) * 3;
          outPos[dst] = localPositions[v * 3];
          outPos[dst + 1] = localPositions[v * 3 + 1];
          outPos[dst + 2] = localPositions[v * 3 + 2];
          if (localNormals) {
            outNorm[dst] = localNormals[v * 3];
            outNorm[dst + 1] = localNormals[v * 3 + 1];
            outNorm[dst + 2] = localNormals[v * 3 + 2];
          } else {
            outNorm[dst] = normal[0];
            outNorm[dst + 1] = normal[1];
            outNorm[dst + 2] = normal[2];
          }
          outUv[(t * 3 + k) * 2] = uv[0];
          outUv[(t * 3 + k) * 2 + 1] = uv[1];
          outIdx[t * 3 + k] = t * 3 + k;
        }
      }
      const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < outPos.length; i += 3) {
        for (let c = 0; c < 3; c++) {
          min[c] = Math.min(min[c], outPos[i + c]);
          max[c] = Math.max(max[c], outPos[i + c]);
        }
      }
      const position = addAccessor(outPos, 'VEC3', 5126, { target: 34962, min, max });
      const normal = addAccessor(outNorm, 'VEC3', 5126, { target: 34962 });
      const uv = addAccessor(outUv, 'VEC2', 5126, { target: 34962 });
      const use32 = triangleCount * 3 > 65535;
      const indexTyped = use32 ? outIdx : Uint16Array.from(outIdx);
      const indicesAccessor = addAccessor(indexTyped, 'SCALAR', use32 ? 5125 : 5123, { target: 34963 });
      totalTriangles += triangleCount;
      return {
        ...primDef,
        attributes: { POSITION: position, NORMAL: normal, TEXCOORD_0: uv },
        indices: indicesAccessor,
        material: 0,
      };
    });
    return { ...mesh, primitives };
  });

  const imageView = addView(new Uint8Array(atlasBytes), null);
  const bin = new Uint8Array(byteLength);
  let at = 0;
  for (const part of parts) { bin.set(part, at); at += part.length; }

  const doc = {
    ...original,
    accessors,
    bufferViews,
    buffers: [{ byteLength: bin.length }],
    meshes: newMeshes,
    materials: [{
      name: 'palette',
      pbrMetallicRoughness: {
        baseColorFactor: [1, 1, 1, 1],
        baseColorTexture: { index: 0 },
        metallicFactor: 0,
        roughnessFactor: 1,
      },
    }],
    textures: [{ source: 0, sampler: 0 }],
    images: [{ bufferView: imageView, mimeType: 'image/png' }],
    samplers: [{ magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33071 }],
  };
  delete doc.skins;
  delete doc.extensionsUsed;
  delete doc.extensionsRequired;

  return {
    doc,
    bin,
    buffers: [bin],
    info: {
      views: [...VIEW_ORDER],
      viewSize: size,
      triangles: totalTriangles,
      paletteColours: colors.length,
      usedColours: usedColours.size,
      usedPaletteIndices: [...usedColours].sort((a, b) => a - b),
      atlas: { width: atlasW, height: atlasH, columns: cols, rows, cellSize: cell },
      imageBytes: atlasBytes.length,
      palette: colors.map(([r, g, bl]) => rgbHex(r, g, bl)),
    },
  };
}
