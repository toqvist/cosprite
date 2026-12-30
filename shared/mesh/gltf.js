// Minimal glTF 2.0 reader/writer shared by the mesh CLI, tests and (later) the editor.
// Pure ESM: no node:fs, no DOM. Buffers are resolved through a caller-supplied hook so the
// same parser works in Node and in the browser.

import { decodeKtx2Image, isKtx2Bytes } from './ktx2.js';

export class MeshError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MeshError';
    this.code = code;
  }
}

const GLB_MAGIC = 0x46546c67; // 'glTF'
const CHUNK_JSON = 0x4e4f534a; // 'JSON'
const CHUNK_BIN = 0x004e4942; // 'BIN\0'

// glTF component types: byte size and normalization factor.
const COMPONENTS = {
  5120: { size: 1, get: 'getInt8', norm: (v) => Math.max(v / 127, -1) }, // BYTE
  5121: { size: 1, get: 'getUint8', norm: (v) => v / 255 }, // UNSIGNED_BYTE
  5122: { size: 2, get: 'getInt16', norm: (v) => Math.max(v / 32767, -1) }, // SHORT
  5123: { size: 2, get: 'getUint16', norm: (v) => v / 65535 }, // UNSIGNED_SHORT
  5125: { size: 4, get: 'getUint32', norm: (v) => v / 4294967295 }, // UNSIGNED_INT
  5126: { size: 4, get: 'getFloat32', norm: null }, // FLOAT
};
const TYPE_COUNT = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const UTF8 = new TextDecoder('utf-8');
const ENCODE = new TextEncoder();

export function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new MeshError('bad-input', 'expected a byte buffer or a parsed glTF object');
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return typeof btoa === 'function' ? btoa(binary) : globalThis.Buffer.from(bytes).toString('base64');
}

function base64ToBytes(text) {
  if (typeof atob === 'function') {
    const binary = atob(text);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  }
  return new Uint8Array(globalThis.Buffer.from(text, 'base64'));
}

/** Parse a GLB container into its JSON document and optional BIN chunk. */
export function parseGLB(input) {
  const bytes = toBytes(input);
  if (bytes.byteLength < 12) throw new MeshError('bad-glb', 'GLB file is too short');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== GLB_MAGIC) throw new MeshError('bad-glb', 'not a GLB file (bad magic)');
  const version = view.getUint32(4, true);
  if (version !== 2) throw new MeshError('bad-glb', `unsupported GLB version ${version}`);
  const total = view.getUint32(8, true);
  if (total !== bytes.byteLength) throw new MeshError('bad-glb', `GLB length mismatch: header says ${total} bytes, file has ${bytes.byteLength}`);
  let offset = 12, json = null, bin = null;
  while (offset < total) {
    if (offset + 8 > total) throw new MeshError('bad-glb', 'truncated GLB chunk header');
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    offset += 8;
    if (offset + length > total) throw new MeshError('bad-glb', 'truncated GLB chunk');
    const data = bytes.subarray(offset, offset + length);
    if (type === CHUNK_JSON && json == null) {
      try { json = JSON.parse(UTF8.decode(data)); } catch (e) { throw new MeshError('bad-json', `invalid glTF JSON: ${e.message}`); }
    } else if (type === CHUNK_BIN && bin == null) {
      bin = data;
    }
    offset += length;
  }
  if (!json) throw new MeshError('bad-glb', 'GLB has no JSON chunk');
  return { json, bin };
}

/** Parse a `.gltf` JSON string/object or a `.glb` byte buffer into `{ json, bin }`. */
export function parseMesh(input) {
  let json, bin = null;
  if (input instanceof Uint8Array || input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
    const bytes = toBytes(input);
    // GLB magic is the ASCII bytes 'glTF' little-endian.
    if (bytes.byteLength >= 4 && bytes[0] === 0x67 && bytes[1] === 0x6c && bytes[2] === 0x54 && bytes[3] === 0x46) {
      ({ json, bin } = parseGLB(bytes));
    } else {
      let text = UTF8.decode(bytes);
      text = text.replace(/^\uFEFF/, '');
      try { json = JSON.parse(text); } catch (e) { throw new MeshError('bad-json', `invalid glTF JSON: ${e.message}`); }
    }
  } else if (typeof input === 'string') {
    try { json = JSON.parse(input); } catch (e) { throw new MeshError('bad-json', `invalid glTF JSON: ${e.message}`); }
  } else if (input && typeof input === 'object') {
    json = input;
  } else {
    throw new MeshError('bad-input', 'expected a .glb buffer, .gltf text or parsed glTF object');
  }
  const version = json?.asset?.version;
  if (typeof version !== 'string' || !version.startsWith('2')) {
    throw new MeshError('unsupported-version', `only glTF 2.0 is supported (found asset.version ${JSON.stringify(version ?? null)})`);
  }
  return { json, bin };
}

