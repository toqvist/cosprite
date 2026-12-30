// Atomic JSON operations for 3D rigs (rig3d.json), clips (anim3d.json) and skin data in glTF.
// Mirrors shared/rig/api.js: every op validates its input, runs on a deep copy, and any error
// leaves the caller's document and sidecars untouched.
//
//   applyOps(state, [
//     { op: 'autoRig', landmarks: { hips: [0, 1, 0], chest: [0, 1.4, 0], ... } },
//     { op: 'setKey', clip: 'idle', target: 'joint:chest.rx', keys: [{ f: 0, v: 0 }, { f: 12, v: 5 }] },
//   ])
import {
  trsMatrix, mulMat4, invertMat4, computeWorldMatrices, transformPoint, eulerToQuat, quatToEuler,
} from '../mesh/gltf.js';
import { EASES, evalTrack } from '../rig/curves.js';
import { createRig3d, parseRig3d, jointBind, validateFaceRole, RIG3D_FORMAT, JOINT_CHANNELS, CONSTRAINT_TYPES } from './model.js';
import { createAnim3d, parseAnim3d, parseJointTarget, parseTarget } from './clips.js';
import { makeMotion, applyStyle, mergeClip, inbetween as inbetweenClip, overlap as overlapClip, settle as settleClip } from './motion.js';
import { clean, DEG } from './math.js';

const EASE_NAMES = Object.keys(EASES);
const INTERPS = new Set(['auto', 'bezier', 'linear', 'step', 'hold']);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isVec = (v, n) => Array.isArray(v) && v.length === n && v.every(isNum);
const TYPE_COUNTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };

function normalizeOffset(value, what) {
  if (isNum(value)) return value;
  if (isVec(value, 3)) return value.map(Number);
  if (isVec(value, 4) && Math.hypot(...value) > 1e-12) {
    const q = value.map(Number);
    const len = Math.hypot(...q);
    return q.map((v) => v / len);
  }
  throw new Error(`${what} must be degrees, [x,y,z] Euler degrees or a quaternion [x,y,z,w]`);
}

export function cloneState(s) {
  const doc = JSON.parse(JSON.stringify(s.doc));
  const buffers = s.buffers ? s.buffers.map((b) => (b ? new Uint8Array(b) : null)) : null;
  let bin = null;
  if (s.bin) bin = buffers && buffers.length && buffers[0] ? buffers[0] : new Uint8Array(s.bin);
  const rig = s.rig ? JSON.parse(JSON.stringify(s.rig)) : null;
  const anim = s.anim ? JSON.parse(JSON.stringify(s.anim)) : null;
  return { doc, bin, buffers, rig, anim, gltfName: s.gltfName };
}

function ensureRig(state) {
  if (!state.rig) state.rig = createRig3d({ gltf: state.gltfName || null });
  else {
    if (!state.rig.format) state.rig.format = RIG3D_FORMAT;
    state.rig.skeleton ||= { joints: [], roles: {} };
    state.rig.skeleton.joints ||= [];
    state.rig.skeleton.roles ||= {};
    state.rig.ik ||= [];
    state.rig.constraints ||= [];
    state.rig.controls ||= [];
    if (!state.rig.gltf && state.gltfName) state.rig.gltf = state.gltfName;
  }
  return state.rig;
}

function ensureAnim(state) {
  if (!state.anim) state.anim = createAnim3d();
  else {
    if (!state.anim.format) state.anim.format = 'cosprite/anim3d@1';
    if (!isNum(state.anim.fps) || state.anim.fps <= 0) state.anim.fps = 24;
    state.anim.clips ||= [];
  }
  return state.anim;
}

function needJoint(rig, id, what = 'joint') {
  if (typeof id !== 'string' || !id) throw new Error(`needs a ${what} id`);
  const j = (rig?.skeleton?.joints || []).find((x) => x.id === id);
  if (!j) throw new Error(`unknown ${what} "${id}"`);
  return j;
}

/** Check that a channel target is well formed and names a channel the rig has. */
function assertChannelTarget(state, target) {
  const parsed = parseTarget(target);
  if (!parsed) throw new Error(`bad target "${target}" (use joint:<id>.<rx|ry|rz|tx|ty|tz|sx|sy|sz>, param:<id>, shape:<node>.<name> or switch:<id>.active)`);
  const rig = state.rig;
  if (!rig) return parsed;
  if (parsed.kind === 'joint') needJoint(rig, parsed.joint);
  else if (parsed.kind === 'param') {
    if (!(rig.params || []).some((p) => p && p.id === parsed.id)) throw new Error(`unknown parameter "${parsed.id}"`);
  } else if (parsed.kind === 'shape') {
    let nodeIndex = -1;
    try { nodeIndex = resolveNode(state.doc, /^\d+$/.test(parsed.node) ? Number(parsed.node) : parsed.node); } catch { nodeIndex = -1; }
    const found = (rig.shapes || []).some((s) => s && s.name === parsed.name && (s.node === nodeIndex || String(s.node) === parsed.node));
    if (!found) throw new Error(`unknown shape "${parsed.node}.${parsed.name}"`);
  } else if (parsed.kind === 'switch') {
    const nodes = state.doc?.nodes || [];
    const found = (rig.switches || []).some((sw) => sw && (sw.id === parsed.id || String(sw.node) === parsed.id || nodes[sw.node]?.name === parsed.id));
    if (!found) throw new Error(`unknown switch "${parsed.id}"`);
  }
  return parsed;
}

function clipOf(state, id, create = false, opts = {}) {
  const anim = ensureAnim(state);
  let clip = (anim.clips || []).find((c) => c.id === id);
  if (!clip && create) {
    clip = { id, length: opts.length ?? 24, loop: opts.loop ?? false, tracks: [] };
    anim.clips.push(clip);
  }
  if (!clip) throw new Error(`unknown clip "${id}"`);
  return clip;
}

function resolveNode(doc, ref) {
  const nodes = doc.nodes || [];
  if (Number.isInteger(ref)) {
    if (ref < 0 || ref >= nodes.length) throw new Error(`node ${ref} does not exist`);
    return ref;
  }
  if (typeof ref === 'string') {
    const idx = nodes.findIndex((n) => n && n.name === ref);
    if (idx >= 0) return idx;
  }
  throw new Error(`unknown node "${ref}"`);
}

function normalizeBind(patch, base) {
  const out = {
    t: base?.t ? [...base.t] : [0, 0, 0],
    r: base?.r ? [...base.r] : [0, 0, 0, 1],
    s: base?.s ? [...base.s] : [1, 1, 1],
  };
  if (patch != null) {
    if (typeof patch !== 'object') throw new Error('bind must be {t,r,s}');
    if (patch.t !== undefined) { if (!isVec(patch.t, 3)) throw new Error('bind.t must be 3 numbers'); out.t = patch.t.map(Number); }
    if (patch.r !== undefined) {
      if (!isVec(patch.r, 4) || Math.hypot(...patch.r) < 1e-9) throw new Error('bind.r must be a non-zero quaternion [x,y,z,w]');
      const q = patch.r.map(Number); const l = Math.hypot(...q);
      out.r = q.map((v) => v / l);
    }
    if (patch.s !== undefined) { if (!isVec(patch.s, 3)) throw new Error('bind.s must be 3 numbers'); out.s = patch.s.map(Number); }
  }
  return out;
}

