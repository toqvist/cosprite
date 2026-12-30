// State for the 3D model tab (glTF .glb/.gltf, imported .obj/.fbx, and editable .scene3d.json
// scenes) and its optional rig3d.json skeleton and anim3d.json clips. Kept apart from the other
// document stores so their undo stacks and save timers never mix; the app's view decides which
// one is visible.
import { create } from 'zustand';
import { api, bytesToBase64, isScene3dPath } from '../lib/api';
import { MM, R3, R3Api, R3C, R3E, R3M, S3 } from './lib';
import type { MeshModel } from './lib';
import { loadModelFile, modelFormat, editableFormat, resolveRelPath, readTextureImage } from './load';
import { composeSceneState, composeSceneWithResources, loadSceneDoc, loadSceneFile, sceneLodSelectionKey, type SceneResource, type SceneState } from './scene';

export type ModelView = 'persp' | 'front' | 'right' | 'back' | 'left';
export type ModelTool = 'select' | 'move' | 'rotate' | 'scale';
export type PrimitiveKind = 'box' | 'sphere' | 'plane';
export type ModelEditMode = 'object' | 'mesh';
export type MeshSelMode = 'vertex' | 'face';
export interface MeshPrimitiveTarget { nodeIndex: number; primitiveIndex: number }
export type ModelDoc = Record<string, any>;
export interface MeshEditResult { doc: ModelDoc; bin: Uint8Array | null; buffers: Uint8Array[] | null; faceIndices?: number[]; vertexIndices?: number[] }

export interface ModelSnapshot {
  doc: ModelDoc;
  rig: any | null;
  anim: any | null;
  bin: Uint8Array | null;
  buffers: Uint8Array[] | null;
}

export interface ModelState {
  path: string | null;
  format: 'glb' | 'gltf' | 'scene3d' | null;
  /** Target path for the next save when an imported OBJ/FBX will be written as GLB. */
  savePath: string | null;
  doc: ModelDoc | null;
  model: MeshModel | null;
  bin: Uint8Array | null;
  buffers: Uint8Array[] | null;
  images: Record<string, Uint8Array> | null;
  reloadTick: number;
  past: ModelSnapshot[]; future: ModelSnapshot[];
  savedText: string;
  savedBuffers: string[];
  saveState: 'saved' | 'saving' | 'dirty' | 'error';
  error: string | null;
  sel: number[];
  selJoint: string | null;
  tool: ModelTool;
  editMode: ModelEditMode;
  meshSelMode: MeshSelMode;
  meshTarget: MeshPrimitiveTarget | null;
  meshVertexSel: number[];
  meshFaceSel: number[];
  view: ModelView;
  wireframe: boolean;
  textures: boolean;
  showBones: boolean;
  grid: boolean;
  axes: boolean;
  fit: number;
  tick: number;
  // Rig and clips: sidecars next to the model, or null when absent.
  rigPath: string | null;
  rig: any | null;
  rigSaved: string;
  rigError: string | null;
  animPath: string | null;
  anim: any | null;
  animSaved: string;
  animError: string | null;
  posed: MeshModel | null;
  clipId: string | null;
  frame: number;
  playing: boolean;
  /** Transient rig parameter slider overrides; view-only, never saved or recorded in undo history. */
  params: Record<string, number>;
  // scene3d editing: parsed scene, loaded models, summary and composed model.
  scene: SceneState | null;
}

const initial = () => ({
  path: null, format: null, savePath: null, doc: null, model: null, bin: null, buffers: null, images: {}, reloadTick: 0,
  past: [], future: [], savedText: '', savedBuffers: [] as string[], saveState: 'saved' as const, error: null,
  sel: [], selJoint: null, tool: 'select' as ModelTool, editMode: 'object' as ModelEditMode, meshSelMode: 'face' as MeshSelMode, meshTarget: null as MeshPrimitiveTarget | null, meshVertexSel: [] as number[], meshFaceSel: [] as number[], view: 'persp' as ModelView, wireframe: false, textures: true, showBones: false, grid: true, axes: true, fit: 0, tick: 0,
  rigPath: null, rig: null, rigSaved: '', rigError: null,
  animPath: null, anim: null, animSaved: '', animError: null,
  posed: null, clipId: null, frame: 0, playing: false, params: {} as Record<string, number>,
  scene: null,
});

export const useM = create<ModelState>(() => initial());

export const mget = () => useM.getState();
export const mset = (p: Partial<ModelState> | ((s: ModelState) => Partial<ModelState>)) => useM.setState(p as any);

let toastFn: (t: string) => void = () => {};
export function setModelToast(fn: (t: string) => void) { toastFn = fn; }
export const mtoast = (t: string) => toastFn(t);

const loadDoc = (doc: ModelDoc, buffers: Uint8Array[] | null, images: Record<string, Uint8Array> | null = null): MeshModel =>
  MM.loadMesh(doc, { buffers: buffers || undefined, images: images || undefined }) as MeshModel;
const pruneSel = (sel: number[], doc: ModelDoc) => sel.filter((i) => Number.isInteger(i) && i >= 0 && i < (doc.nodes || []).length);

function primitiveForTarget(model: MeshModel | null, target: MeshPrimitiveTarget | null) {
  if (!model || !target) return null;
  return (model.primitives || []).find((p: any) => p.nodeIndex === target.nodeIndex && p.primitiveIndex === target.primitiveIndex) || null;
}

function defaultMeshTarget(model: MeshModel | null, sel: number[], preferred: MeshPrimitiveTarget | null = null): MeshPrimitiveTarget | null {
  const prims = model?.primitives || [];
  if (!prims.length) return null;
  for (const nodeIndex of sel) {
    const p = prims.find((x: any) => x.nodeIndex === nodeIndex);
    if (p) return { nodeIndex: p.nodeIndex, primitiveIndex: p.primitiveIndex };
  }
  if (preferred && primitiveForTarget(model, preferred)) return { ...preferred };
  const first = prims[0];
  return { nodeIndex: first.nodeIndex, primitiveIndex: first.primitiveIndex };
}

function pruneMeshState(
  editMode: ModelEditMode,
  model: MeshModel | null,
  target: MeshPrimitiveTarget | null,
  sel: number[],
  vertexSel: number[],
  faceSel: number[],
) {
  let nextTarget = target && primitiveForTarget(model, target) ? { ...target } : null;
  if (!nextTarget && editMode === 'mesh') nextTarget = defaultMeshTarget(model, sel);
  if (!nextTarget) return { meshTarget: null, meshVertexSel: [], meshFaceSel: [] };
  const prim = primitiveForTarget(model, nextTarget);
  const vertexCount = Math.floor((prim?.positions?.length || 0) / 3);
  const faceCount = Math.floor((prim?.indices?.length || 0) / 3);
  return {
    meshTarget: nextTarget,
    meshVertexSel: [...new Set(vertexSel)].filter((i) => Number.isInteger(i) && i >= 0 && i < vertexCount).sort((a, b) => a - b),
    meshFaceSel: [...new Set(faceSel)].filter((i) => Number.isInteger(i) && i >= 0 && i < faceCount).sort((a, b) => a - b),
  };
}

export function sidecarPaths(path: string) {
  const base = path.replace(/\.(glb|gltf|obj|fbx)$/i, '');
  return { rig: base + '.rig3d.json', anim: base + '.anim3d.json' };
}

async function readOptional(path: string | null): Promise<string | null> {
  if (!path) return null;
  try { return await api.read(path); } catch { return null; }
}

function findActiveClip(s: Pick<ModelState, 'anim' | 'clipId'>) {
  if (!s.anim || !s.clipId) return null;
  return R3C.findClip(s.anim, s.clipId);
}

const finiteNum = (v: any): v is number => typeof v === 'number' && Number.isFinite(v);

export interface RigParamRow {
  id: string;
  name: string;
  min: number;
  max: number;
  step: number;
  default: number;
  value: number;
}

/** Clamp a parameter value to its declared range (defaults to -1..1 when a range is missing). */
export function clampRigParam(p: any, value: number): number {
  const min = finiteNum(p?.min) ? p.min : -1;
  const max = finiteNum(p?.max) ? p.max : 1;
  const lo = Math.min(min, max), hi = Math.max(min, max);
  const v = finiteNum(value) ? value : 0;
  return Math.max(lo, Math.min(hi, v));
}

/** Slider rows for a rig's parameters, applying transient overrides (defaults when untouched). */
export function rigParamRows(rig: any, overrides: Record<string, number> = {}): RigParamRow[] {
  const out: RigParamRow[] = [];
  const seen = new Set<string>();
  for (const p of Array.isArray(rig?.params) ? rig.params : []) {
    if (!p || typeof p.id !== 'string' || !p.id || seen.has(p.id)) continue;
    seen.add(p.id);
    const min = finiteNum(p.min) ? p.min : -1;
    const max = finiteNum(p.max) ? p.max : 1;
    const lo = Math.min(min, max), hi = Math.max(min, max);
    const def = clampRigParam(p, finiteNum(p.default) ? p.default : 0);
    const raw = overrides?.[p.id];
    out.push({
      id: p.id,
      name: typeof p.name === 'string' && p.name ? p.name : p.id,
      min: lo,
      max: hi,
      step: finiteNum(p.step) && p.step > 0 ? p.step : 0.01,
      default: def,
      value: finiteNum(raw) ? clampRigParam(p, raw) : def,
    });
  }
  return out;
}

/** Evaluator channel map (`param:<id>`) for the transient slider overrides, clamped to each range. */
export function rigParamChannels(rig: any, overrides: Record<string, number> = {}): Record<string, number> {
  const out: Record<string, number> = {};
  if (!overrides) return out;
  for (const p of Array.isArray(rig?.params) ? rig.params : []) {
    if (!p || typeof p.id !== 'string' || !p.id) continue;
    const raw = overrides[p.id];
    if (!finiteNum(raw)) continue;
    out[`param:${p.id}`] = clampRigParam(p, raw);
  }
  return out;
}

export interface ModelPoseInput {
  model: MeshModel | null;
  rig: any | null;
  anim: any | null;
  clipId: string | null;
  frame: number;
  params?: Record<string, number>;
}

/** Evaluate the active clip frame (or the bind pose) with slider overrides; null when the rig cannot be posed. */
export function evaluateModelPose(s: ModelPoseInput, opts: { mesh?: boolean } = {}): any | null {
  if (!s.model || !s.rig) return null;
  if (!(s.rig.skeleton?.joints || []).length) return null;
  try {
    const ctx = R3E.prepareRig3d(s.model, s.rig);
    const clip = findActiveClip(s);
    const channels: Record<string, any> = clip ? R3C.sampleClip(clip, s.frame, { fps: clip.fps ?? s.anim?.fps ?? 24 }) : {};
    // Slider overrides layer over clip channels: an explicit slider value wins over a clip's own param key.
    Object.assign(channels, rigParamChannels(s.rig, s.params || {}));
    return R3E.evaluatePose(ctx, channels, opts);
  } catch {
    return null;
  }
}

/** Posed vertices for the active clip frame (or the bind pose), or null when no rig exists. */
export function computePosed(s: ModelPoseInput): MeshModel | null {
  return evaluateModelPose(s)?.model ?? null;
}

/** Raw sampled channel values at the active clip frame (editor inspector uses these). */
export function sampledChannels(s: Pick<ModelState, 'anim' | 'clipId' | 'frame'>): Record<string, number> {
  const clip = findActiveClip(s);
  if (!clip) return {};
  return R3C.sampleClip(clip, s.frame, { fps: clip.fps ?? s.anim?.fps ?? 24 });
}

function maxFrameOf(clip: any) {
  if (!clip) return 0;
  const len = Math.max(1, Math.round(clip.length || 0));
  return clip.loop ? len - 1 : len;
}