/** Serialize a glTF document and optional binary buffer into a GLB container. */
export function serializeGLB(json, bin = null) {
  const jsonBytes = ENCODE.encode(JSON.stringify(json));
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
  const binBytes = bin ? toBytes(bin) : null;
  const binPad = binBytes ? (4 - (binBytes.length % 4)) % 4 : 0;
  const total = 12 + 8 + jsonBytes.length + jsonPad + (binBytes ? 8 + binBytes.length + binPad : 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, GLB_MAGIC, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonBytes.length + jsonPad, true);
  view.setUint32(16, CHUNK_JSON, true);
  out.set(jsonBytes, 20);
  out.fill(0x20, 20 + jsonBytes.length, 20 + jsonBytes.length + jsonPad);
  if (binBytes) {
    const at = 20 + jsonBytes.length + jsonPad;
    view.setUint32(at, binBytes.length + binPad, true);
    view.setUint32(at + 4, CHUNK_BIN, true);
    out.set(binBytes, at + 8);
    // Zero padding is already in place.
  }
  return out;
}

export function stringifyGLTF(json) {
  return JSON.stringify(json, null, 2) + '\n';
}

/** Round a byte offset up to the 4-byte alignment glTF requires for accessor data. */
export function align4(n) {
  return (n + 3) & ~3;
}

/**
 * Append a typed array as a new accessor in buffer 0 of `doc` and grow `buffers[0]` in place.
 * The caller passes a cloned document and a mutable buffer list; returns the new accessor index.
 * `extra` may carry `target`, `min`, `max` and `name`.
 */
export function appendAccessor(doc, buffers, typed, type, componentType, extra = {}) {
  const comps = TYPE_COUNT[type];
  if (!comps) throw new MeshError('bad-accessor', `unknown accessor type ${type}`);
  if (typed.length % comps !== 0) throw new MeshError('bad-accessor', `typed array length ${typed.length} is not a multiple of ${comps}`);
  if (!Array.isArray(doc.buffers) || !doc.buffers.length) doc.buffers = [{ byteLength: 0 }];
  if (doc.buffers.length > 1) throw new MeshError('multi-buffer', 'appendAccessor supports a single glTF buffer');
  const prev = buffers[0] ? toBytes(buffers[0]) : new Uint8Array(0);
  const bytes = toBytes(typed);
  const start = align4(prev.byteLength);
  const next = new Uint8Array(start + bytes.byteLength);
  next.set(prev, 0);
  next.set(bytes, start);
  buffers[0] = next;
  doc.buffers[0].byteLength = next.byteLength;
  doc.bufferViews ||= [];
  const bufferView = doc.bufferViews.length;
  const bv = { buffer: 0, byteOffset: start, byteLength: bytes.byteLength };
  if (extra.target) bv.target = extra.target;
  doc.bufferViews.push(bv);
  doc.accessors ||= [];
  const accessor = { bufferView, componentType, count: typed.length / comps, type };
  if (extra.name) accessor.name = String(extra.name);
  if (extra.min) accessor.min = extra.min;
  if (extra.max) accessor.max = extra.max;
  doc.accessors.push(accessor);
  return doc.accessors.length - 1;
}

function decodeDataUri(uri) {
  const comma = uri.indexOf(',');
  if (comma < 0) throw new MeshError('bad-buffer', 'malformed data URI in buffer');
  const meta = uri.slice(5, comma);
  const body = uri.slice(comma + 1);
  if (/;base64/i.test(meta)) return base64ToBytes(body);
  return ENCODE.encode(decodeURIComponent(body));
}