function nodeTRS(doc, nodeIndex) {
  const n = doc.nodes[nodeIndex] || {};
  return { t: n.translation ? [...n.translation] : [0, 0, 0], r: n.rotation ? [...n.rotation] : [0, 0, 0, 1], s: n.scale ? [...n.scale] : [1, 1, 1] };
}

function setNodeTRS(doc, nodeIndex, bind) {
  const n = doc.nodes[nodeIndex];
  delete n.matrix;
  n.translation = bind.t.map((v) => clean(v, 9));
  n.rotation = bind.r.map((v) => clean(v, 9));
  n.scale = bind.s.map((v) => clean(v, 9));
}

function appendView(state, bytes, target) {
  if (!Array.isArray(state.doc.buffers)) state.doc.buffers = [];
  if (!state.buffers) state.buffers = [];
  if (state.doc.buffers.length === 0) { state.doc.buffers.push({ byteLength: 0 }); state.buffers[0] = new Uint8Array(0); }
  if (state.doc.buffers.length > 1) throw new Error('multi-buffer glTF is not supported for skin edits');
  if (!state.buffers[0]) state.buffers[0] = new Uint8Array(0);
  const buf = state.buffers[0];
  const pad = (4 - (buf.length % 4)) % 4;
  const offset = buf.length + pad;
  const next = new Uint8Array(offset + bytes.length);
  next.set(buf, 0);
  next.set(bytes, offset);
  state.buffers[0] = next;
  state.doc.buffers[0].byteLength = next.length;
  if (state.bin != null || !state.doc.buffers[0].uri) state.bin = next;
  state.doc.bufferViews ||= [];
  const bv = { buffer: 0, byteOffset: offset, byteLength: bytes.length };
  if (target) bv.target = target;
  state.doc.bufferViews.push(bv);
  return state.doc.bufferViews.length - 1;
}

function addAccessor(state, typed, type, componentType, extra = {}) {
  const bytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
  const bufferView = appendView(state, bytes, extra.target);
  state.doc.accessors ||= [];
  const acc = { bufferView, componentType, count: typed.length / TYPE_COUNTS[type], type };
  if (extra.min) acc.min = extra.min;
  if (extra.max) acc.max = extra.max;
  state.doc.accessors.push(acc);
  return state.doc.accessors.length - 1;
}

/** Bind world matrices and world origin positions for every joint. */
function bindWorlds(rig, doc) {
  const joints = rig.skeleton.joints || [];
  const byId = new Map(joints.map((j) => [j.id, j]));
  const order = [];
  const seen = new Map();
  const visit = (j) => {
    const s = seen.get(j.id);
    if (s === 2) return;
    if (s === 1) throw new Error(`joint cycle at "${j.id}"`);
    seen.set(j.id, 1);
    if (j.parent != null) {
      const p = byId.get(j.parent);
      if (!p) throw new Error(`joint "${j.id}" has unknown parent "${j.parent}"`);
      visit(p);
    }
    seen.set(j.id, 2);
    order.push(j);
  };
  joints.forEach(visit);
  const world = {}, pos = {};
  for (const j of order) {
    const node = j.node != null ? doc.nodes?.[j.node] : null;
    const b = jointBind(j, node);
    const local = trsMatrix(b.t, b.r, b.s);
    const w = j.parent != null ? mulMat4(world[j.parent], local) : local;
    world[j.id] = w;
    pos[j.id] = [w[12], w[13], w[14]];
  }
  return { world, pos, order, byId };
}

function childrenOf(rig, id) {
  return (rig.skeleton.joints || []).filter((j) => j.parent === id).map((j) => j.id);
}

function createJointNode(state, bind, name) {
  state.doc.nodes ||= [];
  normalizeBind(bind, null);
  const node = {
    name: name || 'joint',
    translation: bind.t.map((v) => clean(v, 9)),
    rotation: bind.r.map((v) => clean(v, 9)),
    scale: bind.s.map((v) => clean(v, 9)),
  };
  state.doc.nodes.push(node);
  return state.doc.nodes.length - 1;
}

function attachNode(doc, nodeIndex, parentNodeIndex) {
  if (parentNodeIndex != null) {
    const p = doc.nodes[parentNodeIndex];
    p.children ||= [];
    if (!p.children.includes(nodeIndex)) p.children.push(nodeIndex);
    return;
  }
  doc.scenes ||= [{}];
  const si = Number.isInteger(doc.scene) ? doc.scene : 0;
  const scene = doc.scenes[si] || (doc.scenes[si] = {});
  scene.nodes ||= [];
  if (!scene.nodes.includes(nodeIndex)) scene.nodes.push(nodeIndex);
}

function removeFromScenes(doc, nodeIndex) {
  for (const s of doc.scenes || []) if (Array.isArray(s.nodes)) s.nodes = s.nodes.filter((i) => i !== nodeIndex);
}

function addJointInternal(state, { id, name, parent, nodeRef, bind, bindGiven, length, control }) {
  const rig = ensureRig(state);
  if (typeof id !== 'string' || !id) throw new Error('addJoint needs an id');
  if (rig.skeleton.joints.some((j) => j.id === id)) throw new Error(`joint "${id}" already exists`);
  let parentJoint = null;
  if (parent != null) parentJoint = needJoint(rig, parent, 'parent joint');

  let nodeIndex;
  let jointBindValue;
  if (nodeRef != null) {
    nodeIndex = resolveNode(state.doc, nodeRef);
    const node = state.doc.nodes[nodeIndex];
    const base = jointBind({ bind: bindGiven ? bind : undefined }, node);
    jointBindValue = normalizeBind(bind ? bind : null, base);
    if (bindGiven && bind) setNodeTRS(state.doc, nodeIndex, jointBindValue);
  } else {
    jointBindValue = normalizeBind(bind || null, null);
    nodeIndex = createJointNode(state, jointBindValue, name || id);
    attachNode(state.doc, nodeIndex, parentJoint?.node ?? null);
  }
  const joint = { id, name: name || state.doc.nodes[nodeIndex]?.name || id, node: nodeIndex, parent: parent ?? null };
  if (bindGiven || nodeRef == null) joint.bind = jointBindValue;
  if (length != null) {
    if (!isNum(length) || length < 0) throw new Error('joint length must be a non-negative number');
    joint.length = length;
  }
  if (control) joint.control = true;
  rig.skeleton.joints.push(joint);
  return joint;
}

// ---------------------------------------------------------------------------------------
// Weight computation for `bind`, `autoRig`

function distPointSegment(p, a, b) {
  const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
  const apx = p[0] - a[0], apy = p[1] - a[1], apz = p[2] - a[2];
  const denom = abx * abx + aby * aby + abz * abz;
  let t = denom > 1e-12 ? (apx * abx + apy * aby + apz * abz) / denom : 0;
  t = Math.max(0, Math.min(1, t));
  const dx = apx - abx * t, dy = apy - aby * t, dz = apz - abz * t;
  return Math.hypot(dx, dy, dz);
}

