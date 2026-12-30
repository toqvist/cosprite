// Floating toolbar for the 3D tab: transform tools, primitive/duplicate/delete actions, fixed
// camera views (the same four directions as bin/mesh.mjs render), grid/axes/wireframe toggles,
// fit and the agent shortcut.
import React, { useState } from 'react';
import {
  useM, mget, mset, mtoast, modelAddPrimitive, modelDeleteSelection, modelDuplicateSelection, modelSetTool,
  modelSetEditMode, modelSetMeshSelMode, modelDeleteSelectedFaces, modelDuplicateSelectedFaces, rigAutoRig,
  sceneAddModel, sceneDuplicateSelection, sceneRemoveSelection,
  type ModelTool, type ModelView, type PrimitiveKind,
} from './mstore';
import { R3X } from './lib';
import { I } from '../components/Icons';
import { showDialog, openMenu } from '../components/Menu';
import { set as setApp, useStore, flatten } from '../store';
import { api, isScene3dPath } from '../lib/api';
import { generateModelDialog } from './GenerateModel';
import { S3 } from './lib';
import { modelFormat } from './load';

const VIEWS: { id: ModelView; label: string; title: string }[] = [
  { id: 'persp', label: 'Persp', title: 'Three-quarter view' },
  { id: 'front', label: 'Front', title: 'Front view (1): camera at +Z looking -Z (matches mesh render)' },
  { id: 'right', label: 'Right', title: 'Right view (2): camera at +X looking -X (matches mesh render)' },
  { id: 'back', label: 'Back', title: 'Back view (3): camera at -Z looking +Z (matches mesh render)' },
  { id: 'left', label: 'Left', title: 'Left view (4): camera at -X looking +X (matches mesh render)' },
];

