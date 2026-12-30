// Browser loading and composition for .scene3d.json prefabs: resolves model/rig references
// inside the scene folder, validates them with the shared scene3d rules, and assembles visible
// instances into one MeshModel the existing three.js viewer can draw.
import { api, isScene3dPath } from '../lib/api';
import { GL, MM, S3, S3C, S3L } from './lib';
import type { Bounds, MeshModel } from './lib';
import { loadModelFile } from './load';

export interface SceneIssue { code: string; path: string; message: string }

export interface SceneValidation {
  ok: boolean;
  errors: SceneIssue[];
  warnings: SceneIssue[];
  counts?: { instances: number; collision: number; lods: number };
}

export interface SceneInstanceState {
  id: string;
  name: string;
  model: string;
  /** Normalized scene-relative reference actually drawn (the selected LOD model, or model). */
  modelRef: string | null;
  /** Selected LOD entry id, or null when the instance's own model is used. */
  lodId: string | null;
  rig: string | null;
  clip: string | null;
  visible: boolean;
  triangles: number;
  vertices: number;
}

export interface SceneLodSelection {
  instance: string;
  lod: string | null;
  model: string | null;
  maxDistance: number | null;
}

export interface SceneSummary {
  format: string;
  units: string;
  name: string;
  counts: {
    instances: number;
    visible: number;
    hidden: number;
    collision: number;
    lods: number;
    lodGroups: number;
    triangles: number;
    vertices: number;
  };
  bounds: Bounds | null;
  instances: SceneInstanceState[];
  lodSelections: SceneLodSelection[];
  distance: number;
  errors: SceneIssue[];
  warnings: SceneIssue[];
  ok: boolean;
}

export interface SceneResource {
  kind: 'model' | 'text';
  status: 'ok' | 'missing' | 'error';
  model?: MeshModel;
  text?: string;
  error?: string;
}

export interface LoadedScene {
  path: string;
  text: string;
  doc: any;
  /** Loaded models keyed by normalized scene-relative reference. */
  models: Record<string, MeshModel>;
  validation: SceneValidation;
  loadIssues: SceneIssue[];
  /** Fetched models and sidecars keyed by project path, reused across live edits. */
  resources: Record<string, SceneResource>;
}

export interface SceneState extends LoadedScene {
  composed: MeshModel;
  summary: SceneSummary;
}

async function fetchRefFile(projectPath: string): Promise<{ ok: boolean; bytes?: Uint8Array; message: string }> {
  try {
    const res = await fetch(api.fileUrl(projectPath, Date.now()));
    if (!res.ok) {
      let message = res.statusText || `Could not read ${projectPath}`;
      try { const j = await res.json(); if (j?.error) message = String(j.error); } catch {}
      return { ok: false, message };
    }
    return { ok: true, bytes: new Uint8Array(await res.arrayBuffer()), message: '' };
  } catch (e: any) {
    return { ok: false, message: String(e?.message || e) };
  }
}

interface ModelContext { type: 'instance' | 'lod'; index: number; id: string }
interface ModelRefTask { ref: string; projectPath: string; normalized: string; contexts: ModelContext[] }
interface SceneRefs { modelTasks: Map<string, ModelRefTask>; rigPaths: Set<string>; animPaths: Set<string> }

export interface LoadSceneOptions {
  distance?: number;
  doc?: any;
  text?: string;
  resources?: Record<string, SceneResource>;
}

function collectSceneRefs(path: string, doc: any): SceneRefs {
  const modelTasks = new Map<string, ModelRefTask>();
  const rigPaths = new Set<string>();
  const animPaths = new Set<string>();
  const addModel = (ref: unknown, context: ModelContext) => {
    const resolved = S3.resolveSceneRef(path, ref);
    if (!resolved.ok) return;
    const normalized = S3.normalizeRef(ref);
    if (!normalized.ok) return;
    let task = modelTasks.get(resolved.path);
    if (!task) { task = { ref: String(ref), projectPath: resolved.path, normalized: normalized.path, contexts: [] }; modelTasks.set(resolved.path, task); }
    task.contexts.push(context);
  };
  const addText = (target: Set<string>, ref: unknown) => {
    const resolved = S3.resolveSceneRef(path, ref);
    if (resolved.ok) target.add(resolved.path);
  };

  for (let i = 0; i < (doc.instances || []).length; i++) {
    const inst = doc.instances[i];
    if (!inst || typeof inst !== 'object') continue;
    addModel(inst.model, { type: 'instance', index: i, id: String(inst.id ?? i) });
    if (inst.rig != null) addText(rigPaths, inst.rig);
    if (inst.clip != null) {
      const model = S3.normalizeRef(inst.model);
      if (model.ok && /\.(glb|gltf|obj|fbx)$/i.test(model.path)) {
        const sidecar = model.path.replace(/\.(glb|gltf|obj|fbx)$/i, '.anim3d.json');
        addText(animPaths, sidecar);
      }
    }
  }
  for (let i = 0; i < (doc.lods || []).length; i++) {
    const lod = doc.lods[i];
    if (!lod || typeof lod !== 'object') continue;
    addModel(lod.model, { type: 'lod', index: i, id: String(lod.id ?? i) });
  }
  return { modelTasks, rigPaths, animPaths };
}

