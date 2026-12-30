// Right-hand panel for the 3D tab: node tree, local transform fields (position, rotation in
// degrees, scale), material fields (name, base colour, alpha mode, double-sided flag, base-colour
// texture), bounds/statistics and the shared mesh validation report.
import React, { useEffect, useMemo, useState } from 'react';
import {
  useM, mset, mtoast, modelEditNode, modelEditMaterial, modelSetMaterialTexture, modelUndo, modelRedo,
  modelDeleteSelection, modelDuplicateSelection, selectJoint, poseJointProps, sampledChannels,
  rigParamRows, setRigParam, resetRigParams,
  modelSetMeshTarget, modelSetMeshSelMode, modelClearMeshSelection, modelMoveSelectedVertices,
  modelDeleteSelectedFaces, modelDuplicateSelectedFaces, modelMirrorSelectedFaces,
  modelOffsetSelectedUVs, modelScaleSelectedUVs, modelRotateSelectedUVs,
} from './mstore';
import { GL, MM, MV, R3A, R3M } from './lib';
import type { MeshModel, ModelNode, ValidationResult } from './lib';
import { useStore, flatten } from '../store';
import { I } from '../components/Icons';

const r = (v: number, d = 3) => { const x = Number(Number(v).toFixed(d)); return Object.is(x, -0) ? 0 : x; };
const fmt = (v: number) => String(r(v, 2));
const fmtVec = (v: number[] | undefined, d = 3) => (v || []).map((x) => r(x, d)).join(', ');

export interface AnalyzeLine {
  level: 'error' | 'warn' | 'info';
  code: string;
  message: string;
  clip?: string;
}

export interface FormattedAnalyzeReport {
  ok: boolean;
  errors: number;
  warnings: number;
  infos: number;
  lines: AnalyzeLine[];
}

/** Format a shared rig3d analysis report for the 3D report card. */
export function formatAnalyzeReport(report: any): FormattedAnalyzeReport {
  const lines: AnalyzeLine[] = [];
  for (const e of report?.errors || []) {
    if (!e) continue;
    const line: AnalyzeLine = { level: 'error', code: String(e.code || 'error'), message: String(e.message || '') };
    if (e.clip) line.clip = String(e.clip);
    lines.push(line);
  }
  for (const w of report?.warnings || []) {
    if (!w) continue;
    const line: AnalyzeLine = { level: w.level === 'info' ? 'info' : 'warn', code: String(w.code || 'warning'), message: String(w.message || '') };
    if (w.clip) line.clip = String(w.clip);
    lines.push(line);
  }
  const errors = lines.filter((l) => l.level === 'error').length;
  const warnings = lines.filter((l) => l.level === 'warn').length;
  const infos = lines.filter((l) => l.level === 'info').length;
  return { ok: !!report?.ok && errors === 0, errors, warnings, infos, lines };
}

/** Run the shared analysis for the selected clip, or the rig alone when no clip is active. */
export function runRigAnalysis(model: any, rig: any, anim: any, clipId: string | null): any {
  return clipId && anim ? R3A.analyzeRig3d(model, rig, anim, { clip: clipId }) : R3A.analyzeRig3d(model, rig, null, {});
}

export default function ModelInspector() {
  const scene = useM((s) => s.scene);
  return scene ? <SceneInspector /> : <GltfModelInspector />;
}

