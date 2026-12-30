// scene3d.json: a prefab/scene of glTF model instances with collision shapes and LOD levels.
// Format: cosprite/scene3d@1. File references are relative to the scene3d.json folder (or an
// explicit project root) and are rejected when absolute or escaping that folder.
import { parseRig3d, validateRig3d } from '../rig3d/model.js';
import { parseAnim3d, findClip } from '../rig3d/clips.js';
import { mulMat4, trsMatrix, decomposeTRS } from '../mesh/gltf.js';

export const SCENE3D_FORMAT = 'cosprite/scene3d@1';
export const COLLISION_TYPES = ['box', 'sphere', 'convex'];

export class Scene3dError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'Scene3dError';
    this.code = code;
  }
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isVec = (v, n) => Array.isArray(v) && v.length === n && v.every(isNum);
const isQuat = (v) => isVec(v, 4) && Math.hypot(v[0], v[1], v[2], v[3]) > 1e-12;

/**
 * Validate a relative scene reference (forward slashes). Returns `{ ok, path }` or
 * `{ ok: false, code, message }`. Absolute paths, URLs and `..` escapes are rejected.
 */
export function normalizeRef(ref) {
  if (typeof ref !== 'string' || !ref.trim()) {
    return { ok: false, code: 'bad-ref', message: 'reference must be a non-empty relative path' };
  }
  const raw = ref.trim().replace(/\\/g, '/');
  if (raw.includes('\0')) return { ok: false, code: 'bad-ref', message: 'reference contains a NUL byte' };
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) || raw.startsWith('/')) {
    return { ok: false, code: 'absolute-ref', message: `reference must be relative: ${ref}` };
  }
  const parts = [];
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!parts.length) return { ok: false, code: 'escaping-ref', message: `reference escapes its folder: ${ref}` };
      parts.pop();
    } else parts.push(seg);
  }
  if (!parts.length) return { ok: false, code: 'bad-ref', message: `reference is empty after normalising: ${ref}` };
  return { ok: true, path: parts.join('/') };
}

/**
 * Resolve a scene reference (model, rig or LOD model) against the folder holding the scene file.
 * `scenePath` and the returned path are project-relative. References stay inside the scene folder
 * and may not be absolute or contain `..` escapes; a scene path that itself climbs out is rejected.
 */
export function resolveSceneRef(scenePath, ref) {
  const scene = String(scenePath ?? '').replace(/\\/g, '/');
  if (!scene || scene.startsWith('/') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(scene) || scene.includes('\0')) {
    return { ok: false, code: 'bad-path', message: `invalid scene path: ${scenePath}` };
  }
  const parts = scene.split('/');
  if (parts.some((seg) => seg === '..')) return { ok: false, code: 'escaping-ref', message: `scene path escapes the project: ${scenePath}` };
  const resolved = normalizeRef(ref);
  if (!resolved.ok) return resolved;
  const dir = parts.slice(0, -1).filter((seg) => seg && seg !== '.');
  return { ok: true, path: [...dir, ...resolved.path.split('/')].join('/') };
}

/** Default identity transform for an instance. */
export function identityTransform() {
  return { p: [0, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] };
}

export function createScene3d(opts = {}) {
  return {
    format: SCENE3D_FORMAT,
    units: opts.units || 'm',
    instances: [],
    collision: [],
    lods: [],
    meta: opts.meta ? { ...opts.meta } : {},
  };
}