/**
 * Load a scene3d file and its referenced models. Validation and per-reference errors are
 * collected into the summary instead of throwing, so the inspector can list them; only an
 * unreadable or malformed scene document rejects.
 */
export async function loadSceneFile(path: string, opts: LoadSceneOptions = {}): Promise<SceneState> {
  if (!isScene3dPath(path)) throw new Error(`not a .scene3d.json file: ${path.split('/').pop() || path}`);
  let doc = opts.doc;
  let text = opts.text;
  if (doc == null) {
    text = await api.read(path);
    doc = S3.parseScene3d(text);
  } else if (typeof doc === 'string') {
    doc = S3.parseScene3d(doc);
  }
  return loadSceneDoc(path, doc, { ...opts, text: text ?? '' });
}

/** Load a scene document (e.g. an in-app edit) with cached resources, fetching only new references. */
export async function loadSceneDoc(path: string, inputDoc: any, opts: LoadSceneOptions = {}): Promise<SceneState> {
  if (!isScene3dPath(path)) throw new Error(`not a .scene3d.json file: ${path.split('/').pop() || path}`);
  const doc = typeof inputDoc === 'string' ? S3.parseScene3d(inputDoc) : inputDoc;
  const text = opts.text ?? '';
  const refs = collectSceneRefs(path, doc);
  const resources: Record<string, SceneResource> = { ...(opts.resources || {}) };
  const decoder = new TextDecoder();
  const tasks: Promise<void>[] = [];
  for (const task of refs.modelTasks.values()) {
    if (resources[task.projectPath]) continue;
    tasks.push((async () => {
      const fetched = await fetchRefFile(task.projectPath);
      if (!fetched.ok || !fetched.bytes) { resources[task.projectPath] = { kind: 'model', status: 'missing' }; return; }
      if (!isSupportedSceneModel(task.normalized)) { resources[task.projectPath] = { kind: 'model', status: 'ok' }; return; }
      try {
        const loaded = await loadModelFile(task.projectPath, fetched.bytes);
        resources[task.projectPath] = { kind: 'model', status: 'ok', model: loaded.model };
      } catch (e: any) {
        resources[task.projectPath] = { kind: 'model', status: 'error', error: String(e?.message || e) };
      }
    })());
  }
  const textPaths = new Set<string>([...refs.rigPaths, ...refs.animPaths]);
  for (const projectPath of textPaths) {
    if (resources[projectPath]) continue;
    tasks.push((async () => {
      const fetched = await fetchRefFile(projectPath);
      if (!fetched.ok || !fetched.bytes) { resources[projectPath] = { kind: 'text', status: 'missing' }; return; }
      resources[projectPath] = { kind: 'text', status: 'ok', text: decoder.decode(fetched.bytes) };
    })());
  }
  await Promise.all(tasks);
  return composeSceneWithResources(path, doc, text, resources, opts.distance ?? 0);
}

