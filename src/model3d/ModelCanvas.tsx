// The 3D viewport: interactive orbit camera over the shared normalised model, with the fixed
// front/right/back/left views matching `bin/mesh.mjs render`, picking, grid/axes, selection and
// an on-canvas transform gizmo for the move, rotate and scale tools.
import React, { useEffect, useRef, useState } from 'react';
import {
  useM, mget, mset, mtoast, evaluateModelPose, beginModelGesture, endModelGesture, cancelModelGesture, modelTransformSelection, sceneTransformSelection, setSceneViewDistance,
  modelSelectMeshFaces, modelSelectMeshVertices, selectJoint,
} from './mstore';
import { GL, MM } from './lib';
import { createTextureCache } from './load';
import type { TextureCache } from './load';
import { I } from '../components/Icons';
import { handleModelKey, hasOpenDialog, isTypingTarget, modelShortcutPreventDefault } from './keys';

/** World-space origins of the selected glTF nodes or scene instances, for the gizmo pivot. */
function selectedPoints(st: { doc: any; sel: number[]; format: string | null }): [number, number, number][] {
  if (st.format === 'scene3d') {
    const instances = st.doc?.instances || [];
    return st.sel
      .filter((i) => Number.isInteger(i) && i >= 0 && i < instances.length)
      .map((i) => {
        const p = instances[i]?.transform?.p;
        return Array.isArray(p) && p.length >= 3 ? [Number(p[0]) || 0, Number(p[1]) || 0, Number(p[2]) || 0] : [0, 0, 0];
      });
  }
  const worlds = GL.computeWorldMatrices(st.doc).worlds as any[];
  return st.sel
    .filter((i) => Number.isInteger(i) && i >= 0 && i < worlds.length && worlds[i])
    .map((i) => [worlds[i][12], worlds[i][13], worlds[i][14]] as [number, number, number]);
}