function GltfModelInspector() {
  const doc = useM((s) => s.doc);
  const model = useM((s) => s.model) as MeshModel | null;
  const sel = useM((s) => s.sel);
  const editMode = useM((s) => s.editMode);
  const rig = useM((s) => s.rig);
  const selJoint = useM((s) => s.selJoint);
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
    if (editMode === 'mesh') {
      const prim = (model?.primitives || []).find((p: any) => p.nodeIndex === index);
      if (prim) mset({ meshTarget: { nodeIndex: prim.nodeIndex, primitiveIndex: prim.primitiveIndex }, meshVertexSel: [], meshFaceSel: [] });
    }
  };
  return (
    <div className="side mside">
      <div className="card layers-card">
        <div className="card-h">
          Nodes<span className="grow" />
          <button className="ib xs" title="Duplicate selected node (⌘D)" disabled={!sel.length} onClick={() => modelDuplicateSelection()}><I.duplicate size={14} /></button>
          <button className="ib xs" title="Delete selected node (Delete)" disabled={!sel.length} onClick={() => modelDeleteSelection()}><I.trash size={14} /></button>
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
      {rig && <RigParamsCard rig={rig} />}
      {rig && <JointsCard rig={rig} doc={doc} selJoint={selJoint} />}
      {rig && model && <RigCheckCard model={model} rig={rig} />}
      <div className="card grow">
        <div className="card-h">{one ? one.name : sel.length > 1 ? `${sel.length} selected` : selJoint ? 'Joint' : 'Model'}</div>
        <div className="scroll">
          {selJoint && rig && doc && <JointPoseSection key={selJoint} jointId={selJoint} rig={rig} doc={doc} />}
          {editMode === 'mesh' && model && doc && <MeshSection model={model} />}
          {one && doc && <TransformSection key={one.index} node={one} doc={doc} />}
          {one && model && <MaterialsSection key={'mat-' + one.index} node={one} model={model} />}
          {validation && <StatsSection model={model!} validation={validation} />}
        </div>
      </div>
    </div>
  );
}

