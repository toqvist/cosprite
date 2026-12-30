// Real glTF 2.0 skinned fixtures plus rig3d/anim3d documents, built from typed geometry and
// expected coordinates independent of shared/rig3d.
//
// The skinned bar is a 0.5 x 2 rectangle in the XY plane facing +Z:
//   vertices 0,1 = bottom edge (y=0), weighted 1.0 to joint "base" at (0,0,0)
//   vertices 2,3 = top edge (y=2), weighted 1.0 to joint "tip" at (0,1,0), child of base
// Rest inverse bind matrices are inverse of base (identity) and tip (translate 0,-1,0).
// Rotating "base" by +90° about X maps the top edge to z=2, y=0 (vertex 2 -> (-0.25, 0, 2))
// and the face normal [0,0,1] to [0,-1,0].

import { TEXTURE_PNG_SOLID } from './mesh-fixtures.js';

const RIG3D_FORMAT = 'cosprite/rig3d@1';
const ANIM3D_FORMAT = 'cosprite/anim3d@1';

const BAR_POSITIONS = [
  -0.25, 0, 0, 0.25, 0, 0,
  -0.25, 2, 0, 0.25, 2, 0,
];
const BAR_NORMALS = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
const BAR_UVS = [0, 0, 1, 0, 0, 1, 1, 1];
const BAR_INDICES = [0, 1, 2, 1, 3, 2];
// JOINTS_0 and WEIGHTS_0, 4 per vertex. Bottom -> base (0), top -> tip (1).
const BAR_JOINTS = [0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
const BAR_WEIGHTS = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];

function align4(n) { return (n + 3) & ~3; }

function bounds3(values) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < values.length; i += 3) {
    for (let c = 0; c < 3; c++) {
      if (values[i + c] < min[c]) min[c] = values[i + c];
      if (values[i + c] > max[c]) max[c] = values[i + c];
    }
  }
  return { min, max };
}

function buildSkinned(opts = {}) {
  const weights = opts.weights ? opts.weights.slice() : BAR_WEIGHTS.slice();
  if (opts.unweighted != null) for (let k = 0; k < 4; k++) weights[opts.unweighted * 4 + k] = 0;
  if (opts.badSum != null) weights[opts.badSum * 4] *= 0.5;

  const parts = [];
  const bufferViews = [];
  const accessors = [];
  let offset = 0;
  const addView = (typed, type, componentType, target, countOverride) => {
    const bytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
    const padded = align4(bytes.length);
    parts.push(bytes, new Uint8Array(padded - bytes.length));
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length, ...(target ? { target } : {}) });
    offset += padded;
    const comps = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[type];
    accessors.push({ bufferView: bufferViews.length - 1, componentType, count: countOverride ?? typed.length / comps, type });
    return accessors.length - 1;
  };
  const pos = Float32Array.from(BAR_POSITIONS);
  const position = addView(pos, 'VEC3', 5126, 34962);
  Object.assign(accessors[position], bounds3(pos));
  const normal = addView(Float32Array.from(BAR_NORMALS), 'VEC3', 5126, 34962);
  const uv = opts.textured ? addView(Float32Array.from(BAR_UVS), 'VEC2', 5126, 34962) : null;
  const joints = addView(Uint16Array.from(BAR_JOINTS), 'VEC4', 5123, 34962);
  const weightsAcc = addView(Float32Array.from(weights), 'VEC4', 5126, 34962);
  const indices = addView(Uint16Array.from(BAR_INDICES), 'SCALAR', 5123, 34963);
  // inverse bind matrices: base = identity; tip = translate(0,-1,0) (column-major).
  const ibm = Float32Array.from([
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1, 0, 1,
  ]);
  const inverseBind = addView(ibm, 'MAT4', 5126);

  let imageView = null;
  if (opts.textured) {
    const bytes = TEXTURE_PNG_SOLID;
    const padded = align4(bytes.length);
    imageView = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length });
    parts.push(bytes, new Uint8Array(padded - bytes.length));
    offset += padded;
  }

  const bin = new Uint8Array(offset);
  let at = 0;
  for (const p of parts) { bin.set(p, at); at += p.length; }

  const json = {
    asset: { version: '2.0', generator: 'cosprite-rig3d-fixtures' },
    scene: 0,
    scenes: [{ nodes: [0, 1] }],
    nodes: [
      { name: 'Body', mesh: 0, skin: 0 },
      { name: 'base', translation: [0, 0, 0], children: [2] },
      { name: 'tip', translation: [0, 1, 0] },
    ],
    meshes: [{
      name: 'Bar',
      primitives: [{
        attributes: {
          POSITION: position, NORMAL: normal, JOINTS_0: joints, WEIGHTS_0: weightsAcc,
          ...(uv != null ? { TEXCOORD_0: uv } : {}),
        },
        indices,
        material: 0,
      }],
    }],
    materials: [{
      name: 'bar',
      pbrMetallicRoughness: {
        baseColorFactor: [0.9, 0.5, 0.2, 1],
        ...(opts.textured ? { baseColorTexture: { index: 0 } } : {}),
      },
    }],
    ...(opts.textured ? { textures: [{ source: 0 }], images: [{ bufferView: imageView, mimeType: 'image/png' }] } : {}),
    skins: [{ name: 'bar-skin', joints: [1, 2], inverseBindMatrices: inverseBind }],
    buffers: [{ byteLength: bin.length }],
    bufferViews,
    accessors,
  };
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
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, jsonBytes.length + jsonPad, true);
  dv.setUint32(16, 0x4e4f534a, true);
  out.set(jsonBytes, 20);
  out.fill(0x20, 20 + jsonBytes.length, 20 + jsonBytes.length + jsonPad);
  const binAt = 20 + jsonBytes.length + jsonPad;
  dv.setUint32(binAt, bin.length + binPad, true);
  dv.setUint32(binAt + 4, 0x004e4942, true);
  out.set(bin, binAt + 8);
  return Buffer.from(out);
}

