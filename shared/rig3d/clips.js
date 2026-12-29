// anim3d.json: clips of joint channels for a 3D rig. Format: cosprite/anim3d@1.
//
// A channel target is `joint:<id>.<rx|ry|rz|tx|ty|tz|sx|sy|sz>`. Rotation channels are Euler
// degree offsets from the joint's bind rotation (X then Y then Z), translation channels are unit
// offsets from bind translation, and scale channels multiply bind scale (neutral 1).
// Scalar curve evaluation is shared with the 2D rig through shared/rig/curves.js.
import { evalTrack, EASES } from '../rig/curves.js';

export const ANIM3D_FORMAT = 'cosprite/anim3d@1';
export const JOINT_PROPS = ['rx', 'ry', 'rz', 'tx', 'ty', 'tz', 'sx', 'sy', 'sz'];
const TARGET_RE = /^joint:(.+)\.((?:r|t|s)[xyz])$/;
const EASE_NAMES = Object.keys(EASES);
const INTERPS = new Set(['auto', 'bezier', 'linear', 'step', 'hold']);

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

export class Anim3dError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'Anim3dError';
    this.code = code;
  }
}

export function createAnim3d(opts = {}) {
  return { format: ANIM3D_FORMAT, fps: opts.fps ?? 24, clips: [] };
}

