// Collision shapes and overlap checks for scene3d prefabs.
// Shapes are defined in the instance's local space (box center/size, sphere center/radius, convex
// points) or derived from the instance's mesh bounds. World shapes are axis-aligned boxes (from the
// transformed local box), spheres and convex point sets; overlap uses GJK on support functions so
// every pair of shape types is handled by one deterministic test.
import { trsMatrix, transformPoint } from '../mesh/gltf.js';
import { meshBounds } from '../mesh/model.js';
import { validateScene3d } from './model.js';

const COLOR = (v) => Number(Number(v).toFixed(6));
const EPS = 1e-9;

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const neg = (a) => [-a[0], -a[1], -a[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];

/** Instance world matrix from its `{p,r,s}` transform. */
export function instanceMatrix(instance) {
  const t = instance?.transform || {};
  return trsMatrix(t.p || [0, 0, 0], t.r || [0, 0, 0, 1], t.s || [1, 1, 1]);
}

function transformPoints(model, matrix) {
  const out = [];
  for (const prim of model?.primitives || []) {
    const pos = prim.positions;
    for (let i = 0; i + 2 < pos.length; i += 3) {
      out.push(transformPoint(matrix, [pos[i], pos[i + 1], pos[i + 2]]));
    }
  }
  return out;
}

export function boundsOfPoints(points) {
  if (!points || !points.length) return null;
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const p of points) {
    for (let c = 0; c < 3; c++) {
      if (p[c] < min[c]) min[c] = p[c];
      if (p[c] > max[c]) max[c] = p[c];
    }
  }
  return {
    min, max,
    size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
    center: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2],
  };
}

/** World-space bounds of one instance's mesh. */
export function instanceBounds(instance, model) {
  if (!model?.bounds || !model.bounds.min || model.bounds.min.some((v) => !Number.isFinite(v))) return null;
  const { min, max } = model.bounds;
  const m = instanceMatrix(instance);
  const corners = [];
  for (const x of [min[0], max[0]]) for (const y of [min[1], max[1]]) for (const z of [min[2], max[2]]) {
    corners.push(transformPoint(m, [x, y, z]));
  }
  return boundsOfPoints(corners);
}

function dedupePoints(points) {
  const seen = new Set();
  const out = [];
  for (const p of points) {
    const v = [COLOR(p[0]), COLOR(p[1]), COLOR(p[2])];
    const key = v.join(',');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  return out;
}

/**
 * Build one collider from a scene collision definition and its instance mesh.
 * Returns `{ collider }` or `{ error }`.
 */
export function computeCollider(def, instance, model) {
  if (!model) return { error: `collider "${def.id}" instance "${def.instance}" has no loaded model` };
  const matrix = instanceMatrix(instance);
  const mb = model.bounds;
  const mbOk = !!(mb && mb.min && mb.min.every(Number.isFinite) && mb.max && mb.max.every(Number.isFinite));
  const offset = def.center || [0, 0, 0];

  if (def.type === 'box') {
    let centerLocal, sizeLocal;
    if (def.size) {
      centerLocal = mbOk ? [mb.center[0] + offset[0], mb.center[1] + offset[1], mb.center[2] + offset[2]] : [...offset];
      sizeLocal = [...def.size];
    } else {
      if (!mbOk) return { error: `box collider "${def.id}" needs size or a model with bounds` };
      centerLocal = [mb.center[0] + offset[0], mb.center[1] + offset[1], mb.center[2] + offset[2]];
      sizeLocal = [...mb.size];
    }
    const corners = [];
    for (const sx of [-0.5, 0.5]) for (const sy of [-0.5, 0.5]) for (const sz of [-0.5, 0.5]) {
      corners.push(transformPoint(matrix, [
        centerLocal[0] + sx * sizeLocal[0], centerLocal[1] + sy * sizeLocal[1], centerLocal[2] + sz * sizeLocal[2],
      ]));
    }
    const b = boundsOfPoints(corners);
    const shape = { type: 'box', min: b.min, max: b.max };
    return {
      collider: {
        id: def.id, instance: def.instance, type: 'box',
        bounds: b, center: b.center, size: b.size, shape,
      },
    };
  }

  if (def.type === 'sphere') {
    let centerLocal = [offset[0], offset[1], offset[2]];
    if (mbOk) centerLocal = [mb.center[0] + offset[0], mb.center[1] + offset[1], mb.center[2] + offset[2]];
    const center = transformPoint(matrix, centerLocal);
    let radius = def.radius;
    if (radius == null) {
      const pts = transformPoints(model, matrix);
      if (!pts.length) return { error: `sphere collider "${def.id}" needs radius or a model with vertices` };
      radius = 0;
      for (const p of pts) radius = Math.max(radius, len(sub(p, center)));
    }
    if (!(radius > 0)) return { error: `sphere collider "${def.id}" has zero radius` };
    const bounds = {
      min: [center[0] - radius, center[1] - radius, center[2] - radius],
      max: [center[0] + radius, center[1] + radius, center[2] + radius],
      size: [radius * 2, radius * 2, radius * 2],
      center: [...center],
    };
    const shape = { type: 'sphere', center, radius };
    return { collider: { id: def.id, instance: def.instance, type: 'sphere', bounds, center, radius, shape } };
  }

  if (def.type === 'convex') {
    let points;
    if (def.points) points = def.points.map((p) => transformPoint(matrix, p));
    else points = transformPoints(model, matrix);
    if (!points.length) return { error: `convex collider "${def.id}" has no points` };
    const unique = dedupePoints(points);
    const bounds = boundsOfPoints(unique);
    const shape = { type: 'convex', points: unique };
    return {
      collider: {
        id: def.id, instance: def.instance, type: 'convex',
        bounds, center: bounds.center, size: bounds.size, vertexCount: unique.length, shape,
      },
    };
  }
  return { error: `unknown collision type "${def.type}"` };
}

// ------------------------------------------------------------------------------------
// GJK overlap on support functions.

function shapeCenter(shape) {
  if (shape.type === 'box') return [(shape.min[0] + shape.max[0]) / 2, (shape.min[1] + shape.max[1]) / 2, (shape.min[2] + shape.max[2]) / 2];
  if (shape.type === 'sphere') return shape.center;
  if (shape.points.length === 0) return [0, 0, 0];
  const b = boundsOfPoints(shape.points);
  return b.center;
}

function supportShape(shape, dir) {
  if (shape.type === 'box') {
    return [
      dir[0] >= 0 ? shape.max[0] : shape.min[0],
      dir[1] >= 0 ? shape.max[1] : shape.min[1],
      dir[2] >= 0 ? shape.max[2] : shape.min[2],
    ];
  }
  if (shape.type === 'sphere') {
    const l = len(dir);
    if (l < EPS) return [...shape.center];
    return [shape.center[0] + (dir[0] / l) * shape.radius, shape.center[1] + (dir[1] / l) * shape.radius, shape.center[2] + (dir[2] / l) * shape.radius];
  }
  let best = shape.points[0];
  let bestDot = -Infinity;
  for (const p of shape.points) {
    const d = p[0] * dir[0] + p[1] * dir[1] + p[2] * dir[2];
    if (d > bestDot) { bestDot = d; best = p; }
  }
  return [...best];
}

function minkowskiSupport(a, b, dir) {
  const pa = supportShape(a, dir);
  const pb = supportShape(b, neg(dir));
  return [pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]];
}

