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
  rigAddJoint, rigUpdateJoint, rigRenameJoint, rigDeleteJoint, rigAssignRole, rigRemoveRole,
  rigAutoRig, rigBindMesh, rigUnbindMesh, rigAddIK, rigUpdateIK, rigDeleteIK, rigAddConstraint, rigUpdateConstraint, rigDeleteConstraint, clearRigError,
  type RigIKInput, type RigConstraintInput,
  sceneAddModel, sceneReplaceModel, sceneUpdateInstance, sceneRemoveSelection, sceneDuplicateSelection,
  sceneAddCollider, sceneUpdateCollider, sceneRemoveCollider, sceneAddLod, sceneUpdateLod, sceneSetLodModel, sceneRemoveLod,
} from './mstore';
import { GL, MM, MV, R3, R3A, R3M, S3 } from './lib';
import type { MeshModel, ModelNode, ValidationResult } from './lib';
import type { SceneState } from './scene';
import { modelFormat } from './load';
import { useStore, flatten } from '../store';
import { openMenu } from '../components/Menu';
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
      {doc && model && <RigAuthoringCard rig={rig} model={model} selJoint={selJoint} />}
      {rig && model && <RigCheckCard model={model} rig={rig} />}
      <div className="card grow">
        <div className="card-h">{one ? one.name : sel.length > 1 ? `${sel.length} selected` : selJoint ? 'Joint' : 'Model'}</div>
        <div className="scroll">
          {selJoint && rig && doc && <JointEditSection key={'edit-' + selJoint} jointId={selJoint} rig={rig} />}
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

function NameRow({ value, onCommit, placeholder }: { value: string; onCommit: (name: string) => void; placeholder?: string }) {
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
        <input value={text} placeholder={placeholder} onChange={(e) => setText(e.target.value)} onBlur={commit}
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

interface SceneIssueLine {
  level: 'error' | 'warn';
  code: string;
  path?: string;
  message: string;
}

const COLLISION_SHAPES: ['box', 'sphere', 'convex'] = ['box', 'sphere', 'convex'];

function IssueList({ issues }: { issues: SceneIssueLine[] }) {
  if (!issues.length) return null;
  return (
    <div className="vreport">
      {issues.map((e, i) => (
        <div key={i} className={'w ' + (e.level === 'warn' ? 'warn' : 'error')}><b className="mono">{e.code}</b> {e.message}</div>
      ))}
    </div>
  );
}

function OptionalNumberField({ value, step = 0.1, placeholder, onCommit }: { value?: number | null; step?: number; placeholder?: string; onCommit: (value: number | null) => void }) {
  const display = value == null ? '' : fmt(value);
  const [text, setText] = useState(display);
  useEffect(() => { setText(display); }, [display]);
  const commit = () => {
    const trimmed = text.trim();
    if (!trimmed) { if (value != null) onCommit(null); else setText(''); return; }
    const num = Number(trimmed);
    if (!Number.isFinite(num)) { setText(display); return; }
    if (value != null && Math.abs(num - value) < 1e-6) { setText(fmt(num)); return; }
    onCommit(num);
  };
  return (
    <div className="field">
      <input type="number" step={step} value={text} placeholder={placeholder}
        onChange={(e) => setText(e.target.value)} onBlur={commit}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          if (e.key === 'Escape') { setText(display); (e.target as HTMLInputElement).blur(); }
        }} />
    </div>
  );
}

function OptionalVec3Row({ label, values, step = 0.1, placeholders = ['auto', 'auto', 'auto'], onCommit }: { label: string; values?: number[] | null; step?: number; placeholders?: string[]; onCommit: (value: number[] | null) => void }) {
  const display = values ? values.map((v) => fmt(v)) : ['', '', ''];
  const key = values ? values.map((v) => r(v, 4)).join(',') : 'auto';
  const [text, setText] = useState<string[]>(display);
  useEffect(() => { setText(values ? values.map(fmt) : ['', '', '']); }, [key]);
  const commit = () => {
    const trimmed = text.map((t) => t.trim());
    if (trimmed.every((t) => t === '')) { if (values != null) onCommit(null); return; }
    const nums = trimmed.map((t) => (t === '' ? 0 : Number(t)));
    if (nums.some((v) => !Number.isFinite(v))) { setText(display); return; }
    if (values && nums.every((v, i) => Math.abs(v - values[i]) < 1e-6)) { setText(display); return; }
    onCommit(nums);
  };
  return (
    <div className="row mrow">
      <label>{label}</label>
      {['X', 'Y', 'Z'].map((k, i) => (
        <div className="field num-field" key={k}>
          <span className="k">{k}</span>
          <input type="number" step={step} placeholder={placeholders[i]} value={text[i] ?? ''}
            onChange={(e) => { const v = e.target.value; setText((t) => t.map((x, j) => (j === i ? v : x))); }}
            onBlur={commit}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              if (e.key === 'Escape') { setText(display); (e.target as HTMLInputElement).blur(); }
            }} />
        </div>
      ))}
    </div>
  );
}

function PointRow({ index, values, onChange, onRemove }: { index: number; values: number[]; onChange: (value: number[]) => void; onRemove: () => void }) {
  const display = values.map((v) => fmt(v));
  const key = values.map((v) => r(v, 4)).join(',');
  const [text, setText] = useState<string[]>(display);
  useEffect(() => { setText(values.map(fmt)); }, [key]);
  const commit = () => {
    const nums = text.map((t) => Number(t));
    if (nums.some((v) => !Number.isFinite(v))) { setText(display); return; }
    if (nums.every((v, i) => Math.abs(v - values[i]) < 1e-6)) { setText(display); return; }
    onChange(nums);
  };
  return (
    <div className="row mrow">
      <label>P{index + 1}</label>
      {['X', 'Y', 'Z'].map((k, i) => (
        <div className="field num-field" key={k}>
          <span className="k">{k}</span>
          <input type="number" step={0.1} value={text[i] ?? ''}
            onChange={(e) => { const v = e.target.value; setText((t) => t.map((x, j) => (j === i ? v : x))); }}
            onBlur={commit}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              if (e.key === 'Escape') { setText(display); (e.target as HTMLInputElement).blur(); }
            }} />
        </div>
      ))}
      <button className="ib xs" title="Remove point" aria-label={`Remove point ${index + 1}`} onClick={onRemove}><I.close size={12} /></button>
    </div>
  );
}

