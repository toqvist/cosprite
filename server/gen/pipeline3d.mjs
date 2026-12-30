// 3D model generation: a text prompt or a project image becomes a GLB through a BYOK provider
// (Tripo or fal Hyper3D), saved into the project under the engine's models folder with a
// provenance sidecar. Provider-specific request/poll shapes live in providers3d.mjs; this file
// runs the shared flow:
//
//   prompt or reference image → provider.createTask → provider.pollTask → download model URL
//
// Raw downloads are kept in `generated/` so a paid generation is never lost. The provenance file
// `<model>.source.json` records what was asked, the provider, model, mode, task id and validation
// checks; it never holds the API key or the signed download URL (signed URLs expire).
import fsp from 'node:fs/promises';
import path from 'node:path';
import { loadMesh } from '../../shared/mesh/model.js';
import { validateMesh } from '../../shared/mesh/validate.js';
import { resolveModelTarget, getFetch } from './providers3d.mjs';
import { slug, unique } from './pipeline.mjs';

const MAX_PROMPT = 1024;
const MAX_IMAGE = 20 * 1024 * 1024;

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

/** A task that was accepted by a provider cannot be replayed: say so instead of looping or retrying. */
function submitted(p, taskId, message) {
  return new Error(`${message} ${p.name} task ${taskId} was already submitted; check its status or re-run explicitly once, never retry blindly.`);
}

/**
 * Generate one 3D model.
 * @param {{root:string, folders?:Record<string,string>, onStatus?:(s:string)=>void}} ctx
 * @param {{prompt?:string, ref?:string, out?:string, name?:string, provider?:string, model?:string,
 *   mode?:string, texture?:boolean, pbr?:boolean, faceLimit?:number|string, pollEvery?:number,
 *   timeoutMs?:number}} o
 * @returns {Promise<{path:string, source:string, raw:string, provider:string, model:string,
 *   mode?:string, size:number, triangles:number, checks:{ok:boolean, errors:Array, warnings:Array},
 *   bounds:object}>}
 */
