// Pose evaluation for 3D rigs: channels -> joint local TRS -> forward kinematics -> IK chains
// (analytic for two joints, iterative for longer chains) -> constraints (aim, limit, copy,
// transform) -> glTF skinning (JOINTS_0/WEIGHTS_0 + inverse bind matrices) and rigid node poses.
// Pure ESM, deterministic: the same mesh, rig, clip and frame always give the same vertices.
import {
  trsMatrix, mulMat4, transformPoint, normalMatrix, transformNormalPreserveLength, nodeLocalMatrix,
  invertMat4, identityMat4,
} from '../mesh/gltf.js';
import { meshBounds } from '../mesh/model.js';
import { parseRig3d, jointBind, Rig3dError } from './model.js';
import { sampleClip, findClip, parseJointTarget, parseTarget, applyDrivers, JOINT_PROPS } from './clips.js';
import {
  quatMul, quatConj, quatNormalize, quatFromUnitVectors, quatSlerp, quatRotate,
  quatFromEulerDeg, eulerDegFromQuat, dot3, sub3, len3, normalize3, dist3, cross3,
  add3, scale3, clean, DEG,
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

function quatFromAxisAngleDeg(axis, deg) {
  const half = (deg * Math.PI / 180) / 2, s = Math.sin(half);
  return quatNormalize([axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(half)]);
}

/** World-space axis-angle difference (degrees vector) that turns `from` into `to`. */
function quatErrorDeg(from, to) {
  let rel = quatMul(to, quatConj(from));
  if (rel[3] < 0) rel = [-rel[0], -rel[1], -rel[2], -rel[3]];
  const w = clamp(rel[3], -1, 1);
  const s = Math.sqrt(Math.max(0, 1 - w * w));
  if (s < 1e-9) return [0, 0, 0];
  const deg = 2 * Math.acos(w) * 180 / Math.PI;
  return [rel[0] / s * deg, rel[1] / s * deg, rel[2] / s * deg];
}

/** Fresh spring simulation state; pass the same object frame after frame. */
export function createPhysicsState() { return { joints: {}, fresh: true }; }

/**
 * Advance 3D joint springs by one frame. Each joint's world orientation chases the animated
 * target (parent world orientation * local target) with a damped angular spring, pushed by the
 * pivot's linear acceleration (inertia) and world gravity. Fixed substeps keep it deterministic.
 */
export function stepSprings(ctx, locals, worldIn, worldQuatIn, state, dt, recompute) {
  let world = worldIn, worldQuat = worldQuatIn;
  const springs = Array.isArray(ctx.rig.springs) ? ctx.rig.springs : [];
  if (!springs.length) return { world, worldQuat };
  if (!state || typeof state !== 'object') state = createPhysicsState();
  if (!state.joints) state.joints = {};
  const fresh = !!state.fresh;
  const substeps = 4;
  const h = (dt > 1e-9 ? dt : 1 / 24) / substeps;
  for (const sp of springs) {
    if (!sp || !sp.id) continue;
    const jointIds = sp.joints ?? sp.bones ?? [];
    if (!Array.isArray(jointIds) || !jointIds.length) continue;
    const k = sp.stiffness ?? 150, c = sp.damping ?? 10, g = sp.gravity ?? 0;
    const inert = sp.inertia ?? 1, mix = sp.mix ?? 1, limit = sp.limit ?? 80;
    if (!(mix > 0)) continue;
    for (const id of jointIds) {
      if (!ctx.byId.has(id) || !locals[id] || !world[id]) continue;
      const parentId = ctx.byId.get(id).parent;
      const parentQ = parentId && worldQuat[parentId] ? worldQuat[parentId] : identityQuat();
      const targetLocal = locals[id].r;
      const qT = quatNormalize(quatMul(parentQ, targetLocal));
      const pivot = worldPos(world, id);
      let st = state.joints[id];
      if (!st) st = state.joints[id] = { q: qT.slice(), omega: [0, 0, 0], pivot: pivot.slice(), vel: [0, 0, 0] };
      const safeDt = dt > 1e-9 ? dt : 1 / 24;
      const vel = [(pivot[0] - st.pivot[0]) / safeDt, (pivot[1] - st.pivot[1]) / safeDt, (pivot[2] - st.pivot[2]) / safeDt];
      const acc = fresh ? [0, 0, 0] : [(vel[0] - st.vel[0]) / safeDt, (vel[1] - st.vel[1]) / safeDt, (vel[2] - st.vel[2]) / safeDt];
      st.pivot = pivot.slice();
      st.vel = vel;
      if (fresh) { st.q = qT.slice(); st.omega = [0, 0, 0]; }
      const worldQ = worldQuat[id] || qT;
      const dir = quatRotate(worldQ, [0, 1, 0]);
      const len = Math.max(0.05, (ctx.byId.get(id).length ?? 0.2) * 0.5);
      const r = scale3(dir, len);
      const gVec = [0, -g, 0];
      for (let s = 0; s < substeps; s++) {
        const err = quatErrorDeg(st.q, qT);
        const alpha = [k * err[0] - c * st.omega[0], k * err[1] - c * st.omega[1], k * err[2] - c * st.omega[2]];
        if (inert && (acc[0] || acc[1] || acc[2])) {
          const cr = cross3(r, acc);
          const f = -inert / (len * len * DEG);
          alpha[0] += cr[0] * f; alpha[1] += cr[1] * f; alpha[2] += cr[2] * f;
        }
        if (g) {
          const cr = cross3(r, gVec);
          const f = 1 / (len * len * DEG);
          alpha[0] += cr[0] * f; alpha[1] += cr[1] * f; alpha[2] += cr[2] * f;
        }
        st.omega = [st.omega[0] + alpha[0] * h, st.omega[1] + alpha[1] * h, st.omega[2] + alpha[2] * h];
        const delta = scale3(st.omega, h);
        const mag = len3(delta);
        if (mag > 1e-12) st.q = quatNormalize(quatMul(quatFromAxisAngleDeg(scale3(delta, 1 / mag), mag), st.q));
        const lag = quatErrorDeg(st.q, qT);
        const lagMag = len3(lag);
        if (limit > 0 && lagMag > limit) {
          st.q = quatNormalize(quatMul(quatFromAxisAngleDeg(scale3(lag, 1 / lagMag), lagMag - limit), st.q));
          st.omega = st.omega.map((v) => v * 0.3);
        }
      }
      const localSim = quatNormalize(quatMul(quatConj(parentQ), st.q));
      locals[id].r = mix >= 1 ? localSim : quatSlerp(targetLocal, localSim, mix);
      const latest = recompute();
      world = latest.world; worldQuat = latest.worldQuat;
    }
  }
  state.fresh = false;
  return { world, worldQuat };
}

function resolveNodeToken(model, ref) {
  if (Number.isInteger(ref)) return ref;
  const s = String(ref ?? '');
  const nodes = model?.nodes || [];
  if (/^\d+$/.test(s)) { const i = Number(s); if (i >= 0 && i < nodes.length) return i; }
  const byName = nodes.findIndex((n) => n && n.name === s);
  return byName;
}

function resolveShapeWeights(ctx, channels) {
  const defs = Array.isArray(ctx.rig.shapes) ? ctx.rig.shapes : [];
  const weights = new Map();
  if (!defs.length) return [];
  for (const [target, v] of Object.entries(channels)) {
    if (typeof v !== 'number') continue;
    const t = parseTarget(target);
    if (!t || t.kind !== 'shape') continue;
    const nodeIndex = resolveNodeToken(ctx.model, t.node);
    const di = defs.findIndex((s) => s && s.name === t.name && (
      (nodeIndex >= 0 && resolveNodeToken(ctx.model, s.node) === nodeIndex) || String(s.node) === String(t.node)
    ));
    if (di >= 0) weights.set(di, (weights.get(di) || 0) + v);
  }
  return [...weights.entries()].map(([index, weight]) => ({ def: defs[index], weight }));
}

function nodeSubtree(ctx, root) {
  const out = new Set([root]);
  const nodes = ctx.model?.nodes || [];
  const rawNodes = ctx.model?.json?.nodes || [];
  const stack = [root];
  while (stack.length) {
    const i = stack.pop();
    const raw = rawNodes[i];
    const kids = raw?.children || nodes.filter((n) => n.parent === i).map((n) => n.index);
    for (const k of kids) {
      if (!out.has(k)) { out.add(k); stack.push(k); }
    }
  }
  return out;
}

function resolveSwitchState(ctx, channels) {
  const summary = {}, hidden = new Set();
  const sws = Array.isArray(ctx.rig.switches) ? ctx.rig.switches : [];
  if (!sws.length) return { summary, hidden };
  const raw = {};
  for (const [target, v] of Object.entries(channels)) {
    const t = parseTarget(target);
    if (t && t.kind === 'switch') raw[t.id] = v;
  }
  const nodes = ctx.model?.nodes || [];
  const rawNodes = ctx.model?.json?.nodes || [];
  for (const sw of sws) {
    if (!sw || !sw.id) continue;
    const nodeIndex = resolveNodeToken(ctx.model, sw.node);
    const variants = {};
    if (sw.variants && typeof sw.variants === 'object' && !Array.isArray(sw.variants)) {
      for (const [name, ref] of Object.entries(sw.variants)) {
        const vi = resolveNodeToken(ctx.model, ref);
        if (vi >= 0) variants[name] = vi;
      }
    } else if (nodeIndex >= 0) {
      const rawKids = rawNodes[nodeIndex]?.children;
      const childIdxs = Array.isArray(rawKids) ? rawKids : nodes.filter((n) => n.parent === nodeIndex).map((n) => n.index);
      childIdxs.forEach((ci, idx) => {
        const name = nodes[ci]?.name || rawNodes[ci]?.name || `variant_${idx}`;
        variants[name] = ci;
      });
    }
    const names = Object.keys(variants);
    if (!names.length) continue;
    let active;
    if (raw[sw.id] !== undefined) active = raw[sw.id];
    else {
      for (const [k, v] of Object.entries(raw)) {
        if (k === String(sw.node) || (nodeIndex >= 0 && nodes[nodeIndex]?.name === k)) { active = v; break; }
      }
    }
    if (active === undefined) active = sw.active ?? names[0];
    if (typeof active === 'number' && names[active] !== undefined) active = names[active];
    const activeName = String(active);
    if (!names.includes(activeName)) {
      const fallback = typeof sw.active === 'string' && names.includes(sw.active) ? sw.active : names[0];
      summary[sw.id] = fallback;
      for (const [name, vi] of Object.entries(variants)) if (name !== fallback) for (const h of nodeSubtree(ctx, vi)) hidden.add(h);
      continue;
    }
    summary[sw.id] = activeName;
    for (const [name, vi] of Object.entries(variants)) if (name !== activeName) for (const h of nodeSubtree(ctx, vi)) hidden.add(h);
  }
  return { summary, hidden };
}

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

function targetVector(pose, target) {
  if (typeof target === 'string') return pose.world[target] ? worldPos(pose.world, target) : null;
  if (Array.isArray(target) && target.length === 3) return target;
  return null;
}

function worldBendHint(ctx, pose, ik, rootPos) {
  const raw = ik.bend ?? ik.pole;
  if (Array.isArray(raw) && raw.length === 3) return raw;
  if (typeof raw === 'string') {
    const p = pose.world[raw] ? worldPos(pose.world, raw) : null;
    if (p) return sub3(p, rootPos);
  }
  return [0, 0, 1];
}

function offsetQuat(offset) {
  if (isNum(offset)) return quatFromEulerDeg([0, 0, offset]);
  if (Array.isArray(offset) && offset.length === 3 && offset.every(isNum)) return quatFromEulerDeg(offset);
  if (Array.isArray(offset) && offset.length === 4 && offset.every(isNum)) return quatNormalize(offset);
  return null;
}

/** Rotate a joint by a world-space delta quaternion, optionally blended with `mix`. */
function applyWorldDelta(ctx, locals, pose, jointId, delta, mix, recompute) {
  const j = ctx.byId.get(jointId);
  const parentQ = j.parent ? pose.worldQuat[j.parent] : identityQuat();
  // worldQ = parentQ * localQ, so local' = parentQ^-1 * delta * parentQ * localQ.
  const targetLocal = quatNormalize(quatMul(quatMul(quatMul(quatConj(parentQ), delta), parentQ), locals[jointId].r));
  const next = mix < 1 ? quatSlerp(locals[jointId].r, targetLocal, mix) : targetLocal;
  locals[jointId].r = quatNormalize(next);
  return recompute();
}

function solveTwoBone(ctx, locals, pose, ik, recompute) {
  const bones = ik.joints || ik.bones;
  const [A, B] = bones;
  const mix = ik.mix ?? 1;
  const target = targetVector(pose, ik.target);
  if (!target) return { reached: false, distance: Infinity, reach: 0 };
  const world = pose.world;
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
  // Bend hint: a world direction or pole joint, projected perpendicular to the base direction.
  const hint = worldBendHint(ctx, pose, ik, pA);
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
    applyWorldDelta(ctx, locals, pose, A, deltaA, mix, recompute);
    pA = worldPos(pose.world, A); pB = worldPos(pose.world, B); pT = tipPoint(ctx, pose.world, ik);
  }
  const curDirB = normalize3(sub3(pT, pB));
  const wantDirB = normalize3(sub3(targetPoint, pB));
  if (len3(curDirB) > 0.5 && len3(wantDirB) > 0.5 && mix > 0) {
    const deltaB = quatFromUnitVectors(curDirB, wantDirB);
    applyWorldDelta(ctx, locals, pose, B, deltaB, mix, recompute);
  }
  const finalTip = tipPoint(ctx, pose.world, ik);
  return { reached, distance: clean(rawDist, 6), reach: clean(reach, 6), tip: finalTip.map((v) => clean(v, 6)), target: target.map((v) => clean(v, 6)) };
}

