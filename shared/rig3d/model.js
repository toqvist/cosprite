// rig3d.json: skeleton and skin metadata sidecar for a glTF mesh.
//
// The glTF file remains the source of mesh geometry, materials, skin weights (JOINTS_0/WEIGHTS_0)
// and inverse bind matrices. This sidecar names the joints, their parent chain and roles, and adds
// IK, constraints and controls. Format: cosprite/rig3d@1.
import { parseTarget, faceRoleTarget } from './clips.js';

export const RIG3D_FORMAT = 'cosprite/rig3d@1';
export const JOINT_CHANNELS = ['rx', 'ry', 'rz', 'tx', 'ty', 'tz', 'sx', 'sy', 'sz'];
export const CONSTRAINT_TYPES = ['aim', 'limit', 'copy', 'transform'];
export const ROLE_NAMES = ['root', 'hips', 'spine', 'head', 'arm_l', 'arm_r', 'leg_l', 'leg_r'];

export class Rig3dError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'Rig3dError';
    this.code = code;
  }
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isVec = (v, n) => Array.isArray(v) && v.length === n && v.every(isNum);
const isQuat = (v) => isVec(v, 4) && Math.hypot(v[0], v[1], v[2], v[3]) > 1e-12;
const isOffset = (v) => isNum(v) || isVec(v, 3) || isQuat(v);
const isBend = (v) => (typeof v === 'string' && v.trim().length > 0) || (isVec(v, 3) && Math.hypot(v[0], v[1], v[2]) > 1e-12);

export function createRig3d(opts = {}) {
  const rig = {
    format: RIG3D_FORMAT,
    gltf: opts.gltf || null,
    skeleton: { joints: [], roles: {} },
    ik: [],
    constraints: [],
    controls: [],
    meta: {},
  };
  if (opts.meta) rig.meta = { ...opts.meta };
  return rig;
}