function refreshPosed(extra: Partial<ModelState> = {}) {
  const s = { ...mget(), ...extra } as ModelState;
  return { ...extra, posed: computePosed(s) };
}

function snapshotOf(s: ModelState): ModelSnapshot {
  return {
    doc: s.doc!,
    rig: s.rig ? JSON.parse(JSON.stringify(s.rig)) : null,
    anim: s.anim ? JSON.parse(JSON.stringify(s.anim)) : null,
    bin: s.bin,
    buffers: s.buffers,
  };
}

const bufferSignatures = (buffers: Uint8Array[] | null | undefined): string[] =>
  (buffers || []).map((b) => (b ? bytesToBase64(b) : ''));

function clampFrame(s: Pick<ModelState, 'anim' | 'clipId'>, frame: number) {
  const clip = findActiveClip(s);
  if (!clip) return 0;
  return Math.max(0, Math.min(maxFrameOf(clip), Math.round(Number.isFinite(frame) ? frame : 0)));
}

// ---------------------------------------------------------------------------------------
// open / save / history

// Only the latest open may write state; path, doc and model change together when it completes so
// the viewport never sees a new path paired with the previous file's geometry.
let openSeq = 0;

export async function openModel(path: string) {
  const seq = ++openSeq;
  await flushModelSave();
  if (seq !== openSeq) return false;
  mset({ error: null });
  if (isScene3dPath(path)) return openScene3dModel(path, seq);
  try {
    const loaded = await loadModelFile(path);
    if (seq !== openSeq) return false;
    const paths = sidecarPaths(path);
    const [rigText, animText] = await Promise.all([readOptional(paths.rig), readOptional(paths.anim)]);
    if (seq !== openSeq) return false;
    let rig: any = null, rigError: string | null = null, rigSaved = '';
    if (rigText != null) {
      try { rig = R3.parseRig3d(rigText); rigSaved = R3.stringifyRig3d(rig); }
      catch (e) { rigError = String((e as Error)?.message || e); }
    }
    let anim: any = null, animError: string | null = null, animSaved = '';
    if (animText != null) {
      try { anim = R3C.parseAnim3d(animText); animSaved = R3C.stringifyAnim3d(anim); }
      catch (e) { animError = String((e as Error)?.message || e); }
    }
    const clipId = anim?.clips?.[0]?.id ?? null;
    const next = {
      path, format: loaded.format, savePath: loaded.savePath, doc: loaded.doc, model: loaded.model, bin: loaded.bin, buffers: loaded.buffers, images: loaded.images,
      reloadTick: mget().reloadTick + 1,
      savedText: loaded.savedText, savedBuffers: bufferSignatures(loaded.buffers), saveState: 'saved' as const, past: [], future: [], sel: [], selJoint: null,
      editMode: 'object' as ModelEditMode, meshSelMode: 'face' as MeshSelMode, meshTarget: null, meshVertexSel: [], meshFaceSel: [],
      error: null, tool: 'select' as ModelTool, view: 'persp' as ModelView, tick: mget().tick + 1,
      rigPath: rig ? paths.rig : null, rig, rigSaved, rigError,
      animPath: anim ? paths.anim : null, anim, animSaved, animError,
      clipId, frame: 0, playing: false, params: {}, scene: null,
    };
    mset({ ...next, posed: computePosed({ ...mget(), ...next } as ModelState) });
    try { localStorage.setItem('lastModel', path); } catch {}
    return true;
  } catch (e) {
    if (seq !== openSeq) return false;
    const failedSource = modelFormat(path);
    mset({
      path, format: failedSource ? editableFormat(failedSource) : null, savePath: null, doc: null, model: null, bin: null, buffers: null, images: {},
      reloadTick: mget().reloadTick + 1,
      savedText: '', savedBuffers: [], saveState: 'saved', past: [], future: [], sel: [], selJoint: null, tool: 'select' as ModelTool,
      editMode: 'object' as ModelEditMode, meshSelMode: 'face' as MeshSelMode, meshTarget: null, meshVertexSel: [], meshFaceSel: [],
      error: String((e as Error)?.message || e),
      rigPath: null, rig: null, rigSaved: '', rigError: null, animPath: null, anim: null, animSaved: '', animError: null,
      posed: null, clipId: null, frame: 0, playing: false, params: {}, scene: null,
      tick: mget().tick + 1,
    });
    return false;
  }
}

async function openScene3dModel(path: string, seq: number): Promise<boolean> {
  try {
    const loaded = await loadSceneFile(path, { distance: 0 });
    if (seq !== openSeq) return false;
    mset({
      path, format: 'scene3d', doc: loaded.doc, model: loaded.composed, bin: null, buffers: null, images: {},
      reloadTick: mget().reloadTick + 1,
      savedText: loaded.text, savedBuffers: [], saveState: 'saved', past: [], future: [], sel: [], selJoint: null,
      editMode: 'object' as ModelEditMode, meshSelMode: 'face' as MeshSelMode, meshTarget: null, meshVertexSel: [], meshFaceSel: [],
      error: null, tool: 'select', view: 'persp', tick: mget().tick + 1,
      rigPath: null, rig: null, rigSaved: '', rigError: null,
      animPath: null, anim: null, animSaved: '', animError: null,
      posed: null, clipId: null, frame: 0, playing: false, params: {},
      scene: loaded,
    });
    try { localStorage.setItem('lastModel', path); } catch {}
    return true;
  } catch (e) {
    if (seq !== openSeq) return false;
    mset({
      path, format: 'scene3d', doc: null, model: null, bin: null, buffers: null, images: {},
      reloadTick: mget().reloadTick + 1,
      savedText: '', savedBuffers: [], saveState: 'saved', past: [], future: [], sel: [], selJoint: null, tool: 'select', view: 'persp',
      editMode: 'object' as ModelEditMode, meshSelMode: 'face' as MeshSelMode, meshTarget: null, meshVertexSel: [], meshFaceSel: [],
      error: String((e as Error)?.message || e),
      rigPath: null, rig: null, rigSaved: '', rigError: null, animPath: null, anim: null, animSaved: '', animError: null,
      posed: null, clipId: null, frame: 0, playing: false, params: {}, scene: null,
      tick: mget().tick + 1,
    });
    return false;
  }
}

/** Re-select LODs for the open scene at a camera view distance, recomposing only when a level changes. */
export function setSceneViewDistance(distance: number) {
  const s = mget();
  if (s.format !== 'scene3d' || !s.scene || !Number.isFinite(distance)) return;
  const selectionKey = (list: { instance: string; lod: string | null }[]) => list.map((x) => x.instance + ':' + (x.lod ?? '')).join('|');
  const current = s.scene.summary;
  if (selectionKey(current.lodSelections) === sceneLodSelectionKey(s.scene.doc, distance)) return;
  const next = composeSceneState(s.scene, distance);
  mset({ model: next.composed, scene: { ...s.scene, composed: next.composed, summary: next.summary }, tick: s.tick + 1 });
}

// ---------------------------------------------------------------------------------------
// Scene editing: pure document edits through shared/scene3d/model.js, live composition and history

const pruneSceneSel = (sel: number[], doc: ModelDoc) => sel.filter((i) => Number.isInteger(i) && i >= 0 && i < (doc.instances || []).length);

function sceneCommitDoc(doc: ModelDoc, record = true, opts: { resources?: Record<string, SceneResource>; select?: number[] } = {}): boolean {
  const s = mget();
  if (s.format !== 'scene3d' || !s.scene || !s.doc || !s.path) return false;
  let next: SceneState;
  try {
    next = composeSceneWithResources(s.path, doc, s.scene.text ?? '', opts.resources || s.scene.resources || {}, s.scene.summary.distance);
  } catch (e) {
    mtoast('Edit failed: ' + String((e as Error)?.message || e));
    return false;
  }
  const past = record ? [...s.past, snapshotOf(s)].slice(-100) : s.past;
  const future = record ? [] : s.future;
  const sel = pruneSceneSel(opts.select ?? s.sel, doc);
  mset({ doc, scene: next, model: next.composed, past, future, sel, saveState: 'dirty', tick: s.tick + 1 });
  scheduleSave();
  return true;
}

async function sceneCommitDocAsync(doc: ModelDoc, opts: { record?: boolean; select?: number[] } = {}): Promise<boolean> {
  const s = mget();
  if (s.format !== 'scene3d' || !s.scene || !s.doc || !s.path) return false;
  const path = s.path;
  const sourceDoc = s.doc;
  let next: SceneState;
  try {
    next = await loadSceneDoc(path, doc, { text: s.scene.text ?? '', resources: s.scene.resources || {}, distance: s.scene.summary.distance });
  } catch (e) {
    mtoast('Edit failed: ' + String((e as Error)?.message || e));
    return false;
  }
  const cur = mget();
  if (cur.path !== path || cur.format !== 'scene3d' || cur.doc !== sourceDoc || !cur.scene) return false;
  const record = opts.record !== false;
  const past = record ? [...cur.past, snapshotOf(cur)].slice(-100) : cur.past;
  const future = record ? [] : cur.future;
  const sel = pruneSceneSel(opts.select ?? cur.sel, doc);
  mset({ doc, scene: next, model: next.composed, past, future, sel, saveState: 'dirty', tick: cur.tick + 1 });
  scheduleSave();
  return true;
}

function sceneSelectedIndex(): number | null {
  const s = mget();
  if (s.format !== 'scene3d' || !s.doc) return null;
  const instances = s.doc.instances || [];
  const valid = s.sel.filter((i) => Number.isInteger(i) && i >= 0 && i < instances.length);
  return valid.length === 1 ? valid[0] : null;
}

function sceneAssetRef(assetPath: string): string | null {
  const s = mget();
  if (!s.path) return null;
  const resolved = S3.sceneRefForPath(s.path, assetPath);
  if (!resolved.ok) { mtoast(resolved.message); return null; }
  return resolved.path as string;
}

/** Add a project model as a new instance and select it; resolves the reference from the scene folder. */
export async function sceneAddModel(assetPath: string): Promise<boolean> {
  const s = mget();
  if (s.format !== 'scene3d' || !s.doc || !s.path) return false;
  const ref = sceneAssetRef(assetPath);
  if (!ref) return false;
  let doc: ModelDoc;
  try { doc = S3.addSceneInstance(s.doc, { model: ref }) as ModelDoc; }
  catch (e) { mtoast(String((e as Error)?.message || e)); return false; }
  return sceneCommitDocAsync(doc, { record: true, select: [(doc.instances || []).length - 1] });
}

/** Replace the selected instance's model with a project asset, loading it for the viewport. */
export async function sceneReplaceModel(assetPath: string): Promise<boolean> {
  const s = mget();
  if (s.format !== 'scene3d' || !s.doc || !s.path) return false;
  const index = sceneSelectedIndex();
  if (index == null) { mtoast('Select one instance to replace its model'); return false; }
  const inst = s.doc.instances[index];
  const ref = sceneAssetRef(assetPath);
  if (!ref) return false;
  let doc: ModelDoc;
  try { doc = S3.replaceSceneInstanceModel(s.doc, inst.id, ref) as ModelDoc; }
  catch (e) { mtoast(String((e as Error)?.message || e)); return false; }
  return sceneCommitDocAsync(doc, { record: true, select: [index] });
}

/** Update one instance's name, visibility or transform. */
export function sceneUpdateInstance(index: number, patch: { name?: string | null; visible?: boolean; transform?: { p?: number[]; r?: number[]; s?: number[] } }): boolean {
  const s = mget();
  if (s.format !== 'scene3d' || !s.doc) return false;
  const inst = s.doc.instances?.[index];
  if (!inst) return false;
  try { return sceneCommitDoc(S3.updateSceneInstance(s.doc, inst.id, patch) as ModelDoc, true); }
  catch (e) { mtoast(String((e as Error)?.message || e)); return false; }
}

