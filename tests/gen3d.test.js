// 3D generation pipeline against fake Tripo, fal Hyper3D and custom provider APIs (no network, no credits spent).
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { cubeGLB } from './helpers/mesh-fixtures.js';

let P3, G3, home;
const saved = {};
const ENV = ['TRIPO_API_KEY', 'TRIPO_BASE_URL', 'FAL_KEY', 'FAL_API_KEY', 'FAL_BASE_URL', 'MESHY_TEST_KEY', 'BROKEN_TEST_KEY', 'COSPRITE_HOME'];
const APP = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const GLB = cubeGLB();
const BASE = 'https://openapi.tripo3d.ai/v3';
const FAL_QUEUE = 'https://queue.fal.run';
const FAL_FILE = 'https://fal.media/files/test/model.glb?sign=secret-sig';
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

const execFileP = promisify(execFile);
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const freshRoot = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cos-gen3d-')));
const ctxFor = (root, onStatus) => ({ root, folders: { models: 'models' }, onStatus });

/** A fake Tripo v3 API: create task, poll N times as running, then succeed with a GLB download. */
function fakeTripo({ polls = 2, taskId = 'task-123', glb = GLB, taskStatus = 'success', output = null, createError = null, base = BASE } = {}) {
  const calls = [];
  let pollCount = 0;
  const impl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const u = String(url);
    if (u === `${base}/files`) return json({ code: 0, data: { file_token: 'file-token-1' } });
    if (u === `${base}/generation/text-to-model` || u === `${base}/generation/image-to-model`) {
      if (createError) return json(createError.body, createError.status || 400);
      return json({ code: 0, status: 'success', data: { task_id: taskId, status: 'queued' } });
    }
    if (u === `${base}/tasks/${encodeURIComponent(taskId)}`) {
      pollCount++;
      if (taskStatus !== 'success' || pollCount <= polls) {
        return json({ code: 0, data: { task_id: taskId, status: taskStatus === 'success' ? 'running' : taskStatus, progress: pollCount * 25, ...(taskStatus === 'failed' ? { error: { message: 'geometry failed' } } : {}) } });
      }
      return json({ code: 0, data: { task_id: taskId, status: 'success', progress: 100, output: output || { model_url: 'https://cdn.tripo3d.ai/output/model_pbr.glb?sign=secret-sig' } } });
    }
    if (u.startsWith('https://cdn.tripo3d.ai/')) {
      return new Response(glb, { headers: { 'content-type': 'model/gltf-binary' } });
    }
    throw new Error('unexpected request ' + u);
  };
  return { impl, calls };
}

/** A fake fal queue API: submit, poll status until COMPLETED, fetch the result JSON and download its GLB. */
function fakeFal({ polls = 1, requestId = 'fal-req-123', glb = GLB, result = null, failed = null, pollError = null, submitError = null, base = FAL_QUEUE } = {}) {
  const calls = [];
  const statusUrl = `${base}/requests/${requestId}/status`;
  const responseUrl = `${base}/requests/${requestId}`;
  let statusPolls = 0;
  const impl = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, init });
    if (init.method === 'POST') {
      if (submitError) return json(submitError.body, submitError.status || 400);
      return json({ request_id: requestId, status_url: statusUrl, response_url: responseUrl, queue_position: 0 });
    }
    if (u === statusUrl) {
      statusPolls++;
      if (pollError) throw new Error(pollError);
      if (failed) return json({ status: 'COMPLETED', error: failed });
      if (statusPolls <= polls) return json({ status: statusPolls === 1 ? 'IN_QUEUE' : 'IN_PROGRESS' });
      return json({ status: 'COMPLETED', response_url: responseUrl });
    }
    if (u === responseUrl) return json(result || { model_mesh: { url: FAL_FILE }, textures: [] });
    if (u === FAL_FILE) return new Response(glb, { headers: { 'content-type': 'model/gltf-binary' } });
    throw new Error('unexpected request ' + u);
  };
  return { impl, calls, statusUrl, responseUrl };
}

const row = (info, id) => info.providers.find((p) => p.id === id);

