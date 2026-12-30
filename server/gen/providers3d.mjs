// 3D model generation connectors (BYOK). Built-in providers and custom providers configured in
// ~/.cosprite/providers.json each carry their own metadata, key lookup and request/poll handlers;
// pipeline3d.mjs runs the shared flow (validate input, create task, poll, download GLB, write raw
// copy and provenance). A custom provider uses a Tripo-compatible API, a fal queue API or a
// generic HTTP JSON mapping, so any 3D provider can be added without code changes. Keys come
// from the environment or from the same ~/.cosprite/providers.json the image providers use
// (written by the app's settings, mode 600). Keys never leave this machine except to their
// provider, and the browser only ever sees which provider is ready and the last four characters
// of its key.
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

const CUSTOM_PROTOCOLS = ['http', 'tripo', 'fal'];
const PROTOCOL_LABELS = { http: 'Generic HTTP', tripo: 'Tripo API', fal: 'fal queue' };
const RESERVED_PROVIDER_IDS = new Set(['openai', 'gemini', 'codex', 'replicate']);
const DEFAULT_HTTP_MAPPING = {
  taskIdPath: 'id',
  text: { path: '/text-to-3d', body: { prompt: '{{prompt}}', model: '{{model}}' } },
  image: { path: '/image-to-3d', body: { image_url: '{{image_data_url}}', model: '{{model}}' } },
  poll: { path: '/tasks/{{taskId}}', statusPath: 'status', success: ['succeeded'], failure: ['failed'], resultPath: 'result.url' },
};

function customProvider(id, entry) {
  const protocol = entry.protocol || 'http';
  const baseUrl = String(entry.baseUrl || '').replace(/\/+$/, '');
  const p = {
    name: entry.name || id,
    env: entry.env ? [entry.env] : [],
    site: '',
    baseUrl,
    model: entry.model || '',
    blurb: `Custom ${PROTOCOL_LABELS[protocol] || protocol} provider. Each generation spends that provider's credits.`,
    custom: true,
    protocol,
    mapping: protocol === 'http' ? (entry.mapping || null) : null,
  };
  if (protocol === 'tripo') { p.createTask = tripoCreateTask; p.pollTask = tripoPollTask; }
  else if (protocol === 'fal') { p.createTask = falCreateTask; p.pollTask = falPollTask; }
  else { p.createTask = httpCreateTask; p.pollTask = httpPollTask; }
  return p;
}

function providerDefs(cfg = readConfig()) {
  const defs = { ...MODEL_PROVIDERS };
  for (const [id, entry] of Object.entries(cfg.modelProviders || {})) {
    if (!defs[id]) defs[id] = customProvider(id, entry);
  }
  return defs;
}

function providerDef(id, cfg = readConfig()) {
  if (MODEL_PROVIDERS[id]) return MODEL_PROVIDERS[id];
  const entry = cfg.modelProviders?.[id];
  return entry ? customProvider(id, entry) : null;
}

const knownProviderIds = (cfg) => Object.keys(providerDefs(cfg));

function validateCustomId(id) {
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)) throw new Error(`provider id "${id}" must be 1-32 lowercase letters, digits, hyphens or underscores`);
  if (MODEL_PROVIDERS[id] || RESERVED_PROVIDER_IDS.has(id)) throw new Error(`provider id "${id}" is reserved by a built-in provider`);
}

