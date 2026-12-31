// Deterministic software rasterizer for loaded meshes: fixed orthographic views, z-buffer,
// orthographic camera framed from bounds, fixed top-left directional light. Pure JS + pngjs.
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';
import { MeshError } from './gltf.js';

export const VIEW_ORDER = ['front', 'right', 'back', 'left'];

const VIEW_FORWARD = {
  front: [0, 0, -1],
  right: [-1, 0, 0],
  back: [0, 0, 1],
  left: [1, 0, 0],
};

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const normalize = (v) => {
  const len = Math.hypot(v[0], v[1], v[2]);
  return len > 0 ? [v[0] / len, v[1] / len, v[2] / len] : [0, 0, 0];
};
const LIGHT = normalize([-0.4, 0.7, -0.6]); // top-left light in front of the model (view space: right, up, toward camera)

/** Camera basis for a named orthographic view (glTF +Y up). */
export function viewBasis(view) {
  const forward = VIEW_FORWARD[view];
  if (!forward) throw new MeshError('bad-views', `unknown view "${view}" (use ${VIEW_ORDER.join(', ')})`);
  const up = [0, 1, 0];
  const right = normalize(cross(forward, up));
  const up2 = normalize(cross(right, forward));
  return { forward, right, up: up2 };
}

export function parseBackground(background = 'transparent') {
  if (background == null) return null;
  if (background === 'transparent' || background === 'none') return null;
  const m = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(String(background).trim());
  if (!m) throw new MeshError('bad-background', `bad background "${background}" (use transparent or #rrggbb)`);
  let hex = m[1];
  if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
  return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
}

function camera(center, ppu, size, yaw = 0) {
  return { center, ppu, half: size / 2, cos: Math.cos(yaw), sin: Math.sin(yaw), yaw };
}

function makeProjector(basis, cam) {
  const { center, ppu, half, cos, sin, yaw } = cam;
  const { right, up, forward } = basis;
  return (p) => {
    let x = p[0] - center[0], y = p[1] - center[1], z = p[2] - center[2];
    if (yaw) { const xr = x * cos + z * sin; const zr = -x * sin + z * cos; x = xr; z = zr; }
    return [
      half + (x * right[0] + y * right[1] + z * right[2]) * ppu,
      half - (x * up[0] + y * up[1] + z * up[2]) * ppu,
      x * forward[0] + y * forward[1] + z * forward[2],
    ];
  };
}

function normalToView(n, basis, cam) {
  let x = n[0], y = n[1], z = n[2];
  if (cam.yaw) { const xr = x * cam.cos + z * cam.sin; const zr = -x * cam.sin + z * cam.cos; x = xr; z = zr; }
  return [
    x * basis.right[0] + y * basis.right[1] + z * basis.right[2],
    x * basis.up[0] + y * basis.up[1] + z * basis.up[2],
    x * basis.forward[0] + y * basis.forward[1] + z * basis.forward[2],
  ];
}

/** Project a world point for a view; exported for orientation checks. */
export function projectPoint(point, view, { center, ppu, size, yaw = 0 }) {
  const basis = viewBasis(view);
  const cam = camera(center, ppu, size, yaw);
  const [x, y, depth] = makeProjector(basis, cam)(point);
  return { x, y, depth };
}

function frameFor(model, size, turntable) {
  const b = model.bounds;
  if (!b || !b.min || !b.max || b.min.some((v) => !Number.isFinite(v)) || b.max.some((v) => !Number.isFinite(v))) {
    throw new MeshError('no-bounds', 'cannot render a mesh without finite bounds');
  }
  const maxDim = Math.max(b.size[0], b.size[1], b.size[2]);
  if (!(maxDim > 0)) throw new MeshError('zero-bounds', 'cannot render a mesh with zero-size bounds');
  let extent = maxDim;
  if (turntable) {
    const rx = Math.max(Math.abs(b.min[0] - b.center[0]), Math.abs(b.max[0] - b.center[0]));
    const rz = Math.max(Math.abs(b.min[2] - b.center[2]), Math.abs(b.max[2] - b.center[2]));
    extent = Math.max(maxDim, 2 * Math.hypot(rx, rz));
  }
  return { center: b.center, ppu: size / (extent * 1.1) };
}

// ---------------------------------------------------------------------------------------
// Base colour texture sampling

const MAX_TEXTURE_SIZE = 4096;
const REPEAT = 10497, CLAMP_TO_EDGE = 33071, MIRRORED_REPEAT = 33648;
// Decoded RGBA is shared across renders and materials through the resolved image object.
const DECODED_IMAGES = new WeakMap();

function pngDimensions(bytes) {
  if (bytes.length < 24) return null;
  const u32 = (o) => ((bytes[o] << 24) | (bytes[o + 1] << 16) | (bytes[o + 2] << 8) | bytes[o + 3]) >>> 0;
  return { width: u32(16), height: u32(20) };
}

