// In-app 3D generation: text or a project reference image becomes a GLB through the configured
// model provider. Progress travels on the `gen` websocket events, and keys stay in provider settings.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { showDialog } from '../components/Menu';
import { I } from '../components/Icons';
import { api, onEvent, type ModelProviderInfo } from '../lib/api';
import { refreshTree, openGeneratedModel, toggleBottom, toast, useStore } from '../store';
import { modelProvidersDialog } from '../components/Generate';
import {
  buildModelRequest, canSubmitModelGen, defaultModelForProvider, defaultModelProviderId, initialModelGenJob,
  isModelRefImage, modelGenErrors, modelGenWarnings, modelProviderById, modelProviderReady,
  modelReferenceAssets, normalizeFaceLimit, runModelGeneration, type ModelGenJobState,
} from './generate';

export interface GenerateModelDialogOpts {
  /** Reference image path to prefill when opened from an image asset. */
  ref?: string;
}

export function generateModelDialog(opts: GenerateModelDialogOpts = {}) {
  return showDialog((close) => <GenerateModelDialog initialRef={opts.ref || ''} close={close} />);
}

export function GenerateModelDialog({ initialRef = '', close }: { initialRef?: string; close: () => void }) {
  const tree = useStore((s) => s.tree);
  const [info, setInfo] = useState<ModelProviderInfo | null>(null);
  const [loadError, setLoadError] = useState('');
  const [prompt, setPrompt] = useState('');
  const [refPath, setRefPath] = useState(initialRef && isModelRefImage(initialRef) ? initialRef : '');
  const [providerId, setProviderId] = useState('');
  const [model, setModel] = useState('');
  const [texture, setTexture] = useState(true);
  const [pbr, setPbr] = useState(true);
  const [faceLimit, setFaceLimit] = useState('');
  const [formError, setFormError] = useState('');
  const jobRef = useRef<ModelGenJobState>(initialModelGenJob());
  const [job, setJob] = useState<ModelGenJobState>(jobRef.current);
  const busy = !canSubmitModelGen(job);

  const updateJob = (next: ModelGenJobState) => { jobRef.current = next; setJob(next); };

  useEffect(() => {
    let on = true;
    refreshTree().catch(() => {});
    api.modelProviders().then((loaded) => {
      if (!on) return;
      setInfo(loaded);
      const id = defaultModelProviderId(loaded);
      setProviderId(id);
      setModel(defaultModelForProvider(loaded, id));
    }).catch((e) => { if (on) setLoadError((e as Error).message || String(e)); });
    return () => { on = false; };
  }, []);

  const refAssets = useMemo(() => modelReferenceAssets(tree), [tree]);
  const provider = modelProviderById(info, providerId);
  const configured = modelProviderReady(info, providerId);
  const requestCheck = useMemo(
    () => buildModelRequest({ prompt, ref: refPath, provider: providerId, model, texture, pbr, faceLimit }),
    [prompt, refPath, providerId, model, texture, pbr, faceLimit],
  );
  const faceCheck = useMemo(() => normalizeFaceLimit(faceLimit), [faceLimit]);

  const chooseProvider = (id: string) => {
    setProviderId(id);
    setModel(defaultModelForProvider(info, id));
  };

  const openSettings = () => {
    close();
    void modelProvidersDialog();
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError('');
    if (!canSubmitModelGen(jobRef.current)) return;
    if (loadError) { setFormError(loadError); return; }
    if (!configured) {
      setFormError(provider ? `Add a ${provider.name} API key in 3D provider settings first.` : 'Connect a 3D model provider in 3D provider settings first.');
      return;
    }
    if (!requestCheck.ok || !requestCheck.body) {
      setFormError(requestCheck.errors.join('. '));
      return;
    }
    const body = requestCheck.body;
    const final = await runModelGeneration(body, {
      generate: (payload) => api.generateModel(payload),
      subscribe: (handler) => onEvent(handler),
      onState: updateJob,
      initialState: jobRef.current,
    });
    if (final.phase === 'done' && final.result?.path) {
      try { await refreshTree(); } catch (err) { toast('Could not refresh assets: ' + (err as Error).message); }
    }
  };

  const openResult = async (path: string) => {
    close();
    try { await openGeneratedModel(path); } catch (e) { toast('Could not open the model: ' + (e as Error).message); }
  };

  const showInAssets = () => {
    close();
    toggleBottom('assets', true);
  };

  const warnings = modelGenWarnings(job.result);
  const errors = modelGenErrors(job.result);
  const result = job.phase === 'done' ? job.result : null;
  const canSubmit = !busy && requestCheck.ok && configured && !!info && !loadError;

  return (
    <form className="gen-dialog" onSubmit={submit}>
      <h2><I.cube size={16} /> Generate 3D model</h2>
      <p>Turn a prompt or a project image into a GLB in the project’s models folder, with a provenance sidecar beside it.</p>
      <p className="warn">
        Each run spends {provider ? `${provider.name} credits` : 'your provider’s credits'}.
        The provider bills you directly; a submitted run cannot be undone.
      </p>

      {!info && !loadError && <p className="faint">Loading 3D providers…</p>}
      {loadError && <p className="warn" role="alert">Could not load 3D providers: {loadError}</p>}
      {info && !configured && (
        <>
          <p className="warn">{provider ? `No ${provider.name} API key saved yet. Add one in 3D provider settings before generating.` : 'No 3D model provider is connected yet. Add one in 3D provider settings before generating.'}</p>
          <div className="row">
            <button type="button" className="btn" onClick={openSettings}><I.gear size={14} />Open 3D provider settings</button>
          </div>
        </>
      )}

      <div className="row">
        <label htmlFor="model3d-prompt">Prompt</label>
        <div className="field area">
          <textarea id="model3d-prompt" rows={3} value={prompt} maxLength={1024} disabled={busy}
            placeholder="Describe the model, e.g. a low-poly wooden chest with iron bands"
            onChange={(e) => setPrompt(e.target.value)} />
        </div>
      </div>
      <div className="row">
        <label htmlFor="model3d-ref">Reference</label>
        <div className="field">
          <select id="model3d-ref" value={refPath} disabled={busy} onChange={(e) => setRefPath(e.target.value)}>
            <option value="">None (text only)</option>
            {refAssets.map((a) => <option key={a.path} value={a.path}>{a.path}</option>)}
            {refPath && !refAssets.some((a) => a.path === refPath) && <option value={refPath}>{refPath}</option>}
          </select>
        </div>
      </div>
      <p className="faint">Optional. Pick a project PNG, JPEG or WebP to guide the model’s shape.</p>

      <div className="row">
        <label htmlFor="model3d-provider">Provider</label>
        <div className="field">
          <select id="model3d-provider" value={providerId} disabled={busy || !info} onChange={(e) => chooseProvider(e.target.value)}>
            {(info?.providers || []).map((p) => <option key={p.id} value={p.id}>{p.name}{p.configured ? '' : ' (no key)'}</option>)}
          </select>
        </div>
      </div>
      <div className="row">
        <label htmlFor="model3d-model">Model</label>
        <div className="field">
          <input id="model3d-model" value={model} disabled={busy || !info} placeholder={provider?.model || 'provider default'}
            onChange={(e) => setModel(e.target.value)} />
        </div>
      </div>
      {info && configured && (
        <div className="row">
          <button type="button" className="link" onClick={openSettings}>3D provider settings…</button>
        </div>
      )}

      <div className="row">
        <label>Options</label>
        <div className="prov-defaults">
          <label className="check"><input type="checkbox" checked={texture} disabled={busy} onChange={(e) => setTexture(e.target.checked)} /> Texture</label>
          <label className="check"><input type="checkbox" checked={texture && pbr} disabled={busy || !texture} onChange={(e) => setPbr(e.target.checked)} /> PBR materials</label>
        </div>
      </div>
      <div className="row">
        <label htmlFor="model3d-face-limit">Face limit</label>
        <div className="field">
          <input id="model3d-face-limit" type="number" min={1} step={1} value={faceLimit} placeholder="No limit" disabled={busy}
            onChange={(e) => setFaceLimit(e.target.value)} />
          <span className="u">faces</span>
        </div>
      </div>
      {!faceCheck.ok && faceLimit.trim() !== '' && <p className="warn">{faceCheck.error}</p>}

      {busy && (
        <div className="gen-job" role="status" aria-live="polite">
          <span className="gen-spin" />
          <span className="gj-text"><b>{provider?.name || '3D model'}</b><span>{job.text || 'starting…'}</span></span>
        </div>
      )}
      {job.phase === 'error' && job.error && <p className="warn" role="alert">{job.error}</p>}
      {formError && <p className="warn" role="alert">{formError}</p>}

      {result && (
        <div className="prov on">
          <div className="prov-h">
            <b>{result.path.split('/').pop()}</b>
            <span className="faint">{typeof result.triangles === 'number' ? `${result.triangles.toLocaleString()} triangles` : ''}</span>
          </div>
          <p className="faint mono">{result.path}</p>
          {result.source && <p className="faint">Provenance: <span className="mono">{result.source}</span></p>}
          {result.raw && <p className="faint">Raw copy: <span className="mono">{result.raw}</span></p>}
          {warnings.length > 0 && (
            <div className="vreport" aria-label="Validation warnings">
              <span className="faint">Validation warnings</span>
              {warnings.map((w, i) => <div key={i} className="w warn">{w}</div>)}
            </div>
          )}
          {errors.length > 0 && (
            <div className="vreport" aria-label="Validation errors">
              <span className="faint">Validation errors</span>
              {errors.map((err, i) => <div key={i} className="w error">{err}</div>)}
            </div>
          )}
          {warnings.length === 0 && errors.length === 0 && <div className="vreport"><div className="ok">Mesh checks passed</div></div>}
          <div className="actions">
            <button type="button" className="btn" onClick={showInAssets}><I.assets size={14} />Show in Assets</button>
            <button type="button" className="btn primary" onClick={() => openResult(result.path)}><I.cube size={14} />Open in 3D tab</button>
          </div>
        </div>
      )}

      <div className="actions">
        <button type="button" className="btn" onClick={() => close()} disabled={busy}>{result ? 'Close' : 'Cancel'}</button>
        <button type="submit" className="btn primary" disabled={!canSubmit}>
          {busy ? 'Generating…' : result ? 'Generate another' : 'Generate model'}
        </button>
      </div>
    </form>
  );
}