/** Parse a scene3d document (string or object), filling optional containers and transform defaults. */
export function parseScene3d(input) {
  let doc = input;
  if (typeof input === 'string') {
    try { doc = JSON.parse(input); } catch (e) { throw new Scene3dError('bad-json', `invalid scene3d JSON: ${e.message}`); }
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Scene3dError('bad-scene3d', 'scene3d must be a JSON object');
  if (doc.format !== SCENE3D_FORMAT) {
    throw new Scene3dError('bad-format', `expected format "${SCENE3D_FORMAT}" (found ${JSON.stringify(doc.format ?? null)})`);
  }
  if (doc.units == null) doc.units = 'm';
  if (!Array.isArray(doc.instances)) doc.instances = [];
  if (!Array.isArray(doc.collision)) doc.collision = [];
  if (!Array.isArray(doc.lods)) doc.lods = [];
  if (!doc.meta || typeof doc.meta !== 'object' || Array.isArray(doc.meta)) doc.meta = {};
  for (const inst of doc.instances) {
    if (!inst || typeof inst !== 'object' || Array.isArray(inst)) continue;
    if (inst.transform == null) inst.transform = identityTransform();
    else if (typeof inst.transform === 'object' && !Array.isArray(inst.transform)) {
      const t = inst.transform;
      if (t.p == null) t.p = [0, 0, 0];
      if (t.r == null) t.r = [0, 0, 0, 1];
      if (t.s == null) t.s = [1, 1, 1];
    }
    if (inst.visible == null) inst.visible = true;
  }
  return doc;
}

function orderedInstance(inst) {
  const t = inst.transform && typeof inst.transform === 'object' ? inst.transform : identityTransform();
  const out = { id: inst.id };
  if (inst.name != null) out.name = inst.name;
  out.model = inst.model;
  if (inst.rig != null) out.rig = inst.rig;
  if (inst.clip != null) out.clip = inst.clip;
  out.transform = {
    p: Array.isArray(t.p) ? [...t.p] : [0, 0, 0],
    r: Array.isArray(t.r) ? [...t.r] : [0, 0, 0, 1],
    s: Array.isArray(t.s) ? [...t.s] : [1, 1, 1],
  };
  out.visible = inst.visible !== false;
  return out;
}

function orderedCollider(def) {
  const out = { id: def.id };
  if (def.instance != null) out.instance = def.instance;
  out.type = def.type;
  for (const key of ['size', 'center', 'radius', 'points']) {
    if (def[key] != null) out[key] = Array.isArray(def[key]) ? (key === 'points' ? def[key].map((p) => [...p]) : [...def[key]]) : def[key];
  }
  return out;
}

function orderedLod(lod) {
  const out = { id: lod.id };
  if (lod.instance != null) out.instance = lod.instance;
  out.model = lod.model;
  if (lod.maxDistance != null) out.maxDistance = lod.maxDistance;
  return out;
}

/** Canonical JSON text with a stable key order. */
export function stringifyScene3d(doc) {
  const parsed = parseScene3d(typeof doc === 'string' ? doc : JSON.parse(JSON.stringify(doc)));
  const out = {
    format: SCENE3D_FORMAT,
    units: parsed.units,
    instances: parsed.instances.map(orderedInstance),
    collision: parsed.collision.map(orderedCollider),
    lods: parsed.lods.map(orderedLod),
  };
  if (parsed.meta && Object.keys(parsed.meta).length) out.meta = parsed.meta;
  return JSON.stringify(out, null, 2) + '\n';
}

function animSidecarFor(modelRef) {
  if (typeof modelRef !== 'string') return null;
  if (/\.(glb|gltf|obj|fbx)$/i.test(modelRef)) return modelRef.replace(/\.(glb|gltf|obj|fbx)$/i, '.anim3d.json');
  return null;
}

/**
 * Structured validation of a scene3d document.
 *
 * Options:
 * - `baseDir` + `exists(absPath)`: check referenced model/rig/clip files on disk. `resolve(path)`
 *   maps a normalised relative reference to an absolute path (defaults to `baseDir + '/' + ref`).
 * - `readFile(absPath)`: read a sidecar as text for rig/clip validation.
 * - `loadModel(absPath, ref)`: load a model for geometry checks (collision/lod/export).
 */
export function validateScene3d(input, options = {}) {
  const errors = [], warnings = [];
  const err = (code, path, message, extra = {}) => errors.push({ code, path, message, ...extra });
  const warn = (code, path, message, extra = {}) => warnings.push({ code, path, message, ...extra });
  let scene;
  try { scene = parseScene3d(input); } catch (e) {
    err(e.code || 'bad-scene3d', 'scene', e.message);
    return { ok: false, errors, warnings, counts: { instances: 0, collision: 0, lods: 0 } };
  }

  const baseDir = options.baseDir ?? '';
  const resolvePath = (ref) => (typeof options.resolve === 'function' ? options.resolve(ref) : (baseDir ? baseDir.replace(/\/+$/, '') + '/' + ref : ref));
  const fileExists = (abs) => (typeof options.exists === 'function' ? options.exists(abs) : true);
  const readSidecar = (abs) => (typeof options.readFile === 'function' ? options.readFile(abs) : null);

  if (scene.units !== 'm') warn('non-metre-units', 'units', `scene units are "${scene.units}"; cosprite expects metres`);
  if (scene.meta != null && (typeof scene.meta !== 'object' || Array.isArray(scene.meta))) err('bad-meta', 'meta', 'meta must be an object');

  const instanceIds = new Set();
  const instanceRefs = new Map();
  scene.instances.forEach((inst, i) => {
    const path = `instances[${i}]`;
    if (!inst || typeof inst !== 'object' || Array.isArray(inst)) { err('bad-instance', path, 'instance must be an object'); return; }
    if (typeof inst.id !== 'string' || !inst.id.trim()) err('bad-instance-id', path, 'instance id must be a non-empty string');
    else if (instanceIds.has(inst.id)) err('duplicate-instance', path, `duplicate instance id "${inst.id}"`);
    else instanceIds.add(inst.id);
    if (inst.name != null && typeof inst.name !== 'string') err('bad-instance-name', path, `instance "${inst.id}" name must be a string`);
    if (inst.visible != null && typeof inst.visible !== 'boolean') err('bad-visible', path, `instance "${inst.id}" visible must be a boolean`);

    const ref = normalizeRef(inst.model);
    if (!ref.ok) err(ref.code, `${path}.model`, `instance "${inst.id}" ${ref.message}`);
    else {
      if (!/\.(glb|gltf|obj|fbx)$/i.test(ref.path)) err('bad-model-format', `${path}.model`, `instance "${inst.id}" model must be .glb, .gltf, .obj or .fbx: ${inst.model}`);
      const abs = resolvePath(ref.path);
      if (!fileExists(abs)) err('missing-model', `${path}.model`, `instance "${inst.id}" references missing model "${ref.path}"`);
      instanceRefs.set(inst.id, { ref: ref.path, abs });
    }

    if (inst.rig != null) {
      const rref = normalizeRef(inst.rig);
      if (!rref.ok) err(rref.code, `${path}.rig`, `instance "${inst.id}" rig ${rref.message}`);
      else {
        if (!/\.rig3d\.json$/i.test(rref.path)) err('bad-rig-format', `${path}.rig`, `instance "${inst.id}" rig must be .rig3d.json: ${inst.rig}`);
        const abs = resolvePath(rref.path);
        if (!fileExists(abs)) err('missing-rig', `${path}.rig`, `instance "${inst.id}" references missing rig "${rref.path}"`);
        else if (typeof options.readFile === 'function') {
          const text = readSidecar(abs);
          if (text != null) {
            try {
              const rig = parseRig3d(text);
              const checked = validateRig3d(rig);
              for (const e of checked.errors) err('bad-rig', `${path}.rig`, `rig "${rref.path}": ${e.message}`);
            } catch (e) { err('bad-rig', `${path}.rig`, `rig "${rref.path}": ${e.message}`); }
          }
        }
      }
    }
    if (inst.clip != null) {
      if (typeof inst.clip !== 'string' || !inst.clip.trim()) err('bad-clip', `${path}.clip`, `instance "${inst.id}" clip must be a clip id`);
      else {
        const sidecar = animSidecarFor(instanceRefs.get(inst.id)?.ref ?? inst.model);
        if (!sidecar) err('bad-clip', `${path}.clip`, `instance "${inst.id}" clip "${inst.clip}" needs a .glb/.gltf/.obj/.fbx model`);
        else {
          const abs = resolvePath(sidecar);
          if (!fileExists(abs)) err('missing-anim', `${path}.clip`, `instance "${inst.id}" clip "${inst.clip}" needs sidecar "${sidecar}"`);
          else if (typeof options.readFile === 'function') {
            const text = readSidecar(abs);
            if (text != null) {
              try {
                const anim = parseAnim3d(text);
                if (!findClip(anim, inst.clip)) err('unknown-clip', `${path}.clip`, `clip "${inst.clip}" is not in "${sidecar}"`);
              } catch (e) { err('bad-anim', `${path}.clip`, `anim sidecar "${sidecar}": ${e.message}`); }
            }
          }
        }
      }
    }

    const t = inst.transform;
    if (!t || typeof t !== 'object' || Array.isArray(t)) err('bad-transform', `${path}.transform`, `instance "${inst.id}" transform must be {p,r,s}`);
    else {
      if (!isVec(t.p, 3)) err('bad-transform', `${path}.transform.p`, `instance "${inst.id}" transform.p must be 3 numbers`);
      if (!isQuat(t.r)) err('bad-transform', `${path}.transform.r`, `instance "${inst.id}" transform.r must be a non-zero quaternion [x,y,z,w]`);
      if (!isVec(t.s, 3)) err('bad-transform', `${path}.transform.s`, `instance "${inst.id}" transform.s must be 3 numbers`);
      else if (t.s.some((v) => v === 0)) warn('zero-scale', `${path}.transform.s`, `instance "${inst.id}" has a zero scale on an axis`);
    }
  });

  const colliderIds = new Set();
  scene.collision.forEach((def, i) => {
    const path = `collision[${i}]`;
    if (!def || typeof def !== 'object' || Array.isArray(def)) { err('bad-collider', path, 'collider must be an object'); return; }
    if (typeof def.id !== 'string' || !def.id.trim()) err('bad-collider-id', path, 'collider id must be a non-empty string');
    else if (colliderIds.has(def.id)) err('duplicate-collider', path, `duplicate collider id "${def.id}"`);
    else colliderIds.add(def.id);
    if (typeof def.instance !== 'string' || !instanceIds.has(def.instance)) {
      err('collider-instance', `${path}.instance`, `collider "${def.id}" references unknown instance "${def.instance}"`);
    }
    if (!COLLISION_TYPES.includes(def.type)) {
      err('bad-collider-type', `${path}.type`, `collider "${def.id}" type must be ${COLLISION_TYPES.join(', ')}`);
      return;
    }
    if (def.type === 'box') {
      if (def.size != null && (!isVec(def.size, 3) || def.size.some((v) => !(v > 0)))) {
        err('bad-collider-size', `${path}.size`, `collider "${def.id}" size must be three positive numbers`);
      }
      if (def.center != null && !isVec(def.center, 3)) err('bad-collider-center', `${path}.center`, `collider "${def.id}" center must be three numbers`);
    } else if (def.type === 'sphere') {
      if (def.radius != null && (!isNum(def.radius) || !(def.radius > 0))) err('bad-collider-radius', `${path}.radius`, `collider "${def.id}" radius must be a positive number`);
      if (def.center != null && !isVec(def.center, 3)) err('bad-collider-center', `${path}.center`, `collider "${def.id}" center must be three numbers`);
    } else if (def.type === 'convex') {
      if (def.points != null) {
        if (!Array.isArray(def.points) || def.points.length < 4 || def.points.some((p) => !isVec(p, 3))) {
          err('bad-collider-points', `${path}.points`, `collider "${def.id}" points must be at least four [x,y,z] points`);
        }
      }
      if (def.center != null && !isVec(def.center, 3)) err('bad-collider-center', `${path}.center`, `collider "${def.id}" center must be three numbers`);
    }
  });

  const lodIds = new Set();
  scene.lods.forEach((lod, i) => {
    const path = `lods[${i}]`;
    if (!lod || typeof lod !== 'object' || Array.isArray(lod)) { err('bad-lod', path, 'lod must be an object'); return; }
    if (typeof lod.id !== 'string' || !lod.id.trim()) err('bad-lod-id', path, 'lod id must be a non-empty string');
    else if (lodIds.has(lod.id)) err('duplicate-lod', path, `duplicate lod id "${lod.id}"`);
    else lodIds.add(lod.id);
    if (lod.instance != null && !instanceIds.has(lod.instance)) err('lod-instance', `${path}.instance`, `lod "${lod.id}" references unknown instance "${lod.instance}"`);
    const ref = normalizeRef(lod.model);
    if (!ref.ok) err(ref.code, `${path}.model`, `lod "${lod.id}" ${ref.message}`);
    else {
      if (!/\.(glb|gltf|obj|fbx)$/i.test(ref.path)) err('bad-model-format', `${path}.model`, `lod "${lod.id}" model must be .glb, .gltf, .obj or .fbx: ${lod.model}`);
      const abs = resolvePath(ref.path);
      if (!fileExists(abs)) err('missing-lod-model', `${path}.model`, `lod "${lod.id}" references missing model "${ref.path}"`);
    }
    if (lod.maxDistance != null && (!isNum(lod.maxDistance) || !(lod.maxDistance > 0))) {
      err('bad-lod-distance', `${path}.maxDistance`, `lod "${lod.id}" maxDistance must be a positive number`);
    }
  });

  // Duplicate maxDistance inside one LOD group makes selection order ambiguous.
  const groups = new Map();
  for (const lod of scene.lods) {
    if (!lod || typeof lod !== 'object') continue;
    const key = lod.instance ?? 'default';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(lod);
  }
  for (const [key, list] of groups) {
    const seen = new Map();
    for (const lod of list) {
      if (lod.maxDistance == null || !isNum(lod.maxDistance)) continue;
      if (seen.has(lod.maxDistance)) {
        warn('duplicate-lod-distance', 'lods', `lods "${seen.get(lod.maxDistance)}" and "${lod.id}" in group "${key}" share maxDistance ${lod.maxDistance}`);
      } else seen.set(lod.maxDistance, lod.id);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    counts: { instances: scene.instances.length, collision: scene.collision.length, lods: scene.lods.length },
    instances: instanceRefs,
  };
}

// ------------------------------------------------------------------------------------
// Pure edit operations: each returns a new, parsed scene document and never mutates its input.

const MODEL_EXT_RE = /\.(glb|gltf|obj|fbx)$/i;

function cloneScene3d(input) {
  if (typeof input === 'string') return parseScene3d(input);
  return parseScene3d(JSON.parse(JSON.stringify(input ?? {})));
}

function requireModelRef(ref, label) {
  const normalized = normalizeRef(ref);
  if (!normalized.ok) throw new Scene3dError(normalized.code, `${label} ${normalized.message}`);
  if (!MODEL_EXT_RE.test(normalized.path)) {
    throw new Scene3dError('bad-model-format', `${label} must be .glb, .gltf, .obj or .fbx: ${ref}`);
  }
  return normalized.path;
}

function slugId(text, fallback) {
  const base = String(text || '').replace(/\\/g, '/').split('/').pop().replace(/\.[^.]+$/, '');
  const slug = base.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return slug || fallback;
}

function uniqueId(base, used) {
  const clean = String(base || '').trim() || 'item';
  if (!used.has(clean)) return clean;
  let n = 2;
  while (used.has(`${clean}_${n}`)) n++;
  return `${clean}_${n}`;
}

function requireVec(v, n, code, label) {
  if (!isVec(v, n)) throw new Scene3dError(code, `${label} must be ${n} numbers`);
  return [...v];
}

function requireQuat(v) {
  if (!isQuat(v)) throw new Scene3dError('bad-transform', 'transform.r must be a non-zero quaternion [x,y,z,w]');
  const len = Math.hypot(v[0], v[1], v[2], v[3]);
  return Math.abs(len - 1) < 1e-9 ? [...v] : v.map((x) => x / len);
}

function normalizedTransform(base, patch) {
  const cur = base && typeof base === 'object' ? base : identityTransform();
  const out = {
    p: Array.isArray(cur.p) ? [...cur.p] : [0, 0, 0],
    r: Array.isArray(cur.r) ? [...cur.r] : [0, 0, 0, 1],
    s: Array.isArray(cur.s) ? [...cur.s] : [1, 1, 1],
  };
  if (patch == null) return out;
  if (typeof patch !== 'object' || Array.isArray(patch)) throw new Scene3dError('bad-transform', 'transform must be {p,r,s}');
  if (patch.p !== undefined) out.p = requireVec(patch.p, 3, 'bad-transform', 'transform.p');
  if (patch.r !== undefined) out.r = requireQuat(patch.r);
  if (patch.s !== undefined) out.s = requireVec(patch.s, 3, 'bad-transform', 'transform.s');
  return out;
}

/**
 * Relative scene reference for a project file (e.g. `models/cube.glb` from
 * `models/demo.scene3d.json`). Returns `{ ok: true, path }` or a `normalizeRef` error;
 * files outside the scene folder are reported as escaping references.
 */
export function sceneRefForPath(scenePath, filePath) {
  const scene = String(scenePath ?? '').replace(/\\/g, '/');
  if (!scene || scene.startsWith('/') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(scene) || scene.includes('\0')) {
    return { ok: false, code: 'bad-path', message: `invalid scene path: ${scenePath}` };
  }
  const sceneParts = scene.split('/').filter((seg) => seg && seg !== '.');
  if (sceneParts.some((seg) => seg === '..')) return { ok: false, code: 'escaping-ref', message: `scene path escapes the project: ${scenePath}` };
  const raw = String(filePath ?? '').replace(/\\/g, '/');
  if (!raw || raw.startsWith('/') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) || raw.includes('\0')) {
    return { ok: false, code: 'absolute-ref', message: `reference must be relative: ${filePath}` };
  }
  const targetParts = raw.split('/').filter((seg) => seg && seg !== '.');
  if (!targetParts.length) return { ok: false, code: 'bad-ref', message: 'reference is empty after normalising' };
  if (targetParts.some((seg) => seg === '..')) return { ok: false, code: 'bad-ref', message: `reference must be a project path: ${filePath}` };
  const dir = sceneParts.slice(0, -1);
  let common = 0;
  while (common < dir.length && common < targetParts.length && dir[common] === targetParts[common]) common++;
  if (common === targetParts.length) return { ok: false, code: 'bad-ref', message: `reference points at the scene folder: ${filePath}` };
  const rel = [...Array(dir.length - common).fill('..'), ...targetParts.slice(common)].join('/');
  return normalizeRef(rel);
}

/** Add a model instance with a deterministic id and identity transform defaults. */
export function addSceneInstance(sceneInput, opts = {}) {
  const scene = cloneScene3d(sceneInput);
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) throw new Scene3dError('bad-instance', 'instance options must be an object');
  const model = requireModelRef(opts.model, 'instance model');
  const used = new Set(scene.instances.filter((inst) => inst && typeof inst.id === 'string').map((inst) => inst.id));
  let id;
  if (opts.id != null) {
    if (typeof opts.id !== 'string' || !opts.id.trim()) throw new Scene3dError('bad-instance-id', 'instance id must be a non-empty string');
    id = opts.id.trim();
    if (used.has(id)) throw new Scene3dError('duplicate-instance', `duplicate instance id "${id}"`);
  } else {
    id = uniqueId(slugId(opts.name || model, 'instance'), used);
  }
  if (opts.name != null && typeof opts.name !== 'string') throw new Scene3dError('bad-instance-name', `instance "${id}" name must be a string`);
  if (opts.visible != null && typeof opts.visible !== 'boolean') throw new Scene3dError('bad-visible', `instance "${id}" visible must be a boolean`);
  const inst = { id };
  if (opts.name != null) inst.name = opts.name;
  inst.model = model;
  inst.transform = normalizedTransform(identityTransform(), opts.transform);
  inst.visible = opts.visible !== false;
  scene.instances.push(inst);
  return scene;
}

