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

function pushFaces(positions, normals, uvs, indices, faces, mapCorner) {
  for (const face of faces) {
    const base = positions.length / 3;
    face.corners.forEach((corner, ci) => {
      positions.push(...mapCorner(corner));
      normals.push(...face.normal);
      uvs.push(...FACE_UVS[ci]);
    });
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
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
  pushFaces(positions, normals, uvs, indices, faces, (c) => c);
  if (opts.asymmetric) {
    for (const box of ASYMMETRIC_BOXES) {
      pushFaces(positions, normals, uvs, indices, CUBE_FACES, (c) => [
        box.x[0] + (c[0] + 0.5) * (box.x[1] - box.x[0]),
        box.y[0] + c[1] * (box.y[1] - box.y[0]),
        box.z[0] + (c[2] + 0.5) * (box.z[1] - box.z[0]),
      ]);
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
    if (opts.textured) pbr.baseColorTexture = { index: 0 };
    json.materials = [{ name: opts.textured ? 'textured' : 'colour', pbrMetallicRoughness: pbr }];
    json.meshes[0].primitives[0].material = 0;
    if (opts.textured) {
      json.textures = [{ source: 0 }];
      json.images = [{ uri: 'tex.png', mimeType: 'image/png' }];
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