export function skinnedDoc(opts = {}) { return buildSkinned(opts); }
export function skinnedGLB(opts = {}) { const { json, bin } = buildSkinned(opts); return buildGLB(json, bin); }

/** A rig3d document for the skinned bar fixture. */
export function barRig(opts = {}) {
  return {
    format: RIG3D_FORMAT,
    gltf: opts.gltf || 'body.glb',
    skeleton: {
      joints: [
        { id: 'base', name: 'Base', node: 1, parent: null, bind: { t: [0, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] }, length: 1 },
        { id: 'tip', name: 'Tip', node: 2, parent: 'base', bind: { t: [0, 1, 0], r: [0, 0, 0, 1], s: [1, 1, 1] }, length: 1 },
      ],
      roles: { root: 'base', hips: 'base', spine: 'base' },
    },
    ik: [],
    constraints: [],
    controls: [],
    meta: {},
    ...(opts.extra || {}),
  };
}

export function anim3d(clips = [], opts = {}) {
  return { format: ANIM3D_FORMAT, fps: opts.fps ?? 24, clips };
}

/** One clip that turns `base` a full 360° about X: pose and velocity close cleanly at frame 24. */
export function cleanSpinClip(id = 'spin') {
  return {
    id, length: 24, loop: true,
    tracks: [{ target: 'joint:base.rx', keys: [{ f: 0, v: 0, interp: 'linear' }, { f: 24, v: 360, interp: 'linear' }] }],
  };
}

/** Same track but ends at 90°: the last frame does not match frame 0. */
export function brokenSpinClip(id = 'broken') {
  return {
    id, length: 24, loop: true,
    tracks: [{ target: 'joint:base.rx', keys: [{ f: 0, v: 0, interp: 'linear' }, { f: 24, v: 90, interp: 'linear' }] }],
  };
}

/** A clip with a held 90° bend at frame 0 and 24 plus a static mid key, used for render tests. */
export function bendClip(id = 'bend', deg = 90, length = 24) {
  return {
    id, length, loop: true,
    tracks: [{ target: 'joint:base.rx', keys: [{ f: 0, v: deg, interp: 'step' }, { f: length, v: deg, interp: 'step' }] }],
  };
}

/** A four-joint biped skeleton on a cube-less 2-node glTF; used for autoRig/Ik/ops tests. */
export function simpleRig() {
  return {
    format: RIG3D_FORMAT,
    gltf: 'body.glb',
    skeleton: {
      joints: [
        { id: 'root', node: 1, parent: null, bind: { t: [0, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] } },
        { id: 'upper', node: 2, parent: 'root', bind: { t: [0, 1, 0], r: [0, 0, 0, 1], s: [1, 1, 1] } },
        { id: 'lower', node: 3, parent: 'upper', bind: { t: [0, 1, 0], r: [0, 0, 0, 1], s: [1, 1, 1] } },
      ],
      roles: { root: 'root' },
    },
    ik: [], constraints: [], controls: [], meta: {},
  };
}
