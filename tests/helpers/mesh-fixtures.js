import { createDefaultContainer, write as writeKtx2, VK_FORMAT_R8G8B8A8_SRGB, KHR_DF_MODEL_RGBSDA } from 'ktx-parse';
// Real glTF 2.0 fixtures built independently from typed geometry (not through shared/mesh).
// The base shape is a closed 1×1×1 cube sitting on y = 0, centred on x/z, with unit normals and
// 0..1 UVs: 24 vertices (4 per face), 12 triangles, bounds size [1,1,1].

// Each face lists its outward normal and four corners in counter-clockwise order from outside.
const CUBE_FACES = [
  { normal: [0, 0, 1], corners: [[-0.5, 0, 0.5], [0.5, 0, 0.5], [0.5, 1, 0.5], [-0.5, 1, 0.5]] }, // +Z front
  { normal: [0, 0, -1], corners: [[0.5, 0, -0.5], [-0.5, 0, -0.5], [-0.5, 1, -0.5], [0.5, 1, -0.5]] }, // -Z back
  { normal: [1, 0, 0], corners: [[0.5, 0, 0.5], [0.5, 0, -0.5], [0.5, 1, -0.5], [0.5, 1, 0.5]] }, // +X right
  { normal: [-1, 0, 0], corners: [[-0.5, 0, -0.5], [-0.5, 0, 0.5], [-0.5, 1, 0.5], [-0.5, 1, -0.5]] }, // -X left
  { normal: [0, 1, 0], corners: [[-0.5, 1, 0.5], [0.5, 1, 0.5], [0.5, 1, -0.5], [-0.5, 1, -0.5]] }, // +Y top
  { normal: [0, -1, 0], corners: [[-0.5, 0, -0.5], [0.5, 0, -0.5], [0.5, 0, 0.5], [-0.5, 0, 0.5]] }, // -Y bottom
];
const FACE_UVS = [[0, 0], [1, 0], [1, 1], [0, 1]];

// Real 8×8 PNG/JPEG textures: solid [51,102,153,255], split red/blue halves, and a solid JPEG.
export const TEXTURE_PNG_SOLID = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAJUlEQVR4AYXBAQEAIAyAMKSSnexkWt9AtrXPfXxIkCBBggQJEgZFKAJBZ0qfWgAAAABJRU5ErkJggg==', 'base64');
export const TEXTURE_PNG_SPLIT = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAI0lEQVR4AYXBoQEAAAiAMOT/n7Xa2GZheYblkyBBggQJEiQcB2wDDm+42IcAAAAASUVORK5CYII=', 'base64');
export const TEXTURE_JPEG_SOLID = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAf/AABEIAAgACAMBEQACEQEDEQH/xAGiAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgsQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+gEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoLEQACAQIEBAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T19vf4+fr/2gAMAwEAAhEDEQA/AOfr/K8/2wP/2Q==', 'base64');
export const TEXTURE_BYTES = { solid: TEXTURE_PNG_SOLID, split: TEXTURE_PNG_SPLIT, jpeg: TEXTURE_JPEG_SOLID };
const TEXTURE_KINDS = {
  solid: { bytes: TEXTURE_PNG_SOLID, mime: 'image/png', uri: 'tex.png' },
  split: { bytes: TEXTURE_PNG_SPLIT, mime: 'image/png', uri: 'tex.png' },
  jpeg: { bytes: TEXTURE_JPEG_SOLID, mime: 'image/jpeg', uri: 'tex.jpg' },
};

function pushFaces(positions, normals, uvs, indices, faces, mapCorner, mapUV = null) {
  faces.forEach((face, faceIndex) => {
    const base = positions.length / 3;
    face.corners.forEach((corner, ci) => {
      positions.push(...mapCorner(corner));
      normals.push(...face.normal);
      const uv = mapUV ? mapUV(faceIndex, ci) : FACE_UVS[ci];
      uvs.push(...uv);
    });
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  });
}