function parseJsonMapping(value, who) {
  if (value == null || value === '') return null;
  let mapping = value;
  if (typeof value === 'string') {
    try { mapping = JSON.parse(value); } catch (e) { throw new Error(`${who}: API mapping is not valid JSON: ${e.message}`); }
  }
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) throw new Error(`${who}: API mapping must be a JSON object`);
  const pathField = (v, name) => { if (typeof v !== 'string' || !v.trim()) throw new Error(`${who}: ${name} must be a non-empty string`); };
  const statusList = (v, name) => { if (!Array.isArray(v) || !v.length || v.some((x) => typeof x !== 'string' || !x.trim())) throw new Error(`${who}: ${name} must be a non-empty list of status strings`); };
  const checkPoll = (poll, name) => {
    if (!poll || typeof poll !== 'object' || Array.isArray(poll)) throw new Error(`${who}: ${name} must be an object`);
    for (const k of ['path', 'statusPath', 'resultPath', 'errorPath', 'progressPath']) if (poll[k] !== undefined) pathField(poll[k], `${name}.${k}`);
    for (const k of ['success', 'failure']) if (poll[k] !== undefined) statusList(poll[k], `${name}.${k}`);
  };
  if (mapping.auth !== undefined) {
    if (!mapping.auth || typeof mapping.auth !== 'object' || Array.isArray(mapping.auth)) throw new Error(`${who}: API mapping auth must be an object`);
    if (mapping.auth.header !== undefined && (typeof mapping.auth.header !== 'string' || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(mapping.auth.header))) throw new Error(`${who}: API mapping auth.header must be an HTTP header name`);
    if (mapping.auth.prefix !== undefined && typeof mapping.auth.prefix !== 'string') throw new Error(`${who}: API mapping auth.prefix must be a string`);
  }
  if (mapping.taskIdPath !== undefined) pathField(mapping.taskIdPath, 'mapping.taskIdPath');
  if (mapping.poll !== undefined) checkPoll(mapping.poll, 'mapping.poll');
  let kinds = 0;
  for (const kind of ['text', 'image']) {
    const spec = mapping[kind];
    if (spec === undefined) continue;
    kinds++;
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error(`${who}: mapping.${kind} must be an object`);
    pathField(spec.path, `mapping.${kind}.path`);
    if (spec.body !== undefined && (!spec.body || typeof spec.body !== 'object')) throw new Error(`${who}: mapping.${kind}.body must be a JSON object or array`);
    if (spec.poll !== undefined) checkPoll(spec.poll, `mapping.${kind}.poll`);
  }
  if (!kinds) throw new Error(`${who}: API mapping needs a text and/or image request`);
  return mapping;
}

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
  const p = providerDef(id, cfg);
  if (!p) return { key: null, source: null };
  const saved = p.custom ? cfg.modelProviders?.[id]?.key : cfg.providers?.[id]?.key;
  for (const e of p.env) if (process.env[e]) return { key: process.env[e], source: e };
  if (saved) return { key: saved, source: 'settings' };
  return { key: null, source: null };
}

/** Base URL for a provider; built-ins may override it with their baseUrlEnv. */
export function modelBaseUrl(id, cfg = readConfig()) {
  const p = providerDef(id, cfg);
  if (!p) throw new Error(`unknown model provider "${id}" (one of ${knownProviderIds(cfg).join(', ')})`);
  if (p.custom) return String(p.baseUrl || '').replace(/\/+$/, '');
  const fromEnv = p.baseUrlEnv ? process.env[p.baseUrlEnv] : null;
  return String(fromEnv || p.baseUrl).replace(/\/+$/, '');
}

function providerMode(p, wanted) {
  if (!p.modes?.length) return { mode: null, defaultModel: p.model };
  const mode = p.modes.find((m) => m.id === wanted) || p.modes.find((m) => m.id === p.defaultMode) || p.modes[0];
  return { mode: mode.id, defaultModel: mode.model || p.model };
}

function providerSettings(id, p, cfg) {
  const saved = p.custom ? (cfg.modelProviders?.[id] || {}) : (cfg.providers?.[id] || {});
  const { mode, defaultModel } = providerMode(p, saved.mode);
  return { saved, mode, defaultModel, model: saved.model || defaultModel };
}

function pickDefaultProvider(cfg, defs = providerDefs(cfg)) {
  const ready = [];
  let wanted = null;
  const want = cfg.defaults?.model;
  for (const id of Object.keys(defs)) {
    const configured = !!modelKeyFor(id, cfg).key;
    if (configured) ready.push(id);
    if (id === want && configured) wanted = id;
  }
  return wanted || ready[0] || null;
}

/** What the app may see: which model providers are ready, modes and model defaults. Never the keys. */
export function listModelProviders() {
  const cfg = readConfig();
  const defs = providerDefs(cfg);
  const list = Object.entries(defs).map(([id, p]) => {
    const { key, source } = modelKeyFor(id, cfg);
    const { mode, defaultModel, model } = providerSettings(id, p, cfg);
    const row = {
      id, name: p.name, blurb: p.blurb, site: p.site, env: p.env,
      configured: !!key, source, hint: key ? '…' + key.slice(-4) : null,
      model, defaultModel, mode,
      modes: (p.modes || []).map((m) => ({ id: m.id, name: m.name, model: m.model })),
      custom: !!p.custom,
    };
    if (p.custom) { row.protocol = p.protocol; row.baseUrl = p.baseUrl; row.mapping = p.mapping || null; }
    return row;
  });
  return { providers: list, defaults: { model: pickDefaultProvider(cfg, defs) }, configFile: CONFIG_FILE };
}