export async function genModel(ctx, o = {}) {
  const status = ctx.onStatus || (() => {});
  const root = ctx.root;
  const f = getFetch();
  const { id, provider: p, key, model, mode, baseUrl } = resolveModelTarget({
    provider: o.provider, model: o.model, mode: o.mode,
  });

  const prompt = typeof o.prompt === 'string' ? o.prompt.trim() : '';
  const hasRef = typeof o.ref === 'string' && o.ref.trim() !== '';
  if (!hasRef && !prompt) throw new Error('give a prompt or a reference image (--ref) for 3D generation');
  if (prompt.length > MAX_PROMPT) throw new Error(`prompt is ${prompt.length} characters; ${p.name} accepts at most ${MAX_PROMPT}`);

  const texture = o.texture !== false && o.texture !== 'false';
  const pbr = texture && o.pbr !== false && o.pbr !== 'false';
  let faceLimit;
  if (o.faceLimit != null && o.faceLimit !== '') {
    const n = Number(o.faceLimit);
    if (!Number.isInteger(n) || n < 1) throw new Error('face-limit must be a positive integer');
    faceLimit = n;
  }

  let ref = null, refAbs = null;
  if (hasRef) {
    refAbs = inside(root, o.ref);
    let bytes;
    try { bytes = await fsp.readFile(refAbs); }
    catch (e) { throw new Error(`cannot read reference image ${o.ref}: ${e.code === 'ENOENT' ? 'file not found' : e.message}`); }
    if (bytes.length > MAX_IMAGE) throw new Error(`reference image is ${(bytes.length / 1048576).toFixed(1)} MB; ${p.name} accepts at most 20 MB`);
    const mime = mimeFor(refAbs);
    ref = { bytes, mime, name: path.basename(refAbs), rel: relOf(root, refAbs) };
  }

  let created;
  try {
    created = await p.createTask({
      provider: p, key, baseUrl, model, mode, prompt, ref, texture, pbr, faceLimit, status, f,
    });
  } catch (e) {
    if (e.stage === 'upload' || e.stage === 'prepare') throw e;
    const detail = `creating the ${p.name} task failed: ${e.message}`;
    if (e.apiResponse) throw new Error(detail);
    throw new Error(`${detail}. The request may have reached ${p.name}; check its task list before submitting again.`);
  }
  const taskId = created?.taskId;
  if (!taskId) throw new Error(`${p.name} did not return a task id`);
  const usedModel = created?.model || model;

  let result = created?.result;
  if (!result) {
    // Poll the task. `pollEvery` and `timeoutMs` are tunables, not part of the CLI surface.
    const every = Number.isFinite(o.pollEvery) && o.pollEvery >= 0 ? o.pollEvery : 2000;
    const timeout = Number.isFinite(o.timeoutMs) && o.timeoutMs > 0 ? o.timeoutMs : 300000;
    const started = Date.now();
    let delay = every;
    for (;;) {
      let polled;
      try {
        polled = await p.pollTask({
          provider: p, key, baseUrl, model: usedModel, mode, taskId, state: created?.poll, status, f,
        });
      } catch (e) { throw submitted(p, taskId, `checking the ${p.name} task failed: ${e.message}.`); }
      if (polled.status === 'success') { result = polled; break; }
      if (polled.status === 'failed') throw submitted(p, taskId, `${p.name} task ${polled.message}.`);
      if (polled.status === 'unexpected') throw submitted(p, taskId, `${p.name} task reported an unexpected status "${polled.state}".`);
      if (polled.progress != null) status(`${p.name} ${polled.state || 'running'}… ${polled.progress}%`);
      else status(`${p.name} ${polled.state || 'running'}… ${Math.round((Date.now() - started) / 1000)}s`);
      if (Date.now() - started >= timeout) throw submitted(p, taskId, `waiting for the ${p.name} task timed out after ${Math.round(timeout / 1000)}s.`);
      await sleep(delay);
      delay = Math.min(Math.max(1, Math.round(delay * 1.5)), 5000);
    }
  }

  const modelUrl = result?.resultUrl;
  if (!modelUrl) {
    const expired = result?.expired ? ' (its output files expired)' : '';
    throw submitted(p, taskId, `${p.name} task succeeded but returned ${result?.missing || 'no model URL'}${expired}.`);
  }

  // Download from the signed URL without sending our key, and persist it immediately.
  let bytes;
  try {
    const dl = await f(modelUrl, { redirect: 'follow' });
    if (!dl.ok) throw new Error(`HTTP ${dl.status} ${dl.statusText}`.trim());
    bytes = Buffer.from(await dl.arrayBuffer());
  } catch (e) { throw submitted(p, taskId, `downloading the generated model failed: ${e.message}.`); }
  try { checkGlbHeader(bytes); }
  catch (e) { throw submitted(p, taskId, `the downloaded model is not a valid GLB: ${e.message}.`); }

  const name = slug(o.name || prompt || path.basename(refAbs || '', path.extname(refAbs || '')), 'model');
  const raw = await keepRaw(root, name, bytes, 'glb');

  let mesh;
  try { mesh = loadMesh(bytes); }
  catch (e) { throw submitted(p, taskId, `the downloaded GLB could not be read: ${e.message}. The raw download is at ${raw}.`); }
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
    model: usedModel,
    ...(mode ? { mode } : {}),
    ...(hasRef ? { ref: relOf(root, refAbs) } : {}),
    ...(prompt ? { prompt } : {}),
    taskId,
    raw,
    createdAt: new Date().toISOString(),
    params: created?.params,
    checks,
  };
  await writeFile(inside(root, sourceRel), JSON.stringify(source, null, 2) + '\n');

  status(`saved ${modelRel}`);
  return {
    path: modelRel,
    source: sourceRel,
    raw,
    provider: id,
    model: usedModel,
    ...(mode ? { mode } : {}),
    size: bytes.length,
    triangles: checks.stats.triangles,
    bounds: checks.stats.bounds,
    checks: { ok: checks.ok, errors: checks.errors, warnings: checks.warnings },
  };
}