/** Validate, compose and summarise a scene document using already fetched resources. */
export function composeSceneWithResources(
  path: string, doc: any, text: string, resources: Record<string, SceneResource>, distance: number,
): SceneState {
  const refs = collectSceneRefs(path, doc);
  const models: Record<string, MeshModel> = {};
  for (const task of refs.modelTasks.values()) {
    const resource = resources[task.projectPath];
    if (resource?.model) models[task.normalized] = resource.model;
  }
  const validation = S3.validateScene3d(doc, {
    resolve: (ref: string) => {
      const resolved = S3.resolveSceneRef(path, ref);
      return resolved.ok ? resolved.path : '';
    },
    exists: (abs: string) => {
      const resource = resources[abs];
      return !!resource && resource.status !== 'missing';
    },
    readFile: (abs: string) => {
      const resource = resources[abs];
      return resource && resource.kind === 'text' && resource.status === 'ok' ? (resource.text ?? null) : null;
    },
  }) as SceneValidation;
  const loadIssues: SceneIssue[] = [];
  for (const task of refs.modelTasks.values()) {
    const resource = resources[task.projectPath];
    if (!resource || resource.status !== 'error' || !resource.error) continue;
    for (const context of task.contexts) {
      if (context.type === 'instance') {
        loadIssues.push({
          code: 'model-load', path: `instances[${context.index}].model`,
          message: `instance "${context.id}" could not load model "${task.normalized}": ${resource.error}`,
        });
      } else {
        loadIssues.push({
          code: 'lod-model-load', path: `lods[${context.index}].model`,
          message: `lod "${context.id}" could not load model "${task.normalized}": ${resource.error}`,
        });
      }
    }
  }
  const base: LoadedScene = { path, text, doc, models, validation, loadIssues, resources };
  return { ...base, ...composeSceneState(base, distance) };
}

function isSupportedSceneModel(ref: string): boolean {
  return /\.(glb|gltf|obj|fbx)$/i.test(ref);
}

/**
 * Compose the visible instances with their transforms and LOD selection at `distance` into one
 * MeshModel plus the summary shown in the inspector and preview meta.
 */
