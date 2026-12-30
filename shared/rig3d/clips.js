// anim3d.json: clips of joint, parameter, shape and switch channels for a 3D rig.
// Format: cosprite/anim3d@1.
//
// Channel targets are:
//   joint:<id>.<rx|ry|rz|tx|ty|tz|sx|sy|sz>  rotation/translation offsets, scale multipliers
//   param:<id>                               a named rig parameter (clamped to its range)
//   shape:<node>.<name>                      a blend shape weight (0..1)
//   switch:<id>.active                       which node variant a switch shows (stepped)
// Rotation channels are Euler degree offsets from the joint's bind rotation (X then Y then Z),
// translation channels are unit offsets from bind translation, and scale channels multiply bind
// scale (neutral 1). Scalar curve evaluation is shared with the 2D rig through shared/rig/curves.js.
import { evalTrack, EASES } from '../rig/curves.js';
import { mapValue } from '../rig/clips.js';

export const ANIM3D_FORMAT = 'cosprite/anim3d@1';
export const JOINT_PROPS = ['rx', 'ry', 'rz', 'tx', 'ty', 'tz', 'sx', 'sy', 'sz'];
const JOINT_TARGET_RE = /^joint:(.+)\.((?:r|t|s)[xyz])$/;
const SHAPE_TARGET_RE = /^shape:(.+)\.([^.]+)$/;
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
      if (c.style) clip.style = c.style;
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

/** Channel target named by a face role entry: a target string or { target | param | shape | switch }. */
export function faceRoleTarget(entry) {
  if (typeof entry === 'string') return entry;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  if (typeof entry.target === 'string') return entry.target;
  if (typeof entry.param === 'string') return `param:${entry.param}`;
  if (typeof entry.shape === 'string') return `shape:${entry.shape}`;
  if (typeof entry.switch === 'string') {
    const id = entry.switch;
    return id.endsWith('.active') ? `switch:${id}` : `switch:${id}.active`;
  }
  return null;
}

export function parseTarget(target) {
  const s = String(target || '');
  let m = JOINT_TARGET_RE.exec(s);
  if (m) return { kind: 'joint', joint: m[1], id: m[1], prop: m[2] };
  m = /^param:(.+)$/.exec(s);
  if (m) return { kind: 'param', id: m[1], prop: null };
  m = SHAPE_TARGET_RE.exec(s);
  if (m) return { kind: 'shape', node: m[1], id: m[1], name: m[2] };
  m = /^switch:(.+)$/.exec(s);
  if (m) {
    let id = m[1];
    if (id.endsWith('.active')) id = id.slice(0, -'.active'.length);
    if (!id) return null;
    return { kind: 'switch', id, prop: 'active' };
  }
  return null;
}

export function parseJointTarget(target) {
  const t = parseTarget(target);
  return t && t.kind === 'joint' ? { joint: t.joint, prop: t.prop } : null;
}

export function jointTarget(jointId, prop) {
  if (!JOINT_PROPS.includes(prop)) throw new Anim3dError('bad-channel', `unknown joint channel "${prop}" (use ${JOINT_PROPS.join(', ')})`);
  return `joint:${jointId}.${prop}`;
}

export function findClip(anim, ref) {
  return (anim?.clips || []).find((c) => c.id === ref || c.name === ref) || null;
}

/** Effective clip rate in frames per second: clip override, then anim default, then 24. */
export function clipFps(clip, anim = null) {
  const fps = clip?.fps ?? anim?.fps ?? 24;
  return isNum(fps) && fps > 0 ? fps : 24;
}

/** Integer frames baked for a clip: 0 through the clip length inclusive. */
export function clipBakeFrames(clip) {
  const length = Math.max(1, Math.round(Number(clip?.length) || 0));
  const frames = [];
  for (let f = 0; f <= length; f++) frames.push(f);
  return frames;
}

/** Deterministic export timestamps in seconds for a clip's baked frames. */
export function clipTimes(clip, fps = clipFps(clip)) {
  const rate = isNum(fps) && fps > 0 ? fps : 24;
  return clipBakeFrames(clip).map((f) => f / rate);
}

