// Right-hand panel for the 3D tab: node tree, local transform fields (position, rotation in
// degrees, scale), bounds/statistics and the shared mesh validation report.
import React, { useEffect, useMemo, useState } from 'react';
import { useM, mset, modelEditNode, modelUndo, modelRedo } from './mstore';
import { GL, MM, MV } from './lib';
import type { MeshModel, ModelNode, ValidationResult } from './lib';
import { I } from '../components/Icons';

const r = (v: number, d = 3) => { const x = Number(Number(v).toFixed(d)); return Object.is(x, -0) ? 0 : x; };
const fmt = (v: number) => String(r(v, 2));
const fmtVec = (v: number[] | undefined, d = 3) => (v || []).map((x) => r(x, d)).join(', ');

export default function ModelInspector() {
  const doc = useM((s) => s.doc);
  const model = useM((s) => s.model) as MeshModel | null;
  const sel = useM((s) => s.sel);
  const past = useM((s) => s.past.length), future = useM((s) => s.future.length);
  const nodes = model?.nodes || [];
  const one = sel.length === 1 ? nodes.find((n) => n.index === sel[0]) || null : null;
  const validation = useMemo<ValidationResult | null>(() => {
    if (!model) return null;
    try { return MV.validateMesh(model) as ValidationResult; } catch { return null; }
  }, [model]);
  const toggle = (index: number, shift: boolean) => {
    if (shift) mset({ sel: sel.includes(index) ? sel.filter((x) => x !== index) : [...sel, index] });
    else mset({ sel: [index] });
  };
  return (
    <div className="side mside">
      <div className="card layers-card">
        <div className="card-h">
          Nodes<span className="grow" />
          <button className="ib xs" title="Undo (⌘Z)" disabled={!past} onClick={() => modelUndo()}><I.undo size={14} /></button>
          <button className="ib xs" title="Redo (⇧⌘Z)" disabled={!future} onClick={() => modelRedo()}><I.redo size={14} /></button>
        </div>
        <div className="layer-list">
          {nodes.map((n) => (
            <div key={n.index} className={'layer-row mrow ' + (sel.includes(n.index) ? 'sel' : '')}
              style={{ paddingLeft: 10 + Math.max(0, (n.path?.length || 1) - 1) * 14 }}
              onClick={(e) => toggle(n.index, e.shiftKey)}
              title={n.mesh != null ? `node ${n.index} · mesh ${n.mesh}` : `node ${n.index}`}>
              <span className="vicon">{n.mesh != null ? <I.cube size={14} /> : <span className="dot" style={{ background: 'var(--faint)' }} />}</span>
              <span className="lname">{n.name}</span>
              {n.mesh != null && <span className="vtag">mesh</span>}
            </div>
          ))}
          {!nodes.length && <div className="faint" style={{ padding: '8px 12px' }}>No nodes</div>}
        </div>
      </div>
      <div className="card grow">
        <div className="card-h">{one ? one.name : sel.length > 1 ? `${sel.length} selected` : 'Model'}</div>
        <div className="scroll">
          {one && doc && <TransformSection key={one.index} node={one} doc={doc} />}
          {validation && <StatsSection model={model!} validation={validation} />}
        </div>
      </div>
    </div>
  );
}

function TransformSection({ node, doc }: { node: ModelNode; doc: any; }) {
  const raw = doc.nodes?.[node.index];
  const trs = MM.nodeTRS(raw) as { translation: number[]; rotation: number[]; scale: number[] };
  const eulerDeg = (GL.quatToEuler(trs.rotation) as number[]).map((v) => (v * 180) / Math.PI);
  return (
    <div className="section">
      <div className="section-t">Transform<span className="grow" /><span className="faint mono">node {node.index}</span></div>
      <Vec3Row label="Position" values={trs.translation} onCommit={(v) => modelEditNode(node.index, { translation: v })} />
      <Vec3Row label="Rotation" values={eulerDeg} step={5} onCommit={(deg) => modelEditNode(node.index, { rotation: GL.eulerToQuat(deg.map((d) => (d * Math.PI) / 180)) })} />
      <Vec3Row label="Scale" values={trs.scale} step={0.1} onCommit={(v) => modelEditNode(node.index, { scale: v })} />
      <p className="faint vnote">Rotation is in degrees (X, Y, Z order; stored as a quaternion).</p>
    </div>
  );
}

function Vec3Row({ label, values, step = 0.1, onCommit }: { label: string; values: number[]; step?: number; onCommit: (next: number[]) => void }) {
  const key = values.map((v) => r(v, 4)).join(',');
  const [text, setText] = useState<string[]>(() => values.map(fmt));
  useEffect(() => { setText(values.map(fmt)); }, [key]);
  const commit = () => {
    const next = text.map((t) => Number(t));
    const cur = values.map((v) => r(v, 4));
    if (next.some((v) => !Number.isFinite(v)) || next.every((v, i) => Math.abs(v - cur[i]) < 1e-6)) { setText(values.map(fmt)); return; }
    onCommit(next);
  };
  return (
    <div className="row mrow">
      <label>{label}</label>
      {['X', 'Y', 'Z'].map((k, i) => (
        <div className="field num-field" key={k}>
          <span className="k">{k}</span>
          <input type="number" step={step} value={text[i] ?? ''}
            onChange={(e) => { const v = e.target.value; setText((t) => t.map((x, j) => (j === i ? v : x))); }}
            onBlur={commit}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              if (e.key === 'Escape') { setText(values.map(fmt)); (e.target as HTMLInputElement).blur(); }
            }} />
        </div>
      ))}
    </div>
  );
}

function StatsSection({ model, validation }: { model: MeshModel; validation: ValidationResult }) {
  const s = model.stats;
  const b = model.bounds;
  const vstats = validation.stats || {};
  return (
    <>
      <div className="section">
        <div className="section-t">Statistics</div>
        <div className="row"><label>Triangles</label><span className="mono">{s.triangles.toLocaleString()}</span></div>
        <div className="row"><label>Vertices</label><span className="mono">{s.vertices.toLocaleString()}</span></div>
        <div className="row"><label>Nodes</label><span className="mono">{s.nodes}</span><span className="faint">·</span><span className="mono">{s.primitives} primitive{s.primitives === 1 ? '' : 's'}</span></div>
        <div className="row"><label>Size</label><span className="mono">{b ? fmtVec(b.size) : '—'}</span></div>
        <div className="row"><label>Bounds</label><span className="mono">{b ? `(${fmtVec(b.min, 2)}) → (${fmtVec(b.max, 2)})` : '—'}</span></div>
        {vstats.unit && <div className="row"><label>Scale</label><span className="faint">{vstats.unit}</span></div>}
      </div>
      <div className="section">
        <div className="section-t">Checks<span className="grow" />
          <span className={validation.ok ? 'faint' : 'mono'} style={validation.ok ? undefined : { color: 'var(--danger)' }}>
            {validation.ok ? (validation.warnings.length ? `${validation.warnings.length} warning${validation.warnings.length === 1 ? '' : 's'}` : 'Passed') : `${validation.errors.length} error${validation.errors.length === 1 ? '' : 's'}`}
          </span>
        </div>
        <div className="vreport">
          {validation.ok && validation.warnings.length === 0 && <div className="ok">No problems found.</div>}
          {validation.errors.map((e, i) => <div key={'e' + i} className="w error"><b className="mono">{e.code}</b> {e.message}</div>)}
          {validation.warnings.map((w, i) => <div key={'w' + i} className="w warn"><b className="mono">{w.code}</b> {w.message}</div>)}
        </div>
      </div>
    </>
  );
}