beforeAll(async () => {
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-gen3d-home-'));
  process.env.COSPRITE_HOME = home;
  P3 = await import('../server/gen/providers3d.mjs');
  G3 = await import('../server/gen/pipeline3d.mjs');
});
afterEach(() => {
  P3.setFetch(null);
  for (const k of ['TRIPO_API_KEY', 'TRIPO_BASE_URL', 'FAL_KEY', 'FAL_API_KEY', 'FAL_BASE_URL', 'MESHY_TEST_KEY', 'BROKEN_TEST_KEY']) delete process.env[k];
  fs.rmSync(P3.CONFIG_FILE, { force: true });
});
afterAll(() => {
  P3.setFetch(null);
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

describe('3D model providers', () => {
  it('lists Tripo and fal Hyper3D, then picks up Tripo env and saved keys without exposing them', async () => {
    let info = P3.listModelProviders();
    expect(info.providers.map((p) => p.id)).toEqual(['tripo', 'fal']);
    expect(row(info, 'tripo')).toMatchObject({ id: 'tripo', name: 'Tripo', env: ['TRIPO_API_KEY'], configured: false, source: null, hint: null, model: 'v3.5-20261108', defaultModel: 'v3.5-20261108', mode: null, modes: [] });
    expect(row(info, 'fal')).toMatchObject({
      id: 'fal', name: 'fal Hyper3D', env: ['FAL_KEY', 'FAL_API_KEY'], site: 'https://fal.ai/dashboard/keys',
      configured: false, source: null, hint: null, model: 'fal-ai/hyper3d/rodin/v2.5', defaultModel: 'fal-ai/hyper3d/rodin/v2.5',
      mode: 'standard', modes: [
        { id: 'standard', name: 'Hyper3D Rodin', model: 'fal-ai/hyper3d/rodin/v2.5' },
        { id: 'low-poly', name: 'Hyper3D Low Poly', model: 'hyper3d/lowpoly' },
      ],
    });
    expect(info.defaults.model).toBeNull();
    expect(info.configFile).toBe(P3.CONFIG_FILE);

    process.env.TRIPO_API_KEY = 'tripo-env-secret-1234';
    info = P3.listModelProviders();
    expect(row(info, 'tripo')).toMatchObject({ configured: true, source: 'TRIPO_API_KEY', hint: '…1234' });
    expect(info.defaults.model).toBe('tripo');
    expect(JSON.stringify(info)).not.toContain('tripo-env-secret');

    info = await P3.saveModelProvider('tripo', { key: 'tp-saved-secret-9999', model: 'v3.1-20260211' });
    expect(row(info, 'tripo')).toMatchObject({ configured: true, source: 'TRIPO_API_KEY', model: 'v3.1-20260211' });
    expect(JSON.stringify(info)).not.toContain('tp-saved-secret');
    expect((fs.statSync(P3.CONFIG_FILE).mode & 0o777).toString(8)).toBe('600');

    delete process.env.TRIPO_API_KEY;
    info = P3.listModelProviders();
    expect(row(info, 'tripo')).toMatchObject({ configured: true, source: 'settings', hint: '…9999', model: 'v3.1-20260211' });

    info = await P3.saveModelProvider('tripo', { key: '', model: '' });
    expect(row(info, 'tripo')).toMatchObject({ configured: false, source: null, hint: null, model: 'v3.5-20261108' });
    expect(info.defaults.model).toBeNull();
    await expect(P3.saveModelProvider('nope', {})).rejects.toThrow(/unknown model provider/);
  });

  it('tracks fal Hyper3D modes and key independently from Tripo without exposing either key', async () => {
    process.env.TRIPO_API_KEY = 'tripo-env-secret-1234';
    process.env.FAL_KEY = 'fal-env-secret-5678';
    let info = P3.listModelProviders();
    expect(row(info, 'tripo')).toMatchObject({ configured: true, source: 'TRIPO_API_KEY', hint: '…1234' });
    expect(row(info, 'fal')).toMatchObject({ configured: true, source: 'FAL_KEY', hint: '…5678', mode: 'standard', model: 'fal-ai/hyper3d/rodin/v2.5' });
    expect(JSON.stringify(info)).not.toContain('fal-env-secret');

    delete process.env.FAL_KEY;
    info = await P3.saveModelProvider('fal', { key: 'fal-saved-secret-0000', mode: 'low-poly', defaultFor: 'model' });
    expect(row(info, 'fal')).toMatchObject({ configured: true, source: 'settings', hint: '…0000', mode: 'low-poly', model: 'hyper3d/lowpoly' });
    expect(row(info, 'tripo')).toMatchObject({ configured: true, source: 'TRIPO_API_KEY', model: 'v3.5-20261108' });
    expect(info.defaults.model).toBe('fal');
    expect(JSON.stringify(info)).not.toContain('fal-saved-secret');

    info = await P3.saveModelProvider('fal', { mode: 'standard' });
    expect(row(info, 'fal')).toMatchObject({ mode: 'standard', model: 'fal-ai/hyper3d/rodin/v2.5' });
    info = await P3.saveModelProvider('fal', { model: 'fal-ai/hyper3d/rodin', mode: 'standard' });
    expect(row(info, 'fal')).toMatchObject({ mode: 'standard', model: 'fal-ai/hyper3d/rodin' });
    info = await P3.saveModelProvider('fal', { model: '', mode: 'low-poly' });
    expect(row(info, 'fal')).toMatchObject({ mode: 'low-poly', model: 'hyper3d/lowpoly' });
    await expect(P3.saveModelProvider('fal', { mode: 'nope' })).rejects.toThrow(/fal Hyper3D has no mode "nope" \(one of standard, low-poly\)/);

    process.env.FAL_API_KEY = 'fal-api-secret-7777';
    expect(row(P3.listModelProviders(), 'fal')).toMatchObject({ source: 'FAL_API_KEY', hint: '…7777' });
    delete process.env.FAL_API_KEY;
    info = await P3.saveModelProvider('fal', { key: '', model: '', mode: '' });
    expect(row(info, 'fal')).toMatchObject({ configured: false, source: null, hint: null, mode: 'standard', model: 'fal-ai/hyper3d/rodin/v2.5' });
  });

  it('refuses generation without a key and names TRIPO_API_KEY', async () => {
    let called = false;
    P3.setFetch(async () => { called = true; throw new Error('must not call'); });
    await expect(G3.genModel(ctxFor(freshRoot()), { prompt: 'a chest' })).rejects.toThrow(/TRIPO_API_KEY/);
    expect(called).toBe(false);
    process.env.TRIPO_API_KEY = 'k';
    await expect(G3.genModel(ctxFor(freshRoot()), { prompt: '' })).rejects.toThrow(/prompt or a reference image/);
    await expect(G3.genModel(ctxFor(freshRoot()), { prompt: 'x', provider: 'nope' })).rejects.toThrow(/unknown model provider/);
  });

  it('refuses fal generation without a key and names fal Hyper3D and FAL_KEY', async () => {
    let called = false;
    P3.setFetch(async () => { called = true; throw new Error('must not call'); });
    await expect(G3.genModel(ctxFor(freshRoot()), { prompt: 'a chest', provider: 'fal' })).rejects.toThrow(/fal Hyper3D has no API key[\s\S]*FAL_KEY/);
    expect(called).toBe(false);
    process.env.TRIPO_API_KEY = 'tripo-only-key-1234';
    await expect(G3.genModel(ctxFor(freshRoot()), { prompt: 'a chest', provider: 'fal' })).rejects.toThrow(/fal Hyper3D has no API key[\s\S]*FAL_KEY/);
    expect(called).toBe(false);
    delete process.env.TRIPO_API_KEY;
    process.env.FAL_KEY = 'fal-key-1234';
    await expect(G3.genModel(ctxFor(freshRoot()), { prompt: 'a chest', provider: 'fal', mode: 'nope' })).rejects.toThrow(/fal Hyper3D has no mode "nope"/);
    await expect(G3.genModel(ctxFor(freshRoot()), { prompt: 'a chest', provider: 'fal', faceLimit: 100 })).rejects.toThrow(/only in low-poly mode/);
    expect(called).toBe(false);
  });
});

describe('text-to-model through Tripo', () => {
  it('posts the prompt, polls until success, downloads the GLB and writes model plus provenance', async () => {
    process.env.TRIPO_API_KEY = 'tripo-test-key-0001';
    const root = freshRoot();
    const fake = fakeTripo({ polls: 2 });
    P3.setFetch(fake.impl);
    const statuses = [];
    const r = await G3.genModel(ctxFor(root, (s) => statuses.push(s)), { prompt: 'a low-poly wooden chest', pollEvery: 1 });

    expect(r).toMatchObject({
      path: 'models/a-low-poly-wooden-chest.glb',
      source: 'models/a-low-poly-wooden-chest.source.json',
      provider: 'tripo',
      model: 'v3.5-20261108',
      size: GLB.length,
      triangles: 12,
    });
    expect(r.raw).toMatch(/^generated\/a-low-poly-wooden-chest-\d{12}\.glb$/);
    expect(r.checks.ok).toBe(true);

    // Request shape: bearer token and the documented body.
    const create = fake.calls.find((c) => c.url === `${BASE}/generation/text-to-model`);
    expect(create).toBeTruthy();
    expect(create.init.method).toBe('POST');
    expect(create.init.headers.Authorization).toBe('Bearer tripo-test-key-0001');
    expect(JSON.parse(create.init.body)).toEqual({ prompt: 'a low-poly wooden chest', model: 'v3.5-20261108', texture: true, pbr: true });
    // Polling made progress visible and gave the task time.
    expect(fake.calls.filter((c) => c.url.includes('/tasks/task-123'))).toHaveLength(3);
    expect(statuses.some((s) => /asking Tripo/.test(s))).toBe(true);
    expect(statuses.some((s) => /running/.test(s))).toBe(true);
    expect(statuses.some((s) => /saved models\/a-low-poly-wooden-chest\.glb/.test(s))).toBe(true);
    // The signed URL is downloaded without our API key.
    const download = fake.calls.find((c) => c.url.startsWith('https://cdn.tripo3d.ai/'));
    expect(download.init.headers).toBeUndefined();

    // Saved files: editable GLB, raw copy and sidecar provenance.
    expect(fs.readFileSync(path.join(root, r.path)).equals(GLB)).toBe(true);
    expect(fs.readFileSync(path.join(root, r.raw)).equals(GLB)).toBe(true);
    const source = JSON.parse(fs.readFileSync(path.join(root, r.source), 'utf8'));
    expect(source).toMatchObject({
      format: 'cosprite/source@1', kind: 'model', provider: 'tripo', model: 'v3.5-20261108',
      prompt: 'a low-poly wooden chest', taskId: 'task-123', raw: r.raw,
    });
    expect(source.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(source.checks.ok).toBe(true);
    expect(source.checks.stats.triangles).toBe(12);
    const sidecarText = JSON.stringify(source);
    expect(sidecarText).not.toContain('tripo-test-key');
    expect(sidecarText).not.toContain('cdn.tripo3d.ai');
    expect(sidecarText).not.toContain('secret-sig');
  });

  it('never overwrites an earlier generation; a second run gets -2 for model, source and raw', async () => {
    process.env.TRIPO_API_KEY = 'tripo-test-key-0001';
    const root = freshRoot();
    P3.setFetch(fakeTripo({ polls: 0 }).impl);
    const first = await G3.genModel(ctxFor(root), { prompt: 'a stone lantern', pollEvery: 1 });
    const second = await G3.genModel(ctxFor(root), { prompt: 'a stone lantern', pollEvery: 1 });
    expect(first.path).toBe('models/a-stone-lantern.glb');
    expect(second.path).toBe('models/a-stone-lantern-2.glb');
    expect(second.source).toBe('models/a-stone-lantern-2.source.json');
    expect(second.raw).not.toBe(first.raw);
    expect(fs.existsSync(path.join(root, first.raw))).toBe(true);
    expect(fs.existsSync(path.join(root, second.raw))).toBe(true);
  });

  it('passes model, texture, pbr and face_limit overrides through to the body and the sidecar', async () => {
    process.env.TRIPO_API_KEY = 'tripo-test-key-0001';
    const root = freshRoot();
    const fake = fakeTripo({ polls: 0 });
    P3.setFetch(fake.impl);
    const r = await G3.genModel(ctxFor(root), { prompt: 'a barrel', model: 'v3.1-20260211', texture: false, faceLimit: 20000, pollEvery: 1 });
    const body = JSON.parse(fake.calls.find((c) => c.url === `${BASE}/generation/text-to-model`).init.body);
    expect(body).toEqual({ prompt: 'a barrel', model: 'v3.1-20260211', texture: false, pbr: false, face_limit: 20000 });
    const source = JSON.parse(fs.readFileSync(path.join(root, r.source), 'utf8'));
    expect(source.model).toBe('v3.1-20260211');
    expect(source.params).toEqual({ texture: false, pbr: false, face_limit: 20000 });
    await expect(G3.genModel(ctxFor(root), { prompt: 'x', faceLimit: 0 })).rejects.toThrow(/positive integer/);
  });

  it('writes nothing when the task fails and says the task was already submitted', async () => {
    process.env.TRIPO_API_KEY = 'tripo-test-key-0001';
    const root = freshRoot();
    const fake = fakeTripo({ taskStatus: 'failed', taskId: 'task-fail-1' });
    P3.setFetch(fake.impl);
    await expect(G3.genModel(ctxFor(root), { prompt: 'a broken thing', pollEvery: 1 })).rejects.toThrow(/failed: geometry failed[\s\S]*task-fail-1 was already submitted/);
    expect(fs.existsSync(path.join(root, 'models'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'generated'))).toBe(false);
  });

  it('reports a network failure while polling as an already-submitted task', async () => {
    process.env.TRIPO_API_KEY = 'tripo-test-key-0001';
    const root = freshRoot();
    P3.setFetch(async (url) => {
      if (String(url).endsWith('/generation/text-to-model')) return json({ code: 0, data: { task_id: 'task-net-1', status: 'queued' } });
      throw new Error('socket hang up');
    });
    await expect(G3.genModel(ctxFor(root), { prompt: 'a chest', pollEvery: 1 })).rejects.toThrow(/socket hang up[\s\S]*task-net-1 was already submitted/);
    expect(fs.existsSync(path.join(root, 'models'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'generated'))).toBe(false);
  });

  it('rejects a non-zero API code at creation before any file is written', async () => {
    process.env.TRIPO_API_KEY = 'tripo-test-key-0001';
    const root = freshRoot();
    P3.setFetch(fakeTripo({ createError: { status: 400, body: { code: 1004, status: 'error', message: 'invalid model', suggestion: 'use a valid model id' } } }).impl);
    await expect(G3.genModel(ctxFor(root), { prompt: 'a chest', model: 'bogus' })).rejects.toThrow(/error 1004 invalid model/);
    expect(fs.existsSync(path.join(root, 'models'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'generated'))).toBe(false);
  });

  it('rejects a success with no model_url or a download that is not a GLB, keeping nothing in models/', async () => {
    process.env.TRIPO_API_KEY = 'tripo-test-key-0001';
    const root = freshRoot();
    P3.setFetch(fakeTripo({ polls: 0, output: {} }).impl);
    await expect(G3.genModel(ctxFor(root), { prompt: 'a chest', pollEvery: 1 })).rejects.toThrow(/no model_url[\s\S]*already submitted/);
    expect(fs.existsSync(path.join(root, 'models'))).toBe(false);

    P3.setFetch(fakeTripo({ polls: 0, glb: Buffer.from('not a glb at all') }).impl);
    await expect(G3.genModel(ctxFor(root), { prompt: 'a chest', pollEvery: 1 })).rejects.toThrow(/not a valid GLB/);
    expect(fs.existsSync(path.join(root, 'models'))).toBe(false);
  });
});

describe('image-to-model through Tripo', () => {
  it('uploads the reference image as multipart and sends the returned file_token', async () => {
    process.env.TRIPO_API_KEY = 'tripo-test-key-0001';
    const root = freshRoot();
    fs.mkdirSync(path.join(root, 'refs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'refs', 'concept.png'), PNG_1X1);
    const fake = fakeTripo({ polls: 1 });
    P3.setFetch(fake.impl);
    const r = await G3.genModel(ctxFor(root), { ref: 'refs/concept.png', name: 'chest from concept', pollEvery: 1 });

    expect(r.path).toBe('models/chest-from-concept.glb');
    const upload = fake.calls[0];
    expect(upload.url).toBe(`${BASE}/files`);
    expect(upload.init.method).toBe('POST');
    expect(upload.init.headers.Authorization).toBe('Bearer tripo-test-key-0001');
    expect(upload.init.body).toBeInstanceOf(FormData);
    const file = upload.init.body.get('file');
    expect(file.name).toBe('concept.png');
    expect(file.type).toBe('image/png');
    expect(file.size).toBe(PNG_1X1.length);

    const create = fake.calls.find((c) => c.url === `${BASE}/generation/image-to-model`);
    expect(JSON.parse(create.init.body)).toEqual({ input: 'file-token-1', model: 'v3.5-20261108', texture: true, pbr: true });
    const source = JSON.parse(fs.readFileSync(path.join(root, r.source), 'utf8'));
    expect(source.ref).toBe('refs/concept.png');
    expect(source.prompt).toBeUndefined();
    expect(source.taskId).toBe('task-123');
  });

  it('refuses a reference outside the project without touching the network', async () => {
    process.env.TRIPO_API_KEY = 'tripo-test-key-0001';
    let called = false;
    P3.setFetch(async () => { called = true; throw new Error('must not call'); });
    await expect(G3.genModel(ctxFor(freshRoot()), { ref: '../outside.png' })).rejects.toThrow(/escapes/);
    expect(called).toBe(false);
  });
});

describe('fal Hyper3D generation', () => {
  it('generates text-to-model in low-poly mode, polls the queue and writes provenance', async () => {
    process.env.FAL_KEY = 'fal-test-key-0001';
    const root = freshRoot();
    const fake = fakeFal({ polls: 2 });
    P3.setFetch(fake.impl);
    const statuses = [];
    const r = await G3.genModel(ctxFor(root, (s) => statuses.push(s)), {
      prompt: 'a low-poly wooden crate', provider: 'fal', mode: 'low-poly', faceLimit: 4000, pollEvery: 1,
    });

    expect(r).toMatchObject({
      path: 'models/a-low-poly-wooden-crate.glb',
      source: 'models/a-low-poly-wooden-crate.source.json',
      provider: 'fal',
      model: 'hyper3d/lowpoly/text-to-3d',
      mode: 'low-poly',
      size: GLB.length,
      triangles: 12,
    });
    expect(r.raw).toMatch(/^generated\/a-low-poly-wooden-crate-\d{12}\.glb$/);
    expect(r.checks.ok).toBe(true);

    const submit = fake.calls.find((c) => c.init.method === 'POST');
    expect(submit.url).toBe(`${FAL_QUEUE}/hyper3d/lowpoly/text-to-3d`);
    expect(submit.init.headers.Authorization).toBe('Key fal-test-key-0001');
    expect(JSON.parse(submit.init.body)).toEqual({
      geometry_file_format: 'glb', material: 'PBR', prompt: 'a low-poly wooden crate', face_count: 4000,
    });
    expect(fake.calls.filter((c) => c.url === fake.statusUrl)).toHaveLength(3);
    expect(statuses.some((s) => /asking fal Hyper3D \(hyper3d\/lowpoly\/text-to-3d\)/.test(s))).toBe(true);
    expect(statuses.some((s) => /queued/.test(s))).toBe(true);
    expect(statuses.some((s) => /running/.test(s))).toBe(true);
    expect(statuses.some((s) => /saved models\/a-low-poly-wooden-crate\.glb/.test(s))).toBe(true);
    const download = fake.calls.find((c) => c.url === FAL_FILE);
    expect(download.init.headers).toBeUndefined();

    expect(fs.readFileSync(path.join(root, r.path)).equals(GLB)).toBe(true);
    expect(fs.readFileSync(path.join(root, r.raw)).equals(GLB)).toBe(true);
    const source = JSON.parse(fs.readFileSync(path.join(root, r.source), 'utf8'));
    expect(source).toMatchObject({
      format: 'cosprite/source@1', kind: 'model', provider: 'fal', model: 'hyper3d/lowpoly/text-to-3d', mode: 'low-poly',
      prompt: 'a low-poly wooden crate', taskId: 'fal-req-123', raw: r.raw, params: { texture: true, pbr: true, face_count: 4000 },
    });
    expect(source.checks.ok).toBe(true);
    const sidecarText = JSON.stringify(source);
    expect(sidecarText).not.toContain('fal-test-key');
    expect(sidecarText).not.toContain('fal.media');
    expect(sidecarText).not.toContain('secret-sig');
  });

  it('generates image-to-model in low-poly mode with a data-URI reference and no prompt', async () => {
    process.env.FAL_KEY = 'fal-test-key-0001';
    const root = freshRoot();
    fs.mkdirSync(path.join(root, 'refs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'refs', 'concept.png'), PNG_1X1);
    const fake = fakeFal({ polls: 1 });
    P3.setFetch(fake.impl);
    const r = await G3.genModel(ctxFor(root), {
      ref: 'refs/concept.png', name: 'crate from concept', provider: 'fal', mode: 'low-poly', faceLimit: 2000, pollEvery: 1,
    });

    expect(r.path).toBe('models/crate-from-concept.glb');
    const submit = fake.calls.find((c) => c.init.method === 'POST');
    expect(submit.url).toBe(`${FAL_QUEUE}/hyper3d/lowpoly/image-to-3d`);
    expect(submit.init.headers.Authorization).toBe('Key fal-test-key-0001');
    expect(JSON.parse(submit.init.body)).toEqual({
      geometry_file_format: 'glb',
      material: 'PBR',
      image_urls: [`data:image/png;base64,${PNG_1X1.toString('base64')}`],
      face_count: 2000,
    });
    const source = JSON.parse(fs.readFileSync(path.join(root, r.source), 'utf8'));
    expect(source).toMatchObject({ provider: 'fal', model: 'hyper3d/lowpoly/image-to-3d', mode: 'low-poly', ref: 'refs/concept.png', taskId: 'fal-req-123' });
    expect(source.prompt).toBeUndefined();
  });

  it('supports standard mode, model overrides and no-texture material', async () => {
    process.env.FAL_KEY = 'fal-test-key-0001';
    const root = freshRoot();
    let fake = fakeFal({ polls: 0 });
    P3.setFetch(fake.impl);
    const r = await G3.genModel(ctxFor(root), { prompt: 'a knight', provider: 'fal', mode: 'standard', texture: false, pollEvery: 1 });
    expect(r).toMatchObject({ provider: 'fal', model: 'fal-ai/hyper3d/rodin/v2.5', mode: 'standard' });
    let submit = fake.calls.find((c) => c.init.method === 'POST');
    expect(submit.url).toBe(`${FAL_QUEUE}/fal-ai/hyper3d/rodin/v2.5`);
    expect(JSON.parse(submit.init.body)).toEqual({ geometry_file_format: 'glb', material: 'None', prompt: 'a knight' });
    let source = JSON.parse(fs.readFileSync(path.join(root, r.source), 'utf8'));
    expect(source).toMatchObject({ provider: 'fal', model: 'fal-ai/hyper3d/rodin/v2.5', mode: 'standard', params: { texture: false, pbr: false } });

    fake = fakeFal({ polls: 0 });
    P3.setFetch(fake.impl);
    const r2 = await G3.genModel(ctxFor(freshRoot()), { prompt: 'a knight', provider: 'fal', mode: 'standard', model: 'fal-ai/hyper3d/rodin', pbr: false, pollEvery: 1 });
    expect(r2.model).toBe('fal-ai/hyper3d/rodin');
    submit = fake.calls.find((c) => c.init.method === 'POST');
    expect(submit.url).toBe(`${FAL_QUEUE}/fal-ai/hyper3d/rodin`);
    expect(JSON.parse(submit.init.body)).toEqual({ geometry_file_format: 'glb', material: 'Shaded', prompt: 'a knight' });
  });

  it('uses the configured default provider when no provider is passed', async () => {
    await P3.saveModelProvider('tripo', { key: 'tripo-saved-key' });
    await P3.saveModelProvider('fal', { key: 'fal-saved-key', mode: 'low-poly', defaultFor: 'model' });
    const fake = fakeFal({ polls: 0 });
    P3.setFetch(fake.impl);
    const r = await G3.genModel(ctxFor(freshRoot()), { prompt: 'a chest', pollEvery: 1 });
    expect(r).toMatchObject({ provider: 'fal', mode: 'low-poly', model: 'hyper3d/lowpoly/text-to-3d' });
    expect(fake.calls.find((c) => c.init.method === 'POST').init.headers.Authorization).toBe('Key fal-saved-key');
  });

  it('surfaces submit, task, polling, missing-result and bad-download failures without writing files', async () => {
    process.env.FAL_KEY = 'fal-test-key-0001';
    let root = freshRoot();
    P3.setFetch(fakeFal({ submitError: { status: 401, body: { detail: 'Invalid API key' } } }).impl);
    await expect(G3.genModel(ctxFor(root), { prompt: 'a chest', provider: 'fal', mode: 'low-poly', pollEvery: 1 }))
      .rejects.toThrow(/creating the fal Hyper3D task failed: fal Hyper3D: HTTP 401 Invalid API key/);
    expect(fs.existsSync(path.join(root, 'models'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'generated'))).toBe(false);

    root = freshRoot();
    P3.setFetch(fakeFal({ failed: 'safety check failed', requestId: 'fal-fail-1' }).impl);
    await expect(G3.genModel(ctxFor(root), { prompt: 'a chest', provider: 'fal', mode: 'low-poly', pollEvery: 1 }))
      .rejects.toThrow(/fal Hyper3D task failed: safety check failed[\s\S]*fal-fail-1 was already submitted/);
    expect(fs.existsSync(path.join(root, 'models'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'generated'))).toBe(false);

    root = freshRoot();
    P3.setFetch(fakeFal({ pollError: 'socket hang up', requestId: 'fal-net-1' }).impl);
    await expect(G3.genModel(ctxFor(root), { prompt: 'a chest', provider: 'fal', mode: 'low-poly', pollEvery: 1 }))
      .rejects.toThrow(/socket hang up[\s\S]*fal-net-1 was already submitted/);
    expect(fs.existsSync(path.join(root, 'models'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'generated'))).toBe(false);

    root = freshRoot();
    P3.setFetch(fakeFal({ polls: 0, result: { model_mesh: {} } }).impl);
    await expect(G3.genModel(ctxFor(root), { prompt: 'a chest', provider: 'fal', mode: 'low-poly', pollEvery: 1 }))
      .rejects.toThrow(/no model_mesh URL[\s\S]*already submitted/);
    expect(fs.existsSync(path.join(root, 'models'))).toBe(false);

    P3.setFetch(fakeFal({ polls: 0, glb: Buffer.from('not a glb at all') }).impl);
    await expect(G3.genModel(ctxFor(root), { prompt: 'a chest', provider: 'fal', mode: 'low-poly', pollEvery: 1 }))
      .rejects.toThrow(/not a valid GLB/);
    expect(fs.existsSync(path.join(root, 'models'))).toBe(false);
  });
});

describe('custom 3D providers', () => {
  it('connects and removes custom providers without exposing keys', async () => {
    await expect(P3.saveModelProvider('broken', { name: 'Broken', baseUrl: 'not a url', model: 'm' })).rejects.toThrow(/not a valid URL/);
    await expect(P3.saveModelProvider('broken2', { name: 'Broken', baseUrl: 'https://api.example.test' })).rejects.toThrow(/needs a default model/);
    await expect(P3.saveModelProvider('broken3', { name: 'Broken', baseUrl: 'https://api.example.test', model: 'm', mapping: '{bad' })).rejects.toThrow(/API mapping is not valid JSON/);
    await expect(P3.saveModelProvider('broken4', { name: 'Broken', baseUrl: 'https://api.example.test', model: 'm', mapping: {} })).rejects.toThrow(/needs a text and\/or image request/);
    await expect(P3.saveModelProvider('broken5', { name: 'Broken', baseUrl: 'https://api.example.test', model: 'm', protocol: 'nope' })).rejects.toThrow(/unknown protocol/);
    await expect(P3.saveModelProvider('Bad Id', { name: 'Bad', baseUrl: 'https://api.example.test', model: 'm' })).rejects.toThrow(/provider id/);
    await expect(P3.saveModelProvider('openai', { name: 'OpenAI', baseUrl: 'https://api.example.test', model: 'm' })).rejects.toThrow(/reserved/);

    const info = await P3.saveModelProvider('meshy', {
      name: 'Meshy', protocol: 'http', baseUrl: 'https://api.meshy.test/', model: 'meshy-4',
      key: 'meshy-secret-1234', env: 'MESHY_TEST_KEY',
      mapping: { text: { path: '/v2/text', body: { prompt: '{{prompt}}', model: '{{model}}' } }, poll: { path: '/v2/text/{{taskId}}' } },
    });
    expect(row(info, 'meshy')).toMatchObject({
      name: 'Meshy', custom: true, protocol: 'http', baseUrl: 'https://api.meshy.test',
      model: 'meshy-4', defaultModel: 'meshy-4', mode: null, modes: [], configured: true, source: 'settings', hint: '…1234', env: ['MESHY_TEST_KEY'],
    });
    expect(row(info, 'meshy').mapping.poll.path).toBe('/v2/text/{{taskId}}');
    expect(JSON.stringify(info)).not.toContain('meshy-secret');
    expect(P3.resolveModelTarget({ provider: 'meshy' })).toMatchObject({ id: 'meshy', key: 'meshy-secret-1234', model: 'meshy-4', mode: null, baseUrl: 'https://api.meshy.test' });

    process.env.MESHY_TEST_KEY = 'meshy-env-9999';
    expect(row(P3.listModelProviders(), 'meshy')).toMatchObject({ configured: true, source: 'MESHY_TEST_KEY', hint: '…9999' });
    delete process.env.MESHY_TEST_KEY;

    let next = await P3.saveModelProvider('meshy', { model: 'meshy-5', defaultFor: 'model' });
    expect(next.defaults.model).toBe('meshy');
    expect(P3.resolveModelTarget({}).id).toBe('meshy');
    expect(row(next, 'meshy')).toMatchObject({ model: 'meshy-5', protocol: 'http', baseUrl: 'https://api.meshy.test' });
    await expect(P3.saveModelProvider('meshy', { model: '' })).rejects.toThrow(/needs a default model/);
    await expect(P3.saveModelProvider('tripo', { remove: true })).rejects.toThrow(/cannot remove built-in/);

    next = await P3.saveModelProvider('meshy', { remove: true });
    expect(row(next, 'meshy')).toBeUndefined();
    expect(next.defaults.model).toBeNull();
    expect(row(next, 'tripo')).toBeDefined();
  });

  it('maps text and image requests, polls a generic HTTP API and writes provenance', async () => {
    const base = 'https://api.meshy.test';
    await P3.saveModelProvider('meshy', {
      name: 'Meshy', protocol: 'http', baseUrl: base, model: 'meshy-4', key: 'meshy-secret-1234',
      mapping: {
        taskIdPath: 'result',
        text: { path: '/v2/text', body: { prompt: '{{prompt}}', model: '{{model}}', target_polycount: '{{faceLimit}}', texture: '{{texture}}' }, poll: { path: '/v2/text/{{taskId}}' } },
        image: { path: '/v2/image', body: { image_url: '{{image_data_url}}', model: '{{model}}', prompt: '{{prompt}}' }, poll: { path: '/v2/image/{{taskId}}' } },
        poll: { statusPath: 'status', success: ['SUCCEEDED'], failure: ['FAILED'], resultPath: 'model_urls.glb', errorPath: 'error.message', progressPath: 'progress' },
      },
    });
    const calls = [];
    let textPolls = 0;
    P3.setFetch(async (url, init = {}) => {
      const u = String(url);
      calls.push({ url: u, init });
      if (init.method === 'POST' && u === `${base}/v2/text`) return json({ result: 'http-text-1' });
      if (init.method === 'POST' && u === `${base}/v2/image`) return json({ result: 'http-image-2' });
      if (u === `${base}/v2/text/http-text-1`) {
        textPolls++;
        return textPolls < 2 ? json({ status: 'RUNNING', progress: 30 }) : json({ status: 'SUCCEEDED', model_urls: { glb: `${base}/files/text.glb?sig=secret` } });
      }
      if (u === `${base}/v2/image/http-image-2`) return json({ status: 'SUCCEEDED', model_urls: { glb: `${base}/files/image.glb?sig=secret` } });
      if (u.startsWith(`${base}/files/`)) return new Response(GLB, { headers: { 'content-type': 'model/gltf-binary' } });
      throw new Error('unexpected request ' + u);
    });

    const root = freshRoot();
    const statuses = [];
    const r = await G3.genModel(ctxFor(root, (s) => statuses.push(s)), { prompt: 'a stone well', provider: 'meshy', faceLimit: 4000, pollEvery: 1 });
    expect(r).toMatchObject({ path: 'models/a-stone-well.glb', source: 'models/a-stone-well.source.json', provider: 'meshy', model: 'meshy-4', size: GLB.length, triangles: 12 });
    expect(r.mode).toBeUndefined();
    const submit = calls.find((c) => c.url === `${base}/v2/text`);
    expect(submit.init.headers.Authorization).toBe('Bearer meshy-secret-1234');
    expect(JSON.parse(submit.init.body)).toEqual({ prompt: 'a stone well', model: 'meshy-4', target_polycount: 4000, texture: true });
    expect(calls.filter((c) => c.url === `${base}/v2/text/http-text-1`)).toHaveLength(2);
    expect(statuses.some((s) => /Meshy RUNNING.*30/.test(s))).toBe(true);
    const download = calls.find((c) => c.url === `${base}/files/text.glb?sig=secret`);
    expect(download.init.headers).toBeUndefined();
    expect(fs.readFileSync(path.join(root, r.path)).equals(GLB)).toBe(true);
    expect(fs.readFileSync(path.join(root, r.raw)).equals(GLB)).toBe(true);
    const source = JSON.parse(fs.readFileSync(path.join(root, r.source), 'utf8'));
    expect(source).toMatchObject({
      format: 'cosprite/source@1', kind: 'model', provider: 'meshy', model: 'meshy-4', prompt: 'a stone well',
      taskId: 'http-text-1', raw: r.raw, params: { texture: true, pbr: true, face_limit: 4000 },
    });
    expect(source.checks.ok).toBe(true);
    expect(JSON.stringify(source)).not.toMatch(/meshy-secret|files\/text\.glb|sig=secret/);

    const imgRoot = freshRoot();
    fs.mkdirSync(path.join(imgRoot, 'refs'), { recursive: true });
    fs.writeFileSync(path.join(imgRoot, 'refs', 'concept.png'), PNG_1X1);
    const r2 = await G3.genModel(ctxFor(imgRoot), { ref: 'refs/concept.png', name: 'well concept', provider: 'meshy', pollEvery: 1 });
    expect(r2).toMatchObject({ path: 'models/well-concept.glb', provider: 'meshy', model: 'meshy-4', triangles: 12 });
    const imageSubmit = calls.find((c) => c.url === `${base}/v2/image`);
    expect(JSON.parse(imageSubmit.init.body)).toEqual({
      image_url: `data:image/png;base64,${PNG_1X1.toString('base64')}`, model: 'meshy-4',
    });
    const imageSource = JSON.parse(fs.readFileSync(path.join(imgRoot, r2.source), 'utf8'));
    expect(imageSource).toMatchObject({ provider: 'meshy', model: 'meshy-4', ref: 'refs/concept.png', taskId: 'http-image-2' });
    expect(imageSource.prompt).toBeUndefined();
    expect(calls.find((c) => c.url === `${base}/files/image.glb?sig=secret`).init.headers).toBeUndefined();
  });

  it('surfaces missing keys, missing mappings, failed polls and missing results without writing files', async () => {
    const base = 'https://api.mini.test';
    await P3.saveModelProvider('mini', {
      name: 'Mini', protocol: 'http', baseUrl: base, model: 'mini-1', env: 'BROKEN_TEST_KEY',
      mapping: {
        text: { path: '/make', body: { prompt: '{{prompt}}' } },
        poll: { path: '/jobs/{{taskId}}', statusPath: 'state', success: ['ready'], failure: ['bad'], resultPath: 'url' },
      },
    });
    let called = false;
    P3.setFetch(async () => { called = true; throw new Error('must not call'); });
    await expect(G3.genModel(ctxFor(freshRoot()), { prompt: 'a tiny well', provider: 'mini', pollEvery: 1 })).rejects.toThrow(/Mini has no API key[\s\S]*BROKEN_TEST_KEY/);
    expect(called).toBe(false);

    process.env.BROKEN_TEST_KEY = 'mini-key-1234';
    const refRoot = freshRoot();
    fs.mkdirSync(path.join(refRoot, 'refs'), { recursive: true });
    fs.writeFileSync(path.join(refRoot, 'refs', 'concept.png'), PNG_1X1);
    await expect(G3.genModel(ctxFor(refRoot), { ref: 'refs/concept.png', provider: 'mini', pollEvery: 1 })).rejects.toThrow(/Mini has no image-to-3D request mapping/);
    expect(called).toBe(false);

    let root = freshRoot();
    P3.setFetch(async (url, init = {}) => {
      if (init.method === 'POST') return json({ id: 'mini-job-1' });
      if (String(url) === `${base}/jobs/mini-job-1`) return json({ state: 'bad', error: { message: 'geometry exploded' } });
      throw new Error('unexpected request ' + url);
    });
    await expect(G3.genModel(ctxFor(root), { prompt: 'a tiny well', provider: 'mini', pollEvery: 1 })).rejects.toThrow(/Mini task bad: geometry exploded[\s\S]*mini-job-1 was already submitted/);
    expect(fs.existsSync(path.join(root, 'models'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'generated'))).toBe(false);

    root = freshRoot();
    P3.setFetch(async () => json({ ok: true }));
    await expect(G3.genModel(ctxFor(root), { prompt: 'a tiny well', provider: 'mini', pollEvery: 1 })).rejects.toThrow(/response has no task id at "id" or model URL at "url"/);
    expect(fs.existsSync(path.join(root, 'models'))).toBe(false);

    root = freshRoot();
    P3.setFetch(async (url, init = {}) => init.method === 'POST' ? json({ id: 'mini-ok-1' }) : json({ state: 'ready' }));
    await expect(G3.genModel(ctxFor(root), { prompt: 'a tiny well', provider: 'mini', pollEvery: 1 })).rejects.toThrow(/Mini task succeeded but returned no model URL at "url"/);
    expect(fs.existsSync(path.join(root, 'models'))).toBe(false);

    root = freshRoot();
    P3.setFetch(async (url, init = {}) => init.method === 'POST' ? json({ url: `${base}/files/direct.glb` }) : new Response(GLB, { headers: { 'content-type': 'model/gltf-binary' } }));
    const direct = await G3.genModel(ctxFor(root), { prompt: 'a tiny direct well', provider: 'mini', pollEvery: 1 });
    expect(direct).toMatchObject({ provider: 'mini', model: 'mini-1', triangles: 12 });
    const directSource = JSON.parse(fs.readFileSync(path.join(root, direct.source), 'utf8'));
    expect(directSource.taskId).toBe('direct');
  });

  it('reuses the Tripo and fal protocols for custom providers', async () => {
    const tripoBase = 'https://tripo.example.test/v3';
    await P3.saveModelProvider('my-tripo', { name: 'My Tripo', protocol: 'tripo', baseUrl: tripoBase, model: 'v9', key: 'tripo-custom-secret' });
    const tripoFake = fakeTripo({ base: tripoBase, polls: 0 });
    P3.setFetch(tripoFake.impl);
    const r1 = await G3.genModel(ctxFor(freshRoot()), { prompt: 'a custom tripo well', provider: 'my-tripo', pollEvery: 1 });
    expect(r1).toMatchObject({ provider: 'my-tripo', model: 'v9', triangles: 12 });
    const tripoSubmit = tripoFake.calls.find((c) => c.url === `${tripoBase}/generation/text-to-model`);
    expect(tripoSubmit.init.headers.Authorization).toBe('Bearer tripo-custom-secret');
    expect(JSON.parse(tripoSubmit.init.body)).toMatchObject({ prompt: 'a custom tripo well', model: 'v9' });

    const falBase = 'https://queue.example.test';
    await P3.saveModelProvider('my-fal', { name: 'My fal', protocol: 'fal', baseUrl: falBase, model: 'owner/custom-3d', key: 'fal-custom-secret' });
    const falFake = fakeFal({ base: falBase, polls: 0 });
    P3.setFetch(falFake.impl);
    const falRoot = freshRoot();
    const r2 = await G3.genModel(ctxFor(falRoot), { prompt: 'a custom fal well', provider: 'my-fal', pollEvery: 1 });
    expect(r2).toMatchObject({ provider: 'my-fal', model: 'owner/custom-3d', triangles: 12 });
    const falSubmit = falFake.calls.find((c) => c.init.method === 'POST');
    expect(falSubmit.url).toBe(`${falBase}/owner/custom-3d`);
    expect(falSubmit.init.headers.Authorization).toBe('Key fal-custom-secret');
    const s2 = JSON.parse(fs.readFileSync(path.join(falRoot, r2.source), 'utf8'));
    expect(s2).toMatchObject({ provider: 'my-fal', model: 'owner/custom-3d', taskId: 'fal-req-123' });
    expect(JSON.stringify(s2)).not.toContain('fal-custom-secret');
  });
});

describe('mesh CLI 3D generation', () => {
  it('lists providers and saves a key without echoing it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-cli3d-'));
    const run = (args, extraEnv = {}) => execFileSync(process.execPath, [path.join(APP, 'bin', 'mesh.mjs'), ...args], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, COSPRITE_HOME: dir, TRIPO_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', ...extraEnv },
    });
    let out = run(['providers']);
    expect(out).toContain('· tripo');
    expect(out).toContain('TRIPO_API_KEY');
    expect(out).toContain('· fal');
    expect(out).toContain('FAL_KEY');
    expect(out).toContain('standard, low-poly');
    out = run(['providers', 'set', 'tripo', '--key', 'tp-cli-secret-4321', '--model', 'v3.1-20260211']);
    expect(out).toContain('✓ tripo');
    expect(out).toContain('…4321');
    expect(out).not.toContain('tp-cli-secret-4321');
    expect(out).toContain('v3.1-20260211');
    out = run(['providers', 'set', 'fal', '--key', 'fal-cli-secret-9876', '--mode', 'low-poly']);
    expect(out).toContain('✓ fal');
    expect(out).toContain('…9876');
    expect(out).not.toContain('fal-cli-secret-9876');
    expect(out).toContain('hyper3d/lowpoly');
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'providers.json'), 'utf8'));
    expect(cfg.providers.tripo).toEqual({ key: 'tp-cli-secret-4321', model: 'v3.1-20260211' });
    expect(cfg.providers.fal).toEqual({ key: 'fal-cli-secret-9876', mode: 'low-poly' });
  });

  it('generates through a local Tripo-compatible endpoint and prints the saved paths', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-cli3d-gen-'));
    const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-cli3d-home-'));
    let taskId = 'cli-task-1';
    const requests = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
        if (req.url === '/generation/text-to-model') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 0, data: { task_id: taskId, status: 'queued' } }));
        } else if (req.url === `/tasks/${taskId}`) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 0, data: { task_id: taskId, status: 'success', progress: 100, output: { model_url: `http://127.0.0.1:${server.address().port}/model.glb` } } }));
        } else if (req.url === '/model.glb') {
          res.writeHead(200, { 'content-type': 'model/gltf-binary' });
          res.end(GLB);
        } else {
          res.writeHead(404); res.end('{}');
        }
      });
    });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    try {
      const port = server.address().port;
      const { stdout: out } = await execFileP(process.execPath, [path.join(APP, 'bin', 'mesh.mjs'), 'gen', 'a tiny sea chest', '--json'], {
        cwd: dir, encoding: 'utf8',
        env: { ...process.env, COSPRITE_HOME: home2, TRIPO_API_KEY: 'cli-test-key-7777', TRIPO_BASE_URL: `http://127.0.0.1:${port}` },
      });
      const r = JSON.parse(out);
      expect(r).toMatchObject({ path: 'models/a-tiny-sea-chest.glb', source: 'models/a-tiny-sea-chest.source.json', provider: 'tripo', triangles: 12 });
      expect(fs.existsSync(path.join(dir, r.path))).toBe(true);
      expect(fs.existsSync(path.join(dir, r.source))).toBe(true);
      expect(fs.existsSync(path.join(dir, r.raw))).toBe(true);
      expect(requests.find((q) => q.url === '/generation/text-to-model').auth).toBe('Bearer cli-test-key-7777');
      expect(JSON.parse(requests.find((q) => q.url === '/generation/text-to-model').body)).toMatchObject({ prompt: 'a tiny sea chest', model: 'v3.5-20261108' });
      expect(out).not.toContain('cli-test-key-7777');
    } finally {
      await new Promise((ok) => server.close(ok));
    }
  });

  it('generates through a local fal-compatible queue in low-poly mode', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-cli3d-fal-'));
    const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-cli3d-fal-home-'));
    const requests = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        const base = `http://127.0.0.1:${server.address().port}`;
        requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
        if (req.method === 'POST' && req.url === '/hyper3d/lowpoly/text-to-3d') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ request_id: 'cli-fal-1', status_url: `${base}/requests/cli-fal-1/status`, response_url: `${base}/requests/cli-fal-1` }));
        } else if (req.url === '/requests/cli-fal-1/status') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: 'COMPLETED', request_id: 'cli-fal-1', response_url: `${base}/requests/cli-fal-1` }));
        } else if (req.url === '/requests/cli-fal-1') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ model_mesh: { url: `${base}/model.glb` }, textures: [] }));
        } else if (req.url === '/model.glb') {
          res.writeHead(200, { 'content-type': 'model/gltf-binary' });
          res.end(GLB);
        } else {
          res.writeHead(404); res.end('{}');
        }
      });
    });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    try {
      const port = server.address().port;
      const { stdout: out } = await execFileP(process.execPath, [path.join(APP, 'bin', 'mesh.mjs'), 'gen', 'a tiny low-poly crate', '--provider', 'fal', '--mode', 'low-poly', '--face-limit', '4000', '--json'], {
        cwd: dir, encoding: 'utf8',
        env: { ...process.env, COSPRITE_HOME: home2, FAL_KEY: 'cli-fal-key-7777', FAL_API_KEY: '', FAL_BASE_URL: `http://127.0.0.1:${port}`, TRIPO_API_KEY: '' },
      });
      const r = JSON.parse(out);
      expect(r).toMatchObject({ path: 'models/a-tiny-low-poly-crate.glb', source: 'models/a-tiny-low-poly-crate.source.json', provider: 'fal', model: 'hyper3d/lowpoly/text-to-3d', mode: 'low-poly', triangles: 12 });
      expect(fs.existsSync(path.join(dir, r.path))).toBe(true);
      expect(fs.existsSync(path.join(dir, r.source))).toBe(true);
      expect(fs.existsSync(path.join(dir, r.raw))).toBe(true);
      const submit = requests.find((q) => q.method === 'POST' && q.url === '/hyper3d/lowpoly/text-to-3d');
      expect(submit.auth).toBe('Key cli-fal-key-7777');
      expect(JSON.parse(submit.body)).toMatchObject({ prompt: 'a tiny low-poly crate', material: 'PBR', geometry_file_format: 'glb', face_count: 4000 });
      expect(requests.filter((q) => q.url.startsWith('/requests/')).every((q) => q.auth === 'Key cli-fal-key-7777')).toBe(true);
      const download = requests.find((q) => q.url === '/model.glb');
      expect(download.auth).toBeUndefined();
      expect(out).not.toContain('cli-fal-key-7777');
    } finally {
      await new Promise((ok) => server.close(ok));
    }
  });

  it('connects a custom provider and generates through a local HTTP endpoint', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-cli3d-custom-'));
    const requests = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        const base = `http://127.0.0.1:${server.address().port}`;
        requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
        if (req.method === 'POST' && req.url === '/v1/generate') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: 'acme-1' }));
        } else if (req.url === '/v1/jobs/acme-1') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: 'done', model: `${base}/model.glb` }));
        } else if (req.url === '/model.glb') {
          res.writeHead(200, { 'content-type': 'model/gltf-binary' });
          res.end(GLB);
        } else {
          res.writeHead(404); res.end('{}');
        }
      });
    });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      fs.writeFileSync(path.join(dir, 'mapping.json'), JSON.stringify({
        text: { path: '/v1/generate', body: { prompt: '{{prompt}}', model: '{{model}}' } },
        poll: { path: '/v1/jobs/{{taskId}}', statusPath: 'status', success: ['done'], failure: ['failed'], resultPath: 'model' },
      }));
      const env = { ...process.env, COSPRITE_HOME: dir, TRIPO_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', ACME_KEY: '' };
      const run = (args, extra = {}) => execFileSync(process.execPath, [path.join(APP, 'bin', 'mesh.mjs'), ...args], {
        cwd: dir, encoding: 'utf8', env: { ...env, ...extra },
      });
      let out = run(['providers', 'add', 'acme', '--name', 'Acme 3D', '--protocol', 'http', '--base-url', base, '--model', 'acme-v1', '--env', 'ACME_KEY', '--key', 'acme-secret-5555', '--mapping', '@mapping.json']);
      expect(out).toContain('✓ acme');
      expect(out).toContain('Acme 3D');
      expect(out).toContain(base);
      expect(out).not.toContain('acme-secret-5555');
      let cfg = JSON.parse(fs.readFileSync(path.join(dir, 'providers.json'), 'utf8'));
      expect(cfg.modelProviders.acme).toMatchObject({ name: 'Acme 3D', protocol: 'http', baseUrl: base, model: 'acme-v1', env: 'ACME_KEY', key: 'acme-secret-5555' });
      expect(cfg.modelProviders.acme.mapping.poll.resultPath).toBe('model');

      const { stdout: genOut } = await execFileP(process.execPath, [path.join(APP, 'bin', 'mesh.mjs'), 'gen', 'a tiny acme crate', '--provider', 'acme', '--json'], {
        cwd: dir, encoding: 'utf8', env,
      });
      const r = JSON.parse(genOut);
      expect(r).toMatchObject({ path: 'models/a-tiny-acme-crate.glb', source: 'models/a-tiny-acme-crate.source.json', provider: 'acme', model: 'acme-v1', triangles: 12 });
      expect(fs.existsSync(path.join(dir, r.path))).toBe(true);
      expect(fs.existsSync(path.join(dir, r.source))).toBe(true);
      expect(fs.existsSync(path.join(dir, r.raw))).toBe(true);
      const submit = requests.find((q) => q.method === 'POST' && q.url === '/v1/generate');
      expect(submit.auth).toBe('Bearer acme-secret-5555');
      expect(JSON.parse(submit.body)).toEqual({ prompt: 'a tiny acme crate', model: 'acme-v1' });
      expect(requests.find((q) => q.url === '/v1/jobs/acme-1').auth).toBe('Bearer acme-secret-5555');
      expect(requests.find((q) => q.url === '/model.glb').auth).toBeUndefined();
      expect(genOut).not.toContain('acme-secret-5555');

      out = run(['providers', 'remove', 'acme']);
      expect(out).not.toContain('✓ acme');
      cfg = JSON.parse(fs.readFileSync(path.join(dir, 'providers.json'), 'utf8'));
      expect(cfg.modelProviders.acme).toBeUndefined();
    } finally {
      await new Promise((ok) => server.close(ok));
    }
  });
});