function decodeDataUriWithType(uri) {
  const comma = uri.indexOf(',');
  if (comma < 0) throw new MeshError('bad-image', 'malformed data URI in image');
  const meta = uri.slice(5, comma);
  const parts = meta.split(';');
  const mimeType = parts[0] && parts[0] !== 'application/octet-stream' ? parts[0].toLowerCase() : null;
  const body = uri.slice(comma + 1);
  const bytes = /;base64/i.test(meta) ? base64ToBytes(body) : ENCODE.encode(decodeURIComponent(body));
  return { bytes, mimeType };
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Media type from file magic: `image/png`, `image/jpeg` or null. */
export function sniffImageMime(bytes) {
  if (!bytes || bytes.length < 3) return null;
  if (bytes.length >= 8 && PNG_MAGIC.every((b, i) => bytes[i] === b)) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  return null;
}

/** Base64 `data:` URI for PNG or JPEG texture bytes, used to embed an image in a model document. */
export function imageDataUri(bytes) {
  const data = toBytes(bytes);
  const mime = sniffImageMime(data);
  if (mime !== 'image/png' && mime !== 'image/jpeg') {
    throw new MeshError('bad-image', 'only PNG and JPEG textures are supported');
  }
  return `data:${mime};base64,${bytesToBase64(data)}`;
}

/**
 * Resolve `json.images` into objects carrying their bytes and media type. A missing or unreadable
 * image records `error` instead of throwing, so loading, info and validation still work and a
 * render can fall back to the flat base colour.
 */
export function resolveImages(json, buffers, { images = null, readImage = null, ktx2Decoder = null } = {}) {
  return (json.images || []).map((def, index) => {
    const uri = typeof def?.uri === 'string' ? def.uri : null;
    const image = { index, uri, mimeType: def?.mimeType ? String(def.mimeType).toLowerCase() : null, bytes: null, error: null };
    try {
      if (def?.bufferView != null) {
        const bv = (json.bufferViews || [])[def.bufferView];
        if (!bv) throw new MeshError('bad-image', `bufferView ${def.bufferView} does not exist`);
        const buf = buffers?.[bv.buffer];
        if (!buf) throw new MeshError('bad-image', `buffer ${bv.buffer} is missing`);
        const start = bv.byteOffset || 0;
        const end = start + (bv.byteLength || 0);
        if (start < 0 || end > buf.byteLength) throw new MeshError('bad-image', 'image bufferView is out of range');
        image.bytes = buf.slice(start, end);
      } else if (uri && uri.startsWith('data:')) {
        const parsed = decodeDataUriWithType(uri);
        image.bytes = toBytes(parsed.bytes);
        if (!image.mimeType) image.mimeType = parsed.mimeType;
      } else if (uri) {
        let data = null;
        if (images && Object.prototype.hasOwnProperty.call(images, uri)) data = images[uri];
        else if (images) {
          let decoded = uri;
          try { decoded = decodeURIComponent(uri); } catch {}
          if (decoded !== uri && Object.prototype.hasOwnProperty.call(images, decoded)) data = images[decoded];
        }
        if (data == null && typeof readImage === 'function') data = readImage(uri, index);
        if (data == null) throw new MeshError('missing-image', 'image not found');
        image.bytes = toBytes(data);
      } else {
        throw new MeshError('missing-image', 'image has no data');
      }
      if (!image.mimeType) image.mimeType = sniffImageMime(image.bytes);
      if (def?.mimeType === 'image/ktx2' || isKtx2Bytes(image.bytes)) {
        image.mimeType = 'image/ktx2';
        image.ktx2 = true;
        const decoded = decodeKtx2Image(image.bytes, ktx2Decoder, index);
        if (decoded.error) {
          image.error = decoded.error;
          image.missingDecoder = !!decoded.missingDecoder;
        } else {
          image.decoded = true;
          if (decoded.rgba) {
            image.rgba = decoded.rgba;
            image.width = decoded.width;
            image.height = decoded.height;
          } else if (decoded.bytes) {
            image.bytes = decoded.bytes;
            image.mimeType = decoded.mimeType || 'image/png';
            image.width = decoded.width;
            image.height = decoded.height;
          }
        }
      }
    } catch (e) {
      image.bytes = null;
      if (e?.code === 'bad-path') image.error = 'bad path';
      else if (e?.code === 'missing-image' || e?.code === 'bad-input') image.error = 'image not found';
      else image.error = e?.message || 'image not found';
    }
    return image;
  });
}

const WRAP_MODES = new Set([33071, 33648, 10497]);
const MIN_FILTERS = new Set([9728, 9729, 9984, 9985, 9986, 9987]);
const MAG_FILTERS = new Set([9728, 9729]);
const wrapMode = (v) => (WRAP_MODES.has(v) ? v : 10497);
const filterMode = (v, allowed) => (allowed.has(v) ? v : null);

function copyTextureTransform(ref) {
  const transform = ref?.transform ?? ref?.extensions?.KHR_texture_transform;
  return transform && typeof transform === 'object' ? JSON.parse(JSON.stringify(transform)) : null;
}

/** Attach resolved texture, sampler and image links to each material's `baseColorTexture`. */
export function linkMaterialTextures(materials, json, images) {
  const textures = json.textures || [];
  const samplers = json.samplers || [];
  for (const mat of materials) {
    const ref = mat.baseColorTexture;
    if (!ref) continue;
    const tex = textures[ref.index];
    const transform = copyTextureTransform(ref);
    const texCoordDefined = ref.texCoordDefined === true;
    if (!tex || typeof tex !== 'object') {
      mat.baseColorTexture = {
        index: ref.index,
        texCoord: ref.texCoord ?? 0,
        texCoordDefined,
        imageIndex: null,
        image: null,
        hasSampler: false,
        wrapS: 10497,
        wrapT: 10497,
        minFilter: null,
        magFilter: null,
        transform,
      };
      continue;
    }
    const fallbackIndex = Number.isInteger(tex.source) ? tex.source : null;
    const ktxRef = tex.extensions?.KHR_texture_basisu;
    const ktxIndex = ktxRef && Number.isInteger(ktxRef.source) ? ktxRef.source : null;
    const ktxImage = ktxIndex != null ? images[ktxIndex] : null;
    const ktxUsable = ktxImage && !ktxImage.error && (ktxImage.rgba || ktxImage.bytes);
    const imageIndex = ktxUsable ? ktxIndex : (fallbackIndex != null ? fallbackIndex : ktxIndex);
    const image = imageIndex != null ? (images[imageIndex] || null) : null;
    const hasSampler = tex.sampler != null;
    const sampler = hasSampler ? samplers[tex.sampler] : null;
    mat.baseColorTexture = {
      index: ref.index,
      texCoord: ref.texCoord ?? 0,
      texCoordDefined,
      imageIndex,
      image,
      hasSampler,
      wrapS: wrapMode(sampler?.wrapS),
      wrapT: wrapMode(sampler?.wrapT),
      minFilter: filterMode(sampler?.minFilter, MIN_FILTERS),
      magFilter: filterMode(sampler?.magFilter, MAG_FILTERS),
      transform,
    };
  }
}

/**
 * Resolve `json.buffers` to byte arrays. `bin` is the GLB BIN chunk; `buffers` may be an array
 * (indexed by buffer index) or an object keyed by URI; `readUri` loads external relative URIs.
 */
export function resolveBuffers(json, { bin = null, buffers = null, readUri = null } = {}) {
  const list = json.buffers || [];
  return list.map((def, i) => {
    if (Array.isArray(buffers) && buffers[i]) return toBytes(buffers[i]);
    if (buffers && !Array.isArray(buffers) && def.uri && buffers[def.uri]) return toBytes(buffers[def.uri]);
    if (!def.uri) {
      if (!bin) throw new MeshError('missing-buffer', `buffer ${i} has no uri and there is no GLB binary chunk`);
      return toBytes(bin);
    }
    if (def.uri.startsWith('data:')) return decodeDataUri(def.uri);
    if (typeof readUri === 'function') {
      const data = readUri(def.uri, i);
      if (!data) throw new MeshError('missing-buffer', `could not read buffer ${i}: ${def.uri}`);
      return toBytes(data);
    }
    throw new MeshError('missing-buffer', `buffer ${i} (${def.uri}) is external; no file loader was provided`);
  });
}

function readComponentValue(dv, byteLength, at, size, get, label) {
  if (at < 0 || at + size > byteLength) throw new MeshError('bad-accessor', `${label} reads past the end of its buffer`);
  return dv[get](at, true);
}

/** Read one accessor as a flat Float64Array (length count × components), with sparse values applied. */
export function readAccessor(json, index, buffers) {
  const acc = (json.accessors || [])[index];
  if (!acc) throw new MeshError('bad-accessor', `accessor ${index} does not exist`);
  const comp = COMPONENTS[acc.componentType];
  if (!comp) throw new MeshError('bad-accessor', `accessor ${index} has unsupported componentType ${acc.componentType}`);
  const comps = TYPE_COUNT[acc.type];
  if (!comps) throw new MeshError('bad-accessor', `accessor ${index} has unsupported type ${acc.type}`);
  if (!Number.isInteger(acc.count) || acc.count < 0) throw new MeshError('bad-accessor', `accessor ${index} has an invalid count`);
  const count = acc.count;
  const out = new Float64Array(count * comps);
  const normalized = !!acc.normalized && typeof comp.norm === 'function';
  const valueOf = (raw) => (normalized ? comp.norm(raw) : raw);

  if (acc.bufferView != null) {
    const bv = (json.bufferViews || [])[acc.bufferView];
    if (!bv) throw new MeshError('bad-accessor', `accessor ${index} references missing bufferView ${acc.bufferView}`);
    const bytes = buffers[bv.buffer];
    if (!bytes) throw new MeshError('bad-buffer', `bufferView ${acc.bufferView} references missing buffer ${bv.buffer}`);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const stride = bv.byteStride || comp.size * comps;
    const base = (bv.byteOffset || 0) + (acc.byteOffset || 0);
    for (let i = 0; i < count; i++) {
      for (let c = 0; c < comps; c++) {
        const at = base + i * stride + c * comp.size;
        const raw = readComponentValue(dv, bytes.byteLength, at, comp.size, comp.get, `accessor ${index}`);
        out[i * comps + c] = valueOf(raw);
      }
    }
  }

  if (acc.sparse != null) {
    const sparse = acc.sparse;
    if (typeof sparse !== 'object' || !Number.isInteger(sparse.count) || sparse.count < 0) {
      throw new MeshError('bad-accessor', `accessor ${index} has an invalid sparse descriptor`);
    }
    const indicesDef = sparse.indices;
    const valuesDef = sparse.values;
    if (!indicesDef || !Number.isInteger(indicesDef.bufferView) || !valuesDef || !Number.isInteger(valuesDef.bufferView)) {
      throw new MeshError('bad-accessor', `accessor ${index} sparse data needs indices and values bufferViews`);
    }
    const indexComp = COMPONENTS[indicesDef.componentType];
    if (!indexComp || ![5121, 5123, 5125].includes(indicesDef.componentType)) {
      throw new MeshError('bad-accessor', `accessor ${index} sparse indices use unsupported componentType ${indicesDef.componentType}`);
    }
    // Sparse indices are tightly packed unsigned integers; values use the accessor's component type.
    const indices = readSparseIndices(json, buffers, indicesDef, sparse.count, indexComp, `accessor ${index} sparse indices`);
    const valuesBv = (json.bufferViews || [])[valuesDef.bufferView];
    if (!valuesBv) throw new MeshError('bad-accessor', `accessor ${index} sparse values reference missing bufferView ${valuesDef.bufferView}`);
    const valuesBytes = buffers[valuesBv.buffer];
    if (!valuesBytes) throw new MeshError('bad-buffer', `accessor ${index} sparse values reference missing buffer ${valuesBv.buffer}`);
    const viewStart = valuesBv.byteOffset || 0;
    const viewLength = valuesBv.byteLength ?? valuesBytes.byteLength - viewStart;
    if (viewStart < 0 || viewLength < 0 || viewStart + viewLength > valuesBytes.byteLength) {
      throw new MeshError('bad-accessor', `accessor ${index} sparse values bufferView is out of range`);
    }
    const vdv = new DataView(valuesBytes.buffer, valuesBytes.byteOffset + viewStart, viewLength);
    const vbase = valuesDef.byteOffset || 0;
    for (let i = 0; i < sparse.count; i++) {
      const at = indices[i];
      if (!Number.isInteger(at) || at < 0 || at >= count) {
        throw new MeshError('bad-accessor', `accessor ${index} sparse index ${i} (${at}) is outside 0..${count - 1}`);
      }
      for (let c = 0; c < comps; c++) {
        const raw = readComponentValue(vdv, viewLength, vbase + (i * comps + c) * comp.size, comp.size, comp.get, `accessor ${index} sparse values`);
        out[at * comps + c] = valueOf(raw);
      }
    }
  }
  return out;
}

function readSparseIndices(json, buffers, def, count, indexComp, label) {
  const bv = (json.bufferViews || [])[def.bufferView];
  if (!bv) throw new MeshError('bad-accessor', `${label} reference missing bufferView ${def.bufferView}`);
  const bytes = buffers[bv.buffer];
  if (!bytes) throw new MeshError('bad-buffer', `${label} reference missing buffer ${bv.buffer}`);
  const viewStart = bv.byteOffset || 0;
  const viewLength = bv.byteLength ?? bytes.byteLength - viewStart;
  if (viewStart < 0 || viewLength < 0 || viewStart + viewLength > bytes.byteLength) {
    throw new MeshError('bad-accessor', `${label} bufferView is out of range`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset + viewStart, viewLength);
  const base = def.byteOffset || 0;
  const out = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = readComponentValue(dv, viewLength, base + i * indexComp.size, indexComp.size, indexComp.get, label);
  }
  return out;
}

const COMPONENT_ARRAYS = {
  5120: Int8Array,
  5121: Uint8Array,
  5122: Int16Array,
  5123: Uint16Array,
  5125: Uint32Array,
  5126: Float32Array,
};

/** Number of scalar components in an accessor type (`SCALAR` 1 … `MAT4` 16). */
export function accessorComponentCount(type) {
  const count = TYPE_COUNT[type];
  if (!count) throw new MeshError('bad-accessor', `unsupported accessor type ${type}`);
  return count;
}

/** Encode flat float values back into the typed array an accessor's componentType expects. */
export function encodeAccessorValues(acc, values) {
  const comp = COMPONENTS[acc.componentType];
  const ArrayType = COMPONENT_ARRAYS[acc.componentType];
  if (!comp || !ArrayType) throw new MeshError('bad-accessor', `unsupported componentType ${acc.componentType}`);
  if (acc.componentType === 5126) return Float32Array.from(values);
  const out = new ArrayType(values.length);
  const normalized = !!acc.normalized;
  const ranges = {
    5120: [-128, 127], 5121: [0, 255], 5122: [-32768, 32767], 5123: [0, 65535], 5125: [0, 4294967295],
  };
  const [lo, hi] = ranges[acc.componentType];
  const factors = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535, 5125: 4294967295 };
  for (let i = 0; i < values.length; i++) {
    const v = Number.isFinite(values[i]) ? values[i] : 0;
    const scaled = normalized ? v * factors[acc.componentType] : v;
    out[i] = Math.max(lo, Math.min(hi, Math.round(scaled)));
  }
  return out;
}