const Svg = ({ children, size = 17 }: { children: React.ReactNode; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {children}
  </svg>
);

const TOOLS: { id: ModelTool; label: string; kbd: string; icon: (p: { size?: number }) => JSX.Element }[] = [
  { id: 'select', label: 'Select', kbd: 'Q', icon: (p) => <I.select {...p} /> },
  { id: 'move', label: 'Move', kbd: 'W', icon: (p) => <I.move {...p} /> },
  { id: 'rotate', label: 'Rotate', kbd: 'E', icon: (p) => <I.rotate {...p} /> },
  { id: 'scale', label: 'Scale', kbd: 'R', icon: (p) => <Svg {...p}><path d="M5 19 19 5" /><path d="M13 5h6v6M11 19H5v-6" /></Svg> },
];

const PRIMITIVES: { id: PrimitiveKind; label: string; icon: (p: { size?: number }) => JSX.Element }[] = [
  { id: 'box', label: 'Box', icon: (p) => <I.cube {...p} /> },
  { id: 'sphere', label: 'Sphere', icon: (p) => <Svg {...p}><circle cx="12" cy="12" r="8" /><ellipse cx="12" cy="12" rx="8" ry="3.2" /><path d="M12 4v16" /></Svg> },
  { id: 'plane', label: 'Plane', icon: (p) => <Svg {...p}><path d="M3 15l6-5h12l-6 5z" /></Svg> },
];

export function ModelToolbar() {
  const view = useM((s) => s.view);
  const grid = useM((s) => s.grid), axes = useM((s) => s.axes), wireframe = useM((s) => s.wireframe);
  const textures = useM((s) => s.textures);
  const showBones = useM((s) => s.showBones);
  const rig = useM((s) => s.rig);
  const tool = useM((s) => s.tool);
  const sel = useM((s) => s.sel);
  const editMode = useM((s) => s.editMode);
  const meshSelMode = useM((s) => s.meshSelMode);
  const meshFaceSel = useM((s) => s.meshFaceSel);
  const isScene = useM((s) => s.format === 'scene3d');
  const model = useM((s) => s.model);
  const hasTextures = !!model?.materials?.some((m: any) => !!m.baseColorTexture);
  const hasRig = !!(rig?.skeleton?.joints || []).length;
  const ask = () => { setApp({ agentOpen: true }); setTimeout(() => window.dispatchEvent(new Event('agent:focus')), 60); };

  const addSceneModel = (e: React.MouseEvent) => {
    const scenePath = mget().path;
    const files = flatten(useStore.getState().tree).filter((n) => n.type === 'file' && modelFormat(n.path) !== null).map((n) => n.path);
    const valid: { asset: string; ref: string }[] = [];
    if (scenePath) {
      for (const asset of files) {
        const resolved = S3.sceneRefForPath(scenePath, asset);
        if (resolved.ok) valid.push({ asset, ref: resolved.path as string });
      }
    }
    valid.sort((a, b) => a.ref.localeCompare(b.ref));
    if (!valid.length) { openMenu(e, [{ label: 'No project models beside this scene', disabled: true }]); return; }
    openMenu(e, valid.map(({ asset, ref }) => ({ label: ref, onClick: () => { void sceneAddModel(asset); } })));
  };

  return (
    <div className="toolbar model-toolbar" onPointerDown={(e) => e.stopPropagation()}>
      {!isScene ? (
        <>
          <div className="seg model-mode" role="group" aria-label="Edit mode">
            <button className={editMode === 'object' ? 'on' : ''} onClick={() => modelSetEditMode('object')}
              title="Transform whole nodes" aria-pressed={editMode === 'object'}>Object</button>
            <button className={editMode === 'mesh' ? 'on' : ''} onClick={() => modelSetEditMode('mesh')}
              title="Edit vertices, faces and UVs of a primitive" aria-pressed={editMode === 'mesh'}>Mesh</button>
          </div>
          <span className="tbar-sep" />
          {editMode === 'mesh' ? (
            <>
              <div className="seg model-msel" role="group" aria-label="Mesh selection mode">
                <button className={meshSelMode === 'vertex' ? 'on' : ''} onClick={() => modelSetMeshSelMode('vertex')}
                  title="Select vertices" aria-pressed={meshSelMode === 'vertex'}>Vertex</button>
                <button className={meshSelMode === 'face' ? 'on' : ''} onClick={() => modelSetMeshSelMode('face')}
                  title="Select faces" aria-pressed={meshSelMode === 'face'}>Face</button>
              </div>
              <span className="tbar-sep" />
              <button className="tbar-btn" disabled={!meshFaceSel.length} onClick={() => modelDuplicateSelectedFaces()}
                title="Duplicate selected faces (D or ⌘D)" aria-label="Duplicate selected faces"><I.duplicate size={17} /></button>
              <button className="tbar-btn" disabled={!meshFaceSel.length} onClick={() => modelDeleteSelectedFaces()}
                title="Delete selected faces (Delete)" aria-label="Delete selected faces"><I.trash size={17} /></button>
              <span className="tbar-sep" />
            </>
          ) : (
            <>
              <div className="model-tools" role="group" aria-label="Transform tools">
                {TOOLS.map(({ id, label, kbd, icon: Icon }) => (
                  <button key={id} className={'tbar-btn ' + (tool === id ? 'on' : '')} onClick={() => modelSetTool(id)}
                    title={`${label} (${kbd})`} aria-label={`${label} tool`} aria-pressed={tool === id}><Icon size={17} /></button>
                ))}
              </div>
              <span className="tbar-sep" />
              <div className="model-add" role="group" aria-label="Add primitive">
                {PRIMITIVES.map(({ id, label, icon: Icon }) => (
                  <button key={id} className="tbar-btn" onClick={() => modelAddPrimitive(id)}
                    title={`Add ${label.toLowerCase()}`} aria-label={`Add ${label}`}><Icon size={17} /></button>
                ))}
              </div>
              <span className="tbar-sep" />
              <button className="tbar-btn" disabled={!sel.length} onClick={() => modelDuplicateSelection()} title="Duplicate selected node (D or ⌘D)" aria-label="Duplicate selected node"><I.duplicate size={17} /></button>
              <button className="tbar-btn" disabled={!sel.length} onClick={() => modelDeleteSelection()} title="Delete selected node (Delete)" aria-label="Delete selected node"><I.trash size={17} /></button>
              <span className="tbar-sep" />
            </>
          )}
        </>
      ) : (
        <>
          <div className="model-tools" role="group" aria-label="Transform tools">
            {TOOLS.map(({ id, label, kbd, icon: Icon }) => (
              <button key={id} className={'tbar-btn ' + (tool === id ? 'on' : '')} onClick={() => modelSetTool(id)}
                title={`${label} (${kbd})`} aria-label={`${label} tool`} aria-pressed={tool === id}><Icon size={17} /></button>
            ))}
          </div>
          <span className="tbar-sep" />
          <button className="tbar-btn tbar-txt" onClick={addSceneModel} title="Add a model instance from the project" aria-label="Add model"><I.plusCircle size={15} />Add model</button>
          <span className="tbar-sep" />
          <button className="tbar-btn" disabled={!sel.length} onClick={() => sceneDuplicateSelection()} title="Duplicate selected instance (⌘D)" aria-label="Duplicate selected instance"><I.duplicate size={17} /></button>
          <button className="tbar-btn" disabled={!sel.length} onClick={() => sceneRemoveSelection()} title="Delete selected instance (Delete)" aria-label="Delete selected instance"><I.trash size={17} /></button>
          <span className="tbar-sep" />
        </>
      )}
      <div className="seg model-views" role="group" aria-label="Camera view">
        {VIEWS.map((v) => (
          <button key={v.id} className={view === v.id ? 'on' : ''} onClick={() => mset({ view: v.id })} title={v.title}>{v.label}</button>
        ))}
      </div>
      <span className="tbar-sep" />
      <button className={'tbar-btn tbar-txt ' + (grid ? 'on' : '')} onClick={() => mset({ grid: !grid })} title="Show the ground grid (G)" aria-pressed={grid}><I.grid size={15} />Grid</button>
      <button className={'tbar-btn tbar-txt ' + (axes ? 'on' : '')} onClick={() => mset({ axes: !axes })} title="Show the X/Y/Z axes at the origin (A)" aria-pressed={axes}>Axes</button>
      <button className={'tbar-btn tbar-txt ' + (wireframe ? 'on' : '')} onClick={() => mset({ wireframe: !wireframe })} title="Wireframe (Z)" aria-pressed={wireframe}><I.cube size={15} />Wire</button>
      <button className={'tbar-btn tbar-txt ' + (textures ? 'on' : '')} onClick={() => mset({ textures: !textures })} disabled={!hasTextures} title={hasTextures ? 'Show base colour textures (T). Turn off to shade with flat material colours.' : 'This model has no textures'} aria-pressed={textures}>Textures</button>
      <button className={'tbar-btn tbar-txt ' + (showBones ? 'on' : '')} onClick={() => mset({ showBones: !showBones })} disabled={!hasRig} title={hasRig ? 'Show the skeleton overlay; click joints in the viewport to select them' : 'This model has no rig'} aria-label="Show bones" aria-pressed={showBones}>Bones</button>
      {!isScene && (
        <button className="tbar-btn tbar-txt" disabled={!model || hasRig}
          onClick={() => { if (rigAutoRig()) mset({ showBones: true }); }}
          title={hasRig ? 'Auto-rig needs an empty rig; delete its joints first' : 'Create a biped skeleton from the mesh bounds and bind the mesh'}
          aria-label="Auto-rig biped skeleton">
          <Svg size={16}><circle cx="6" cy="17" r="2.2" /><circle cx="12" cy="12" r="2.2" /><circle cx="18" cy="7" r="2.2" /><path d="M7.6 15.4 10.4 13.6M13.6 10.4 16.4 8.6" /></Svg>Auto-rig
        </button>
      )}
      <span className="tbar-sep" />
      <button className="tbar-btn" onClick={() => mset({ fit: mget().fit + 1 })} title="Fit to view (F)" aria-label="Fit to view"><I.fit size={16} /></button>
      <button className="tbar-btn tbar-txt" onClick={() => generateModelDialog()} title="Generate a 3D model from a prompt or project image"><I.sparkle size={15} />Generate</button>
      <button className="tbar-ai" onClick={ask} title="Ask the agent to edit or inspect this model (⌘K)"><I.sparkle size={15} />Ask</button>
    </div>
  );
}

export function modelExportDialog() {
  const path = mget().path;
  if (!path) return;
  showDialog((close) => <ModelExportDialog path={path} close={close} />);
}

function ModelExportDialog({ path, close }: { path: string; close: () => void }) {
  const [busy, setBusy] = useState(false);
  const [format, setFormat] = useState<'gif' | 'mp4' | 'frames'>('gif');
  const rig = useM((s) => s.rig);
  const anim = useM((s) => s.anim);
  const clipId = useM((s) => s.clipId);
  const clips = ((anim?.clips || []) as any[]);
  const canAnimate = !!(rig && clips.length);
  const defaultClip = clipId && clips.some((c) => c.id === clipId) ? clipId : (clips[0]?.id || '');
  const [clipChoice, setClipChoice] = useState(defaultClip);
  const chosenClip = clipChoice === '__all__' || clips.some((c) => c.id === clipChoice) ? clipChoice : defaultClip;
  const name = path.split('/').pop() || 'model';
  const isScene = isScene3dPath(path);
  const base = name.replace(isScene ? /\.scene3d\.json$/i : /\.(glb|gltf|obj|fbx)$/i, '');
  const clip = !isScene && clipId ? (anim?.clips || []).find((c: any) => c.id === clipId) : null;
  const target = format === 'frames' ? `.studio/tmp/${base}.${clip?.id || 'clip'}/` : `.studio/tmp/${base}.${clip?.id || 'clip'}.${format}`;
  const command = `node bin/rig3d.mjs render ${path} ${target} --clip ${clip?.id || 'clip'}`;
  const cli = isScene
    ? `node bin/scene.mjs render ${path} .studio/tmp/${base}.png`
    : `node bin/mesh.mjs render ${path} .studio/tmp/${base}.png`;
  const copy = async (text = command, done = 'Copied render command') => {
    try { await navigator.clipboard?.writeText(text); mtoast(done); }
    catch { mtoast('Could not copy the command'); }
  };
  const exportCommand = isScene ? `node bin/scene.mjs export ${path} .studio/tmp/${base}.glb` : '';
  const download = async () => {
    setBusy(true);
    try {
      const res = await fetch(api.fileUrl(path, Date.now()));
      if (!res.ok) throw new Error((await res.text()) || res.statusText);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      close();
    } catch (e) { mtoast('Export failed: ' + (e as Error).message); setBusy(false); }
  };
  const downloadAnimated = async () => {
    setBusy(true);
    try {
      const s = mget();
      if (!s.doc || !s.rig || !s.anim) throw new Error('no rig or clips loaded');
      const opts = chosenClip === '__all__' ? {} : { clips: [chosenClip] };
      const res = R3X.exportAnimatedGlb({ doc: s.doc, bin: s.bin, buffers: s.buffers }, s.rig, s.anim, opts);
      const blob = new Blob([res.glb as Uint8Array], { type: 'model/gltf-binary' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = base + '.animated.glb'; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      close();
    } catch (e) { mtoast('Animated export failed: ' + (e as Error).message); setBusy(false); }
  };
  return (
    <div>
      <h2>{isScene ? 'Export scene' : 'Export model'}</h2>
      <p className="muted"><span className="mono">{path}</span></p>
      {isScene ? (
        <>
          <p className="faint">Export every visible instance as one GLB with the scene CLI: <span className="mono">{exportCommand}</span></p>
          <p className="faint">Render stills with the scene CLI: <span className="mono">{cli}</span></p>
          <div className="actions">
            <button className="btn ghost" onClick={() => copy(exportCommand, 'Copied export command')}>Copy export command</button>
            <button className="btn ghost" onClick={() => copy(cli)}>Copy render command</button>
            <button className="btn ghost" onClick={close}>Cancel</button>
            <button className="btn primary" disabled={busy} onClick={download}>{busy ? 'Preparing…' : 'Download ' + name}</button>
          </div>
        </>
      ) : (
        <>
          <p className="faint">Download the file itself, or render stills with the mesh CLI: <span className="mono">{cli}</span></p>
          {clip ? (
            <>
              <div className="row"><label>Render clip</label>
                <div className="seg" style={{ flex: 1 }}>
                  {(['gif', 'mp4', 'frames'] as const).map((f) => (
                    <button key={f} className={format === f ? 'on' : ''} onClick={() => setFormat(f)}>{f === 'frames' ? 'PNG frames' : f.toUpperCase()}</button>
                  ))}
                </div>
              </div>
              <p className="faint">Render <span className="mono">{clip.name || clip.id}</span> with the shared evaluator (GIF needs no ffmpeg; MP4 needs ffmpeg): <span className="mono">{command}</span></p>
            </>
          ) : (
            <p className="faint">Select a clip in the timeline to render an animated GIF, MP4 or PNG frame folder with <span className="mono">node bin/rig3d.mjs render</span>.</p>
          )}
          {canAnimate && <>
            <div className="row">
              <label htmlFor="model-export-clip">Animated GLB clip</label>
              <select id="model-export-clip" className="model-clip" value={chosenClip} onChange={(e) => setClipChoice(e.target.value)}>
                {clips.length > 1 && <option value="__all__">All clips ({clips.length})</option>}
                {clips.map((c) => <option key={c.id} value={c.id}>{c.name || c.id}</option>)}
              </select>
            </div>
            <p className="faint">Animated GLB bakes {chosenClip === '__all__' ? 'every clip' : 'the chosen clip'} into glTF animations with the rig, skin and textures intact.</p>
          </>}
          <div className="actions">
            {clip && <button className="btn ghost" onClick={() => copy()}>Copy render command</button>}
            <button className="btn ghost" onClick={close}>Cancel</button>
            {canAnimate && <button className="btn" disabled={busy} onClick={downloadAnimated}>{busy ? 'Preparing…' : 'Download animated GLB'}</button>}
            <button className="btn primary" disabled={busy} onClick={download}>{busy ? 'Preparing…' : 'Download ' + name}</button>
          </div>
        </>
      )}
    </div>
  );
}