function jpegDimensions(bytes) {
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) { i++; continue; }
    let marker = bytes[i + 1];
    while (marker === 0xff && i + 2 < bytes.length) { i++; marker = bytes[i + 1]; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) break;
    const len = (bytes[i + 2] << 8) | bytes[i + 3];
    if (len < 2) break;
    const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      return { height: (bytes[i + 5] << 8) | bytes[i + 6], width: (bytes[i + 7] << 8) | bytes[i + 8] };
    }
    i += 2 + len;
  }
  return null;
}

export function decodeImageData(image) {
  if (!image || typeof image !== 'object') return { error: 'image not found' };
  if (DECODED_IMAGES.has(image)) return DECODED_IMAGES.get(image);
  let result;
  const fail = (error) => { result = { error }; };
  if (image.error) fail(image.error);
  else if (image.rgba) {
    const width = Number(image.width), height = Number(image.height);
    if (!(width > 0) || !(height > 0)) fail('image has zero size');
    else if (width > MAX_TEXTURE_SIZE || height > MAX_TEXTURE_SIZE) fail('image is over 4096×4096');
    else if (image.rgba.length < width * height * 4) fail('image pixel data is truncated');
    else result = { width, height, data: image.rgba };
  } else if (!image.bytes || !image.bytes.length) fail('image not found');
  else {
    const mime = String(image.mimeType || '').toLowerCase();
    if (mime !== 'image/png' && mime !== 'image/jpeg') fail('unsupported image type');
    else {
      const dims = mime === 'image/png' ? pngDimensions(image.bytes) : jpegDimensions(image.bytes);
      if (dims && (!(dims.width > 0) || !(dims.height > 0))) fail('image has zero size');
      else if (dims && (dims.width > MAX_TEXTURE_SIZE || dims.height > MAX_TEXTURE_SIZE)) fail('image is over 4096×4096');
      else {
        try {
          if (mime === 'image/png') {
            const png = PNG.sync.read(Buffer.from(image.bytes));
            if (!(png.width > 0) || !(png.height > 0)) fail('image has zero size');
            else if (png.width > MAX_TEXTURE_SIZE || png.height > MAX_TEXTURE_SIZE) fail('image is over 4096×4096');
            else result = { width: png.width, height: png.height, data: png.data };
          } else {
            const jpg = jpeg.decode(image.bytes, { useTArray: true, formatAsRGBA: true });
            if (!(jpg.width > 0) || !(jpg.height > 0)) fail('image has zero size');
            else if (jpg.width > MAX_TEXTURE_SIZE || jpg.height > MAX_TEXTURE_SIZE) fail('image is over 4096×4096');
            else result = { width: jpg.width, height: jpg.height, data: jpg.data };
          }
        } catch {
          fail('could not decode image');
        }
      }
    }
  }
  DECODED_IMAGES.set(image, result);
  return result;
}

function createRenderContext({ textures = true, onWarning = null } = {}) {
  const told = new Set();
  return {
    textures: !!textures,
    warned: told,
    plans: new WeakMap(),
    warn(message) {
      if (told.has(message)) return;
      told.add(message);
      if (typeof onWarning === 'function') onWarning(message);
    },
  };
}

function primitiveTexture(ctx, prim, label) {
  if (!ctx.textures) return null;
  if (ctx.plans.has(prim)) return ctx.plans.get(prim);
  let plan = null;
  const mat = prim.material;
  const ref = mat?.baseColorTexture;
  if (ref) {
    const image = ref.image;
    const imageLabel = image?.uri || (image?.index != null ? `image ${image.index}` : 'missing image');
    if ((ref.texCoord ?? 0) !== 0) {
      ctx.warn(`texture ${ref.index} (${imageLabel}): uses TEXCOORD_${ref.texCoord}; using base colour`);
    } else if (!prim.uvs) {
      ctx.warn(`primitive ${label} has no TEXCOORD_0; using base colour`);
    } else {
      const decoded = decodeImageData(image);
      if (decoded.error) ctx.warn(`texture ${ref.index} (${imageLabel}): ${decoded.error}; using base colour`);
      else plan = { width: decoded.width, height: decoded.height, data: decoded.data, wrapS: ref.wrapS ?? REPEAT, wrapT: ref.wrapT ?? REPEAT };
    }
  }
  ctx.plans.set(prim, plan);
  return plan;
}

function wrapCoord(i, n, mode) {
  if (mode === CLAMP_TO_EDGE) return i < 0 ? 0 : i >= n ? n - 1 : i;
  if (mode === MIRRORED_REPEAT) {
    const period = 2 * n;
    let m = i % period;
    if (m < 0) m += period;
    return m < n ? m : period - 1 - m;
  }
  return ((i % n) + n) % n;
}

