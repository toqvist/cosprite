// The 3D motion library: procedural motions that write ordinary anim3d keys through roles,
// style presets that reshape timing and spacing, and the in-betweening tools (inbetween,
// overlap, settle, merge). Works on any rig3d sidecar whose skeleton.roles fill the roles:
//   root, hips, spine: [..], neck, head, arm_l/arm_r: [upper, fore, hand], leg_l/leg_r:
//   [thigh, shin, foot], foot_ctrl_l/foot_ctrl_r, facing, ground, and optionally
//   face: { blink: { target, open, closed, half? }, mouth: { target, visemes: { rest, A, ... } },
//           brows?: target, turn?: target }
// Face targets are anim3d channel targets: param:<id>, shape:<node>.<name>,
// switch:<id>.active or joint:<id>.<channel>.
import { evalTrack } from '../rig/curves.js';
import { textToVisemes } from '../rig/motion.js';
import { parseTarget, faceRoleTarget } from './clips.js';

const R = (n) => Math.round(n * 10000) / 10000;
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
function rngOf(seed) { let s = (seed >>> 0) || 1; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

const roleList = (value) => (typeof value === 'string' ? [value] : Array.isArray(value) ? value.filter((v) => typeof v === 'string') : []);

/** Role and bind-geometry helpers for one motion operation. */
export function rigInfo(rig, opts = {}) {
  const skeleton = rig?.skeleton || {};
  const joints = skeleton.joints || [];
  const byId = new Map(joints.map((j) => [j.id, j]));
  const roles = skeleton.roles || {};
  const fps = isNum(opts.fps) && opts.fps > 0 ? opts.fps : 24;
  const params = new Map((rig?.params || []).filter((p) => p && p.id).map((p) => [p.id, p]));
  const has = (id) => typeof id === 'string' && byId.has(id);
  const chain = (role) => roleList(roles[role]);
  const joint = (role) => { const list = chain(role); return list.find(has) || null; };

  const restCache = new Map();
  function restPos(id, seen = new Set()) {
    if (restCache.has(id)) return restCache.get(id);
    const j = byId.get(id);
    if (!j || seen.has(id)) return [0, 0, 0];
    seen.add(id);
    const t = Array.isArray(j.bind?.t) && j.bind.t.length === 3 ? j.bind.t : [0, 0, 0];
    const p = j.parent && byId.has(j.parent) ? restPos(j.parent, seen) : [0, 0, 0];
    const out = [p[0] + t[0], p[1] + t[1], p[2] + t[2]];
    restCache.set(id, out);
    return out;
  }
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

  function legLength(side) {
    const leg = chain('leg_' + side);
    if (leg.length >= 2 && has(leg[0]) && has(leg[1])) {
      const a = restPos(leg[0]), b = restPos(leg[1]);
      let total = dist(a, b);
      if (leg[2] && has(leg[2])) total += dist(b, restPos(leg[2]));
      if (total > 1e-6) return total;
      const len = (Number(byId.get(leg[0])?.length) || 0) + (Number(byId.get(leg[1])?.length) || 0);
      if (len > 0) return len;
    }
    return 1;
  }
  const legLen = (chain('leg_l').some(has) ? legLength('l') : 0) || (chain('leg_r').some(has) ? legLength('r') : 0) || 1;

  const bodyX = (() => { const id = joint('hips') || joint('root'); return id ? restPos(id)[0] : 0; })();
  // Sign of local Z rotation that raises an arm outward (left is +X when facing +Z).
  function outward(side) {
    const arm = chain('arm_' + side);
    if (has(arm[0])) {
      const dx = restPos(arm[0])[0] - bodyX;
      if (Math.abs(dx) > 1e-6) return dx > 0 ? 1 : -1;
    }
    return side === 'l' ? 1 : -1;
  }

  const controls = new Set(['foot_ctrl_l', 'foot_ctrl_r'].map((r) => joint(r)).filter(Boolean));
  for (const j of joints) if (j && j.control && j.id) controls.add(j.id);
  const isControl = (id) => controls.has(id) || /ctrl/i.test(String(id));

  const face = roles.face && typeof roles.face === 'object' && !Array.isArray(roles.face) ? roles.face : null;
  const faceTargets = face ? [
    faceRoleTarget(face.blink), faceRoleTarget(face.mouth), faceRoleTarget(face.brows), faceRoleTarget(face.turn),
  ].filter(Boolean) : [];

  function footCtrl(side) {
    const role = joint('foot_ctrl_' + side);
    if (role) return role;
    const conventional = 'foot_ctrl_' + side;
    return has(conventional) ? conventional : null;
  }
  function faceTarget(entry) { return faceRoleTarget(entry); }
  function fit(target, value) {
    if (!isNum(value)) return value;
    const t = parseTarget(target);
    if (t?.kind === 'shape') return Math.max(0, Math.min(1, value));
    if (t?.kind === 'param') {
      const p = params.get(t.id);
      if (p) return Math.max(p.min ?? -Infinity, Math.min(p.max ?? Infinity, value));
    }
    return value;
  }
  return { rig, roles, byId, has, chain, joint, restPos, legLen, outward, isControl, face, faceTargets, faceTarget, fit, fps, footCtrl };
}

const key = (f, v, ease) => {
  const out = { f: R(f), v: typeof v === 'number' ? R(v) : v };
  if (ease) out.ease = ease;
  return out;
};
const linearKey = (f, v) => { const k = key(f, v); k.interp = 'linear'; return k; };
const track = (target, keys, extra = {}) => ({ target, keys, ...extra });

/** Keys for a smooth loop through values spread evenly over `length` frames (last = first). */
function loopKeys(values, length, offset = 0) {
  const n = values.length;
  const ks = values.map((v, i) => ({ f: ((i * length) / n + offset + length) % length, v }));
  ks.sort((a, b) => a.f - b.f);
  const at0 = sampleLoop(values, length, offset, 0);
  return [key(0, at0), ...ks.filter((k) => k.f > 0.01 && k.f < length - 0.01).map((k) => key(k.f, k.v)), key(length, at0)];
}
function sampleLoop(values, length, offset, f) {
  const n = values.length, p = (((f - offset) / length) * n % n + n) % n;
  const i = Math.floor(p), t = p - i, a = values[i], b = values[(i + 1) % n];
  return a + (b - a) * (1 - Math.cos(t * Math.PI)) / 2;
}
function sineKeys(amp, length, offset = 0, base = 0) { return loopKeys([base, base + amp, base, base - amp], length, offset); }

function dedupe(keys) {
  const out = [];
  for (const k of keys.slice().sort((a, b) => a.f - b.f)) {
    if (out.length && Math.abs(out[out.length - 1].f - k.f) < 0.5) out[out.length - 1] = k;
    else out.push(k);
  }
  return out;
}

function wrapLoop(keys, L) {
  const ks = keys.slice().sort((a, b) => a.f - b.f);
  const at = (f) => evalTrack({ keys: ks.concat(ks.map((k) => ({ ...k, f: k.f + L }))) }, f);
  const v0 = ks[0].f === 0 ? ks[0].v : R(at(L));
  const out = ks.filter((k) => k.f > 0 && k.f < L);
  return [{ f: 0, v: v0, ...(ks[0].f === 0 && ks[0].interp ? { interp: ks[0].interp } : {}) }, ...out, { f: L, v: v0 }];
}

// ---------------------------------------------------------------------------------------
// Motions. Each returns { length, loop, tracks }.

export const MOTIONS = {};

MOTIONS.breathe = MOTIONS.idle = (rig, o = {}) => {
  const I = rigInfo(rig, o);
  const L = o.length || Math.round(I.fps * (o.period || 3));
  const amp = o.amount ?? 1;
  const tr = [];
  const hips = I.joint('hips');
  if (hips) tr.push(track(`joint:${hips}.ty`, loopKeys([0, 0.0125 * amp * I.legLen, 0.025 * amp * I.legLen, 0.0125 * amp * I.legLen], L, L * 0.25)));
  const spine = I.chain('spine').filter(I.has);
  spine.forEach((b, i) => tr.push(track(`joint:${b}.sy`, loopKeys([1, 1 + 0.025 * amp, 1, 1 - 0.005 * amp], L, 2 + i * 2))));
  spine.forEach((b, i) => tr.push(track(`joint:${b}.rz`, sineKeys(1.2 * amp, L, L * 0.1 + i * 3))));
  const head = I.joint('head');
  if (head) tr.push(track(`joint:${head}.rz`, sineKeys(-1.5 * amp, L, L * 0.1 + 6)));
  for (const s of ['l', 'r']) {
    const arm = I.chain('arm_' + s);
    const out = I.outward(s);
    if (I.has(arm[0])) tr.push(track(`joint:${arm[0]}.rz`, sineKeys(2 * amp * out, L, L * 0.3 + (s === 'l' ? 0 : 4))));
    if (I.has(arm[1])) tr.push(track(`joint:${arm[1]}.rz`, sineKeys(2.5 * amp * out, L, L * 0.3 + 4 + (s === 'l' ? 0 : 4))));
  }
  return { length: L, loop: true, tracks: tr };
};

MOTIONS.blink = (rig, o = {}) => {
  const I = rigInfo(rig, o);
  const b = I.face?.blink;
  if (!b || typeof b !== 'object' || !faceRoleTarget(b)) throw new Error('blink needs roles.face.blink { target, open, closed }');
  const target = faceRoleTarget(b);
  const L = o.length || I.fps * 6;
  const numeric = typeof b.open === 'number';
  const at = (f, v) => (numeric ? linearKey(f, I.fit(target, v)) : key(f, v));
  const rand = rngOf(o.seed ?? 11);
  const keys = [at(0, b.open)];
  let f = Math.round(I.fps * (0.6 + rand() * 1.2));
  while (f < L - 6) {
    const half = b.half;
    if (half != null) keys.push(at(f, half));
    keys.push(at(f + (half != null ? 1 : 0), b.closed));
    keys.push(at(f + (half != null ? 3 : 2), half != null ? half : b.open));
    if (half != null) keys.push(at(f + 4, b.open));
    if (rand() < (o.doubleChance ?? 0.2) && f + 8 < L) { keys.push(at(f + 6, b.closed), at(f + 8, b.open)); f += 8; }
    f += Math.round(I.fps * ((o.minGap ?? 1.8) + rand() * ((o.maxGap ?? 4.5) - (o.minGap ?? 1.8))));
  }
  keys.push(at(L, b.open));
  return { length: L, loop: true, tracks: [track(target, dedupe(keys))] };
};

MOTIONS.talk = (rig, o = {}) => {
  const I = rigInfo(rig, o);
  const m = I.face?.mouth;
  if (!m || typeof m !== 'object' || !faceRoleTarget(m)) throw new Error('talk needs roles.face.mouth { target, visemes }');
  const target = faceRoleTarget(m);
  const vis = m.visemes && typeof m.visemes === 'object' ? m.visemes : {};
  const fallback = { A: 'E', E: 'A', O: 'U', U: 'O', WQ: 'U', MBP: 'rest', FV: 'E', L: 'E', etc: 'E' };
  const rest = vis.rest;
  const pick = (v) => {
    const got = vis[v] ?? vis[fallback[v]] ?? vis.etc ?? rest;
    if (got === undefined) throw new Error(`talk needs roles.face.mouth.visemes for "${v}"`);
    return I.fit(target, got);
  };
  const seq = textToVisemes(o.text || 'Hello there');
  const rate = o.rate ?? 1;
  const hold = Math.max(1, Math.round((I.fps / 12) / rate));
  let f = o.start || 0;
  const keys = [key(f, pick('rest'))];
  const accents = [];
  f += 2;
  for (const s of seq) {
    const v = pick(s.v);
    const n = s.gap ? 1 : Math.max(1, Math.round(s.len * hold / 2));
    if (s.stress) accents.push(f);
    if (keys[keys.length - 1].v !== v) keys.push(key(f, v));
    f += n;
  }
  keys.push(key(f, pick('rest')));
  const L = Math.max(o.length || 0, f + 6);
  const tr = [track(target, dedupe(keys))];
  const head = I.joint('head');
  if (o.accents !== false && head) {
    const hk = [key(0, 0)];
    let sign = 1;
    for (const a of accents) { hk.push(key(Math.max(0, a - 3), 0), key(a + 1, -3 * sign), key(a + 6, -1 * sign)); sign = -sign; }
    hk.push(key(L, 0));
    tr.push(track(`joint:${head}.rx`, dedupe(hk)));
  }
  const brows = I.faceTarget(I.face?.brows);
  if (o.accents !== false && brows) {
    const bk = [key(0, I.fit(brows, 0))];
    for (const a of accents.filter((_, i) => i % 2 === 0)) {
      bk.push(key(Math.max(0, a - 2), I.fit(brows, 0)), key(a, I.fit(brows, 1)), key(a + 8, I.fit(brows, 0.3)), key(a + 14, I.fit(brows, 0)));
    }
    bk.push(key(L, I.fit(brows, 0)));
    tr.push(track(brows, dedupe(bk)));
  }
  return { length: L, loop: false, tracks: tr };
};

MOTIONS.walk = (rig, o = {}) => {
  const I = rigInfo(rig, o);
  const L = o.length || Math.round(I.fps);
  const half = L / 2;
  const stride = (o.stride ?? 0.8) * I.legLen;
  const lift = (o.lift ?? 0.22) * I.legLen;
  const bob = (o.bob ?? 0.06) * I.legLen;
  const tr = [];
  const feet = [['l', 0], ['r', half]];
  for (const [s, ph] of feet) {
    const ctrl = I.footCtrl(s);
    if (ctrl) {
      // Plant phase slides back linearly at ground speed; the swing lifts and comes forward.
      const steps = [
        { at: 0, z: stride / 2, y: 0, linear: true },
        { at: half, z: -stride / 2, y: 0 },
        { at: half * 1.35, z: -stride * 0.2, y: lift },
        { at: half * 1.7, z: stride * 0.35, y: lift * 0.6 },
        { at: L, z: stride / 2, y: 0 },
      ];
      const kz = [], ky = [];
      for (const p of steps) {
        const f = (p.at + ph) % L;
        const extra = p.linear ? { interp: 'linear' } : {};
        kz.push({ f: R(f), v: R(p.z), ...extra });
        ky.push({ f: R(f), v: R(p.y), ...extra });
      }
      tr.push(track(`joint:${ctrl}.tz`, wrapLoop(kz, L)));
      tr.push(track(`joint:${ctrl}.ty`, wrapLoop(ky, L)));
    } else {
      const leg = I.chain('leg_' + s);
      if (I.has(leg[0])) {
        // Forward swing is negative rx; the leg reaches forward at its contact phase.
        tr.push(track(`joint:${leg[0]}.rx`, sineKeys(-22, L, ph + L * 0.75)));
        if (I.has(leg[1])) tr.push(track(`joint:${leg[1]}.rx`, loopKeys([0, 35, 10, 0], L, ph + half)));
      }
    }
    const arm = I.chain('arm_' + s);
    const armSwing = o.armSwing ?? 24;
    if (I.has(arm[0])) {
      const amp = s === 'l' ? armSwing : -armSwing * 0.85;
      const offset = L * 0.75 + (s === 'l' ? 0 : 2);
      tr.push(track(`joint:${arm[0]}.rx`, sineKeys(amp, L, offset)));
      if (I.has(arm[1])) tr.push(track(`joint:${arm[1]}.rx`, sineKeys(amp * 0.45, L, offset + 2, -12)));
    }
  }
  const hips = I.joint('hips');
  if (hips) {
    // Lowest just after contact (the "down" pose), highest at passing.
    const bobValues = [0.7, 1.3, 0.7, 0.15, 0.7, 1.3, 0.7, 0.15].map((v) => -(v * bob + bob * 0.4));
    tr.push(track(`joint:${hips}.ty`, loopKeys(bobValues, L, 0)));
    tr.push(track(`joint:${hips}.tx`, sineKeys(0.04 * I.legLen, L, L * 0.25)));
    tr.push(track(`joint:${hips}.rz`, sineKeys(3, L, 0)));
    tr.push(track(`joint:${hips}.ry`, sineKeys(4, L, L * 0.25)));
  }
  const spine = I.chain('spine').filter(I.has);
  if (spine.length) {
    tr.push(track(`joint:${spine[0]}.rx`, [key(0, 3), key(L, 3)]));
    tr.push(track(`joint:${spine[0]}.ry`, sineKeys(-4, L, L * 0.25)));
    tr.push(track(`joint:${spine[0]}.rz`, sineKeys(2, L, 2)));
  }
  const head = I.joint('head');
  if (head) tr.push(track(`joint:${head}.rz`, loopKeys([0, 1.5, 0, -1.5, 0, 1.5, 0, -1.5], L, 2)));
  return { length: L, loop: true, tracks: tr };
};

MOTIONS.wave = (rig, o = {}) => {
  const I = rigInfo(rig, o);
  const s = o.side || 'r';
  const arm = I.chain('arm_' + s);
  if (!I.has(arm[0])) throw new Error(`wave needs roles.arm_${s}`);
  const out = I.outward(s);
  const L = o.length || Math.round(I.fps * 2.5);
  const up = (o.height ?? 118) * out;
  const raise = 8, waves = o.waves || 3;
  const tr = [track(`joint:${arm[0]}.rz`, [key(0, 0, 'anticipate'), key(raise, up, 'inOut'), key(L - 8, up, 'inOut'), key(L, 0)])];
  if (I.has(arm[1])) {
    const fk = [key(0, 0), key(raise, 12 * out)];
    const span = (L - 8 - raise - 4) / waves;
    for (let i = 0; i < waves; i++) {
      fk.push(key(raise + 2 + i * span + span * 0.5, 42 * out), key(raise + 2 + (i + 1) * span, -18 * out));
    }
    fk.push(key(L - 6, 30 * out), key(L, 0));
    tr.push(track(`joint:${arm[1]}.rz`, dedupe(fk)));
  }
  if (I.has(arm[2])) {
    const period = (L - raise) / waves / I.fps;
    tr.push(track(`joint:${arm[2]}.rz`, [key(0, 0), key(raise + 3, -10 * out), key(L - 6, -10 * out), key(L, 0)], { modifiers: [{ type: 'sine', amp: R(12 * out), period: R(period) }] }));
  }
  const head = I.joint('head');
  if (head) tr.push(track(`joint:${head}.rz`, [key(0, 0), key(raise + 2, 4 * out, 'overshoot'), key(L - 6, 4 * out), key(L, 0)]));
  return { length: L, loop: false, tracks: tr };
};

MOTIONS.nod = (rig, o = {}) => {
  const I = rigInfo(rig, o);
  const h = I.joint('head');
  const L = o.length || 18, a = o.amount ?? 10;
  if (!h) return { length: L, loop: false, tracks: [] };
  return { length: L, loop: false, tracks: [track(`joint:${h}.rx`, [key(0, 0), key(3, -2), key(7, a, 'snap'), key(12, -a * 0.2), key(L, 0)])] };
};

MOTIONS.headTurn = (rig, o = {}) => {
  const I = rigInfo(rig, o);
  const h = I.joint('head');
  const L = o.length || 16;
  const tr = [];
  let target = I.faceTarget(I.face?.turn);
  if (!target && h) target = `joint:${h}.ry`;
  const kind = target ? parseTarget(target) : null;
  const to = o.to ?? (kind?.kind === 'joint' && kind.prop === 'ry' ? 35 : 1);
  if (target) tr.push(track(target, [key(0, o.from ?? 0, 'inOut'), key(L, to)]));
  if (h) {
    const dipTarget = target === `joint:${h}.rx` ? `joint:${h}.rz` : `joint:${h}.rx`;
    tr.push(track(dipTarget, [key(0, 0), key(L * 0.5, (o.dip ?? 6) * Math.sign(to || 1)), key(L, 0)]));
  }
  return { length: L, loop: false, tracks: tr };
};

MOTIONS.shrug = (rig, o = {}) => {
  const I = rigInfo(rig, o);
  const L = o.length || 30;
  const tr = [];
  for (const s of ['l', 'r']) {
    const arm = I.chain('arm_' + s);
    if (!I.has(arm[0]) && !I.has(arm[1])) continue;
    const out = I.outward(s);
    const d = s === 'r' ? 2 : 0, k = s === 'r' ? 0.85 : 1;
    if (I.has(arm[0])) tr.push(track(`joint:${arm[0]}.rz`, [key(0, 0), key(6 + d, 18 * k * out, 'overshoot'), key(20 + d, 16 * k * out), key(L, 0)]));
    if (I.has(arm[1])) tr.push(track(`joint:${arm[1]}.rz`, [key(0, 0), key(7 + d, 70 * k * out, 'overshoot'), key(20 + d, 65 * k * out), key(L, 0)]));
  }
  const spine = I.chain('spine').filter(I.has);
  if (spine.length) tr.push(track(`joint:${spine[spine.length - 1]}.sy`, [key(0, 1), key(6, 1.05, 'overshoot'), key(20, 1.04), key(L, 1)]));
  const head = I.joint('head');
  if (head) tr.push(track(`joint:${head}.rz`, [key(0, 0), key(6, -6), key(20, -5), key(L, 0)]));
  return { length: L, loop: false, tracks: tr };
};

MOTIONS.jump = (rig, o = {}) => {
  const I = rigInfo(rig, o);
  const L = o.length || 30, hgt = (o.height ?? 0.8) * I.legLen;
  const crouch = 0.18 * I.legLen;
  const tr = [];
  const root = I.joint('root');
  if (root) tr.push(track(`joint:${root}.ty`, [key(0, 0), key(6, 0), key(9, hgt * 0.15, 'out'), key(16, hgt, 'in'), key(23, 0), key(26, 0), key(L, 0)]));
  const hips = I.joint('hips');
  if (hips) tr.push(track(`joint:${hips}.ty`, [key(0, 0), key(6, -crouch, 'slowOut'), key(9, crouch * 0.2), key(16, crouch * 0.4), key(22, 0), key(25, -crouch * 0.7), key(L, 0)]));
  const spine = I.chain('spine').filter(I.has);
  if (spine.length) tr.push(track(`joint:${spine[0]}.sy`, [key(0, 1), key(6, 0.9), key(10, 1.12, 'out'), key(16, 1.02), key(24, 0.92), key(L, 1)]));
  for (const s of ['l', 'r']) {
    const arm = I.chain('arm_' + s);
    if (!I.has(arm[0])) continue;
    const out = I.outward(s);
    const d = s === 'r' ? 2 : 0, k = s === 'r' ? 0.9 : 1;
    tr.push(track(`joint:${arm[0]}.rz`, [key(0, 0), key(6 + d, -25 * k * out), key(10 + d, 140 * k * out, 'out'), key(18 + d, 120 * k * out), key(24 + d, 30 * k * out), key(L, 0)]));
  }
  return { length: L, loop: false, tracks: tr };
};

MOTIONS.take = (rig, o = {}) => {
  const I = rigInfo(rig, o);
  const L = o.length || 36;
  const tr = [];
  const hips = I.joint('hips');
  if (hips) tr.push(track(`joint:${hips}.ty`, [key(0, 0), key(5, -0.08 * I.legLen, 'slowOut'), key(8, 0, 'snap'), key(22, 0), key(L, 0)]));
  const spine = I.chain('spine').filter(I.has);
  spine.forEach((b) => tr.push(track(`joint:${b}.sy`, [key(0, 1), key(5, 0.9), key(8, 1.15, 'snap'), key(12, 1.06), key(L, 1)])));
  const head = I.joint('head');
  if (head) tr.push(track(`joint:${head}.rx`, [key(0, 0), key(5, 6), key(8, -10, 'snap'), key(14, -7), key(L, 0)]));
  const brows = I.faceTarget(I.face?.brows);
  if (brows) tr.push(track(brows, [key(0, I.fit(brows, 0)), key(5, I.fit(brows, -0.5)), key(8, I.fit(brows, 1), 'snap'), key(L - 6, I.fit(brows, 0.8)), key(L, I.fit(brows, 0))]));
  for (const s of ['l', 'r']) {
    const arm = I.chain('arm_' + s);
    if (!I.has(arm[0])) continue;
    const out = I.outward(s);
    const d = s === 'r' ? 2 : 0, k = s === 'r' ? 0.85 : 1;
    tr.push(track(`joint:${arm[0]}.rz`, [key(0, 0), key(5 + d, -6 * k * out), key(8 + d, 45 * k * out, 'snap'), key(20 + d, 40 * k * out), key(L, 0)]));
    if (I.has(arm[1])) tr.push(track(`joint:${arm[1]}.rz`, [key(0, 0), key(8 + d, 60 * k * out, 'snap'), key(20 + d, 55 * k * out), key(L, 0)]));
  }
  return { length: L, loop: false, tracks: tr };
};

MOTIONS.point = (rig, o = {}) => {
  const I = rigInfo(rig, o);
  const s = o.side || 'r';
  const arm = I.chain('arm_' + s);
  if (!I.has(arm[0])) throw new Error(`point needs roles.arm_${s}`);
  const out = I.outward(s), L = o.length || 30, height = o.height ?? 85;
  const tr = [track(`joint:${arm[0]}.rz`, [key(0, 0), key(4, -10 * out), key(9, height * out, 'overshoot'), key(L - 6, height * out), key(L, 0)])];
  if (I.has(arm[1])) tr.push(track(`joint:${arm[1]}.rz`, [key(0, 0), key(4, 30 * out), key(10, 0, 'overshoot'), key(L, 0)]));
  return { length: L, loop: false, tracks: tr };
};

// ---------------------------------------------------------------------------------------
// Styles: reshape a clip's timing and spacing.

export const STYLES = {
  'limited-tv': { step: 2, body: 0.55, holds: 0.7, transition: 3, ease: 'snap', noise: false, describe: 'Held poses on twos that pop over 2-3 frames; the body moves little and the face (mouth swaps, blinks, brows, head tilts) carries the acting. The economical look of limited TV animation such as Rick and Morty.' },
  full: { step: 1, body: 1, overlap: { delay: 2, decay: 0.65 }, describe: 'On ones with smooth slow-in and slow-out, overlap down the arms and follow-through.' },
  snappy: { step: 1, body: 1.05, holds: 0.55, transition: 4, ease: 'overshoot', describe: 'Fast transitions with a small overshoot into long holds: modern TV cartoon timing.' },
  'rubber-hose': { step: 1, body: 1.35, bounce: 0.05, describe: 'Bigger, loose, bouncy motion on the beat, 1930s cartoon feel.' },
  'anime-limited': { step: 3, body: 0.75, holds: 0.75, transition: 2, ease: 'snap', describe: 'On threes, sharp accents between held poses.' },
};

const isFaceTarget = (target, I) => I.faceTargets.includes(target) || /^(switch|shape|param):/.test(target);

/** Apply a style preset to a 3D clip (in place). Returns the clip. */
export function applyStyle(rig, clip, styleName, opts = {}) {
  const st = STYLES[styleName];
  if (!st) throw new Error(`unknown style "${styleName}". Styles: ${Object.keys(STYLES).join(', ')}`);
  const I = rigInfo(rig, opts);
  if (st.step > 1) clip.step = st.step; else delete clip.step;
  clip.style = styleName;
  const head = I.joint('head');
  for (const tr of clip.tracks || []) {
    const t = parseTarget(tr.target);
    if (!t) continue;
    const face = isFaceTarget(tr.target, I);
    const numeric = (tr.keys || []).every((k) => typeof k.v === 'number');
    if (!numeric) continue;
    const isHead = t.kind === 'joint' && t.id === head;
    const amp = face ? 1 : isHead ? Math.max(1, st.body ?? 1) : (st.body ?? 1);
    if (amp !== 1) {
      const neutral = t.kind === 'joint' && (t.prop === 'sx' || t.prop === 'sy' || t.prop === 'sz') ? 1 : 0;
      const isCtrlPos = t.kind === 'joint' && (t.prop === 'tx' || t.prop === 'ty' || t.prop === 'tz') && I.isControl(t.joint);
      if (!isCtrlPos) tr.keys = tr.keys.map((k) => ({ ...k, v: R(neutral + (k.v - neutral) * amp) }));
    }
    if (st.noise === false && tr.modifiers) tr.modifiers = tr.modifiers.filter((m) => m.type !== 'noise' && m.type !== 'wiggle');
    if (st.holds && !face && tr.keys.length > 1 && !tr.keys.some((k) => k.interp === 'linear')) tr.keys = holdKeys(tr.keys, st.holds, st.transition, st.ease);
    else if (st.ease === 'overshoot' && !face) tr.keys = tr.keys.map((k, i) => (i < tr.keys.length - 1 && !k.interp ? { ...k, ease: 'overshoot' } : k));
  }
  if (st.overlap) {
    for (const s of ['l', 'r']) {
      const arm = I.chain('arm_' + s);
      if (arm.length >= 2) overlap(rig, clip, arm, { ...st.overlap, fps: I.fps });
    }
  }
  if (st.bounce) {
    const hips = I.joint('hips');
    if (hips) {
      const target = `joint:${hips}.ty`;
      const beat = Math.max(6, Math.round(clip.length / Math.max(1, Math.round(clip.length / 12))));
      const tr = (clip.tracks || []).find((x) => x.target === target);
      const entry = tr || (clip.tracks.push(track(target, [key(0, 0), key(clip.length, 0)])), clip.tracks[clip.tracks.length - 1]);
      entry.modifiers = [...(entry.modifiers || []), { type: 'sine', amp: R(st.bounce * I.legLen), period: R(beat / I.fps) }];
    }
  }
  return clip;
}

function holdKeys(keys, holdFrac, trans, ease) {
  const out = [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i], n = keys[i + 1];
    out.push({ ...k, interp: 'step', ease: undefined });
    if (!n) break;
    const gap = n.f - k.f;
    const tf = Math.max(1, Math.min(trans || 3, Math.round(gap * (1 - holdFrac))));
    if (gap > tf + 0.5) out.push({ f: R(n.f - tf), v: k.v, ease });
    else out[out.length - 1] = { ...k, ease, interp: undefined };
  }
  return out.map((k) => {
    const c = { ...k };
    if (c.ease === undefined) delete c.ease;
    if (c.interp === undefined) delete c.interp;
    return c;
  });
}