describe('mocked app API flow for 3D generation', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('loads providers, posts the request to /api/gen/model and surfaces socket progress and warnings', async () => {
    const { api } = await import('../src/lib/api.ts');
    const { buildModelRequest, runModelGeneration, modelGenWarnings, defaultModelProviderId, modelProviderReady } = await import('../src/model3d/generate.ts');
    const fetchMock = vi.fn(async (url, init = {}) => {
      if (String(url) === '/api/gen/model-providers') {
        return new Response(JSON.stringify({
          providers: [{ id: 'tripo', name: 'Tripo', blurb: 'Text to GLB', site: 'https://example.test', env: ['TRIPO_API_KEY'], configured: true, source: 'settings', hint: '…1234', model: 'v3.5-20261108' }],
          defaults: { model: 'tripo' }, configFile: '/tmp/providers.json',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      expect(String(url)).toBe('/api/gen/model');
      expect(init.method).toBe('POST');
      expect(init.headers['content-type']).toBe('application/json');
      const body = JSON.parse(init.body);
      expect(body).toEqual({ prompt: 'a treasure chest', provider: 'tripo', model: 'v3.5-20261108', texture: true, pbr: true, faceLimit: 20000, jobId: 'gen_flow_1' });
      expect(init.body).not.toContain('trip_secret');
      return new Response(JSON.stringify({
        ok: true,
        path: 'models/a-treasure-chest.glb', source: 'models/a-treasure-chest.source.json', raw: 'generated/a-treasure-chest-202601011200.glb',
        provider: 'tripo', model: 'v3.5-20261108', triangles: 12,
        checks: { ok: true, errors: [], warnings: [{ code: 'boundary-edge', path: 'primitives[0]', message: '4 boundary edges (open mesh or holes)' }] },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const info = await api.modelProviders();
    expect(defaultModelProviderId(info)).toBe('tripo');
    expect(modelProviderReady(info, 'tripo')).toBe(true);
    expect(JSON.stringify(info)).not.toContain('trip_secret');

    const listeners = new Set();
    const states = [];
    const built = buildModelRequest({ prompt: '  a treasure chest  ', provider: 'tripo', model: 'v3.5-20261108', texture: true, pbr: true, faceLimit: '20000' });
    expect(built.ok).toBe(true);
    const final = await runModelGeneration(built.body, {
      jobId: 'gen_flow_1',
      generate: async (payload) => {
        for (const l of listeners) l({ type: 'gen', id: payload.jobId, text: 'asking Tripo (v3.5-20261108)' });
        const pending = api.generateModel(payload);
        for (const l of listeners) l({ type: 'gen', id: payload.jobId, text: 'Tripo running… 50%' });
        return pending;
      },
      subscribe: (handler) => { listeners.add(handler); return () => listeners.delete(handler); },
      onState: (s) => states.push(s),
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(states.map((s) => s.phase)).toEqual(['submitting', 'running', 'running', 'done']);
    expect(states[1].text).toBe('asking Tripo (v3.5-20261108)');
    expect(states[2].text).toBe('Tripo running… 50%');
    expect(final.phase).toBe('done');
    expect(final.result).toMatchObject({ path: 'models/a-treasure-chest.glb', source: 'models/a-treasure-chest.source.json', raw: 'generated/a-treasure-chest-202601011200.glb' });
    expect(modelGenWarnings(final.result)).toEqual(['4 boundary edges (open mesh or holes)']);
    expect(listeners.size).toBe(0);
  });

  it('never starts a second request while one is pending and reports the server error', async () => {
    const { api } = await import('../src/lib/api.ts');
    const { buildModelRequest, runModelGeneration } = await import('../src/model3d/generate.ts');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: 'Tripo has no API key. Add one in cosprite under Providers → 3D model providers, or set TRIPO_API_KEY.' }),
      { status: 500, headers: { 'content-type': 'application/json' } },
    )));
    const built = buildModelRequest({ prompt: 'a lantern', provider: 'tripo' });
    const failedStates = [];
    const failed = await runModelGeneration(built.body, {
      jobId: 'gen_err',
      generate: (payload) => api.generateModel(payload),
      onState: (s) => failedStates.push(s),
    });
    expect(failed.phase).toBe('error');
    expect(failed.error).toMatch(/TRIPO_API_KEY/);
    expect(failed.result).toBeNull();
    expect(failedStates[failedStates.length - 1]).toBe(failed);

    let calls = 0;
    let resolve;
    const pending = new Promise((r) => { resolve = r; });
    const seen = [];
    const first = runModelGeneration(built.body, {
      jobId: 'gen_double',
      generate: () => { calls++; return pending; },
      onState: (s) => seen.push(s),
    });
    expect(seen[0]).toMatchObject({ phase: 'submitting' });
    const second = await runModelGeneration(built.body, {
      jobId: 'gen_double_2',
      generate: () => { calls++; return Promise.resolve({ path: 'models/never.glb' }); },
      onState: (s) => seen.push(s),
      initialState: seen[0],
    });
    expect(second).toBe(seen[0]);
    expect(calls).toBe(1);
    resolve({ path: 'models/a-lantern.glb', checks: { ok: true, warnings: [] } });
    const done = await first;
    expect(done.phase).toBe('done');
    expect(done.result.path).toBe('models/a-lantern.glb');
    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(1);
  });
});