function sampleTexture(tex, u, v) {
  const w = tex.width, h = tex.height;
  const x = u * w - 0.5, y = v * h - 0.5;
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const fx = x - x0, fy = y - y0;
  const xa = wrapCoord(x0, w, tex.wrapS), xb = wrapCoord(x0 + 1, w, tex.wrapS);
  const ya = wrapCoord(y0, h, tex.wrapT), yb = wrapCoord(y0 + 1, h, tex.wrapT);
  const d = tex.data;
  const i00 = (ya * w + xa) * 4, i10 = (ya * w + xb) * 4, i01 = (yb * w + xa) * 4, i11 = (yb * w + xb) * 4;
  const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
  return [
    d[i00] * w00 + d[i10] * w10 + d[i01] * w01 + d[i11] * w11,
    d[i00 + 1] * w00 + d[i10 + 1] * w10 + d[i01 + 1] * w01 + d[i11 + 1] * w11,
    d[i00 + 2] * w00 + d[i10 + 2] * w10 + d[i01 + 2] * w01 + d[i11 + 2] * w11,
    d[i00 + 3] * w00 + d[i10 + 3] * w10 + d[i01 + 3] * w01 + d[i11 + 3] * w11,
  ];
}

function renderPanel(model, { size, view, bg, shading = 'lambert', wireframe = false, yaw = 0, center, ppu, textureContext = null }) {
  const ctx = textureContext || createRenderContext({ textures: false });
  const pixels = new Uint8ClampedArray(size * size * 4);
  if (bg) {
    for (let i = 0; i < size * size; i++) {
      pixels[i * 4] = bg[0]; pixels[i * 4 + 1] = bg[1]; pixels[i * 4 + 2] = bg[2]; pixels[i * 4 + 3] = 255;
    }
  }
  const zbuf = new Float64Array(size * size).fill(Infinity);
  const basis = viewBasis(view);
  const cam = camera(center, ppu, size, yaw);
  const project = makeProjector(basis, cam);
  const triangles = [];

  const modelPrims = model.primitives || [];
  for (let piIndex = 0; piIndex < modelPrims.length; piIndex++) {
    const prim = modelPrims[piIndex];
    const pos = prim.positions, idx = prim.indices, normals = prim.normals;
    const material = prim.material || { baseColorFactor: [1, 1, 1, 1] };
    const texture = primitiveTexture(ctx, prim, piIndex);
    for (let t = 0; t + 2 < idx.length; t += 3) {
      const ia = idx[t], ib = idx[t + 1], ic = idx[t + 2];
      const vcount = pos.length / 3;
      if (ia >= vcount || ib >= vcount || ic >= vcount) continue;
      const p0 = project([pos[ia * 3], pos[ia * 3 + 1], pos[ia * 3 + 2]]);
      const p1 = project([pos[ib * 3], pos[ib * 3 + 1], pos[ib * 3 + 2]]);
      const p2 = project([pos[ic * 3], pos[ic * 3 + 1], pos[ic * 3 + 2]]);
      const [x0, y0, z0] = p0, [x1, y1, z1] = p1, [x2, y2, z2] = p2;
      const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
      if (!Number.isFinite(area) || Math.abs(area) < 1e-12) continue;
      let vn = null;
      if (normals) {
        vn = [
          normalToView([normals[ia * 3], normals[ia * 3 + 1], normals[ia * 3 + 2]], basis, cam),
          normalToView([normals[ib * 3], normals[ib * 3 + 1], normals[ib * 3 + 2]], basis, cam),
          normalToView([normals[ic * 3], normals[ic * 3 + 1], normals[ic * 3 + 2]], basis, cam),
        ];
      }
      const ax = pos[ib * 3] - pos[ia * 3], ay = pos[ib * 3 + 1] - pos[ia * 3 + 1], az = pos[ib * 3 + 2] - pos[ia * 3 + 2];
      const bx = pos[ic * 3] - pos[ia * 3], by = pos[ic * 3 + 1] - pos[ia * 3 + 1], bz = pos[ic * 3 + 2] - pos[ia * 3 + 2];
      const faceWorld = [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
      const faceFlat = normalToView(faceWorld, basis, cam);
      let uv = null;
      if (texture && prim.uvs) {
        const uvs = prim.uvs;
        uv = [uvs[ia * 2], uvs[ia * 2 + 1], uvs[ib * 2], uvs[ib * 2 + 1], uvs[ic * 2], uvs[ic * 2 + 1]];
      }
      triangles.push({ x0, y0, z0, x1, y1, z1, x2, y2, z2, area, vn, faceFlat, material, texture, uv });
    }
  }

  const invAreaFactor = (tri) => 1 / tri.area;
  for (const tri of triangles) {
    const { x0, y0, z0, x1, y1, z1, x2, y2, z2, area, vn, faceFlat, material, texture, uv } = tri;
    const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
    const maxX = Math.min(size - 1, Math.ceil(Math.max(x0, x1, x2)));
    const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
    const maxY = Math.min(size - 1, Math.ceil(Math.max(y0, y1, y2)));
    if (minX > maxX || minY > maxY) continue;
    const invArea = invAreaFactor(tri);
    const factor = material.baseColorFactor || [1, 1, 1, 1];
    for (let py = minY; py <= maxY; py++) {
      const fy = py + 0.5;
      for (let px = minX; px <= maxX; px++) {
        const fx = px + 0.5;
        const e0 = ((x1 - fx) * (y2 - fy) - (y1 - fy) * (x2 - fx)) * invArea;
        if (e0 < -1e-9) continue;
        const e1 = ((x2 - fx) * (y0 - fy) - (y2 - fy) * (x0 - fx)) * invArea;
        if (e1 < -1e-9) continue;
        const e2 = ((x0 - fx) * (y1 - fy) - (y0 - fy) * (x1 - fx)) * invArea;
        if (e2 < -1e-9) continue;
        const depth = e0 * z0 + e1 * z1 + e2 * z2;
        const pi = py * size + px;
        if (!(depth < zbuf[pi])) continue;
        let texR = 255, texG = 255, texB = 255, texA = 255;
        if (texture && uv) {
          const u = e0 * uv[0] + e1 * uv[2] + e2 * uv[4];
          const v = e0 * uv[1] + e1 * uv[3] + e2 * uv[5];
          const texel = sampleTexture(texture, u, v);
          texR = texel[0]; texG = texel[1]; texB = texel[2]; texA = texel[3];
        }
        let n = [0, 0, 0];
        if (vn) {
          n = [
            e0 * vn[0][0] + e1 * vn[1][0] + e2 * vn[2][0],
            e0 * vn[0][1] + e1 * vn[1][1] + e2 * vn[2][1],
            e0 * vn[0][2] + e1 * vn[1][2] + e2 * vn[2][2],
          ];
          const len = Math.hypot(n[0], n[1], n[2]);
          if (len > 1e-9) n = [n[0] / len, n[1] / len, n[2] / len];
          else n = [0, 0, 0];
        }
        if (Math.hypot(n[0], n[1], n[2]) < 1e-9) {
          const len = Math.hypot(faceFlat[0], faceFlat[1], faceFlat[2]);
          n = len > 1e-9 ? [faceFlat[0] / len, faceFlat[1] / len, faceFlat[2] / len] : [0, 0, 0];
        }
        // Two-sided shading: flip normals facing away from the camera.
        if (n[2] > 0) n = [-n[0], -n[1], -n[2]];
        let brightness = 1;
        if (shading !== 'flat') {
          const lambert = Math.max(0, n[0] * LIGHT[0] + n[1] * LIGHT[1] + n[2] * LIGHT[2]);
          brightness = 0.25 + 0.75 * lambert;
        }
        const r = Math.max(0, Math.min(255, Math.round(factor[0] * texR * brightness)));
        const g = Math.max(0, Math.min(255, Math.round(factor[1] * texG * brightness)));
        const b = Math.max(0, Math.min(255, Math.round(factor[2] * texB * brightness)));
        const alpha = Math.max(0, Math.min(255, Math.round((factor[3] ?? 1) * texA)));
        if (texture && material.alphaMode === 'MASK' && alpha / 255 < (material.alphaCutoff ?? 0.5)) continue;
        zbuf[pi] = depth;
        blendPixel(pixels, pi, r, g, b, alpha, bg);
      }
    }
  }

  if (wireframe) {
    for (const tri of triangles) {
      const a = [tri.x0, tri.y0, tri.z0], b = [tri.x1, tri.y1, tri.z1], c = [tri.x2, tri.y2, tri.z2];
      for (const [p, q] of [[a, b], [b, c], [c, a]]) drawLine(pixels, zbuf, size, p, q, bg);
    }
  }
  return pixels;
}

function blendPixel(pixels, pi, r, g, b, alpha, bg) {
  const o = pi * 4;
  if (alpha >= 255) {
    pixels[o] = r; pixels[o + 1] = g; pixels[o + 2] = b; pixels[o + 3] = 255;
    return;
  }
  if (alpha <= 0) return;
  const sa = alpha / 255;
  if (bg) {
    pixels[o] = Math.round(r * sa + bg[0] * (1 - sa));
    pixels[o + 1] = Math.round(g * sa + bg[1] * (1 - sa));
    pixels[o + 2] = Math.round(b * sa + bg[2] * (1 - sa));
    pixels[o + 3] = 255;
    return;
  }
  const da = pixels[o + 3] / 255;
  const oa = sa + da * (1 - sa);
  if (oa <= 0) return;
  pixels[o] = Math.round((r * sa + pixels[o] * da * (1 - sa)) / oa);
  pixels[o + 1] = Math.round((g * sa + pixels[o + 1] * da * (1 - sa)) / oa);
  pixels[o + 2] = Math.round((b * sa + pixels[o + 2] * da * (1 - sa)) / oa);
  pixels[o + 3] = Math.round(oa * 255);
}

function drawLine(pixels, zbuf, size, p, q, bg) {
  const dx = q[0] - p[0], dy = q[1] - p[1];
  const steps = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy))));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = Math.round(p[0] + dx * t);
    const y = Math.round(p[1] + dy * t);
    if (x < 0 || y < 0 || x >= size || y >= size) continue;
    const depth = p[2] + (q[2] - p[2]) * t;
    const pi = y * size + x;
    if (depth > zbuf[pi] + 1e-9 && zbuf[pi] !== Infinity) continue;
    const o = pi * 4;
    pixels[o] = 24; pixels[o + 1] = 24; pixels[o + 2] = 24; pixels[o + 3] = 255;
  }
}