// ---------------------------------------------------------------------------------------
// In-betweening and secondary motion

/**
 * Key channel values from pose A (frame f0) to pose B (frame f1). Poses are { channel: value }.
 * opts.spacing: ease name or bezier (default 'inOut'); opts.breakdown: { at, favor, offsets }.
 */
export function inbetween(clip, poseA, poseB, f0, f1, opts = {}) {
  const spacing = opts.spacing || 'inOut';
  const bd = opts.breakdown;
  const channels = new Set([...Object.keys(poseA || {}), ...Object.keys(poseB || {})]);
  for (const ch of channels) {
    if (!parseTarget(ch)) throw new Error(`bad target "${ch}"`);
    const a = poseA?.[ch] ?? 0, b = poseB?.[ch] ?? a;
    const keys = [];
    if (typeof a !== 'number' || typeof b !== 'number') keys.push(key(f0, a), key(f1, b));
    else if (bd) {
      const fb = R(f0 + (f1 - f0) * (bd.at ?? 0.5));
      const favor = bd.favor ?? bd.at ?? 0.5;
      const vb = a + (b - a) * favor + (bd.offsets?.[ch] || 0);
      keys.push(key(f0, a, 'slowOut'), key(fb, vb, 'slowIn'), key(f1, b));
    } else keys.push(key(f0, a, spacing), key(f1, b));
    setClipKeys(clip, ch, keys, { merge: true });
  }
  if (f1 > clip.length) clip.length = Math.ceil(f1);
  return clip;
}