/** Edit an instance's name, model, visibility or transform; partial transforms keep other axes. */
export function updateSceneInstance(sceneInput, instanceId, patch = {}) {
  const scene = cloneScene3d(sceneInput);
  const inst = scene.instances.find((x) => x && x.id === instanceId);
  if (!inst) throw new Scene3dError('unknown-instance', `instance "${instanceId}" does not exist`);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Scene3dError('bad-instance', 'instance patch must be an object');
  if ('name' in patch) {
    if (patch.name == null || patch.name === '') delete inst.name;
    else if (typeof patch.name !== 'string') throw new Scene3dError('bad-instance-name', `instance "${instanceId}" name must be a string`);
    else inst.name = patch.name;
  }
  if ('model' in patch) inst.model = requireModelRef(patch.model, `instance "${instanceId}" model`);
  if ('visible' in patch) {
    if (typeof patch.visible !== 'boolean') throw new Scene3dError('bad-visible', `instance "${instanceId}" visible must be a boolean`);
    inst.visible = patch.visible;
  }
  if ('transform' in patch) inst.transform = normalizedTransform(inst.transform, patch.transform);
  return scene;
}

/** Replace one instance's model reference, keeping the path rules of scene3d documents. */
export function replaceSceneInstanceModel(sceneInput, instanceId, model) {
  return updateSceneInstance(sceneInput, instanceId, { model });
}

