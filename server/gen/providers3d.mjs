// 3D model generation connectors (BYOK). Each provider in MODEL_PROVIDERS carries its own
// metadata, key lookup and request/poll handlers; pipeline3d.mjs runs the shared flow (validate
// input, create task, poll, download GLB, write raw copy and provenance). Keys come from the
// environment or from the same ~/.cosprite/providers.json the image providers use (written by
// the app's settings, mode 600). Keys never leave this machine except to their provider, and the
// browser only ever sees which provider is ready and the last four characters of its key.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const HOME = process.env.COSPRITE_HOME || process.env.STUDIO_HOME || path.join(os.homedir(), '.cosprite');
export const CONFIG_FILE = path.join(HOME, 'providers.json');

const TRIPO_PENDING = new Set(['queued', 'running']);
const TRIPO_FAILED = new Set(['failed', 'expired', 'cancelled', 'banned']);

const dataUri = (ref) => `data:${ref.mime};base64,${Buffer.from(ref.bytes).toString('base64')}`;
const apiError = (message) => Object.assign(new Error(message), { apiResponse: true });

/**
 * The 3D model providers. `model` is the default generation model; it can be changed in the
 * settings or per request. A provider with `modes` also has a default mode and a default model
 * per mode (fal: standard Hyper3D Rodin, or low-poly Hyper3D Low Poly). Handlers receive the
 * normalized request and return normalized task/poll results so the pipeline has no provider
 * branches. Each generation spends the user's provider credits.
 */
export const MODEL_PROVIDERS = {
  tripo: {
    name: 'Tripo',
    env: ['TRIPO_API_KEY'],
    site: 'https://developers.tripo3d.ai/en/keys',
    baseUrl: 'https://openapi.tripo3d.ai/v3',
    baseUrlEnv: 'TRIPO_BASE_URL',
    model: 'v3.5-20261108',
    blurb: 'Text- or image-to-3D models (Tripo H3.5). Each generation spends Tripo credits: about 30–40 for the default model before options.',
    createTask: tripoCreateTask,
    pollTask: tripoPollTask,
  },
  fal: {
    name: 'fal Hyper3D',
    env: ['FAL_KEY', 'FAL_API_KEY'],
    site: 'https://fal.ai/dashboard/keys',
    baseUrl: 'https://queue.fal.run',
    baseUrlEnv: 'FAL_BASE_URL',
    model: 'fal-ai/hyper3d/rodin/v2.5',
    defaultMode: 'standard',
    modes: [
      { id: 'standard', name: 'Hyper3D Rodin', model: 'fal-ai/hyper3d/rodin/v2.5' },
      { id: 'low-poly', name: 'Hyper3D Low Poly', model: 'hyper3d/lowpoly' },
    ],
    blurb: 'Text- or image-to-3D through fal.ai. Standard uses Hyper3D Rodin; low-poly mode uses Hyper3D Low Poly ($0.20 per generation, 200–10,000 faces).',
    createTask: falCreateTask,
    pollTask: falPollTask,
  },
};

export function readConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return { providers: {}, defaults: {} }; }
}

