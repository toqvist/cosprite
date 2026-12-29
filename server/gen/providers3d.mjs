// 3D model generation connectors (BYOK). Tripo is the first provider: text or image in, a
// textured GLB out. Keys come from the environment (TRIPO_API_KEY) or from the same
// ~/.cosprite/providers.json the image providers use (written by the app's settings, mode 600).
// Keys never leave this machine except to Tripo, and the browser only ever sees which provider is
// ready and the last four characters of its key.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const HOME = process.env.COSPRITE_HOME || process.env.STUDIO_HOME || path.join(os.homedir(), '.cosprite');
export const CONFIG_FILE = path.join(HOME, 'providers.json');

/**
 * The 3D model providers. `model` is the default generation model; it can be changed in the
 * settings or per request (Tripo requires an explicit model id on every generation call).
 * Each Tripo generation spends the user's credits; the H3.5 default costs about 30-40 credits.
 */
export const MODEL_PROVIDERS = {
  tripo: {
    name: 'Tripo',
    env: ['TRIPO_API_KEY'],
    site: 'https://developers.tripo3d.ai/en/keys',
    baseUrl: 'https://openapi.tripo3d.ai/v3',
    model: 'v3.5-20261108',
    blurb: 'Text- or image-to-3D models (Tripo H3.5). Each generation spends Tripo credits: about 30–40 for the default model before options.',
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

/** Base URL for a provider, overridable with TRIPO_BASE_URL (for tests or a China site). */
export function modelBaseUrl(id) {
  const p = MODEL_PROVIDERS[id];
  if (!p) throw new Error(`unknown model provider "${id}" (one of ${Object.keys(MODEL_PROVIDERS).join(', ')})`);
  const fromEnv = process.env[p.env[0].replace(/_API_KEY$/, '_BASE_URL')];
  return String(fromEnv || p.baseUrl).replace(/\/+$/, '');
}

/** What the app may see: which model providers are ready and their default model. Never the keys. */
export function listModelProviders() {
  const cfg = readConfig();
  const list = Object.entries(MODEL_PROVIDERS).map(([id, p]) => {
    const { key, source } = modelKeyFor(id, cfg);
    const saved = cfg.providers?.[id] || {};
    return {
      id, name: p.name, blurb: p.blurb, site: p.site, env: p.env,
      configured: !!key, source, hint: key ? '…' + key.slice(-4) : null,
      model: saved.model || p.model,
    };
  });
  const ready = list.filter((p) => p.configured);
  const want = cfg.defaults?.model;
  const pick = want && list.find((p) => p.id === want && p.configured) ? want : ready[0]?.id || null;
  return { providers: list, defaults: { model: pick }, configFile: CONFIG_FILE };
}

/** Save a key and/or default model id for a model provider. An empty key removes the saved key. */
export async function saveModelProvider(id, patch = {}) {
  if (!MODEL_PROVIDERS[id]) throw new Error(`unknown model provider "${id}" (one of ${Object.keys(MODEL_PROVIDERS).join(', ')})`);
  const cfg = readConfig();
  cfg.providers = cfg.providers || {};
  const cur = { ...(cfg.providers[id] || {}) };
  if (typeof patch.key === 'string') { if (patch.key.trim()) cur.key = patch.key.trim(); else delete cur.key; }
  if (typeof patch.model === 'string') { if (patch.model.trim()) cur.model = patch.model.trim(); else delete cur.model; }
  cfg.providers[id] = cur;
  if (patch.defaultFor === 'model') { cfg.defaults = cfg.defaults || {}; cfg.defaults.model = id; }
  await writeConfig(cfg);
  return listModelProviders();
}

// ---------------------------------------------------------------------------------------
// Network hook (tests swap this out; nothing in the test suite calls Tripo for real).

let fetchImpl = (...a) => fetch(...a);
/** Tests swap the network out. */
export function setFetch(fn) { fetchImpl = fn || ((...a) => fetch(...a)); }
export function getFetch() { return fetchImpl; }