/** Parse a rig3d document (string or object). Throws Rig3dError on wrong format or JSON. */
export function parseRig3d(input) {
  let doc = input;
  if (typeof input === 'string') {
    try { doc = JSON.parse(input); } catch (e) { throw new Rig3dError('bad-json', `invalid rig3d JSON: ${e.message}`); }
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Rig3dError('bad-rig3d', 'rig3d must be a JSON object');
  if (doc.format !== RIG3D_FORMAT) {
    throw new Rig3dError('bad-format', `expected format "${RIG3D_FORMAT}" (found ${JSON.stringify(doc.format ?? null)})`);
  }
  if (!doc.skeleton || typeof doc.skeleton !== 'object') doc.skeleton = { joints: [], roles: {} };
  if (!Array.isArray(doc.skeleton.joints)) doc.skeleton.joints = [];
  if (!doc.skeleton.roles || typeof doc.skeleton.roles !== 'object') doc.skeleton.roles = {};
  if (!Array.isArray(doc.ik)) doc.ik = [];
  if (!Array.isArray(doc.constraints)) doc.constraints = [];
  if (!Array.isArray(doc.controls)) doc.controls = [];
  if (!doc.meta || typeof doc.meta !== 'object') doc.meta = {};
  return doc;
}

function orderedRig(doc) {
  const skel = doc.skeleton || {};
  const out = {
    format: doc.format,
    ...(doc.gltf != null ? { gltf: doc.gltf } : {}),
    skeleton: {
      joints: (skel.joints || []).map((j) => {
        const o = { id: j.id };
        if (j.name != null) o.name = j.name;
        if (j.node != null) o.node = j.node;
        o.parent = j.parent ?? null;
        if (j.bind) o.bind = j.bind;
        if (j.length != null) o.length = j.length;
        if (j.control) o.control = true;
        return o;
      }),
      roles: skel.roles || {},
    },
  };
  if (Array.isArray(doc.ik) && doc.ik.length) out.ik = doc.ik;
  if (Array.isArray(doc.constraints) && doc.constraints.length) out.constraints = doc.constraints;
  if (Array.isArray(doc.controls) && doc.controls.length) out.controls = doc.controls;
  if (Array.isArray(doc.springs) && doc.springs.length) out.springs = doc.springs;
  if (Array.isArray(doc.params) && doc.params.length) out.params = doc.params;
  if (Array.isArray(doc.shapes) && doc.shapes.length) out.shapes = doc.shapes;
  if (Array.isArray(doc.switches) && doc.switches.length) out.switches = doc.switches;
  if (doc.meta && Object.keys(doc.meta).length) out.meta = doc.meta;
  return out;
}

export function stringifyRig3d(doc) {
  const rig = parseRig3d(doc);
  return JSON.stringify(orderedRig(rig), null, 2) + '\n';
}

/** Alias used by the editor/CLI when creating a rig beside a model file. */
export function rig3dForModel(gltfName) {
  return createRig3d({ gltf: gltfName || null });
}

/** Bind TRS for a joint: explicit `bind` fields win, then the glTF node TRS, then identity. */
export function jointBind(joint, node = null) {
  const b = joint?.bind || {};
  const t = isVec(b.t, 3) ? [...b.t] : node && isVec(node.translation, 3) ? [...node.translation] : [0, 0, 0];
  const r = isQuat(b.r) ? [...b.r] : node && isQuat(node.rotation) ? [...node.rotation] : [0, 0, 0, 1];
  const s = isVec(b.s, 3) ? [...b.s] : node && isVec(node.scale, 3) ? [...node.scale] : [1, 1, 1];
  return { t, r, s };
}

function resolveModelNodeRef(model, ref) {
  if (Number.isInteger(ref)) {
    if (ref < 0) return -1;
    const nodes = model?.nodes;
    if (Array.isArray(nodes) && ref >= nodes.length) return -1;
    return ref;
  }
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

function roleIds(value) {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter((v) => typeof v === 'string');
  return null;
}

function shapeTargetExists(rig, target, model) {
  const shapes = Array.isArray(rig?.shapes) ? rig.shapes : [];
  return shapes.some((s) => {
    if (!s || s.name !== target.name) return false;
    if (String(s.node) === String(target.node)) return true;
    if (!model) return true;
    const a = resolveModelNodeRef(model, s.node), b = resolveModelNodeRef(model, target.node);
    return a != null && a !== -1 && a === b;
  });
}

function switchTargetExists(rig, target, model) {
  const switches = Array.isArray(rig?.switches) ? rig.switches : [];
  return switches.some((sw) => sw && (
    sw.id === target.id || String(sw.node) === String(target.id) ||
    (Array.isArray(model?.nodes) && sw.node != null && model.nodes[sw.node]?.name === target.id)
  ));
}

/** Validate skeleton.roles.face against the rig's joints, parameters, shapes and switches. */
export function validateFaceRole(role, rig, model = null) {
  const errors = [];
  const err = (code, path, message) => errors.push({ code, path, message });
  if (!role || typeof role !== 'object' || Array.isArray(role)) {
    err('bad-face', 'skeleton.roles.face', 'face role must be an object naming blink, mouth, brows or turn channels');
    return errors;
  }
  const ids = new Set((rig?.skeleton?.joints || []).map((j) => j?.id).filter(Boolean));
  const paramIds = new Set((rig?.params || []).map((p) => p?.id).filter(Boolean));
  const checkTarget = (path, entry) => {
    const target = faceRoleTarget(entry);
    if (!target) { err('bad-face-target', path, 'face entry needs a channel target'); return null; }
    const t = parseTarget(target);
    if (!t) { err('bad-face-target', path, `bad face target "${target}"`); return null; }
    if (t.kind === 'joint') {
      if (!ids.has(t.joint)) err('face-target-unknown', path, `face target "${target}" references unknown joint "${t.joint}"`);
    } else if (t.kind === 'param') {
      if (!paramIds.has(t.id)) err('face-target-unknown', path, `face target "${target}" references unknown parameter "${t.id}"`);
    } else if (t.kind === 'shape') {
      if (!shapeTargetExists(rig, t, model)) err('face-target-unknown', path, `face target "${target}" references unknown shape "${t.node}.${t.name}"`);
    } else if (t.kind === 'switch') {
      if (!switchTargetExists(rig, t, model)) err('face-target-unknown', path, `face target "${target}" references unknown switch "${t.id}"`);
    }
    return t;
  };
  const checkValue = (path, t, value, what) => {
    if (!t) return;
    if (t.kind === 'switch') {
      if (typeof value !== 'string') err('bad-face-value', path, `${what} must be a string for a switch target`);
    } else if (!isNum(value)) err('bad-face-value', path, `${what} must be a finite number`);
  };
  if (role.blink != null) {
    const path = 'skeleton.roles.face.blink';
    if (typeof role.blink !== 'object' || Array.isArray(role.blink)) err('bad-face', path, 'blink must be an object { target, open, closed, half? }');
    else {
      const b = role.blink;
      const t = checkTarget(path, b);
      if (b.open === undefined) err('bad-face-value', path, 'blink needs open');
      else checkValue(path, t, b.open, 'blink open');
      if (b.closed === undefined) err('bad-face-value', path, 'blink needs closed');
      else checkValue(path, t, b.closed, 'blink closed');
      if (b.half != null) checkValue(path, t, b.half, 'blink half');
    }
  }
  if (role.mouth != null) {
    const path = 'skeleton.roles.face.mouth';
    if (typeof role.mouth !== 'object' || Array.isArray(role.mouth)) err('bad-face', path, 'mouth must be an object { target, visemes }');
    else {
      const m = role.mouth;
      const t = checkTarget(path, m);
      if (!m.visemes || typeof m.visemes !== 'object' || Array.isArray(m.visemes)) err('bad-face-visemes', path, 'mouth needs a visemes object');
      else {
        if (!Object.prototype.hasOwnProperty.call(m.visemes, 'rest')) err('bad-face-visemes', path, 'mouth visemes need a "rest" value');
        for (const [name, value] of Object.entries(m.visemes)) checkValue(path, t, value, `mouth viseme "${name}"`);
      }
    }
  }
  for (const key of ['brows', 'turn']) {
    if (role[key] != null) checkTarget(`skeleton.roles.face.${key}`, role[key]);
  }
  return errors;
}

/**
 * Structured validation of a rig3d document. `model` (a loaded mesh) enables checks that the
 * joint node indices exist in the glTF file.
 */
export function validateRig3d(rigInput, { model = null } = {}) {
  const errors = [], warnings = [];
  const err = (code, path, message, extra = {}) => errors.push({ code, path, message, ...extra });
  const warn = (code, path, message, extra = {}) => warnings.push({ code, path, message, ...extra });
  let rig;
  try { rig = parseRig3d(rigInput); } catch (e) { err(e.code || 'bad-rig3d', 'rig', e.message); return { ok: false, errors, warnings }; }

  if (typeof rig.gltf !== 'string' || !rig.gltf.trim()) err('missing-gltf', 'gltf', 'rig must name its glTF file in "gltf"');
  else if (/^([a-zA-Z][a-zA-Z0-9+.-]*:|\/|\\)/.test(rig.gltf) || rig.gltf.split(/[\\/]/).includes('..')) {
    err('bad-gltf-path', 'gltf', `gltf must be a sibling file name, not an absolute or escaping path: ${rig.gltf}`);
  }

  const nodes = model?.nodes || null;
  const joints = rig.skeleton.joints;
  const ids = new Map();
  joints.forEach((j, i) => {
    const path = `skeleton.joints[${i}]`;
    if (!j || typeof j !== 'object') { err('bad-joint', path, 'joint must be an object'); return; }
    if (typeof j.id !== 'string' || !j.id.trim()) err('bad-joint-id', path, 'joint id must be a non-empty string');
    else if (ids.has(j.id)) err('duplicate-joint', path, `duplicate joint id "${j.id}"`);
    else ids.set(j.id, j);
    if (j.node != null) {
      if (!Number.isInteger(j.node) || j.node < 0) err('bad-joint-node', path, `joint "${j.id}" node must be a non-negative integer`);
      else if (nodes && j.node >= nodes.length) err('joint-node-missing', path, `joint "${j.id}" references missing glTF node ${j.node}`);
    } else {
      err('missing-joint-node', path, `joint "${j.id}" has no glTF node index`);
    }
    if (j.bind != null) {
      if (typeof j.bind !== 'object') err('bad-bind', path, `joint "${j.id}" bind must be {t,r,s}`);
      else {
        if (j.bind.t != null && !isVec(j.bind.t, 3)) err('bad-bind', path, `joint "${j.id}" bind.t must be 3 numbers`);
        if (j.bind.r != null && !isQuat(j.bind.r)) err('bad-bind', path, `joint "${j.id}" bind.r must be a non-zero quaternion [x,y,z,w]`);
        if (j.bind.s != null && !isVec(j.bind.s, 3)) err('bad-bind', path, `joint "${j.id}" bind.s must be 3 numbers`);
      }
    }
    if (j.length != null && (!isNum(j.length) || j.length < 0)) err('bad-joint-length', path, `joint "${j.id}" length must be a non-negative number`);
  });
  const nodeToJoint = new Map();
  joints.forEach((j, i) => {
    if (!j || typeof j !== 'object') return;
    if (j.node != null && Number.isInteger(j.node)) {
      if (nodeToJoint.has(j.node)) err('duplicate-joint-node', `skeleton.joints[${i}]`, `node ${j.node} is used by joints "${nodeToJoint.get(j.node)}" and "${j.id}"`);
      else nodeToJoint.set(j.node, j.id);
    }
    if (j.parent != null) {
      if (!ids.has(j.parent)) err('parent-unknown', `skeleton.joints[${i}]`, `joint "${j.id}" has unknown parent "${j.parent}"`);
      else if (j.parent === j.id) err('joint-cycle', `skeleton.joints[${i}]`, `joint "${j.id}" is its own parent`);
    }
  });
  // cycles through longer parent chains
  for (const [id] of ids) {
    const seen = new Set();
    let cur = id;
    while (cur != null) {
      if (seen.has(cur)) { err('joint-cycle', `skeleton.joints`, `joint parent chain has a cycle at "${id}"`); break; }
      seen.add(cur);
      cur = ids.get(cur)?.parent ?? null;
    }
  }

  const roles = rig.skeleton.roles || {};
  for (const [role, value] of Object.entries(roles)) {
    if (role === 'ground') { if (!isNum(value)) warn('bad-role', `skeleton.roles.${role}`, 'ground should be a number'); continue; }
    if (role === 'facing') continue;
    if (role === 'face') continue;
    const list = roleIds(value);
    if (list == null) { warn('bad-role', `skeleton.roles.${role}`, `role "${role}" should name a joint or a list of joints`); continue; }
    for (const r of list) {
      if (!ids.has(r)) err('role-unknown', `skeleton.roles.${role}`, `role "${role}" references unknown joint "${r}"`);
    }
  }
  for (const role of ['root', 'hips']) {
    if (!roles[role] && joints.length > 0) warn('missing-role', `skeleton.roles`, `no "${role}" role is assigned`);
  }

  (rig.ik || []).forEach((ik, i) => {
    const path = `ik[${i}]`;
    if (!ik || typeof ik !== 'object') { err('bad-ik', path, 'IK solver must be an object'); return; }
    if (typeof ik.id !== 'string' || !ik.id) err('bad-ik', path, 'IK needs an id');
    const bones = ik.joints || ik.bones;
    if (!Array.isArray(bones) || bones.length < 2) err('bad-ik', path, `IK "${ik.id}" needs at least two joints`);
    else {
      for (const b of bones) if (!ids.has(b)) err('ik-joint', path, `IK "${ik.id}" uses unknown joint "${b}"`);
      for (let k = 1; k < bones.length; k++) {
        const prev = ids.get(bones[k - 1]);
        const cur = ids.get(bones[k]);
        if (prev && cur && cur.parent !== prev.id) {
          err('ik-chain', path, `IK "${ik.id}" chain must be ordered root to tip: "${cur.id}" is not a child of "${prev.id}"`);
        }
      }
    }
    if (typeof ik.target === 'string') {
      if (!ids.has(ik.target)) err('ik-target', path, `IK "${ik.id}" targets unknown joint "${ik.target}"`);
    } else if (!isVec(ik.target, 3)) err('ik-target', path, `IK "${ik.id}" target must be a joint id or [x,y,z]`);
    if (ik.tip != null && (typeof ik.tip !== 'string' || !ids.has(ik.tip))) err('ik-tip', path, `IK "${ik.id}" tip uses unknown joint "${ik.tip}"`);
    for (const key of ['bend', 'pole']) {
      const value = ik[key];
      if (value == null) continue;
      if (typeof value === 'string') {
        if (!ids.has(value)) err('bad-ik', path, `IK "${ik.id}" ${key} references unknown joint "${value}"`);
      } else if (!isBend(value)) err('bad-ik', path, `IK "${ik.id}" ${key} must be a non-zero [x,y,z] direction or a joint id`);
    }
    if (ik.mix != null && (!isNum(ik.mix) || ik.mix < 0 || ik.mix > 1)) err('bad-ik', path, `IK "${ik.id}" mix must be between 0 and 1`);
  });

  (rig.constraints || []).forEach((c, i) => {
    const path = `constraints[${i}]`;
    if (!c || typeof c !== 'object') { err('bad-constraint', path, 'constraint must be an object'); return; }
    if (!CONSTRAINT_TYPES.includes(c.type)) { err('bad-constraint', path, `unknown constraint type "${c.type}" (use aim, limit, copy or transform)`); return; }
    const target = c.joint ?? c.bone;
    if (!ids.has(target)) err('constraint-joint', path, `constraint references unknown joint "${target}"`);
    if (c.mix != null && (!isNum(c.mix) || c.mix < 0 || c.mix > 1)) err('constraint-mix', path, 'constraint mix must be between 0 and 1');
    if (c.type === 'limit') {
      if (!JOINT_CHANNELS.includes(c.channel)) err('constraint-channel', path, `constraint channel must be one of ${JOINT_CHANNELS.join(', ')}`);
      if (!isNum(c.min) || !isNum(c.max) || c.min > c.max) err('constraint-range', path, 'constraint needs finite min <= max');
    } else if (c.type === 'aim') {
      if (typeof c.target === 'string') {
        if (!ids.has(c.target)) err('constraint-target', path, `aim constraint targets unknown joint "${c.target}"`);
      } else if (!isVec(c.target, 3)) err('constraint-target', path, 'aim constraint needs a target joint id or [x,y,z]');
      if (c.offset != null && !isOffset(c.offset)) err('bad-constraint', path, 'aim constraint offset must be degrees, [x,y,z] Euler degrees or a quaternion [x,y,z,w]');
    } else if (c.type === 'copy') {
      if (typeof c.target !== 'string') err('constraint-target', path, 'copy constraint needs a target joint id');
      else if (!ids.has(c.target)) err('constraint-target', path, `copy constraint targets unknown joint "${c.target}"`);
      if (c.rotation != null && typeof c.rotation !== 'boolean') err('bad-constraint', path, 'copy constraint rotation must be true or false');
      if (c.position != null && typeof c.position !== 'boolean') err('bad-constraint', path, 'copy constraint position must be true or false');
      if (c.offset != null && !isOffset(c.offset)) err('bad-constraint', path, 'copy constraint offset must be degrees, [x,y,z] Euler degrees or a quaternion [x,y,z,w]');
    } else if (c.type === 'transform') {
      const source = c.source ?? c.target;
      if (typeof source !== 'string') err('constraint-source', path, 'transform constraint needs a source joint id');
      else if (!ids.has(source)) err('constraint-source', path, `transform constraint uses unknown joint "${source}"`);
      const from = c.from ?? 'rx';
      const to = c.to ?? 'rx';
      if (!JOINT_CHANNELS.includes(from)) err('constraint-channel', path, `transform source channel "${from}" must be one of ${JOINT_CHANNELS.join(', ')}`);
      if (!JOINT_CHANNELS.includes(to)) err('constraint-channel', path, `transform destination channel "${to}" must be one of ${JOINT_CHANNELS.join(', ')}`);
      if (c.factor != null && !isNum(c.factor)) err('bad-constraint', path, 'transform factor must be a finite number');
      if (c.offset != null && !isNum(c.offset)) err('bad-constraint', path, 'transform offset must be a finite number');
    }
  });

  (rig.controls || []).forEach((c, i) => {
    const path = `controls[${i}]`;
    if (!c || typeof c !== 'object' || !c.id) { err('bad-control', path, 'control needs an id'); return; }
    const j = c.joint ?? c.joints;
    const list = typeof j === 'string' ? [j] : Array.isArray(j) ? j : [];
    if (!list.length) err('bad-control', path, `control "${c.id}" needs a joint`);
    for (const id of list) if (!ids.has(id)) err('control-joint', path, `control "${c.id}" uses unknown joint "${id}"`);
  });

  const shapeRefs = new Set();
  if (rig.shapes !== undefined) {
    if (!Array.isArray(rig.shapes)) err('bad-shapes', 'shapes', 'shapes must be an array');
    else rig.shapes.forEach((s, i) => {
      const path = `shapes[${i}]`;
      if (!s || typeof s !== 'object' || Array.isArray(s)) { err('bad-shape', path, 'shape must be an object'); return; }
      const label = s.name ?? i;
      if (typeof s.name !== 'string' || !s.name.trim()) err('bad-shape-name', path, `shape "${label}" needs a non-empty name`);
      let nodeIndex = null;
      if (typeof s.node !== 'string' && !Number.isInteger(s.node)) err('shape-node', path, `shape "${label}" needs a glTF node index or name`);
      else {
        const resolved = resolveModelNodeRef(model, s.node);
        if (resolved === -1) err('shape-node', path, `shape "${label}" references unknown glTF node ${JSON.stringify(s.node)}`);
        else nodeIndex = resolved;
      }
      if (nodeIndex != null) {
        const key = `${nodeIndex}.${s.name}`;
        if (shapeRefs.has(key)) err('duplicate-shape', path, `duplicate shape "${key}"`);
        else shapeRefs.add(key);
      }
      if (!Array.isArray(s.deltas)) { err('bad-shape', path, `shape "${label}" needs a deltas array`); return; }
      let vertexCount = null;
      if (nodeIndex != null && Array.isArray(model?.primitives)) {
        vertexCount = 0;
        for (const p of model.primitives) if (p.nodeIndex === nodeIndex) vertexCount += Math.floor((p.localPositions || p.positions || []).length / 3);
      }
      s.deltas.forEach((d, di) => {
        const dp = `${path}.deltas[${di}]`;
        if (!Array.isArray(d) || d.length !== 4) { err('bad-shape-delta', dp, 'delta must be [vertexIndex, dx, dy, dz]'); return; }
        if (!Number.isInteger(d[0]) || d[0] < 0) err('shape-vertex', dp, 'vertex index must be a non-negative integer');
        else if (vertexCount != null && vertexCount > 0 && d[0] >= vertexCount) err('shape-vertex', dp, `vertex ${d[0]} is out of range (node has ${vertexCount} vertices)`);
        if (!isNum(d[1]) || !isNum(d[2]) || !isNum(d[3])) err('bad-shape-delta', dp, 'delta offsets must be finite numbers');
      });
    });
  }

  const switchIds = new Set();
  if (rig.switches !== undefined) {
    if (!Array.isArray(rig.switches)) err('bad-switches', 'switches', 'switches must be an array');
    else rig.switches.forEach((sw, i) => {
      const path = `switches[${i}]`;
      if (!sw || typeof sw !== 'object' || Array.isArray(sw)) { err('bad-switch', path, 'switch must be an object'); return; }
      const label = sw.id ?? i;
      if (typeof sw.id !== 'string' || !sw.id.trim()) err('bad-switch-id', path, `switch "${label}" needs a non-empty id`);
      else if (switchIds.has(sw.id)) err('duplicate-switch', path, `duplicate switch id "${sw.id}"`);
      else switchIds.add(sw.id);
      const resolved = sw.node == null ? -1 : resolveModelNodeRef(model, sw.node);
      if (resolved === -1) err('switch-node', path, `switch "${label}" references unknown glTF node ${JSON.stringify(sw.node ?? null)}`);
      if (sw.variants != null) {
        if (typeof sw.variants !== 'object' || Array.isArray(sw.variants)) err('bad-switch', path, `switch "${label}" variants must be an object mapping names to nodes`);
        else {
          const names = Object.keys(sw.variants);
          if (!names.length) err('bad-switch', path, `switch "${label}" needs at least one variant`);
          for (const [name, vref] of Object.entries(sw.variants)) {
            if (resolveModelNodeRef(model, vref) === -1) err('switch-node', `${path}.variants.${name}`, `switch "${label}" variant "${name}" references unknown glTF node ${JSON.stringify(vref)}`);
          }
          if (sw.active != null && (typeof sw.active !== 'string' || !names.includes(sw.active))) {
            err('switch-active', path, `switch "${label}" active "${sw.active}" is not one of ${names.join(', ')}`);
          }
        }
      } else {
        if (sw.active != null && typeof sw.active !== 'string') err('switch-active', path, `switch "${label}" active must be a string`);
        if (resolved >= 0 && Array.isArray(model?.nodes)) {
          const rawNode = model.json?.nodes?.[resolved] ?? model.nodes[resolved];
          const rawKids = rawNode?.children;
          const hasKids = (Array.isArray(rawKids) && rawKids.length > 0) || model.nodes.some((n) => n && n.parent === resolved);
          if (!hasKids) err('switch-node', path, `switch "${label}" node has no child nodes to switch between`);
        }
      }
    });
  }

  const shapeMatchesTarget = (t) => {
    if (!Array.isArray(rig.shapes)) return false;
    // Without the mesh, match the shape name alone.
    if (!model) return rig.shapes.some((s) => s && s.name === t.name);
    const resolved = resolveModelNodeRef(model, t.node);
    return rig.shapes.some((s) => s && s.name === t.name && (
      (resolved != null && resolved !== -1 && resolveModelNodeRef(model, s.node) === resolved) ||
      String(s.node) === String(t.node)
    ));
  };
  const switchMatchesTarget = (t) => Array.isArray(rig.switches) && rig.switches.some((sw) => sw && (
    sw.id === t.id || String(sw.node) === String(t.id) ||
    (Array.isArray(model?.nodes) && sw.node != null && model.nodes[sw.node]?.name === t.id)
  ));

  const paramIds = new Set();
  if (rig.params !== undefined) {
    if (!Array.isArray(rig.params)) err('bad-params', 'params', 'params must be an array');
    else {
      for (const p of rig.params) if (p && typeof p === 'object' && typeof p.id === 'string' && p.id.trim()) {
        if (paramIds.has(p.id)) err('duplicate-param', `params[${rig.params.indexOf(p)}]`, `duplicate parameter id "${p.id}"`);
        paramIds.add(p.id);
      }
      rig.params.forEach((p, i) => {
        const path = `params[${i}]`;
        if (!p || typeof p !== 'object' || Array.isArray(p)) { err('bad-param', path, 'parameter must be an object'); return; }
        const label = p.id ?? i;
        if (typeof p.id !== 'string' || !p.id.trim()) err('bad-param-id', path, `parameter "${label}" needs a non-empty id`);
        const min = p.min ?? -1, max = p.max ?? 1;
        if (!isNum(min)) err('bad-param-range', path, `parameter "${label}" min must be a finite number`);
        if (!isNum(max)) err('bad-param-range', path, `parameter "${label}" max must be a finite number`);
        const rangeOk = isNum(min) && isNum(max);
        if (rangeOk && min > max) err('param-range', path, `parameter "${label}" min ${min} is greater than max ${max}`);
        const def = p.default ?? (isNum(min) && isNum(max) ? Math.max(Math.min(min, max), Math.min(Math.max(min, max), 0)) : 0);
        if (!isNum(def)) err('bad-param-default', path, `parameter "${label}" default must be a finite number`);
        else if (rangeOk && min <= max && (def < min || def > max)) err('param-default', path, `parameter "${label}" default ${def} is outside ${min}..${max}`);
        if (p.step != null && (!isNum(p.step) || p.step <= 0)) err('bad-param-step', path, `parameter "${label}" step must be a positive number`);
        if (p.drive != null) {
          if (!Array.isArray(p.drive)) err('bad-drive', path, `parameter "${label}" drive must be an array`);
          else p.drive.forEach((d, di) => {
            const dp = `${path}.drive[${di}]`;
            if (!d || typeof d !== 'object' || Array.isArray(d)) { err('bad-drive', dp, 'drive entry must be an object'); return; }
            const t = parseTarget(d.target);
            if (!t) { err('bad-drive-target', dp, `bad drive target "${d.target}"`); return; }
            if (t.kind === 'joint') {
              if (!ids.has(t.joint)) err('drive-target-unknown', dp, `drive target "${d.target}" references unknown joint "${t.joint}"`);
            } else if (t.kind === 'param') {
              if (!paramIds.has(t.id)) err('drive-target-unknown', dp, `drive target "${d.target}" references unknown parameter "${t.id}"`);
            } else if (t.kind === 'shape') {
              if (!shapeMatchesTarget(t)) err('drive-target-unknown', dp, `drive target "${d.target}" references unknown shape "${t.node}.${t.name}"`);
            } else if (t.kind === 'switch') {
              if (!switchMatchesTarget(t)) err('drive-target-unknown', dp, `drive target "${d.target}" references unknown switch "${t.id}"`);
            } else err('bad-drive-target', dp, `unsupported drive target "${d.target}"`);
            if (d.map != null) {
              if (!Array.isArray(d.map) || d.map.length < 2) err('bad-drive-map', dp, 'drive map must have at least two [in, out] pairs');
              else d.map.forEach((pair, pi) => {
                const mp = `${dp}.map[${pi}]`;
                if (!Array.isArray(pair) || pair.length !== 2) { err('bad-drive-map', mp, 'map pair must be [in, out]'); return; }
                if (!isNum(pair[0])) err('bad-drive-map', mp, 'map input must be a finite number');
                if (t.kind === 'switch') { if (typeof pair[1] !== 'string') err('bad-drive-map', mp, 'switch map output must be a string'); }
                else if (!isNum(pair[1])) err('bad-drive-map', mp, 'map output must be a finite number');
              });
            } else {
              if (d.factor != null && !isNum(d.factor)) err('bad-drive', dp, 'drive factor must be a finite number');
              if (d.offset != null && !isNum(d.offset)) err('bad-drive', dp, 'drive offset must be a finite number');
            }
          });
        }
      });
    }
  }

  if (rig.springs !== undefined) {
    if (!Array.isArray(rig.springs)) err('bad-springs', 'springs', 'springs must be an array');
    else {
      const springIds = new Set();
      rig.springs.forEach((sp, i) => {
        const path = `springs[${i}]`;
        if (!sp || typeof sp !== 'object' || Array.isArray(sp)) { err('bad-spring', path, 'spring must be an object'); return; }
        const label = sp.id ?? i;
        if (typeof sp.id !== 'string' || !sp.id.trim()) err('bad-spring-id', path, `spring "${label}" needs a non-empty id`);
        else if (springIds.has(sp.id)) err('duplicate-spring', path, `duplicate spring id "${sp.id}"`);
        else springIds.add(sp.id);
        const springJoints = sp.joints ?? sp.bones;
        if (!Array.isArray(springJoints) || !springJoints.length) err('bad-spring', path, `spring "${label}" needs a non-empty joints list`);
        else for (const j of springJoints) {
          if (typeof j !== 'string' || !ids.has(j)) err('spring-joint', path, `spring "${label}" references unknown joint ${JSON.stringify(j)}`);
        }
        for (const key of ['stiffness', 'damping', 'gravity', 'inertia', 'mix', 'limit']) {
          if (sp[key] != null && !isNum(sp[key])) err('bad-spring', path, `spring "${label}" ${key} must be a finite number`);
        }
        if (isNum(sp.stiffness) && sp.stiffness < 0) err('bad-spring', path, `spring "${label}" stiffness must be non-negative`);
        if (isNum(sp.damping) && sp.damping < 0) err('bad-spring', path, `spring "${label}" damping must be non-negative`);
        if (isNum(sp.inertia) && sp.inertia < 0) err('bad-spring', path, `spring "${label}" inertia must be non-negative`);
        if (isNum(sp.mix) && (sp.mix < 0 || sp.mix > 1)) err('bad-spring', path, `spring "${label}" mix must be between 0 and 1`);
        if (isNum(sp.limit) && sp.limit < 0) err('bad-spring', path, `spring "${label}" limit must be non-negative`);
      });
    }
  }

  if (Object.prototype.hasOwnProperty.call(roles, 'face')) {
    for (const e of validateFaceRole(roles.face, rig, model)) errors.push(e);
  }

  return { ok: errors.length === 0, errors, warnings };
}

/**
 * Resolve role chain(s) onto existing joints. Returns the joint ids if all resolve, else [].
 * Useful for analysers and auto binders.
 */
export function roleChain(rig, role) {
  const value = rig?.skeleton?.roles?.[role];
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter((v) => typeof v === 'string');
  return [];
}

/** A compact JSON-friendly summary of a rig for info output. */
export function describeRig3d(rig, model = null) {
  const parsed = parseRig3d(rig);
  const joints = parsed.skeleton.joints;
  const byId = new Map(joints.map((j) => [j.id, j]));
  const depth = (j) => {
    let d = 0, cur = j;
    const seen = new Set();
    while (cur?.parent != null && byId.has(cur.parent) && !seen.has(cur.parent)) { seen.add(cur.parent); d++; cur = byId.get(cur.parent); }
    return d;
  };
  const nodeOf = (id) => (model?.nodes || []).find((n) => n.index === byId.get(id)?.node) || null;
  const text = stringifyRig3d(parsed);
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return {
    format: parsed.format,
    gltf: parsed.gltf,
    joints: joints.map((j) => ({
      id: j.id, name: j.name || j.id, node: j.node ?? null, parent: j.parent ?? null,
      depth: depth(j), bind: jointBind(j, nodeOf(j.id)), length: j.length ?? null,
    })),
    roles: parsed.skeleton.roles || {},
    ik: parsed.ik || [],
    constraints: parsed.constraints || [],
    controls: parsed.controls || [],
    springs: parsed.springs || [],
    params: parsed.params || [],
    shapes: parsed.shapes || [],
    switches: parsed.switches || [],
    hash: (h >>> 0).toString(16).padStart(8, '0'),
  };
}