function encodePng(pixels, width, height) {
  const png = new PNG({ width, height });
  png.data = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  return PNG.sync.write(png);
}

function composeSheet(model, { size, background, shading, wireframe, panels, columns, rows, turntable, textures = true, onWarning = null }) {
  const bg = parseBackground(background);
  const frame = frameFor(model, size, turntable);
  const ctx = createRenderContext({ textures, onWarning });
  const width = columns * size, height = rows * size;
  const sheet = new Uint8ClampedArray(width * height * 4);
  if (bg) {
    for (let i = 0; i < width * height; i++) {
      sheet[i * 4] = bg[0]; sheet[i * 4 + 1] = bg[1]; sheet[i * 4 + 2] = bg[2]; sheet[i * 4 + 3] = 255;
    }
  }
  panels.forEach((panel, i) => {
    const px = renderPanel(model, { size, view: panel.view, bg, shading, wireframe, yaw: panel.yaw || 0, ...frame, textureContext: ctx });
    const ox = (i % columns) * size, oy = Math.floor(i / columns) * size;
    for (let y = 0; y < size; y++) {
      const row = (oy + y) * width + ox;
      sheet.set(px.subarray(y * size * 4, (y + 1) * size * 4), row * 4);
    }
  });
  return encodePng(sheet, width, height);
}