/** Save a built-in provider's settings or a custom provider definition. An empty key removes the saved key. */
export async function saveModelProvider(id, patch = {}) {
  const cleanId = String(id || '').trim();
  const cfg = readConfig();
  cfg.providers = cfg.providers || {};
  cfg.modelProviders = cfg.modelProviders || {};
  const builtIn = MODEL_PROVIDERS[cleanId];
  const existingCustom = cfg.modelProviders[cleanId];
  const creatingCustom = !builtIn && !existingCustom && ['name', 'protocol', 'baseUrl', 'mapping'].some((k) => patch[k] !== undefined);
  if (!builtIn && !existingCustom && !creatingCustom) {
    throw new Error(`unknown model provider "${cleanId}" (one of ${knownProviderIds(cfg).join(', ')})`);
  }
  if (patch.remove) {
    if (builtIn) throw new Error(`cannot remove built-in model provider "${cleanId}"`);
    delete cfg.modelProviders[cleanId];
    if (cfg.defaults?.model === cleanId) delete cfg.defaults.model;
    await writeConfig(cfg);
    return listModelProviders();
  }
  if (builtIn) {
    const p = builtIn;
    const cur = { ...(cfg.providers[cleanId] || {}) };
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
    cfg.providers[cleanId] = cur;
    if (patch.defaultFor === 'model') { cfg.defaults = cfg.defaults || {}; cfg.defaults.model = cleanId; }
    await writeConfig(cfg);
    return listModelProviders();
  }
  if (!existingCustom) validateCustomId(cleanId);
  const cur = { ...(existingCustom || {}) };
  const who = cur.name || cleanId;
  if (typeof patch.name === 'string') { const name = patch.name.trim(); if (name) cur.name = name; else delete cur.name; }
  if (typeof patch.protocol === 'string') {
    const protocol = patch.protocol.trim();
    if (!CUSTOM_PROTOCOLS.includes(protocol)) throw new Error(`${cur.name || cleanId}: unknown protocol "${protocol}" (one of ${CUSTOM_PROTOCOLS.join(', ')})`);
    cur.protocol = protocol;
  }
  if (typeof patch.baseUrl === 'string') {
    const raw = patch.baseUrl.trim().replace(/\/+$/, '');
    if (!raw) delete cur.baseUrl;
    else {
      let u;
      try { u = new URL(raw); } catch { throw new Error(`${cur.name || cleanId}: base URL "${raw}" is not a valid URL`); }
      if (!/^https?:$/.test(u.protocol)) throw new Error(`${cur.name || cleanId}: base URL must start with http:// or https://`);
      cur.baseUrl = raw;
    }
  }
  if (typeof patch.model === 'string') { if (patch.model.trim()) cur.model = patch.model.trim(); else delete cur.model; }
  if (typeof patch.key === 'string') { if (patch.key.trim()) cur.key = patch.key.trim(); else delete cur.key; }
  if (typeof patch.env === 'string') {
    const env = patch.env.trim();
    if (!env) delete cur.env;
    else {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(env)) throw new Error(`${cur.name || cleanId}: environment variable "${env}" is not a valid name`);
      cur.env = env;
    }
  }
  if (patch.mapping !== undefined) {
    const mapping = parseJsonMapping(patch.mapping, `custom provider "${who}"`);
    if (mapping) cur.mapping = mapping; else delete cur.mapping;
  }
  if (!cur.name) cur.name = cleanId;
  if (!cur.protocol) cur.protocol = 'http';
  if (!CUSTOM_PROTOCOLS.includes(cur.protocol)) throw new Error(`${cur.name}: unknown protocol "${cur.protocol}" (one of ${CUSTOM_PROTOCOLS.join(', ')})`);
  if (!cur.baseUrl) throw new Error(`custom provider "${cur.name}" needs a base URL`);
  if (!cur.model) throw new Error(`custom provider "${cur.name}" needs a default model or endpoint id`);
  cfg.modelProviders[cleanId] = cur;
  if (patch.defaultFor === 'model') { cfg.defaults = cfg.defaults || {}; cfg.defaults.model = cleanId; }
  await writeConfig(cfg);
  return listModelProviders();
}

