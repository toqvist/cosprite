// AI generation in the app. Generating happens in the chat: the agent runs `sprite gen …`, with the
// sprite settings picked here. This file also holds the provider keys dialog and sheet/video import,
// which run on the local server with progress on the event socket.
import React, { useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { showDialog } from './Menu';
import { get, set, refreshTree, openSprite, toast } from '../store';
import { api, onEvent, type ModelProviderInfo, type ModelProviderRow } from '../lib/api';
import { uid } from '../../shared/spritefmt.js';
import { I } from './Icons';
import { MODES, useSpriteSettings, setSpriteSettings, type GenMode, type SpriteSettings } from '../spriteSettings';
export { useSpriteSettings, setSpriteSettings, spriteSettingsContext, spriteSettingsLabel } from '../spriteSettings';

interface ProviderRow { cli?: boolean; id: string; name: string; blurb: string; site: string; env: string[]; configured: boolean; source: string | null; hint: string | null; models: { image: string; edit: string; video: string | null } }
interface ProviderInfo { providers: ProviderRow[]; defaults: { image: string | null; video: string | null }; configFile: string; ffmpeg: boolean }
const modelProtocols: [string, string][] = [['http', 'Generic HTTP'], ['tripo', 'Tripo API'], ['fal', 'fal queue']];
const slugifyProvider = (name: string) => name.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
const emptyCustom = { name: '', protocol: 'http', baseUrl: '', model: '', key: '', env: '', mapping: '' };
const loadProviders = () => fetch('/api/gen/providers').then((r) => r.json() as Promise<ProviderInfo>);
const loadModelProviders = () => api.modelProviders();

// ---------------------------------------------------------------------------------------
// Jobs: generations take from seconds to minutes, so they run in the background with a status pill.

interface Job { id: string; label: string; text: string; error?: string; done?: boolean; path?: string }
const useJobs = create<{ jobs: Job[] }>(() => ({ jobs: [] }));
const patchJob = (id: string, p: Partial<Job>) => useJobs.setState((s) => ({ jobs: s.jobs.map((j) => (j.id === id ? { ...j, ...p } : j)) }));
const dropJob = (id: string) => useJobs.setState((s) => ({ jobs: s.jobs.filter((j) => j.id !== id) }));

/** Run one generation on the server. Resolves with its result; also opens the sprite it made. */
export async function runGen<T = any>(op: string, body: object, label: string, open = true): Promise<T | undefined> {
  const id = uid('gen');
  useJobs.setState((s) => ({ jobs: [...s.jobs, { id, label, text: 'starting…' }] }));
  const off = onEvent((m) => { if (m.type === 'gen' && m.id === id && m.text) patchJob(id, { text: m.text }); });
  try {
    const r = await api.post<any>(`/api/gen/${op}`, { ...body, jobId: id });
    patchJob(id, { done: true, text: r.path ? `saved ${r.path}` : r.image ? `saved ${r.image}` : 'done', path: r.path || r.image });
    await refreshTree();
    if (open && r.path && r.path.endsWith('.sprite.json')) await openSprite(r.path);
    setTimeout(() => dropJob(id), 6000);
    return r as T;
  } catch (e) {
    patchJob(id, { done: true, error: (e as Error).message });
    return undefined;
  } finally { off(); }
}

export function GenJobs() {
  const jobs = useJobs((s) => s.jobs);
  if (!jobs.length) return null;
  return (
    <div className="gen-jobs">
      {jobs.map((j) => (
        <div key={j.id} className={'gen-job ' + (j.error ? 'err' : j.done ? 'ok' : '')}>
          {j.error ? <I.closeCircle size={15} /> : j.done ? <I.checkCircle size={15} /> : <span className="gen-spin" />}
          <span className="gj-text"><b>{j.label}</b><span>{j.error || j.text}</span></span>
          {(j.done || j.error) && <button className="ib xs" onClick={() => dropJob(j.id)} title="Dismiss"><I.close size={12} /></button>}
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------------------
// Sprite settings: generation happens in the chat. You describe the sprite to the agent, and these
// settings (picked with the "Sprite settings" button in the composer) travel with your message so
// the agent runs `sprite gen …` with them.

/** Open the chat ready to generate: settings on, optional text in the message box. */
export function generateInChat(text = '', mode?: GenMode) {
  setSpriteSettings({ on: true, ...(mode ? { mode } : {}) });
  set({ agentOpen: true });
  setTimeout(() => {
    if (text) window.dispatchEvent(new CustomEvent('agent:insert', { detail: text }));
    window.dispatchEvent(new Event('agent:focus'));
  }, 120);
}

/** Redraw the current frame: the chat gets "Redraw frame N of <sprite>: " to finish. */
export function editFrameInChat() {
  const s = get();
  if (!s.doc || !s.spritePath) return;
  generateInChat(`In ${s.spritePath}, redraw frame ${s.frame + 1} (index ${s.frame}): `);
}

export async function spriteSettingsDialog() {
  const info = await loadProviders().catch(() => null);
  return showDialog((close) => <SettingsBody info={info} close={close} />);
}

function SettingsBody({ info, close }: { info: ProviderInfo | null; close: () => void }) {
  const cur = useSpriteSettings();
  const [s, setS] = useState<SpriteSettings>(cur);
  const put = (p: Partial<SpriteSettings>) => setS((x) => ({ ...x, ...p }));
  const [more, setMore] = useState(false);
  const ready = (info?.providers || []).filter((p) => p.configured);
  const videoReady = ready.filter((p) => p.models.video);
  const canVideo = videoReady.length > 0 && !!info?.ffmpeg;
  const hint = MODES.find((m) => m.id === s.mode)!.hint;
  const save = (e: React.FormEvent) => { e.preventDefault(); setSpriteSettings({ ...s, on: true }); close(); setTimeout(() => window.dispatchEvent(new Event('agent:focus')), 60); };
  const multi = s.mode === 'auto' || s.mode === 'sheet' || s.mode === 'animate';

  return (
    <form onSubmit={save} className="gen-dialog">
      <h2><I.sparkle size={16} /> Sprite settings</h2>
      <p className="faint">Describe what you want in the chat. Claude generates it with these settings.</p>
      {info && !ready.length && <p className="warn">No image provider has a key yet, so Claude can’t generate. Add one under <b>Providers</b>.</p>}
      <div className="seg" style={{ marginBottom: 10 }}>
        {MODES.map((m) => <button type="button" key={m.id} className={s.mode === m.id ? 'on' : ''} disabled={m.id === 'animate' && !canVideo} title={m.id === 'animate' && !canVideo ? (info?.ffmpeg ? 'Add a key for a provider with video (fal, Gemini or Replicate)' : 'Needs ffmpeg installed') : ''} onClick={() => put({ mode: m.id })}>{m.short}</button>)}
      </div>
      <p>{hint}</p>

      {multi && <div className="row"><label>Frames</label>
        <div className="seg" style={{ flex: 1 }}>{(s.mode === 'animate' ? [8, 12, 16, 24] : [4, 6, 8, 12, 16]).map((n) => <button type="button" key={n} className={s.frames === n ? 'on' : ''} onClick={() => put({ frames: n })}>{n}</button>)}</div>
      </div>}
      {s.mode === 'animate' && <div className="row"><label>Clip</label>
        <div className="seg" style={{ flex: 1 }}>{[3, 4, 5, 6, 8].map((n) => <button type="button" key={n} className={s.seconds === n ? 'on' : ''} onClick={() => put({ seconds: n })}>{n}s</button>)}</div>
      </div>}
      {s.mode === 'turnaround' && <div className="row"><label>Views</label><div className="field"><input value={s.views} onChange={(e) => put({ views: e.target.value })} /></div></div>}
      {s.mode !== 'image' && <div className="row"><label>Pixel size</label>
        <div className="seg" style={{ flex: 1 }}>{[32, 48, 64, 96, 128, 0].map((n) => <button type="button" key={n} className={s.frameSize === n ? 'on' : ''} onClick={() => put({ frameSize: n })}>{n || 'Full'}</button>)}</div>
      </div>}

      <button type="button" className="link" onClick={() => setMore(!more)}>{more ? 'Fewer options' : 'More options'}</button>
      {more && <>
        <div className="row"><label>Provider</label>
          <div className="field"><select value={s.provider} onChange={(e) => put({ provider: e.target.value, model: '' })}>
            <option value="">Default{info?.defaults.image ? ` (${info.providers.find((p) => p.id === info.defaults.image)?.name})` : ''}</option>
            {ready.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select></div>
          <div className="field"><input value={s.model} placeholder={info?.providers.find((p) => p.id === (s.provider || info.defaults.image))?.models.image || 'model'} onChange={(e) => put({ model: e.target.value })} /></div>
        </div>
        {(s.mode === 'animate' || s.mode === 'auto') && videoReady.length > 0 && <div className="row"><label>Video</label>
          <div className="field"><select value={s.videoProvider} onChange={(e) => put({ videoProvider: e.target.value })}>
            <option value="">Default</option>
            {videoReady.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.models.video}</option>)}
          </select></div>
        </div>}
        <div className="row"><label>Style</label><div className="field"><input value={s.style} placeholder="clean pixel art, limited palette, dark 1px outline" onChange={(e) => put({ style: e.target.value })} /></div></div>
        {s.mode !== 'image' && <div className="row"><label>Colours</label><div className="field"><input type="number" min={0} max={256} value={s.colors} onChange={(e) => put({ colors: Math.max(0, +e.target.value) })} /><span className="u">{s.colors ? 'max' : 'keep all'}</span></div>
          <label style={{ width: 'auto' }}>FPS</label><div className="field"><input type="number" min={1} max={60} value={s.fps} onChange={(e) => put({ fps: Math.max(1, +e.target.value) })} /></div></div>}
      </>}
      <div className="actions">
        <button type="button" className="btn" onClick={() => { close(); providersDialog(); }}><I.gear size={14} />Providers</button>
        <span className="spacer" />
        {cur.on && <button type="button" className="btn" onClick={() => { setSpriteSettings({ on: false }); close(); }} title="Switch the chat back to Code: the agent draws sprites itself">Use Code instead</button>}
        <button className="btn primary"><I.check size={14} />Use these settings</button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------------------
// Providers

export function providersDialog(message = '', opts: { section?: 'model3d' } = {}) {
  return showDialog((close) => <Providers message={message} close={close} focus3d={opts.section === 'model3d'} />);
}

export function modelProvidersDialog(message = '') {
  return providersDialog(message, { section: 'model3d' });
}

function Providers({ message, close, focus3d }: { message: string; close: () => void; focus3d?: boolean }) {
  const [info, setInfo] = useState<ProviderInfo | null>(null);
  const [mInfo, setMInfo] = useState<ModelProviderInfo | null>(null);
  const [edit, setEdit] = useState<Record<string, { key?: string; image?: string; edit?: string; video?: string }>>({});
  const ref3d = useRef<HTMLHeadingElement>(null);
  const [mEdit, setMEdit] = useState<Record<string, { key?: string; model?: string; mode?: string; protocol?: string; baseUrl?: string; env?: string; mapping?: string }>>({});
  const [newCustom, setNewCustom] = useState<typeof emptyCustom | null>(null);
  useEffect(() => {
    loadProviders().then(setInfo).catch((e) => toast(e.message));
    loadModelProviders().then(setMInfo).catch((e) => toast(e.message));
  }, []);
  useEffect(() => {
    if (focus3d && info && mInfo) ref3d.current?.scrollIntoView({ block: 'start' });
  }, [focus3d, info, mInfo]);
  if (!info || !mInfo) return <div><h2>Image, video & 3D providers</h2><p className="muted">Loading…</p></div>;
  const field = (id: string, k: 'key' | 'image' | 'edit' | 'video', v: string) => setEdit({ ...edit, [id]: { ...edit[id], [k]: v } });
  const mField = (id: string, k: 'key' | 'model' | 'mode' | 'protocol' | 'baseUrl' | 'env' | 'mapping', v: string) => setMEdit({ ...mEdit, [id]: { ...mEdit[id], [k]: v } });
  const mMode = (p: ModelProviderRow, mode: string) => {
    const def = p.modes.find((m) => m.id === mode)?.model || '';
    setMEdit({ ...mEdit, [p.id]: { ...mEdit[p.id], mode, model: def } });
  };
  const saveAll = async () => {
    try {
      let next = info, nextM = mInfo;
      for (const [id, p] of Object.entries(edit)) next = { ...next, ...(await api.post<ProviderInfo>('/api/gen/providers', { id, ...p })) };
      for (const [id, p] of Object.entries(mEdit)) nextM = { ...nextM, ...(await api.post<ModelProviderInfo>('/api/gen/model-providers', { id, ...p })) };
      setInfo({ ...info, ...next });
      setMInfo({ ...mInfo, ...nextM });
      setEdit({});
      setMEdit({});
      toast('Providers saved');
      close();
    } catch (e) { toast((e as Error).message); }
  };
  const setDefault = async (kind: 'image' | 'video', id: string) => setInfo({ ...info, ...(await api.post<ProviderInfo>('/api/gen/providers', { id, defaultFor: [kind] })) });
  const setDefaultModel = async (id: string) => setMInfo({ ...mInfo, ...(await api.post<ModelProviderInfo>('/api/gen/model-providers', { id, defaultFor: 'model' })) });
  const removeProvider = async (id: string) => {
    try { setMInfo(await api.post<ModelProviderInfo>('/api/gen/model-providers', { id, remove: true })); toast('Provider removed'); }
    catch (e) { toast((e as Error).message); }
  };
  const connectCustom = async () => {
    if (!newCustom) return;
    const id = slugifyProvider(newCustom.name);
    if (!id) { toast('Give the custom provider a name'); return; }
    const body: Record<string, unknown> = { id, name: newCustom.name.trim(), protocol: newCustom.protocol, baseUrl: newCustom.baseUrl.trim(), model: newCustom.model.trim() };
    if (newCustom.key) body.key = newCustom.key;
    if (newCustom.env.trim()) body.env = newCustom.env.trim();
    if (newCustom.mapping.trim()) body.mapping = newCustom.mapping.trim();
    try {
      setMInfo(await api.post<ModelProviderInfo>('/api/gen/model-providers', body));
      setNewCustom(null);
      toast('Custom provider connected');
    } catch (e) { toast((e as Error).message); }
  };
  return (
    <div className="providers">
      <h2>Image & video providers</h2>
      <p>{message || 'cosprite calls these on your behalf from this computer. Keys are saved in ' + info.configFile.replace(/^\/(Users|home)\/[^/]+/, '~') + ' and never shown again; environment variables work too.'}</p>
      {!info.ffmpeg && <p className="warn">ffmpeg is not installed, so video animation and video import are off. Install it with <code>brew install ffmpeg</code>.</p>}
      {info.providers.map((p) => (
        <div key={p.id} className={'prov ' + (p.configured ? 'on' : '')}>
          <div className="prov-h">
            <b>{p.name}</b>
            <span className="faint">{p.cli ? (p.configured ? 'installed, uses your ChatGPT sign-in' : 'Codex CLI not installed') : p.configured ? `key ${p.hint} from ${p.source === 'settings' ? 'settings' : p.source}` : 'no key'}</span>
            <span className="spacer" />
            <a href={p.site} target="_blank" rel="noreferrer" className="link">{p.cli ? 'Get Codex' : 'Get a key'}</a>
          </div>
          <p className="faint">{p.blurb}</p>
          {p.cli ? (!p.configured && <p className="faint">Install with <code>npm install -g @openai/codex</code>, run <code>codex</code> once and sign in with ChatGPT, then reopen this window.</p>) : <div className="row">
            <div className="field"><input type="password" autoComplete="off" placeholder={p.configured ? 'Replace key…' : `Paste key (or set ${p.env[0]})`} value={edit[p.id]?.key ?? ''} onChange={(e) => field(p.id, 'key', e.target.value)} /></div>
          </div>}
          {!p.cli && <div className="row models">
            <div className="field"><span className="k">Image</span><input value={edit[p.id]?.image ?? p.models.image} onChange={(e) => field(p.id, 'image', e.target.value)} /></div>
            <div className="field"><span className="k">Edit</span><input value={edit[p.id]?.edit ?? p.models.edit} onChange={(e) => field(p.id, 'edit', e.target.value)} /></div>
            {p.models.video !== null && <div className="field"><span className="k">Video</span><input value={edit[p.id]?.video ?? p.models.video ?? ''} onChange={(e) => field(p.id, 'video', e.target.value)} /></div>}
          </div>}
          {p.configured && <div className="prov-defaults">
            <label className="check"><input type="radio" name="dimg" checked={info.defaults.image === p.id} onChange={() => setDefault('image', p.id)} /> Default for images</label>
            {p.models.video && <label className="check"><input type="radio" name="dvid" checked={info.defaults.video === p.id} onChange={() => setDefault('video', p.id)} /> Default for video</label>}
            {p.source === 'settings' && <button className="link danger" onClick={async () => setInfo({ ...info, ...(await api.post<ProviderInfo>('/api/gen/providers', { id: p.id, key: '' })) })}>Remove key</button>}
          </div>}
        </div>
      ))}
      <h2 ref={ref3d}>3D model providers</h2>
      <p className="faint">Text or image to a GLB through your own Tripo or fal Hyper3D key, or a custom provider. Each generation spends that provider’s credits: Tripo about 30–40 for the default H3.5 model, fal Hyper3D Low Poly $0.20.</p>
      {mInfo.providers.map((p) => (
        <div key={p.id} className={'prov ' + (p.configured ? 'on' : '')}>
          <div className="prov-h">
            <b>{p.name}</b>
            <span className="faint">{p.configured ? `key ${p.hint} from ${p.source === 'settings' ? 'settings' : p.source}` : 'no key'}</span>
            <span className="spacer" />
            {!p.custom && <a href={p.site} target="_blank" rel="noreferrer" className="link">Get a key</a>}
          </div>
          <p className="faint">{p.blurb}</p>
          {p.custom && <p className="faint">{p.baseUrl}</p>}
          <div className="row">
            <div className="field"><input type="password" autoComplete="off" placeholder={p.configured ? 'Replace key…' : p.env.length ? `Paste key (or set ${p.env[0]})` : 'Paste API key'} value={mEdit[p.id]?.key ?? ''} onChange={(e) => mField(p.id, 'key', e.target.value)} /></div>
          </div>
          <div className="row models">
            {p.modes.length > 0 && <div className="field"><span className="k">Mode</span><select value={mEdit[p.id]?.mode ?? p.mode ?? p.modes[0]?.id ?? ''} onChange={(e) => mMode(p, e.target.value)}>
              {p.modes.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select></div>}
            <div className="field"><span className="k">Model</span><input value={mEdit[p.id]?.model ?? p.model} onChange={(e) => mField(p.id, 'model', e.target.value)} /></div>
          </div>
          {p.custom && <>
            <div className="row models">
              <div className="field"><span className="k">API</span><select value={mEdit[p.id]?.protocol ?? p.protocol ?? 'http'} onChange={(e) => mField(p.id, 'protocol', e.target.value)}>
                {modelProtocols.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select></div>
              <div className="field"><span className="k">Base URL</span><input value={mEdit[p.id]?.baseUrl ?? p.baseUrl ?? ''} onChange={(e) => mField(p.id, 'baseUrl', e.target.value)} /></div>
            </div>
            <details>
              <summary className="faint">Connection options</summary>
              <div className="row models">
                <div className="field"><span className="k">Env var</span><input value={mEdit[p.id]?.env ?? p.env[0] ?? ''} placeholder="Optional" onChange={(e) => mField(p.id, 'env', e.target.value)} /></div>
              </div>
              {(mEdit[p.id]?.protocol ?? p.protocol ?? 'http') === 'http' && <div className="field area"><textarea rows={5} placeholder="Optional mapping JSON; leave blank for /text-to-3d and /image-to-3d" value={mEdit[p.id]?.mapping ?? (p.mapping ? JSON.stringify(p.mapping, null, 2) : '')} onChange={(e) => mField(p.id, 'mapping', e.target.value)} /></div>}
            </details>
          </>}
          {(p.configured || p.custom) && <div className="prov-defaults">
            {p.configured && <label className="check"><input type="radio" name="dmodel" checked={mInfo.defaults.model === p.id} onChange={() => setDefaultModel(p.id)} /> Default for 3D</label>}
            {p.configured && p.source === 'settings' && <button className="link danger" onClick={async () => setMInfo({ ...mInfo, ...(await api.post<ModelProviderInfo>('/api/gen/model-providers', { id: p.id, key: '' })) })}>Remove key</button>}
            {p.custom && <button className="link danger" onClick={() => removeProvider(p.id)}>Remove provider</button>}
          </div>}
        </div>
      ))}
      <div className="prov">
        <div className="prov-h">
          <b>Connect any 3D provider</b>
          <span className="spacer" />
          {!newCustom && <button className="link" onClick={() => setNewCustom({ ...emptyCustom })}>Connect custom provider</button>}
        </div>
        {!newCustom && <p className="faint">Add a provider with a generic HTTP JSON mapping, a Tripo-compatible API or a fal queue endpoint. Keys are saved locally and never shown again.</p>}
        {newCustom && <>
          <div className="row"><label>Name</label><div className="field"><input value={newCustom.name} placeholder="Meshy" onChange={(e) => setNewCustom({ ...newCustom, name: e.target.value })} /></div></div>
          <div className="row"><label>API type</label><div className="field"><select value={newCustom.protocol} onChange={(e) => setNewCustom({ ...newCustom, protocol: e.target.value })}>
            {modelProtocols.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select></div></div>
          <div className="row"><label>Base URL</label><div className="field"><input value={newCustom.baseUrl} placeholder="https://api.example.com" onChange={(e) => setNewCustom({ ...newCustom, baseUrl: e.target.value })} /></div></div>
          <div className="row"><label>Model</label><div className="field"><input value={newCustom.model} placeholder="model id or endpoint" onChange={(e) => setNewCustom({ ...newCustom, model: e.target.value })} /></div></div>
          <div className="row"><label>API key</label><div className="field"><input type="password" autoComplete="off" value={newCustom.key} placeholder="Paste key (optional if using env var)" onChange={(e) => setNewCustom({ ...newCustom, key: e.target.value })} /></div></div>
          <div className="row"><label>Env var</label><div className="field"><input value={newCustom.env} placeholder="Optional, e.g. MESHY_API_KEY" onChange={(e) => setNewCustom({ ...newCustom, env: e.target.value })} /></div></div>
          {newCustom.protocol === 'http' && <div className="field area"><textarea rows={5} placeholder="Optional mapping JSON; leave blank for /text-to-3d and /image-to-3d" value={newCustom.mapping} onChange={(e) => setNewCustom({ ...newCustom, mapping: e.target.value })} /></div>}
          <div className="actions"><button className="btn" onClick={() => setNewCustom(null)}>Cancel</button><button className="btn primary" onClick={connectCustom}>Connect</button></div>
        </>}
      </div>
      <div className="actions"><button className="btn" onClick={() => close()}>Close</button><button className="btn primary" disabled={!Object.keys(edit).length && !Object.keys(mEdit).length} onClick={saveAll}>Save</button></div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------
// Import a sheet image or a video from the project as a sprite (Sprite Studio's "Edit frames")

export function sheetImportDialog(path: string, kind: 'image' | 'video') {
  return showDialog((close) => <SheetImport path={path} kind={kind} close={close} />);
}

function SheetImport({ path, kind, close }: { path: string; kind: 'image' | 'video'; close: () => void }) {
  const [layout, setLayout] = useState<'auto' | 'grid'>('auto');
  const [cols, setCols] = useState(4), [rows, setRows] = useState(1);
  const [frames, setFrames] = useState(12);
  const [start, setStart] = useState(''), [end, setEnd] = useState('');
  const [frameSize, setFrameSize] = useState(64), [colors, setColors] = useState(32);
  const [anchor, setAnchor] = useState(kind === 'video' ? 'none' : 'bottom');
  const go = () => {
    const common = { frameSize, colors, removeBg: true, anchor };
    close();
    if (kind === 'image') runGen('from-image', { image: path, layout, cols, rows, ...common }, 'Sheet · ' + path.split('/').pop());
    else runGen('from-video', { video: path, frames, start: start || undefined, end: end || undefined, ...common }, 'Video · ' + path.split('/').pop());
  };
  return (
    <div>
      <h2>{kind === 'image' ? 'Make a sprite from this sheet' : 'Extract frames to a sprite'}</h2>
      <p>{path}</p>
      {kind === 'image' ? <>
        <div className="seg" style={{ marginBottom: 12 }}>
          <button className={layout === 'auto' ? 'on' : ''} onClick={() => setLayout('auto')}>Find sprites</button>
          <button className={layout === 'grid' ? 'on' : ''} onClick={() => setLayout('grid')}>Grid</button>
        </div>
        {layout === 'grid' && <div className="row"><label>Grid</label>
          <div className="field"><span className="k">Cols</span><input type="number" min={1} value={cols} onChange={(e) => setCols(Math.max(1, +e.target.value))} /></div>
          <div className="field"><span className="k">Rows</span><input type="number" min={1} value={rows} onChange={(e) => setRows(Math.max(1, +e.target.value))} /></div>
        </div>}
      </> : <>
        <div className="row"><label>Frames</label><div className="field"><input type="number" min={1} max={240} value={frames} onChange={(e) => setFrames(Math.max(1, +e.target.value))} /></div></div>
        <div className="row"><label>Range</label>
          <div className="field"><span className="k">From</span><input value={start} placeholder="0 s" onChange={(e) => setStart(e.target.value)} /></div>
          <div className="field"><span className="k">To</span><input value={end} placeholder="end" onChange={(e) => setEnd(e.target.value)} /></div>
        </div>
      </>}
      <div className="row"><label>Line up</label>
        <div className="seg" style={{ flex: 1 }}>{[['bottom', 'Feet'], ['center', 'Centre'], ['none', 'Keep motion']].map(([v, l]) => <button key={v} className={anchor === v ? 'on' : ''} onClick={() => setAnchor(v)}>{l}</button>)}</div>
      </div>
      <div className="row"><label>Pixel size</label>
        <div className="seg" style={{ flex: 1 }}>{[32, 48, 64, 96, 128, 0].map((n) => <button key={n} className={frameSize === n ? 'on' : ''} onClick={() => setFrameSize(n)}>{n || 'Full'}</button>)}</div>
      </div>
      <div className="row"><label>Colours</label><div className="field"><input type="number" min={0} max={256} value={colors} onChange={(e) => setColors(Math.max(0, +e.target.value))} /><span className="u">{colors ? 'max' : 'keep all'}</span></div></div>
      <div className="actions"><button className="btn" onClick={() => close()}>Cancel</button><button className="btn primary" onClick={go}>Make sprite</button></div>
    </div>
  );
}
