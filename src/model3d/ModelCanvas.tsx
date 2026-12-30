// The 3D viewport: interactive orbit camera over the shared normalised model, with the fixed
// front/right/back/left views matching `bin/mesh.mjs render`, picking, grid/axes and selection.
import React, { useEffect, useRef, useState } from 'react';
import { useM, mget, mset, mtoast, evaluateModelPose } from './mstore';
import { MM } from './lib';
import { createTextureCache } from './load';
import type { TextureCache } from './load';
import { I } from '../components/Icons';

export default function ModelCanvas() {
  const path = useM((s) => s.path);
  const doc = useM((s) => s.doc);
  const model = useM((s) => s.model);
  const posed = useM((s) => s.posed);
  const error = useM((s) => s.error);
  const view = useM((s) => s.view);
  const wireframe = useM((s) => s.wireframe);
  const textures = useM((s) => s.textures);
  const showBones = useM((s) => s.showBones);
  const rig = useM((s) => s.rig);
  const anim = useM((s) => s.anim);
  const clipId = useM((s) => s.clipId);
  const frame = useM((s) => s.frame);
  const reloadTick = useM((s) => s.reloadTick);
  const grid = useM((s) => s.grid);
  const axes = useM((s) => s.axes);
  const fit = useM((s) => s.fit);
  const sel = useM((s) => s.sel);
  const host = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<any>(null);
  const cacheRef = useRef<{ key: string; cache: TextureCache } | null>(null);
  const warnedRef = useRef('');
  const [ready, setReady] = useState(0);
  const [glError, setGlError] = useState('');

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
    import('../lib/model3d').then(({ createViewer }) => {
      if (cancelled || !host.current) return;
      try { viewer = createViewer(host.current, { autoRotate: false }); }
      catch (e) { setGlError(String((e as Error)?.message || e)); return; }
      viewer.onPick = (hit: any, shift: boolean) => {
        const st = mget();
        if (!hit || hit.nodeIndex == null) { if (!shift) mset({ sel: [] }); return; }
        const n = hit.nodeIndex as number;
        mset({ sel: shift ? (st.sel.includes(n) ? st.sel.filter((x) => x !== n) : [...st.sel, n]) : [n] });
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
    const pose = evaluateModelPose({ model, rig, anim, clipId, frame }, { mesh: false });
    viewer.setBones(rig, pose);
  }, [showBones, rig, model, anim, clipId, frame, ready]);
  useEffect(() => { if (fit) viewerRef.current?.frame(); }, [fit]);

  useEffect(() => {
    const viewer = viewerRef.current;
    const active = posed || model;
    if (!viewer || !active) return;
    if (!sel.length) { viewer.setSelectionBox(null); return; }
    const b = MM.boundsForNodes(active, sel);
    viewer.setSelectionBox(b && Number.isFinite(b.min?.[0]) ? { min: b.min, max: b.max } : null);
  }, [sel, model, posed, ready]);

  if (error) {
    return (
      <div className="empty model-error">
        <div>
          <I.closeCircle size={36} />
          <h2>Can’t open this model</h2>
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
  return (
    <div className="model-stage" ref={host}>
      {!ready && <span className="model-hint">Loading 3D view…</span>}
    </div>
  );
}