async function writeConfig(cfg) {
  await fsp.mkdir(HOME, { recursive: true });
  await fsp.writeFile(CONFIG_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  try { await fsp.chmod(CONFIG_FILE, 0o600); } catch {}
}

/** The API key for a model provider: the environment first, then the saved settings. */
export function modelKeyFor(id, cfg = readConfig()) {
  const p = MODEL_PROVIDERS[id];
  if (!p) return { key: null, source: null };
  const saved = cfg.providers?.[id]?.key;
  for (const e of p.env) if (process.env[e]) return { key: process.env[e], source: e };
  if (saved) return { key: saved, source: 'settings' };
  return { key: null, source: null };
}

/** Base URL for a provider, overridable with its baseUrlEnv (for tests or a regional site). */
export function modelBaseUrl(id) {
  const p = MODEL_PROVIDERS[id];
  if (!p) throw new Error(`unknown model provider "${id}" (one of ${Object.keys(MODEL_PROVIDERS).join(', ')})`);
  const fromEnv = p.baseUrlEnv ? process.env[p.baseUrlEnv] : null;
  return String(fromEnv || p.baseUrl).replace(/\/+$/, '');
}

function providerMode(p, wanted) {
  if (!p.modes?.length) return { mode: null, defaultModel: p.model };
  const mode = p.modes.find((m) => m.id === wanted) || p.modes.find((m) => m.id === p.defaultMode) || p.modes[0];
  return { mode: mode.id, defaultModel: mode.model || p.model };
}

function providerSettings(id, p, cfg) {
  const saved = cfg.providers?.[id] || {};
  const { mode, defaultModel } = providerMode(p, saved.mode);
  return { saved, mode, defaultModel, model: saved.model || defaultModel };
}

function pickDefaultProvider(cfg) {
  const ready = [];
  let wanted = null;
  const want = cfg.defaults?.model;
  for (const [id] of Object.entries(MODEL_PROVIDERS)) {
    const configured = !!modelKeyFor(id, cfg).key;
    if (configured) ready.push(id);
    if (id === want && configured) wanted = id;
  }
  return wanted || ready[0] || null;
}

/** What the app may see: which model providers are ready, modes and model defaults. Never the keys. */
export function listModelProviders() {
  const cfg = readConfig();
  const list = Object.entries(MODEL_PROVIDERS).map(([id, p]) => {
    const { key, source } = modelKeyFor(id, cfg);
    const { mode, defaultModel, model } = providerSettings(id, p, cfg);
    return {
      id, name: p.name, blurb: p.blurb, site: p.site, env: p.env,
      configured: !!key, source, hint: key ? '…' + key.slice(-4) : null,
      model, defaultModel, mode,
      modes: (p.modes || []).map((m) => ({ id: m.id, name: m.name, model: m.model })),
    };
  });
  return { providers: list, defaults: { model: pickDefaultProvider(cfg) }, configFile: CONFIG_FILE };
}

/** Save a key, default model and/or mode for a model provider. An empty string removes a field. */
export async function saveModelProvider(id, patch = {}) {
  const p = MODEL_PROVIDERS[id];
  if (!p) throw new Error(`unknown model provider "${id}" (one of ${Object.keys(MODEL_PROVIDERS).join(', ')})`);
  const cfg = readConfig();
  cfg.providers = cfg.providers || {};
  const cur = { ...(cfg.providers[id] || {}) };
  if (typeof patch.key === 'string') { if (patch.key.trim()) cur.key = patch.key.trim(); else delete cur.key; }
  if (typeof patch.mode === 'string') {
    const mode = patch.mode.trim();
    if (!mode) delete cur.mode;
    else {
      if (!p.modes?.some((m) => m.id === mode)) throw new Error(`${p.name} has no mode "${mode}"${p.modes?.length ? ` (one of ${p.modes.map((m) => m.id).join(', ')})` : ''}`);
      // Switching away from a mode's default model should follow the new mode unless a model is set explicitly.
      if (typeof patch.model !== 'string' && p.modes.some((m) => m.model === cur.model)) delete cur.model;
      cur.mode = mode;
    }
  }
  if (typeof patch.model === 'string') { if (patch.model.trim()) cur.model = patch.model.trim(); else delete cur.model; }
  cfg.providers[id] = cur;
  if (patch.defaultFor === 'model') { cfg.defaults = cfg.defaults || {}; cfg.defaults.model = id; }
  await writeConfig(cfg);
  return listModelProviders();
}

/**
 * Resolve which provider, key, mode and model a generation request uses. Throws clear errors
 * naming the provider and the missing key or environment variable.
 */
export function resolveModelTarget({ provider, model, mode } = {}, cfg = readConfig()) {
  const id = provider || pickDefaultProvider(cfg) || 'tripo';
  const p = MODEL_PROVIDERS[id];
  if (!p) throw new Error(`unknown model provider "${id}" (one of ${Object.keys(MODEL_PROVIDERS).join(', ')})`);
  const { key, source } = modelKeyFor(id, cfg);
  if (!key) throw new Error(`${p.name} has no API key. Add one in cosprite under Providers → 3D model providers, or set ${p.env.join(' or ')}.`);
  const settings = providerSettings(id, p, cfg);
  let selectedMode = settings.mode;
  if (p.modes?.length) {
    const wanted = mode || settings.mode;
    if (!p.modes.some((m) => m.id === wanted)) throw new Error(`${p.name} has no mode "${wanted}" (one of ${p.modes.map((m) => m.id).join(', ')})`);
    selectedMode = wanted;
  } else if (mode) {
    throw new Error(`${p.name} has no mode option (got "${mode}")`);
  }
  const { defaultModel } = providerMode(p, selectedMode);
  const modeChanged = mode && mode !== settings.mode;
  const selectedModel = model || (!modeChanged ? settings.saved.model : null) || defaultModel || p.model;
  return { id, provider: p, key, source, model: selectedModel, mode: selectedMode, baseUrl: modelBaseUrl(id) };
}

// ---------------------------------------------------------------------------------------
// Network helpers

async function responseJson(res, who) {
  const text = await res.text();
  let j; try { j = JSON.parse(text); } catch { j = null; }
  if (!res.ok) {
    const msg = j?.message || j?.error?.message || (typeof j?.error === 'string' ? j.error : null) || j?.detail?.[0]?.msg || (typeof j?.detail === 'string' ? j.detail : null) || text.slice(0, 300) || res.statusText;
    const hint = j?.suggestion ? ` — ${j.suggestion}` : '';
    if (j?.code != null) throw apiError(`${who}: error ${j.code} ${msg}${hint} (HTTP ${res.status})`);
    throw apiError(`${who}: HTTP ${res.status} ${msg}${hint}`);
  }
  return j;
}

function tripoCheck(j, who) {
  if (j && j.code != null && j.code !== 0) {
    const hint = j.suggestion ? ` — ${j.suggestion}` : '';
    throw apiError(`${who}: error ${j.code} ${j.message || 'request failed'}${hint}`);
  }
  return j;
}

// ---------------------------------------------------------------------------------------
// Tripo handlers

async function tripoCreateTask({ provider: p, key, baseUrl, prompt, ref, model, texture, pbr, faceLimit, status, f }) {
  const auth = { Authorization: `Bearer ${key}` };
  const params = { model, texture, pbr, ...(faceLimit != null ? { face_limit: faceLimit } : {}) };
  let input;
  if (ref) {
    status(`uploading ${ref.rel} to ${p.name}`);
    const fd = new FormData();
    fd.append('file', new Blob([ref.bytes], { type: ref.mime }), ref.name);
    let up;
    try {
      up = tripoCheck(await responseJson(await f(`${baseUrl}/files`, { method: 'POST', headers: auth, body: fd }), p.name), p.name);
    } catch (e) {
      const err = new Error(`uploading the reference image failed: ${e.message}`);
      err.stage = 'upload';
      throw err;
    }
    const fileToken = up?.data?.file_token ?? up?.file_token;
    if (!fileToken) {
      const err = new Error(`${p.name} did not return a file_token for the uploaded reference image`);
      err.stage = 'upload';
      throw err;
    }
    input = { input: fileToken, ...params };
  } else {
    input = { prompt, ...params };
  }
  status(`asking ${p.name} (${model})`);
  const endpoint = ref ? '/generation/image-to-model' : '/generation/text-to-model';
  const created = tripoCheck(await responseJson(await f(`${baseUrl}${endpoint}`, {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(input),
  }), p.name), p.name);
  const taskId = created?.data?.task_id ?? created?.task_id;
  return {
    taskId,
    model,
    params: { texture, pbr, ...(faceLimit != null ? { face_limit: faceLimit } : {}) },
  };
}

async function tripoPollTask({ provider: p, key, baseUrl, taskId, f }) {
  const polled = tripoCheck(await responseJson(await f(`${baseUrl}/tasks/${encodeURIComponent(taskId)}`, {
    headers: { Authorization: `Bearer ${key}` },
  }), p.name), p.name);
  const d = polled?.data ?? polled;
  const st = d?.status;
  if (st === 'success') {
    return { status: 'success', resultUrl: d?.output?.model_url || null, missing: 'no model_url', expired: !!d?.files_expired };
  }
  if (TRIPO_FAILED.has(st)) {
    const why = d?.error?.message || d?.message || (typeof d?.error === 'string' ? d.error : null) || st;
    return { status: 'failed', message: `${st}: ${why}` };
  }
  if (!TRIPO_PENDING.has(st) && st != null) return { status: 'unexpected', state: st };
  return { status: 'pending', state: st, progress: d?.progress };
}

// ---------------------------------------------------------------------------------------
// fal Hyper3D handlers (queue.fal.run)

function falResult(result) {
  const url = result?.model_mesh?.url || (typeof result?.model_mesh === 'string' ? result.model_mesh : null) || result?.model_url || null;
  return { status: 'success', resultUrl: url, missing: 'no model_mesh URL', expired: false };
}

async function falCreateTask({ provider: p, key, baseUrl, prompt, ref, model, mode, texture, pbr, faceLimit, status, f }) {
  const lowPoly = mode === 'low-poly';
  if (!lowPoly && faceLimit != null) {
    const err = new Error(`${p.name} supports --face-limit only in low-poly mode (use --mode low-poly)`);
    err.stage = 'prepare';
    throw err;
  }
  const endpoint = lowPoly && !/-to-3d$/i.test(model)
    ? `${model}/${ref ? 'image-to-3d' : 'text-to-3d'}`
    : model;
  const input = { geometry_file_format: 'glb', material: texture ? (pbr ? 'PBR' : 'Shaded') : 'None' };
  if (prompt) input.prompt = prompt;
  if (ref) input.image_urls = [dataUri(ref)];
  if (lowPoly && faceLimit != null) input.face_count = faceLimit;
  status(`asking ${p.name} (${endpoint})`);
  const headers = { Authorization: `Key ${key}`, 'content-type': 'application/json' };
  const submitted = await responseJson(await f(`${baseUrl}/${endpoint}`, {
    method: 'POST', headers, body: JSON.stringify(input),
  }), p.name);
  const params = { texture, pbr, ...(faceLimit != null ? { face_count: faceLimit } : {}) };
  if (submitted?.model_mesh) {
    return { taskId: submitted.request_id || 'sync', model: endpoint, params, result: falResult(submitted) };
  }
  const taskId = submitted?.request_id;
  const statusUrl = submitted?.status_url;
  const responseUrl = submitted?.response_url;
  if (!taskId || !statusUrl || !responseUrl) throw apiError(`${p.name}: unexpected queue reply`);
  return { taskId, model: endpoint, params, poll: { statusUrl, responseUrl } };
}

async function falPollTask({ provider: p, key, taskId, state, f }) {
  const headers = { Authorization: `Key ${key}` };
  const s = await responseJson(await f(state.statusUrl, { headers }), p.name);
  if (s?.status === 'COMPLETED') {
    if (s.error) return { status: 'failed', message: `failed: ${s.error}` };
    const r = await responseJson(await f(s.response_url || state.responseUrl, { headers }), p.name);
    if (r?.error) {
      const why = typeof r.error === 'string' ? r.error : r.error?.message || JSON.stringify(r.error);
      return { status: 'failed', message: `failed: ${why}` };
    }
    return falResult(r);
  }
  if (s?.status === 'IN_QUEUE') return { status: 'pending', state: 'queued' };
  if (s?.status === 'IN_PROGRESS') return { status: 'pending', state: 'running' };
  return { status: 'unexpected', state: s?.status };
}

// ---------------------------------------------------------------------------------------
// Network hook (tests swap this out; nothing in the test suite calls a provider for real).

let fetchImpl = (...a) => fetch(...a);
/** Tests swap the network out. */
export function setFetch(fn) { fetchImpl = fn || ((...a) => fetch(...a)); }
export function getFetch() { return fetchImpl; }