// Reduce the simplex (newest point last) toward the origin. Returns
// `{ simplex, dir, contains }`.
function reduceSimplex(simplex) {
  if (simplex.length === 2) {
    const A = simplex[1], B = simplex[0];
    const AB = sub(B, A), AO = neg(A);
    const proj = dot(AB, AB);
    if (proj < EPS * EPS) return { simplex: [A], dir: AO, contains: len(AO) < EPS };
    const t = dot(AO, AB) / proj;
    if (t <= 0) return { simplex: [A], dir: AO, contains: false };
    if (t >= 1) return { simplex: [B], dir: neg(B), contains: false };
    const perp = cross(cross(AB, AO), AB);
    if (len(perp) < EPS) return { simplex: [B, A], dir: [0, 0, 0], contains: true };
    return { simplex: [B, A], dir: perp, contains: false };
  }

  if (simplex.length === 3) {
    const A = simplex[2], B = simplex[1], C = simplex[0];
    const AB = sub(B, A), AC = sub(C, A), AO = neg(A);
    const ABC = cross(AB, AC);
    const norm = len(ABC);
    if (norm < EPS) {
      // Degenerate triangle: fall back to its longest edge.
      const longest = len(AB) >= len(AC) ? [B, A] : [C, A];
      return reduceSimplex(longest);
    }
    // For each edge, test if the origin lies on the opposite side from the third vertex.
    const outside = (P, Q, R) => {
      // Edge P-Q, third vertex R; returns false when origin is outside edge P-Q.
      const edge = sub(Q, P);
      const toR = sub(R, P);
      const toO = neg(P);
      const n = cross(edge, ABC);
      const sR = dot(n, toR);
      const sO = dot(n, toO);
      return !(sR * sO < 0 || Math.abs(sO) < EPS);
    };
    if (!outside(A, B, C)) {
      const perp = cross(cross(AB, AO), AB);
      if (len(perp) < EPS) return { simplex: [B, A], dir: [0, 0, 0], contains: true };
      return { simplex: [B, A], dir: perp, contains: false };
    }
    if (!outside(A, C, B)) {
      const perp = cross(cross(AC, AO), AC);
      if (len(perp) < EPS) return { simplex: [C, A], dir: [0, 0, 0], contains: true };
      return { simplex: [C, A], dir: perp, contains: false };
    }
    if (!outside(B, C, A)) {
      const BC = sub(C, B);
      const BO = neg(B);
      const perp = cross(cross(BC, BO), BC);
      if (len(perp) < EPS) return { simplex: [C, B], dir: [0, 0, 0], contains: true };
      return { simplex: [C, B], dir: perp, contains: false };
    }
    // Origin projects inside the triangle.
    const side = dot(ABC, AO);
    if (Math.abs(side) < EPS) return { simplex: [C, B, A], dir: [0, 0, 0], contains: true };
    return { simplex: [C, B, A], dir: scale(ABC, side > 0 ? 1 : -1), contains: false };
  }

  // Tetrahedron: origin is inside when it lies on the same side of every face as the opposite vertex.
  const A = simplex[3], B = simplex[2], C = simplex[1], D = simplex[0];
  // Check the four faces explicitly with their opposite vertices.
  const tests = [
    { face: [C, B, A], opposite: D },
    { face: [D, C, A], opposite: B },
    { face: [D, B, A], opposite: C },
    { face: [D, C, B], opposite: A },
  ];
  for (const { face, opposite } of tests) {
    const [P, Q, R] = face;
    const n = cross(sub(Q, P), sub(R, P));
    const sOpp = dot(n, sub(opposite, P));
    const sO = dot(n, neg(P));
    if (sOpp * sO <= 0) {
      // Origin is outside this face (or on it): continue with the triangle.
      const tri = reduceSimplex([P, Q, R]);
      if (tri.contains) return tri;
      return tri;
    }
  }
  return { simplex, dir: [0, 0, 0], contains: true };
}