/** Update the single selected instance. */
export function sceneUpdateSelection(patch: { name?: string | null; visible?: boolean; transform?: { p?: number[]; r?: number[]; s?: number[] } }): boolean {
  const index = sceneSelectedIndex();
  return index == null ? false : sceneUpdateInstance(index, patch);
}

/** Delete the selected instances and the colliders and LOD levels bound to them. */
export function sceneRemoveSelection(): boolean {
  const s = mget();
  if (s.format !== 'scene3d' || !s.doc) return false;
  const source = s.doc;
  const ids = s.sel.map((i) => source.instances?.[i]?.id).filter((id: any) => typeof id === 'string');
  if (!ids.length) return false;
  try { return sceneCommitDoc(S3.removeSceneInstances(source, ids) as ModelDoc, true, { select: [] }); }
  catch (e) { mtoast(String((e as Error)?.message || e)); return false; }
}

/** Duplicate the selected instances (and their collision/LOD setup), selecting the copies. */
export function sceneDuplicateSelection(): boolean {
  const s = mget();
  if (s.format !== 'scene3d' || !s.doc) return false;
  const source = s.doc;
  const ids = s.sel.map((i) => source.instances?.[i]?.id).filter((id: any) => typeof id === 'string');
  if (!ids.length) return false;
  const before = (source.instances || []).length;
  let doc: ModelDoc;
  try { doc = S3.duplicateSceneInstances(source, ids) as ModelDoc; }
  catch (e) { mtoast(String((e as Error)?.message || e)); return false; }
  const added: number[] = [];
  for (let i = before; i < (doc.instances || []).length; i++) added.push(i);
  return sceneCommitDoc(doc, true, { select: added });
}

/** Apply a world-space matrix to the selected instances (live without history during a gizmo drag). */
export function sceneTransformSelection(matrix: ArrayLike<number>, opts: { record?: boolean; baseDoc?: ModelDoc } = {}): boolean {
  const s = mget();
  if (s.format !== 'scene3d' || !s.doc || !s.sel.length) return false;
  const source = opts.baseDoc || s.doc;
  const ids = s.sel
    .filter((i) => Number.isInteger(i) && i >= 0 && i < (source.instances || []).length)
    .map((i) => source.instances[i]?.id)
    .filter((id: any) => typeof id === 'string');
  if (!ids.length) return false;
  let doc: ModelDoc;
  try { doc = S3.transformSceneInstances(source, ids, matrix) as ModelDoc; }
  catch (e) { if (opts.record !== false) mtoast(String((e as Error)?.message || e)); return false; }
  return sceneCommitDoc(doc, opts.record !== false);
}

/** Add a box, sphere or convex collider to the selected instance (or `instanceIndex`). */
export function sceneAddCollider(type: 'box' | 'sphere' | 'convex', instanceIndex?: number): boolean {
  const s = mget();
  if (s.format !== 'scene3d' || !s.doc) return false;
  const index = instanceIndex ?? sceneSelectedIndex();
  const inst = index != null ? s.doc.instances?.[index] : null;
  if (!inst) { mtoast('Select one instance to add a collider'); return false; }
  try { return sceneCommitDoc(S3.addSceneCollider(s.doc, { instance: inst.id, type }) as ModelDoc, true); }
  catch (e) { mtoast(String((e as Error)?.message || e)); return false; }
}

export function sceneUpdateCollider(colliderId: string, patch: Record<string, any>): boolean {
  const s = mget();
  if (s.format !== 'scene3d' || !s.doc) return false;
  try { return sceneCommitDoc(S3.updateSceneCollider(s.doc, colliderId, patch) as ModelDoc, true); }
  catch (e) { mtoast(String((e as Error)?.message || e)); return false; }
}

export function sceneRemoveCollider(colliderId: string): boolean {
  const s = mget();
  if (s.format !== 'scene3d' || !s.doc) return false;
  try { return sceneCommitDoc(S3.removeSceneCollider(s.doc, colliderId) as ModelDoc, true); }
  catch (e) { mtoast(String((e as Error)?.message || e)); return false; }
}

/** Add a LOD level for the selected instance starting from its own model. */
export function sceneAddLod(instanceIndex?: number): boolean {
  const s = mget();
  if (s.format !== 'scene3d' || !s.doc) return false;
  const index = instanceIndex ?? sceneSelectedIndex();
  const inst = index != null ? s.doc.instances?.[index] : null;
  if (!inst) { mtoast('Select one instance to add a LOD level'); return false; }
  try { return sceneCommitDoc(S3.addSceneLod(s.doc, { instance: inst.id, model: inst.model }) as ModelDoc, true); }
  catch (e) { mtoast(String((e as Error)?.message || e)); return false; }
}

export function sceneUpdateLod(lodId: string, patch: { maxDistance?: number | null; instance?: string | null }): boolean {
  const s = mget();
  if (s.format !== 'scene3d' || !s.doc) return false;
  try { return sceneCommitDoc(S3.updateSceneLod(s.doc, lodId, patch) as ModelDoc, true); }
  catch (e) { mtoast(String((e as Error)?.message || e)); return false; }
}

/** Change a LOD level's model from a project asset, loading it for the viewport. */
export async function sceneSetLodModel(lodId: string, assetPath: string): Promise<boolean> {
  const s = mget();
  if (s.format !== 'scene3d' || !s.doc || !s.path) return false;
  const ref = sceneAssetRef(assetPath);
  if (!ref) return false;
  let doc: ModelDoc;
  try { doc = S3.updateSceneLod(s.doc, lodId, { model: ref }) as ModelDoc; }
  catch (e) { mtoast(String((e as Error)?.message || e)); return false; }
  return sceneCommitDocAsync(doc, { record: true, select: s.sel });
}

export function sceneRemoveLod(lodId: string): boolean {
  const s = mget();
  if (s.format !== 'scene3d' || !s.doc) return false;
  try { return sceneCommitDoc(S3.removeSceneLod(s.doc, lodId) as ModelDoc, true); }
  catch (e) { mtoast(String((e as Error)?.message || e)); return false; }
}

let saveTimer: any = null;
function scheduleSave() {
  mset({ saveState: 'dirty' });
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveModel, 600);
}

export async function saveModel() {
  clearTimeout(saveTimer); saveTimer = null;
  const s = mget();
  if (!s.doc || !s.path || !s.format) return;
  if (s.format === 'scene3d') {
    let sceneText: string;
    try { sceneText = S3.stringifyScene3d(s.doc) as string; }
    catch (e) { mset({ saveState: 'error' }); mtoast('Save failed: ' + (e as Error).message); return; }
    if (sceneText === s.savedText) { mset({ saveState: 'saved' }); return; }
    mset({ saveState: 'saving' });
    try {
      await api.write(s.path, sceneText);
      mset((st) => ({
        savedText: sceneText,
        saveState: st.saveState === 'saving' ? 'saved' : st.saveState,
        scene: st.scene ? { ...st.scene, text: sceneText } : st.scene,
      }));
    } catch (e) { mset({ saveState: 'error' }); mtoast('Save failed: ' + (e as Error).message); }
    return;
  }
  let text: string;
  let payload: { content?: string; base64?: string };
  try {
    if (s.format === 'glb') {
      const bytes = MM.serializeMesh(s.doc, { format: 'glb', bin: s.bin }) as Uint8Array;
      text = bytesToBase64(bytes);
      payload = { base64: text };
    } else {
      text = MM.serializeMesh(s.doc, { format: 'gltf' }) as string;
      payload = { content: text };
    }
  } catch (e) {
    mset({ saveState: 'error' });
    mtoast('Save failed: ' + (e as Error).message);
    return;
  }
  let rigText: string | null = null, animText: string | null = null;
  try {
    rigText = s.rig ? (R3.stringifyRig3d(s.rig) as string) : null;
    animText = s.anim ? (R3C.stringifyAnim3d(s.anim) as string) : null;
  } catch (e) {
    mset({ saveState: 'error' });
    mtoast('Save failed: ' + (e as Error).message);
    return;
  }
  const target = s.savePath || s.path;
  // Edits that append geometry change an external .gltf buffer file as well as the JSON.
  const externalBuffers: { index: number; path: string; base64: string }[] = [];
  if (s.format === 'gltf') {
    const buffers = s.buffers || [];
    try {
      (s.doc.buffers || []).forEach((def: any, index: number) => {
        const uri = def?.uri;
        if (typeof uri !== 'string' || !uri || uri.startsWith('data:')) return;
        const bytes = buffers[index];
        if (!bytes) return;
        const base64 = bytesToBase64(bytes);
        if (s.savedBuffers?.[index] === base64) return;
        externalBuffers.push({ index, path: resolveRelPath(target, uri), base64 });
      });
    } catch (e) {
      mset({ saveState: 'error' });
      mtoast('Save failed: ' + (e as Error).message);
      return;
    }
  }
  const needDoc = text !== s.savedText || !!s.savePath;
  const needBuffers = externalBuffers.length > 0;
  const needRig = rigText != null && rigText !== s.rigSaved;
  const needAnim = animText != null && animText !== s.animSaved;
  if (!needDoc && !needBuffers && !needRig && !needAnim) { mset({ saveState: 'saved' }); return; }
  const paths = sidecarPaths(target);
  mset({ saveState: 'saving' });
  try {
    if (needDoc) {
      if (s.format === 'glb') await api.writeBinary(target, payload.base64!);
      else await api.write(target, payload.content!);
      if (s.savePath) mset({ savedText: text, path: target, savePath: null });
      else mset({ savedText: text });
    }
    if (needBuffers) {
      const nextBuffers = [...(s.savedBuffers || [])];
      for (const buf of externalBuffers) {
        await api.writeBinary(buf.path, buf.base64);
        nextBuffers[buf.index] = buf.base64;
      }
      mset({ savedBuffers: nextBuffers });
    }
    if (needRig) {
      const p = s.rigPath || paths.rig;
      await api.write(p, rigText!);
      mset({ rigPath: p, rigSaved: rigText! });
    }
    if (needAnim) {
      const p = s.animPath || paths.anim;
      await api.write(p, animText!);
      mset({ animPath: p, animSaved: animText! });
    }
    mset((st) => ({ saveState: st.saveState === 'saving' ? 'saved' : st.saveState }));
  } catch (e) {
    mset({ saveState: 'error' });
    mtoast('Save failed: ' + (e as Error).message);
  }
}

export async function flushModelSave() { if (saveTimer) await saveModel(); }

/** Replace the document with an edited one, keeping the previous snapshot for undo. */
export function modelCommit(doc: ModelDoc, record = true, opts: { bin?: Uint8Array | null; buffers?: Uint8Array[] | null; images?: Record<string, Uint8Array> | null } = {}): boolean {
  const s = mget();
  if (!s.doc) return false;
  const bin = opts.bin !== undefined ? opts.bin : s.bin;
  const buffers = opts.buffers !== undefined ? opts.buffers : s.buffers;
  const nextImages = opts.images || s.images;
  let model: MeshModel;
  try { model = loadDoc(doc, buffers, nextImages); }
  catch (e) { mtoast('Edit failed: ' + (e as Error).message); return false; }
  const sel = pruneSel(s.sel, doc);
  const next = {
    doc, model, bin, buffers, ...(opts.images ? { images: opts.images } : {}),
    past: record ? [...s.past, snapshotOf(s)].slice(-100) : s.past,
    future: record ? [] : s.future,
    sel,
    ...pruneMeshState(s.editMode, model, s.meshTarget, sel, s.meshVertexSel, s.meshFaceSel),
  };
  mset({ ...next, ...refreshPosed(next), tick: s.tick + 1 });
  scheduleSave();
  return true;
}

