// 3D model generation: a text prompt or a project image becomes a GLB through a BYOK provider
// (Tripo), saved into the project under the engine's models folder with a provenance sidecar.
//
//   text prompt  → POST /generation/text-to-model → poll GET /tasks/{id} → download model_url
//   image ref    → POST /files (multipart) → POST /generation/image-to-model → poll → download
//
// Raw downloads are kept in `generated/` so a paid generation is never lost. The provenance file
// `<model>.source.json` records what was asked, the provider, model, task id and validation
// checks; it never holds the API key or the signed download URL (signed URLs expire).
import fsp from 'node:fs/promises';
import path from 'node:path';
import { loadMesh } from '../../shared/mesh/model.js';
import { validateMesh } from '../../shared/mesh/validate.js';
import { MODEL_PROVIDERS, modelKeyFor, readConfig, modelBaseUrl, getFetch } from './providers3d.mjs';
import { slug, unique } from './pipeline.mjs';

const MAX_PROMPT = 1024;
const MAX_IMAGE = 20 * 1024 * 1024;
const PENDING = new Set(['queued', 'running']);
const FAILED = new Set(['failed', 'expired', 'cancelled', 'banned']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);

/** Keep paths inside the project. */
function inside(root, rel) {
  const abs = path.resolve(root, String(rel || ''));
  if (abs !== root && !abs.startsWith(root + path.sep)) throw Object.assign(new Error('path escapes the project'), { status: 400 });
  return abs;
}
const relOf = (root, abs) => path.relative(root, abs).split(path.sep).join('/');

async function writeFile(abs, data) {
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, data);
}

async function keepRaw(root, name, buffer, ext = 'glb') {
  const abs = unique(root, `generated/${name}-${stamp()}.${ext}`);
  await writeFile(abs, buffer);
  return relOf(root, abs);
}

/** Parse a Tripo JSON reply, turning HTTP failures and non-zero `code` values into clear errors. */
async function asJson(res, who) {
  const text = await res.text();
  let j; try { j = JSON.parse(text); } catch { j = null; }
  if (!res.ok) {
    const msg = j?.message || j?.error?.message || (typeof j?.error === 'string' ? j.error : null) || text.slice(0, 300) || res.statusText;
    const hint = j?.suggestion ? ` — ${j.suggestion}` : '';
    if (j?.code != null) throw new Error(`${who}: error ${j.code} ${msg}${hint} (HTTP ${res.status})`);
    throw new Error(`${who}: HTTP ${res.status} ${msg}${hint}`);
  }
  if (j && j.code != null && j.code !== 0) {
    const hint = j.suggestion ? ` — ${j.suggestion}` : '';
    throw new Error(`${who}: error ${j.code} ${j.message || 'request failed'}${hint}`);
  }
  return j;
}

/** A GLB must start with 'glTF', version 2, and declare no more bytes than we received. */
export function checkGlbHeader(bytes) {
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
  if (bytes.length < 20) throw new Error('downloaded file is too small to be a GLB');
  if (bytes.toString('ascii', 0, 4) !== 'glTF') throw new Error('downloaded file is not a GLB (bad magic)');
  const version = bytes.readUInt32LE(4);
  if (version !== 2) throw new Error(`unsupported GLB version ${version}`);
  const declared = bytes.readUInt32LE(8);
  if (declared > bytes.length) throw new Error(`GLB is truncated (declares ${declared} bytes, got ${bytes.length})`);
  return { version, declared };
}

function mimeFor(file) {
  const ext = path.extname(String(file)).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  throw new Error(`reference image must be PNG, JPEG or WebP (got ${path.basename(String(file))})`);
}

/** A task that was accepted by Tripo cannot be replayed: say so instead of looping or retrying. */
function submitted(taskId, message) {
  return new Error(`${message} Tripo task ${taskId} was already submitted; check its status or re-run explicitly once, never retry blindly.`);
}

