// Floating toolbar for the 3D tab: fixed camera views (the same four directions as
// bin/mesh.mjs render), grid/axes/wireframe toggles, fit and the agent shortcut.
import React, { useState } from 'react';
import { useM, mget, mset, mtoast, type ModelView } from './mstore';
import { I } from '../components/Icons';
import { showDialog } from '../components/Menu';
import { set as setApp } from '../store';
import { api } from '../lib/api';

const VIEWS: { id: ModelView; label: string; title: string }[] = [
  { id: 'persp', label: 'Persp', title: 'Three-quarter view' },
  { id: 'front', label: 'Front', title: 'Front view: camera at +Z looking -Z (matches mesh render)' },
  { id: 'right', label: 'Right', title: 'Right view: camera at +X looking -X (matches mesh render)' },
  { id: 'back', label: 'Back', title: 'Back view: camera at -Z looking +Z (matches mesh render)' },
  { id: 'left', label: 'Left', title: 'Left view: camera at -X looking +X (matches mesh render)' },
];

export function ModelToolbar() {
  const view = useM((s) => s.view);
  const grid = useM((s) => s.grid), axes = useM((s) => s.axes), wireframe = useM((s) => s.wireframe);
  const textures = useM((s) => s.textures);
  const showBones = useM((s) => s.showBones);
  const rig = useM((s) => s.rig);
  const model = useM((s) => s.model);
  const hasTextures = !!model?.materials?.some((m: any) => !!m.baseColorTexture);
  const hasRig = !!(rig?.skeleton?.joints || []).length;
  const ask = () => { setApp({ agentOpen: true }); setTimeout(() => window.dispatchEvent(new Event('agent:focus')), 60); };
  return (
    <div className="toolbar model-toolbar" onPointerDown={(e) => e.stopPropagation()}>
      <div className="seg model-views" role="group" aria-label="Camera view">
        {VIEWS.map((v) => (
          <button key={v.id} className={view === v.id ? 'on' : ''} onClick={() => mset({ view: v.id })} title={v.title}>{v.label}</button>
        ))}
      </div>
      <span className="tbar-sep" />
      <button className={'tbar-btn tbar-txt ' + (grid ? 'on' : '')} onClick={() => mset({ grid: !grid })} title="Show the ground grid" aria-pressed={grid}><I.grid size={15} />Grid</button>
      <button className={'tbar-btn tbar-txt ' + (axes ? 'on' : '')} onClick={() => mset({ axes: !axes })} title="Show the X/Y/Z axes at the origin" aria-pressed={axes}>Axes</button>
      <button className={'tbar-btn tbar-txt ' + (wireframe ? 'on' : '')} onClick={() => mset({ wireframe: !wireframe })} title="Wireframe" aria-pressed={wireframe}><I.cube size={15} />Wire</button>
      <button className={'tbar-btn tbar-txt ' + (textures ? 'on' : '')} onClick={() => mset({ textures: !textures })} disabled={!hasTextures} title={hasTextures ? 'Show base colour textures. Turn off to shade with flat material colours.' : 'This model has no textures'} aria-pressed={textures}>Textures</button>
      <button className={'tbar-btn tbar-txt ' + (showBones ? 'on' : '')} onClick={() => mset({ showBones: !showBones })} disabled={!hasRig} title={hasRig ? 'Show bones' : 'This model has no rig'} aria-label="Show bones" aria-pressed={showBones}>Bones</button>
      <span className="tbar-sep" />
      <button className="tbar-btn" onClick={() => mset({ fit: mget().fit + 1 })} title="Fit to view"><I.fit size={16} /></button>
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
  const anim = useM((s) => s.anim);
  const clipId = useM((s) => s.clipId);
  const name = path.split('/').pop() || 'model';
  const base = name.replace(/\.(glb|gltf)$/i, '');
  const clip = clipId ? (anim?.clips || []).find((c: any) => c.id === clipId) : null;
  const target = format === 'frames' ? `.studio/tmp/${base}.${clip?.id || 'clip'}/` : `.studio/tmp/${base}.${clip?.id || 'clip'}.${format}`;
  const command = `node bin/rig3d.mjs render ${path} ${target} --clip ${clip?.id || 'clip'}`;
  const copy = async () => {
    try { await navigator.clipboard?.writeText(command); mtoast('Copied render command'); }
    catch { mtoast('Could not copy the command'); }
  };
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
  return (
    <div>
      <h2>Export model</h2>
      <p className="muted"><span className="mono">{path}</span></p>
      <p className="faint">Download the file itself, or render stills with the mesh CLI: <span className="mono">node bin/mesh.mjs render {path} .studio/tmp/{base}.png</span></p>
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
          <div className="actions">
            <button className="btn ghost" onClick={copy}>Copy render command</button>
            <button className="btn ghost" onClick={close}>Cancel</button>
            <button className="btn primary" disabled={busy} onClick={download}>{busy ? 'Preparing…' : 'Download ' + name}</button>
          </div>
        </>
      ) : (
        <>
          <p className="faint">Select a clip in the timeline to render an animated GIF, MP4 or PNG frame folder with <span className="mono">node bin/rig3d.mjs render</span>.</p>
          <div className="actions">
            <button className="btn ghost" onClick={close}>Cancel</button>
            <button className="btn primary" disabled={busy} onClick={download}>{busy ? 'Preparing…' : 'Download ' + name}</button>
          </div>
        </>
      )}
    </div>
  );
}