export function modelEditNode(index: number, patch: { translation?: number[]; rotation?: number[]; scale?: number[] }) {
  const s = mget();
  if (!s.doc) return;
  try { modelCommit(MM.setNodeTRS(s.doc, index, patch) as ModelDoc); }
  catch (e) { mtoast((e as Error).message); }
}

export function modelSetTool(tool: ModelTool) {
  if (tool === 'select' || tool === 'move' || tool === 'rotate' || tool === 'scale') mset({ tool });
}

/** Switch between object (node) editing and Mesh/UV editing. */
export function modelSetEditMode(mode: ModelEditMode) {
  if (mode !== 'object' && mode !== 'mesh') return;
  const s = mget();
  if (mode === 'object') { mset({ editMode: 'object' }); return; }
  const target = defaultMeshTarget(s.model, s.sel, s.meshTarget);
  if (!target) { mset({ editMode: 'mesh', meshTarget: null, meshVertexSel: [], meshFaceSel: [] }); return; }
  const sel = s.sel.includes(target.nodeIndex) ? s.sel : [target.nodeIndex];
  const mesh = pruneMeshState('mesh', s.model, target, sel, [], []);
  mset({ editMode: 'mesh', sel, ...mesh });
}

export function modelSetMeshSelMode(mode: MeshSelMode) {
  if (mode === 'vertex' || mode === 'face') mset({ meshSelMode: mode });
}

/** Select the primitive (node + glTF primitive index) edited in Mesh mode. */
export function modelSetMeshTarget(nodeIndex: number, primitiveIndex = 0): boolean {
  const s = mget();
  const prim = primitiveForTarget(s.model, { nodeIndex, primitiveIndex });
  if (!prim) return false;
  mset({ meshTarget: { nodeIndex, primitiveIndex }, meshVertexSel: [], meshFaceSel: [], sel: [nodeIndex] });
  return true;
}

export function modelClearMeshSelection() {
  mset({ meshVertexSel: [], meshFaceSel: [] });
}

export function modelSelectMeshVertices(indices: number[]) {
  const s = mget();
  const prim = primitiveForTarget(s.model, s.meshTarget);
  const count = Math.floor((prim?.positions?.length || 0) / 3);
  const next = [...new Set(indices)].filter((i) => Number.isInteger(i) && i >= 0 && i < count).sort((a, b) => a - b);
  mset({ meshVertexSel: next, meshFaceSel: [] });
}

export function modelSelectMeshFaces(indices: number[]) {
  const s = mget();
  const prim = primitiveForTarget(s.model, s.meshTarget);
  const count = Math.floor((prim?.indices?.length || 0) / 3);
  const next = [...new Set(indices)].filter((i) => Number.isInteger(i) && i >= 0 && i < count).sort((a, b) => a - b);
  mset({ meshFaceSel: next, meshVertexSel: [] });
}

function activeMeshTarget(s: ModelState): MeshPrimitiveTarget | null {
  return defaultMeshTarget(s.model, s.sel, s.meshTarget);
}

function commitMeshEditResult(result: MeshEditResult, record = true): boolean {
  return modelCommit(result.doc, record, { bin: result.bin, buffers: result.buffers });
}

/** Move the selected vertices of the current primitive by a local-space delta. */
export function modelMoveSelectedVertices(delta: number[], opts: { record?: boolean } = {}): boolean {
  const s = mget();
  const target = activeMeshTarget(s);
  if (!s.doc || !target || !s.meshVertexSel.length) return false;
  const vertexSel = [...s.meshVertexSel];
  try {
    const result = MM.moveVertices(s.doc, target, vertexSel, delta, { bin: s.bin, buffers: s.buffers }) as MeshEditResult;
    if (!commitMeshEditResult(result, opts.record !== false)) return false;
    mset({ meshTarget: target, meshVertexSel: vertexSel });
    return true;
  } catch (e) {
    if (opts.record !== false) mtoast((e as Error).message);
    return false;
  }
}

/** Delete the selected faces of the current primitive as one undo step. */
export function modelDeleteSelectedFaces(): boolean {
  const s = mget();
  const target = activeMeshTarget(s);
  if (!s.doc || !target || !s.meshFaceSel.length) return false;
  try {
    const result = MM.deleteFaces(s.doc, target, s.meshFaceSel, { bin: s.bin, buffers: s.buffers }) as MeshEditResult;
    if (!commitMeshEditResult(result)) return false;
    mset({ meshTarget: target, meshVertexSel: [], meshFaceSel: [] });
    return true;
  } catch (e) {
    mtoast((e as Error).message);
    return false;
  }
}

/** Duplicate selected faces and select the copies. */
export function modelDuplicateSelectedFaces(opts: { offset?: number[] } = {}): boolean {
  const s = mget();
  const target = activeMeshTarget(s);
  if (!s.doc || !target || !s.meshFaceSel.length) return false;
  try {
    const result = MM.duplicateFaces(s.doc, target, s.meshFaceSel, { ...opts, bin: s.bin, buffers: s.buffers }) as MeshEditResult;
    if (!commitMeshEditResult(result)) return false;
    const faces = result.faceIndices || [];
    const verts = result.vertexIndices || [];
    mset({
      meshTarget: target,
      meshFaceSel: s.meshSelMode === 'face' ? faces : [],
      meshVertexSel: s.meshSelMode === 'vertex' ? verts : [],
    });
    return true;
  } catch (e) {
    mtoast((e as Error).message);
    return false;
  }
}

/** Mirror selected faces across an axis plane and select the new geometry. */
export function modelMirrorSelectedFaces(axis: string | number = 'x', opts: { plane?: number; keepOriginal?: boolean } = {}): boolean {
  const s = mget();
  const target = activeMeshTarget(s);
  if (!s.doc || !target || !s.meshFaceSel.length) return false;
  try {
    const result = MM.mirrorFaces(s.doc, target, s.meshFaceSel, { ...opts, axis, bin: s.bin, buffers: s.buffers }) as MeshEditResult;
    if (!commitMeshEditResult(result)) return false;
    const faces = result.faceIndices || [];
    const verts = result.vertexIndices || [];
    mset({
      meshTarget: target,
      meshFaceSel: s.meshSelMode === 'face' ? faces : [],
      meshVertexSel: s.meshSelMode === 'vertex' ? verts : [],
    });
    return true;
  } catch (e) {
    mtoast((e as Error).message);
    return false;
  }
}

/** Offset the UVs of selected faces as one undo step. */
export function modelOffsetSelectedUVs(offset: number[]): boolean {
  const s = mget();
  const target = activeMeshTarget(s);
  if (!s.doc || !target || !s.meshFaceSel.length) return false;
  try {
    const result = MM.offsetUVs(s.doc, target, s.meshFaceSel, offset, { bin: s.bin, buffers: s.buffers }) as MeshEditResult;
    if (!commitMeshEditResult(result)) return false;
    mset({ meshTarget: target, meshVertexSel: [] });
    return true;
  } catch (e) { mtoast((e as Error).message); return false; }
}

/** Scale the UVs of selected faces around their centroid (or options.pivot). */
export function modelScaleSelectedUVs(scale: number | [number, number], options: { pivot?: [number, number] } = {}): boolean {
  const s = mget();
  const target = activeMeshTarget(s);
  if (!s.doc || !target || !s.meshFaceSel.length) return false;
  try {
    const result = MM.scaleUVs(s.doc, target, s.meshFaceSel, scale, { ...options, bin: s.bin, buffers: s.buffers }) as MeshEditResult;
    if (!commitMeshEditResult(result)) return false;
    mset({ meshTarget: target, meshVertexSel: [] });
    return true;
  } catch (e) { mtoast((e as Error).message); return false; }
}

/** Rotate the UVs of selected faces by degrees around their centroid (or options.pivot). */
export function modelRotateSelectedUVs(degrees: number, options: { pivot?: [number, number] } = {}): boolean {
  const s = mget();
  const target = activeMeshTarget(s);
  if (!s.doc || !target || !s.meshFaceSel.length) return false;
  try {
    const result = MM.rotateUVs(s.doc, target, s.meshFaceSel, degrees, { ...options, bin: s.bin, buffers: s.buffers }) as MeshEditResult;
    if (!commitMeshEditResult(result)) return false;
    mset({ meshTarget: target, meshVertexSel: [] });
    return true;
  } catch (e) { mtoast((e as Error).message); return false; }
}

/** Apply offset, scale and rotation to the UVs of selected faces as one undo step. */
export function modelTransformSelectedUVs(transform: { offset?: number[]; scale?: number | [number, number]; rotate?: number; pivot?: [number, number] }): boolean {
  const s = mget();
  const target = activeMeshTarget(s);
  if (!s.doc || !target || !s.meshFaceSel.length) return false;
  try {
    const result = MM.transformUVs(s.doc, target, s.meshFaceSel, transform, { bin: s.bin, buffers: s.buffers }) as MeshEditResult;
    if (!commitMeshEditResult(result)) return false;
    mset({ meshTarget: target, meshVertexSel: [] });
    return true;
  } catch (e) { mtoast((e as Error).message); return false; }
}

// Short aliases matching the shared mesh library operation names.
export const modelMoveVertices = modelMoveSelectedVertices;
export const modelDeleteFaces = modelDeleteSelectedFaces;
export const modelDuplicateFaces = modelDuplicateSelectedFaces;
export const modelMirrorFaces = modelMirrorSelectedFaces;
export const modelOffsetUVs = modelOffsetSelectedUVs;
export const modelScaleUVs = modelScaleSelectedUVs;
export const modelRotateUVs = modelRotateSelectedUVs;
export const modelTransformUVs = modelTransformSelectedUVs;

/** Add a unit primitive node and select it. */
export function modelAddPrimitive(kind: PrimitiveKind, opts: { translation?: number[]; name?: string; rotation?: number[]; scale?: number[] } = {}) {
  const s = mget();
  if (!s.doc) return;
  try {
    const added = MM.addPrimitiveNode(s.doc, kind, { ...opts, bin: s.bin, buffers: s.buffers }) as { doc: ModelDoc; bin: Uint8Array | null; buffers: Uint8Array[] };
    const index = (added.doc.nodes || []).length - 1;
    modelCommit(added.doc, true, { bin: added.bin, buffers: added.buffers });
    mset({ sel: [index] });
  } catch (e) { mtoast('Add failed: ' + (e as Error).message); }
}

/** Duplicate the selected nodes (with their subtrees) and select the copies. */
export function modelDuplicateSelection() {
  const s = mget();
  if (!s.doc || !s.sel.length) return;
  try {
    let doc: ModelDoc = s.doc;
    const added: number[] = [];
    const sorted = [...new Set(s.sel)].filter((i) => Number.isInteger(i) && i >= 0 && i < (doc.nodes || []).length).sort((a, b) => a - b);
    for (const index of sorted) {
      const before = (doc.nodes || []).length;
      doc = MM.duplicateNode(doc, index) as ModelDoc;
      added.push(before);
    }
    if (!added.length) return;
    modelCommit(doc);
    mset({ sel: added });
  } catch (e) { mtoast('Duplicate failed: ' + (e as Error).message); }
}

/** Delete the selected nodes and their subtrees. */
export function modelDeleteSelection() {
  const s = mget();
  if (!s.doc || !s.sel.length) return;
  try {
    const doc = MM.deleteNodes(s.doc, s.sel) as ModelDoc;
    modelCommit(doc);
    mset({ sel: [] });
  } catch (e) { mtoast('Delete failed: ' + (e as Error).message); }
}