/**
 * Append accessor data to buffer 0 of a glTF document. Each spec supplies `data` (a typed array),
 * `type`, `componentType`, `count`, and optional `normalized`, `target`, `byteStride`, `min` and
 * `max`. New bufferViews and accessors are appended while existing bytes and accessors stay
 * valid. Returns the new document together with updated `{ doc, bin, buffers, accessors }`;
 * `bin` is set when the document uses a GLB binary chunk and `accessors` are the new indices.
 */
export function appendAccessors(json, specs, opts = {}) {
  if (!json || typeof json !== 'object') throw new MeshError('bad-input', 'appendAccessors expects a glTF document');
  if (!Array.isArray(specs) || !specs.length) return { doc: json, bin: opts.bin ?? null, buffers: null, accessors: [] };
  const bufferDefs = json.buffers || [];
  const resolved = bufferDefs.length
    ? resolveBuffers(json, { bin: opts.bin ?? null, buffers: opts.buffers ?? null, readUri: opts.readUri ?? null })
    : [];
  const baseBytes = resolved[0] ? toBytes(resolved[0]) : new Uint8Array(0);
  const start = (baseBytes.length + 3) & ~3;
  const baseAccessors = json.accessors || [];
  const baseBufferViews = json.bufferViews || [];
  const newAccessors = [], newBufferViews = [], parts = [];
  let local = start;
  if (start > baseBytes.length) parts.push(new Uint8Array(start - baseBytes.length));
  for (const spec of specs) {
    const typed = toBytes(spec.data);
    const bytes = new Uint8Array(typed);
    const viewIndex = baseBufferViews.length + newBufferViews.length;
    const view = { buffer: 0, byteOffset: local, byteLength: bytes.byteLength };
    if (spec.target != null) view.target = spec.target;
    if (spec.byteStride != null) view.byteStride = spec.byteStride;
    newBufferViews.push(view);
    parts.push(bytes);
    const pad = (4 - (bytes.byteLength % 4)) % 4;
    if (pad) parts.push(new Uint8Array(pad));
    local += bytes.byteLength + pad;
    const acc = {
      bufferView: viewIndex,
      componentType: spec.componentType,
      count: spec.count ?? 0,
      type: spec.type,
    };
    if (spec.normalized) acc.normalized = true;
    if (spec.min) acc.min = spec.min;
    if (spec.max) acc.max = spec.max;
    newAccessors.push(acc);
  }
  const total = local;
  const newBuffer = new Uint8Array(total);
  newBuffer.set(baseBytes, 0);
  let at = baseBytes.length;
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
        next.uri = `${meta},${bytesToBase64(newBuffer)}`;
      }
      return next;
    });
  } else {
    const def = { byteLength: total };
    if (opts.bin == null) def.uri = `data:application/octet-stream;base64,${bytesToBase64(newBuffer)}`;
    outBuffers = [def];
  }
  const noUri = !outBuffers[0] || outBuffers[0].uri == null;
  const bin = opts.bin != null || noUri ? newBuffer : null;
  const doc = {
    ...json,
    accessors: [...baseAccessors, ...newAccessors],
    bufferViews: [...baseBufferViews, ...newBufferViews],
    buffers: outBuffers,
  };
  return {
    doc, bin, buffers: newBuffers,
    accessors: newAccessors.map((_, i) => baseAccessors.length + i),
  };
}

