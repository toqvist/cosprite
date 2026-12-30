// Generic 3D model generation providers (BYOK). A provider is a user-defined HTTP JSON API stored
// in ~/.cosprite/providers.json with its own base URL, default model, key lookup and request/poll
// mapping; pipeline3d.mjs runs the shared flow (validate input, create task, poll, download GLB,
// write raw copy and provenance). Keys come from the environment or from the settings file (mode
// 600). Keys never leave this machine except to their provider, and the browser only ever sees
// which provider is ready and the last four characters of its key.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const HOME = process.env.COSPRITE_HOME || process.env.STUDIO_HOME || path.join(os.homedir(), '.cosprite');
export const CONFIG_FILE = path.join(HOME, 'providers.json');

const dataUri = (ref) => `data:${ref.mime};base64,${Buffer.from(ref.bytes).toString('base64')}`;
const apiError = (message) => Object.assign(new Error(message), { apiResponse: true });

const RESERVED_PROVIDER_IDS = new Set(['openai', 'gemini', 'codex', 'replicate']);
const DEFAULT_HTTP_MAPPING = {
  taskIdPath: 'id',
  text: { path: '/text-to-3d', body: { prompt: '{{prompt}}', model: '{{model}}' } },
  image: { path: '/image-to-3d', body: { image_url: '{{image_data_url}}', model: '{{model}}' } },
  poll: { path: '/tasks/{{taskId}}', statusPath: 'status', success: ['succeeded'], failure: ['failed'], resultPath: 'result.url' },
};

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

function providerDef(id, cfg = readConfig()) {
  const entry = cfg.modelProviders?.[id];
  if (!entry) return null;
  return {
    name: entry.name || id,
    env: entry.env ? [entry.env] : [],
    baseUrl: String(entry.baseUrl || '').replace(/\/+$/, ''),
    model: entry.model || '',
    blurb: 'Generic 3D provider. Each generation is billed at this provider\'s own prices; cosprite does not know or estimate the cost.',
    mapping: entry.mapping || null,
    createTask: httpCreateTask,
    pollTask: httpPollTask,
  };
}

function providerDefs(cfg = readConfig()) {
  const defs = {};
  for (const id of Object.keys(cfg.modelProviders || {})) defs[id] = providerDef(id, cfg);
  return defs;
}

const knownProviderIds = (cfg = readConfig()) => Object.keys(cfg.modelProviders || {});

function validateProviderId(id) {
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)) throw new Error(`provider id "${id}" must be 1-32 lowercase letters, digits, hyphens or underscores`);
  if (RESERVED_PROVIDER_IDS.has(id)) throw new Error(`provider id "${id}" is reserved by another provider`);
}

/** The API key for a 3D provider: the environment first, then the saved settings. */
export function modelKeyFor(id, cfg = readConfig()) {
  const p = providerDef(id, cfg);
  if (!p) return { key: null, source: null };
  const saved = cfg.modelProviders?.[id]?.key;
  for (const e of p.env) if (process.env[e]) return { key: process.env[e], source: e };
  if (saved) return { key: saved, source: 'settings' };
  return { key: null, source: null };
}