/** Apply a world-space matrix to the selected nodes (live without history during a drag). */
export function modelTransformSelection(matrix: ArrayLike<number>, opts: { record?: boolean; baseDoc?: ModelDoc } = {}): boolean {
  const s = mget();
  if (!s.doc || !s.sel.length) return false;
  const source = opts.baseDoc || s.doc;
  try {
    const doc = MM.applyWorldTransform(source, s.sel, matrix) as ModelDoc;
    if (doc === source) return false;
    modelCommit(doc, opts.record !== false);
    return true;
  } catch (e) {
    if (opts.record !== false) mtoast((e as Error).message);
    return false;
  }
}

export type MaterialPatch = {
  name?: string;
  baseColorFactor?: number[];
  alphaMode?: 'OPAQUE' | 'MASK' | 'BLEND';
  doubleSided?: boolean;
};

/** Material index of the node's first primitive that has one; omitted index edits this material. */
function nodeMaterialIndex(nodeIndex: number, materialIndex?: number | null): number | null {
  if (materialIndex !== undefined) return materialIndex;
  const s = mget();
  const found = (s.model?.primitives || []).find((p: any) => p.nodeIndex === nodeIndex && p.materialIndex != null);
  return found ? found.materialIndex : null;
}

/** Edit a material's name, base colour, alpha mode or double-sided flag; creates a material when the node has none. */
export function modelEditMaterial(nodeIndex: number, patch: MaterialPatch, materialIndex?: number | null): boolean {
  const s = mget();
  if (!s.doc) return false;
  const index = nodeMaterialIndex(nodeIndex, materialIndex);
  try {
    const doc = index == null
      ? (MM.addMaterialForNode(s.doc, nodeIndex, patch) as { doc: ModelDoc }).doc
      : MM.setMaterial(s.doc, index, patch) as ModelDoc;
    return modelCommit(doc);
  } catch (e) {
    mtoast((e as Error).message);
    return false;
  }
}

let gestureBase: ModelSnapshot | null = null;

/** Start a drag gesture: live edits record no history until endModelGesture. */
export function beginModelGesture() {
  const s = mget();
  if (!s.doc) return;
  gestureBase = snapshotOf(s);
}

export function endModelGesture(changed = true) {
  const base = gestureBase;
  gestureBase = null;
  const s = mget();
  if (!base || !s.doc || !changed) return;
  mset({ past: [...s.past, base].slice(-100), future: [] });
  scheduleSave();
}

export function cancelModelGesture() { gestureBase = null; }

/** Set, replace or clear a material's base-colour texture from a project image path; null clears it. */
export async function modelSetMaterialTexture(nodeIndex: number, imagePath: string | null, materialIndex?: number | null): Promise<boolean> {
  const s = mget();
  if (!s.doc || !s.path) return false;
  if (imagePath == null || imagePath === '') {
    const index = nodeMaterialIndex(nodeIndex, materialIndex);
    if (index == null) return false;
    try { return modelCommit(MM.setMaterialBaseColorTexture(s.doc, index, null) as ModelDoc); }
    catch (e) { mtoast((e as Error).message); return false; }
  }
  let rel: string;
  try { rel = MM.relativeModelUri(s.path, String(imagePath)) as string; }
  catch (e) { mtoast((e as Error).message); return false; }
  let image: { bytes: Uint8Array; mimeType: string };
  try { image = await readTextureImage(String(imagePath)); }
  catch (e) { mtoast((e as Error).message); return false; }
  const cur = mget();
  if (!cur.doc || !cur.path || cur.path !== s.path) return false;
  // Images inside the model's folder stay external relative URIs; anything else would need a `..`
  // path that the mesh CLI refuses, so its bytes are embedded instead.
  const embed = rel.split('/').includes('..');
  const images = embed ? cur.images : { ...(cur.images || {}), [rel]: image.bytes };
  try {
    let doc = cur.doc;
    let index = nodeMaterialIndex(nodeIndex, materialIndex);
    if (index == null) {
      const added = MM.addMaterialForNode(doc, nodeIndex, {}) as { doc: ModelDoc; index: number };
      doc = added.doc;
      index = added.index;
    }
    doc = MM.setMaterialBaseColorTexture(doc, index, embed ? { bytes: image.bytes, mimeType: image.mimeType } : { uri: rel, mimeType: image.mimeType }) as ModelDoc;
    return modelCommit(doc, true, embed ? {} : { images });
  } catch (e) {
    mtoast((e as Error).message);
    return false;
  }
}

/** Replace the rig3d sidecar state with an edited copy, keeping history for undo. */
export function rigCommit(rig: any, record = true) {
  const s = mget();
  if (!s.doc || !rig) return;
  const next = {
    rig, rigError: null,
    rigPath: s.rigPath || (s.path ? sidecarPaths(s.path).rig : null),
    past: record ? [...s.past, snapshotOf(s)].slice(-100) : s.past,
    future: record ? [] : s.future,
  };
  mset({ ...next, ...refreshPosed(next), tick: s.tick + 1 });
  scheduleSave();
}

// ---------------------------------------------------------------------------------------
// Rig authoring: joints, skinning, auto-rig, IK and constraints.
//
// Every mutation runs through shared/rig3d/api.js on a deep copy (or validates with
// shared/rig3d/model.js before committing), records one undo snapshot and leaves rigError
// inline instead of throwing. Failing operations never touch the open model.

export interface RigJointInput {
  id: string;
  name?: string;
  parent?: string | null;
  role?: string | null;
  bind?: any;
  length?: number;
  control?: boolean;
}

export interface RigIKInput {
  id: string;
  joints: string[] | string;
  target: string | number[];
  tip?: string | null;
  bend?: string | number[] | null;
  mix?: number | string | null;
}

export interface RigConstraintInput {
  type: 'aim' | 'limit' | 'copy' | 'transform' | string;
  joint?: string;
  channel?: string;
  min?: number | string;
  max?: number | string;
  target?: string | number[];
  source?: string;
  from?: string;
  to?: string;
  factor?: number | string;
  offset?: number | string | number[];
  rotation?: boolean;
  position?: boolean;
  mix?: number | string;
}

const LIMB_ROLES = new Set(['arm_l', 'arm_r', 'leg_l', 'leg_r']);
const hasValue = (v: any) => v !== undefined && v !== null && v !== '';
const asNumber = (v: any) => (typeof v === 'string' ? Number(v) : v);

function rigGltfName(s: Pick<ModelState, 'path' | 'savePath'>): string | null {
  const target = s.savePath || s.path;
  return target ? target.split('/').pop() || target : null;
}

function roleValueFor(rig: any, role: string, jointId: string): string | string[] {
  const cur = rig?.skeleton?.roles?.[role];
  if (Array.isArray(cur)) return [...cur.filter((x) => x !== jointId), jointId];
  if (LIMB_ROLES.has(role)) {
    const list = typeof cur === 'string' && cur ? [cur, jointId] : [jointId];
    return list.filter((x, i) => list.indexOf(x) === i);
  }
  return jointId;
}

function splitJointList(value: string[] | string): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  return String(value ?? '').split(/[\s,]+/).map((v) => v.trim()).filter(Boolean);
}

function parseNumberList(text: string, count?: number): number[] | null {
  const cleaned = text.trim().replace(/^\[|\]$/g, '');
  if (!cleaned) return null;
  const parts = cleaned.split(/[\s,]+/).filter(Boolean);
  if (count != null && parts.length !== count) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isFinite(n))) return null;
  return nums;
}

function vecOrText(value: string | number[]): string | number[] {
  if (Array.isArray(value)) return value;
  const text = String(value ?? '').trim();
  const vec = parseNumberList(text, 3);
  return vec || text;
}

function offsetValue(value: number | string | number[]): number | number[] | string {
  if (typeof value === 'number' || Array.isArray(value)) return value;
  const text = String(value).trim();
  const nums = parseNumberList(text);
  if (nums && (nums.length === 3 || nums.length === 4)) return nums;
  if (nums && nums.length === 1) return nums[0];
  return text;
}

function rigStateBase(s: ModelState, rigOverride?: any) {
  const buffers = s.buffers || (s.bin ? [s.bin] : null);
  return {
    doc: s.doc, bin: s.bin, buffers,
    rig: rigOverride !== undefined ? rigOverride : s.rig,
    anim: s.anim, gltfName: rigGltfName(s),
  };
}

function commitAppliedRig(s: ModelState, state: any, opts: { selectJoint?: string | null } = {}): boolean {
  try {
    const buffers = state.buffers ?? (s.buffers || (s.bin ? [s.bin] : null));
    const bin = state.bin != null ? state.bin : s.bin;
    const rig = state.rig ?? s.rig;
    const anim = state.anim ?? s.anim;
    const model = loadDoc(state.doc, buffers, s.images);
    const hasSelect = Object.prototype.hasOwnProperty.call(opts, 'selectJoint');
    let selJoint = s.selJoint;
    if (hasSelect) selJoint = opts.selectJoint ?? null;
    else if (selJoint && !(rig?.skeleton?.joints || []).some((j: any) => j.id === selJoint)) selJoint = null;
    const next = {
      doc: state.doc, model, bin, buffers, rig, anim,
      rigPath: rig ? (s.rigPath || (s.path ? sidecarPaths(s.path).rig : null)) : s.rigPath,
      rigError: null,
      past: [...s.past, snapshotOf(s)].slice(-100), future: [],
      sel: hasSelect && opts.selectJoint ? [] : pruneSel(s.sel, state.doc), selJoint,
    };
    mset({ ...next, ...refreshPosed(next), tick: s.tick + 1 });
    scheduleSave();
    return true;
  } catch (e) {
    mset({ rigError: String((e as Error)?.message || e) });
    return false;
  }
}

function commitRigState(rig: any, opts: { doc?: ModelDoc; model?: MeshModel; selectJoint?: string | null } = {}): boolean {
  const s = mget();
  if (!s.doc || !rig) { mset({ rigError: 'No rig is open' }); return false; }
  const doc = opts.doc ?? s.doc;
  let model = opts.model ?? s.model;
  if (opts.doc && opts.doc !== s.doc) {
    try { model = loadDoc(doc, s.buffers, s.images); }
    catch (e) { mset({ rigError: 'Rig edit produced an invalid model: ' + (e as Error).message }); return false; }
  }
  const validation = R3.validateRig3d(rig, { model });
  if (!validation.ok) {
    mset({ rigError: validation.errors[0]?.message || 'Invalid rig' });
    return false;
  }
  const hasSelect = Object.prototype.hasOwnProperty.call(opts, 'selectJoint');
  let selJoint = s.selJoint;
  if (hasSelect) selJoint = opts.selectJoint ?? null;
  else if (selJoint && !(rig.skeleton?.joints || []).some((j: any) => j.id === selJoint)) selJoint = null;
  const next = {
    doc, model, rig, rigError: null,
    rigPath: s.rigPath || (s.path ? sidecarPaths(s.path).rig : null),
    past: [...s.past, snapshotOf(s)].slice(-100), future: [],
    sel: hasSelect && opts.selectJoint ? [] : pruneSel(s.sel, doc), selJoint,
  };
  mset({ ...next, ...refreshPosed(next), tick: s.tick + 1 });
  scheduleSave();
  return true;
}

/** Apply shared rig3d ops atomically, commit one undo step and report failures inline. */
export function rigApplyOps(ops: any[], opts: { selectJoint?: string | null } = {}): boolean {
  const s = mget();
  if (!s.doc) { mset({ rigError: 'Open a model before editing the rig' }); return false; }
  if (s.format === 'scene3d') { mset({ rigError: '3D scenes are read-only' }); return false; }
  let result: any;
  try { result = R3Api.applyOps(rigStateBase(s), Array.isArray(ops) ? ops : [ops]); }
  catch (e) { mset({ rigError: String((e as Error)?.message || e) }); return false; }
  return commitAppliedRig(s, result.state, opts);
}