/** Duplicate instances (with their colliders and LOD levels) under deterministic new ids. */
export function duplicateSceneInstances(sceneInput, ids) {
  const scene = cloneScene3d(sceneInput);
  const wanted = new Set((Array.isArray(ids) ? ids : [ids]).filter((id) => typeof id === 'string'));
  if (!wanted.size) return scene;
  const usedInstances = new Set(scene.instances.map((inst) => inst.id));
  const usedColliders = new Set(scene.collision.map((def) => def.id));
  const usedLods = new Set(scene.lods.map((lod) => lod.id));
  const newInstances = [], newColliders = [], newLods = [];
  for (const inst of scene.instances) {
    if (!wanted.has(inst.id)) continue;
    const oldId = inst.id;
    const id = uniqueId(oldId, usedInstances);
    usedInstances.add(id);
    const copy = { id };
    if (inst.name != null) copy.name = `${inst.name} copy`;
    copy.model = inst.model;
    copy.transform = { p: [...inst.transform.p], r: [...inst.transform.r], s: [...inst.transform.s] };
    copy.visible = inst.visible !== false;
    newInstances.push(copy);
    for (const def of scene.collision) {
      if (def.instance !== oldId) continue;
      const cloned = { id: uniqueId(`${id}_${def.type}`, usedColliders), instance: id, type: def.type };
      usedColliders.add(cloned.id);
      if (def.size != null) cloned.size = [...def.size];
      if (def.center != null) cloned.center = [...def.center];
      if (def.radius != null) cloned.radius = def.radius;
      if (def.points != null) cloned.points = def.points.map((p) => [...p]);
      newColliders.push(cloned);
    }
    for (const lod of scene.lods) {
      if (lod.instance !== oldId) continue;
      const cloned = { id: uniqueId(`${id}_lod`, usedLods), instance: id, model: lod.model };
      usedLods.add(cloned.id);
      if (lod.maxDistance != null) cloned.maxDistance = lod.maxDistance;
      newLods.push(cloned);
    }
  }
  scene.instances.push(...newInstances);
  scene.collision.push(...newColliders);
  scene.lods.push(...newLods);
  return scene;
}