function rigidWeightsForNode(state, nodeIndex, joints) {
  docPrimitives(state.doc, nodeIndex).forEach((primInfo) => {
    const count = primInfo.vertexCount;
    const jointsArr = new Uint16Array(count * 4);
    const weightsArr = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) { jointsArr[i * 4] = 0; weightsArr[i * 4] = 1; }
    writeSkinAttributes(state, primInfo.prim, jointsArr, weightsArr);
  });
}

function docPrimitives(doc, nodeIndex) {
  const node = doc.nodes[nodeIndex];
  if (!node || node.mesh == null) throw new Error(`node ${nodeIndex} has no mesh`);
  const mesh = doc.meshes?.[node.mesh];
  if (!mesh) throw new Error(`node ${nodeIndex} references missing mesh ${node.mesh}`);
  return (mesh.primitives || []).map((prim, pi) => {
    const posAcc = prim.attributes?.POSITION;
    const acc = doc.accessors?.[posAcc];
    if (!acc) throw new Error(`mesh ${node.mesh} primitive ${pi} has no POSITION accessor`);
    return { prim, primitiveIndex: pi, posAccessor: posAcc, vertexCount: acc.count };
  });
}

function readPositions(state, accessorIndex) {
  // Local copy of accessor reading via doc + buffers (keeps shared/mesh/gltf.js as the one parser).
  return readAccessorLocal(state.doc, accessorIndex, state.buffers);
}

function readAccessorLocal(json, index, buffers) {
  const acc = json.accessors?.[index];
  if (!acc) throw new Error(`missing accessor ${index}`);
  const bv = json.bufferViews?.[acc.bufferView];
  const bytes = buffers?.[bv?.buffer ?? 0];
  if (!bv || !bytes) throw new Error(`accessor ${index} has no buffer data`);
  const comps = TYPE_COUNTS[acc.type] || 1;
  const sizes = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
  const size = sizes[acc.componentType] || 4;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const stride = bv.byteStride || size * comps;
  const base = (bv.byteOffset || 0) + (acc.byteOffset || 0);
  const out = new Float64Array(acc.count * comps);
  const getters = { 5120: 'getInt8', 5121: 'getUint8', 5122: 'getInt16', 5123: 'getUint16', 5125: 'getUint32', 5126: 'getFloat32' };
  const get = getters[acc.componentType];
  if (!get) throw new Error(`accessor ${index} has unsupported componentType ${acc.componentType}`);
  for (let i = 0; i < acc.count; i++) {
    for (let c = 0; c < comps; c++) out[i * comps + c] = dv[get](base + i * stride + c * size, true);
  }
  return out;
}

function writeSkinAttributes(state, prim, jointsArr, weightsArr) {
  const jAcc = addAccessor(state, jointsArr, 'VEC4', 5123, { target: 34962 });
  const wAcc = addAccessor(state, weightsArr, 'VEC4', 5126, { target: 34962 });
  prim.attributes ||= {};
  prim.attributes.JOINTS_0 = jAcc;
  prim.attributes.WEIGHTS_0 = wAcc;
  delete prim.attributes.JOINTS_1;
  delete prim.attributes.WEIGHTS_1;
}

function createSkinForNode(state, nodeIndex, joints, mode, opts = {}) {
  const rig = state.rig;
  const worlds = bindWorlds(rig, state.doc);
  const jointNodes = joints.map((j) => {
    if (j.node == null) throw new Error(`joint "${j.id}" has no glTF node`);
    return j.node;
  });
  state.doc.skins ||= [];
  // Reuse a skin with the same joint list; its inverse bind matrices are refreshed.
  let skinIndex = (state.doc.skins || []).findIndex((s) => Array.isArray(s.joints) && s.joints.length === jointNodes.length && s.joints.every((n, i) => n === jointNodes[i]));
  if (skinIndex < 0) {
    state.doc.skins.push({ name: `skin_${joints.map((j) => j.id).join('_')}`, joints: jointNodes });
    skinIndex = state.doc.skins.length - 1;
  }
  const ib = new Float32Array(joints.length * 16);
  joints.forEach((j, k) => {
    const inv = invertMat4(worlds.world[j.id]);
    ib.set(inv, k * 16);
  });
  const ibAcc = addAccessor(state, ib, 'MAT4', 5126);
  state.doc.skins[skinIndex].inverseBindMatrices = ibAcc;
  state.doc.skins[skinIndex].joints = jointNodes;
  state.doc.nodes[nodeIndex].skin = skinIndex;

  const docWorld = computeWorldMatrices(state.doc).worlds[nodeIndex];
  const prims = docPrimitives(state.doc, nodeIndex);
  // world-space vertex bounds for the falloff scale
  let maxDim = 0;
  const localByPrim = prims.map((p) => {
    const local = readPositions(state, p.posAccessor);
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    const world = new Float64Array(p.vertexCount * 3);
    for (let i = 0; i < p.vertexCount; i++) {
      const pt = transformPoint(docWorld, [local[i * 3], local[i * 3 + 1], local[i * 3 + 2]]);
      world[i * 3] = pt[0]; world[i * 3 + 1] = pt[1]; world[i * 3 + 2] = pt[2];
      for (let c = 0; c < 3; c++) { if (pt[c] < min[c]) min[c] = pt[c]; if (pt[c] > max[c]) max[c] = pt[c]; }
    }
    for (let c = 0; c < 3; c++) maxDim = Math.max(maxDim, max[c] - min[c]);
    return { ...p, world };
  });
  const eps = Math.max(maxDim * 0.01, 1e-4);
  const segs = joints.map((j) => {
    const p = worlds.pos[j.id];
    const kids = childrenOf(rig, j.id);
    return kids.length === 1 && worlds.pos[kids[0]] ? [p, worlds.pos[kids[0]]] : [p, p];
  });
  if (mode === 'rigid') {
    prims.forEach((p) => {
      const count = p.vertexCount;
      const ja = new Uint16Array(count * 4), wa = new Float32Array(count * 4);
      for (let i = 0; i < count; i++) { ja[i * 4] = 0; wa[i * 4] = 1; }
      writeSkinAttributes(state, p.prim, ja, wa);
    });
    return { skin: skinIndex, joints: joints.map((j) => j.id), maxDim };
  }
  localByPrim.forEach((p) => {
    const count = p.vertexCount;
    const ja = new Uint16Array(count * 4), wa = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
      const pt = [p.world[i * 3], p.world[i * 3 + 1], p.world[i * 3 + 2]];
      const cand = joints.map((j, k) => {
        const d = distPointSegment(pt, segs[k][0], segs[k][1]);
        return { k, w: 1 / Math.pow(d + eps, 2) };
      }).sort((a, b) => b.w - a.w).slice(0, 4);
      const sum = cand.reduce((s, x) => s + x.w, 0);
      cand.forEach((x, slot) => {
        ja[i * 4 + slot] = x.k;
        wa[i * 4 + slot] = sum > 0 ? x.w / sum : slot === 0 ? 1 : 0;
      });
      if (!(sum > 0)) { ja[i * 4] = 0; wa[i * 4] = 1; }
    }
    writeSkinAttributes(state, p.prim, ja, wa);
  });
  return { skin: skinIndex, joints: joints.map((j) => j.id), maxDim };
}