export function clearRigError() { mset({ rigError: null }); }

/** Biped landmarks scaled from the model's bounding box for a one-click auto-rig. */
export function autoRigLandmarks(bounds: any): any | null {
  const min = bounds?.min, max = bounds?.max;
  if (!Array.isArray(min) || !Array.isArray(max) || min.length < 3 || max.length < 3) return null;
  const cx = (min[0] + max[0]) / 2, cz = (min[2] + max[2]) / 2;
  const h = Math.max(1e-4, max[1] - min[1]);
  const w = Math.max(1e-4, max[0] - min[0]);
  const d = Math.max(1e-4, max[2] - min[2]);
  const x = (f: number) => cx + w * f;
  const y = (f: number) => min[1] + h * f;
  const z = (f: number) => cz + d * f;
  return {
    hips: [cx, y(0.5), cz], chest: [cx, y(0.72), cz], neck: [cx, y(0.86), cz], head: [cx, y(0.96), cz],
    shoulder_l: [x(0.18), y(0.74), cz], elbow_l: [x(0.34), y(0.58), cz], wrist_l: [x(0.44), y(0.42), cz],
    shoulder_r: [x(-0.18), y(0.74), cz], elbow_r: [x(-0.34), y(0.58), cz], wrist_r: [x(-0.44), y(0.42), cz],
    hip_l: [x(0.11), y(0.48), cz], knee_l: [x(0.12), y(0.26), z(0.08)], ankle_l: [x(0.12), y(0.01), cz], toe_l: [x(0.12), y(0.01), z(0.28)],
    hip_r: [x(-0.11), y(0.48), cz], knee_r: [x(-0.12), y(0.26), z(0.08)], ankle_r: [x(-0.12), y(0.01), cz], toe_r: [x(-0.12), y(0.01), z(0.28)],
  };
}

export function rigAddJoint(input: RigJointInput): string | null {
  const id = String(input?.id ?? '').trim();
  if (!id) { mset({ rigError: 'Joint id is required' }); return null; }
  const s = mget();
  if (!s.doc) { mset({ rigError: 'Open a model before adding joints' }); return null; }
  if (s.format === 'scene3d') { mset({ rigError: '3D scenes are read-only' }); return null; }
  const op: any = { op: 'addJoint', id, parent: input.parent ? input.parent : null };
  if (input.name != null && String(input.name).trim()) op.name = String(input.name).trim();
  if (input.bind != null) op.bind = input.bind;
  if (input.length != null) op.length = input.length;
  if (input.control) op.control = true;
  const ops: any[] = [op];
  const role = input.role != null ? String(input.role).trim() : '';
  if (role) {
    if (role === 'ground' || role === 'facing') { mset({ rigError: `role "${role}" cannot be assigned to a joint` }); return null; }
    ops.push({ op: 'setRoles', roles: { [role]: roleValueFor(s.rig, role, id) } });
  }
  return rigApplyOps(ops, { selectJoint: id }) ? id : null;
}

export function rigUpdateJoint(id: string, patch: { name?: string; parent?: string | null; bind?: any; length?: number; control?: boolean }): boolean {
  if (patch.name !== undefined && !String(patch.name).trim()) { mset({ rigError: 'Joint name cannot be empty' }); return false; }
  if (!id) { mset({ rigError: 'Joint id is required' }); return false; }
  const op: any = { op: 'bindJoint', id };
  if (patch.name !== undefined) op.name = String(patch.name).trim();
  if (patch.parent !== undefined) op.parent = patch.parent || null;
  if (patch.bind !== undefined) op.bind = patch.bind;
  if (patch.length !== undefined) op.length = patch.length;
  if (patch.control !== undefined) op.control = patch.control;
  return rigApplyOps([op]);
}

export function rigRenameJoint(id: string, name: string): boolean {
  return rigUpdateJoint(id, { name });
}

export function rigAssignRole(role: string, jointId: string): boolean {
  const name = String(role ?? '').trim();
  if (!name || name === 'ground' || name === 'facing') { mset({ rigError: `bad role "${role}"` }); return false; }
  const s = mget();
  if (!s.doc || !s.rig) { mset({ rigError: 'No rig is open' }); return false; }
  if (!(s.rig.skeleton?.joints || []).some((j: any) => j.id === jointId)) { mset({ rigError: `unknown joint "${jointId}"` }); return false; }
  return rigApplyOps([{ op: 'setRoles', roles: { [name]: roleValueFor(s.rig, name, jointId) } }]);
}

export function rigRemoveRole(role: string, jointId?: string | null): boolean {
  const name = String(role ?? '').trim();
  const s = mget();
  if (!s.doc || !s.rig) { mset({ rigError: 'No rig is open' }); return false; }
  const roles = s.rig.skeleton?.roles || {};
  if (!(name in roles)) { mset({ rigError: `unknown role "${role}"` }); return false; }
  const nextRig = JSON.parse(JSON.stringify(s.rig));
  const nextRoles = nextRig.skeleton.roles || (nextRig.skeleton.roles = {});
  const value = nextRoles[name];
  const before = JSON.stringify(value);
  if (Array.isArray(value)) {
    const rest = typeof jointId === 'string' ? value.filter((x: any) => x !== jointId) : [];
    if (rest.length) nextRoles[name] = rest; else delete nextRoles[name];
  } else if (typeof jointId !== 'string' || value === jointId) {
    delete nextRoles[name];
  }
  if (JSON.stringify(nextRoles[name]) === before) { mset({ rigError: `role "${role}" is not assigned to "${jointId}"` }); return false; }
  return commitRigState(nextRig);
}

export function rigDeleteJoint(id: string): boolean {
  const s = mget();
  if (!s.doc || !s.rig) { mset({ rigError: `unknown joint "${id}"` }); return false; }
  if (s.format === 'scene3d') { mset({ rigError: '3D scenes are read-only' }); return false; }
  const baseDoc = s.doc;
  const rig = s.rig;
  const joint = (rig.skeleton?.joints || []).find((j: any) => j.id === id);
  if (!joint) { mset({ rigError: `unknown joint "${id}"` }); return false; }
  if ((rig.skeleton?.joints || []).some((j: any) => j.parent === id)) { mset({ rigError: `joint "${id}" has child joints; delete them first` }); return false; }
  const ikRef = (rig.ik || []).find((ik: any) => ik && ((ik.joints || ik.bones || []).includes(id) || ik.target === id || ik.tip === id || ik.bend === id || ik.pole === id));
  if (ikRef) { mset({ rigError: `joint "${id}" is used by IK "${ikRef.id}"` }); return false; }
  const cRef = (rig.constraints || []).find((c: any) => c && ((c.joint ?? c.bone) === id || c.target === id || c.source === id));
  if (cRef) { mset({ rigError: `joint "${id}" is used by a ${cRef.type} constraint` }); return false; }
  const ctrlRef = (rig.controls || []).find((c: any) => c && (c.joint === id || (Array.isArray(c.joints) && c.joints.includes(id))));
  if (ctrlRef) { mset({ rigError: `joint "${id}" is used by control "${ctrlRef.id}"` }); return false; }
  const springRef = (rig.springs || []).find((sp: any) => sp && Array.isArray(sp.joints ?? sp.bones) && (sp.joints ?? sp.bones).includes(id));
  if (springRef) { mset({ rigError: `joint "${id}" is used by spring "${springRef.id}"` }); return false; }
  const driveRef = (rig.params || []).find((p: any) => (p.drive || []).some((d: any) => typeof d.target === 'string' && d.target.startsWith(`joint:${id}.`)));
  if (driveRef) { mset({ rigError: `joint "${id}" is driven by parameter "${driveRef.id}"` }); return false; }
  const clipRef = (s.anim?.clips || []).find((c: any) => (c.tracks || []).some((t: any) => typeof t.target === 'string' && t.target.startsWith(`joint:${id}.`)));
  if (clipRef) { mset({ rigError: `joint "${id}" is animated in clip "${clipRef.id}"` }); return false; }
  const nodeIndex = joint.node;
  const skinRef = (baseDoc.skins || []).find((sk: any, si: number) => Array.isArray(sk.joints) && Number.isInteger(nodeIndex) && sk.joints.includes(nodeIndex)
    && (baseDoc.nodes || []).some((n: any) => n.skin === si));
  if (skinRef) { mset({ rigError: `joint "${id}" is used by a mesh skin; unbind the mesh in the Skin tab first` }); return false; }
  const shapeRef = (rig.shapes || []).find((sh: any) => sh && Number.isInteger(nodeIndex) && sh.node === nodeIndex);
  if (shapeRef) { mset({ rigError: `joint "${id}" is used by shape "${shapeRef.name}"` }); return false; }
  const swRef = (rig.switches || []).find((sw: any) => sw && Number.isInteger(nodeIndex) && (sw.node === nodeIndex || Object.values(sw.variants || {}).includes(nodeIndex)));
  if (swRef) { mset({ rigError: `joint "${id}" is used by switch "${swRef.id}"` }); return false; }

  const nextRig = JSON.parse(JSON.stringify(rig));
  nextRig.skeleton.joints = nextRig.skeleton.joints.filter((j: any) => j.id !== id);
  const roles = nextRig.skeleton.roles || (nextRig.skeleton.roles = {});
  for (const [role, value] of Object.entries(roles)) {
    if (typeof value === 'string' && value === id) delete roles[role];
    else if (Array.isArray(value) && value.includes(id)) {
      const rest = value.filter((x: any) => x !== id);
      if (rest.length) roles[role] = rest; else delete roles[role];
    }
  }
  let nextDoc: ModelDoc | undefined;
  const node = Number.isInteger(nodeIndex) ? baseDoc.nodes?.[nodeIndex] : null;
  if (node) {
    const usedByOtherJoint = nextRig.skeleton.joints.some((j: any) => j.node === nodeIndex);
    const usedBySkin = (baseDoc.skins || []).some((sk: any, si: number) => Array.isArray(sk.joints) && sk.joints.includes(nodeIndex)
      && (baseDoc.nodes || []).some((n: any) => n.skin === si));
    const hasChildren = Array.isArray(node.children) && node.children.length > 0;
    if (!usedByOtherJoint && !usedBySkin && node.mesh == null && node.skin == null && !hasChildren) {
      const doc = JSON.parse(JSON.stringify(baseDoc));
      const remap = (i: number) => (i === nodeIndex ? null : i > nodeIndex ? i - 1 : i);
      for (const n of doc.nodes || []) {
        if (Array.isArray(n.children)) n.children = n.children.map(remap).filter((x: any) => x != null);
      }
      for (const scene of doc.scenes || []) {
        if (Array.isArray(scene.nodes)) scene.nodes = scene.nodes.map(remap).filter((x: any) => x != null);
      }
      for (const sk of doc.skins || []) {
        if (Array.isArray(sk.joints)) sk.joints = sk.joints.map(remap).filter((x: any) => x != null);
        if (Number.isInteger(sk.skeleton)) sk.skeleton = remap(sk.skeleton);
      }
      for (const anim of doc.animations || []) {
        for (const ch of anim.channels || []) if (ch.target && Number.isInteger(ch.target.node)) ch.target.node = remap(ch.target.node);
      }
      doc.nodes.splice(nodeIndex, 1);
      for (const j of nextRig.skeleton.joints) if (Number.isInteger(j.node)) j.node = remap(j.node) ?? j.node;
      for (const sh of nextRig.shapes || []) if (sh && Number.isInteger(sh.node) && sh.node > nodeIndex) sh.node -= 1;
      for (const sw of nextRig.switches || []) {
        if (sw && Number.isInteger(sw.node) && sw.node > nodeIndex) sw.node -= 1;
        if (sw && sw.variants) {
          for (const [key, value] of Object.entries(sw.variants)) if (Number.isInteger(value) && (value as number) > nodeIndex) sw.variants[key] = (value as number) - 1;
        }
      }
      nextDoc = doc;
    }
  }
  return commitRigState(nextRig, { ...(nextDoc ? { doc: nextDoc } : {}), selectJoint: null });
}