function MeshSection({ model }: { model: MeshModel }) {
  const target = useM((s) => s.meshTarget);
  const selMode = useM((s) => s.meshSelMode);
  const faceSel = useM((s) => s.meshFaceSel);
  const vertexSel = useM((s) => s.meshVertexSel);
  const primitives = (model.primitives || []) as any[];
  const prim = target ? primitives.find((p) => p.nodeIndex === target.nodeIndex && p.primitiveIndex === target.primitiveIndex) || null : null;
  const vertexCount = Math.floor((prim?.positions?.length || 0) / 3);
  const faceCount = Math.floor((prim?.indices?.length || 0) / 3);
  const hasUVs = !!prim?.uvs;
  const hasFaces = faceSel.length > 0;
  return (
    <div className="section mesh-section">
      <div className="section-t">Mesh &amp; UV<span className="grow" /><span className="faint mono">{prim ? `primitive ${prim.primitiveIndex}` : 'no primitive'}</span></div>
      {!primitives.length && <p className="faint vnote">This model has no triangle geometry.</p>}
      {primitives.length > 0 && (
        <>
          {primitives.length > 1 && (
            <div className="row">
              <label>Primitive</label>
              <div className="field">
                <select
                  value={prim ? `${prim.nodeIndex}:${prim.primitiveIndex}` : ''}
                  onChange={(e) => {
                    const [nodeIndex, primitiveIndex] = e.target.value.split(':').map(Number);
                    if (Number.isInteger(nodeIndex) && Number.isInteger(primitiveIndex)) modelSetMeshTarget(nodeIndex, primitiveIndex);
                  }}
                >
                  {primitives.map((p) => (
                    <option key={`${p.nodeIndex}:${p.primitiveIndex}`} value={`${p.nodeIndex}:${p.primitiveIndex}`}>
                      {p.nodeName || `node ${p.nodeIndex}`}{p.primitiveIndex ? ` · primitive ${p.primitiveIndex}` : ''}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}
          <div className="row">
            <label>Select</label>
            <div className="seg" style={{ flex: 1 }} role="group" aria-label="Mesh selection mode">
              <button className={selMode === 'vertex' ? 'on' : ''} onClick={() => modelSetMeshSelMode('vertex')} title="Select vertices" aria-pressed={selMode === 'vertex'}>Vertices</button>
              <button className={selMode === 'face' ? 'on' : ''} onClick={() => modelSetMeshSelMode('face')} title="Select faces" aria-pressed={selMode === 'face'}>Faces</button>
            </div>
          </div>
          <div className="row">
            <span className="faint vnote" style={{ margin: 0, flex: 1 }}>
              {selMode === 'vertex' ? `${vertexSel.length} of ${vertexCount} vertices selected` : `${faceSel.length} of ${faceCount} faces selected`}
            </span>
            <button className="btn ghost small" disabled={!faceSel.length && !vertexSel.length} onClick={() => modelClearMeshSelection()} title="Clear the mesh selection">Clear</button>
          </div>
          <ApplyRow label="Move" fields={['X', 'Y', 'Z']} initial={[0, 0, 0]} step={0.05} disabled={!vertexSel.length} applyLabel="Move"
            title="Move the selected vertices" onApply={(v) => modelMoveSelectedVertices(v)} />
          <div className="row">
            <label>Faces</label>
            <button className="btn small" disabled={!hasFaces} onClick={() => modelDuplicateSelectedFaces()} title="Duplicate the selected faces">Duplicate</button>
            <button className="btn small" disabled={!hasFaces} onClick={() => modelDeleteSelectedFaces()} title="Delete the selected faces">Delete</button>
          </div>
          <div className="row">
            <label>Mirror</label>
            <button className="btn small" disabled={!hasFaces} onClick={() => modelMirrorSelectedFaces('x')} title="Add a mirrored copy across the X axis">X</button>
            <button className="btn small" disabled={!hasFaces} onClick={() => modelMirrorSelectedFaces('y')} title="Add a mirrored copy across the Y axis">Y</button>
            <button className="btn small" disabled={!hasFaces} onClick={() => modelMirrorSelectedFaces('z')} title="Add a mirrored copy across the Z axis">Z</button>
          </div>
          {hasUVs ? (
            <>
              <ApplyRow label="UV move" fields={['U', 'V']} initial={[0, 0]} step={0.05} disabled={!hasFaces} applyLabel="Offset"
                title="Offset the UVs of the selected faces" onApply={(v) => modelOffsetSelectedUVs(v)} />
              <ApplyRow label="UV scale" fields={['U', 'V']} initial={[1, 1]} step={0.05} disabled={!hasFaces} applyLabel="Scale"
                title="Scale the UVs of the selected faces around their centre" onApply={(v) => modelScaleSelectedUVs([v[0], v[1]])} />
              <ApplyRow label="UV turn" fields={['°']} initial={[0]} step={5} disabled={!hasFaces} applyLabel="Rotate"
                title="Rotate the UVs of the selected faces in degrees around their centre" onApply={(v) => modelRotateSelectedUVs(v[0])} />
            </>
          ) : (
            <p className="faint vnote">This primitive has no UVs to edit.</p>
          )}
        </>
      )}
    </div>
  );
}

function ApplyRow({ label, fields, initial, step = 0.1, disabled, applyLabel, title, onApply }: {
  label: string;
  fields: string[];
  initial: number[];
  step?: number;
  disabled?: boolean;
  applyLabel: string;
  title?: string;
  onApply: (values: number[]) => boolean | void;
}) {
  const [text, setText] = useState<string[]>(() => initial.map(fmt));
  const apply = () => {
    const values = text.map((t) => Number(t));
    if (values.some((v) => !Number.isFinite(v))) { setText(initial.map(fmt)); return; }
    const ok = onApply(values);
    if (ok === true) setText(initial.map(fmt));
  };
  return (
    <div className="row mrow">
      <label>{label}</label>
      {fields.map((k, i) => (
        <div className="field num-field" key={k}>
          <span className="k">{k}</span>
          <input type="number" step={step} value={text[i] ?? ''} disabled={disabled}
            onChange={(e) => { const v = e.target.value; setText((t) => t.map((x, j) => (j === i ? v : x))); }}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter') apply();
              if (e.key === 'Escape') setText(initial.map(fmt));
            }} />
        </div>
      ))}
      <button className="btn small" disabled={disabled} onClick={apply} title={title}>{applyLabel}</button>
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

function MaterialsSection({ node, model }: { node: ModelNode; model: MeshModel }) {
  const path = useM((s) => s.path);
  const tree = useStore((s) => s.tree);
  const [pick, setPick] = useState<number | null | 'auto'>('auto');
  const [busy, setBusy] = useState(false);
  const prims = useMemo(() => (model.primitives || []).filter((p: any) => p.nodeIndex === node.index), [model, node.index]);
  const images = useMemo(() => flatten(tree).filter((n) => n.kind === 'image'), [tree]);
  if (!prims.length) {
    return <div className="section"><div className="section-t">Material</div><p className="faint vnote">This node has no mesh.</p></div>;
  }
  const options: (number | null)[] = [];
  for (const p of prims) { const mi = (p.materialIndex ?? null) as number | null; if (!options.some((x) => x === mi)) options.push(mi); }
  const chosen = pick !== 'auto' && options.includes(pick) ? pick : options[0];
  const material = chosen != null ? model.materials?.[chosen] || null : null;
  const name = material?.name || (chosen == null ? 'default' : `material_${chosen}`);
  const factor: number[] = material?.baseColorFactor || [1, 1, 1, 1];
  const alphaMode = material?.alphaMode || 'OPAQUE';
  const doubleSided = !!material?.doubleSided;
  const ref = material?.baseColorTexture || null;
  const texUri = ref?.image?.uri ? String(ref.image.uri) : null;
  const texError = ref?.image?.error ? String(ref.image.error) : null;
  let textureValue = '';
  let textureLabel = '';
  if (ref) {
    if (texUri && !texUri.startsWith('data:')) {
      let resolved: string | null = null;
      try { resolved = path ? (GL.resolveModelUri(path, texUri) as string) : null; } catch { resolved = null; }
      textureValue = resolved || '__uri__';
      textureLabel = resolved || texUri;
    } else {
      textureValue = '__embedded__';
      textureLabel = 'Embedded image';
    }
  }
  const extraOption = textureValue && !images.some((n) => n.path === textureValue)
    ? { value: textureValue, label: texError ? `${textureLabel} (${texError})` : textureLabel }
    : null;
  const edit = (patch: Parameters<typeof modelEditMaterial>[1]) => modelEditMaterial(node.index, patch, chosen);
  const applyTexture = async (imagePath: string | null) => {
    if (busy) return;
    setBusy(true);
    try { await modelSetMaterialTexture(node.index, imagePath, chosen); }
    finally { setBusy(false); }
  };
  return (
    <div className="section">
      <div className="section-t">Material<span className="grow" /><span className="faint mono">{chosen == null ? 'default' : `material ${chosen}`}</span></div>
      {options.length > 1 && (
        <div className="row">
          <label>Slot</label>
          <div className="field"><select value={chosen == null ? '__default__' : String(chosen)} onChange={(e) => setPick(e.target.value === '__default__' ? null : Number(e.target.value))}>
            {options.map((mi) => <option key={mi == null ? '__default__' : mi} value={mi == null ? '__default__' : mi}>{mi == null ? 'Default' : (model.materials?.[mi]?.name || `material ${mi}`)}</option>)}
          </select></div>
        </div>
      )}
      <NameRow value={name} onCommit={(v) => edit({ name: v })} />
      <FactorRow label="Base colour" values={factor} onCommit={(v) => edit({ baseColorFactor: v })} />
      <div className="row">
        <label>Alpha mode</label>
        <div className="field"><select value={alphaMode} onChange={(e) => edit({ alphaMode: e.target.value as 'OPAQUE' | 'MASK' | 'BLEND' })}>
          <option value="OPAQUE">Opaque</option>
          <option value="MASK">Masked</option>
          <option value="BLEND">Blended</option>
        </select></div>
      </div>
      <div className="row">
        <label style={{ flex: 1, width: 'auto' }}>Double-sided</label>
        <button type="button" className={'toggle ' + (doubleSided ? 'on' : '')} aria-pressed={doubleSided} aria-label="Double-sided" title="Draw both sides of each face" onClick={() => edit({ doubleSided: !doubleSided })} />
      </div>
      <div className="row">
        <label>Texture</label>
        <div className="field">
          <select value={textureValue} disabled={busy} onChange={(e) => {
            const v = e.target.value;
            if (!v) void applyTexture(null);
            else if (!v.startsWith('__')) void applyTexture(v);
          }}>
            <option value="">None</option>
            {extraOption && <option value={extraOption.value}>{extraOption.label}</option>}
            {images.map((n) => <option key={n.path} value={n.path}>{n.path}</option>)}
          </select>
        </div>
        {ref && <button className="ib xs" title="Clear base colour texture" aria-label="Clear base colour texture" disabled={busy} onClick={() => void applyTexture(null)}><I.close size={13} /></button>}
      </div>
      {texError && <p className="vnote" style={{ color: 'var(--danger)' }}>Texture image: {texError}{texUri && !texUri.startsWith('data:') ? ` (${texUri})` : ''}</p>}
      {busy && <p className="faint vnote">Loading image…</p>}
    </div>
  );
}

function NameRow({ value, onCommit }: { value: string; onCommit: (name: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => { setText(value); }, [value]);
  const commit = () => {
    const next = text.trim();
    if (!next || next === value) { setText(value); return; }
    onCommit(next);
  };
  return (
    <div className="row">
      <label>Name</label>
      <div className="field">
        <input value={text} onChange={(e) => setText(e.target.value)} onBlur={commit}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
            if (e.key === 'Escape') { setText(value); (e.target as HTMLInputElement).blur(); }
          }} />
      </div>
    </div>
  );
}

function FactorRow({ label, values, onCommit }: { label: string; values: number[]; onCommit: (next: number[]) => void }) {
  const key = values.map((v) => r(v, 4)).join(',');
  const [text, setText] = useState<string[]>(() => values.map(fmt));
  useEffect(() => { setText(values.map(fmt)); }, [key]);
  const commit = () => {
    const next = text.map((t) => Number(t));
    const cur = values.map((v) => r(v, 4));
    if (next.some((v) => !Number.isFinite(v))) { setText(values.map(fmt)); return; }
    const clamped = next.map((v) => Math.min(1, Math.max(0, v)));
    if (clamped.every((v, i) => Math.abs(v - cur[i]) < 1e-6)) { setText(values.map(fmt)); return; }
    onCommit(clamped);
  };
  return (
    <div className="row">
      <label>{label}</label>
      {['R', 'G', 'B', 'A'].map((k, i) => (
        <div className="field num-field" key={k}>
          <span className="k">{k}</span>
          <input type="number" step={0.05} min={0} max={1} value={text[i] ?? ''}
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

function RigCheckCard({ model, rig }: { model: MeshModel; rig: any }) {
  const anim = useM((s) => s.anim);
  const clipId = useM((s) => s.clipId);
  const frame = useM((s) => s.frame);
  const [result, setResult] = useState<{ report: any; clipId: string | null; frame: number } | null>(null);
  useEffect(() => { setResult(null); }, [model, rig, anim, clipId, frame]);
  const analyze = () => {
    try {
      setResult({ report: runRigAnalysis(model, rig, anim, clipId), clipId, frame });
    } catch (e) {
      mtoast('Analyze failed: ' + String((e as Error)?.message || e));
    }
  };
  const formatted = result ? formatAnalyzeReport(result.report) : null;
  const context = result ? (result.clipId ? `clip “${result.clipId}” · frame ${result.frame}` : 'bind pose · no clip') : '';
  const issueCount = formatted ? formatted.errors + formatted.warnings + formatted.infos : 0;
  return (
    <div className="card rig-check-card">
      <div className="card-h">
        Rig check<span className="grow" />
        <button className="btn small" onClick={analyze} title="Check the rig and active clip with the shared 3D analyser">Analyze</button>
      </div>
      {formatted && (
        <div className="section" style={{ paddingTop: 0 }}>
          <div className="section-t">Report<span className="grow" />
            <span className={formatted.ok ? 'faint' : 'mono'} style={formatted.ok ? undefined : { color: 'var(--danger)' }}>
              {formatted.ok
                ? (issueCount ? `${issueCount} warning${issueCount === 1 ? '' : 's'}` : 'Passed')
                : `${formatted.errors} error${formatted.errors === 1 ? '' : 's'}`}
            </span>
          </div>
          <div className="faint vnote mono">{context}</div>
          <div className="vreport">
            {formatted.lines.length === 0 && <div className="ok">No problems found.</div>}
            {formatted.lines.map((line, i) => (
              <div key={i} className={'w ' + (line.level === 'error' ? 'error' : line.level === 'warn' ? 'warn' : '')}>
                <b className="mono">{line.code}</b>{line.clip ? <span className="faint"> · {line.clip}</span> : null} {line.message}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function SceneInspector() {
  const scene = useM((s) => s.scene);
  const sel = useM((s) => s.sel);
  if (!scene) return null;
  const summary = scene.summary;
  const b = summary.bounds;
  const c = summary.counts;
  return (
    <div className="side mside">
      <div className="card grow">
        <div className="card-h">{summary.name || 'Scene'}<span className="grow" /><span className="faint mono">{summary.units}</span></div>
        <div className="scroll">
          <div className="section">
            <div className="section-t">Scene</div>
            <div className="row"><label>Instances</label><span className="mono">{c.instances}</span><span className="faint">·</span><span className="faint">{c.visible} visible</span>{c.hidden > 0 && <><span className="faint">·</span><span className="faint">{c.hidden} hidden</span></>}</div>
            <div className="row"><label>Triangles</label><span className="mono">{c.triangles.toLocaleString()}</span></div>
            <div className="row"><label>Size</label><span className="mono">{b ? fmtVec(b.size) : '—'}</span></div>
            <div className="row"><label>Bounds</label><span className="mono">{b ? `(${fmtVec(b.min, 2)}) → (${fmtVec(b.max, 2)})` : '—'}</span></div>
            <div className="row"><label>Collision</label><span className="mono">{c.collision}</span></div>
            <div className="row"><label>LODs</label><span className="mono">{c.lods}</span>{c.lodGroups > 0 && <><span className="faint">·</span><span className="faint">{c.lodGroups} group{c.lodGroups === 1 ? '' : 's'}</span></>}</div>
          </div>
          <div className="section">
            <div className="section-t">Instances<span className="grow" /><span className="faint">{c.visible} visible</span></div>
            <div className="layer-list">
              {summary.instances.map((inst, i) => (
                <div key={inst.id + ':' + i} className={'layer-row mrow ' + (sel.includes(i) ? 'sel' : '')}
                  onClick={() => mset({ sel: sel.includes(i) ? [] : [i] })} title={inst.model}>
                  <span className="vicon">{inst.visible ? <I.cube size={14} /> : <span className="dot" style={{ background: 'var(--faint)' }} />}</span>
                  <span className="lname">{inst.name || inst.id}</span>
                  {!inst.visible && <span className="vtag">hidden</span>}
                  {inst.lodId && <span className="vtag">{inst.lodId}</span>}
                </div>
              ))}
              {!summary.instances.length && <div className="faint" style={{ padding: '8px 12px' }}>No instances</div>}
            </div>
          </div>
          <div className="section">
            <div className="section-t">Checks<span className="grow" />
              <span className={summary.ok ? 'faint' : 'mono'} style={summary.ok ? undefined : { color: 'var(--danger)' }}>
                {summary.ok ? (summary.warnings.length ? `${summary.warnings.length} warning${summary.warnings.length === 1 ? '' : 's'}` : 'Passed') : `${summary.errors.length} error${summary.errors.length === 1 ? '' : 's'}`}
              </span>
            </div>
            <div className="vreport">
              {summary.ok && summary.warnings.length === 0 && <div className="ok">No problems found.</div>}
              {summary.errors.map((e, i) => <div key={'e' + i} className="w error"><b className="mono">{e.code}</b> {e.message}</div>)}
              {summary.warnings.map((w, i) => <div key={'w' + i} className="w warn"><b className="mono">{w.code}</b> {w.message}</div>)}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function RigParamsCard({ rig }: { rig: any }) {
  const params = useM((s) => s.params);
  const rows = rigParamRows(rig, params);
  if (!rows.length) return null;
  const overridden = rows.some((p) => Object.prototype.hasOwnProperty.call(params, p.id));
  return (
    <div className="card params-card">
      <div className="card-h">Rig parameters<span className="grow" /><span className="faint mono">{rows.length}</span></div>
      <div className="section" style={{ paddingTop: 0 }}>
        {rows.map((p) => (
          <div className="row" key={p.id}>
            <label htmlFor={`rig-param-${p.id}`} title={`${p.id} · ${fmt(p.min)}..${fmt(p.max)} · step ${fmt(p.step)} · default ${fmt(p.default)}`}>{p.name}</label>
            <input id={`rig-param-${p.id}`} type="range" className="slider" min={p.min} max={p.max} step={p.step} value={p.value}
              aria-label={`${p.name} parameter`} title={`${fmt(p.min)}..${fmt(p.max)} · step ${fmt(p.step)} · default ${fmt(p.default)}`}
              onChange={(e) => setRigParam(p.id, Number(e.target.value))} />
            <span className="mono" style={{ width: 38, textAlign: 'right' }}>{fmt(p.value)}</span>
          </div>
        ))}
        <div className="row">
          <label />
          <button type="button" className="btn ghost" disabled={!overridden} title="Clear slider overrides and return to the default pose" onClick={() => resetRigParams()}>Reset pose</button>
        </div>
      </div>
    </div>
  );
}

function jointDepths(rig: any): Record<string, number> {
  const joints = rig?.skeleton?.joints || [];
  const byId: Record<string, any> = {};
  for (const j of joints) byId[j.id] = j;
  const depthOf = (id: string): number => {
    let d = 0, cur = byId[id];
    while (cur?.parent && byId[cur.parent] && d < joints.length) { cur = byId[cur.parent]; d++; }
    return d;
  };
  const out: Record<string, number> = {};
  for (const j of joints) out[j.id] = depthOf(j.id);
  return out;
}

function JointsCard({ rig, doc, selJoint }: { rig: any; doc: any; selJoint: string | null }) {
  const joints = (rig.skeleton?.joints || []) as any[];
  const depths = useMemo(() => jointDepths(rig), [rig]);
  const roles = (rig.skeleton?.roles || {}) as Record<string, string>;
  const roleOf: Record<string, string> = {};
  for (const [role, id] of Object.entries(roles)) {
    if (!roleOf[id]) roleOf[id] = role;
    else if (role !== 'root') roleOf[id] += '/' + role;
  }
  return (
    <div className="card joint-card">
      <div className="card-h">Joints<span className="grow" /><span className="faint mono">{joints.length}</span></div>
      <div className="layer-list">
        {joints.map((j) => (
          <button type="button" key={j.id} className={'layer-row mrow jrow ' + (selJoint === j.id ? 'sel' : '')}
            style={{ paddingLeft: 10 + depths[j.id] * 14 }}
            onClick={() => selectJoint(selJoint === j.id ? null : j.id)}
            aria-pressed={selJoint === j.id}
            title={`joint ${j.id} · node ${j.node}`}>
            <span className="vicon"><span className="dot" style={{ background: selJoint === j.id ? 'var(--accent)' : 'var(--faint)' }} /></span>
            <span className="lname">{j.name || j.id}</span>
            {roleOf[j.id] && <span className="vtag">{roleOf[j.id]}</span>}
          </button>
        ))}
        {!joints.length && <div className="faint" style={{ padding: '8px 12px' }}>No joints</div>}
      </div>
    </div>
  );
}

function JointPoseSection({ jointId, rig, doc }: { jointId: string; rig: any; doc: any }) {
  const anim = useM((s) => s.anim);
  const clipId = useM((s) => s.clipId);
  const frame = useM((s) => s.frame);
  const joint = (rig.skeleton?.joints || []).find((j: any) => j.id === jointId);
  if (!joint) return null;
  const clip = anim && clipId ? (anim.clips || []).find((c: any) => c.id === clipId) : null;
  const channels = clip ? sampledChannels({ anim, clipId, frame }) : {};
  let rot: number[], pos: number[], scl: number[];
  if (clip) {
    rot = [channels[`joint:${jointId}.rx`] ?? 0, channels[`joint:${jointId}.ry`] ?? 0, channels[`joint:${jointId}.rz`] ?? 0];
    pos = [channels[`joint:${jointId}.tx`] ?? 0, channels[`joint:${jointId}.ty`] ?? 0, channels[`joint:${jointId}.tz`] ?? 0];
    scl = [channels[`joint:${jointId}.sx`] ?? 1, channels[`joint:${jointId}.sy`] ?? 1, channels[`joint:${jointId}.sz`] ?? 1];
  } else {
    const node = doc.nodes?.[joint.node];
    const bind = joint.bind || {
      t: node?.translation || [0, 0, 0],
      r: node?.rotation || [0, 0, 0, 1],
      s: node?.scale || [1, 1, 1],
    };
    const e = R3M.eulerDegFromQuat(bind.r || [0, 0, 0, 1]);
    rot = e; pos = bind.t || [0, 0, 0]; scl = bind.s || [1, 1, 1];
  }
  const modeNote = clip ? `Editing keys at frame ${frame} of clip “${clip.id}”.` : 'Editing the bind pose stored in the rig sidecar.';
  return (
    <div className="section">
      <div className="section-t">Pose<span className="grow" /><span className="faint mono">{jointId}</span></div>
      <Vec3Row label="Rotation°" values={rot} step={5} onCommit={(v) => poseJointProps(jointId, { rx: v[0], ry: v[1], rz: v[2] })} />
      <Vec3Row label="Offset" values={pos} step={0.05} onCommit={(v) => poseJointProps(jointId, { tx: v[0], ty: v[1], tz: v[2] })} />
      <Vec3Row label="Scale" values={scl} step={0.05} onCommit={(v) => poseJointProps(jointId, { sx: v[0], sy: v[1], sz: v[2] })} />
      <p className="faint vnote">{modeNote}</p>
    </div>
  );
}