// ---------------------------------------------------------------------------------------
// 4×4 column-major matrices (glTF convention).

export function identityMat4() {
  return new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
}

export function mulMat4(a, b) {
  const out = new Float64Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += a[k * 4 + r] * b[c * 4 + k];
      out[c * 4 + r] = sum;
    }
  }
  return out;
}

export function trsMatrix(t = [0, 0, 0], r = [0, 0, 0, 1], s = [1, 1, 1]) {
  let [x, y, z, w] = r;
  const len = Math.hypot(x, y, z, w);
  if (len > 0) { x /= len; y /= len; z /= len; w /= len; } else { x = y = z = 0; w = 1; }
  const xx = x * x, yy = y * y, zz = z * z, xy = x * y, xz = x * z, yz = y * z, wx = w * x, wy = w * y, wz = w * z;
  const m = new Float64Array(16);
  m[0] = (1 - 2 * (yy + zz)) * s[0];
  m[1] = (2 * (xy + wz)) * s[0];
  m[2] = (2 * (xz - wy)) * s[0];
  m[4] = (2 * (xy - wz)) * s[1];
  m[5] = (1 - 2 * (xx + zz)) * s[1];
  m[6] = (2 * (yz + wx)) * s[1];
  m[8] = (2 * (xz + wy)) * s[2];
  m[9] = (2 * (yz - wx)) * s[2];
  m[10] = (1 - 2 * (xx + yy)) * s[2];
  m[12] = t[0]; m[13] = t[1]; m[14] = t[2];
  m[15] = 1;
  return m;
}