export function rigAutoRig(opts: { landmarks?: any; node?: number | string; bind?: boolean; ik?: boolean; bend?: number[]; selectJoint?: string | null } = {}): boolean {
  const s = mget();
  if (!s.doc) { mset({ rigError: 'Open a model before running auto-rig' }); return false; }
  if (s.format === 'scene3d') { mset({ rigError: '3D scenes are read-only' }); return false; }
  const landmarks = opts.landmarks ?? autoRigLandmarks(s.model?.bounds);
  if (!landmarks) { mset({ rigError: 'Auto-rig needs a model with bounds or explicit landmarks' }); return false; }
  const op: any = { op: 'autoRig', landmarks };
  if (opts.node != null) op.node = opts.node;
  if (opts.bind === false) op.bind = false;
  if (opts.ik === false) op.ik = false;
  if (opts.bend != null) op.bend = opts.bend;
  const applyOpts = Object.prototype.hasOwnProperty.call(opts, 'selectJoint') ? { selectJoint: opts.selectJoint } : {};
  return rigApplyOps([op], applyOpts);
}

export function rigBindMesh(nodeRef: number | string, opts: { joint?: string | null; joints?: string[] } = {}): boolean {
  if (nodeRef == null || nodeRef === '') { mset({ rigError: 'Choose a mesh node to bind' }); return false; }
  const op: any = { op: 'bind', node: nodeRef };
  if (opts.joint != null && opts.joint !== '') op.joint = opts.joint;
  else if (opts.joints != null) op.joints = opts.joints;
  return rigApplyOps([op]);
}

/** Remove a mesh node's skin binding and drop skins no node uses any more. */
export function rigUnbindMesh(nodeRef: number | string): boolean {
  const s = mget();
  if (!s.doc || !s.model) { mset({ rigError: 'Open a model before unbinding' }); return false; }
  if (typeof nodeRef !== 'number' || !Number.isInteger(nodeRef) || nodeRef < 0 || nodeRef >= (s.doc.nodes || []).length) {
    mset({ rigError: `node ${nodeRef} does not exist` });
    return false;
  }
  if (s.format === 'scene3d') { mset({ rigError: '3D scenes are read-only' }); return false; }
  if (s.doc.nodes[nodeRef].skin == null) { mset({ rigError: 'this mesh is not bound' }); return false; }
  const doc = JSON.parse(JSON.stringify(s.doc));
  delete doc.nodes[nodeRef].skin;
  const oldSkins = doc.skins || [];
  const used = new Set<number>();
  for (const n of doc.nodes || []) if (Number.isInteger(n.skin) && oldSkins[n.skin]) used.add(n.skin);
  const remap = new Map<number, number>();
  const kept: any[] = [];
  oldSkins.forEach((sk: any, i: number) => { if (used.has(i)) { remap.set(i, kept.length); kept.push(sk); } });
  for (const n of doc.nodes || []) if (Number.isInteger(n.skin) && remap.has(n.skin)) n.skin = remap.get(n.skin);
  if (kept.length) doc.skins = kept; else delete doc.skins;
  if (!s.rig) {
    const ok = modelCommit(doc);
    if (ok) mset({ rigError: null });
    return ok;
  }
  return commitRigState(s.rig, { doc });
}

function ikOp(input: RigIKInput, idOverride?: string): any {
  const id = String(idOverride ?? input?.id ?? '').trim();
  const op: any = { op: 'addIK', id, joints: splitJointList(input?.joints) };
  if (input?.target !== undefined) op.target = vecOrText(input.target);
  if (hasValue(input?.tip)) op.tip = String(input.tip).trim();
  if (hasValue(input?.bend)) op.bend = vecOrText(input.bend as string | number[]);
  if (hasValue(input?.mix)) op.mix = asNumber(input.mix);
  return op;
}

export function rigAddIK(input: RigIKInput): string | null {
  const id = String(input?.id ?? '').trim();
  if (!id) { mset({ rigError: 'IK id is required' }); return null; }
  return rigApplyOps([ikOp(input)]) ? id : null;
}

export function rigUpdateIK(id: string, input: RigIKInput): string | null {
  if (!id) { mset({ rigError: 'IK id is required' }); return null; }
  return rigApplyOps([ikOp(input, id)]) ? id : null;
}

export function rigDeleteIK(id: string): boolean {
  const s = mget();
  if (!s.doc || !s.rig) { mset({ rigError: `unknown IK "${id}"` }); return false; }
  if (!(s.rig.ik || []).some((x: any) => x && x.id === id)) { mset({ rigError: `unknown IK "${id}"` }); return false; }
  const nextRig = JSON.parse(JSON.stringify(s.rig));
  nextRig.ik = (nextRig.ik || []).filter((x: any) => x && x.id !== id);
  return commitRigState(nextRig);
}

function constraintOp(input: RigConstraintInput): any {
  const type = input?.type;
  const op: any = { op: 'addConstraint', type, joint: input?.joint };
  if (hasValue(input?.mix)) op.mix = asNumber(input.mix);
  if (type === 'limit') {
    op.channel = input?.channel;
    if (hasValue(input?.min)) op.min = asNumber(input.min);
    if (hasValue(input?.max)) op.max = asNumber(input.max);
  } else if (type === 'aim') {
    if (input?.target !== undefined) op.target = vecOrText(input.target as string | number[]);
    if (hasValue(input?.offset)) op.offset = offsetValue(input!.offset!);
  } else if (type === 'copy') {
    if (input?.target !== undefined) op.target = typeof input.target === 'string' ? input.target.trim() : input.target;
    if (input?.rotation !== undefined) op.rotation = input.rotation;
    if (input?.position !== undefined) op.position = input.position;
    if (hasValue(input?.offset)) op.offset = offsetValue(input!.offset!);
  } else if (type === 'transform') {
    op.source = input?.source ?? input?.target;
    op.from = input?.from ?? 'rx';
    op.to = input?.to ?? 'rx';
    if (hasValue(input?.factor)) op.factor = asNumber(input.factor);
    if (hasValue(input?.offset)) op.offset = asNumber(input.offset);
  }
  return op;
}

export function rigAddConstraint(input: RigConstraintInput): boolean {
  return rigApplyOps([constraintOp(input)]);
}

export function rigUpdateConstraint(index: number, input: RigConstraintInput): boolean {
  const s = mget();
  if (!s.doc || !s.rig) { mset({ rigError: 'No rig is open' }); return false; }
  const cs = s.rig.constraints || [];
  if (!Number.isInteger(index) || index < 0 || index >= cs.length) { mset({ rigError: `constraint ${index} does not exist` }); return false; }
  const baseRig = JSON.parse(JSON.stringify(s.rig));
  baseRig.constraints = cs.filter((_: any, i: number) => i !== index);
  const baseLength = baseRig.constraints.length;
  let result: any;
  try { result = R3Api.applyOps(rigStateBase(s, baseRig), [constraintOp(input)]); }
  catch (e) { mset({ rigError: String((e as Error)?.message || e) }); return false; }
  const state = result.state;
  const list = state.rig?.constraints || [];
  if (list.length === baseLength + 1) {
    const added = list[list.length - 1];
    const rest = list.slice(0, -1);
    rest.splice(Math.min(index, rest.length), 0, added);
    state.rig.constraints = rest;
  }
  return commitAppliedRig(s, state);
}

export function rigDeleteConstraint(index: number): boolean {
  const s = mget();
  if (!s.doc || !s.rig) { mset({ rigError: 'No rig is open' }); return false; }
  const cs = s.rig.constraints || [];
  if (!Number.isInteger(index) || index < 0 || index >= cs.length) { mset({ rigError: `constraint ${index} does not exist` }); return false; }
  const nextRig = JSON.parse(JSON.stringify(s.rig));
  nextRig.constraints.splice(index, 1);
  return commitRigState(nextRig);
}

/** Replace the anim3d sidecar state with an edited copy, keeping history for undo. */
export function animCommit(anim: any, record = true) {
  const s = mget();
  if (!s.doc || !anim) return;
  const clipIds = (anim.clips || []).map((c: any) => c.id);
  const clipId = s.clipId && clipIds.includes(s.clipId) ? s.clipId : (clipIds[0] ?? null);
  const next = {
    anim, animError: null, clipId,
    past: record ? [...s.past, snapshotOf(s)].slice(-100) : s.past,
    future: record ? [] : s.future,
  };
  mset({ ...next, ...refreshPosed(next), tick: s.tick + 1 });
  scheduleSave();
}

function restoreSnapshot(snap: ModelSnapshot, past: ModelSnapshot[], future: ModelSnapshot[]) {
  const s = mget();
  if (!snap || !snap.doc) return;
  if (s.format === 'scene3d') {
    if (!s.scene || !s.path) return;
    let next: SceneState;
    try {
      next = composeSceneWithResources(s.path, snap.doc, s.scene.text ?? '', s.scene.resources || {}, s.scene.summary.distance);
    } catch { return; }
    mset({
      doc: snap.doc, scene: next, model: next.composed, past, future,
      sel: pruneSceneSel(s.sel, snap.doc), saveState: 'dirty', tick: s.tick + 1,
    });
    scheduleSave();
    return;
  }
  const bin = snap.bin !== undefined ? snap.bin : s.bin;
  const buffers = snap.buffers !== undefined ? snap.buffers : s.buffers;
  let model: MeshModel;
  try { model = loadDoc(snap.doc, buffers, s.images); } catch { return; }
  const clipId = snap.anim && snap.anim.clips ? (snap.anim.clips.some((c: any) => c.id === s.clipId) ? s.clipId : snap.anim.clips[0]?.id ?? null) : null;
  const sel = pruneSel(s.sel, snap.doc);
  const base = {
    doc: snap.doc, model, bin, buffers, rig: snap.rig, anim: snap.anim,
    rigError: null, animError: null,
    rigPath: snap.rig ? (s.rigPath || (s.path ? sidecarPaths(s.path).rig : null)) : s.rigPath,
    animPath: snap.anim ? (s.animPath || (s.path ? sidecarPaths(s.path).anim : null)) : s.animPath,
    past, future, sel,
    ...pruneMeshState(s.editMode, model, s.meshTarget, sel, s.meshVertexSel, s.meshFaceSel),
    selJoint: snap.rig && (snap.rig.skeleton?.joints || []).some((j: any) => j.id === s.selJoint) ? s.selJoint : null,
    clipId,
  };
  const frame = clampFrame(base as any, s.frame);
  mset({ ...base, frame, playing: false, ...refreshPosed({ ...base, frame } as any), tick: s.tick + 1 });
  scheduleSave();
}

export function modelUndo() {
  const s = mget();
  if (!s.past.length || !s.doc) return;
  const snap = s.past[s.past.length - 1];
  restoreSnapshot(snap, s.past.slice(0, -1), [snapshotOf(s), ...s.future].slice(0, 100));
}

export function modelRedo() {
  const s = mget();
  if (!s.future.length || !s.doc) return;
  const snap = s.future[0];
  restoreSnapshot(snap, [...s.past, snapshotOf(s)].slice(-100), s.future.slice(1));
}