/** Render the fixed four views as one PNG (2 columns: front, right / back, left by default). */
export function renderFourView(model, { size = 256, background = 'transparent', shading = 'lambert', wireframe = false, views = VIEW_ORDER, textures = true, onWarning = null } = {}) {
  const list = Array.isArray(views) ? views : VIEW_ORDER;
  if (!list.length) throw new MeshError('bad-views', 'no views to render');
  for (const v of list) if (!VIEW_ORDER.includes(v)) throw new MeshError('bad-views', `unknown view "${v}" (use ${VIEW_ORDER.join(', ')})`);
  const columns = list.length <= 1 ? 1 : 2;
  const rows = Math.ceil(list.length / columns);
  return composeSheet(model, {
    size, background, shading, wireframe, turntable: false, textures, onWarning,
    panels: list.map((view) => ({ view, yaw: 0 })), columns, rows,
  });
}

/** Shared camera framing for a list of posed models: union of bounds so every frame matches. */
function frameForModels(models, size) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const model of models) {
    const b = model?.bounds;
    if (!b || !b.min || !b.max || [...b.min, ...b.max].some((v) => !Number.isFinite(v))) {
      throw new MeshError('no-bounds', 'cannot render a mesh without finite bounds');
    }
    for (let c = 0; c < 3; c++) { min[c] = Math.min(min[c], b.min[c]); max[c] = Math.max(max[c], b.max[c]); }
  }
  const size3 = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const maxDim = Math.max(size3[0], size3[1], size3[2]);
  if (!(maxDim > 0)) throw new MeshError('zero-bounds', 'cannot render a mesh with zero-size bounds');
  const center = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  return { center, ppu: size / (maxDim * 1.1) };
}

/** Render one posed model to raw RGBA pixels ({ width, height, data }) with fixed framing. */
export function renderFrameRGBA(model, { size = 256, background = 'transparent', shading = 'lambert', wireframe = false, view = 'front', yaw = 0, textures = true, onWarning = null } = {}) {
  if (!VIEW_ORDER.includes(view)) throw new MeshError('bad-views', `unknown view "${view}" (use ${VIEW_ORDER.join(', ')})`);
  const frame = frameFor(model, size, false);
  const bg = parseBackground(background);
  const ctx = createRenderContext({ textures, onWarning });
  const data = renderPanel(model, { size, view, bg, shading, wireframe, yaw, ...frame, textureContext: ctx });
  return { width: size, height: size, data };
}

/** Render one posed model to PNG bytes with the same framing and options as renderFrameRGBA. */
export function renderFramePng(model, opts = {}) {
  const frame = renderFrameRGBA(model, opts);
  return encodePng(frame.data, frame.width, frame.height);
}

/**
 * Render posed models as raw RGBA frames ({ width, height, data }) with one shared camera frame,
 * so an animation keeps a stable scale and centre as the pose changes.
 */
export function renderFrameSequence(models, { size = 256, background = 'transparent', shading = 'lambert', wireframe = false, view = 'front', yaw = 0, textures = true, onWarning = null } = {}) {
  if (!Array.isArray(models) || !models.length) throw new MeshError('bad-input', 'renderFrameSequence needs at least one model');
  if (!VIEW_ORDER.includes(view)) throw new MeshError('bad-views', `unknown view "${view}" (use ${VIEW_ORDER.join(', ')})`);
  const frame = frameForModels(models, size);
  const bg = parseBackground(background);
  const ctx = createRenderContext({ textures, onWarning });
  return models.map((model) => ({
    width: size,
    height: size,
    data: renderPanel(model, { size, view, bg, shading, wireframe, yaw, ...frame, textureContext: ctx }),
  }));
}