function ModelRefSelect({ value, scenePath, assets, onSelect }: { value: string; scenePath: string | null; assets: string[]; onSelect: (assetPath: string) => void }) {
  const map = useMemo(() => {
    const out = new Map<string, string>();
    if (!scenePath) return out;
    for (const asset of assets) {
      const resolved = S3.sceneRefForPath(scenePath, asset);
      if (resolved.ok) out.set(resolved.path as string, asset);
    }
    return out;
  }, [assets, scenePath]);
  const refs = useMemo(() => [...map.keys()].sort(), [map]);
  const hasCurrent = !!value && map.has(value);
  return (
    <div className="field">
      <select value={value || ''} onChange={(e) => {
        const next = e.target.value;
        const asset = map.get(next);
        if (asset) onSelect(asset);
      }} aria-label="Model asset">
        {value && !hasCurrent && <option value={value}>{value}</option>}
        {refs.map((ref) => <option key={ref} value={ref}>{ref}</option>)}
        {!value && !refs.length && <option value="" disabled>No models beside this scene</option>}
      </select>
    </div>
  );
}

function defaultConvexPoints(scene: SceneState, inst: any): number[][] {
  const ref = S3.normalizeRef(inst.model);
  const model = ref.ok ? scene.models?.[ref.path] : null;
  const b = model?.bounds;
  if (b && Array.isArray(b.min) && Array.isArray(b.max) && [...b.min, ...b.max].every((v) => typeof v === 'number' && Number.isFinite(v))) {
    const points: number[][] = [];
    for (const x of [b.min[0], b.max[0]]) for (const y of [b.min[1], b.max[1]]) for (const z of [b.min[2], b.max[2]]) points.push([x, y, z]);
    return points.map((p) => p.map((v) => Number(v.toFixed(3))));
  }
  return [[-0.5, 0, -0.5], [0.5, 0, -0.5], [0, 1, -0.5], [0, 0.5, 0.5]];
}

function SceneInstanceSection({ inst, index, assets, path, issuesFor }: { inst: any; index: number; assets: string[]; path: string | null; issuesFor: (prefix: string) => SceneIssueLine[] }) {
  const visible = inst.visible !== false;
  const own = issuesFor(`instances[${index}]`).filter((e) => !(e.path || '').startsWith(`instances[${index}].transform`));
  return (
    <div className="section">
      <div className="section-t">Instance<span className="grow" /><span className="faint mono">{inst.id}</span></div>
      <NameRow key={inst.id + ':' + (inst.name || '')} value={inst.name ?? inst.id} onCommit={(name) => sceneUpdateInstance(index, { name })} />
      <div className="row">
        <label>Model</label>
        <ModelRefSelect value={String(inst.model ?? '')} scenePath={path} assets={assets} onSelect={(asset) => { void sceneReplaceModel(asset); }} />
      </div>
      <div className="row">
        <label style={{ flex: 1, width: 'auto' }}>Visible</label>
        <button type="button" className={'toggle ' + (visible ? 'on' : '')} aria-pressed={visible} aria-label="Visible" title="Show in the viewport" onClick={() => sceneUpdateInstance(index, { visible: !visible })} />
      </div>
      <IssueList issues={own} />
    </div>
  );
}

function SceneTransformSection({ inst, index, issues }: { inst: any; index: number; issues: SceneIssueLine[] }) {
  const t = inst.transform && typeof inst.transform === 'object' ? inst.transform : { p: [0, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] };
  const eulerDeg = (GL.quatToEuler(t.r) as number[]).map((v) => (v * 180) / Math.PI);
  return (
    <div className="section">
      <div className="section-t">Transform<span className="grow" /><span className="faint mono">instance {index}</span></div>
      <Vec3Row label="Position" values={t.p} onCommit={(v) => sceneUpdateInstance(index, { transform: { p: v } })} />
      <Vec3Row label="Rotation" values={eulerDeg} step={5} onCommit={(deg) => sceneUpdateInstance(index, { transform: { r: GL.eulerToQuat(deg.map((d: number) => (d * Math.PI) / 180)) } })} />
      <Vec3Row label="Scale" values={t.s} step={0.1} onCommit={(v) => sceneUpdateInstance(index, { transform: { s: v } })} />
      <p className="faint vnote">Rotation is in degrees (X, Y, Z order; stored as a quaternion).</p>
      <IssueList issues={issues} />
    </div>
  );
}

function SceneCollisionSection({ scene, inst, index, issuesFor }: { scene: SceneState; inst: any; index: number; issuesFor: (prefix: string) => SceneIssueLine[] }) {
  const collision = (scene.doc.collision || []) as any[];
  const colliders = collision.map((def, ci) => ({ def, ci })).filter(({ def }) => def && def.instance === inst.id);
  return (
    <div className="section">
      <div className="section-t">Collision<span className="grow" /><span className="faint mono">{colliders.length}</span></div>
      <div className="row">
        <label>Add</label>
        <div className="seg" role="group" aria-label="Add collision shape">
          {COLLISION_SHAPES.map((shape) => (
            <button key={shape} onClick={() => sceneAddCollider(shape, index)}>{shape[0].toUpperCase() + shape.slice(1)}</button>
          ))}
        </div>
      </div>
      {!colliders.length && <p className="faint vnote">No collision shapes for this instance.</p>}
      {colliders.map(({ def, ci }) => (
        <div key={def.id}>
          <div className="section-t">
            <span className="faint mono">{def.id}</span><span className="grow" />
            <button className="ib xs" title="Remove collider" aria-label="Remove collider" onClick={() => sceneRemoveCollider(def.id)}><I.trash size={12} /></button>
          </div>
          <div className="row">
            <label>Shape</label>
            <div className="field">
              <select value={def.type} onChange={(e) => sceneUpdateCollider(def.id, { type: e.target.value })} aria-label="Collision shape">
                {COLLISION_SHAPES.map((shape) => <option key={shape} value={shape}>{shape[0].toUpperCase() + shape.slice(1)}</option>)}
              </select>
            </div>
          </div>
          {def.type === 'box' && (
            <>
              <OptionalVec3Row label="Size" values={def.size} onCommit={(v) => sceneUpdateCollider(def.id, { size: v })} />
              <OptionalVec3Row label="Center" values={def.center} placeholders={['0', '0', '0']} onCommit={(v) => sceneUpdateCollider(def.id, { center: v })} />
            </>
          )}
          {def.type === 'sphere' && (
            <>
              <div className="row">
                <label>Radius</label>
                <OptionalNumberField value={def.radius} placeholder="auto" step={0.1} onCommit={(v) => sceneUpdateCollider(def.id, { radius: v })} />
              </div>
              <OptionalVec3Row label="Center" values={def.center} placeholders={['0', '0', '0']} onCommit={(v) => sceneUpdateCollider(def.id, { center: v })} />
            </>
          )}
          {def.type === 'convex' && (
            <>
              <OptionalVec3Row label="Center" values={def.center} placeholders={['0', '0', '0']} onCommit={(v) => sceneUpdateCollider(def.id, { center: v })} />
              {!Array.isArray(def.points) ? (
                <div className="row">
                  <label>Points</label>
                  <span className="faint">Auto from mesh</span>
                  <span className="grow" />
                  <button className="btn small" onClick={() => sceneUpdateCollider(def.id, { points: defaultConvexPoints(scene, inst) })}>Set points</button>
                </div>
              ) : (
                <>
                  {def.points.map((p: number[], pi: number) => (
                    <PointRow key={pi} index={pi} values={p}
                      onChange={(v) => sceneUpdateCollider(def.id, { points: def.points.map((q: number[], qi: number) => (qi === pi ? v : q)) })}
                      onRemove={() => {
                        const next = def.points.filter((_: any, qi: number) => qi !== pi);
                        sceneUpdateCollider(def.id, { points: next.length ? next : null });
                      }} />
                  ))}
                  <div className="row">
                    <label>Points</label>
                    <button className="btn small" onClick={() => sceneUpdateCollider(def.id, { points: [...def.points, [0, 0, 0]] })}>Add point</button>
                  </div>
                </>
              )}
            </>
          )}
          <IssueList issues={issuesFor(`collision[${ci}]`)} />
        </div>
      ))}
    </div>
  );
}