export function parseAnim3d(input) {
  let doc = input;
  if (typeof input === 'string') {
    try { doc = JSON.parse(input); } catch (e) { throw new Anim3dError('bad-json', `invalid anim3d JSON: ${e.message}`); }
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Anim3dError('bad-anim3d', 'anim3d must be a JSON object');
  if (doc.format !== ANIM3D_FORMAT) {
    throw new Anim3dError('bad-format', `expected format "${ANIM3D_FORMAT}" (found ${JSON.stringify(doc.format ?? null)})`);
  }
  if (doc.fps == null) doc.fps = 24;
  if (!Array.isArray(doc.clips)) doc.clips = [];
  for (const clip of doc.clips) {
    if (!clip || typeof clip !== 'object') continue;
    if (clip.length == null) clip.length = 24; // explicit bad lengths are left for validateAnim3d
    if (clip.fps != null && (!isNum(clip.fps) || clip.fps <= 0)) delete clip.fps;
    if (!Array.isArray(clip.tracks)) clip.tracks = [];
  }
  return doc;
}

export function stringifyAnim3d(doc) {
  const parsed = parseAnim3d(doc);
  const out = {
    format: ANIM3D_FORMAT,
    fps: parsed.fps,
    clips: parsed.clips.map((c) => {
      const clip = { id: c.id };
      if (c.name != null) clip.name = c.name;
      clip.length = c.length;
      clip.loop = !!c.loop;
      if (c.fps != null) clip.fps = c.fps;
      if (c.step && c.step > 1) clip.step = c.step;
      clip.tracks = (c.tracks || []).map((tr) => {
        const t = { target: tr.target, keys: (tr.keys || []).map((k) => {
          const key = { f: k.f, v: k.v };
          if (k.interp) key.interp = k.interp;
          if (k.ease != null) key.ease = k.ease;
          return key;
        }) };
        if (tr.base != null) t.base = tr.base;
        if (tr.modifiers && tr.modifiers.length) t.modifiers = tr.modifiers;
        if (tr.mute) t.mute = true;
        return t;
      });
      if (c.meta && Object.keys(c.meta).length) clip.meta = c.meta;
      return clip;
    }),
  };
  if (parsed.meta && Object.keys(parsed.meta).length) out.meta = parsed.meta;
  return JSON.stringify(out, null, 2) + '\n';
}

export function parseJointTarget(target) {
  const m = TARGET_RE.exec(String(target || ''));
  if (!m) return null;
  return { joint: m[1], prop: m[2] };
}

export function jointTarget(jointId, prop) {
  if (!JOINT_PROPS.includes(prop)) throw new Anim3dError('bad-channel', `unknown joint channel "${prop}" (use ${JOINT_PROPS.join(', ')})`);
  return `joint:${jointId}.${prop}`;
}

export function findClip(anim, ref) {
  return (anim?.clips || []).find((c) => c.id === ref || c.name === ref) || null;
}

/** Clip time for playhead frame f: loops wrap, non-loop clips clamp, step quantises. */
export function clipFrame(clip, f) {
  const len = clip?.length || 1;
  let t = clip?.loop ? ((f % len) + len) % len : Math.max(0, Math.min(len, f));
  if (clip?.step && clip.step > 1) t = Math.floor(t / clip.step) * clip.step;
  return t;
}

/** Sample every unmuted track of a clip at frame f: { target: value }. */
export function sampleClip(clip, f, ctx = {}) {
  const noWrap = ctx.wrap === false;
  let t;
  if (noWrap) {
    const len = clip?.length || 1;
    t = Math.max(0, Math.min(len, f));
    if (clip?.step && clip.step > 1) t = Math.floor(t / clip.step) * clip.step;
  } else t = clipFrame(clip, f);
  const out = {};
  for (const tr of clip?.tracks || []) {
    if (!tr || !tr.target || tr.mute) continue;
    out[tr.target] = evalTrack(tr, t, ctx);
  }
  return out;
}

/** Validate an anim3d document; with `rig`, joint ids must exist in the skeleton. */
export function validateAnim3d(animInput, rig = null) {
  const errors = [], warnings = [];
  const err = (code, path, message, extra = {}) => errors.push({ code, path, message, ...extra });
  const warn = (code, path, message, extra = {}) => warnings.push({ code, path, message, ...extra });
  const rawFps = animInput && typeof animInput === 'object' && !Array.isArray(animInput) ? animInput.fps : undefined;
  let anim;
  try { anim = parseAnim3d(animInput); } catch (e) { err(e.code || 'bad-anim3d', 'anim', e.message); return { ok: false, errors, warnings }; }
  if ((rawFps != null && (!isNum(rawFps) || rawFps <= 0)) || !isNum(anim.fps) || anim.fps <= 0) err('bad-fps', 'fps', 'fps must be a positive number');
  const jointIds = rig ? new Set((rig.skeleton?.joints || []).map((j) => j.id)) : null;
  const clipIds = new Set();
  anim.clips.forEach((clip, ci) => {
    const path = `clips[${ci}]`;
    if (!clip || typeof clip !== 'object') { err('bad-clip', path, 'clip must be an object'); return; }
    if (typeof clip.id !== 'string' || !clip.id) err('bad-clip-id', path, 'clip needs a non-empty id');
    else if (clipIds.has(clip.id)) err('duplicate-clip', path, `duplicate clip id "${clip.id}"`);
    else clipIds.add(clip.id);
    if (!isNum(clip.length) || clip.length <= 0) err('bad-clip-length', path, `clip "${clip.id}" needs a positive length`);
    if (clip.loop != null && typeof clip.loop !== 'boolean') err('bad-clip-loop', path, `clip "${clip.id}" loop must be true or false`);
    if (clip.step != null && (!isNum(clip.step) || clip.step < 1)) err('bad-clip-step', path, `clip "${clip.id}" step must be >= 1`);
    const targets = new Set();
    (clip.tracks || []).forEach((tr, ti) => {
      const tp = `${path}.tracks[${ti}]`;
      if (!tr || typeof tr !== 'object') { err('bad-track', tp, 'track must be an object'); return; }
      const parsed = parseJointTarget(tr.target);
      if (!parsed) err('bad-target', tp, `bad target "${tr.target}" (use joint:<id>.<${JOINT_PROPS.join('|')}>)`);
      else {
        if (jointIds && !jointIds.has(parsed.joint)) err('unknown-joint', tp, `track targets unknown joint "${parsed.joint}"`);
        if (targets.has(tr.target)) warn('duplicate-track', tp, `duplicate track for "${tr.target}"`);
        targets.add(tr.target);
      }
      if (!Array.isArray(tr.keys)) { err('bad-keys', tp, 'track needs a keys array'); return; }
      if (!tr.keys.length) warn('empty-track', tp, `track "${tr.target}" has no keys`);
      tr.keys.forEach((k, ki) => {
        const kp = `${tp}.keys[${ki}]`;
        if (!k || typeof k !== 'object') { err('bad-key', kp, 'key must be {f, v}'); return; }
        if (!isNum(k.f)) err('bad-key', kp, 'key frame f must be a finite number');
        if (!isNum(k.v)) err('bad-key', kp, 'key value v must be a finite number');
        if (k.interp != null && !INTERPS.has(k.interp)) err('bad-interp', kp, `unknown interpolation "${k.interp}"`);
        if (k.ease != null) {
          const ok = Array.isArray(k.ease) ? k.ease.length === 4 && k.ease.every(isNum) : EASE_NAMES.includes(k.ease);
          if (!ok) err('bad-ease', kp, `unknown ease ${JSON.stringify(k.ease)} (use ${EASE_NAMES.join(', ')} or [x1,y1,x2,y2])`);
        }
      });
      if (tr.modifiers != null && !Array.isArray(tr.modifiers)) err('bad-modifiers', tp, 'modifiers must be an array');
    });
  });
  return { ok: errors.length === 0, errors, warnings };
}

export function listJointChannels(rig) {
  const out = [];
  for (const j of rig?.skeleton?.joints || []) for (const p of JOINT_PROPS) out.push(jointTarget(j.id, p));
  return out;
}

/** Compact JSON-friendly summary of the clips in an anim3d document. */
export function describeAnim3d(anim) {
  const parsed = anim ? parseAnim3d(anim) : createAnim3d();
  return {
    format: parsed.format,
    fps: parsed.fps,
    clips: parsed.clips.map((c) => ({
      id: c.id,
      ...(c.name != null ? { name: c.name } : {}),
      length: c.length,
      loop: !!c.loop,
      fps: c.fps ?? parsed.fps,
      ...(c.step ? { step: c.step } : {}),
      tracks: (c.tracks || []).map((t) => ({ target: t.target, keys: (t.keys || []).length })),
    })),
  };
}