export default function ModelCanvas() {
  const path = useM((s) => s.path);
  const doc = useM((s) => s.doc);
  const model = useM((s) => s.model);
  const posed = useM((s) => s.posed);
  const error = useM((s) => s.error);
  const tool = useM((s) => s.tool);
  const sel = useM((s) => s.sel);
  const editMode = useM((s) => s.editMode);
  const meshTarget = useM((s) => s.meshTarget);
  const meshFaceSel = useM((s) => s.meshFaceSel);
  const meshVertexSel = useM((s) => s.meshVertexSel);
  const scene = useM((s) => s.scene);
  const format = useM((s) => s.format);
  const view = useM((s) => s.view);
  const wireframe = useM((s) => s.wireframe);
  const textures = useM((s) => s.textures);
  const showBones = useM((s) => s.showBones);
  const rig = useM((s) => s.rig);
  const selJoint = useM((s) => s.selJoint);
  const anim = useM((s) => s.anim);
  const clipId = useM((s) => s.clipId);
  const frame = useM((s) => s.frame);
  const params = useM((s) => s.params);
  const reloadTick = useM((s) => s.reloadTick);
  const grid = useM((s) => s.grid);
  const axes = useM((s) => s.axes);
  const fit = useM((s) => s.fit);
  const host = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<any>(null);
  const cacheRef = useRef<{ key: string; cache: TextureCache } | null>(null);
  const warnedRef = useRef('');
  const tcRef = useRef<any>(null);
  const proxyRef = useRef<any>(null);
  const syncGizmoRef = useRef<() => void>(() => {});
  const gestureRef = useRef<{ baseDoc: any; changed: boolean; pivot: [number, number, number]; mode: string } | null>(null);
  const [ready, setReady] = useState(0);
  const [glError, setGlError] = useState('');

  // Mount shortcuts with the viewport rather than the toolbar, which Tab hides.
  useEffect(() => {
    const kd = (e: KeyboardEvent) => {
      const action = handleModelKey({
        key: e.key, metaKey: e.metaKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey,
        typing: isTypingTarget(e.target),
        dialogOpen: hasOpenDialog(),
      });
      if (action && modelShortcutPreventDefault(action)) e.preventDefault();
    };
    window.addEventListener('keydown', kd);
    return () => window.removeEventListener('keydown', kd);
  }, []);

  // Texture cache lives for one opened file (and its reloads); dispose it on close.
  useEffect(() => () => {
    cacheRef.current?.cache.dispose();
    cacheRef.current = null;
  }, []);

  // A fresh viewer per opened file keeps camera framing and the view preset predictable.
  useEffect(() => {
    if (!doc || !model || !host.current) return;
    let cancelled = false;
    let viewer: any = null;
    setGlError('');
    import('../lib/model3d').then((mod) => {
      const { createViewer } = mod;
      if (cancelled || !host.current) return;
      try { viewer = createViewer(host.current, { autoRotate: false }); }
      catch (e) { setGlError(String((e as Error)?.message || e)); return; }
      viewer.onPick = (hit: any, shift: boolean) => {
        if (tcRef.current?.dragging) return;
        const st = mget();
        if (st.editMode === 'mesh' && st.format !== 'scene3d') {
          if (!hit || hit.nodeIndex == null || hit.primitiveIndex == null) {
            if (!shift) mset({ meshFaceSel: [], meshVertexSel: [] });
            return;
          }
          const active = st.posed || st.model;
          const prim = (active?.primitives || []).find((p: any) => p.nodeIndex === hit.nodeIndex && p.primitiveIndex === hit.primitiveIndex);
          if (!prim) return;
          const targetChanged = st.meshTarget?.nodeIndex !== hit.nodeIndex || st.meshTarget?.primitiveIndex !== hit.primitiveIndex;
          mset({ meshTarget: { nodeIndex: hit.nodeIndex, primitiveIndex: hit.primitiveIndex }, sel: [hit.nodeIndex], selJoint: null });
          if (st.meshSelMode === 'vertex') {
            const picked = mod.nearestVertexInFace(prim, hit.faceIndex ?? null, hit.point ?? null);
            if (picked == null) return;
            const cur = targetChanged ? [] : st.meshVertexSel || [];
            modelSelectMeshVertices(shift ? (cur.includes(picked) ? cur.filter((x) => x !== picked) : [...cur, picked]) : [picked]);
          } else {
            const face = hit.faceIndex;
            if (face == null || !Number.isInteger(face)) return;
            const cur = targetChanged ? [] : st.meshFaceSel || [];
            modelSelectMeshFaces(shift ? (cur.includes(face) ? cur.filter((x) => x !== face) : [...cur, face]) : [face]);
          }
          return;
        }
        if (!hit || hit.nodeIndex == null) { if (!shift) mset({ sel: [], selJoint: null }); return; }
        const n = hit.nodeIndex as number;
        mset({ sel: shift ? (st.sel.includes(n) ? st.sel.filter((x) => x !== n) : [...st.sel, n]) : [n], selJoint: null });
      };
      viewer.onJointPick = (jointId: string | null, shift: boolean) => {
        if (tcRef.current?.dragging) return;
        if (jointId) selectJoint(jointId);
        else if (!shift) selectJoint(null);
      };
      viewer.onCameraChange = (distance: number) => {
        if (mget().format === 'scene3d') setSceneViewDistance(distance);
      };
      const st = mget();
      viewer.setGrid(st.grid);
      viewer.setAxes(st.axes);
      viewer.setWireframe(st.wireframe);
      viewer.setView(st.view);
      viewerRef.current = viewer;
      // handy from the browser console (and for automated UI checks), like window.cospriteVector
      (window as any).cospriteModel = { get: mget, set: mset, viewer: () => viewerRef.current };
      setReady((r) => r + 1);
    }).catch((e) => setGlError(String((e as Error)?.message || e)));
    return () => {
      cancelled = true;
      if (viewer) viewer.dispose();
      if (viewerRef.current === viewer) viewerRef.current = null;
    };
  }, [path, !!doc]);

  // Transform gizmo: one proxy object at the selection origin, driven by three's
  // TransformControls. Each drag edits the live model without history and commits one step.
  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || !doc) return;
    let cancelled = false;
    let THREE: any = null;
    let controls: any = null;
    let proxy: any = null;
    import('three').then(async (three) => {
      const tcMod: any = await import('three/examples/jsm/controls/TransformControls.js');
      if (cancelled || viewerRef.current !== viewer) return;
      THREE = three;
      const TransformControls = tcMod.TransformControls;
      proxy = new THREE.Object3D();
      proxy.name = 'cosprite-gizmo-proxy';
      viewer.scene.add(proxy);
      controls = new TransformControls(viewer.camera, viewer.renderer.domElement);
      controls.setSpace('world');
      viewer.scene.add(controls.getHelper());
      proxyRef.current = proxy;
      tcRef.current = controls;

      const finish = () => {
        const g = gestureRef.current;
        if (!g) return;
        gestureRef.current = null;
        viewer.controls.enabled = true;
        endModelGesture(g.changed);
        syncGizmoRef.current();
      };
      const onDown = () => {
        const st = mget();
        if (!st.doc || st.editMode === 'mesh' || !st.sel.length || !proxy) return;
        const pts = selectedPoints(st);
        if (!pts.length) return;
        const pivot: [number, number, number] = [
          pts.reduce((a, p) => a + p[0], 0) / pts.length,
          pts.reduce((a, p) => a + p[1], 0) / pts.length,
          pts.reduce((a, p) => a + p[2], 0) / pts.length,
        ];
        gestureRef.current = { baseDoc: st.doc, changed: false, pivot, mode: st.tool };
        viewer.controls.enabled = false;
        beginModelGesture();
      };
      const onObjectChange = () => {
        const g = gestureRef.current;
        if (!g || !proxy || !THREE) return;
        const p = g.pivot;
        const pos = new THREE.Vector3(p[0], p[1], p[2]);
        const m = new THREE.Matrix4();
        if (g.mode === 'move') {
          m.makeTranslation(proxy.position.x - p[0], proxy.position.y - p[1], proxy.position.z - p[2]);
        } else if (g.mode === 'rotate') {
          m.compose(pos, proxy.quaternion, new THREE.Vector3(1, 1, 1));
          m.multiply(new THREE.Matrix4().makeTranslation(-p[0], -p[1], -p[2]));
        } else if (g.mode === 'scale') {
          m.compose(pos, new THREE.Quaternion(), proxy.scale);
          m.multiply(new THREE.Matrix4().makeTranslation(-p[0], -p[1], -p[2]));
        } else {
          return;
        }
        const st = mget();
        const changed = st.format === 'scene3d'
          ? sceneTransformSelection(m.elements, { record: false, baseDoc: g.baseDoc })
          : modelTransformSelection(m.elements, { record: false, baseDoc: g.baseDoc });
        if (changed) g.changed = true;
      };
      controls.addEventListener('mouseDown', onDown);
      controls.addEventListener('objectChange', onObjectChange);
      controls.addEventListener('mouseUp', finish);
      (controls as any).__cleanup = () => {
        controls.removeEventListener('mouseDown', onDown);
        controls.removeEventListener('objectChange', onObjectChange);
        controls.removeEventListener('mouseUp', finish);
      };
      syncGizmoRef.current();
    }).catch((e) => { if (!cancelled) mtoast('Transform gizmo unavailable: ' + String((e as Error)?.message || e)); });
    return () => {
      cancelled = true;
      if (gestureRef.current) {
        gestureRef.current = null;
        cancelModelGesture();
      }
      if (viewer) viewer.controls.enabled = true;
      if (controls) {
        (controls as any).__cleanup?.();
        controls.detach();
        viewer.scene.remove(controls.getHelper());
        controls.dispose();
      }
      if (proxy) viewer.scene.remove(proxy);
      if (tcRef.current === controls) tcRef.current = null;
      if (proxyRef.current === proxy) proxyRef.current = null;
    };
  }, [ready, path, !!doc, format]);

  const syncGizmo = () => {
    const controls = tcRef.current;
    const proxy = proxyRef.current;
    if (!controls || !proxy) return;
    if (gestureRef.current) return;
    const st = mget();
    const mode = st.tool === 'select' ? null : st.tool === 'move' ? 'translate' : st.tool;
    if (!st.doc || st.editMode === 'mesh' || !mode) { controls.detach(); return; }
    const pts = selectedPoints(st);
    if (!pts.length) { controls.detach(); return; }
    const pivot = [0, 1, 2].map((c) => pts.reduce((a, p) => a + p[c], 0) / pts.length);
    proxy.position.set(pivot[0], pivot[1], pivot[2]);
    proxy.quaternion.identity();
    proxy.scale.set(1, 1, 1);
    proxy.updateMatrixWorld(true);
    controls.setMode(mode);
    controls.setSpace('world');
    if (controls.object !== proxy) controls.attach(proxy);
  };
  syncGizmoRef.current = syncGizmo;

  useEffect(() => { syncGizmoRef.current(); }, [doc, tool, sel, ready, path, editMode]);

  // Rebuild the three.js geometry whenever the document, pose or texture mode changes.
  useEffect(() => {
    const viewer = viewerRef.current;
    const active = posed || model;
    if (!viewer || !active || !doc) return;
    let cancelled = false;
    const key = `${path ?? ''}:${reloadTick}`;
    if (!cacheRef.current || cacheRef.current.key !== key) {
      cacheRef.current?.cache.dispose();
      cacheRef.current = { key, cache: createTextureCache() };
      warnedRef.current = '';
    }
    const cache = cacheRef.current.cache;
    const onWarning = (message: string) => {
      if (warnedRef.current === key) return;
      warnedRef.current = key;
      mtoast(message);
    };
    import('./load').then(async ({ buildTHREEScene }) => {
      const first = !viewer.content;
      const { object, bounds } = await buildTHREEScene(active, { wireframe: mget().wireframe, textures, textureCache: cache, onWarning });
      if (cancelled || viewerRef.current !== viewer) {
        object.traverse((c: any) => { c.geometry?.dispose?.(); c.material?.dispose?.(); });
        return;
      }
      viewer.setContent(object, { bounds, frame: first });
    }).catch((e) => setGlError(String((e as Error)?.message || e)));
    return () => { cancelled = true; };
  }, [model, posed, doc, ready, textures, path, reloadTick]);

  useEffect(() => { if (viewerRef.current?.content) viewerRef.current.setView(view); }, [view, ready]);
  useEffect(() => { viewerRef.current?.setWireframe(wireframe); }, [wireframe, ready]);
  useEffect(() => { viewerRef.current?.setGrid(grid); }, [grid, ready]);
  useEffect(() => { viewerRef.current?.setAxes(axes); }, [axes, ready]);
  // The skeleton follows the same pose evaluation as the skinned mesh at the active clip frame.
  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    if (!showBones || !rig || !model) { viewer.setBones(null, null); return; }
    const pose = evaluateModelPose({ model, rig, anim, clipId, frame, params }, { mesh: false });
    viewer.setBones(rig, pose, { selectedJoint: selJoint });
  }, [showBones, rig, model, anim, clipId, frame, params, selJoint, ready]);
  useEffect(() => { if (fit) viewerRef.current?.frame(); }, [fit]);

  useEffect(() => {
    const viewer = viewerRef.current;
    const active = posed || model;
    if (!viewer || !active) return;
    if (editMode === 'mesh' || !sel.length) { viewer.setSelectionBox(null); return; }
    const b = MM.boundsForNodes(active, sel);
    viewer.setSelectionBox(b && Number.isFinite(b.min?.[0]) ? { min: b.min, max: b.max } : null);
  }, [sel, model, posed, ready, editMode]);

  // Selected faces and vertices are drawn over the primitive in Mesh/UV mode.
  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    const active = posed || model;
    if (editMode !== 'mesh' || format === 'scene3d' || !meshTarget || !active) { viewer.setMeshSelection(null); return; }
    const prim = (active.primitives || []).find((p: any) => p.nodeIndex === meshTarget.nodeIndex && p.primitiveIndex === meshTarget.primitiveIndex);
    if (!prim) { viewer.setMeshSelection(null); return; }
    viewer.setMeshSelection({ positions: prim.positions, indices: prim.indices, faces: meshFaceSel, vertices: meshVertexSel });
  }, [editMode, meshTarget, meshFaceSel, meshVertexSel, model, posed, ready, format]);

  if (error) {
    return (
      <div className="empty model-error">
        <div>
          <I.closeCircle size={36} />
          <h2>Can’t open this {format === 'scene3d' ? 'scene' : 'model'}</h2>
          <p className="muted">{error}</p>
        </div>
      </div>
    );
  }
  if (glError) {
    return (
      <div className="empty">
        <div>
          <I.closeCircle size={36} />
          <h2>Can’t start the 3D view</h2>
          <p className="muted">{glError}</p>
        </div>
      </div>
    );
  }
  const sceneErrors = scene?.summary.errors || [];
  return (
    <>
      <div className="model-stage" ref={host}>
        {!ready && <span className="model-hint">Loading 3D view…</span>}
      </div>
      {editMode === 'mesh' && format !== 'scene3d' && (
        <div className="model-hint model-mesh-hint">
          {model?.primitives?.length ? 'Click a face or vertex to select it. Shift-click adds to the selection.' : 'Load a model with mesh geometry to edit it.'}
        </div>
      )}
      {sceneErrors.length > 0 && (
        <div className="model-scene-errors" role="alert">
          {sceneErrors.map((e, i) => <div key={i}><b className="mono">{e.code}</b> {e.message}</div>)}
        </div>
      )}
    </>
  );
}