export function nodeLocalMatrix(node) {
  if (Array.isArray(node.matrix) && node.matrix.length === 16) return Float64Array.from(node.matrix);
  return trsMatrix(node.translation || [0, 0, 0], node.rotation || [0, 0, 0, 1], node.scale || [1, 1, 1]);
}

/** World matrix per node index; `parentOf` comes from the node children lists. */
export function computeWorldMatrices(json) {
  const nodes = json.nodes || [];
  const parentOf = new Int32Array(nodes.length).fill(-1);
  nodes.forEach((n, i) => { for (const c of n.children || []) if (c >= 0 && c < nodes.length) parentOf[c] = i; });
  const worlds = new Array(nodes.length).fill(null);
  const visiting = new Set();
  const worldOf = (i) => {
    if (worlds[i]) return worlds[i];
    if (visiting.has(i)) throw new MeshError('node-cycle', `node hierarchy has a cycle at node ${i}`);
    visiting.add(i);
    const local = nodeLocalMatrix(nodes[i]);
    const p = parentOf[i];
    const w = p >= 0 ? mulMat4(worldOf(p), local) : local;
    visiting.delete(i);
    worlds[i] = w;
    return w;
  };
  for (let i = 0; i < nodes.length; i++) worldOf(i);
  return { worlds, parentOf };
}

/** Root node indices: the default scene's nodes, or nodes without a parent. */
export function rootNodes(json, parentOf = null) {
  const scene = (json.scenes || [])[json.scene ?? 0];
  if (scene && Array.isArray(scene.nodes)) return [...scene.nodes];
  const nodes = json.nodes || [];
  if (!parentOf) {
    parentOf = new Int32Array(nodes.length).fill(-1);
    nodes.forEach((n, i) => { for (const c of n.children || []) if (c >= 0 && c < nodes.length) parentOf[c] = i; });
  }
  const roots = [];
  for (let i = 0; i < nodes.length; i++) if (parentOf[i] < 0) roots.push(i);
  return roots;
}

/** Path of node indices from the scene root to every node. */
export function nodePaths(json) {
  const nodes = json.nodes || [];
  const out = nodes.map(() => null);
  const visit = (i, prefix) => {
    if (i < 0 || i >= nodes.length) return;
    const path = [...prefix, i];
    if (!out[i]) out[i] = path;
    for (const c of nodes[i].children || []) visit(c, path);
  };
  const { parentOf } = computeWorldMatrices(json);
  for (const r of rootNodes(json, parentOf)) visit(r, []);
  for (let i = 0; i < nodes.length; i++) if (!out[i]) out[i] = [i];
  return out;
}