/**
 * Resolve which provider, key, mode and model a generation request uses. Throws clear errors
 * naming the provider and the missing key or environment variable.
 */
export function resolveModelTarget({ provider, model, mode } = {}, cfg = readConfig()) {
  const defs = providerDefs(cfg);
  const id = provider || pickDefaultProvider(cfg, defs) || 'tripo';
  const p = defs[id];
  if (!p) throw new Error(`unknown model provider "${id}" (one of ${Object.keys(defs).join(', ')})`);
  const { key, source } = modelKeyFor(id, cfg);
  if (!key) throw new Error(`${p.name} has no API key. Add one in cosprite under Providers → 3D model providers${p.env.length ? `, or set ${p.env.join(' or ')}` : ''}.`);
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
  return { id, provider: p, key, source, model: selectedModel, mode: selectedMode, baseUrl: modelBaseUrl(id, cfg) };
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
    const err = new Error(p.modes?.some((m) => m.id === 'low-poly')
      ? `${p.name} supports --face-limit only in low-poly mode (use --mode low-poly)`
      : `${p.name} does not support --face-limit`);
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
// Generic HTTP handlers (custom providers with JSON templates)

const OMIT = Symbol('omit');

function jsonPath(obj, path) {
  if (!path) return obj;
  let cur = obj;
  for (const seg of String(path).match(/[^.[\]]+/g) || []) {
    if (cur == null) return undefined;
    cur = cur[seg];
  }
  return cur;
}

function renderTemplate(value, vars) {
  if (Array.isArray(value)) {
    return value.map((v) => renderTemplate(v, vars)).filter((v) => v !== OMIT);
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const rendered = renderTemplate(v, vars);
      if (rendered !== OMIT) out[k] = rendered;
    }
    return out;
  }
  if (typeof value !== 'string') return value;
  const whole = value.match(/^\{\{\s*([\w]+)\s*\}\}$/);
  if (whole) {
    const v = vars[whole[1]];
    return v === undefined || v === null || v === '' ? OMIT : v;
  }
  return value.replace(/\{\{\s*([\w]+)\s*\}\}/g, (_, k) => {
    const v = vars[k];
    return v === undefined || v === null ? '' : String(v);
  });
}

function renderUrl(template, vars) {
  return String(template).replace(/\{\{\s*([\w]+)\s*\}\}/g, (_, k) => encodeURIComponent(vars[k] == null ? '' : String(vars[k])));
}