// Three protrusions on different axes and heights, so all four orthographic views differ.
const ASYMMETRIC_BOXES = [
  { x: [0.5, 1.0], y: [0.8, 1.0], z: [-0.1, 0.1] },
  { x: [-0.1, 0.1], y: [0.0, 0.2], z: [0.5, 1.0] },
  { x: [-0.1, 0.1], y: [0.8, 1.0], z: [-1.0, -0.5] },
];

export function cubeGeometry(opts = {}) {
  const positions = [], normals = [], uvs = [], indices = [];
  const faces = opts.openBox ? CUBE_FACES.slice(0, 5) : CUBE_FACES;
  const uvAtlas = opts.nonOverlappingUVs
    ? (fi, ci) => {
        const col = fi % 3, row = Math.floor(fi / 3);
        const u0 = col / 3 + 0.02, u1 = (col + 1) / 3 - 0.02;
        const v0 = row / 2 + 0.02, v1 = (row + 1) / 2 - 0.02;
        const uv = FACE_UVS[ci];
        return [uv[0] ? u1 : u0, uv[1] ? v1 : v0];
      }
    : null;
  pushFaces(positions, normals, uvs, indices, faces, (c) => c, uvAtlas);
  if (opts.asymmetric) {
    for (const box of ASYMMETRIC_BOXES) {
      pushFaces(positions, normals, uvs, indices, CUBE_FACES, (c) => [
        box.x[0] + (c[0] + 0.5) * (box.x[1] - box.x[0]),
        box.y[0] + c[1] * (box.y[1] - box.y[0]),
        box.z[0] + (c[2] + 0.5) * (box.z[1] - box.z[0]),
      ], uvAtlas);
    }
  }
  if (opts.breakNormals) {
    normals[0] = 0; normals[1] = 0; normals[2] = 0;
    normals[3] = 2; normals[4] = 0; normals[5] = 0;
  }
  if (opts.badUVs) { uvs[0] = 1.5; uvs[1] = -0.2; }
  if (opts.degenerate) {
    const base = positions.length / 3;
    positions.push(-0.5, 0.5, 0, 0, 0.5, 0, 0.5, 0.5, 0); // collinear: zero area
    normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0);
    uvs.push(0, 0, 0.5, 0, 1, 0);
    indices.push(base, base + 1, base + 2);
  }
  if (opts.repeatedIndex) indices.push(0, 0, 1);
  if (opts.uvMultiply && opts.uvs !== false) {
    for (let i = 0; i < uvs.length; i += 2) { uvs[i] *= opts.uvMultiply[0]; uvs[i + 1] *= opts.uvMultiply[1]; }
  }
  if (opts.nonManifold) {
    // Add a third face on the bottom-front edge, which two cube faces already share.
    const newIndex = positions.length / 3;
    positions.push(0, 0, 0.5);
    normals.push(0, 0, 1);
    uvs.push(0.5, 0);
    indices.push(0, 1, newIndex);
  }
  return {
    positions,
    normals: opts.normals === false ? null : normals,
    uvs: opts.uvs === false ? null : uvs,
    indices,
  };
}

function align4(n) { return (n + 3) & ~3; }

