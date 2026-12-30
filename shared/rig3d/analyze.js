// Structured checks for 3D rigs, skin weights and clips: skeleton validity, weight sums,
// unweighted vertices, loop seams (pose and velocity), pops, root motion and foot contacts.
import { prepareRig3d, evaluatePose } from './evaluate.js';
import { validateRig3d, roleChain } from './model.js';
import { validateAnim3d, findClip, sampleClip } from './clips.js';
import { quatAngleDeg, quatMul, quatConj, dist3, sub3, len3, clean } from './math.js';

const R = (v, d = 3) => clean(v, d);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

function corr(a, b) {
  const n = Math.min(a.length, b.length);
  if (n < 3) return 0;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma, y = b[i] - mb;
    sab += x * y; saa += x * x; sbb += y * y;
  }
  return saa < 1e-6 || sbb < 1e-6 ? 0 : sab / Math.sqrt(saa * sbb);
}

/** Rotation vector (axis * angle, degrees) from quaternion a to q relative to a. */
function rotationDeltaVec(a, q) {
  let d = quatMul(q, quatConj(a));
  if (d[3] < 0) d = [-d[0], -d[1], -d[2], -d[3]];
  const w = Math.max(-1, Math.min(1, d[3]));
  const angle = 2 * Math.acos(w) * 180 / Math.PI;
  const s = Math.sqrt(Math.max(0, 1 - w * w));
  if (s < 1e-9 || angle < 1e-9) return [0, 0, 0];
  const k = angle / s;
  return [d[0] * k, d[1] * k, d[2] * k];
}

/** Skeleton + skin weight checks that need no clip. */
export function checkRig3d(model, rig) {
  const validation = validateRig3d(rig, { model });
  const errors = [...validation.errors];
  const warnings = [...validation.warnings];
  const weights = { skinnedPrimitives: 0, vertices: 0, unweighted: 0, badSums: 0 };

  for (const prim of model?.primitives || []) {
    if (!prim.skinned || !prim.skin) continue;
    weights.skinnedPrimitives++;
    const count = Math.floor(prim.localPositions.length / 3);
    weights.vertices += count;
    const infl = prim.skin.influenceCount;
    let unweighted = 0, badSums = 0;
    for (let i = 0; i < count; i++) {
      let sum = 0;
      for (let k = 0; k < infl; k++) sum += prim.skin.vertexWeights[i * infl + k] || 0;
      if (sum <= 1e-9) unweighted++;
      else if (Math.abs(sum - 1) > 0.02) badSums++;
    }
    weights.unweighted += unweighted;
    weights.badSums += badSums;
  }
  if (weights.unweighted > 0) {
    warnings.push({ code: 'unweighted-vertex', level: 'warn', message: `${weights.unweighted} vertices have no skin weights and stay at the mesh origin`, count: weights.unweighted });
  }
  if (weights.badSums > 0) {
    warnings.push({ code: 'weight-sum', level: 'warn', message: `${weights.badSums} vertices have skin weights that do not sum to 1`, count: weights.badSums });
  }
  if (weights.skinnedPrimitives === 0 && (rig?.skeleton?.joints || []).length > 0) {
    warnings.push({ code: 'no-skin', level: 'info', message: 'no skinned primitives: joints only move attached nodes, not the mesh vertices' });
  }
  return { ok: errors.length === 0, errors, warnings, weights };
}

/** Compare two poses for the loop seam: max pose delta and velocity delta across joints. */
function seamBetween(poses) {
  const a = poses[0], b = poses[poses.length - 1];
  if (poses.length < 2) return { poseDeg: 0, poseDist: 0, velocityDeg: 0, velocityDist: 0 };
  const ids = Object.keys(a.joints);
  let poseDeg = 0, poseDist = 0, velocityDeg = 0, velocityDist = 0;
  const prev = poses[poses.length - 2];
  for (const id of ids) {
    const ja = a.joints[id], jb = b.joints[id], jp = prev.joints[id];
    const j1 = poses[1].joints[id];
    poseDeg = Math.max(poseDeg, quatAngleDeg(ja.worldQuat, jb.worldQuat));
    poseDist = Math.max(poseDist, dist3(ja.worldPos, jb.worldPos));
    // Velocity is compared on local channels so orbiting children do not show chord curvature.
    const d0 = quatMul(j1.r, quatConj(ja.r));
    const dN = quatMul(jb.r, quatConj(jp.r));
    velocityDeg = Math.max(velocityDeg, quatAngleDeg(d0, dN));
    const v0 = sub3(j1.t, ja.t);
    const vN = sub3(jb.t, jp.t);
    velocityDist = Math.max(velocityDist, len3(sub3(v0, vN)));
  }
  return {
    poseDeg: R(poseDeg, 2), poseDist: R(poseDist, 4),
    velocityDeg: R(velocityDeg, 2), velocityDist: R(velocityDist, 4),
  };
}