/** Base URL for a provider. */
export function modelBaseUrl(id, cfg = readConfig()) {
  const p = providerDef(id, cfg);
  if (!p) {
    const known = knownProviderIds(cfg);
    throw new Error(`unknown model provider "${id}"${known.length ? ` (one of ${known.join(', ')})` : ''}`);
  }
  return p.baseUrl;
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

/** What the app may see: which 3D providers are ready, their model and mapping. Never the keys. */
export function listModelProviders() {
  const cfg = readConfig();
  const defs = providerDefs(cfg);
  const list = Object.entries(defs).map(([id, p]) => {
    const { key, source } = modelKeyFor(id, cfg);
    return {
      id, name: p.name, blurb: p.blurb, env: p.env,
      configured: !!key, source, hint: key ? '…' + key.slice(-4) : null,
      model: p.model, baseUrl: p.baseUrl, mapping: p.mapping || null,
    };
  });
  return { providers: list, defaults: { model: pickDefaultProvider(cfg, defs) }, configFile: CONFIG_FILE };
}

/** Add or update a generic 3D provider, or remove it. An empty key removes the saved key. */
export async function saveModelProvider(id, patch = {}) {
  const cleanId = String(id || '').trim();
  const cfg = readConfig();
  cfg.modelProviders = cfg.modelProviders || {};
  const existing = cfg.modelProviders[cleanId];
  if (patch.remove) {
    if (!existing) {
      const known = knownProviderIds(cfg);
      throw new Error(`unknown model provider "${cleanId}"${known.length ? ` (one of ${known.join(', ')})` : ''}`);
    }
    delete cfg.modelProviders[cleanId];
    if (cfg.defaults?.model === cleanId) delete cfg.defaults.model;
    await writeConfig(cfg);
    return listModelProviders();
  }
  const creating = !existing && ['name', 'baseUrl', 'mapping'].some((k) => patch[k] !== undefined);
  if (!existing && !creating) {
    const known = knownProviderIds(cfg);
    throw new Error(`unknown model provider "${cleanId}"${known.length ? ` (one of ${known.join(', ')})` : ''}`);
  }
  if (!existing) validateProviderId(cleanId);
  const cur = { ...(existing || {}) };
  const who = cur.name || cleanId;
  if (typeof patch.name === 'string') { const name = patch.name.trim(); if (name) cur.name = name; else delete cur.name; }
  if (typeof patch.baseUrl === 'string') {
    const raw = patch.baseUrl.trim().replace(/\/+$/, '');
    if (!raw) delete cur.baseUrl;
    else {
      let u;
      try { u = new URL(raw); } catch { throw new Error(`${who}: base URL "${raw}" is not a valid URL`); }
      if (!/^https?:$/.test(u.protocol)) throw new Error(`${who}: base URL must start with http:// or https://`);
      cur.baseUrl = raw;
    }
  }
  if (typeof patch.model === 'string') { if (patch.model.trim()) cur.model = patch.model.trim(); else delete cur.model; }
  if (typeof patch.key === 'string') { if (patch.key.trim()) cur.key = patch.key.trim(); else delete cur.key; }
  if (typeof patch.env === 'string') {
    const env = patch.env.trim();
    if (!env) delete cur.env;
    else {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(env)) throw new Error(`${who}: environment variable "${env}" is not a valid name`);
      cur.env = env;
    }
  }
  if (patch.mapping !== undefined) {
    const mapping = parseJsonMapping(patch.mapping, `3D provider "${who}"`);
    if (mapping) cur.mapping = mapping; else delete cur.mapping;
  }
  if (!cur.name) cur.name = cleanId;
  if (!cur.baseUrl) throw new Error(`3D provider "${cur.name}" needs a base URL`);
  if (!cur.model) throw new Error(`3D provider "${cur.name}" needs a default model or endpoint id`);
  cfg.modelProviders[cleanId] = cur;
  if (patch.defaultFor === 'model') { cfg.defaults = cfg.defaults || {}; cfg.defaults.model = cleanId; }
  await writeConfig(cfg);
  return listModelProviders();
}

/**
 * Resolve which provider, key and model a generation request uses. Throws clear errors
 * naming the provider and the missing key or environment variable.
 */
export function resolveModelTarget({ provider, model } = {}, cfg = readConfig()) {
  const defs = providerDefs(cfg);
  const known = Object.keys(defs);
  const id = provider || pickDefaultProvider(cfg, defs);
  if (!id) throw new Error('no 3D model provider is configured. Add one in cosprite under Providers → 3D model provider.');
  const p = defs[id];
  if (!p) throw new Error(`unknown model provider "${id}"${known.length ? ` (one of ${known.join(', ')})` : ''}`);
  const { key, source } = modelKeyFor(id, cfg);
  if (!key) throw new Error(`${p.name} has no API key. Add one in cosprite under Providers → 3D model provider${p.env.length ? `, or set ${p.env.join(' or ')}` : ''}.`);
  const selectedModel = model || p.model;
  if (!selectedModel) throw new Error(`${p.name} has no model configured`);
  return { id, provider: p, key, source, model: selectedModel, baseUrl: modelBaseUrl(id, cfg) };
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

// ---------------------------------------------------------------------------------------
// Generic HTTP handlers (JSON templates)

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