export function composeSceneState(loaded: LoadedScene, distance: number): { composed: MeshModel; summary: SceneSummary } {
  const doc = loaded.doc;
  const groups = S3L.lodGroups(doc) as { instance: string; levels: any[] }[];
  const groupByInstance = new Map<string, any[]>();
  for (const group of groups) groupByInstance.set(group.instance, group.levels);

  const primitives: any[] = [];
  const materials: any[] = [];
  const textures: any[] = [];
  const images: any[] = [];
  const materialSet = new Set<any>(), textureSet = new Set<any>(), imageSet = new Set<any>();
  const instances: SceneInstanceState[] = [];
  let visibleCount = 0, hiddenCount = 0;
  let totalTriangles = 0, totalVertices = 0;

  const sceneInstances = (doc.instances || []) as any[];
  for (let i = 0; i < sceneInstances.length; i++) {
    const inst = sceneInstances[i];
    if (!inst || typeof inst !== 'object') continue;
    const visible = inst.visible !== false;
    if (visible) visibleCount++; else hiddenCount++;

    let chosenRef: string | null = null;
    let lodId: string | null = null;
    const baseRef = S3.normalizeRef(inst.model);
    if (baseRef.ok) chosenRef = baseRef.path;
    const group = groupByInstance.get(inst.id) || groupByInstance.get('default');
    if (group && group.length) {
      const pick = S3L.selectLod(group, distance);
      if (pick) {
        lodId = pick.id ?? null;
        const lodRef = S3.normalizeRef(pick.model);
        chosenRef = lodRef.ok ? lodRef.path : null;
      }
    }

    const model = chosenRef ? loaded.models[chosenRef] : null;
    let triangles = 0, vertices = 0;
    if (model) {
      for (const prim of model.primitives || []) {
        vertices += Math.floor(prim.positions.length / 3);
        triangles += Math.floor(prim.indices.length / 3);
      }
    }
    instances.push({
      id: String(inst.id ?? i),
      name: inst.name ?? inst.id ?? `instance_${i}`,
      model: String(inst.model ?? ''),
      modelRef: chosenRef,
      lodId,
      rig: inst.rig != null ? String(inst.rig) : null,
      clip: inst.clip != null ? String(inst.clip) : null,
      visible,
      triangles,
      vertices,
    });
    if (!visible || !model) continue;

    for (const mat of model.materials || []) if (mat && !materialSet.has(mat)) { materialSet.add(mat); materials.push(mat); }
    for (const tex of model.textures || []) if (tex && !textureSet.has(tex)) { textureSet.add(tex); textures.push(tex); }
    for (const img of model.images || []) if (img && !imageSet.has(img)) { imageSet.add(img); images.push(img); }

    const matrix = S3C.instanceMatrix(inst);
    const normal3 = GL.normalMatrix(matrix);
    for (let pIndex = 0; pIndex < (model.primitives || []).length; pIndex++) {
      const prim = model.primitives[pIndex];
      const srcPos = prim.positions;
      const positions = new Float64Array(srcPos.length);
      for (let k = 0; k + 2 < srcPos.length; k += 3) {
        const p = GL.transformPoint(matrix, [srcPos[k], srcPos[k + 1], srcPos[k + 2]]);
        positions[k] = p[0]; positions[k + 1] = p[1]; positions[k + 2] = p[2];
      }
      let normals: Float64Array | null = null;
      if (prim.normals) {
        normals = new Float64Array(prim.normals.length);
        for (let k = 0; k + 2 < prim.normals.length; k += 3) {
          const n = GL.transformNormalPreserveLength(normal3, [prim.normals[k], prim.normals[k + 1], prim.normals[k + 2]]);
          normals[k] = n[0]; normals[k + 1] = n[1]; normals[k + 2] = n[2];
        }
      }
      primitives.push({
        index: primitives.length,
        nodeIndex: i,
        nodeName: inst.name || inst.id,
        meshIndex: i,
        primitiveIndex: pIndex,
        positions,
        normals,
        uvs: prim.uvs ? Float64Array.from(prim.uvs) : null,
        indices: Uint32Array.from(prim.indices),
        materialIndex: prim.materialIndex ?? null,
        material: prim.material,
        localPositions: null,
        localNormals: null,
        skinned: false,
        skinIndex: null,
        skin: null,
        instanceId: inst.id,
        instanceIndex: i,
        lodId,
      });
      totalTriangles += Math.floor(prim.indices.length / 3);
      totalVertices += Math.floor(prim.positions.length / 3);
    }
  }

  const nodes = sceneInstances.map((inst, i) => {
    const t = inst?.transform && typeof inst.transform === 'object' ? inst.transform : {};
    return {
      index: i,
      name: inst?.name || inst?.id || `instance_${i}`,
      parent: null,
      path: [i],
      mesh: null,
      translation: Array.isArray(t.p) ? [...t.p] : [0, 0, 0],
      rotation: Array.isArray(t.r) ? [...t.r] : [0, 0, 0, 1],
      scale: Array.isArray(t.s) ? [...t.s] : [1, 1, 1],
    };
  });
  const bounds = MM.meshBounds(primitives) as Bounds | null;
  const composed: MeshModel = {
    json: { asset: { version: '2.0', generator: 'cosprite-scene3d' }, meshes: [] },
    bin: null,
    buffers: [],
    nodes,
    primitives,
    materials,
    textures,
    images,
    bounds,
    stats: {
      nodes: nodes.length,
      meshes: 0,
      primitives: primitives.length,
      vertices: totalVertices,
      triangles: totalTriangles,
      materials: materials.length,
      textures: textures.length,
      images: images.length,
    },
  };

  const lodSelections: SceneLodSelection[] = groups.map((group) => {
    const pick = S3L.selectLod(group.levels, distance);
    const ref = pick ? S3.normalizeRef(pick.model) : null;
    return {
      instance: group.instance,
      lod: pick ? pick.id ?? null : null,
      model: ref?.ok ? ref.path : null,
      maxDistance: pick && pick.maxDistance != null ? Number(pick.maxDistance) : null,
    };
  });

  const errors = [...(loaded.validation?.errors || []), ...(loaded.loadIssues || [])];
  const warnings = [...(loaded.validation?.warnings || [])];
  const meta = doc.meta && typeof doc.meta === 'object' ? doc.meta : {};
  const summary: SceneSummary = {
    format: String(doc.format ?? ''),
    units: String(doc.units ?? 'm'),
    name: String(meta.name ?? meta.title ?? ''),
    counts: {
      instances: sceneInstances.length,
      visible: visibleCount,
      hidden: hiddenCount,
      collision: (doc.collision || []).length,
      lods: (doc.lods || []).length,
      lodGroups: groups.length,
      triangles: totalTriangles,
      vertices: totalVertices,
    },
    bounds,
    instances,
    lodSelections,
    distance,
    errors,
    warnings,
    ok: errors.length === 0,
  };
  return { composed, summary };
}

/** Cheap LOD selection signature at a view distance, used to avoid recomposing on unchanged selections. */
export function sceneLodSelectionKey(doc: any, distance: number): string {
  const groups = S3L.lodGroups(doc) as { instance: string; levels: any[] }[];
  return groups.map((group) => {
    const pick = S3L.selectLod(group.levels, distance);
    return group.instance + ':' + (pick ? (pick.id ?? '') : '');
  }).join('|');
}

/** Clear message for a list of scene validation/load errors. */
export function formatSceneErrors(errors: SceneIssue[]): string {
  return errors.map((e) => e.message).join('\n');
}