function resolveEndpoint(baseUrl, pathOrUrl) {
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  return `${baseUrl}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;
}

function resolveResultUrl(baseUrl, raw) {
  if (typeof raw !== 'string') return null;
  const url = raw.trim();
  if (!url) return null;
  if (/^https?:\/\//i.test(url)) return url;
  try { return new URL(url, baseUrl.endsWith('/') ? baseUrl : baseUrl + '/').toString(); } catch { return null; }
}

function httpMapping(p) {
  const m = p.mapping;
  if (!m) {
    return {
      auth: { header: 'Authorization', prefix: 'Bearer ' },
      taskIdPath: DEFAULT_HTTP_MAPPING.taskIdPath,
      text: DEFAULT_HTTP_MAPPING.text,
      image: DEFAULT_HTTP_MAPPING.image,
      poll: DEFAULT_HTTP_MAPPING.poll,
    };
  }
  return {
    auth: { header: 'Authorization', prefix: 'Bearer ', ...(m.auth || {}) },
    taskIdPath: m.taskIdPath || 'id',
    text: m.text,
    image: m.image,
    poll: { ...DEFAULT_HTTP_MAPPING.poll, ...(m.poll || {}) },
  };
}

function httpPollConfig(p, kind) {
  const mapping = httpMapping(p);
  const kindConfig = mapping[kind] || {};
  return { ...mapping.poll, ...(kindConfig.poll || {}) };
}

function authHeaders(auth, key) {
  if (!key || !auth?.header) return {};
  return { [auth.header]: `${auth.prefix || ''}${key}` };
}

function httpFailureMessage(response, poll) {
  const picked = poll.errorPath ? jsonPath(response, poll.errorPath)
    : (jsonPath(response, 'error') ?? jsonPath(response, 'message') ?? jsonPath(response, 'detail'));
  if (picked == null) return '';
  if (typeof picked === 'string') return picked;
  if (typeof picked.message === 'string') return picked.message;
  return JSON.stringify(picked);
}

async function httpCreateTask({ provider: p, key, baseUrl, prompt, ref, model, texture, pbr, faceLimit, status, f }) {
  const mapping = httpMapping(p);
  const kind = ref ? 'image' : 'text';
  const spec = mapping[kind];
  if (!spec?.path) {
    const err = new Error(`${p.name} has no ${kind}-to-3D request mapping`);
    err.stage = 'prepare';
    throw err;
  }
  const vars = {
    prompt: prompt || undefined,
    model: model || undefined,
    texture: !!texture,
    pbr: !!pbr,
    faceLimit: faceLimit ?? undefined,
    image_data_url: ref ? dataUri(ref) : undefined,
    image_base64: ref ? Buffer.from(ref.bytes).toString('base64') : undefined,
    image_mime: ref?.mime,
    image_name: ref?.name,
  };
  const body = renderTemplate(spec.body ?? {}, vars);
  const headers = { 'content-type': 'application/json', ...authHeaders(mapping.auth, key) };
  const url = resolveEndpoint(baseUrl, renderUrl(spec.path, vars));
  status(`asking ${p.name} (${model || spec.path})`);
  const created = await responseJson(await f(url, { method: 'POST', headers, body: JSON.stringify(body) }), p.name);
  const params = { texture, pbr, ...(faceLimit != null ? { face_limit: faceLimit } : {}) };
  const taskId = jsonPath(created, mapping.taskIdPath);
  if (taskId == null || String(taskId).trim() === '') {
    const poll = httpPollConfig(p, kind);
    const direct = resolveResultUrl(baseUrl, jsonPath(created, poll.resultPath));
    if (direct) {
      return { taskId: 'direct', model, params, result: { status: 'success', resultUrl: direct, missing: `no model URL at "${poll.resultPath}"`, expired: false } };
    }
    throw apiError(`${p.name}: response has no task id at "${mapping.taskIdPath}" or model URL at "${poll.resultPath}"`);
  }
  return { taskId: String(taskId), model, params, poll: { kind } };
}

async function httpPollTask({ provider: p, key, baseUrl, taskId, state, model, f }) {
  const mapping = httpMapping(p);
  const kind = state?.kind || 'text';
  const poll = httpPollConfig(p, kind);
  const url = resolveEndpoint(baseUrl, renderUrl(poll.path, { taskId, model: model || undefined }));
  const response = await responseJson(await f(url, { headers: authHeaders(mapping.auth, key) }), p.name);
  const rawStatus = jsonPath(response, poll.statusPath);
  const statusText = rawStatus == null ? '' : String(rawStatus);
  const norm = statusText.toLowerCase();
  const successes = (poll.success || []).map((s) => String(s).toLowerCase());
  const failures = (poll.failure || []).map((s) => String(s).toLowerCase());
  if (successes.includes(norm)) {
    return { status: 'success', resultUrl: resolveResultUrl(baseUrl, jsonPath(response, poll.resultPath)), missing: `no model URL at "${poll.resultPath}"`, expired: false };
  }
  if (failures.includes(norm)) {
    const why = httpFailureMessage(response, poll);
    return { status: 'failed', message: `${statusText}${why ? `: ${why}` : ''}` };
  }
  let progress;
  if (poll.progressPath) {
    const raw = jsonPath(response, poll.progressPath);
    const num = Number(raw);
    if (Number.isFinite(num)) progress = num;
  }
  return { status: 'pending', state: statusText || 'running', ...(progress != null ? { progress } : {}) };
}

// ---------------------------------------------------------------------------------------
// Network hook (tests swap this out; nothing in the test suite calls a provider for real).

let fetchImpl = (...a) => fetch(...a);
/** Tests swap the network out. */
export function setFetch(fn) { fetchImpl = fn || ((...a) => fetch(...a)); }
export function getFetch() { return fetchImpl; }