/**
 * Generate one 3D model.
 * @param {{root:string, folders?:Record<string,string>, onStatus?:(s:string)=>void}} ctx
 * @param {{prompt?:string, ref?:string, out?:string, name?:string, provider?:string, model?:string,
 *   texture?:boolean, pbr?:boolean, faceLimit?:number|string, pollEvery?:number, timeoutMs?:number}} o
 * @returns {Promise<{path:string, source:string, raw:string, provider:string, model:string, size:number,
 *   triangles:number, checks:{ok:boolean, errors:Array, warnings:Array}, bounds:object}>}
 */
export async function genModel(ctx, o = {}) {
  const status = ctx.onStatus || (() => {});
  const root = ctx.root;
  const f = getFetch();
  const id = o.provider || 'tripo';
  const p = MODEL_PROVIDERS[id];
  if (!p) throw new Error(`unknown model provider "${id}" (one of ${Object.keys(MODEL_PROVIDERS).join(', ')})`);

  const cfg = readConfig();
  const { key } = modelKeyFor(id, cfg);
  if (!key) throw new Error(`${p.name} has no API key. Add one in cosprite under Providers → 3D model providers, or set ${p.env[0]}.`);
  const model = o.model || cfg.providers?.[id]?.model || p.model;
  const baseUrl = modelBaseUrl(id);

  const prompt = typeof o.prompt === 'string' ? o.prompt.trim() : '';
  const hasRef = typeof o.ref === 'string' && o.ref.trim() !== '';
  if (!hasRef && !prompt) throw new Error('give a prompt or a reference image (--ref) for 3D generation');
  if (prompt.length > MAX_PROMPT) throw new Error(`prompt is ${prompt.length} characters; Tripo accepts at most ${MAX_PROMPT}`);

  const texture = o.texture !== false && o.texture !== 'false';
  // Tripo forces texture back on whenever pbr=true, so turning texture off turns pbr off too.
  const pbr = texture && o.pbr !== false && o.pbr !== 'false';
  const params = { model, texture, pbr };
  if (o.faceLimit != null && o.faceLimit !== '') {
    const n = Number(o.faceLimit);
    if (!Number.isInteger(n) || n < 1) throw new Error('face-limit must be a positive integer');
    params.face_limit = n;
  }

  const auth = { Authorization: `Bearer ${key}` };
  let input, refAbs = null;

  if (hasRef) {
    refAbs = inside(root, o.ref);
    let bytes;
    try { bytes = await fsp.readFile(refAbs); }
    catch (e) { throw new Error(`cannot read reference image ${o.ref}: ${e.code === 'ENOENT' ? 'file not found' : e.message}`); }
    if (bytes.length > MAX_IMAGE) throw new Error(`reference image is ${(bytes.length / 1048576).toFixed(1)} MB; Tripo accepts at most 20 MB`);
    const mime = mimeFor(refAbs);
    status(`uploading ${relOf(root, refAbs)} to ${p.name}`);
    const fd = new FormData();
    fd.append('file', new Blob([bytes], { type: mime }), path.basename(refAbs));
    let up;
    try { up = await asJson(await f(`${baseUrl}/files`, { method: 'POST', headers: auth, body: fd }), p.name); }
    catch (e) { throw new Error(`uploading the reference image failed: ${e.message}`); }
    const fileToken = up?.data?.file_token ?? up?.file_token;
    if (!fileToken) throw new Error(`${p.name} did not return a file_token for the uploaded reference image`);
    input = { input: fileToken, ...params };
  } else {
    input = { prompt, ...params };
  }

  status(`asking ${p.name} (${model})`);
  const endpoint = hasRef ? '/generation/image-to-model' : '/generation/text-to-model';
  let created;
  try {
    created = await asJson(await f(`${baseUrl}${endpoint}`, {
      method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(input),
    }), p.name);
  } catch (e) {
    if (/^Tripo: /.test(e.message)) throw new Error(`creating the ${p.name} task failed: ${e.message}`);
    throw new Error(`creating the ${p.name} task failed: ${e.message}. The request may have reached ${p.name}; check its task list before submitting again.`);
  }
  const taskId = created?.data?.task_id ?? created?.task_id;
  if (!taskId) throw new Error(`${p.name} did not return a task id`);

  // Poll the task. `pollEvery` and `timeoutMs` are tunables, not part of the CLI surface.
  const every = Number.isFinite(o.pollEvery) && o.pollEvery >= 0 ? o.pollEvery : 2000;
  const timeout = Number.isFinite(o.timeoutMs) && o.timeoutMs > 0 ? o.timeoutMs : 300000;
  const started = Date.now();
  let delay = every, task;
  for (;;) {
    let polled;
    try {
      polled = await asJson(await f(`${baseUrl}/tasks/${encodeURIComponent(taskId)}`, { headers: auth }), p.name);
    } catch (e) { throw submitted(taskId, `checking the ${p.name} task failed: ${e.message}.`); }
    const d = polled?.data ?? polled;
    const st = d?.status;
    if (st === 'success') { task = d; break; }
    if (FAILED.has(st)) {
      const why = d?.error?.message || d?.message || (typeof d?.error === 'string' ? d.error : null) || st;
      throw submitted(taskId, `${p.name} task ${st}: ${why}.`);
    }
    if (!PENDING.has(st) && st != null) throw submitted(taskId, `${p.name} task reported an unexpected status "${st}".`);
    if (d?.progress != null) status(`${p.name} ${st || 'running'}… ${d.progress}%`);
    else status(`${p.name} ${st || 'running'}… ${Math.round((Date.now() - started) / 1000)}s`);
    if (Date.now() - started >= timeout) throw submitted(taskId, `waiting for the ${p.name} task timed out after ${Math.round(timeout / 1000)}s.`);
    await sleep(delay);
    delay = Math.min(Math.max(1, Math.round(delay * 1.5)), 5000);
  }

  const modelUrl = task?.output?.model_url;
  if (!modelUrl) {
    const expired = task?.files_expired ? ' (its output files expired)' : '';
    throw submitted(taskId, `${p.name} task succeeded but returned no model_url${expired}.`);
  }

  // Download from the signed URL without sending our key, and persist it immediately.
  let bytes;
  try {
    const dl = await f(modelUrl, { redirect: 'follow' });
    if (!dl.ok) throw new Error(`HTTP ${dl.status} ${dl.statusText}`.trim());
    bytes = Buffer.from(await dl.arrayBuffer());
  } catch (e) { throw submitted(taskId, `downloading the generated model failed: ${e.message}.`); }
  try { checkGlbHeader(bytes); }
  catch (e) { throw submitted(taskId, `the downloaded model is not a valid GLB: ${e.message}.`); }

  const name = slug(o.name || prompt || path.basename(refAbs || '', path.extname(refAbs || '')), 'model');
  const raw = await keepRaw(root, name, bytes, 'glb');

  let mesh;
  try { mesh = loadMesh(bytes); }
  catch (e) { throw submitted(taskId, `the downloaded GLB could not be read: ${e.message}. The raw download is at ${raw}.`); }
  const checks = validateMesh(mesh);

  const outRel = o.out ? (/\.glb$/i.test(o.out) ? o.out : `${o.out}.glb`) : `${ctx.folders?.models || 'models'}/${name}.glb`;
  const outAbs = unique(root, outRel);
  await writeFile(outAbs, bytes);
  const modelRel = relOf(root, outAbs);
  const sourceRel = modelRel.replace(/\.glb$/i, '.source.json');

  const source = {
    format: 'cosprite/source@1',
    kind: 'model',
    provider: id,
    model,
    ...(hasRef ? { ref: relOf(root, refAbs) } : {}),
    ...(prompt ? { prompt } : {}),
    taskId,
    raw,
    createdAt: new Date().toISOString(),
    params: {
      texture, pbr,
      ...(params.face_limit != null ? { face_limit: params.face_limit } : {}),
    },
    checks,
  };
  await writeFile(inside(root, sourceRel), JSON.stringify(source, null, 2) + '\n');

  status(`saved ${modelRel}`);
  return {
    path: modelRel,
    source: sourceRel,
    raw,
    provider: id,
    model,
    size: bytes.length,
    triangles: checks.stats.triangles,
    bounds: checks.stats.bounds,
    checks: { ok: checks.ok, errors: checks.errors, warnings: checks.warnings },
  };
}