function packGeometry(geom, opts = {}) {
  const parts = [], bufferViews = [], accessors = [];
  const indexCounts = { SCALAR: 1, VEC2: 2, VEC3: 3 };
  let offset = 0;
  const addAccessor = (typed, type, componentType, extra = {}) => {
    const bytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
    const padded = align4(bytes.length);
    parts.push(bytes, new Uint8Array(padded - bytes.length));
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length, target: extra.target });
    offset += padded;
    const acc = { bufferView: bufferViews.length - 1, componentType, count: typed.length / indexCounts[type], type };
    if (extra.min) acc.min = extra.min;
    if (extra.max) acc.max = extra.max;
    accessors.push(acc);
    return accessors.length - 1;
  };

  const posTyped = new Float32Array(geom.positions);
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < geom.positions.length; i += 3) {
    for (let c = 0; c < 3; c++) {
      const v = geom.positions[i + c];
      if (v < min[c]) min[c] = v;
      if (v > max[c]) max[c] = v;
    }
  }
  const attributes = {};
  attributes.POSITION = addAccessor(posTyped, 'VEC3', 5126, { target: 34962, min, max });
  if (geom.normals) attributes.NORMAL = addAccessor(new Float32Array(geom.normals), 'VEC3', 5126, { target: 34962 });
  if (geom.uvs) attributes.TEXCOORD_0 = addAccessor(new Float32Array(geom.uvs), 'VEC2', 5126, { target: 34962 });
  const maxIndex = geom.indices.reduce((m, v) => Math.max(m, v), 0);
  const IndexArray = maxIndex > 65535 ? Uint32Array : Uint16Array;
  const indexAccessor = addAccessor(new IndexArray(geom.indices), 'SCALAR', IndexArray === Uint32Array ? 5125 : 5123, { target: 34963 });

  let image = null;
  if (opts.textured) {
    const kind = opts.textureBytes
      ? {
          bytes: Buffer.from(opts.textureBytes),
          mime: opts.textureMime || 'image/png',
          uri: opts.textureUri || (String(opts.textureMime || '').toLowerCase() === 'image/jpeg' ? 'tex.jpg' : 'tex.png'),
        }
      : opts.texture ? TEXTURE_KINDS[opts.texture] : null;
    const storage = kind ? (opts.textureStorage || 'bufferView') : 'uri';
    if (kind && storage === 'bufferView') {
      const bytes = kind.bytes;
      const padded = align4(bytes.length);
      const viewIndex = bufferViews.length;
      bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length });
      parts.push(bytes, new Uint8Array(padded - bytes.length));
      offset += padded;
      image = { bufferView: viewIndex, mimeType: kind.mime };
    } else if (kind && storage === 'dataUri') {
      image = { uri: `data:${kind.mime};base64,${kind.bytes.toString('base64')}` };
    } else if (kind) {
      image = { uri: opts.imageUri || kind.uri, mimeType: kind.mime };
    } else {
      image = { uri: opts.imageUri || 'tex.png', mimeType: opts.imageMime || 'image/png' };
    }
  }

  const bin = new Uint8Array(offset);
  let at = 0;
  for (const part of parts) { bin.set(part, at); at += part.length; }

  const json = {
    asset: { version: '2.0', generator: 'cosprite-mesh-fixtures' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Cube', mesh: 0 }],
    meshes: [{ name: 'Cube', primitives: [{ attributes, indices: indexAccessor }] }],
    buffers: [{ byteLength: bin.length }],
    bufferViews,
    accessors,
  };
  if (opts.translation) json.nodes[0].translation = opts.translation;
  if (opts.rotation) json.nodes[0].rotation = opts.rotation;
  if (opts.scale) json.nodes[0].scale = opts.scale;

  if (opts.textured || opts.color) {
    const factor = opts.color || [1, 1, 1, 1];
    const pbr = { baseColorFactor: factor };
    const material = { name: opts.textured ? 'textured' : 'colour', pbrMetallicRoughness: pbr };
    if (opts.textured) pbr.baseColorTexture = { index: 0, ...(opts.texCoord != null ? { texCoord: opts.texCoord } : {}) };
    if (opts.textured && opts.alphaMode) material.alphaMode = opts.alphaMode;
    if (opts.textured && opts.alphaCutoff != null) material.alphaCutoff = opts.alphaCutoff;
    json.materials = [material];
    json.meshes[0].primitives[0].material = 0;
    if (opts.textured) {
      json.textures = [{ source: 0 }];
      json.images = [image];
      if (opts.wrapS != null || opts.wrapT != null || opts.magFilter != null || opts.minFilter != null) {
        const sampler = {};
        if (opts.wrapS != null) sampler.wrapS = opts.wrapS;
        if (opts.wrapT != null) sampler.wrapT = opts.wrapT;
        if (opts.magFilter != null) sampler.magFilter = opts.magFilter;
        if (opts.minFilter != null) sampler.minFilter = opts.minFilter;
        json.samplers = [sampler];
        json.textures[0].sampler = 0;
      }
    }
  }
  if (opts.extensionsRequired) json.extensionsRequired = opts.extensionsRequired;
  if (opts.extensionsUsed) json.extensionsUsed = opts.extensionsUsed;
  return { json, bin };
}