/** Clip time for playhead frame f: loops wrap, non-loop clips clamp, step quantises. */
export function clipFrame(clip, f) {
  const len = clip?.length || 1;
  let t = clip?.loop ? ((f % len) + len) % len : Math.max(0, Math.min(len, f));
  if (clip?.step && clip.step > 1) t = Math.floor(t / clip.step) * clip.step;
  return t;
}

function sampleTrack(tr, t, ctx) {
  const kind = parseTarget(tr.target)?.kind;
  if (kind === 'switch' && (tr.keys || []).some((k) => isNum(k.v))) {
    // Numeric switch values are variant indices, not interpolated weights.
    const keys = (tr.keys || []).map((k, i) => ({ ...k, interp: i < tr.keys.length - 1 ? 'step' : k.interp }));
    return evalTrack({ ...tr, keys }, t, ctx);
  }
  return evalTrack(tr, t, ctx);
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
    out[tr.target] = sampleTrack(tr, t, ctx);
  }
  return out;
}

/** Piecewise-linear parameter drivers for 3D channels (params clamp to their range). */
export function applyDrivers(rig, channels) {
  const out = { ...channels };
  const params = {};
  const list = Array.isArray(rig?.params) ? rig.params : [];
  for (const p of list) {
    if (!p || !p.id) continue;
    const raw = channels['param:' + p.id];
    const v = typeof raw === 'number' ? raw : (p.default ?? 0);
    params[p.id] = Math.max(p.min ?? -Infinity, Math.min(p.max ?? Infinity, v));
  }
  for (const p of list) {
    if (!p || !p.id) continue;
    const x = params[p.id];
    for (const d of p.drive || []) {
      let y;
      if (d.map) y = mapValue(d.map, x);
      else y = x * (d.factor ?? 1) + (d.offset || 0);
      if (y === undefined) continue;
      const t = parseTarget(d.target);
      if (!t) continue;
      if (typeof y !== 'number') {
        // A swap from a parameter left at its default must not hide the clip's own swap keys.
        if (typeof channels['param:' + p.id] !== 'number' && out[d.target] !== undefined) continue;
        out[d.target] = y;
        continue;
      }
      const isScale = t.kind === 'joint' && ['sx', 'sy', 'sz'].includes(t.prop);
      const prev = out[d.target];
      if (isScale) out[d.target] = (typeof prev === 'number' ? prev : 1) * y;
      else out[d.target] = (typeof prev === 'number' ? prev : 0) + y;
    }
  }
  for (const p of list) if (p && p.id) out['param:' + p.id] = params[p.id];
  return { channels: out, params };
}

function resolveNodeRef(model, ref) {
  if (Number.isInteger(ref)) return ref;
  if (typeof ref !== 'string' || !ref.trim()) return -1;
  const nodes = model?.nodes;
  if (Array.isArray(nodes)) {
    const byName = nodes.findIndex((n) => n && n.name === ref);
    if (byName >= 0) return byName;
    if (/^\d+$/.test(ref)) { const i = Number(ref); if (i >= 0 && i < nodes.length) return i; }
    return -1;
  }
  return /^\d+$/.test(ref) ? Number(ref) : null;
}

function shapeMatches(rig, model, nodeRef, name) {
  const resolved = resolveNodeRef(model, nodeRef);
  for (const s of rig?.shapes || []) {
    if (!s || s.name !== name) continue;
    // Without the mesh, only the shape name can be checked.
    if (!model) return true;
    if (resolved != null && resolved !== -1 && resolveNodeRef(model, s.node) === resolved) return true;
    if (String(s.node) === String(nodeRef)) return true;
  }
  return false;
}

function switchMatches(rig, model, id) {
  for (const sw of rig?.switches || []) {
    if (!sw) continue;
    if (sw.id === id || String(sw.node) === String(id)) return true;
    if (Array.isArray(model?.nodes) && sw.node != null && model.nodes[sw.node]?.name === id) return true;
  }
  return false;
}