/** Remove instances and every collider or LOD level bound to them. */
export function removeSceneInstances(sceneInput, ids) {
  const scene = cloneScene3d(sceneInput);
  const removed = new Set((Array.isArray(ids) ? ids : [ids]).filter((id) => typeof id === 'string'));
  if (!removed.size) return scene;
  scene.instances = scene.instances.filter((inst) => !removed.has(inst.id));
  scene.collision = scene.collision.filter((def) => !removed.has(def.instance));
  scene.lods = scene.lods.filter((lod) => lod.instance == null || !removed.has(lod.instance));
  return scene;
}

function applyColliderPatch(def, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Scene3dError('bad-collider', 'collider patch must be an object');
  if ('type' in patch) {
    if (!COLLISION_TYPES.includes(patch.type)) throw new Scene3dError('bad-collider-type', `collider "${def.id}" type must be ${COLLISION_TYPES.join(', ')}`);
    def.type = patch.type;
  }
  if ('size' in patch) {
    if (patch.size == null) delete def.size;
    else def.size = requireVec(patch.size, 3, 'bad-collider-size', `collider "${def.id}" size`);
  }
  if ('center' in patch) {
    if (patch.center == null) delete def.center;
    else def.center = requireVec(patch.center, 3, 'bad-collider-center', `collider "${def.id}" center`);
  }
  if ('radius' in patch) {
    if (patch.radius == null) delete def.radius;
    else if (isNum(patch.radius)) def.radius = patch.radius;
    else throw new Scene3dError('bad-collider-radius', `collider "${def.id}" radius must be a number`);
  }
  if ('points' in patch) {
    if (patch.points == null) delete def.points;
    else if (!Array.isArray(patch.points) || patch.points.some((p) => !isVec(p, 3))) {
      throw new Scene3dError('bad-collider-points', `collider "${def.id}" points must be [x,y,z] numbers`);
    } else def.points = patch.points.map((p) => [...p]);
  }
  if (def.type !== 'box') delete def.size;
  if (def.type !== 'sphere') delete def.radius;
  if (def.type !== 'convex') delete def.points;
  return def;
}