/** Overlap/drag: each joint down a chain repeats its parent's rotation later and smaller. */
export function overlap(rig, clip, chain, opts = {}) {
  const delay = opts.delay ?? 2, decay = opts.decay ?? 0.6;
  if (!Array.isArray(chain) || chain.length < 2) return clip;
  const fps = opts.fps ?? clip.fps ?? 24;
  const len = clip.length || 1;
  const n = Math.min(240, Math.ceil(len));
  const step = Math.max(1, Math.round(n / 24));
  for (const prop of ['rx', 'ry', 'rz']) {
    const src = (clip.tracks || []).find((t) => t.target === `joint:${chain[0]}.${prop}`);
    if (!src) continue;
    for (let i = 1; i < chain.length; i++) {
      const target = `joint:${chain[i]}.${prop}`;
      const existing = (clip.tracks || []).find((t) => t.target === target);
      const keys = [];
      for (let f = 0; f <= n; f += step) {
        const lag = delay * i;
        const lagged = clip.loop ? ((f - lag) % len + len) % len : Math.max(0, f - lag);
        const now = evalTrack(src, f, { fps }), then = evalTrack(src, lagged, { fps });
        const own = existing ? evalTrack(existing, f, { fps }) : 0;
        if (!isNum(now) || !isNum(then) || !isNum(own)) continue;
        keys.push({ f, v: R(own + (then - now) * Math.pow(decay, i - 1) * (opts.amount ?? 1)) });
      }
      if (!keys.length) continue;
      if (clip.loop) keys[keys.length - 1] = { f: keys[keys.length - 1].f, v: keys[0].v };
      setClipKeys(clip, target, keys);
    }
  }
  return clip;
}