function rotationLimitMap(rig) {
  const map = new Map();
  for (const c of rig.constraints || []) {
    if (!c || c.type !== 'limit' || (c.mix ?? 1) < 1) continue;
    if (c.channel !== 'rx' && c.channel !== 'ry' && c.channel !== 'rz') continue;
    const id = c.joint ?? c.bone;
    if (!map.has(id)) map.set(id, []);
    map.get(id).push({ axis: c.channel === 'rx' ? 0 : c.channel === 'ry' ? 1 : 2, min: c.min, max: c.max });
  }
  return map;
}

function clampRotationLimits(l, limits) {
  if (!limits || !limits.length) return;
  const e = eulerDegFromQuat(l.r);
  let changed = false;
  for (const lim of limits) {
    const next = clamp(e[lim.axis], lim.min, lim.max);
    if (Math.abs(next - e[lim.axis]) > 1e-12) { e[lim.axis] = next; changed = true; }
  }
  if (changed) l.r = quatNormalize(quatFromEulerDeg(e));
}

/** Iterative FABRIK-style chain IK with bend hint steering and hard limit constraints. */
function solveChain(ctx, locals, pose, ik, recompute) {
  const bones = ik.joints || ik.bones;
  const mix = ik.mix ?? 1;
  const target = targetVector(pose, ik.target);
  if (!target) return { reached: false, distance: Infinity, reach: 0 };
  const points = bones.map((id) => worldPos(pose.world, id));
  const tipNow = tipPoint(ctx, pose.world, ik);
  points.push(tipNow);
  const lens = [];
  for (let i = 0; i < points.length - 1; i++) lens.push(dist3(points[i], points[i + 1]));
  const total = lens.reduce((s, x) => s + x, 0);
  const root = points[0].slice();
  const rawDist = dist3(target, root);
  const maxLen = Math.max(...lens);
  const minReach = Math.max(0, 2 * maxLen - total);
  const tol = Math.max(1e-6, total * 1e-5);
  const geomReach = total > 1e-9 && rawDist <= total + tol * 100 && rawDist >= minReach - tol * 100;
  if (!(total > 1e-9)) return { reached: false, distance: clean(rawDist, 6), reach: 0 };
  const cleanTip = (p) => p.map((v) => clean(v, 6));
  if (!(mix > 0)) {
    return {
      reached: geomReach && dist3(tipNow, target) <= tol, distance: clean(rawDist, 6), reach: clean(total, 6),
      tip: cleanTip(tipNow), target: cleanTip(target),
    };
  }
  if (geomReach && dist3(tipNow, target) <= tol) {
    return {
      reached: true, distance: clean(rawDist, 6), reach: clean(total, 6),
      tip: cleanTip(tipNow), target: cleanTip(target),
    };
  }

  let P = points.map((p) => p.slice());
  const rootToTarget = sub3(target, root);
  const baseDir = len3(rootToTarget) > 1e-9 ? normalize3(rootToTarget) : normalize3(sub3(points[1], points[0]));
  const hint = worldBendHint(ctx, pose, ik, root);
  let hintPerp = sub3(hint, scale3(baseDir, dot3(hint, baseDir)));
  if (len3(hintPerp) < 1e-6) {
    const seg = normalize3(sub3(points[1], points[0]));
    hintPerp = sub3(seg, scale3(baseDir, dot3(seg, baseDir)));
  }
  if (len3(hintPerp) < 1e-6) {
    hintPerp = Math.abs(baseDir[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    hintPerp = sub3(hintPerp, scale3(baseDir, dot3(hintPerp, baseDir)));
  }
  hintPerp = normalize3(hintPerp);
  for (let i = 1; i < P.length - 1; i++) {
    const w = Math.sin((Math.PI * i) / (P.length - 1));
    P[i] = add3(P[i], scale3(hintPerp, total * 0.05 * w));
  }

  const limits = rotationLimitMap(ctx.rig);
  const maxOuter = 32, innerIters = 64;
  let finalTip = tipNow;
  let finalErr = dist3(tipNow, target);
  let prevErr = Infinity;
  for (let outer = 0; outer < maxOuter; outer++) {
    if (dist3(root, target) >= total) {
      const u = normalize3(sub3(target, root));
      P[0] = root.slice();
      for (let i = 1; i < P.length; i++) P[i] = add3(P[i - 1], scale3(u, lens[i - 1]));
    } else {
      for (let it = 0; it < innerIters; it++) {
        P[P.length - 1] = target.slice();
        for (let i = P.length - 2; i >= 0; i--) {
          const d = sub3(P[i], P[i + 1]);
          const len = len3(d);
          const dir = len > 1e-12 ? scale3(d, 1 / len) : [0, 1, 0];
          P[i] = add3(P[i + 1], scale3(dir, lens[i]));
        }
        P[0] = root.slice();
        for (let i = 1; i < P.length; i++) {
          const d = sub3(P[i], P[i - 1]);
          const len = len3(d);
          const dir = len > 1e-12 ? scale3(d, 1 / len) : [0, 1, 0];
          P[i] = add3(P[i - 1], scale3(dir, lens[i - 1]));
        }
        if (dist3(P[P.length - 1], target) <= tol) break;
      }
    }
    for (let i = 0; i < bones.length; i++) {
      const id = bones[i];
      const h = worldPos(pose.world, id);
      const curEnd = i === bones.length - 1 ? tipPoint(ctx, pose.world, ik) : worldPos(pose.world, bones[i + 1]);
      const wantDir = normalize3(sub3(P[i + 1], P[i]));
      const curDir = normalize3(sub3(curEnd, h));
      if (len3(wantDir) > 0.5 && len3(curDir) > 0.5) {
        const delta = quatFromUnitVectors(curDir, wantDir);
        const j = ctx.byId.get(id);
        const parentQ = j.parent ? pose.worldQuat[j.parent] : identityQuat();
        const targetLocal = quatNormalize(quatMul(quatMul(quatMul(quatConj(parentQ), delta), parentQ), locals[id].r));
        const next = mix < 1 ? quatSlerp(locals[id].r, targetLocal, mix) : targetLocal;
        locals[id].r = quatNormalize(next);
      }
      if (mix >= 1) clampRotationLimits(locals[id], limits.get(id));
      recompute();
    }
    finalTip = tipPoint(ctx, pose.world, ik);
    finalErr = dist3(finalTip, target);
    if (finalErr <= tol) break;
    if (mix < 1) break;
    if (finalErr > prevErr - 1e-7 && outer > 4) break;
    prevErr = finalErr;
    P = bones.map((id) => worldPos(pose.world, id));
    P.push(finalTip);
  }
  return {
    reached: geomReach && finalErr <= Math.max(tol * 4, total * 0.01),
    distance: clean(rawDist, 6), reach: clean(total, 6), error: clean(finalErr, 6),
    tip: cleanTip(finalTip), target: cleanTip(target),
  };
}

function applyLimit(ctx, locals, pose, c, recompute) {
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
    e[i] = lim(e[i]);
    const clamped = quatNormalize(quatFromEulerDeg(e));
    l.r = mix < 1 ? quatSlerp(l.r, clamped, mix) : clamped;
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
  recompute();
}

function applyAim(ctx, locals, pose, c, recompute) {
  const id = c.joint ?? c.bone;
  const l = locals[id];
  if (!l) return;
  const mix = c.mix ?? 1;
  if (!(mix > 0)) return;
  const target = targetVector(pose, c.target);
  if (!target) return;
  const h = worldPos(pose.world, id);
  const dir = normalize3(sub3(target, h));
  if (len3(dir) < 1e-9) return;
  const worldQ = pose.worldQuat[id];
  const curAxis = quatRotate(worldQ, [0, 1, 0]);
  const align = quatFromUnitVectors(curAxis, dir);
  let desiredWorld = quatMul(align, worldQ);
  const offQ = offsetQuat(c.offset);
  if (offQ) desiredWorld = quatMul(offQ, desiredWorld);
  const j = ctx.byId.get(id);
  const parentQ = j.parent ? pose.worldQuat[j.parent] : identityQuat();
  const desiredLocal = quatNormalize(quatMul(quatConj(parentQ), desiredWorld));
  l.r = quatNormalize(mix < 1 ? quatSlerp(l.r, desiredLocal, mix) : desiredLocal);
  recompute();
}

function applyCopy(ctx, locals, pose, c, recompute) {
  const id = c.joint ?? c.bone;
  const l = locals[id];
  if (!l) return;
  const src = c.target;
  if (typeof src !== 'string' || !pose.world[src]) return;
  const mix = c.mix ?? 1;
  if (!(mix > 0)) return;
  const srcWorldQ = pose.worldQuat[src];
  const srcWorldPos = worldPos(pose.world, src);
  if (c.rotation !== false) {
    const offQ = offsetQuat(c.offset);
    const desiredWorld = offQ ? quatMul(offQ, srcWorldQ) : srcWorldQ;
    const j = ctx.byId.get(id);
    const parentQ = j.parent ? pose.worldQuat[j.parent] : identityQuat();
    const desiredLocal = quatNormalize(quatMul(quatConj(parentQ), desiredWorld));
    l.r = quatNormalize(mix < 1 ? quatSlerp(l.r, desiredLocal, mix) : desiredLocal);
    recompute();
  }
  if (c.position) {
    const j = ctx.byId.get(id);
    const parentM = j.parent ? pose.world[j.parent] : identityMat4();
    const localP = transformPoint(invertMat4(parentM), srcWorldPos);
    l.t = l.t.slice();
    for (let i = 0; i < 3; i++) l.t[i] += (localP[i] - l.t[i]) * mix;
    recompute();
  }
}

function localChannelOffset(ctx, locals, id, ch) {
  const l = locals[id], b = ctx.bind[id];
  const idx = ch[1] === 'x' ? 0 : ch[1] === 'y' ? 1 : 2;
  if (ch[0] === 'r') return eulerDegFromQuat(l.r)[idx] - eulerDegFromQuat(b.r)[idx];
  if (ch[0] === 't') return l.t[idx] - b.t[idx];
  if (ch[0] === 's') {
    const base = Math.abs(b.s[idx]) > 1e-12 ? b.s[idx] : 1;
    return l.s[idx] / base - 1;
  }
  return null;
}

function applyTransform(ctx, locals, pose, c, recompute) {
  const dstId = c.joint ?? c.bone;
  const srcId = c.source ?? c.target;
  const dst = locals[dstId], src = locals[srcId];
  if (!dst || !src) return;
  const mix = c.mix ?? 1;
  if (!(mix > 0)) return;
  const from = c.from || 'rx';
  const to = c.to || 'rx';
  const srcVal = localChannelOffset(ctx, locals, srcId, from);
  if (srcVal == null) return;
  const amount = (srcVal * (c.factor ?? 1) + (c.offset ?? 0)) * mix;
  const idx = to[1] === 'x' ? 0 : to[1] === 'y' ? 1 : 2;
  if (to[0] === 'r') {
    const e = eulerDegFromQuat(dst.r);
    e[idx] += amount;
    dst.r = quatNormalize(quatFromEulerDeg(e));
  } else if (to[0] === 't') {
    dst.t = dst.t.slice();
    dst.t[idx] += amount;
  } else if (to[0] === 's') {
    dst.s = dst.s.slice();
    dst.s[idx] *= 1 + amount;
  }
  recompute();
}

/** Pose the model's primitives from prepared joint locals and world matrices. */
export function poseModel(ctx, world, poseOpts = {}) {
  const model = ctx.model;
  const nodes = model.nodes || [];
  const rawNodes = model.json?.nodes || [];
  const hiddenNodes = poseOpts.hiddenNodes || new Set();
  const activeShapes = poseOpts.shapeWeights || [];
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

  const deltaByNode = new Map();
  for (const { def, weight } of activeShapes) {
    if (!def || !weight) continue;
    const nodeIndex = resolveNodeToken(model, def.node);
    if (nodeIndex < 0) continue;
    let map = deltaByNode.get(nodeIndex);
    if (!map) { map = new Map(); deltaByNode.set(nodeIndex, map); }
    for (const d of def.deltas || []) {
      if (!Array.isArray(d) || d.length < 4 || !Number.isInteger(d[0]) || d[0] < 0) continue;
      const cur = map.get(d[0]) || [0, 0, 0];
      cur[0] += d[1] * weight; cur[1] += d[2] * weight; cur[2] += d[3] * weight;
      map.set(d[0], cur);
    }
  }
  const nodeVertexCursor = new Map();
  const primOffsets = (model.primitives || []).map((prim) => {
    const offset = nodeVertexCursor.get(prim.nodeIndex) || 0;
    const count = Math.floor((prim.localPositions || prim.positions || []).length / 3);
    nodeVertexCursor.set(prim.nodeIndex, offset + count);
    return { offset, count };
  });
  const rawPrims = model.primitives || [];
  const primitives = [];
  for (let pi = 0; pi < rawPrims.length; pi++) {
    const prim = rawPrims[pi];
    if (hiddenNodes.has(prim.nodeIndex)) continue;
    const localBase = prim.localPositions || prim.positions;
    const localNrm = prim.localNormals || prim.normals || null;
    const count = Math.floor(localBase.length / 3);
    let localPos = localBase;
    const deltaMap = deltaByNode.get(prim.nodeIndex);
    if (deltaMap && deltaMap.size) {
      const { offset: vbase } = primOffsets[pi];
      let touched = false;
      for (const vi of deltaMap.keys()) if (vi >= vbase && vi < vbase + count) { touched = true; break; }
      if (touched) {
        localPos = new Float64Array(localBase);
        for (const [vi, d] of deltaMap) {
          if (vi < vbase || vi >= vbase + count) continue;
          const k = (vi - vbase) * 3;
          localPos[k] += d[0]; localPos[k + 1] += d[1]; localPos[k + 2] += d[2];
        }
      }
    }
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
    primitives.push({ ...prim, positions, normals });
  }
  return { ...model, primitives, bounds: meshBounds(primitives), posed: true };
}

/** Evaluate one pose from channel values. Returns joints, IK reports and the posed model. */
export function evaluatePose(ctx, channelsIn = {}, opts = {}) {
  const { channels, params } = applyDrivers(ctx.rig, channelsIn || {});
  const locals = localsFromChannels(ctx, channels);
  const pose = { world: null, worldQuat: null };
  const recompute = () => {
    const latest = recomputeFK(ctx, locals);
    pose.world = latest.world;
    pose.worldQuat = latest.worldQuat;
    return latest;
  };
  recompute();
  const ik = {};
  for (const solver of ctx.rig.ik || []) {
    if (!solver || !solver.id) continue;
    const bones = solver.joints || solver.bones;
    if (!Array.isArray(bones) || bones.length < 2 || !bones.every((b) => ctx.byId.has(b))) continue;
    let connected = true;
    for (let i = 1; i < bones.length; i++) {
      if (ctx.byId.get(bones[i]).parent !== bones[i - 1]) { connected = false; break; }
    }
    if (!connected) continue;
    ik[solver.id] = bones.length === 2
      ? solveTwoBone(ctx, locals, pose, solver, recompute)
      : solveChain(ctx, locals, pose, solver, recompute);
    recompute();
  }
  for (const c of ctx.rig.constraints || []) {
    if (!c || !c.type) continue;
    if (c.type === 'limit') applyLimit(ctx, locals, pose, c, recompute);
    else if (c.type === 'aim') applyAim(ctx, locals, pose, c, recompute);
    else if (c.type === 'copy') applyCopy(ctx, locals, pose, c, recompute);
    else if (c.type === 'transform') applyTransform(ctx, locals, pose, c, recompute);
    recompute();
  }
  let { world, worldQuat } = pose;
  if (Array.isArray(ctx.rig.springs) && ctx.rig.springs.length) {
    const physics = opts.physics || createPhysicsState();
    const dt = opts.dt ?? 1 / (opts.fps ?? 24);
    const latest = stepSprings(ctx, locals, world, worldQuat, physics, dt, () => recompute());
    world = latest.world;
    worldQuat = latest.worldQuat;
  }
  const shapeList = resolveShapeWeights(ctx, channels);
  const { summary: switches, hidden } = resolveSwitchState(ctx, channels);
  const shapes = {};
  for (const { def, weight } of shapeList) shapes[`${resolveNodeToken(ctx.model, def.node)}.${def.name}`] = clean(weight, 9);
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
  return {
    channels, locals, world, worldQuat, joints, ik, params, shapes, switches,
    model: opts.mesh === false ? null : poseModel(ctx, world, { hiddenNodes: hidden, shapeWeights: shapeList }),
  };
}

/**
 * Evaluate one clip frame on an already-prepared rig, sampling its channels with the shared loop
 * and step semantics and evaluating FK, IK, constraints and springs through `evaluatePose`.
 * Pass `opts.physics` to carry a spring state across frames; without it a spring steps from
 * fresh for this frame. Returns local joint TRS without skinning the mesh unless `opts.mesh` is set.
 */
export function evaluateClipPose(ctx, clip, frame, opts = {}) {
  const fps = opts.fps ?? clip?.fps ?? 24;
  const channels = opts.channels ?? sampleClip(clip, frame, { fps, wrap: opts.wrap });
  return evaluatePose(ctx, channels, { ...opts, fps, mesh: opts.mesh ?? false });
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
  const hasSprings = Array.isArray(ctx.rig.springs) && ctx.rig.springs.length > 0;
  if (!hasSprings) {
    const channels = opts.channels ?? (clip ? sampleClip(clip, frame, { fps, wrap: opts.wrap }) : {});
    const pose = evaluatePose(ctx, channels, { ...opts, fps });
    return { ...pose, ctx, clip, frame, fps };
  }
  // Springs depend on the path from the resting pose, so a random-access frame is simulated
  // sequentially (with loop pre-roll) unless a caller passes a persistent physics state.
  const physics = opts.physics || createPhysicsState();
  let channels = opts.channels;
  let pose;
  if (opts.channels || opts.physics || !clip) {
    channels ??= clip ? sampleClip(clip, frame, { fps, wrap: opts.wrap }) : {};
    pose = evaluatePose(ctx, channels, { ...opts, physics, fps, dt: 1 / fps });
  } else {
    const pre = opts.preroll ?? (clip.loop ? Math.ceil(clip.length || 0) : 0);
    for (let f = -pre; f <= frame; f++) {
      channels = sampleClip(clip, f, { fps, wrap: opts.wrap });
      pose = evaluatePose(ctx, channels, { ...opts, physics, fps, dt: 1 / fps });
    }
    if (!pose) {
      channels = sampleClip(clip, frame, { fps, wrap: opts.wrap });
      pose = evaluatePose(ctx, channels, { ...opts, physics, fps, dt: 1 / fps });
    }
  }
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

export { parseTarget, parseJointTarget, JOINT_PROPS };