export function transformPoint(m, p) {
  const [x, y, z] = p;
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

/** Inverse-transpose of the upper-left 3×3, as a row-major 3×3 array. */
export function normalMatrix(m) {
  // A in row-major: row r = [m[r], m[4+r], m[8+r]].
  const a00 = m[0], a01 = m[4], a02 = m[8];
  const a10 = m[1], a11 = m[5], a12 = m[9];
  const a20 = m[2], a21 = m[6], a22 = m[10];
  const c00 = a11 * a22 - a12 * a21;
  const c01 = a12 * a20 - a10 * a22;
  const c02 = a10 * a21 - a11 * a20;
  const det = a00 * c00 + a01 * c01 + a02 * c02;
  if (Math.abs(det) < 1e-15) return [a00, a01, a02, a10, a11, a12, a20, a21, a22];
  const inv = 1 / det;
  // inverse = adj(A)/det; transpose(inverse) = cofactor(A)/det
  const c10 = a02 * a21 - a01 * a22;
  const c11 = a00 * a22 - a02 * a20;
  const c12 = a01 * a20 - a00 * a21;
  const c20 = a01 * a12 - a02 * a11;
  const c21 = a02 * a10 - a00 * a12;
  const c22 = a00 * a11 - a01 * a10;
  // transformNormal consumes the matrix row by row, so rows are the cofactor rows.
  return [
    c00 * inv, c01 * inv, c02 * inv,
    c10 * inv, c11 * inv, c12 * inv,
    c20 * inv, c21 * inv, c22 * inv,
  ];
}

/** Inverse of a column-major 4×4 matrix; throws `singular-matrix` when it has no inverse. */
export function invertMat4(a) {
  const a00 = a[0], a01 = a[1], a02 = a[2], a03 = a[3];
  const a10 = a[4], a11 = a[5], a12 = a[6], a13 = a[7];
  const a20 = a[8], a21 = a[9], a22 = a[10], a23 = a[11];
  const a30 = a[12], a31 = a[13], a32 = a[14], a33 = a[15];
  const b00 = a00 * a11 - a01 * a10;
  const b01 = a00 * a12 - a02 * a10;
  const b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11;
  const b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30;
  const b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31;
  const b10 = a21 * a33 - a23 * a31;
  const b11 = a22 * a33 - a23 * a32;
  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!det || !Number.isFinite(det)) throw new MeshError('singular-matrix', 'matrix is not invertible');
  det = 1 / det;
  return new Float64Array([
    (a11 * b11 - a12 * b10 + a13 * b09) * det,
    (a02 * b10 - a01 * b11 - a03 * b09) * det,
    (a31 * b05 - a32 * b04 + a33 * b03) * det,
    (a22 * b04 - a21 * b05 - a23 * b03) * det,
    (a12 * b08 - a10 * b11 - a13 * b07) * det,
    (a00 * b11 - a02 * b08 + a03 * b07) * det,
    (a32 * b02 - a30 * b05 - a33 * b01) * det,
    (a20 * b05 - a22 * b02 + a23 * b01) * det,
    (a10 * b10 - a11 * b08 + a13 * b06) * det,
    (a01 * b08 - a00 * b10 - a03 * b06) * det,
    (a30 * b04 - a31 * b02 + a33 * b00) * det,
    (a21 * b02 - a20 * b04 - a23 * b00) * det,
    (a11 * b07 - a10 * b09 - a12 * b06) * det,
    (a00 * b09 - a01 * b07 + a02 * b06) * det,
    (a31 * b01 - a30 * b03 - a32 * b00) * det,
    (a20 * b03 - a21 * b01 + a22 * b00) * det,
  ]);
}

export function transformNormal(n3, n) {
  const [x, y, z] = n;
  return [
    n3[0] * x + n3[1] * y + n3[2] * z,
    n3[3] * x + n3[4] * y + n3[5] * z,
    n3[6] * x + n3[7] * y + n3[8] * z,
  ];
}

/**
 * Transform a normal by an inverse-transpose normal matrix and restore the input normal's length,
 * removing the length change introduced by scale. Malformed non-unit source normals keep their
 * length so validation can still report them.
 */
export function transformNormalPreserveLength(n3, n) {
  const [x, y, z] = n;
  const rx = n3[0] * x + n3[1] * y + n3[2] * z;
  const ry = n3[3] * x + n3[4] * y + n3[5] * z;
  const rz = n3[6] * x + n3[7] * y + n3[8] * z;
  const srcLen = Math.hypot(x, y, z);
  const dstLen = Math.hypot(rx, ry, rz);
  if (!(srcLen > 0 && dstLen > 0)) return [rx, ry, rz];
  const scale = srcLen / dstLen;
  return [rx * scale, ry * scale, rz * scale];
}

// ---------------------------------------------------------------------------------------
// Materials

const DEFAULT_MATERIAL = Object.freeze({
  index: null, name: 'default', baseColorFactor: [1, 1, 1, 1], textureIndices: [], textured: false,
  baseColorTexture: null, metallicFactor: 1, roughnessFactor: 1, alphaMode: 'OPAQUE', alphaCutoff: 0.5, doubleSided: false,
});