/** True when two convex shapes overlap or touch. */
export function shapesIntersect(a, b) {
  let dir = sub(shapeCenter(b), shapeCenter(a));
  if (len(dir) < EPS) dir = [1, 0, 0];
  let simplex = [minkowskiSupport(a, b, dir)];
  if (dot(simplex[0], dir) < 0) return false;
  dir = neg(simplex[0]);
  for (let iter = 0; iter < 64; iter++) {
    if (len(dir) < EPS) return true;
    const p = minkowskiSupport(a, b, dir);
    if (dot(p, dir) < -EPS) return false;
    simplex.push(p);
    const res = reduceSimplex(simplex);
    simplex = res.simplex;
    if (res.contains) return true;
    dir = res.dir;
  }
  // A simplex that never resolves within the cap is treated as overlapping; shapes are convex
  // and bounded, so this only guards against degenerate point sets.
  return true;
}

/** Pairwise collider overlap check (pairs from different instances only). */
export function findOverlaps(colliders) {
  const overlaps = [];
  for (let i = 0; i < colliders.length; i++) {
    for (let j = i + 1; j < colliders.length; j++) {
      const a = colliders[i], b = colliders[j];
      if (a.instance === b.instance) continue;
      if (shapesIntersect(a.shape, b.shape)) {
        overlaps.push({ a: a.id, b: b.id, instances: [a.instance, b.instance], types: [a.type, b.type] });
      }
    }
  }
  return overlaps;
}

function publicCollider(c) {
  const out = {
    id: c.id, instance: c.instance, type: c.type,
    bounds: c.bounds, center: c.center, size: c.size,
  };
  if (c.radius != null) out.radius = c.radius;
  if (c.vertexCount != null) out.vertexCount = c.vertexCount;
  return out;
}

/**
 * Build colliders and check overlaps for a scene3d document.
 *
 * Context:
 * - `loadModel(instance)` returns the loaded mesh for the instance (or null/undefined).
 * - `exists`/`readFile`/`baseDir` are forwarded to validation in `validate` when requested.
 */
export function collisionReport(scene, context = {}) {
  const validation = validateScene3d(scene, {
    baseDir: context.baseDir,
    resolve: context.resolve,
    exists: context.exists,
    readFile: context.readFile,
  });
  const errors = [...validation.errors];
  const warnings = [...validation.warnings];
  const instances = [];
  const colliders = [];
  const byId = new Map((scene.instances || []).map((inst) => [inst.id, inst]));

  for (const inst of scene.instances || []) {
    let model = null;
    try { model = context.loadModel ? context.loadModel(inst) : null; } catch (e) { errors.push({ code: 'model-load', path: `instances[${inst.id}]`, message: e.message }); }
    const bounds = model ? instanceBounds(inst, model) : null;
    instances.push({ id: inst.id, visible: inst.visible !== false, bounds, vertices: model ? countVertices(model) : 0 });
  }

  for (const def of scene.collision || []) {
    const inst = byId.get(def.instance);
    if (!inst) continue; // validation already reported the unknown instance
    let model = null;
    try { model = context.loadModel ? context.loadModel(inst) : null; } catch { model = null; }
    if (!model) {
      if (!errors.some((e) => e.code === 'missing-model' && String(e.path).startsWith(`instances[`))) {
        errors.push({ code: 'missing-collider-model', path: `collision[${def.id}]`, message: `collider "${def.id}" instance "${def.instance}" has no loaded model` });
      }
      continue;
    }
    const res = computeCollider(def, inst, model);
    if (res.error) errors.push({ code: 'collider', path: `collision[${def.id}]`, message: res.error });
    else colliders.push(res.collider);
  }

  const overlaps = findOverlaps(colliders);
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    instances,
    colliders: colliders.map(publicCollider),
    overlaps,
  };
}

function countVertices(model) {
  let n = 0;
  for (const p of model?.primitives || []) n += Math.floor(p.positions.length / 3);
  return n;
}