/** Set one transient rig parameter slider value (clamped to the parameter range); preview only. */
export function setRigParam(id: string, value: number) {
  const s = mget();
  if (!s.doc || !s.rig || typeof id !== 'string' || !finiteNum(value)) return;
  const param = (Array.isArray(s.rig.params) ? s.rig.params : []).find((p: any) => p && p.id === id);
  if (!param) return;
  const v = clampRigParam(param, value);
  if (s.params[id] === v) return;
  const next = { params: { ...s.params, [id]: v } };
  mset({ ...next, ...refreshPosed(next), tick: s.tick + 1 });
}

/** Clear all transient parameter overrides so the pose returns to defaults (or the clip's own values). */
export function resetRigParams() {
  const s = mget();
  if (!Object.keys(s.params || {}).length) return;
  const next = { params: {} as Record<string, number> };
  mset({ ...next, ...refreshPosed(next), tick: s.tick + 1 });
}

/** An external edit to the model or a sidecar (CLI, another app): take it, but undoably. */
export async function onModelFs(path: string) {
  const s = mget();
  if (!s.path) return false;
  if (s.format === 'scene3d' && s.scene) {
    const referenced = (projectPath: string) => {
      if (projectPath === s.path) return true;
      const refs: string[] = [];
      for (const inst of s.doc?.instances || []) {
        if (inst?.model != null) refs.push(inst.model);
        if (inst?.rig != null) refs.push(inst.rig);
        if (inst?.clip != null) {
          const model = S3.normalizeRef(inst.model);
          if (model.ok && /\.(glb|gltf|obj|fbx)$/i.test(model.path)) refs.push(model.path.replace(/\.(glb|gltf|obj|fbx)$/i, '.anim3d.json'));
        }
      }
      for (const lod of s.doc?.lods || []) if (lod?.model != null) refs.push(lod.model);
      return refs.some((ref) => { const r = S3.resolveSceneRef(s.path, ref); return r.ok && r.path === projectPath; });
    };
    if (path !== s.path && !referenced(path)) return false;
    const cur = mget();
    if (cur.path !== s.path || cur.format !== 'scene3d' || !cur.scene) return false;
    if (path === s.path) {
      let loaded: SceneState;
      try { loaded = await loadSceneFile(path, { distance: s.scene.summary.distance }); } catch { return false; }
      const now = mget();
      if (now.path !== s.path || now.format !== 'scene3d' || !now.scene) return false;
      if (loaded.text === now.savedText) return false;
      mset({
        doc: loaded.doc, model: loaded.composed, scene: loaded, savedText: loaded.text, saveState: 'saved', error: null,
        reloadTick: now.reloadTick + 1, tick: now.tick + 1,
        past: now.doc ? [...now.past, snapshotOf(now)].slice(-100) : now.past, future: [],
        sel: pruneSceneSel(now.sel, loaded.doc),
      });
      return true;
    }
    const resources = { ...(cur.scene.resources || {}) };
    delete resources[path];
    let loaded: SceneState;
    try { loaded = await loadSceneDoc(s.path, cur.doc, { text: cur.scene.text, resources, distance: cur.scene.summary.distance }); } catch { return false; }
    const now = mget();
    if (now.path !== s.path || now.format !== 'scene3d' || !now.scene || now.doc !== cur.doc) return false;
    mset({ scene: loaded, model: loaded.composed, reloadTick: now.reloadTick + 1, tick: now.tick + 1 });
    return true;
  }
  const paths = sidecarPaths(s.path);
  if (path === s.path) {
    let loaded;
    try { loaded = await loadModelFile(path); } catch { return false; }
    const cur = mget();
    if (cur.path !== path || loaded.savedText === cur.savedText) return false;
    const sel = pruneSel(cur.sel, loaded.doc);
    const next = {
      doc: loaded.doc, model: loaded.model, bin: loaded.bin, buffers: loaded.buffers, images: loaded.images,
      reloadTick: cur.reloadTick + 1,
      savedText: loaded.savedText, savedBuffers: bufferSignatures(loaded.buffers), saveState: 'saved' as const, error: null,
      past: cur.doc ? [...cur.past, snapshotOf(cur)].slice(-100) : cur.past, future: [],
      sel, params: {},
      ...pruneMeshState(cur.editMode, loaded.model, cur.meshTarget, sel, cur.meshVertexSel, cur.meshFaceSel),
    };
    mset({ ...next, ...refreshPosed(next), tick: cur.tick + 1 });
    return true;
  }
  if (path === (s.rigPath || paths.rig)) {
    const text = await readOptional(path);
    if (text == null) return false;
    let rig: any;
    try { rig = R3.parseRig3d(text); } catch (e) { mset({ rigError: String((e as Error)?.message || e) }); return false; }
    const canonical = R3.stringifyRig3d(rig);
    const cur = mget();
    if (cur.path !== s.path || canonical === cur.rigSaved) return false;
    const next = {
      rig, rigSaved: canonical, rigPath: path, rigError: null, saveState: 'saved' as const,
      past: cur.doc ? [...cur.past, snapshotOf(cur)].slice(-100) : cur.past, future: [], params: {},
    };
    mset({ ...next, ...refreshPosed(next), tick: cur.tick + 1 });
    return true;
  }
  if (path === (s.animPath || paths.anim)) {
    const text = await readOptional(path);
    if (text == null) return false;
    let anim: any;
    try { anim = R3C.parseAnim3d(text); } catch (e) { mset({ animError: String((e as Error)?.message || e) }); return false; }
    const canonical = R3C.stringifyAnim3d(anim);
    const cur = mget();
    if (cur.path !== s.path || canonical === cur.animSaved) return false;
    const clipIds = (anim.clips || []).map((c: any) => c.id);
    const clipId = cur.clipId && clipIds.includes(cur.clipId) ? cur.clipId : (clipIds[0] ?? null);
    const next = {
      anim, animSaved: canonical, animPath: path, animError: null, saveState: 'saved' as const, clipId,
      past: cur.doc ? [...cur.past, snapshotOf(cur)].slice(-100) : cur.past, future: [], params: {},
    };
    const frame = clampFrame({ anim, clipId }, cur.frame);
    mset({ ...next, frame, playing: false, ...refreshPosed({ ...next, frame }), tick: cur.tick + 1 });
    return true;
  }
  return false;
}

export function modelSelection(indices: number[]) {
  const s = mget();
  if (!s.doc) return;
  mset({ sel: s.format === 'scene3d' ? pruneSceneSel(indices, s.doc) : pruneSel(indices, s.doc), selJoint: null });
}

export function selectJoint(id: string | null) {
  mset(id ? { selJoint: id, sel: [] } : { selJoint: null });
}

// ---------------------------------------------------------------------------------------
// Pose and clip playback

export function setClipId(id: string | null) {
  const s = mget();
  if (!s.doc) return;
  const clipId = id && s.anim && (s.anim.clips || []).some((c: any) => c.id === id) ? id : null;
  mset({ clipId, frame: 0, playing: false, ...refreshPosed({ ...s, clipId, frame: 0 }) });
}

export function setFrame(frame: number) {
  const s = mget();
  if (!s.doc) return;
  const f = clampFrame(s, frame);
  mset({ frame: f, ...refreshPosed({ ...s, frame: f }) });
}

export function setPlaying(playing: boolean) {
  const s = mget();
  const clip = findActiveClip(s);
  if (!clip) { mset({ playing: false }); return; }
  mset({ playing });
}

/** Advance one frame for playback; stops at the end of a non-looping clip. */
export function advanceFrame() {
  const s = mget();
  const clip = findActiveClip(s);
  if (!clip) { mset({ playing: false }); return; }
  const max = maxFrameOf(clip);
  let next = s.frame + 1;
  if (next > max) {
    if (clip.loop) next = 0;
    else { mset({ frame: max, playing: false, ...refreshPosed({ ...s, frame: max }) }); return; }
  }
  mset({ frame: next, ...refreshPosed({ ...s, frame: next }) });
}

const JOINT_PROPS = ['rx', 'ry', 'rz', 'tx', 'ty', 'tz', 'sx', 'sy', 'sz'];
const isNum = (v: any) => typeof v === 'number' && Number.isFinite(v);

/** Set one joint channel's absolute value at the current frame (keys the clip, or edits bind). */
export function poseJointChannel(jointId: string, prop: string, value: number) {
  if (!JOINT_PROPS.includes(prop) || !isNum(value)) return;
  poseJointProps(jointId, { [prop]: value });
}

/** Set several channels of one joint as one undo step. */
export function poseJointProps(jointId: string, props: Record<string, number>) {
  const s = mget();
  if (!s.doc) return;
  const entries = Object.entries(props).filter(([k, v]) => JOINT_PROPS.includes(k) && isNum(v));
  if (!entries.length) return;
  const clip = findActiveClip(s);
  if (s.anim && s.clipId && clip) {
    const anim = JSON.parse(JSON.stringify(s.anim));
    const targetClip = (anim.clips || []).find((c: any) => c.id === clip.id);
    if (!targetClip) return;
    const current = R3C.sampleClip(clip, s.frame, { fps: clip.fps ?? s.anim?.fps ?? 24 });
    for (const [prop, value] of entries) {
      const target = `joint:${jointId}.${prop}`;
      const neutral = prop.startsWith('s') ? 1 : 0;
      // An untracked channel already sits at its neutral value: keying neutral adds noise.
      const unchanged = current[target] == null ? Math.abs(value - neutral) < 1e-9 : Math.abs(current[target] - value) < 1e-9;
      if (unchanged) continue;
      const oldTracks = targetClip.tracks || [];
      const existing = oldTracks.find((t: any) => t.target === target);
      const byFrame = new Map<number, any>((existing?.keys || []).map((k: any) => [k.f, { ...k }]));
      const f = clampFrame(s, s.frame);
      byFrame.set(f, { f, v: Number(value), interp: existing?.keys?.find((k: any) => k.f === f)?.interp || 'auto' });
      const keys = [...byFrame.values()].sort((a, b) => a.f - b.f);
      const track: any = { target, keys };
      if (existing?.modifiers) track.modifiers = existing.modifiers;
      targetClip.tracks = oldTracks.filter((t: any) => t.target !== target).concat([track]);
      const end = Math.max(...keys.map((k: any) => k.f));
      if (end > targetClip.length) targetClip.length = Math.ceil(end);
    }
    animCommit(anim);
    return;
  }
  if (!s.rig) return;
  const rig = JSON.parse(JSON.stringify(s.rig));
  const joint = (rig.skeleton?.joints || []).find((j: any) => j.id === jointId);
  if (!joint) return;
  const node = s.doc.nodes?.[joint.node];
  const bind = joint.bind || {
    t: node?.translation ? [...node.translation] : [0, 0, 0],
    r: node?.rotation ? [...node.rotation] : [0, 0, 0, 1],
    s: node?.scale ? [...node.scale] : [1, 1, 1],
  };
  const base = {
    t: bind.t ? [...bind.t] : [0, 0, 0],
    r: bind.r ? [...bind.r] : [0, 0, 0, 1],
    s: bind.s ? [...bind.s] : [1, 1, 1],
  };
  const patch = Object.fromEntries(entries);
  const rotKeys = ['rx', 'ry', 'rz'].filter((k) => k in patch);
  if (rotKeys.length) {
    const e = R3M.eulerDegFromQuat(base.r) as number[];
    if ('rx' in patch) e[0] = patch.rx;
    if ('ry' in patch) e[1] = patch.ry;
    if ('rz' in patch) e[2] = patch.rz;
    base.r = R3M.quatFromEulerDeg(e);
  }
  if ('tx' in patch) base.t[0] = patch.tx;
  if ('ty' in patch) base.t[1] = patch.ty;
  if ('tz' in patch) base.t[2] = patch.tz;
  if ('sx' in patch) base.s[0] = patch.sx;
  if ('sy' in patch) base.s[1] = patch.sy;
  if ('sz' in patch) base.s[2] = patch.sz;
  joint.bind = base;
  rigCommit(rig);
}