/** Add a box, sphere or convex collider bound to an instance. */
export function addSceneCollider(sceneInput, opts = {}) {
  const scene = cloneScene3d(sceneInput);
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) throw new Scene3dError('bad-collider', 'collider options must be an object');
  if (typeof opts.instance !== 'string' || !scene.instances.some((inst) => inst && inst.id === opts.instance)) {
    throw new Scene3dError('collider-instance', `collider references unknown instance "${opts.instance}"`);
  }
  if (!COLLISION_TYPES.includes(opts.type)) throw new Scene3dError('bad-collider-type', `collider type must be ${COLLISION_TYPES.join(', ')}`);
  const used = new Set(scene.collision.map((def) => def.id));
  let id;
  if (opts.id != null) {
    if (typeof opts.id !== 'string' || !opts.id.trim()) throw new Scene3dError('bad-collider-id', 'collider id must be a non-empty string');
    id = opts.id.trim();
    if (used.has(id)) throw new Scene3dError('duplicate-collider', `duplicate collider id "${id}"`);
  } else {
    id = uniqueId(`${opts.instance}_${opts.type}`, used);
  }
  const def = { id, instance: opts.instance, type: opts.type };
  applyColliderPatch(def, opts);
  scene.collision.push(def);
  return scene;
}

/** Edit a collider's shape type or numeric shape fields; null clears an optional field. */
export function updateSceneCollider(sceneInput, colliderId, patch = {}) {
  const scene = cloneScene3d(sceneInput);
  const def = scene.collision.find((c) => c && c.id === colliderId);
  if (!def) throw new Scene3dError('unknown-collider', `collider "${colliderId}" does not exist`);
  applyColliderPatch(def, patch);
  return scene;
}