/** Follow-through settle after a key: overshoot past the value, then damp back. */
export function settle(clip, target, opts = {}) {
  const tr = (clip.tracks || []).find((t) => t.target === target);
  if (!tr || tr.keys.length < 2) return clip;
  const ks = tr.keys.slice().sort((a, b) => a.f - b.f);
  const i = opts.at != null ? ks.findIndex((k) => Math.abs(k.f - opts.at) < 0.5) : ks.length - 1;
  if (i <= 0) return clip;
  const stop = ks[i], prev = ks[i - 1];
  if (!isNum(stop.v) || !isNum(prev.v)) return clip;
  const move = stop.v - prev.v, frames = opts.frames ?? 8, bounces = opts.bounces ?? 2;
  const overshoot = opts.overshoot ?? 0.15;
  const out = ks.slice(0, i + 1);
  out[i] = { ...stop, v: R(stop.v + move * overshoot), ease: 'slowIn' };
  delete out[i].interp;
  let amp = move * overshoot;
  for (let b = 1; b <= bounces; b++) {
    amp *= -0.45;
    out.push({ f: R(stop.f + (frames * b) / (bounces + 1)), v: R(stop.v + amp) });
  }
  out.push({ f: R(stop.f + frames), v: stop.v });
  for (const k of ks.slice(i + 1)) if (k.f > stop.f + frames) out.push(k);
  tr.keys = out;
  if (clip.length < stop.f + frames) clip.length = Math.ceil(stop.f + frames);
  return clip;
}