export function extractMaterials(json) {
  return (json.materials || []).map((mat, index) => {
    const pbr = mat.pbrMetallicRoughness || {};
    const textureIndices = [];
    const add = (ref) => { if (ref && Number.isInteger(ref.index)) textureIndices.push(ref.index); };
    add(pbr.baseColorTexture);
    add(pbr.metallicRoughnessTexture);
    add(mat.normalTexture);
    add(mat.occlusionTexture);
    add(mat.emissiveTexture);
    const factor = Array.isArray(pbr.baseColorFactor) && pbr.baseColorFactor.length === 4
      ? pbr.baseColorFactor.map((v) => Number(v))
      : [1, 1, 1, 1];
    const baseRef = pbr.baseColorTexture;
    const baseColorTexture = baseRef && Number.isInteger(baseRef.index)
      ? {
          index: baseRef.index,
          texCoord: baseRef.texCoord ?? 0,
          texCoordDefined: baseRef.texCoord != null,
          transform: baseRef.extensions && typeof baseRef.extensions.KHR_texture_transform === 'object'
            ? JSON.parse(JSON.stringify(baseRef.extensions.KHR_texture_transform))
            : null,
        }
      : null;
    return {
      index,
      name: mat.name || `material_${index}`,
      baseColorFactor: factor,
      baseColorTexture,
      textureIndices,
      textured: textureIndices.length > 0,
      metallicFactor: pbr.metallicFactor ?? 1,
      roughnessFactor: pbr.roughnessFactor ?? 1,
      alphaMode: mat.alphaMode || 'OPAQUE',
      alphaCutoff: Number.isFinite(mat.alphaCutoff) ? mat.alphaCutoff : 0.5,
      doubleSided: !!mat.doubleSided,
    };
  });
}

export function defaultMaterial() {
  return { ...DEFAULT_MATERIAL, baseColorFactor: [...DEFAULT_MATERIAL.baseColorFactor], textureIndices: [] };
}


/** Euler XYZ angles in radians from a GLB quaternion, matching the rotation order `trsMatrix` builds. */
export function quatToEuler(q) {
  let [x, y, z, w] = q;
  const len = Math.hypot(x, y, z, w);
  if (len > 0) { x /= len; y /= len; z /= len; w /= len; } else { x = y = z = 0; w = 1; }
  const m00 = 1 - 2 * (y * y + z * z);
  const m01 = 2 * (x * y - w * z);
  const m02 = 2 * (x * z + w * y);
  const m10 = 2 * (x * y + w * z);
  const m11 = 1 - 2 * (x * x + z * z);
  const m12 = 2 * (y * z - w * x);
  const m22 = 1 - 2 * (x * x + y * y);
  const ey = Math.asin(Math.max(-1, Math.min(1, m02)));
  if (Math.abs(m02) > 1 - 1e-9) return [Math.atan2(m10, m11), ey, 0];
  return [Math.atan2(-m12, m22), ey, Math.atan2(-m01, m00)];
}

/** Quaternion `[x,y,z,w]` from Euler XYZ angles in radians (rotation order X then Y then Z). */
export function eulerToQuat(euler) {
  const [ex, ey, ez] = euler || [0, 0, 0];
  const c1 = Math.cos(ex / 2), s1 = Math.sin(ex / 2);
  const c2 = Math.cos(ey / 2), s2 = Math.sin(ey / 2);
  const c3 = Math.cos(ez / 2), s3 = Math.sin(ez / 2);
  return [
    s1 * c2 * c3 + c1 * s2 * s3,
    c1 * s2 * c3 - s1 * c2 * s3,
    c1 * c2 * s3 + s1 * s2 * c3,
    c1 * c2 * c3 - s1 * s2 * s3,
  ];
}

/** Decompose a TRS matrix (column-major 4×4) back into translation, quaternion and scale. */
export function decomposeTRS(m) {
  const clean = (v) => { const r = Number(v.toFixed(12)); return Object.is(r, -0) ? 0 : r; };
  const translation = [clean(m[12]), clean(m[13]), clean(m[14])];
  let sx = Math.hypot(m[0], m[1], m[2]);
  const sy = Math.hypot(m[4], m[5], m[6]);
  const sz = Math.hypot(m[8], m[9], m[10]);
  // Negative determinant means one axis is mirrored; keep the sign on X.
  const det = m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5]);
  if (det < 0) sx = -sx;
  const scale = [clean(sx), clean(sy), clean(sz)];
  const inv = [sx ? 1 / sx : 0, sy ? 1 / sy : 0, sz ? 1 / sz : 0];
  const r00 = m[0] * inv[0], r10 = m[1] * inv[0], r20 = m[2] * inv[0];
  const r01 = m[4] * inv[1], r11 = m[5] * inv[1], r21 = m[6] * inv[1];
  const r02 = m[8] * inv[2], r12 = m[9] * inv[2], r22 = m[10] * inv[2];
  const trace = r00 + r11 + r22;
  let x, y, z, w;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2;
    w = 0.25 * s; x = (r21 - r12) / s; y = (r02 - r20) / s; z = (r10 - r01) / s;
  } else if (r00 > r11 && r00 > r22) {
    const s = Math.sqrt(1 + r00 - r11 - r22) * 2;
    w = (r21 - r12) / s; x = 0.25 * s; y = (r01 + r10) / s; z = (r02 + r20) / s;
  } else if (r11 > r22) {
    const s = Math.sqrt(1 + r11 - r00 - r22) * 2;
    w = (r02 - r20) / s; x = (r01 + r10) / s; y = 0.25 * s; z = (r12 + r21) / s;
  } else {
    const s = Math.sqrt(1 + r22 - r00 - r11) * 2;
    w = (r10 - r01) / s; x = (r02 + r20) / s; y = (r12 + r21) / s; z = 0.25 * s;
  }
  const qlen = Math.hypot(x, y, z, w) || 1;
  return {
    translation,
    rotation: [clean(x / qlen), clean(y / qlen), clean(z / qlen), clean(w / qlen)],
    scale,
  };
}