export function removeSceneCollider(sceneInput, colliderId) {
  const scene = cloneScene3d(sceneInput);
  const index = scene.collision.findIndex((c) => c && c.id === colliderId);
  if (index < 0) throw new Scene3dError('unknown-collider', `collider "${colliderId}" does not exist`);
  scene.collision.splice(index, 1);
  return scene;
}

/** Add a LOD level for an instance (or the default group when no instance is given). */
export function addSceneLod(sceneInput, opts = {}) {
  const scene = cloneScene3d(sceneInput);
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) throw new Scene3dError('bad-lod', 'lod options must be an object');
  const model = requireModelRef(opts.model, 'lod model');
  let instance = null;
  if (opts.instance != null) {
    if (typeof opts.instance !== 'string' || !scene.instances.some((inst) => inst && inst.id === opts.instance)) {
      throw new Scene3dError('lod-instance', `lod references unknown instance "${opts.instance}"`);
    }
    instance = opts.instance;
  }
  const used = new Set(scene.lods.map((lod) => lod.id));
  let id;
  if (opts.id != null) {
    if (typeof opts.id !== 'string' || !opts.id.trim()) throw new Scene3dError('bad-lod-id', 'lod id must be a non-empty string');
    id = opts.id.trim();
    if (used.has(id)) throw new Scene3dError('duplicate-lod', `duplicate lod id "${id}"`);
  } else {
    id = uniqueId(`${instance || 'default'}_lod`, used);
  }
  const lod = { id };
  if (instance != null) lod.instance = instance;
  lod.model = model;
  if (opts.maxDistance != null) {
    if (!isNum(opts.maxDistance)) throw new Scene3dError('bad-lod-distance', `lod "${id}" maxDistance must be a number`);
    lod.maxDistance = opts.maxDistance;
  }
  scene.lods.push(lod);
  return scene;
}