function SceneLodRow({ lod, assets, path, issues }: { lod: any; assets: string[]; path: string | null; issues: SceneIssueLine[] }) {
  return (
    <div>
      <div className="section-t">
        <span className="faint mono">{lod.id}</span><span className="grow" />
        <button className="ib xs" title="Remove LOD level" aria-label="Remove LOD level" onClick={() => sceneRemoveLod(lod.id)}><I.trash size={12} /></button>
      </div>
      <div className="row">
        <label>Model</label>
        <ModelRefSelect value={String(lod.model ?? '')} scenePath={path} assets={assets} onSelect={(asset) => { void sceneSetLodModel(lod.id, asset); }} />
      </div>
      <div className="row">
        <label>Up to</label>
        <OptionalNumberField value={lod.maxDistance} placeholder="no limit" step={1} onCommit={(v) => sceneUpdateLod(lod.id, { maxDistance: v })} />
        <span className="faint">m</span>
      </div>
      <IssueList issues={issues} />
    </div>
  );
}

function SceneLodSection({ scene, inst, index, assets, path, issuesFor }: { scene: SceneState; inst: any; index: number; assets: string[]; path: string | null; issuesFor: (prefix: string) => SceneIssueLine[] }) {
  const lods = ((scene.doc.lods || []) as any[]).map((lod, li) => ({ lod, li }));
  const mine = lods.filter(({ lod }) => lod && lod.instance === inst.id);
  const defaults = lods.filter(({ lod }) => lod && lod.instance == null);
  return (
    <div className="section">
      <div className="section-t">LOD levels<span className="grow" /><span className="faint mono">{mine.length}</span></div>
      <div className="row">
        <label>Add</label>
        <button className="btn small" onClick={() => sceneAddLod(index)} title="Add a LOD level starting from this instance's model">Add level</button>
      </div>
      {!mine.length && <p className="faint vnote">No LOD levels for this instance.</p>}
      {mine.map(({ lod, li }) => (
        <SceneLodRow key={lod.id} lod={lod} assets={assets} path={path} issues={issuesFor(`lods[${li}]`)} />
      ))}
      {defaults.length > 0 && (
        <>
          <div className="section-t">Default group</div>
          {defaults.map(({ lod, li }) => (
            <SceneLodRow key={lod.id} lod={lod} assets={assets} path={path} issues={issuesFor(`lods[${li}]`)} />
          ))}
        </>
      )}
    </div>
  );
}