function buildGLB(json, bin) {
  const enc = new TextEncoder();
  const jsonBytes = enc.encode(JSON.stringify(json));
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
  const binPad = (4 - (bin.length % 4)) % 4;
  const total = 12 + 8 + jsonBytes.length + jsonPad + 8 + bin.length + binPad;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); // 'glTF'
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, jsonBytes.length + jsonPad, true);
  dv.setUint32(16, 0x4e4f534a, true); // JSON
  out.set(jsonBytes, 20);
  out.fill(0x20, 20 + jsonBytes.length, 20 + jsonBytes.length + jsonPad);
  const binAt = 20 + jsonBytes.length + jsonPad;
  dv.setUint32(binAt, bin.length + binPad, true);
  dv.setUint32(binAt + 4, 0x004e4942, true); // BIN\0
  out.set(bin, binAt + 8);
  return Buffer.from(out);
}

/** Build a mesh fixture document/buffer pair without serialising to GLB. */
export function cubeDoc(opts = {}) {
  return packGeometry(cubeGeometry(opts), opts);
}

export function cubeGLB(opts = {}) {
  const { json, bin } = cubeDoc(opts);
  return buildGLB(json, bin);
}

/** A `.gltf` JSON string with its buffer embedded as a data: URI. */
export function cubeGLTF(opts = {}) {
  const { json, bin } = cubeDoc(opts);
  json.buffers[0].uri = 'data:application/octet-stream;base64,' + Buffer.from(bin).toString('base64');
  return JSON.stringify(json, null, 2);
}

/** A `.gltf` JSON string plus a sibling `cube.bin` buffer. */
export function cubeExternalGLTF(opts = {}) {
  const { json, bin } = cubeDoc(opts);
  json.buffers[0].uri = 'cube.bin';
  return { gltf: JSON.stringify(json, null, 2), bin: Buffer.from(bin) };
}

/** Two mesh nodes: Base translated [2,0,0], child Arm translated [0,3,0] and rotated 90° about Z. */
export function multiNodeGLB() {
  const { json, bin } = cubeDoc();
  json.nodes = [
    { name: 'Base', translation: [2, 0, 0], mesh: 0, children: [1] },
    { name: 'Arm', translation: [0, 3, 0], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2], mesh: 0 },
  ];
  json.scenes = [{ nodes: [0] }];
  return buildGLB(json, bin);
}

/** Wavefront OBJ text for the fixture cube, optionally with an MTL library and material. */
export function cubeOBJ(opts = {}) {
  const geom = cubeGeometry(opts);
  const lines = ['# fixture cube'];
  if (opts.mtllib) lines.push(`mtllib ${opts.mtllib}`);
  if (opts.material) lines.push(`usemtl ${opts.material}`);
  for (let i = 0; i < geom.positions.length; i += 3) lines.push(`v ${geom.positions[i]} ${geom.positions[i + 1]} ${geom.positions[i + 2]}`);
  for (let i = 0; i < geom.uvs.length; i += 2) lines.push(`vt ${geom.uvs[i]} ${geom.uvs[i + 1]}`);
  for (let i = 0; i < geom.normals.length; i += 3) lines.push(`vn ${geom.normals[i]} ${geom.normals[i + 1]} ${geom.normals[i + 2]}`);
  const vertexCount = geom.positions.length / 3;
  for (let i = 0; i < vertexCount; i += 4) {
    const quad = [1, 2, 3, 4].map((k) => { const n = i + k; return `${n}/${n}/${n}`; });
    lines.push(`f ${quad.join(' ')}`);
  }
  return lines.join('\n') + '\n';
}

/** Wavefront MTL text with a flat base colour and optional base-colour texture. */
export function cubeMTL(opts = {}) {
  const lines = ['newmtl CubeMat'];
  const [r, g, b, a = 1] = opts.color || [0.8, 0.4, 0.2, 1];
  lines.push(`Kd ${r} ${g} ${b}`);
  if (a < 1) lines.push(`d ${a}`);
  if (opts.texture) lines.push(`map_Kd ${opts.texture}`);
  return lines.join('\n') + '\n';
}