/** Replace (or merge into) a clip track's keys, keeping any existing modifiers. */
export function setClipKeys(clip, target, keys, opts = {}) {
  let tr = (clip.tracks || []).find((t) => t.target === target);
  if (!tr) { tr = { target, keys: [] }; clip.tracks.push(tr); }
  if (opts.merge) {
    const map = new Map(tr.keys.map((k) => [R(k.f), k]));
    for (const k of keys) map.set(R(k.f), k);
    tr.keys = [...map.values()].sort((a, b) => a.f - b.f);
  } else tr.keys = keys.slice().sort((a, b) => a.f - b.f);
  return tr;
}

/** Merge tracks of `src` into `dst` (src wins on the same channel unless mode 'add'). */
export function mergeClip(dst, src, mode = 'replace', opts = {}) {
  const fps = opts.fps ?? 24;
  dst.tracks ||= [];
  for (const tr of src.tracks || []) {
    const i = dst.tracks.findIndex((t) => t.target === tr.target);
    if (i < 0) { dst.tracks.push({ ...tr, keys: (tr.keys || []).map((k) => ({ ...k })) }); continue; }
    const target = parseTarget(tr.target);
    const numeric = (tr.keys || []).every((k) => typeof k.v === 'number') && !(target?.kind === 'switch');
    if (mode === 'add' && numeric) {
      const a = dst.tracks[i];
      const times = [...new Set([...a.keys.map((k) => k.f), ...tr.keys.map((k) => k.f)])].sort((x, y) => x - y);
      const neutral = target?.kind === 'joint' && ['sx', 'sy', 'sz'].includes(target.prop) ? 1 : 0;
      const ea = { keys: a.keys }, eb = { keys: tr.keys };
      const keys = times.map((f) => ({ f, v: R(evalTrack(ea, f, { fps }) + evalTrack(eb, f, { fps }) - neutral) }));
      dst.tracks[i] = { target: tr.target, keys };
      delete dst.tracks[i].modifiers;
    } else dst.tracks[i] = { ...tr, keys: (tr.keys || []).map((k) => ({ ...k })) };
  }
  dst.length = Math.max(dst.length || 0, src.length || 0);
  return dst;
}

/** Make a clip from a motion (optionally styled). */
export function makeMotion(rig, type, opts = {}) {
  const gen = MOTIONS[type];
  if (!gen) throw new Error(`unknown motion "${type}". Motions: ${Object.keys(MOTIONS).join(', ')}`);
  const m = gen(rig, opts);
  const clip = {
    id: opts.id || type,
    length: m.length,
    loop: opts.loop ?? m.loop,
    tracks: m.tracks.map((tr) => {
      const out = { target: tr.target, keys: dedupe(tr.keys) };
      if (tr.modifiers && tr.modifiers.length) out.modifiers = tr.modifiers.map((x) => ({ ...x }));
      return out;
    }),
  };
  if (opts.style) applyStyle(rig, clip, opts.style, { fps: opts.fps });
  return clip;
}