/** Render a contact sheet of different posed models (an animation sheet) with one shared frame. */
export function renderSheet(models, { size = 256, background = 'transparent', shading = 'lambert', wireframe = false, view = 'front', columns = 4, yaw = 0, textures = true, onWarning = null } = {}) {
  if (!Array.isArray(models) || !models.length) throw new MeshError('bad-input', 'renderSheet needs at least one model');
  if (!VIEW_ORDER.includes(view)) throw new MeshError('bad-views', `unknown view "${view}" (use ${VIEW_ORDER.join(', ')})`);
  const frames = renderFrameSequence(models, { size, background, shading, wireframe, view, yaw, textures, onWarning });
  const bg = parseBackground(background);
  const cols = Math.max(1, Math.floor(columns));
  const rows = Math.ceil(models.length / cols);
  const width = cols * size, height = rows * size;
  const sheet = new Uint8ClampedArray(width * height * 4);
  if (bg) {
    for (let i = 0; i < width * height; i++) {
      sheet[i * 4] = bg[0]; sheet[i * 4 + 1] = bg[1]; sheet[i * 4 + 2] = bg[2]; sheet[i * 4 + 3] = 255;
    }
  }
  frames.forEach((frame, i) => {
    const ox = (i % cols) * size, oy = Math.floor(i / cols) * size;
    for (let y = 0; y < size; y++) {
      const row = (oy + y) * width + ox;
      sheet.set(frame.data.subarray(y * size * 4, (y + 1) * size * 4), row * 4);
    }
  });
  return encodePng(sheet, width, height);
}

/** Render a turntable contact sheet PNG: `frames` evenly spaced views around +Y, `columns` per row. */
export function renderTurntable(model, { frames = 8, size = 256, background = 'transparent', shading = 'lambert', wireframe = false, columns = 4, textures = true, onWarning = null } = {}) {
  const count = Math.max(1, Math.floor(frames));
  const cols = Math.max(1, Math.min(count, Math.floor(columns)));
  const rows = Math.ceil(count / cols);
  const panels = [];
  for (let i = 0; i < count; i++) panels.push({ view: 'front', yaw: (2 * Math.PI * i) / count });
  return composeSheet(model, { size, background, shading, wireframe, turntable: true, panels, columns: cols, rows, textures, onWarning });
}

// ---------------------------------------------------------------------------------------
// Onion skins, motion trails and layered contact sheets

const TRAIL_COLORS = [[255, 55, 95], [10, 132, 255], [48, 209, 88], [255, 159, 10], [191, 90, 242], [100, 210, 255]];

function finiteBounds(b) {
  return !!b && !!b.min && !!b.max && [...b.min, ...b.max].every((v) => Number.isFinite(v));
}

function unionFrame(models, extraPoints, size) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  const addPoint = (p) => {
    if (!Array.isArray(p) || p.length < 3 || ![p[0], p[1], p[2]].every((v) => Number.isFinite(v))) return;
    for (let c = 0; c < 3; c++) {
      min[c] = Math.min(min[c], p[c]);
      max[c] = Math.max(max[c], p[c]);
    }
  };
  for (const model of models) {
    const b = model?.bounds;
    if (!finiteBounds(b)) throw new MeshError('no-bounds', 'cannot render a mesh without finite bounds');
    addPoint(b.min);
    addPoint(b.max);
  }
  for (const p of extraPoints || []) addPoint(p);
  if (!min.every(Number.isFinite) || !max.every(Number.isFinite)) {
    throw new MeshError('no-bounds', 'cannot render a mesh without finite bounds');
  }
  const dims = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const maxDim = Math.max(dims[0], dims[1], dims[2]);
  if (!(maxDim > 0)) throw new MeshError('zero-bounds', 'cannot render a mesh with zero-size bounds');
  const center = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  return { center, ppu: size / (maxDim * 1.1) };
}

function fillPanel(buffer, bg) {
  if (!bg) return;
  for (let o = 0; o < buffer.length; o += 4) {
    buffer[o] = bg[0]; buffer[o + 1] = bg[1]; buffer[o + 2] = bg[2]; buffer[o + 3] = 255;
  }
}

function blendLayer(dst, src, opacity = 1) {
  const op = Math.max(0, Math.min(1, opacity));
  if (!(op > 0)) return;
  for (let o = 0; o < dst.length; o += 4) {
    const sa = (src[o + 3] / 255) * op;
    if (!(sa > 0)) continue;
    const da = dst[o + 3] / 255;
    const oa = sa + da * (1 - sa);
    if (!(oa > 0)) continue;
    dst[o] = Math.round((src[o] * sa + dst[o] * da * (1 - sa)) / oa);
    dst[o + 1] = Math.round((src[o + 1] * sa + dst[o + 1] * da * (1 - sa)) / oa);
    dst[o + 2] = Math.round((src[o + 2] * sa + dst[o + 2] * da * (1 - sa)) / oa);
    dst[o + 3] = Math.round(oa * 255);
  }
}