/** Edit a LOD level's model, instance group or maxDistance; null clears maxDistance. */
export function updateSceneLod(sceneInput, lodId, patch = {}) {
  const scene = cloneScene3d(sceneInput);
  const lod = scene.lods.find((l) => l && l.id === lodId);
  if (!lod) throw new Scene3dError('unknown-lod', `lod "${lodId}" does not exist`);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Scene3dError('bad-lod', 'lod patch must be an object');
  if ('model' in patch) lod.model = requireModelRef(patch.model, `lod "${lodId}" model`);
  if ('maxDistance' in patch) {
    if (patch.maxDistance == null) delete lod.maxDistance;
    else if (!isNum(patch.maxDistance)) throw new Scene3dError('bad-lod-distance', `lod "${lodId}" maxDistance must be a number`);
    else lod.maxDistance = patch.maxDistance;
  }
  if ('instance' in patch) {
    if (patch.instance == null) delete lod.instance;
    else if (typeof patch.instance !== 'string' || !scene.instances.some((inst) => inst && inst.id === patch.instance)) {
      throw new Scene3dError('lod-instance', `lod "${lodId}" references unknown instance "${patch.instance}"`);
    } else lod.instance = patch.instance;
  }
  return scene;
}

export function removeSceneLod(sceneInput, lodId) {
  const scene = cloneScene3d(sceneInput);
  const index = scene.lods.findIndex((l) => l && l.id === lodId);
  if (index < 0) throw new Scene3dError('unknown-lod', `lod "${lodId}" does not exist`);
  scene.lods.splice(index, 1);
  return scene;
}

/** Apply a world-space 4x4 matrix to instances (composing with each instance transform). */
export function transformSceneInstances(sceneInput, ids, matrix) {
  const scene = cloneScene3d(sceneInput);
  const chosen = new Set((Array.isArray(ids) ? ids : [ids]).filter((id) => typeof id === 'string'));
  if (!chosen.size) return scene;
  for (const id of chosen) {
    if (!scene.instances.some((inst) => inst && inst.id === id)) throw new Scene3dError('unknown-instance', `instance "${id}" does not exist`);
  }
  const m = Array.from(matrix || []).map(Number);
  if (m.length !== 16 || m.some((v) => !Number.isFinite(v))) {
    throw new Scene3dError('bad-transform', 'world matrix must be 16 finite numbers');
  }
  const M = Float64Array.from(m);
  for (const inst of scene.instances) {
    if (!chosen.has(inst.id)) continue;
    const t = inst.transform || identityTransform();
    const next = decomposeTRS(mulMat4(M, trsMatrix(t.p, t.r, t.s)));
    inst.transform = { p: next.translation, r: next.rotation, s: next.scale };
  }
  return scene;
}

/** Compact description for `scene.mjs info`. */
export function describeScene3d(sceneInput) {
  const scene = parseScene3d(sceneInput);
  return {
    format: scene.format,
    units: scene.units,
    instances: scene.instances.map((inst) => ({
      id: inst.id,
      name: inst.name ?? inst.id,
      model: inst.model,
      ...(inst.rig != null ? { rig: inst.rig } : {}),
      ...(inst.clip != null ? { clip: inst.clip } : {}),
      transform: inst.transform,
      visible: inst.visible !== false,
    })),
    collision: scene.collision.map((c) => ({ ...c })),
    lods: scene.lods.map((l) => ({ ...l })),
    meta: scene.meta,
  };
}