function SceneInspector() {
  const scene = useM((s) => s.scene);
  const sel = useM((s) => s.sel);
  const past = useM((s) => s.past.length), future = useM((s) => s.future.length);
  const path = useM((s) => s.path);
  const tree = useStore((s) => s.tree);
  const assets = useMemo(() => flatten(tree).filter((n) => n.type === 'file' && modelFormat(n.path) !== null).map((n) => n.path), [tree]);
  if (!scene) return null;
  const summary = scene.summary;
  const doc = scene.doc;
  const instances = (doc.instances || []) as any[];
  const validSel = sel.filter((i) => Number.isInteger(i) && i >= 0 && i < instances.length);
  const oneIndex = validSel.length === 1 ? validSel[0] : -1;
  const one = oneIndex >= 0 ? instances[oneIndex] : null;
  const allIssues: SceneIssueLine[] = [
    ...(summary.errors || []).map((e) => ({ ...e, level: 'error' as const })),
    ...(summary.warnings || []).map((w) => ({ ...w, level: 'warn' as const })),
  ];
  const issuesFor = (prefix: string) => allIssues.filter((e) => e.path === prefix || (e.path || '').startsWith(prefix + '.'));
  const addMenu = (e: React.MouseEvent) => {
    const valid: { asset: string; ref: string }[] = [];
    if (path) {
      for (const asset of assets) {
        const resolved = S3.sceneRefForPath(path, asset);
        if (resolved.ok) valid.push({ asset, ref: resolved.path as string });
      }
    }
    valid.sort((a, b) => a.ref.localeCompare(b.ref));
    if (!valid.length) { openMenu(e, [{ label: 'No project models beside this scene', disabled: true }]); return; }
    openMenu(e, valid.map(({ asset, ref }) => ({ label: ref, onClick: () => { void sceneAddModel(asset); } })));
  };
  const b = summary.bounds;
  const c = summary.counts;
  return (
    <div className="side mside">
      <div className="card layers-card">
        <div className="card-h">Instances<span className="grow" />
          <button className="ib xs" title="Add model" aria-label="Add model" onClick={addMenu}><I.plusCircle size={14} /></button>
          <button className="ib xs" title="Duplicate selected instance (⌘D)" aria-label="Duplicate selected instance" disabled={!validSel.length} onClick={() => sceneDuplicateSelection()}><I.duplicate size={14} /></button>
          <button className="ib xs" title="Delete selected instance (Delete)" aria-label="Delete selected instance" disabled={!validSel.length} onClick={() => sceneRemoveSelection()}><I.trash size={14} /></button>
          <button className="ib xs" title="Undo (⌘Z)" disabled={!past} onClick={() => modelUndo()}><I.undo size={14} /></button>
          <button className="ib xs" title="Redo (⇧⌘Z)" disabled={!future} onClick={() => modelRedo()}><I.redo size={14} /></button>
        </div>
        <div className="layer-list">
          {instances.map((inst, i) => {
            const visible = inst.visible !== false;
            const info = summary.instances?.[i];
            return (
              <div key={String(inst.id ?? i) + ':' + i} className={'layer-row mrow ' + (validSel.includes(i) ? 'sel' : '')}
                role="button" tabIndex={0} aria-pressed={validSel.includes(i)}
                onClick={(e) => mset({ sel: e.shiftKey ? (validSel.includes(i) ? validSel.filter((x) => x !== i) : [...validSel, i]) : [i] })}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
                  e.preventDefault();
                  mset({ sel: e.shiftKey ? (validSel.includes(i) ? validSel.filter((x) => x !== i) : [...validSel, i]) : [i] });
                }}
                title={String(inst.model ?? '')}>
                <span className="vicon">{visible ? <I.cube size={14} /> : <span className="dot" style={{ background: 'var(--faint)' }} />}</span>
                <span className="lname" style={visible ? undefined : { opacity: 0.55 }}>{inst.name || inst.id}</span>
                {!visible && <span className="vtag">hidden</span>}
                {info?.lodId && <span className="vtag">{info.lodId}</span>}
                <button className="ib xs" title={visible ? 'Hide instance' : 'Show instance'} aria-label={visible ? 'Hide instance' : 'Show instance'}
                  onClick={(e) => { e.stopPropagation(); sceneUpdateInstance(i, { visible: !visible }); }}>{visible ? <I.eye size={12} /> : <I.eyeOff size={12} />}</button>
              </div>
            );
          })}
          {!instances.length && <div className="faint" style={{ padding: '8px 12px' }}>No instances. Add a model to start.</div>}
        </div>
      </div>
      <div className="card grow">
        <div className="card-h">{one ? (one.name || one.id) : validSel.length > 1 ? `${validSel.length} selected` : (summary.name || 'Scene')}<span className="grow" /><span className="faint mono">{summary.units}</span></div>
        <div className="scroll">
          {one && (
            <>
              <SceneInstanceSection inst={one} index={oneIndex} assets={assets} path={path} issuesFor={issuesFor} />
              <SceneTransformSection inst={one} index={oneIndex} issues={issuesFor(`instances[${oneIndex}].transform`)} />
              <SceneCollisionSection scene={scene} inst={one} index={oneIndex} issuesFor={issuesFor} />
              <SceneLodSection scene={scene} inst={one} index={oneIndex} assets={assets} path={path} issuesFor={issuesFor} />
            </>
          )}
          {!one && validSel.length > 1 && (
            <div className="section">
              <div className="section-t">Selection<span className="grow" /><span className="faint mono">{validSel.length}</span></div>
              <p className="faint vnote">Use the move, rotate and scale tools in the toolbar to transform the selected instances together.</p>
              <div className="row">
                <label>Actions</label>
                <button className="btn small" onClick={() => sceneDuplicateSelection()}>Duplicate</button>
                <button className="btn small" onClick={() => sceneRemoveSelection()}>Delete</button>
              </div>
            </div>
          )}
          {!one && validSel.length === 0 && (
            <div className="section">
              <div className="section-t">Scene</div>
              <p className="faint vnote">Select an instance to edit its transform, collision shapes and LOD levels. Model references are relative to the scene folder.</p>
            </div>
          )}
          <div className="section">
            <div className="section-t">Scene<span className="grow" /><span className="faint mono">{summary.units}</span></div>
            <div className="row"><label>Instances</label><span className="mono">{c.instances}</span><span className="faint">·</span><span className="faint">{c.visible} visible</span>{c.hidden > 0 && <><span className="faint">·</span><span className="faint">{c.hidden} hidden</span></>}</div>
            <div className="row"><label>Triangles</label><span className="mono">{c.triangles.toLocaleString()}</span></div>
            <div className="row"><label>Size</label><span className="mono">{b ? fmtVec(b.size) : '—'}</span></div>
            <div className="row"><label>Bounds</label><span className="mono">{b ? `(${fmtVec(b.min, 2)}) → (${fmtVec(b.max, 2)})` : '—'}</span></div>
            <div className="row"><label>Collision</label><span className="mono">{c.collision}</span></div>
            <div className="row"><label>LODs</label><span className="mono">{c.lods}</span>{c.lodGroups > 0 && <><span className="faint">·</span><span className="faint">{c.lodGroups} group{c.lodGroups === 1 ? '' : 's'}</span></>}</div>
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

export interface JointTreeRow { id: string; joint: any; depth: number }

/** Flatten the joint hierarchy into pre-order rows with depth for the inspector tree. */
export function buildJointTree(rig: any): JointTreeRow[] {
  const joints = Array.isArray(rig?.skeleton?.joints) ? rig.skeleton.joints as any[] : [];
  const ids = new Set(joints.map((j) => j?.id).filter((id) => typeof id === 'string'));
  const byParent = new Map<string | null, any[]>();
  for (const j of joints) {
    if (!j || typeof j.id !== 'string') continue;
    const parent = typeof j.parent === 'string' && ids.has(j.parent) && j.parent !== j.id ? j.parent : null;
    const list = byParent.get(parent) || [];
    list.push(j);
    byParent.set(parent, list);
  }
  const rows: JointTreeRow[] = [];
  const seen = new Set<string>();
  const visit = (joint: any, depth: number) => {
    if (!joint || seen.has(joint.id)) return;
    seen.add(joint.id);
    rows.push({ id: joint.id, joint, depth });
    for (const child of byParent.get(joint.id) || []) visit(child, depth + 1);
  };
  for (const root of byParent.get(null) || []) visit(root, 0);
  for (const joint of joints) if (joint && !seen.has(joint.id)) visit(joint, 0);
  return rows;
}

/** Roles assigned to each joint id (array-valued limb roles expand to every joint). */
export function jointRoleMap(rig: any): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const roles = rig?.skeleton?.roles || {};
  for (const [role, value] of Object.entries(roles)) {
    if (role === 'ground' || role === 'facing') continue;
    const list = typeof value === 'string' ? [value] : Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
    for (const id of list) {
      if (!id) continue;
      (out[id] ||= []).push(role);
    }
  }
  return out;
}

