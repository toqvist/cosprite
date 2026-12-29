// State for the 3D model tab (glTF .glb/.gltf). Kept apart from the other document stores so
// their undo stacks and save timers never mix; the app's view decides which one is visible.
import { create } from 'zustand';
import { api, bytesToBase64 } from '../lib/api';
import { MM } from './lib';
import type { MeshModel } from './lib';
import { loadModelFile, modelFormat } from './load';

export type ModelView = 'persp' | 'front' | 'right' | 'back' | 'left';
export type ModelDoc = Record<string, any>;

export interface ModelState {
  path: string | null;
  format: 'glb' | 'gltf' | null;
  doc: ModelDoc | null;
  model: MeshModel | null;
  bin: Uint8Array | null;
  buffers: Uint8Array[] | null;
  past: ModelDoc[]; future: ModelDoc[];
  savedText: string;
  saveState: 'saved' | 'saving' | 'dirty' | 'error';
  error: string | null;
  sel: number[];
  view: ModelView;
  wireframe: boolean;
  grid: boolean;
  axes: boolean;
  fit: number;
  tick: number;
}

export const useM = create<ModelState>(() => ({
  path: null, format: null, doc: null, model: null, bin: null, buffers: null,
  past: [], future: [], savedText: '', saveState: 'saved', error: null,
  sel: [], view: 'persp', wireframe: false, grid: true, axes: true, fit: 0, tick: 0,
}));

export const mget = () => useM.getState();
export const mset = (p: Partial<ModelState> | ((s: ModelState) => Partial<ModelState>)) => useM.setState(p as any);

let toastFn: (t: string) => void = () => {};
export function setModelToast(fn: (t: string) => void) { toastFn = fn; }
export const mtoast = (t: string) => toastFn(t);

const loadDoc = (doc: ModelDoc, buffers: Uint8Array[] | null): MeshModel => MM.loadMesh(doc, { buffers: buffers || undefined }) as MeshModel;
const pruneSel = (sel: number[], doc: ModelDoc) => sel.filter((i) => Number.isInteger(i) && i >= 0 && i < (doc.nodes || []).length);

// ---------------------------------------------------------------------------------------
// open / save / history

export async function openModel(path: string) {
  await flushModelSave();
  mset({ path, error: null });
  try {
    const loaded = await loadModelFile(path);
    if (mget().path !== path) return false; // another file was opened while this one loaded
    mset({
      path, format: loaded.format, doc: loaded.doc, model: loaded.model, bin: loaded.bin, buffers: loaded.buffers,
      savedText: loaded.savedText, saveState: 'saved', past: [], future: [], sel: [], error: null, view: 'persp',
      tick: mget().tick + 1,
    });
    try { localStorage.setItem('lastModel', path); } catch {}
    return true;
  } catch (e) {
    if (mget().path !== path) return false;
    mset({
      path, format: modelFormat(path), doc: null, model: null, bin: null, buffers: null,
      savedText: '', saveState: 'saved', past: [], future: [], sel: [], error: String((e as Error)?.message || e),
      tick: mget().tick + 1,
    });
    return false;
  }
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
  if (text === s.savedText) { mset({ saveState: 'saved' }); return; }
  const previous = s.savedText;
  mset({ saveState: 'saving', savedText: text });
  try {
    if (s.format === 'glb') await api.writeBinary(s.path, payload.base64!);
    else await api.write(s.path, payload.content!);
    mset((st) => ({ saveState: st.saveState === 'saving' ? 'saved' : st.saveState }));
  } catch (e) {
    mset({ saveState: 'error', savedText: previous });
    mtoast('Save failed: ' + (e as Error).message);
  }
}

export async function flushModelSave() { if (saveTimer) await saveModel(); }

/** Replace the document with an edited one, keeping the previous document for undo. */
export function modelCommit(doc: ModelDoc, record = true) {
  const s = mget();
  if (!s.doc) return;
  let model: MeshModel;
  try { model = loadDoc(doc, s.buffers); }
  catch (e) { mtoast('Edit failed: ' + (e as Error).message); return; }
  mset({
    doc, model,
    past: record ? [...s.past, s.doc].slice(-100) : s.past,
    future: record ? [] : s.future,
    sel: pruneSel(s.sel, doc),
    tick: s.tick + 1,
  });
  scheduleSave();
}

/** Edit one node's local transform (translation, rotation quaternion, scale). */
export function modelEditNode(index: number, patch: { translation?: number[]; rotation?: number[]; scale?: number[] }) {
  const s = mget();
  if (!s.doc) return;
  try { modelCommit(MM.setNodeTRS(s.doc, index, patch) as ModelDoc); }
  catch (e) { mtoast((e as Error).message); }
}

export function modelUndo() {
  const s = mget();
  if (!s.past.length || !s.doc) return;
  const doc = s.past[s.past.length - 1];
  let model: MeshModel;
  try { model = loadDoc(doc, s.buffers); } catch { return; }
  mset({
    doc, model, past: s.past.slice(0, -1), future: [s.doc, ...s.future].slice(0, 100),
    sel: pruneSel(s.sel, doc), tick: s.tick + 1,
  });
  scheduleSave();
}

export function modelRedo() {
  const s = mget();
  if (!s.future.length || !s.doc) return;
  const doc = s.future[0];
  let model: MeshModel;
  try { model = loadDoc(doc, s.buffers); } catch { return; }
  mset({
    doc, model, future: s.future.slice(1), past: [...s.past, s.doc].slice(-100),
    sel: pruneSel(s.sel, doc), tick: s.tick + 1,
  });
  scheduleSave();
}

/** An external edit to the open model (a CLI transform, another app): take it, but undoably. */
export async function onModelFs(path: string) {
  const s = mget();
  if (path !== s.path) return false;
  let loaded;
  try { loaded = await loadModelFile(path); } catch { return false; }
  const cur = mget();
  if (cur.path !== path || loaded.savedText === cur.savedText) return false;
  mset({
    doc: loaded.doc, model: loaded.model, bin: loaded.bin, buffers: loaded.buffers,
    savedText: loaded.savedText, saveState: 'saved', error: null,
    past: cur.doc ? [...cur.past, cur.doc].slice(-100) : cur.past, future: [],
    sel: pruneSel(cur.sel, loaded.doc), tick: cur.tick + 1,
  });
  return true;
}

export function modelSelection(indices: number[]) {
  const s = mget();
  if (!s.doc) return;
  mset({ sel: pruneSel(indices, s.doc) });
}