// ---------------------------------------------------------------------------------------
// Ops

export const OPS = {
  /** { id, name?, node?, parent?, bind?: {t,r,s}, length?, control? } */
  addJoint(state, o) {
    const joint = addJointInternal(state, {
      id: o.id, name: o.name, parent: o.parent ?? null, nodeRef: o.node ?? null,
      bind: o.bind, bindGiven: o.bind !== undefined, length: o.length, control: !!o.control,
    });
    void joint;
    return o.id;
  },

  /** { id (or joint), node?, parent?, bind?, length?, name?, control? } */
  bindJoint(state, o) {
    const rig = ensureRig(state);
    const j = needJoint(rig, o.id ?? o.joint);
    if (o.node !== undefined) {
      const nodeIndex = resolveNode(state.doc, o.node);
      j.node = nodeIndex;
      if (o.name === undefined) j.name = state.doc.nodes[nodeIndex]?.name || j.name;
      if (o.bind === undefined) delete j.bind;
    }
    if (o.bind !== undefined) {
      const base = o.node !== undefined ? nodeTRS(state.doc, j.node) : jointBind(j, state.doc.nodes?.[j.node]);
      j.bind = normalizeBind(o.bind, base);
      if (j.node != null) setNodeTRS(state.doc, j.node, j.bind);
    }
    if (o.parent !== undefined) {
      if (o.parent === j.id) throw new Error('joint cannot be its own parent');
      if (o.parent != null) {
        needJoint(rig, o.parent, 'parent joint');
        let cur = o.parent;
        const seen = new Set();
        while (cur != null && !seen.has(cur)) {
          if (cur === j.id) throw new Error('parent would create a cycle');
          seen.add(cur);
          cur = rig.skeleton.joints.find((x) => x.id === cur)?.parent ?? null;
        }
      }
      j.parent = o.parent ?? null;
    }
    if (o.length !== undefined) {
      if (!isNum(o.length) || o.length < 0) throw new Error('length must be a non-negative number');
      j.length = o.length;
    }
    if (o.name !== undefined) j.name = o.name;
    if (o.control !== undefined) { if (o.control) j.control = true; else delete j.control; }
    return j.id;
  },

  /** Bind a mesh node to the skeleton: { node, joint? } rigid, or { node, joints? } auto weights. */
  bind(state, o) {
    const rig = ensureRig(state);
    const nodeIndex = resolveNode(state.doc, o.node);
    let joints;
    if (o.joint != null) joints = [needJoint(rig, o.joint)];
    else if (o.joints != null) {
      if (!Array.isArray(o.joints) || !o.joints.length) throw new Error('joints must be a non-empty list');
      joints = o.joints.map((id) => needJoint(rig, id));
    } else joints = rig.skeleton.joints.filter((j) => !j.control);
    if (!joints.length) throw new Error('bind needs at least one joint');
    const rigid = joints.length === 1;
    const info = createSkinForNode(state, nodeIndex, joints, rigid ? 'rigid' : 'auto');
    return { node: nodeIndex, skin: info.skin, joints: info.joints };
  },

  /** Landmark-driven biped skeleton, roles, optional leg IK and auto skin binding. */
  autoRig(state, o) {
    const L = o.landmarks || o;
    const need = (k) => { if (!isVec(L[k], 3)) throw new Error(`autoRig needs landmark "${k}" as [x,y,z]`); return L[k].map(Number); };
    const hips = need('hips'), chest = need('chest');
    const rig = ensureRig(state);
    const jointWorld = new Map();
    const add = (id, parent, world, extra = {}) => {
      const pw = parent ? jointWorld.get(parent) : [0, 0, 0];
      const t = parent ? [world[0] - pw[0], world[1] - pw[1], world[2] - pw[2]] : [...world];
      addJointInternal(state, { id, parent: parent || null, bind: { t, r: [0, 0, 0, 1], s: [1, 1, 1] }, bindGiven: true, length: extra.length, control: !!extra.control });
      jointWorld.set(id, [...world]);
    };
    const L3 = (k) => (isVec(L[k], 3) ? L[k].map(Number) : null);
    const ankleL = L3('ankle_l'), ankleR = L3('ankle_r');
    const ground = isNum(L.ground) ? L.ground : Math.min(hips[1], ankleL ? ankleL[1] : hips[1], ankleR ? ankleR[1] : hips[1]);
    add('root', null, [hips[0], ground, hips[2]], { control: true });
    add('hips', 'root', hips);
    add('spine', 'hips', chest);
    const roles = { root: 'root', hips: 'hips', spine: ['spine'] };
    const neck = L3('neck');
    const head = L3('head') || L3('headTop');
    if (neck && head) {
      add('neck', 'spine', neck);
      add('head', 'neck', head);
      roles.neck = 'neck';
      roles.head = 'head';
    } else if (head) {
      add('head', 'spine', head);
      roles.head = 'head';
    }
    for (const s of ['l', 'r']) {
      const sh = L3('shoulder_' + s), el = L3('elbow_' + s), wr = L3('wrist_' + s), hand = L3('hand_' + s);
      if (sh && el) {
        add('upperarm_' + s, 'spine', sh);
        const arm = ['upperarm_' + s];
        if (wr) {
          add('forearm_' + s, 'upperarm_' + s, el);
          arm.push('forearm_' + s);
          const dHand = Math.hypot(...(hand ? [hand[0] - wr[0], hand[1] - wr[1], hand[2] - wr[2]] : [0.1, 0, 0]));
          add('hand_' + s, 'forearm_' + s, wr, { length: hand ? dHand : 0.1 });
          arm.push('hand_' + s);
        }
        roles['arm_' + s] = arm;
      }
      const hip = L3('hip_' + s), knee = L3('knee_' + s), ankle = L3('ankle_' + s), toe = L3('toe_' + s);
      if (hip && knee && ankle) {
        const dShin = Math.hypot(ankle[0] - knee[0], ankle[1] - knee[1], ankle[2] - knee[2]);
        add('thigh_' + s, 'hips', hip, { length: Math.hypot(knee[0] - hip[0], knee[1] - hip[1], knee[2] - hip[2]) });
        add('shin_' + s, 'thigh_' + s, knee, { length: dShin });
        const leg = ['thigh_' + s, 'shin_' + s];
        if (toe) {
          const dFoot = Math.hypot(toe[0] - ankle[0], toe[1] - ankle[1], toe[2] - ankle[2]);
          add('foot_' + s, 'shin_' + s, [...ankle], { length: dFoot });
          leg.push('foot_' + s);
        }
        roles['leg_' + s] = leg;
        if (o.ik !== false) {
          const ctrl = 'foot_ctrl_' + s;
          add(ctrl, 'root', [...ankle], { control: true });
          const ik = { id: 'leg_' + s, joints: ['thigh_' + s, 'shin_' + s], target: ctrl, bend: isVec(o.bend, 3) ? [...o.bend] : [0, 0, 1] };
          if (toe) ik.tip = 'foot_' + s;
          rig.ik ||= [];
          rig.ik = rig.ik.filter((x) => x.id !== ik.id).concat([ik]);
          rig.controls ||= [];
          rig.controls = rig.controls.filter((x) => x.id !== ctrl).concat([{ id: ctrl, joint: ctrl }]);
          roles['foot_ctrl_' + s] = ctrl;
        }
      }
    }
    rig.skeleton.roles = { ...(rig.skeleton.roles || {}), ...roles, ground };
    if (o.bind !== false) {
      const nonControl = rig.skeleton.joints.filter((j) => !j.control);
      let nodes;
      if (o.node != null) nodes = [resolveNode(state.doc, o.node)];
      else nodes = (state.doc.nodes || []).map((n, i) => ({ n, i })).filter(({ n }) => n.mesh != null && n.skin == null).map(({ i }) => i);
      for (const idx of nodes) {
        const nodeJoints = nonControl.filter((j) => j.node != null && state.doc.nodes[j.node]);
        if (nodeJoints.length) createSkinForNode(state, idx, nodeJoints, 'auto');
      }
    }
    return 'biped';
  },

  /** { id, joints: [a, b, ...], target: jointId | [x,y,z], tip?, bend?: [x,y,z] | jointId, mix? } */
  addIK(state, o) {
    const rig = ensureRig(state);
    if (typeof o.id !== 'string' || !o.id) throw new Error('addIK needs an id');
    const joints = o.joints ?? o.bones;
    if (!Array.isArray(joints) || joints.length < 2) throw new Error('addIK needs at least two joints');
    joints.forEach((j) => needJoint(rig, j));
    for (let i = 1; i < joints.length; i++) {
      const prev = needJoint(rig, joints[i - 1]);
      const cur = needJoint(rig, joints[i]);
      if (cur.parent !== prev.id) throw new Error(`addIK chain must be ordered root to tip: "${cur.id}" is not a child of "${prev.id}"`);
    }
    if (typeof o.target === 'string') needJoint(rig, o.target, 'target joint');
    else if (!isVec(o.target, 3)) throw new Error('addIK target must be a joint id or [x,y,z]');
    if (o.tip != null) {
      if (typeof o.tip !== 'string') throw new Error('addIK tip must be a joint id');
      needJoint(rig, o.tip, 'tip joint');
    }
    const bendIn = o.bend != null ? o.bend : o.pole;
    let bend;
    if (bendIn != null) {
      if (typeof bendIn === 'string') {
        needJoint(rig, bendIn, 'bend pole joint');
        bend = bendIn;
      } else if (isVec(bendIn, 3) && Math.hypot(...bendIn) > 1e-12) {
        bend = bendIn.map(Number);
      } else {
        throw new Error('addIK bend must be a non-zero [x,y,z] direction or a joint id');
      }
    }
    if (o.mix != null && (!isNum(o.mix) || o.mix < 0 || o.mix > 1)) throw new Error('addIK mix must be between 0 and 1');
    const ik = { id: o.id, joints: [...joints], target: typeof o.target === 'string' ? o.target : o.target.map(Number) };
    if (o.tip != null) ik.tip = o.tip;
    if (bend !== undefined) ik.bend = bend;
    if (o.mix != null) ik.mix = o.mix;
    rig.ik ||= [];
    rig.ik = rig.ik.filter((x) => x.id !== ik.id).concat([ik]);
    return ik.id;
  },

  addConstraint(state, o) {
    const rig = ensureRig(state);
    if (!CONSTRAINT_TYPES.includes(o.type)) throw new Error('addConstraint type must be aim, limit, copy or transform');
    const id = o.joint ?? o.bone;
    needJoint(rig, id);
    if (o.mix != null && (!isNum(o.mix) || o.mix < 0 || o.mix > 1)) throw new Error('constraint mix must be between 0 and 1');
    let c;
    if (o.type === 'limit') {
      if (!JOINT_CHANNELS.includes(o.channel)) throw new Error(`bad constraint channel "${o.channel}"`);
      if (!isNum(o.min) || !isNum(o.max) || o.min > o.max) throw new Error('constraint needs finite min <= max');
      c = { type: 'limit', joint: id, channel: o.channel, min: o.min, max: o.max };
      if (o.mix != null) c.mix = o.mix;
    } else if (o.type === 'aim') {
      let target;
      if (typeof o.target === 'string') { needJoint(rig, o.target, 'target joint'); target = o.target; }
      else if (isVec(o.target, 3)) target = o.target.map(Number);
      else throw new Error('aim constraint needs a target joint id or [x,y,z]');
      c = { type: 'aim', joint: id, target };
      if (o.offset != null) c.offset = normalizeOffset(o.offset, 'aim offset');
      if (o.mix != null) c.mix = o.mix;
    } else if (o.type === 'copy') {
      if (typeof o.target !== 'string') throw new Error('copy constraint needs a target joint id');
      needJoint(rig, o.target, 'target joint');
      if (o.rotation != null && typeof o.rotation !== 'boolean') throw new Error('copy constraint rotation must be true or false');
      if (o.position != null && typeof o.position !== 'boolean') throw new Error('copy constraint position must be true or false');
      if (o.rotation === false && !o.position) throw new Error('copy constraint needs rotation or position');
      c = { type: 'copy', joint: id, target: o.target };
      if (o.rotation != null) c.rotation = o.rotation;
      if (o.position != null) c.position = o.position;
      if (o.offset != null) c.offset = normalizeOffset(o.offset, 'copy offset');
      if (o.mix != null) c.mix = o.mix;
    } else {
      const source = o.source ?? o.target;
      if (typeof source !== 'string') throw new Error('transform constraint needs a source joint id');
      needJoint(rig, source, 'source joint');
      const from = o.from ?? 'rx';
      const to = o.to ?? 'rx';
      if (!JOINT_CHANNELS.includes(from)) throw new Error(`transform from channel must be one of ${JOINT_CHANNELS.join(', ')}`);
      if (!JOINT_CHANNELS.includes(to)) throw new Error(`transform to channel must be one of ${JOINT_CHANNELS.join(', ')}`);
      if (o.factor != null && !isNum(o.factor)) throw new Error('transform factor must be a finite number');
      if (o.offset != null && !isNum(o.offset)) throw new Error('transform offset must be a finite number');
      c = { type: 'transform', joint: id, source, from, to };
      if (o.factor != null) c.factor = o.factor;
      if (o.offset != null) c.offset = o.offset;
      if (o.mix != null) c.mix = o.mix;
    }
    rig.constraints ||= [];
    if (o.type === 'limit') {
      rig.constraints = rig.constraints.filter((x) => !(x.type === 'limit' && (x.joint ?? x.bone) === id && x.channel === o.channel)).concat([c]);
      return `${id}.${o.channel}`;
    }
    rig.constraints.push(c);
    return `${o.type}:${id}`;
  },

  /** { id, joints|bones: [...], stiffness?, damping?, gravity?, inertia?, mix?, limit? } */
  addSpring(state, o) {
    const rig = ensureRig(state);
    if (typeof o.id !== 'string' || !o.id.trim()) throw new Error('addSpring needs an id');
    const joints = o.joints ?? o.bones;
    if (!Array.isArray(joints) || !joints.length) throw new Error('addSpring needs a non-empty joints list');
    joints.forEach((j) => needJoint(rig, j));
    if (o.stiffness != null && (!isNum(o.stiffness) || o.stiffness < 0)) throw new Error('addSpring stiffness must be a non-negative number');
    if (o.damping != null && (!isNum(o.damping) || o.damping < 0)) throw new Error('addSpring damping must be a non-negative number');
    if (o.gravity != null && !isNum(o.gravity)) throw new Error('addSpring gravity must be a finite number');
    if (o.inertia != null && (!isNum(o.inertia) || o.inertia < 0)) throw new Error('addSpring inertia must be a non-negative number');
    if (o.mix != null && (!isNum(o.mix) || o.mix < 0 || o.mix > 1)) throw new Error('addSpring mix must be between 0 and 1');
    if (o.limit != null && (!isNum(o.limit) || o.limit < 0)) throw new Error('addSpring limit must be a non-negative number');
    const sp = { id: o.id, joints: [...joints] };
    for (const key of ['stiffness', 'damping', 'gravity', 'inertia', 'mix', 'limit']) if (o[key] != null) sp[key] = o[key];
    rig.springs = (Array.isArray(rig.springs) ? rig.springs : []).filter((x) => x.id !== sp.id).concat([sp]);
    return sp.id;
  },

  /** { id, min?, max?, step?, default?, drive?: [{ target, map? | factor/offset }] } */
  addParam(state, o) {
    const rig = ensureRig(state);
    if (typeof o.id !== 'string' || !o.id.trim()) throw new Error('addParam needs an id');
    const min = o.min ?? -1, max = o.max ?? 1;
    if (!isNum(min) || !isNum(max)) throw new Error('addParam min and max must be finite numbers');
    if (min > max) throw new Error(`addParam min ${min} is greater than max ${max}`);
    const def = o.default === undefined ? Math.max(min, Math.min(max, 0)) : o.default;
    if (!isNum(def)) throw new Error('addParam default must be a finite number');
    if (def < min || def > max) throw new Error(`addParam default ${def} is outside ${min}..${max}`);
    if (o.step != null && (!isNum(o.step) || o.step <= 0)) throw new Error('addParam step must be a positive number');
    const drive = [];
    for (const d of o.drive || []) {
      if (!d || typeof d !== 'object') throw new Error('addParam drive entries must be objects');
      const target = d.target;
      const t = parseTarget(target);
      if (!t) throw new Error(`bad drive target "${target}"`);
      if (t.kind === 'joint') needJoint(rig, t.joint);
      if (d.map != null) {
        if (!Array.isArray(d.map) || d.map.length < 2) throw new Error(`drive map for "${target}" needs at least two [in, out] pairs`);
        for (const pair of d.map) {
          if (!Array.isArray(pair) || pair.length !== 2 || !isNum(pair[0])) throw new Error(`bad drive map for "${target}": each pair is [number, number|string]`);
          if (t.kind === 'switch') { if (typeof pair[1] !== 'string') throw new Error(`switch drive map for "${target}" needs string outputs`); }
          else if (!isNum(pair[1])) throw new Error(`drive map for "${target}" needs numeric outputs`);
        }
      } else {
        if (d.factor != null && !isNum(d.factor)) throw new Error(`drive factor for "${target}" must be a finite number`);
        if (d.offset != null && !isNum(d.offset)) throw new Error(`drive offset for "${target}" must be a finite number`);
      }
      const entry = { target };
      if (d.map != null) entry.map = d.map.map(([a, b]) => [Number(a), typeof b === 'string' ? b : Number(b)]);
      else {
        if (d.factor !== undefined) entry.factor = Number(d.factor);
        if (d.offset !== undefined) entry.offset = Number(d.offset);
      }
      drive.push(entry);
    }
    const p = { id: o.id, min, max };
    if (o.step != null) p.step = o.step;
    p.default = def;
    if (o.name != null) p.name = o.name;
    if (o.drive != null) p.drive = drive;
    rig.params = (Array.isArray(rig.params) ? rig.params : []).filter((x) => x.id !== p.id).concat([p]);
    return p.id;
  },

  /** { node, name, move?: [[vertex, dx, dy, dz], ...] | deltas?, positions? } */
  addShape(state, o) {
    const rig = ensureRig(state);
    const nodeIndex = resolveNode(state.doc, o.node);
    if (typeof o.name !== 'string' || !o.name.trim()) throw new Error('addShape needs a name');
    const prims = docPrimitives(state.doc, nodeIndex);
    const basePositions = [];
    for (const p of prims) {
      const arr = readPositions(state, p.posAccessor);
      for (let i = 0; i < p.vertexCount; i++) basePositions.push([arr[i * 3], arr[i * 3 + 1], arr[i * 3 + 2]]);
    }
    const total = basePositions.length;
    let deltas;
    if (o.move != null || o.deltas != null) {
      const list = o.move ?? o.deltas;
      if (!Array.isArray(list)) throw new Error('addShape move must be an array of [vertex, dx, dy, dz]');
      deltas = list.map((m) => {
        if (!Array.isArray(m) || m.length !== 4) throw new Error('addShape move entries must be [vertex, dx, dy, dz]');
        const [vi, dx, dy, dz] = m;
        if (!Number.isInteger(vi) || vi < 0 || vi >= total) throw new Error(`vertex ${vi} does not exist (node has ${total} vertices)`);
        if (!isNum(dx) || !isNum(dy) || !isNum(dz)) throw new Error('addShape move offsets must be finite numbers');
        return [vi, dx, dy, dz];
      });
    } else if (o.positions != null || o.points != null) {
      const list = o.positions ?? o.points;
      let flat;
      if (Array.isArray(list) && list.length && Array.isArray(list[0])) {
        if (list.length !== total) throw new Error(`shape "${o.name}" needs ${total} vertices, got ${list.length}`);
        flat = list.flat();
      } else if (Array.isArray(list)) {
        if (list.length !== total * 3) throw new Error(`shape "${o.name}" needs ${total} vertices, got ${list.length / 3}`);
        flat = list;
      } else throw new Error('addShape positions must be a flat number list or [[x,y,z], ...]');
      if (!flat.every(isNum)) throw new Error('addShape positions must be finite numbers');
      deltas = [];
      for (let i = 0; i < total; i++) {
        const dx = flat[i * 3] - basePositions[i][0];
        const dy = flat[i * 3 + 1] - basePositions[i][1];
        const dz = flat[i * 3 + 2] - basePositions[i][2];
        if (Math.abs(dx) > 1e-12 || Math.abs(dy) > 1e-12 || Math.abs(dz) > 1e-12) deltas.push([i, dx, dy, dz]);
      }
    } else throw new Error('addShape needs move, deltas or positions');
    deltas = deltas.filter((d) => d[1] || d[2] || d[3]).sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const d of deltas) {
      const last = merged[merged.length - 1];
      if (last && last[0] === d[0]) { last[1] += d[1]; last[2] += d[2]; last[3] += d[3]; }
      else merged.push([...d]);
    }
    const shape = { node: nodeIndex, name: o.name, deltas: merged };
    rig.shapes = (Array.isArray(rig.shapes) ? rig.shapes : []).filter((x) => !(x && x.node === nodeIndex && x.name === shape.name)).concat([shape]);
    return `${typeof o.node === 'string' ? o.node : nodeIndex}.${o.name}`;
  },

  /** { id?, node, active?, variants?: { name: nodeRef } } (variants default to the node's children) */
  addSwitch(state, o) {
    const rig = ensureRig(state);
    const nodeIndex = resolveNode(state.doc, o.node);
    const nodeName = state.doc.nodes?.[nodeIndex]?.name;
    const id = o.id ?? nodeName ?? String(nodeIndex);
    if (typeof id !== 'string' || !id.trim()) throw new Error('addSwitch needs an id or a named node');
    let variants;
    if (o.variants != null) {
      if (typeof o.variants !== 'object' || Array.isArray(o.variants)) throw new Error('addSwitch variants must map names to node references');
      variants = {};
      for (const [name, ref] of Object.entries(o.variants)) {
        if (!name) throw new Error('addSwitch variant names must be non-empty');
        variants[name] = resolveNode(state.doc, ref);
      }
    } else {
      const kids = state.doc.nodes?.[nodeIndex]?.children || [];
      if (!kids.length) throw new Error(`addSwitch node "${nodeName ?? nodeIndex}" has no child nodes to switch between`);
      variants = {};
      kids.forEach((ci, idx) => {
        const name = state.doc.nodes?.[ci]?.name || `variant_${idx}`;
        variants[name] = ci;
      });
    }
    const names = Object.keys(variants);
    if (!names.length) throw new Error('addSwitch needs at least one variant');
    const active = o.active ?? names[0];
    if (typeof active !== 'string' || !names.includes(active)) throw new Error(`addSwitch active "${active}" is not one of ${names.join(', ')}`);
    const sw = { id, node: nodeIndex, active, variants };
    rig.switches = (Array.isArray(rig.switches) ? rig.switches : []).filter((x) => x.id !== id).concat([sw]);
    return id;
  },

  /** { roles: { role: jointId | [jointIds], ground?: number, facing?: string } } */
  setRoles(state, o) {
    const rig = ensureRig(state);
    if (!o.roles || typeof o.roles !== 'object' || Array.isArray(o.roles)) throw new Error('setRoles needs a roles object');
    const roles = { ...(rig.skeleton.roles || {}) };
    for (const [role, value] of Object.entries(o.roles)) {
      if (!role) throw new Error('role names must be non-empty');
      if (role === 'ground') {
        if (!isNum(value)) throw new Error('role "ground" must be a number');
        roles[role] = value;
        continue;
      }
      if (role === 'facing') {
        if (typeof value !== 'string') throw new Error('role "facing" must be a string');
        roles[role] = value;
        continue;
      }
      if (role === 'face') {
        const errors = validateFaceRole(value, rig, { nodes: state.doc?.nodes || [] });
        if (errors.length) throw new Error(errors[0].message);
        roles[role] = value;
        continue;
      }
      const list = typeof value === 'string' ? [value] : Array.isArray(value) ? value : null;
      if (!list || !list.length || !list.every((v) => typeof v === 'string')) throw new Error(`role "${role}" must name a joint or a list of joints`);
      for (const id of list) needJoint(rig, id, `joint for role "${role}"`);
      roles[role] = Array.isArray(value) ? [...value] : value;
    }
    rig.skeleton.roles = roles;
    return 'roles';
  },

  /** { id, length?, loop?, name?, fps?, step? } */
  addClip(state, o) {
    const anim = ensureAnim(state);
    if (!o.id) throw new Error('addClip needs an id');
    if (o.length != null && (!isNum(o.length) || o.length <= 0)) throw new Error('addClip length must be positive');
    if (o.fps != null && (!isNum(o.fps) || o.fps <= 0)) throw new Error('addClip fps must be positive');
    anim.clips = (anim.clips || []).filter((c) => c.id !== o.id);
    const clip = { id: o.id, length: o.length ?? 24, loop: o.loop ?? true, tracks: [] };
    if (o.name != null) clip.name = o.name;
    if (o.fps != null) clip.fps = o.fps;
    if (o.step != null) clip.step = o.step;
    anim.clips.push(clip);
    return o.id;
  },

  removeClip(state, o) {
    const anim = ensureAnim(state);
    const before = anim.clips.length;
    anim.clips = anim.clips.filter((c) => c.id !== o.id);
    if (anim.clips.length === before) throw new Error(`unknown clip "${o.id}"`);
    return o.id;
  },

  /** { clip, target, keys: [{f,v,ease?,interp?}], merge?, modifiers? } */
  setKey(state, o) {
    const anim = ensureAnim(state);
    const rig = state.rig;
    const clip = (anim.clips || []).find((c) => c.id === o.clip);
    if (!clip) throw new Error(`unknown clip "${o.clip}"`);
    const parsed = parseTarget(o.target);
    if (!parsed) throw new Error(`bad target "${o.target}" (use joint:<id>.<rx|ry|rz|tx|ty|tz|sx|sy|sz>, param:<id>, shape:<node>.<name> or switch:<id>.active)`);
    if (rig) {
      if (parsed.kind === 'joint') {
        if (!(rig.skeleton?.joints || []).some((j) => j.id === parsed.joint)) throw new Error(`unknown joint "${parsed.joint}"`);
      } else if (parsed.kind === 'param') {
        if (!(rig.params || []).some((p) => p.id === parsed.id)) throw new Error(`unknown parameter "${parsed.id}"`);
      } else if (parsed.kind === 'shape') {
        let nodeIndex = -1;
        try { nodeIndex = resolveNode(state.doc, /^\d+$/.test(parsed.node) ? Number(parsed.node) : parsed.node); } catch { nodeIndex = -1; }
        const found = (rig.shapes || []).some((s) => s && s.name === parsed.name && (s.node === nodeIndex || String(s.node) === parsed.node));
        if (!found) throw new Error(`unknown shape "${parsed.node}.${parsed.name}"`);
      } else if (parsed.kind === 'switch') {
        const nodes = state.doc.nodes || [];
        const found = (rig.switches || []).some((sw) => sw && (sw.id === parsed.id || String(sw.node) === parsed.id || nodes[sw.node]?.name === parsed.id));
        if (!found) throw new Error(`unknown switch "${parsed.id}"`);
      }
    }
    if (!Array.isArray(o.keys) || !o.keys.length) throw new Error('setKey needs a non-empty keys list');
    const isSwitch = parsed.kind === 'switch';
    const keys = o.keys.map((k) => {
      if (!k || !isNum(k.f)) throw new Error('each key needs finite f and v');
      if (isSwitch) {
        if (typeof k.v !== 'string' && !isNum(k.v)) throw new Error('switch keys need a string value');
      } else if (!isNum(k.v)) throw new Error('each key needs finite f and v');
      if (k.interp != null && !INTERPS.has(k.interp)) throw new Error(`unknown interpolation "${k.interp}"`);
      if (k.ease != null) {
        const ok = Array.isArray(k.ease) ? k.ease.length === 4 && k.ease.every(isNum) : EASE_NAMES.includes(k.ease);
        if (!ok) throw new Error(`unknown ease ${JSON.stringify(k.ease)}. Eases: ${EASE_NAMES.join(', ')}`);
      }
      const out = { f: k.f, v: k.v };
      if (k.interp) out.interp = k.interp;
      if (k.ease != null) out.ease = Array.isArray(k.ease) ? [...k.ease] : k.ease;
      return out;
    });
    const oldTracks = clip.tracks || [];
    const existing = oldTracks.find((t) => t.target === o.target);
    let merged = keys;
    if (o.merge && existing) {
      const byFrame = new Map((existing.keys || []).map((k) => [k.f, { ...k }]));
      for (const k of keys) byFrame.set(k.f, k);
      merged = [...byFrame.values()].sort((a, b) => a.f - b.f);
    }
    const track = { target: o.target, keys: merged };
    if (o.modifiers !== undefined) track.modifiers = o.modifiers;
    else if (existing?.modifiers) track.modifiers = existing.modifiers;
    if (existing?.base != null) track.base = existing.base;
    const nextTracks = oldTracks.filter((t) => t.target !== o.target).concat([track]);
    clip.tracks = nextTracks;
    const end = Math.max(...merged.map((k) => k.f));
    if (end > clip.length) clip.length = Math.ceil(end);
    return o.target;
  },

  /** Apply a library motion: { clip?, type, mode?: 'replace'|'add'|'new', style?, length?, loop?, ...options } */
  motion(state, o) {
    const anim = ensureAnim(state);
    if (typeof o.type !== 'string' || !o.type) throw new Error('motion needs a type');
    const id = o.clip || o.type;
    const { op: _op, clip: _clip, type, mode, style, ...opts } = o;
    const existing = (anim.clips || []).find((c) => c.id === id);
    const fps = opts.fps ?? existing?.fps ?? anim.fps ?? 24;
    const made = makeMotion(state.rig, type, { ...opts, id, fps });
    if (!existing || mode === 'new') {
      anim.clips = (anim.clips || []).filter((c) => c.id !== id).concat([made]);
      if (style) applyStyle(state.rig, made, style, { fps });
      return id;
    }
    mergeClip(existing, made, mode === 'add' ? 'add' : 'replace', { fps });
    if (style) applyStyle(state.rig, existing, style, { fps });
    return id;
  },

  /** { clip, style } */
  style(state, o) {
    const anim = ensureAnim(state);
    const clip = clipOf(state, o.clip);
    applyStyle(state.rig, clip, o.style, { fps: o.fps ?? clip.fps ?? anim.fps ?? 24 });
    return o.clip;
  },

  /** { clip, from: { channel: value }, to: { channel: value }, f0?, f1?, spacing?, breakdown? } */
  inbetween(state, o) {
    if (typeof o.clip !== 'string' || !o.clip) throw new Error('inbetween needs a clip');
    const f0 = o.f0 ?? 0, f1 = o.f1 ?? 12;
    if (!isNum(f0) || !isNum(f1)) throw new Error('inbetween needs finite f0 and f1');
    if (f1 < f0) throw new Error('inbetween f1 must be >= f0');
    const from = o.from ?? {}, to = o.to ?? {};
    for (const pose of [from, to]) {
      if (!pose || typeof pose !== 'object' || Array.isArray(pose)) throw new Error('inbetween poses must be { channel: value } objects');
      for (const [target, value] of Object.entries(pose)) {
        const parsed = assertChannelTarget(state, target);
        if (parsed.kind === 'switch') { if (typeof value !== 'string' && !isNum(value)) throw new Error(`inbetween value for "${target}" must be a string or variant index`); }
        else if (!isNum(value)) throw new Error(`inbetween value for "${target}" must be a number`);
      }
    }
    const clip = clipOf(state, o.clip, true, { length: Math.max(Math.ceil(f1), 1), loop: o.loop ?? false });
    inbetweenClip(clip, from, to, f0, f1, o);
    return o.clip;
  },

  /** { clip, chain: [joint ids], delay?, decay?, amount? } */
  overlap(state, o) {
    const clip = clipOf(state, o.clip);
    if (!Array.isArray(o.chain) || o.chain.length < 2) throw new Error('overlap needs a chain of at least two joint ids');
    for (const id of o.chain) needJoint(state.rig, id, 'chain joint');
    overlapClip(state.rig, clip, o.chain, { ...o, fps: o.fps ?? clip.fps ?? state.anim?.fps ?? 24 });
    return o.clip;
  },

  /** { clip, target, at?, overshoot?, frames?, bounces? } */
  settle(state, o) {
    const clip = clipOf(state, o.clip);
    assertChannelTarget(state, o.target);
    settleClip(clip, o.target, o);
    return o.clip;
  },

  /** Sample every track of a clip into linear keys every `every` frames, removing modifiers. */
  bake(state, o) {
    const anim = ensureAnim(state);
    const clip = clipOf(state, o.clip);
    const every = Math.max(1, Math.floor(o.every || 1));
    const n = Math.round(clip.length);
    const frames = [];
    for (let f = 0; f <= n; f += every) frames.push(f);
    if (frames[frames.length - 1] !== n) frames.push(n);
    const fps = clip.fps ?? anim.fps ?? 24;
    const step = clip.step > 1 ? clip.step : 1;
    const filter = o.targets ? new Set(o.targets) : null;
    clip.tracks = (clip.tracks || []).map((tr) => {
      if (filter && !filter.has(tr.target)) {
        return { ...tr, keys: (tr.keys || []).map((k) => ({ ...k })) };
      }
      const keys = frames.map((f) => {
        const t = step > 1 ? Math.floor(f / step) * step : f;
        const v = evalTrack(tr, t, { fps });
        return { f, v: typeof v === 'number' ? clean(v, 9) : v, interp: typeof v === 'number' ? 'linear' : 'step' };
      });
      return { target: tr.target, keys };
    });
    delete clip.step;
    return clip.id;
  },
};

/** Apply ops to a deep copy of `state`. Returns { state, results }; throws `op N (name): ...`. */
export function applyOps(stateInput, ops) {
  const state = cloneState(stateInput);
  const list = Array.isArray(ops) ? ops : [ops];
  const results = [];
  list.forEach((o, i) => {
    const fn = OPS[o && o.op];
    if (!fn) throw new Error(`op ${i}: unknown op "${o && o.op}". Ops: ${Object.keys(OPS).join(', ')}`);
    try { results.push(fn(state, o)); }
    catch (e) { throw new Error(`op ${i} (${o.op}): ${e.message}`); }
  });
  return { state, results };
}

export { parseRig3d, parseAnim3d, eulerToQuat, quatToEuler, DEG };