/** Validate an anim3d document; with `rig` (and optionally `model`), targets must exist. */
export function validateAnim3d(animInput, rig = null, model = null) {
  const errors = [], warnings = [];
  const err = (code, path, message, extra = {}) => errors.push({ code, path, message, ...extra });
  const warn = (code, path, message, extra = {}) => warnings.push({ code, path, message, ...extra });
  const rawFps = animInput && typeof animInput === 'object' && !Array.isArray(animInput) ? animInput.fps : undefined;
  let anim;
  try { anim = parseAnim3d(animInput); } catch (e) { err(e.code || 'bad-anim3d', 'anim', e.message); return { ok: false, errors, warnings }; }
  if ((rawFps != null && (!isNum(rawFps) || rawFps <= 0)) || !isNum(anim.fps) || anim.fps <= 0) err('bad-fps', 'fps', 'fps must be a positive number');
  const jointIds = rig ? new Set((rig.skeleton?.joints || []).map((j) => j.id)) : null;
  const paramIds = rig ? new Set((rig.params || []).map((p) => p?.id).filter(Boolean)) : null;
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
    if (clip.style != null && (typeof clip.style !== 'string' || !clip.style.trim())) err('bad-clip-style', path, `clip "${clip.id}" style must be a non-empty string`);
    const targets = new Set();
    (clip.tracks || []).forEach((tr, ti) => {
      const tp = `${path}.tracks[${ti}]`;
      if (!tr || typeof tr !== 'object') { err('bad-track', tp, 'track must be an object'); return; }
      const parsed = parseTarget(tr.target);
      if (!parsed) err('bad-target', tp, `bad target "${tr.target}" (use joint:<id>.<${JOINT_PROPS.join('|')}>, param:<id>, shape:<node>.<name> or switch:<id>.active)`);
      else {
        if (parsed.kind === 'joint') {
          if (jointIds && !jointIds.has(parsed.joint)) err('unknown-joint', tp, `track targets unknown joint "${parsed.joint}"`);
        } else if (parsed.kind === 'param') {
          if (rig && !paramIds.has(parsed.id)) err('unknown-param', tp, `track targets unknown parameter "${parsed.id}"`);
        } else if (parsed.kind === 'shape') {
          if (rig && !shapeMatches(rig, model, parsed.node, parsed.name)) err('unknown-shape', tp, `track targets unknown shape "${parsed.node}.${parsed.name}"`);
        } else if (parsed.kind === 'switch') {
          if (rig && !switchMatches(rig, model, parsed.id)) err('unknown-switch', tp, `track targets unknown switch "${parsed.id}"`);
        }
        if (targets.has(tr.target)) warn('duplicate-track', tp, `duplicate track for "${tr.target}"`);
        targets.add(tr.target);
      }
      if (!Array.isArray(tr.keys)) { err('bad-keys', tp, 'track needs a keys array'); return; }
      if (!tr.keys.length) warn('empty-track', tp, `track "${tr.target}" has no keys`);
      const isSwitch = parsed?.kind === 'switch';
      tr.keys.forEach((k, ki) => {
        const kp = `${tp}.keys[${ki}]`;
        if (!k || typeof k !== 'object') { err('bad-key', kp, 'key must be {f, v}'); return; }
        if (!isNum(k.f)) err('bad-key', kp, 'key frame f must be a finite number');
        if (isSwitch) {
          if (typeof k.v !== 'string' && !isNum(k.v)) err('bad-key', kp, 'switch key value v must be a string or variant index');
        } else if (!isNum(k.v)) err('bad-key', kp, 'key value v must be a finite number');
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

/** Every channel a rig can animate, including parameters, shapes and switches. */
export function listChannels(rig, model = null) {
  const out = listJointChannels(rig);
  for (const p of rig?.params || []) if (p?.id) out.push(`param:${p.id}`);
  const nodes = model?.nodes || [];
  for (const s of rig?.shapes || []) {
    if (!s || !s.name) continue;
    const node = Number.isInteger(s.node) ? (nodes[s.node]?.name ?? s.node) : s.node;
    out.push(`shape:${node}.${s.name}`);
  }
  for (const sw of rig?.switches || []) if (sw?.id) out.push(`switch:${sw.id}.active`);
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
      ...(c.style ? { style: c.style } : {}),
      tracks: (c.tracks || []).map((t) => ({ target: t.target, keys: (t.keys || []).length })),
    })),
  };
}