function onionLayers(models, current) {
  const maxK = Math.max(current, models.length - 1 - current);
  const opacityFor = (k) => (k === 0 ? 1 : 0.12 + 0.18 * (1 - k / (maxK + 1)));
  const layers = [];
  for (let i = 0; i < current; i++) layers.push({ model: models[i], opacity: opacityFor(current - i) });
  for (let i = models.length - 1; i > current; i--) layers.push({ model: models[i], opacity: opacityFor(i - current) });
  layers.push({ model: models[current], opacity: 1 });
  return layers;
}

function renderLayeredPanel(layers, { size, bg, view, shading, wireframe, yaw = 0, center, ppu, textureContext }) {
  const out = new Uint8ClampedArray(size * size * 4);
  fillPanel(out, bg);
  for (const layer of layers) {
    const src = renderPanel(layer.model, {
      size, view, bg: null, shading, wireframe, yaw: layer.yaw ?? yaw, center, ppu, textureContext,
    });
    blendLayer(out, src, layer.opacity ?? 1);
  }
  return out;
}

function copyPanel(sheet, width, px, size, ox, oy) {
  for (let y = 0; y < size; y++) {
    const row = (oy + y) * width + ox;
    sheet.set(px.subarray(y * size * 4, (y + 1) * size * 4), row * 4);
  }
}

/**
 * Onion skin PNG: `models` in temporal order, `current` is the sharp frame index; frames before and
 * after fade by distance so a motion can be read frame against frame.
 */
export function renderOnion(models, opts = {}) {
  const { size = 256, background = 'transparent', shading = 'lambert', wireframe = false, view = 'front', yaw = 0, textures = true, onWarning = null } = opts;
  if (!Array.isArray(models) || !models.length) throw new MeshError('bad-input', 'renderOnion needs at least one model');
  const current = opts.current ?? models.length - 1;
  if (!Number.isInteger(current) || current < 0 || current >= models.length) {
    throw new MeshError('bad-input', `renderOnion current index ${current} is out of range`);
  }
  const frame = unionFrame(models, null, size);
  const bg = parseBackground(background);
  const ctx = createRenderContext({ textures, onWarning });
  const panel = renderLayeredPanel(onionLayers(models, current), {
    size, bg, view, shading, wireframe, yaw, ...frame, textureContext: ctx,
  });
  return encodePng(panel, size, size);
}

/**
 * Contact sheet of onion skins: `groups` is [{ models, current, view?, yaw? }], one panel per group,
 * with a shared frame across all groups. `columns` sets the grid width.
 */
export function renderOnionSheet(groups, opts = {}) {
  const { size = 256, background = 'transparent', shading = 'lambert', wireframe = false, columns = 4, textures = true, onWarning = null, view = 'front', yaw = 0 } = opts;
  if (!Array.isArray(groups) || !groups.length) throw new MeshError('bad-input', 'renderOnionSheet needs at least one panel');
  const bg = parseBackground(background);
  const ctx = createRenderContext({ textures, onWarning });
  const all = [];
  for (const group of groups) {
    if (!group || !Array.isArray(group.models) || !group.models.length) {
      throw new MeshError('bad-input', 'renderOnionSheet panel needs at least one model');
    }
    const current = group.current ?? group.models.length - 1;
    if (!Number.isInteger(current) || current < 0 || current >= group.models.length) {
      throw new MeshError('bad-input', `renderOnionSheet current index ${current} is out of range`);
    }
    all.push(...group.models);
  }
  const frame = unionFrame(all, null, size);
  const cols = Math.max(1, Math.floor(columns));
  const rows = Math.ceil(groups.length / cols);
  const width = cols * size, height = rows * size;
  const sheet = new Uint8ClampedArray(width * height * 4);
  fillPanel(sheet, bg);
  groups.forEach((group, i) => {
    const current = group.current ?? group.models.length - 1;
    const px = renderLayeredPanel(onionLayers(group.models, current), {
      size, bg, view: group.view || view, shading, wireframe, yaw: group.yaw ?? yaw, ...frame, textureContext: ctx,
    });
    copyPanel(sheet, width, px, size, (i % cols) * size, Math.floor(i / cols) * size);
  });
  return encodePng(sheet, width, height);
}

function parseRgb(color) {
  if (Array.isArray(color) && color.length >= 3 && color.slice(0, 3).every((v) => Number.isFinite(v))) {
    return color.slice(0, 3).map((v) => Math.max(0, Math.min(255, Math.round(v))));
  }
  const m = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(String(color || '').trim());
  if (!m) return null;
  let hex = m[1];
  if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
  return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
}

function normalizeTrails(trails) {
  if (!Array.isArray(trails)) throw new MeshError('bad-input', 'renderTrails needs a trails array');
  return trails
    .filter((t) => t && Array.isArray(t.points))
    .map((t) => ({
      id: t.id ?? null,
      color: t.color ?? null,
      points: t.points.filter((p) => Array.isArray(p) && p.length >= 3 && Number.isFinite(p[0]) && Number.isFinite(p[1]) && Number.isFinite(p[2])),
    }))
    .filter((t) => t.points.length);
}