/**
 * Analyse one clip of an anim3d document against a rig and mesh.
 * opts.ground overrides the automatic ground height (world Y) for foot-contact checks.
 */
export function analyzeClip3d(model, rig, anim, clipRef, opts = {}) {
  const ctx = prepareRig3d(model, rig);
  const clip = typeof clipRef === 'string' ? findClip(anim, clipRef) : clipRef;
  if (!clip) throw new Error(`no clip "${clipRef}"`);
  const fps = clip.fps ?? anim?.fps ?? 24;
  const n = Math.max(1, Math.round(clip.length));
  const poses = [];
  for (let f = 0; f <= n; f++) {
    const channels = sampleClip(clip, f, { fps, wrap: false });
    poses.push(evaluatePose(ctx, channels, { mesh: false }));
  }
  const bounds = model?.bounds;
  const maxDim = bounds && bounds.size ? Math.max(...bounds.size) : 1;
  const warnings = [];
  const warn = (code, message, extra = {}) => warnings.push({ code, level: 'warn', message, ...extra });

  // IK reach: count frames each solver could not reach its target.
  const ikStats = {};
  const ikMiss = {};
  for (let f = 0; f <= n; f++) {
    for (const [id, r] of Object.entries(poses[f].ik || {})) {
      if (!r) continue;
      const s = ikStats[id] || (ikStats[id] = { id, frames: n + 1, reached: 0, missed: 0, reach: 0, maxDistance: 0 });
      if (r.reached) s.reached++;
      else { s.missed++; ikMiss[id] = (ikMiss[id] || 0) + 1; }
      if (isNum(r.reach)) s.reach = Math.max(s.reach, r.reach);
      if (isNum(r.distance)) s.maxDistance = Math.max(s.maxDistance, r.distance);
    }
  }
  for (const [id, count] of Object.entries(ikMiss)) {
    const s = ikStats[id];
    warn('ik-reach', `IK "${id}" cannot reach its target on ${count} frame(s): the limb is fully stretched (pops at the knee/elbow)`, { joint: id, count, reach: R(s.reach, 4) });
  }

  // pops: one-frame angular spikes in local joint rotation
  const bones = {};
  let totalPops = 0;
  for (const id of ctx.order) {
    const vel = [];
    for (let f = 1; f <= n; f++) vel.push(quatAngleDeg(poses[f - 1].joints[id].r, poses[f].joints[id].r));
    const peak = Math.max(0, ...vel);
    const travel = vel.reduce((s, x) => s + x, 0);
    let pops = 0;
    for (let i = 1; i < vel.length - 1; i++) {
      if (vel[i] > 25 && vel[i] > 4 * (vel[i - 1] + vel[i + 1] + 1)) pops++;
    }
    totalPops += pops;
    if (travel > 0.5) bones[id] = { travelDeg: R(travel, 1), peakDegPerFrame: R(peak, 1), pops };
    if (pops) warn('pop', `joint "${id}" jumps on ${pops} frame(s) (a one-frame spike); smooth the keys`, { joint: id, count: pops });
  }

  // root motion
  const roleRoot = rig?.skeleton?.roles?.root;
  const rootId = typeof roleRoot === 'string' ? roleRoot : ctx.order[0] || null;
  let rootMotion = null;
  if (rootId && poses[0].joints[rootId]) {
    const p0 = poses[0].joints[rootId].worldPos;
    const pn = poses[n].joints[rootId].worldPos;
    const delta = sub3(pn, p0);
    let perFrameMax = 0;
    for (let f = 1; f <= n; f++) perFrameMax = Math.max(perFrameMax, dist3(poses[f].joints[rootId].worldPos, poses[f - 1].joints[rootId].worldPos));
    rootMotion = {
      joint: rootId,
      start: p0.map((v) => R(v, 4)),
      end: pn.map((v) => R(v, 4)),
      delta: delta.map((v) => R(v, 4)),
      distance: R(len3(delta), 4),
      perFrameMax: R(perFrameMax, 4),
    };
    if (clip.loop && rootMotion.distance > Math.max(maxDim * 0.01, 1e-4)) {
      warn('root-drift', `root joint "${rootId}" moves ${rootMotion.distance} over a looping clip`, { joint: rootId });
    }
  }

  // foot contacts for leg roles
  const contacts = {};
  if (Object.keys(bones).length >= 0) {
    const legTips = {};
    for (const side of ['l', 'r']) {
      const chain = roleChain(rig, 'leg_' + side);
      if (!chain.length) continue;
      const tip = chain[chain.length - 1];
      if (!ctx.byId.has(tip)) continue;
      legTips[side] = tip;
    }
    let autoGround = opts.ground;
    if (!isNum(autoGround) && Object.keys(legTips).length) {
      let minY = Infinity;
      for (const tip of Object.values(legTips)) for (let f = 0; f <= n; f++) minY = Math.min(minY, poses[f].joints[tip].worldPos[1]);
      if (Number.isFinite(minY)) autoGround = minY;
    }
    const ground = isNum(opts.ground) ? opts.ground : autoGround;
    if (isNum(ground)) {
      const tol = Math.max(maxDim * 0.015, 1e-3);
      for (const [side, tip] of Object.entries(legTips)) {
        let planted = 0, pairs = 0, slide = 0, below = 0;
        for (let f = 0; f <= n; f++) {
          const p = poses[f].joints[tip].worldPos;
          if (Math.abs(p[1] - ground) <= tol) planted++;
          if (p[1] < ground) below = Math.max(below, ground - p[1]);
          if (f > 0) {
            const q = poses[f - 1].joints[tip].worldPos;
            if (Math.abs(p[1] - ground) <= tol && Math.abs(q[1] - ground) <= tol) {
              pairs++;
              slide += Math.hypot(p[0] - q[0], p[2] - q[2]);
            }
          }
        }
        const slidePerFrame = pairs ? slide / pairs : 0;
        contacts[tip] = {
          side, tip, ground: R(ground, 4), plantedFrames: planted,
          slidePerFrame: R(slidePerFrame, 4), maxBelowGround: R(below, 4),
        };
        if (slidePerFrame > Math.max(maxDim * 0.02, 1e-3)) {
          warn('foot-slide', `"${tip}" slides ${R(slidePerFrame, 3)} per frame while planted near ground ${R(ground, 3)}`, { joint: tip });
        }
      }
    }
  }

  // twinning: left and right limbs moving in lockstep (or exact mirror) instead of naturally offset
  const twinning = {};
  for (const [a, b] of [['arm_l', 'arm_r'], ['leg_l', 'leg_r']]) {
    const chainA = roleChain(rig, a), chainB = roleChain(rig, b);
    const A = chainA[0], B = chainB[0];
    if (!A || !B || !ctx.byId.has(A) || !ctx.byId.has(B)) continue;
    const va = [], vb = [];
    for (let f = 0; f <= n; f++) {
      va.push(rotationDeltaVec(poses[0].joints[A].r, poses[f].joints[A].r));
      vb.push(rotationDeltaVec(poses[0].joints[B].r, poses[f].joints[B].r));
    }
    // Correlate the rotation axis with the largest swing on either side.
    let axis = 0, best = -1;
    for (let c = 0; c < 3; c++) {
      let ext = 0;
      for (let f = 0; f <= n; f++) ext = Math.max(ext, Math.abs(va[f][c]), Math.abs(vb[f][c]));
      if (ext > best) { best = ext; axis = c; }
    }
    const da = va.map((v) => v[axis]);
    const db = vb.map((v) => v[axis]);
    const r = corr(da, db);
    const mirror = corr(da, db.map((x) => -x));
    twinning[a.split('_')[0]] = { correlation: R(r, 2), mirrored: R(mirror, 2) };
    // limbs that only follow the body (IK legs whose feet are not keyed) bend together by nature: not twinning
    const keyed = (limb) => {
      const bonesOf = new Set(limb || []);
      for (const ik of rig.ik || []) {
        const solverJoints = ik.joints || ik.bones || [];
        if (solverJoints.some((x) => bonesOf.has(x)) && typeof ik.target === 'string') bonesOf.add(ik.target);
      }
      return (clip.tracks || []).some((tr) => [...bonesOf].some((x) => String(tr.target || '').startsWith(`joint:${x}.`)));
    };
    const moving = keyed(chainA) && keyed(chainB)
      && Math.max(...da.map(Math.abs)) > 3 && Math.max(...db.map(Math.abs)) > 3;
    if (moving && (r > 0.95 || mirror > 0.95)) {
      warn('twinning', `${a.split('_')[0]}s move in exact sync (r=${R(Math.max(r, mirror), 2)}): offset one side by a few frames or change its amplitude so the pose reads as natural`);
    }
  }

  // loop seam
  let loopSeam = null;
  if (clip.loop) {
    loopSeam = seamBetween(poses);
    const poseBad = loopSeam.poseDeg > 2 || loopSeam.poseDist > maxDim * 0.01;
    const velBad = loopSeam.velocityDeg > 5 || loopSeam.velocityDist > maxDim * 0.02;
    if (poseBad || velBad) {
      warn('loop-seam', `loop does not close: pose delta ${loopSeam.poseDeg}° / ${loopSeam.poseDist} units, velocity delta ${loopSeam.velocityDeg}° / ${loopSeam.velocityDist} units`, { ...loopSeam });
    }
  }

  const ik = {};
  for (const [id, s] of Object.entries(ikStats)) {
    ik[id] = { ...s, reach: R(s.reach, 4), maxDistance: R(s.maxDistance, 4) };
  }
  return {
    clip: clip.id, frames: n, fps, length: clip.length, loop: !!clip.loop,
    loopSeam, rootMotion, contacts, twinning, bones, ik, pops: totalPops, warnings,
  };
}

