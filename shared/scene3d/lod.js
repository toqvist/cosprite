// LOD levels for scene3d prefabs: model references, distances and deterministic selection.
// Levels belong to a group: an instance id, or "default" when no instance is named.
import { validateScene3d } from './model.js';

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
export const DEFAULT_SAMPLE_DISTANCES = [0, 1, 5, 10, 20, 50, 100];

/** Sort levels high detail first: finite maxDistance ascending, then unbounded levels in input order. */
export function sortLevels(levels) {
  return levels
    .map((lod, index) => ({ lod, index }))
    .sort((a, b) => {
      const da = isNum(a.lod.maxDistance) ? a.lod.maxDistance : Infinity;
      const db = isNum(b.lod.maxDistance) ? b.lod.maxDistance : Infinity;
      if (da !== db) return da - db;
      return a.index - b.index;
    })
    .map((x) => x.lod);
}

/**
 * Pick the LOD level for a view distance: the first level whose maxDistance covers the distance,
 * else the last (lowest-detail) level. Returns null for an empty list.
 */
export function selectLod(levels, distance) {
  if (!Array.isArray(levels) || levels.length === 0) return null;
  const sorted = sortLevels(levels);
  if (!isNum(distance)) return sorted[0];
  for (const lod of sorted) {
    if (!isNum(lod.maxDistance) || distance <= lod.maxDistance) return lod;
  }
  return sorted[sorted.length - 1];
}

/** Group LOD entries into `{ instance, levels }` lists, sorted high detail first. */
export function lodGroups(scene) {
  const groups = new Map();
  for (const lod of scene.lods || []) {
    if (!lod || typeof lod !== 'object') continue;
    const key = lod.instance ?? 'default';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(lod);
  }
  return [...groups.entries()].map(([instance, levels]) => ({ instance, levels: sortLevels(levels) }));
}

function modelStats(model) {
  if (!model) return null;
  let triangles = 0, vertices = 0;
  for (const prim of model.primitives || []) {
    vertices += Math.floor(prim.positions.length / 3);
    triangles += Math.floor(prim.indices.length / 3);
  }
  return { triangles, vertices, bounds: model.bounds || null };
}

/**
 * Summarise LOD levels with triangle counts and per-distance selection.
 *
 * Context: `loadModel(lod)` returns the loaded mesh for a LOD entry, plus the validation options
 * (`baseDir`, `resolve`, `exists`, `readFile`) and `distances` (defaults to
 * DEFAULT_SAMPLE_DISTANCES).
 */
export function lodReport(scene, context = {}) {
  const validation = validateScene3d(scene, {
    baseDir: context.baseDir,
    resolve: context.resolve,
    exists: context.exists,
    readFile: context.readFile,
  });
  const errors = [...validation.errors];
  const warnings = [...validation.warnings];
  const distances = Array.isArray(context.distances) ? context.distances : DEFAULT_SAMPLE_DISTANCES;
  const groups = lodGroups(scene);
  const outGroups = [];
  const selections = [];

  for (const group of groups) {
    const levels = [];
    for (const lod of group.levels) {
      let model = null;
      let loadError = null;
      if (context.loadModel) {
        try { model = context.loadModel(lod); } catch (e) { loadError = e.message; }
      }
      if (loadError) {
        errors.push({ code: 'lod-model-load', path: `lods[${lod.id}]`, message: `lod "${lod.id}": ${loadError}` });
      }
      const stats = modelStats(model);
      levels.push({
        id: lod.id,
        model: lod.model,
        maxDistance: lod.maxDistance ?? null,
        triangles: stats?.triangles ?? null,
        vertices: stats?.vertices ?? null,
        bounds: stats?.bounds ?? null,
      });
    }
    outGroups.push({ instance: group.instance, levels });
    for (const distance of distances) {
      const pick = selectLod(group.levels, distance);
      selections.push({
        instance: group.instance,
        distance,
        lod: pick ? pick.id : null,
        triangles: pick ? (levels.find((l) => l.id === pick.id)?.triangles ?? null) : null,
      });
    }
  }

  return { ok: errors.length === 0, errors, warnings, groups: outGroups, selections };
}