function blendPixelAt(pixels, o, rgb, alpha) {
  const sa = Math.max(0, Math.min(1, alpha));
  if (!(sa > 0)) return;
  const da = pixels[o + 3] / 255;
  const oa = sa + da * (1 - sa);
  if (!(oa > 0)) return;
  pixels[o] = Math.round((rgb[0] * sa + pixels[o] * da * (1 - sa)) / oa);
  pixels[o + 1] = Math.round((rgb[1] * sa + pixels[o + 1] * da * (1 - sa)) / oa);
  pixels[o + 2] = Math.round((rgb[2] * sa + pixels[o + 2] * da * (1 - sa)) / oa);
  pixels[o + 3] = Math.round(oa * 255);
}

function drawDisc(pixels, size, cx, cy, radius, rgb, alpha) {
  const r = Math.max(0, radius);
  const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(size - 1, Math.ceil(cx + r));
  const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(size - 1, Math.ceil(cy + r));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
      if (dx * dx + dy * dy > r * r) continue;
      blendPixelAt(pixels, (y * size + x) * 4, rgb, alpha);
    }
  }
}

function drawTrail(pixels, size, points, rgb, { width, dotRadius }) {
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) * 2));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      drawDisc(pixels, size, a[0] + dx * t, a[1] + dy * t, width / 2, rgb, 0.85);
    }
  }
  for (const p of points) drawDisc(pixels, size, p[0], p[1], dotRadius, rgb, 1);
}

function overlayTrails(pixels, size, trails, view, yaw, frame) {
  if (!trails.length) return;
  const basis = viewBasis(view);
  const cam = camera(frame.center, frame.ppu, size, yaw);
  const project = makeProjector(basis, cam);
  const width = Math.max(1, Math.round(size / 96));
  const dotRadius = Math.max(1, Math.round(size / 128));
  trails.forEach((trail, i) => {
    const rgb = parseRgb(trail.color) || TRAIL_COLORS[i % TRAIL_COLORS.length];
    const points = trail.points.map((p) => { const q = project(p); return [q[0], q[1]]; });
    drawTrail(pixels, size, points, rgb, { width, dotRadius });
  });
}

/**
 * Trails PNG: draw `trails` ([{ id, color?, points: [[x,y,z], ...] }]) over `model` from one view.
 * The frame widens to cover both the model and every trail point so no path leaves the image.
 */
export function renderTrails(model, trails, opts = {}) {
  const { size = 256, background = 'transparent', shading = 'lambert', wireframe = false, view = 'front', yaw = 0, textures = true, onWarning = null } = opts;
  if (!model) throw new MeshError('bad-input', 'renderTrails needs a model');
  const list = normalizeTrails(trails);
  const frame = unionFrame([model], list.flatMap((t) => t.points), size);
  const bg = parseBackground(background);
  const ctx = createRenderContext({ textures, onWarning });
  const pixels = renderPanel(model, { size, view, bg, shading, wireframe, yaw, ...frame, textureContext: ctx });
  overlayTrails(pixels, size, list, view, yaw, frame);
  return encodePng(pixels, size, size);
}

/**
 * Contact sheet of trails panels: `panels` is [{ model, trails, view?, yaw? }], one panel per item,
 * framed together so trails and poses line up across the grid.
 */
export function renderTrailsSheet(panels, opts = {}) {
  const { size = 256, background = 'transparent', shading = 'lambert', wireframe = false, columns = 4, textures = true, onWarning = null, view = 'front', yaw = 0 } = opts;
  if (!Array.isArray(panels) || !panels.length) throw new MeshError('bad-input', 'renderTrailsSheet needs at least one panel');
  const bg = parseBackground(background);
  const ctx = createRenderContext({ textures, onWarning });
  const models = [], points = [];
  const resolved = panels.map((panel) => {
    if (!panel || !panel.model) throw new MeshError('bad-input', 'renderTrailsSheet panel needs a model');
    const trails = normalizeTrails(panel.trails || []);
    models.push(panel.model);
    for (const trail of trails) for (const p of trail.points) points.push(p);
    return { model: panel.model, trails, view: panel.view || view, yaw: panel.yaw ?? yaw };
  });
  const frame = unionFrame(models, points, size);
  const cols = Math.max(1, Math.floor(columns));
  const rows = Math.ceil(resolved.length / cols);
  const width = cols * size, height = rows * size;
  const sheet = new Uint8ClampedArray(width * height * 4);
  fillPanel(sheet, bg);
  resolved.forEach((panel, i) => {
    const px = renderPanel(panel.model, {
      size, view: panel.view, bg, shading, wireframe, yaw: panel.yaw, ...frame, textureContext: ctx,
    });
    overlayTrails(px, size, panel.trails, panel.view, panel.yaw, frame);
    copyPanel(sheet, width, px, size, (i % cols) * size, Math.floor(i / cols) * size);
  });
  return encodePng(sheet, width, height);
}