/** A solid 8×8 RGBA KTX2 container matching TEXTURE_PNG_SOLID. */
export function ktx2Solid({ rgba = [51, 102, 153, 255], width = 8, height = 8, basis = false } = {}) {
  const container = createDefaultContainer();
  container.vkFormat = basis ? 0 : VK_FORMAT_R8G8B8A8_SRGB;
  container.pixelWidth = width;
  container.pixelHeight = height;
  container.levelCount = 1;
  container.faceCount = 1;
  container.layerCount = 0;
  container.supercompressionScheme = 0;
  container.dataFormatDescriptor[0].colorModel = KHR_DF_MODEL_RGBSDA;
  container.dataFormatDescriptor[0].texelBlockDimension = [1, 0, 0, 0];
  container.dataFormatDescriptor[0].bytesPlane = [4, 0, 0, 0, 0, 0, 0, 0];
  const pixels = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) pixels.set(rgba, i * 4);
  container.levels = [{ levelData: pixels, uncompressedByteLength: pixels.length }];
  return Buffer.from(writeKtx2(container));
}

/** GLB cube whose base-colour texture is a KTX2 image via KHR_texture_basisu. */
export function cubeKTX2GLB(opts = {}) {
  const { json, bin } = cubeDoc({ textured: true, texture: 'solid' });
  const ktx2 = opts.ktx2 || ktx2Solid(opts);
  const padded = align4(ktx2.length);
  const newBin = new Uint8Array(bin.length + padded);
  newBin.set(bin, 0);
  newBin.set(ktx2, bin.length);
  json.bufferViews.push({ buffer: 0, byteOffset: bin.length, byteLength: ktx2.length });
  json.buffers[0].byteLength = newBin.length;
  json.images[0] = { bufferView: json.bufferViews.length - 1, mimeType: 'image/ktx2' };
  json.textures[0] = { extensions: { KHR_texture_basisu: { source: 0 } } };
  json.extensionsUsed = ['KHR_texture_basisu'];
  if (opts.required !== false) json.extensionsRequired = ['KHR_texture_basisu'];
  return buildGLB(json, newBin);
}

/** GLB cube whose POSITION accessor stores all 24 vertices in sparse storage (no base view). */
export function sparseCubeGLB(opts = {}) {
  const { json, bin } = cubeDoc();
  const geom = cubeGeometry();
  const positions = new Float32Array(geom.positions);
  const idxArray = new Uint16Array(positions.length / 3);
  for (let i = 0; i < idxArray.length; i++) idxArray[i] = i;
  const indexBytes = new Uint8Array(idxArray.buffer);
  const valueBytes = new Uint8Array(positions.buffer);
  const idxPadded = align4(indexBytes.length);
  const valPadded = align4(valueBytes.length);
  const newBin = new Uint8Array(bin.length + idxPadded + valPadded);
  newBin.set(bin, 0);
  newBin.set(indexBytes, bin.length);
  newBin.set(valueBytes, bin.length + idxPadded);
  const idxView = json.bufferViews.length;
  json.bufferViews.push({ buffer: 0, byteOffset: bin.length, byteLength: indexBytes.length });
  const valView = json.bufferViews.length;
  json.bufferViews.push({ buffer: 0, byteOffset: bin.length + idxPadded, byteLength: valueBytes.length });
  json.buffers[0].byteLength = newBin.length;
  const acc = json.accessors[0];
  delete acc.bufferView;
  acc.sparse = {
    count: idxArray.length,
    indices: { bufferView: idxView, componentType: 5123, byteOffset: 0 },
    values: { bufferView: valView, byteOffset: 0 },
  };
  if (opts.badIndex) {
    const badIdx = new Uint16Array(idxArray);
    badIdx[0] = 99;
    newBin.set(new Uint8Array(badIdx.buffer), bin.length);
  }
  return buildGLB(json, newBin);
}
