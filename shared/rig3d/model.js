// rig3d.json: skeleton and skin metadata sidecar for a glTF mesh.
//
// The glTF file remains the source of mesh geometry, materials, skin weights (JOINTS_0/WEIGHTS_0)
// and inverse bind matrices. This sidecar names the joints, their parent chain and roles, and adds
// IK, constraints and controls. Format: cosprite/rig3d@1.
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

function roleIds(value) {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter((v) => typeof v === 'string');
  return null;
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
    hash: (h >>> 0).toString(16).padStart(8, '0'),
  };
}
