// scene3d.json: a prefab/scene of glTF model instances with collision shapes and LOD levels.
// Format: cosprite/scene3d@1. File references are relative to the scene3d.json folder (or an
// explicit project root) and are rejected when absolute or escaping that folder.
import { parseRig3d, validateRig3d } from '../rig3d/model.js';
import { parseAnim3d, findClip } from '../rig3d/clips.js';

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
  const parsed = parseScene3d(doc);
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
