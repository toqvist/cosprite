// Pose evaluation for 3D rigs: channels -> joint local TRS -> forward kinematics -> two-bone IK
// and limits -> glTF skinning (JOINTS_0/WEIGHTS_0 + inverse bind matrices) and rigid node poses.
// Pure ESM, deterministic: the same mesh, rig, clip and frame always give the same vertices.
import {
  trsMatrix, mulMat4, transformPoint, normalMatrix, transformNormalPreserveLength, nodeLocalMatrix,
} from '../mesh/gltf.js';
import { meshBounds } from '../mesh/model.js';
import { parseRig3d, jointBind, Rig3dError } from './model.js';
import { sampleClip, findClip, parseJointTarget, JOINT_PROPS } from './clips.js';
import {
  quatMul, quatConj, quatNormalize, quatFromUnitVectors, quatSlerp,
  quatFromEulerDeg, eulerDegFromQuat, dot3, sub3, len3, normalize3, dist3,
  add3, scale3, clean,
} from './math.js';

const identityQuat = () => [0, 0, 0, 1];

/** Prepare skeleton order, bind TRS, parent map and skin references for repeated evaluation. */
export function prepareRig3d(model, rigInput) {
  const rig = rigInput ? parseRig3d(rigInput) : parseRig3d({ format: 'cosprite/rig3d@1', gltf: '' });
  const joints = rig.skeleton.joints;
  const byId = new Map(joints.map((j) => [j.id, j]));
  const children = new Map(joints.map((j) => [j.id, []]));
  for (const j of joints) if (j.parent != null) {
    if (!byId.has(j.parent)) throw new Rig3dError('parent-unknown', `joint "${j.id}" has unknown parent "${j.parent}"`);
    if (j.parent === j.id) throw new Rig3dError('joint-cycle', `joint "${j.id}" is its own parent`);
    children.get(j.parent).push(j.id);
  }
  const order = [];
  const state = new Map();
  const visit = (j) => {
    const s = state.get(j.id);
    if (s === 2) return;
    if (s === 1) throw new Rig3dError('joint-cycle', `joint parent chain has a cycle at "${j.id}"`);
    state.set(j.id, 1);
    if (j.parent != null) visit(byId.get(j.parent));
    state.set(j.id, 2);
    order.push(j.id);
  };
  joints.forEach(visit);

  const nodes = model?.nodes || [];
  const nodeJoint = new Map();
  const bind = {};
  for (const j of joints) {
    if (j.node != null) {
      if (model && (!Number.isInteger(j.node) || j.node < 0 || j.node >= nodes.length)) {
        throw new Rig3dError('joint-node-missing', `joint "${j.id}" references missing glTF node ${j.node}`);
      }
      if (!nodeJoint.has(j.node)) nodeJoint.set(j.node, j.id);
    }
    const node = j.node != null ? nodes[j.node] || model?.json?.nodes?.[j.node] || null : null;
    bind[j.id] = jointBind(j, node);
  }
  return { model, rig, joints, byId, children, order, bind, nodeJoint, skins: model?.skins || [] };
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** Build local TRS values for every joint from channel values (offsets from bind). */
function localsFromChannels(ctx, channels = {}) {
  const locals = {};
  for (const id of ctx.order) {
    const b = ctx.bind[id];
    const c = (p) => (isNum(channels[`joint:${id}.${p}`]) ? channels[`joint:${id}.${p}`] : null);
    const rx = c('rx') ?? 0, ry = c('ry') ?? 0, rz = c('rz') ?? 0;
    const t = [b.t[0] + (c('tx') ?? 0), b.t[1] + (c('ty') ?? 0), b.t[2] + (c('tz') ?? 0)];
    const s = [b.s[0] * (c('sx') ?? 1), b.s[1] * (c('sy') ?? 1), b.s[2] * (c('sz') ?? 1)];
    let r;
    if (rx || ry || rz) {
      const e = eulerDegFromQuat(b.r);
      r = quatNormalize(quatFromEulerDeg([e[0] + rx, e[1] + ry, e[2] + rz]));
    } else r = quatNormalize(b.r);
    locals[id] = { t, r, s, localMatrix: null };
  }
  return locals;
}

function recomputeFK(ctx, locals) {
  const world = {}, worldQuat = {};
  for (const id of ctx.order) {
    const l = locals[id];
    const parent = ctx.byId.get(id).parent;
    const parentM = parent ? world[parent] : null;
    const parentQ = parent ? worldQuat[parent] : identityQuat();
    l.localMatrix = trsMatrix(l.t, l.r, l.s);
    world[id] = parentM ? mulMat4(parentM, l.localMatrix) : l.localMatrix;
    worldQuat[id] = quatNormalize(quatMul(parentQ, l.r));
  }
  return { world, worldQuat };
}

const worldPos = (world, id) => [world[id][12], world[id][13], world[id][14]];

function tipPoint(ctx, world, ik) {
  const bones = ik.joints || ik.bones;
  const B = bones[bones.length - 1];
  if (ik.tip && world[ik.tip]) return worldPos(world, ik.tip);
  const kids = ctx.children.get(B) || [];
  if (kids.length && world[kids[0]]) return worldPos(world, kids[0]);
  const b = ctx.byId.get(B);
  const len = b?.length ?? 0;
  return transformPoint(world[B], [0, len, 0]);
}

/** Rotate a joint by a world-space delta quaternion, optionally blended with `mix`. */
function applyWorldDelta(ctx, locals, world, worldQuat, jointId, delta, mix, recompute) {
  const j = ctx.byId.get(jointId);
  const parentQ = j.parent ? worldQuat[j.parent] : identityQuat();
  // worldQ = parentQ * localQ, so local' = parentQ^-1 * delta * parentQ * localQ.
  const targetLocal = quatNormalize(quatMul(quatMul(quatMul(quatConj(parentQ), delta), parentQ), locals[jointId].r));
  const next = mix < 1 ? quatSlerp(locals[jointId].r, targetLocal, mix) : targetLocal;
  locals[jointId].r = quatNormalize(next);
  return recompute();
}

function solveTwoBone(ctx, locals, world, worldQuat, ik, recompute) {
  const bones = ik.joints || ik.bones;
  if (bones.length !== 2) throw new Rig3dError('bad-ik', `IK "${ik.id}" needs exactly two joints (got ${bones.length})`);
  const [A, B] = bones;
  const mix = ik.mix ?? 1;
  const target = typeof ik.target === 'string'
    ? (world[ik.target] ? worldPos(world, ik.target) : null)
    : Array.isArray(ik.target) ? ik.target : null;
  if (!target) return { reached: false, distance: Infinity, reach: 0 };
  let pA = worldPos(world, A), pB = worldPos(world, B), pT = tipPoint(ctx, world, ik);
  const l1 = dist3(pA, pB), l2 = dist3(pB, pT);
  const reach = l1 + l2;
  const minReach = Math.abs(l1 - l2);
  const rawDist = dist3(target, pA);
  const reached = rawDist <= reach + Math.max(1e-6, reach * 0.002) && rawDist >= minReach - Math.max(1e-6, reach * 0.002);
  if (!(reach > 1e-9) || !(l1 > 1e-9) || !(l2 > 1e-9)) return { reached: false, distance: rawDist, reach };
  const d = clamp(rawDist, minReach + 1e-6, reach - 1e-6);
  let base = normalize3(sub3(target, pA));
  if (len3(base) < 1e-9) base = normalize3(sub3(pB, pA));
  const targetPoint = add3(pA, scale3(base, d));
  // Bend hint: the supplied world vector, projected perpendicular to the base direction.
  let hint = Array.isArray(ik.bend) && ik.bend.length === 3 ? ik.bend : [0, 0, 1];
  let hintPerp = sub3(hint, scale3(base, dot3(hint, base)));
  if (len3(hintPerp) < 1e-6) {
    hintPerp = sub3(sub3(pB, pA), scale3(base, dot3(sub3(pB, pA), base)));
  }
  if (len3(hintPerp) < 1e-6) {
    hintPerp = Math.abs(base[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    hintPerp = sub3(hintPerp, scale3(base, dot3(hintPerp, base)));
  }
  hintPerp = normalize3(hintPerp);
  const cosA = clamp((l1 * l1 + d * d - l2 * l2) / (2 * l1 * d), -1, 1);
  const angA = Math.acos(cosA);
  const newB = add3(pA, add3(scale3(base, l1 * Math.cos(angA)), scale3(hintPerp, l1 * Math.sin(angA))));
  const curDirA = normalize3(sub3(pB, pA));
  const wantDirA = normalize3(sub3(newB, pA));
  if (len3(wantDirA) > 0.5 && mix > 0) {
    const deltaA = quatFromUnitVectors(curDirA, wantDirA);
    ({ world, worldQuat } = applyWorldDelta(ctx, locals, world, worldQuat, A, deltaA, mix, () => recomputeFK(ctx, locals)));
    pA = worldPos(world, A); pB = worldPos(world, B); pT = tipPoint(ctx, world, ik);
  }
  const curDirB = normalize3(sub3(pT, pB));
  const wantDirB = normalize3(sub3(targetPoint, pB));
  if (len3(curDirB) > 0.5 && len3(wantDirB) > 0.5 && mix > 0) {
    const deltaB = quatFromUnitVectors(curDirB, wantDirB);
    ({ world, worldQuat } = applyWorldDelta(ctx, locals, world, worldQuat, B, deltaB, mix, () => recomputeFK(ctx, locals)));
  }
  const finalTip = tipPoint(ctx, world, ik);
  return { reached, distance: clean(rawDist, 6), reach: clean(reach, 6), tip: finalTip.map((v) => clean(v, 6)), target: target.map((v) => clean(v, 6)) };
}

function applyLimit(ctx, locals, c, recompute) {
  const id = c.joint ?? c.bone;
  const l = locals[id];
  if (!l) return;
  const mix = c.mix ?? 1;
  if (!(mix > 0)) return;
  const ch = c.channel;
  const lim = (v) => clamp(v, c.min, c.max);
  if (ch === 'rx' || ch === 'ry' || ch === 'rz') {
    const e = eulerDegFromQuat(l.r);
    const i = ch === 'rx' ? 0 : ch === 'ry' ? 1 : 2;
    const before = e.slice();
    e[i] = lim(e[i]);
    const clamped = quatNormalize(quatFromEulerDeg(e));
    l.r = mix < 1 ? quatSlerp(l.r, clamped, mix) : clamped;
    void before;
  } else if (ch === 'tx' || ch === 'ty' || ch === 'tz') {
    const i = ch === 'tx' ? 0 : ch === 'ty' ? 1 : 2;
    const v = l.t[i];
    l.t = l.t.slice();
    l.t[i] = v + (lim(v) - v) * mix;
  } else if (ch === 'sx' || ch === 'sy' || ch === 'sz') {
    const i = ch === 'sx' ? 0 : ch === 'sy' ? 1 : 2;
    const v = l.s[i];
    l.s = l.s.slice();
    l.s[i] = v + (lim(v) - v) * mix;
  }
  return recompute();
}

/** Pose the model's primitives from prepared joint locals and world matrices. */
export function poseModel(ctx, world) {
  const model = ctx.model;
  const nodes = model.nodes || [];
  const rawNodes = model.json?.nodes || [];
  const nodeWorlds = new Array(nodes.length).fill(null);
  const visiting = new Set();
  const nodeWorld = (i) => {
    if (nodeWorlds[i]) return nodeWorlds[i];
    if (visiting.has(i)) throw new Rig3dError('node-cycle', `node hierarchy has a cycle at node ${i}`);
    const jid = ctx.nodeJoint.get(i);
    if (jid && world[jid]) { nodeWorlds[i] = world[jid]; return nodeWorlds[i]; }
    visiting.add(i);
    const local = nodeLocalMatrix(rawNodes[i] || {});
    const p = nodes[i]?.parent;
    let m;
    if (p != null && p >= 0) m = mulMat4(nodeWorld(p), local);
    else m = local;
    visiting.delete(i);
    nodeWorlds[i] = m;
    return m;
  };
  for (let i = 0; i < nodes.length; i++) nodeWorld(i);

  const primitives = (model.primitives || []).map((prim) => {
    const localPos = prim.localPositions || prim.positions;
    const localNrm = prim.localNormals || prim.normals || null;
    const count = Math.floor(localPos.length / 3);
    const positions = new Float64Array(count * 3);
    const normals = localNrm ? new Float64Array(count * 3) : null;
    if (prim.skinned && prim.skin) {
      const skin = prim.skin;
      const mats = skin.joints.map((nodeIdx, j) => mulMat4(nodeWorld(nodeIdx), skin.inverseBind.subarray(j * 16, j * 16 + 16)));
      const fallback = nodeWorld(prim.nodeIndex);
      const infl = skin.influenceCount;
      for (let i = 0; i < count; i++) {
        let sum = 0;
        for (let k = 0; k < infl; k++) sum += skin.vertexWeights[i * infl + k];
        if (!(sum > 1e-12)) {
          const p = transformPoint(fallback, [localPos[i * 3], localPos[i * 3 + 1], localPos[i * 3 + 2]]);
          positions[i * 3] = p[0]; positions[i * 3 + 1] = p[1]; positions[i * 3 + 2] = p[2];
          if (normals && localNrm) {
            const n = transformNormalPreserveLength(normalMatrix(fallback), [localNrm[i * 3], localNrm[i * 3 + 1], localNrm[i * 3 + 2]]);
            normals[i * 3] = n[0]; normals[i * 3 + 1] = n[1]; normals[i * 3 + 2] = n[2];
          }
          continue;
        }
        const M = new Float64Array(16);
        for (let k = 0; k < infl; k++) {
          const w = skin.vertexWeights[i * infl + k];
          if (!w) continue;
          const m = mats[skin.vertexJoints[i * infl + k]];
          for (let c = 0; c < 16; c++) M[c] += (w / sum) * m[c];
        }
        const p = transformPoint(M, [localPos[i * 3], localPos[i * 3 + 1], localPos[i * 3 + 2]]);
        positions[i * 3] = p[0]; positions[i * 3 + 1] = p[1]; positions[i * 3 + 2] = p[2];
        if (normals && localNrm) {
          const n = transformNormalPreserveLength(normalMatrix(M), [localNrm[i * 3], localNrm[i * 3 + 1], localNrm[i * 3 + 2]]);
          normals[i * 3] = n[0]; normals[i * 3 + 1] = n[1]; normals[i * 3 + 2] = n[2];
        }
      }
    } else {
      const w = nodeWorld(prim.nodeIndex);
      const n3 = normalMatrix(w);
      for (let i = 0; i < count; i++) {
        const p = transformPoint(w, [localPos[i * 3], localPos[i * 3 + 1], localPos[i * 3 + 2]]);
        positions[i * 3] = p[0]; positions[i * 3 + 1] = p[1]; positions[i * 3 + 2] = p[2];
        if (normals && localNrm) {
          const n = transformNormalPreserveLength(n3, [localNrm[i * 3], localNrm[i * 3 + 1], localNrm[i * 3 + 2]]);
          normals[i * 3] = n[0]; normals[i * 3 + 1] = n[1]; normals[i * 3 + 2] = n[2];
        }
      }
    }
    return { ...prim, positions, normals };
  });
  return { ...model, primitives, bounds: meshBounds(primitives), posed: true };
}

/** Evaluate one pose from channel values. Returns joints, IK reports and the posed model. */
export function evaluatePose(ctx, channels = {}, opts = {}) {
  const locals = localsFromChannels(ctx, channels);
  let { world, worldQuat } = recomputeFK(ctx, locals);
  const ik = {};
  for (const solver of ctx.rig.ik || []) {
    if (!solver || !solver.id) continue;
    const bones = solver.joints || solver.bones;
    if (!Array.isArray(bones) || bones.length !== 2 || !bones.every((b) => ctx.byId.has(b))) continue;
    const report = solveTwoBone(ctx, locals, world, worldQuat, solver, () => {
      ({ world, worldQuat } = recomputeFK(ctx, locals));
      return { world, worldQuat };
    });
    // applyWorldDelta returns recomputed maps; capture the latest after solving.
    const latest = recomputeFK(ctx, locals);
    world = latest.world; worldQuat = latest.worldQuat;
    ik[solver.id] = report;
  }
  for (const c of ctx.rig.constraints || []) {
    if (!c || c.type !== 'limit') continue;
    applyLimit(ctx, locals, c, () => {
      const latest = recomputeFK(ctx, locals);
      world = latest.world; worldQuat = latest.worldQuat;
      return latest;
    });
    const latest = recomputeFK(ctx, locals);
    world = latest.world; worldQuat = latest.worldQuat;
  }
  const joints = {};
  for (const id of ctx.order) {
    const l = locals[id];
    joints[id] = {
      id,
      parent: ctx.byId.get(id).parent ?? null,
      node: ctx.byId.get(id).node ?? null,
      t: l.t.map((v) => clean(v, 9)),
      r: l.r.map((v) => clean(v, 9)),
      s: l.s.map((v) => clean(v, 9)),
      localMatrix: l.localMatrix,
      worldMatrix: world[id],
      worldQuat: worldQuat[id],
      worldPos: worldPos(world, id).map((v) => clean(v, 9)),
    };
  }
  return { channels, locals, world, worldQuat, joints, ik, model: opts.mesh === false ? null : poseModel(ctx, world) };
}

/**
 * Evaluate a clip frame (or a rig's rest/bind pose when no clip is given). `opts.channels`
 * supplies raw channels directly; `opts.wrap: false` keeps loop clips from wrapping at `length`.
 */
export function evaluateFrame(model, rig, anim, clipRef, frame = 0, opts = {}) {
  const ctx = prepareRig3d(model, rig);
  let clip = null;
  if (anim && clipRef != null) clip = typeof clipRef === 'string' ? findClip(anim, clipRef) : clipRef;
  else if (anim && opts.firstClip !== false) clip = (anim.clips || [])[0] || null;
  if (typeof clipRef === 'string' && !clip) throw new Rig3dError('unknown-clip', `no clip "${clipRef}"`);
  const fps = clip?.fps ?? anim?.fps ?? 24;
  const channels = opts.channels ?? (clip ? sampleClip(clip, frame, { fps, wrap: opts.wrap }) : {});
  const pose = evaluatePose(ctx, channels);
  return { ...pose, ctx, clip, frame, fps };
}

/** Resolve channels from a clip frame without evaluating geometry (used by the editor inspector). */
export function channelsAtFrame(anim, clipRef, frame, opts = {}) {
  const clip = typeof clipRef === 'string' ? findClip(anim, clipRef) : (clipRef ?? (anim?.clips || [])[0] ?? null);
  if (!clip) return {};
  const fps = clip.fps ?? anim?.fps ?? 24;
  return sampleClip(clip, frame, { fps, wrap: opts.wrap });
}

/** Default channel value (neutral offset) for a joint channel. */
export function neutralChannel(prop) { return prop.startsWith('s') ? 1 : 0; }

/** Build a channel map from a pose overlay { jointId: { rx, ... } } (editor helper). */
export function channelMap(overlay = {}) {
  const out = {};
  for (const [id, vals] of Object.entries(overlay)) {
    for (const p of JOINT_PROPS) if (isNum(vals?.[p])) out[`joint:${id}.${p}`] = vals[p];
  }
  return out;
}

export { parseJointTarget, JOINT_PROPS };