/** Full report: skeleton, weights and every selected clip. */
export function analyzeRig3d(model, rig, anim, opts = {}) {
  const checks = checkRig3d(model, rig);
  const errors = [...checks.errors];
  const warnings = [...checks.warnings.map((w) => ({ ...w, level: w.level || 'warn' }))];
  const clips = {};
  if (anim) {
    const av = validateAnim3d(anim, rig, model);
    for (const e of av.errors) errors.push({ ...e, path: e.path ? `anim.${e.path}` : 'anim' });
    for (const w of av.warnings) warnings.push({ ...w, level: 'warn' });
  }
  let ctxOk = errors.length === 0;
  if (!ctxOk) {
    // still try to analyse well-formed clips if the skeleton itself can be prepared
    try { prepareRig3d(model, rig); ctxOk = true; } catch { ctxOk = false; }
  }
  const clipIds = opts.clip != null
    ? [typeof opts.clip === 'string' ? opts.clip : opts.clip.id]
    : opts.clips || (anim?.clips || []).map((c) => c.id);
  if (ctxOk && anim) {
    for (const id of clipIds) {
      const clip = findClip(anim, id);
      if (!clip) {
        errors.push({ code: 'unknown-clip', path: 'anim.clips', message: `no clip "${id}"` });
        continue;
      }
      try {
        const report = analyzeClip3d(model, rig, anim, clip, { ground: opts.ground });
        clips[id] = report;
        for (const w of report.warnings) warnings.push({ ...w, clip: id });
      } catch (e) {
        errors.push({ code: 'clip-error', path: `anim.clips.${id}`, message: String(e.message || e) });
      }
    }
  }
  const springs = Array.isArray(rig?.springs) ? rig.springs : [];
  const params = Array.isArray(rig?.params) ? rig.params : [];
  const shapes = Array.isArray(rig?.shapes) ? rig.shapes : [];
  const switches = Array.isArray(rig?.switches) ? rig.switches : [];
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    skeleton: {
      joints: (rig?.skeleton?.joints || []).length,
      roles: rig?.skeleton?.roles || {},
      ik: (rig?.ik || []).length,
      constraints: (rig?.constraints || []).length,
      ikChains: (rig?.ik || []).map((k) => ({ id: k.id, joints: k.joints || k.bones || [], target: k.target })),
      constraintTypes: (rig?.constraints || []).map((c) => c.type),
      springs: springs.length,
      params: params.length,
      shapes: shapes.length,
      switches: switches.length,
    },
    springs,
    params,
    shapes,
    switches,
    weights: checks.weights,
    clips,
  };
}