const COMMON_ROLES = ['root', 'hips', 'spine', 'neck', 'head', 'arm_l', 'arm_r', 'leg_l', 'leg_r'];
const JOINT_CHANNELS: string[] = Array.isArray(R3.JOINT_CHANNELS) ? R3.JOINT_CHANNELS : ['rx', 'ry', 'rz', 'tx', 'ty', 'tz', 'sx', 'sy', 'sz'];
const CONSTRAINT_TYPES = ['aim', 'limit', 'copy', 'transform'];
const RIG_TABS: { id: 'joints' | 'skin' | 'ik' | 'constraints'; label: string }[] = [
  { id: 'joints', label: 'Joints' },
  { id: 'skin', label: 'Skin' },
  { id: 'ik', label: 'IK' },
  { id: 'constraints', label: 'Constraints' },
];

const formatRigValue = (v: any): string => (Array.isArray(v) ? v.map((x) => String(x)).join(', ') : v == null ? '' : String(v));

function uniqueRigId(prefix: string, ids: string[]): string {
  const taken = new Set(ids);
  let n = 1;
  while (taken.has(`${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}

interface IKDraft {
  index: number | null;
  id: string;
  joints: string;
  target: string;
  tip: string;
  bend: string;
  mix: string;
}

interface ConstraintDraft {
  index: number | null;
  type: string;
  joint: string;
  channel: string;
  min: string;
  max: string;
  target: string;
  source: string;
  from: string;
  to: string;
  factor: string;
  offset: string;
  rotation: boolean;
  position: boolean;
  mix: string;
}

function RigErrorBanner({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <div className="vreport" role="alert" style={{ padding: '0 12px 8px' }}>
      <div className="w error" style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
        <span style={{ flex: 1 }}>{error}</span>
        <button className="ib xs" title="Dismiss" aria-label="Dismiss rig error" onClick={() => clearRigError()}><I.close size={12} /></button>
      </div>
    </div>
  );
}

function RigAuthoringCard({ rig, model, selJoint }: { rig: any; model: MeshModel; selJoint: string | null }) {
  const rigError = useM((s) => s.rigError);
  const sel = useM((s) => s.sel);
  const joints = (rig?.skeleton?.joints || []) as any[];
  const rows = useMemo(() => buildJointTree(rig), [rig]);
  const roleMap = useMemo(() => jointRoleMap(rig), [rig]);
  const validation = useMemo(() => {
    if (!rig) return null;
    try { return R3.validateRig3d(rig, { model }); }
    catch (e) { return { ok: false, errors: [{ code: 'bad-rig', message: String((e as Error)?.message || e) }], warnings: [] as any[] }; }
  }, [rig, model]);

  const [addOpen, setAddOpen] = useState(false);
  const [newJoint, setNewJoint] = useState({ id: '', name: '', parent: '', role: '' });
  const [meshPick, setMeshPick] = useState('');
  const [ikDraft, setIkDraft] = useState<IKDraft | null>(null);
  const [constraintDraft, setConstraintDraft] = useState<ConstraintDraft | null>(null);
  const [tab, setTab] = useState<'joints' | 'skin' | 'ik' | 'constraints'>('joints');

  const meshNodes = useMemo(() => (model?.nodes || []).filter((n: any) => n.mesh != null), [model]);
  const chosenMesh = meshPick !== '' && meshNodes.some((n: any) => String(n.index) === meshPick)
    ? Number(meshPick)
    : meshNodes.find((n: any) => sel.includes(n.index))?.index ?? meshNodes[0]?.index ?? null;
  const chosenNode: any = meshNodes.find((n: any) => n.index === chosenMesh) ?? null;
  const bound = chosenNode?.skin != null;
  const iks = (rig?.ik || []) as any[];
  const constraints = (rig?.constraints || []) as any[];

  const openAddJoint = () => {
    setNewJoint((j) => ({ ...j, parent: selJoint || '' }));
    setAddOpen(true);
  };
  const submitJoint = () => {
    const id = rigAddJoint({ id: newJoint.id, name: newJoint.name, parent: newJoint.parent || null, role: newJoint.role || null });
    if (!id) return;
    setAddOpen(false);
    setNewJoint({ id: '', name: '', parent: '', role: '' });
    mset({ showBones: true });
  };
  const runAutoRig = () => {
    if (rigAutoRig({ selectJoint: null })) mset({ showBones: true });
  };
  const bindMesh = (joint?: string | null) => {
    if (chosenMesh == null) return;
    if (rigBindMesh(chosenMesh, joint ? { joint } : {})) mset({ showBones: true });
  };
  const unbindMesh = () => {
    if (chosenMesh != null) rigUnbindMesh(chosenMesh);
  };

  const startNewIK = () => setIkDraft({
    index: null, id: uniqueRigId('ik_', iks.map((x) => String(x.id || ''))), joints: '',
    target: selJoint || '', tip: '', bend: '', mix: '',
  });
  const editIK = (index: number) => {
    const ik = iks[index];
    if (!ik) return;
    setIkDraft({
      index, id: String(ik.id || ''), joints: (ik.joints || ik.bones || []).join(', '),
      target: formatRigValue(ik.target), tip: ik.tip || '',
      bend: formatRigValue(ik.bend ?? ik.pole ?? ''), mix: ik.mix != null ? String(ik.mix) : '',
    });
  };
  const submitIK = () => {
    if (!ikDraft) return;
    const input: RigIKInput = {
      id: ikDraft.id, joints: ikDraft.joints, target: ikDraft.target,
      tip: ikDraft.tip || null, bend: ikDraft.bend || null, mix: ikDraft.mix === '' ? null : ikDraft.mix,
    };
    const editing = ikDraft.index != null ? iks[ikDraft.index]?.id : null;
    const ok = editing != null ? rigUpdateIK(String(editing), input) != null : rigAddIK(input) != null;
    if (ok) setIkDraft(null);
  };

  const newConstraintDraft = (): ConstraintDraft => {
    const joint = selJoint || joints[0]?.id || '';
    return {
      index: null, type: 'limit', joint, channel: 'rx', min: '-45', max: '45',
      target: selJoint || '', source: joint, from: 'rx', to: 'rx', factor: '1', offset: '',
      rotation: true, position: false, mix: '',
    };
  };
  const editConstraint = (index: number) => {
    const c = constraints[index];
    if (!c) return;
    setConstraintDraft({
      index, type: c.type, joint: c.joint ?? c.bone ?? '', channel: c.channel ?? 'rx',
      min: c.min != null ? String(c.min) : '', max: c.max != null ? String(c.max) : '',
      target: formatRigValue(c.target), source: c.source ?? c.target ?? '',
      from: c.from ?? 'rx', to: c.to ?? 'rx',
      factor: c.factor != null ? String(c.factor) : '1', offset: c.offset != null ? formatRigValue(c.offset) : '',
      rotation: c.rotation !== false, position: !!c.position, mix: c.mix != null ? String(c.mix) : '',
    });
  };
  const submitConstraint = () => {
    if (!constraintDraft) return;
    const d = constraintDraft;
    const input: RigConstraintInput = { type: d.type, joint: d.joint };
    if (d.mix !== '') input.mix = d.mix;
    if (d.type === 'limit') { input.channel = d.channel; input.min = d.min; input.max = d.max; }
    else if (d.type === 'aim') { input.target = d.target; if (d.offset !== '') input.offset = d.offset; }
    else if (d.type === 'copy') { input.target = d.target; input.rotation = d.rotation; input.position = d.position; if (d.offset !== '') input.offset = d.offset; }
    else if (d.type === 'transform') {
      input.source = d.source; input.from = d.from; input.to = d.to;
      if (d.factor !== '') input.factor = d.factor;
      if (d.offset !== '') input.offset = d.offset;
    }
    const ok = d.index != null ? rigUpdateConstraint(d.index, input) : rigAddConstraint(input);
    if (ok) setConstraintDraft(null);
  };

  const constraintSummary = (c: any): string => {
    const joint = c.joint ?? c.bone ?? '';
    let text = c.type;
    if (c.type === 'limit') text = `${joint}.${c.channel} ${c.min}..${c.max}`;
    else if (c.type === 'aim') text = `${joint} aims at ${formatRigValue(c.target)}`;
    else if (c.type === 'copy') text = `${joint} copies ${c.target}${c.rotation !== false ? ' rot' : ''}${c.position ? ' pos' : ''}`;
    else if (c.type === 'transform') text = `${joint} ← ${c.source ?? c.target}.${c.from ?? 'rx'} → .${c.to ?? 'rx'}`;
    if (c.mix != null) text += ` · mix ${c.mix}`;
    return text;
  };

  const submitOnEnter = (fn: () => void) => (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); fn(); }
    if (e.key === 'Escape') { e.preventDefault(); setAddOpen(false); setIkDraft(null); setConstraintDraft(null); }
  };

  return (
    <div className="card rig-card">
      <div className="card-h">Rig<span className="grow" /><span className="faint mono">{joints.length} joint{joints.length === 1 ? '' : 's'}</span></div>
      <div className="seg flat rig-tabs" role="tablist" aria-label="Rig sections">
        {RIG_TABS.map((t) => (
          <button key={t.id} type="button" role="tab" id={`rig-tab-${t.id}`} aria-controls={`rig-panel-${t.id}`}
            aria-selected={tab === t.id} className={tab === t.id ? 'on' : ''} onClick={() => setTab(t.id)}>{t.label}</button>
        ))}
      </div>
      <RigErrorBanner error={rigError} />
      <div className="scroll" role="tabpanel" id={`rig-panel-${tab}`} aria-labelledby={`rig-tab-${tab}`}>
        {validation && validation.errors.length > 0 && (
          <div className="section">
            <div className="vreport" role="alert">
              {validation.errors.map((e: any, i: number) => <div key={i} className="w error"><b className="mono">{e.code}</b> {e.message}</div>)}
            </div>
          </div>
        )}
        {tab === 'joints' && (
          <div className="section">
            <div className="row">
              <button className="btn small" disabled={joints.length > 0} onClick={runAutoRig} title={joints.length ? 'Auto-rig needs an empty rig; delete its joints first' : 'Create a biped skeleton from the mesh bounds and bind the mesh'}>Auto-rig biped</button>
              <button className="btn small" onClick={openAddJoint} title="Create a joint with a parent and optional role">+ Joint</button>
            </div>
            {addOpen && (
              <div onKeyDown={submitOnEnter(submitJoint)}>
                <div className="row"><label>ID</label><div className="field"><input value={newJoint.id} placeholder="joint id" autoFocus onChange={(e) => setNewJoint({ ...newJoint, id: e.target.value })} /></div></div>
                <div className="row"><label>Name</label><div className="field"><input value={newJoint.name} placeholder="optional" onChange={(e) => setNewJoint({ ...newJoint, name: e.target.value })} /></div></div>
                <div className="row"><label>Parent</label><div className="field"><select value={newJoint.parent} onChange={(e) => setNewJoint({ ...newJoint, parent: e.target.value })}>
                  <option value="">None</option>
                  {joints.map((j: any) => <option key={j.id} value={j.id}>{j.name || j.id}</option>)}
                </select></div></div>
                <div className="row"><label>Role</label><div className="field"><input list="rig-role-add-options" value={newJoint.role} placeholder="optional" onChange={(e) => setNewJoint({ ...newJoint, role: e.target.value })} /></div></div>
                <datalist id="rig-role-add-options">{COMMON_ROLES.map((r) => <option key={r} value={r} />)}</datalist>
                <div className="row" style={{ justifyContent: 'flex-end' }}>
                  <button className="btn small ghost" onClick={() => setAddOpen(false)}>Cancel</button>
                  <button className="btn small primary" disabled={!newJoint.id.trim()} onClick={submitJoint}>Add joint</button>
                </div>
              </div>
            )}
            <div className="layer-list" role="tree" aria-label="Joint hierarchy">
              {rows.map((row) => (
                <button type="button" key={row.id} className={'layer-row mrow jrow ' + (selJoint === row.id ? 'sel' : '')}
                  style={{ paddingLeft: 10 + row.depth * 14 }}
                  role="treeitem" aria-level={row.depth + 1} aria-selected={selJoint === row.id}
                  onClick={() => selectJoint(selJoint === row.id ? null : row.id)}
                  aria-pressed={selJoint === row.id}
                  title={`joint ${row.id} · node ${row.joint.node}`}>
                  <span className="vicon"><span className="dot" style={{ background: selJoint === row.id ? 'var(--sel-text)' : 'var(--faint)' }} />{row.depth > 0 && <span className="faint" aria-hidden>↳</span>}</span>
                  <span className="lname">{row.joint.name || row.id}</span>
                  {row.joint.control && <span className="vtag">control</span>}
                  {(roleMap[row.id] || []).map((role) => <span key={role} className="vtag">{role}</span>)}
                </button>
              ))}
            </div>
          </div>
        )}
        {tab === 'skin' && (
          <div className="section">
            {meshNodes.length ? (
              <>
                <div className="row">
                  <label>Mesh</label>
                  <div className="field"><select value={chosenMesh == null ? '' : String(chosenMesh)} onChange={(e) => setMeshPick(e.target.value)}>
                    {meshNodes.map((n: any) => <option key={n.index} value={String(n.index)}>{n.name || `node ${n.index}`}</option>)}
                  </select></div>
                </div>
                <div className="row">
                  <label>Status</label>
                  <span className="faint">{bound ? 'Bound' : 'Not bound'}</span>
                </div>
                <div className="row">
                  <button className="btn small" disabled={chosenMesh == null || !joints.length} onClick={() => bindMesh()} title={joints.length ? 'Bind this mesh node to every skeleton joint with automatic weights' : 'Add joints before binding'}>{bound ? 'Rebind mesh' : 'Bind mesh'}</button>
                  {selJoint && <button className="btn small" disabled={chosenMesh == null} onClick={() => bindMesh(selJoint)} title={`Bind this mesh rigidly to joint ${selJoint}`}>Bind to joint</button>}
                  {bound && <button className="btn small ghost" disabled={chosenMesh == null} onClick={unbindMesh} title="Remove the skin binding from this mesh node">Unbind</button>}
                </div>
              </>
            ) : <p className="faint vnote">This model has no mesh nodes.</p>}
          </div>
        )}
        {tab === 'ik' && (
          <div className="section">
            {iks.map((ik, i) => (
              <div key={ik.id || i} className="row">
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{ik.id}</div>
                  <div className="faint" style={{ fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{(ik.joints || ik.bones || []).join(' → ')} → {formatRigValue(ik.target)}</div>
                </div>
                <button className="ib xs" title="Edit IK chain" aria-label={`Edit IK ${ik.id}`} onClick={() => editIK(i)}><I.pencil size={12} /></button>
                <button className="ib xs" title="Delete IK chain" aria-label={`Delete IK ${ik.id}`} onClick={() => rigDeleteIK(String(ik.id))}><I.trash size={12} /></button>
              </div>
            ))}
            {ikDraft && (
              <div onKeyDown={submitOnEnter(submitIK)}>
                <div className="row"><label>ID</label><div className="field"><input value={ikDraft.id} disabled={ikDraft.index != null} onChange={(e) => setIkDraft({ ...ikDraft, id: e.target.value })} /></div></div>
                <div className="row"><label>Joints</label><div className="field"><input value={ikDraft.joints} placeholder="root to tip" onChange={(e) => setIkDraft({ ...ikDraft, joints: e.target.value })} /></div></div>
                <div className="row"><label>Target</label><div className="field"><input value={ikDraft.target} placeholder="joint or x, y, z" onChange={(e) => setIkDraft({ ...ikDraft, target: e.target.value })} /></div></div>
                <div className="row"><label>Tip</label><div className="field"><input value={ikDraft.tip} placeholder="optional joint" onChange={(e) => setIkDraft({ ...ikDraft, tip: e.target.value })} /></div></div>
                <div className="row"><label>Bend</label><div className="field"><input value={ikDraft.bend} placeholder="direction or joint" onChange={(e) => setIkDraft({ ...ikDraft, bend: e.target.value })} /></div></div>
                <div className="row"><label>Mix</label><div className="field"><input type="number" step={0.1} min={0} max={1} value={ikDraft.mix} placeholder="1" onChange={(e) => setIkDraft({ ...ikDraft, mix: e.target.value })} /></div></div>
                <div className="row" style={{ justifyContent: 'flex-end' }}>
                  <button className="btn small ghost" onClick={() => setIkDraft(null)}>Cancel</button>
                  <button className="btn small primary" onClick={submitIK}>{ikDraft.index != null ? 'Update IK' : 'Add IK'}</button>
                </div>
              </div>
            )}
            <div className="row" style={{ marginTop: iks.length ? 8 : 0 }}>
              <button className="btn small" disabled={!joints.length} onClick={startNewIK} title={joints.length ? 'Add an IK chain' : 'Add joints before adding IK'}>+ IK chain</button>
            </div>
          </div>
        )}
        {tab === 'constraints' && (
          <div className="section">
            {constraints.map((c, i) => (
              <div key={i} className="row">
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.type}</div>
                  <div className="faint" style={{ fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{constraintSummary(c)}</div>
                </div>
                <button className="ib xs" title="Edit constraint" aria-label={`Edit ${c.type} constraint`} onClick={() => editConstraint(i)}><I.pencil size={12} /></button>
                <button className="ib xs" title="Delete constraint" aria-label={`Delete ${c.type} constraint`} onClick={() => rigDeleteConstraint(i)}><I.trash size={12} /></button>
              </div>
            ))}
            {constraintDraft && (
              <div onKeyDown={submitOnEnter(submitConstraint)}>
                <div className="row"><label>Type</label><div className="field"><select value={constraintDraft.type} onChange={(e) => setConstraintDraft({ ...constraintDraft, type: e.target.value })}>
                  {CONSTRAINT_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                </select></div></div>
                <div className="row"><label>Joint</label><div className="field"><select value={constraintDraft.joint} onChange={(e) => setConstraintDraft({ ...constraintDraft, joint: e.target.value })}>
                  {joints.map((j: any) => <option key={j.id} value={j.id}>{j.name || j.id}</option>)}
                </select></div></div>
                {constraintDraft.type === 'limit' && (
                  <>
                    <div className="row"><label>Channel</label><div className="field"><select value={constraintDraft.channel} onChange={(e) => setConstraintDraft({ ...constraintDraft, channel: e.target.value })}>
                      {JOINT_CHANNELS.map((ch) => <option key={ch} value={ch}>{ch}</option>)}
                    </select></div></div>
                    <div className="row"><label>Min</label><div className="field"><input type="number" value={constraintDraft.min} onChange={(e) => setConstraintDraft({ ...constraintDraft, min: e.target.value })} /></div></div>
                    <div className="row"><label>Max</label><div className="field"><input type="number" value={constraintDraft.max} onChange={(e) => setConstraintDraft({ ...constraintDraft, max: e.target.value })} /></div></div>
                  </>
                )}
                {constraintDraft.type === 'aim' && (
                  <>
                    <div className="row"><label>Target</label><div className="field"><input value={constraintDraft.target} placeholder="joint or x, y, z" onChange={(e) => setConstraintDraft({ ...constraintDraft, target: e.target.value })} /></div></div>
                    <div className="row"><label>Offset</label><div className="field"><input value={constraintDraft.offset} placeholder="optional degrees" onChange={(e) => setConstraintDraft({ ...constraintDraft, offset: e.target.value })} /></div></div>
                  </>
                )}
                {constraintDraft.type === 'copy' && (
                  <>
                    <div className="row"><label>Target</label><div className="field"><input value={constraintDraft.target} placeholder="joint id" onChange={(e) => setConstraintDraft({ ...constraintDraft, target: e.target.value })} /></div></div>
                    <div className="row">
                      <label>Copy</label>
                      <button type="button" className={'toggle ' + (constraintDraft.rotation ? 'on' : '')} aria-pressed={constraintDraft.rotation} aria-label="Copy rotation" title="Copy rotation" onClick={() => setConstraintDraft({ ...constraintDraft, rotation: !constraintDraft.rotation })} />
                      <span className="faint">Rotation</span>
                      <button type="button" className={'toggle ' + (constraintDraft.position ? 'on' : '')} aria-pressed={constraintDraft.position} aria-label="Copy position" title="Copy position" onClick={() => setConstraintDraft({ ...constraintDraft, position: !constraintDraft.position })} />
                      <span className="faint">Position</span>
                    </div>
                    <div className="row"><label>Offset</label><div className="field"><input value={constraintDraft.offset} placeholder="optional degrees" onChange={(e) => setConstraintDraft({ ...constraintDraft, offset: e.target.value })} /></div></div>
                  </>
                )}
                {constraintDraft.type === 'transform' && (
                  <>
                    <div className="row"><label>Source</label><div className="field"><select value={constraintDraft.source} onChange={(e) => setConstraintDraft({ ...constraintDraft, source: e.target.value })}>
                      {joints.map((j: any) => <option key={j.id} value={j.id}>{j.name || j.id}</option>)}
                    </select></div></div>
                    <div className="row"><label>From</label><div className="field"><select value={constraintDraft.from} onChange={(e) => setConstraintDraft({ ...constraintDraft, from: e.target.value })}>
                      {JOINT_CHANNELS.map((ch) => <option key={ch} value={ch}>{ch}</option>)}
                    </select></div></div>
                    <div className="row"><label>To</label><div className="field"><select value={constraintDraft.to} onChange={(e) => setConstraintDraft({ ...constraintDraft, to: e.target.value })}>
                      {JOINT_CHANNELS.map((ch) => <option key={ch} value={ch}>{ch}</option>)}
                    </select></div></div>
                    <div className="row"><label>Factor</label><div className="field"><input type="number" step={0.1} value={constraintDraft.factor} onChange={(e) => setConstraintDraft({ ...constraintDraft, factor: e.target.value })} /></div></div>
                    <div className="row"><label>Offset</label><div className="field"><input type="number" step={0.1} value={constraintDraft.offset} onChange={(e) => setConstraintDraft({ ...constraintDraft, offset: e.target.value })} /></div></div>
                  </>
                )}
                <div className="row"><label>Mix</label><div className="field"><input type="number" step={0.1} min={0} max={1} value={constraintDraft.mix} placeholder="1" onChange={(e) => setConstraintDraft({ ...constraintDraft, mix: e.target.value })} /></div></div>
                <div className="row" style={{ justifyContent: 'flex-end' }}>
                  <button className="btn small ghost" onClick={() => setConstraintDraft(null)}>Cancel</button>
                  <button className="btn small primary" onClick={submitConstraint}>{constraintDraft.index != null ? 'Update constraint' : 'Add constraint'}</button>
                </div>
              </div>
            )}
            <div className="row" style={{ marginTop: constraints.length ? 8 : 0 }}>
              <button className="btn small" disabled={!joints.length} onClick={() => setConstraintDraft(newConstraintDraft())} title={joints.length ? 'Add a constraint' : 'Add joints before adding constraints'}>+ Constraint</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function JointEditSection({ jointId, rig }: { jointId: string; rig: any }) {
  const joints = (rig?.skeleton?.joints || []) as any[];
  const joint = joints.find((j: any) => j.id === jointId);
  const [role, setRole] = useState('');
  if (!joint) return null;
  const roles = jointRoleMap(rig)[jointId] || [];
  const assign = () => {
    const name = role.trim();
    if (!name) return;
    if (rigAssignRole(name, jointId)) setRole('');
  };
  return (
    <div className="section">
      <div className="section-t">Joint<span className="grow" /><span className="faint mono">{jointId}</span></div>
      <NameRow value={joint.name || ''} placeholder="Display name" onCommit={(name) => rigRenameJoint(jointId, name)} />
      <div className="row">
        <label>Parent</label>
        <div className="field"><select value={joint.parent || ''} onChange={(e) => rigUpdateJoint(jointId, { parent: e.target.value || null })}>
          <option value="">None</option>
          {joints.filter((j: any) => j.id !== jointId).map((j: any) => <option key={j.id} value={j.id}>{j.name || j.id}</option>)}
        </select></div>
      </div>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <label>Roles</label>
        {!roles.length && <span className="faint">None</span>}
        {roles.map((r) => (
          <span key={r} className="vtag" style={{ display: 'inline-flex', alignItems: 'center', gap: 3, marginLeft: 0 }}>{r}
            <button className="ib xs" style={{ width: 14, height: 14 }} title={`Remove role ${r}`} aria-label={`Remove role ${r}`} onClick={() => rigRemoveRole(r, jointId)}><I.close size={10} /></button>
          </span>
        ))}
      </div>
      <div className="row">
        <label>Role</label>
        <div className="field"><input list="rig-role-edit-options" value={role} placeholder="add a role" onChange={(e) => setRole(e.target.value)}
          onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); assign(); } if (e.key === 'Escape') setRole(''); }} /></div>
        <button className="btn small" disabled={!role.trim()} onClick={assign}>Assign</button>
      </div>
      <datalist id="rig-role-edit-options">{COMMON_ROLES.map((r) => <option key={r} value={r} />)}</datalist>
      <div className="row" style={{ marginTop: 8 }}>
        <button className="btn small danger" onClick={() => rigDeleteJoint(jointId)} title="Delete this joint when no child joint, IK, constraint, skin or clip uses it">Delete joint</button>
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
