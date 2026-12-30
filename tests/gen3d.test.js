// 3D generation pipeline against fake generic HTTP provider APIs (no network, no credits spent).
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
const ENV = ['ACME_KEY', 'ACME_API_KEY', 'MINI_KEY', 'BROKEN_TEST_KEY', 'COSPRITE_HOME'];
const APP = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const GLB = cubeGLB();
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

const execFileP = promisify(execFile);
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const freshRoot = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cos-gen3d-')));
const ctxFor = (root, onStatus) => ({ root, folders: { models: 'models' }, onStatus });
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
  for (const k of ['ACME_KEY', 'ACME_API_KEY', 'MINI_KEY', 'BROKEN_TEST_KEY']) delete process.env[k];
  fs.rmSync(P3.CONFIG_FILE, { force: true });
});
afterAll(() => {
  P3.setFetch(null);
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

describe('generic 3D model providers', () => {
  it('lists only connected providers and validates and saves them without exposing keys', async () => {
    let info = P3.listModelProviders();
    expect(info.providers).toEqual([]);
    expect(info.defaults.model).toBeNull();
    expect(info.configFile).toBe(P3.CONFIG_FILE);
    for (const removed of ['tripo', 'fal', 'meshy']) {
      await expect(P3.saveModelProvider(removed, { key: 'x' })).rejects.toThrow(/unknown model provider/);
      await expect(G3.genModel(ctxFor(freshRoot()), { prompt: 'a chest', provider: removed })).rejects.toThrow(/unknown model provider/);
    }

    await expect(P3.saveModelProvider('broken', { name: 'Broken', baseUrl: 'not a url', model: 'm' })).rejects.toThrow(/not a valid URL/);
    await expect(P3.saveModelProvider('broken1', { name: 'Broken' })).rejects.toThrow(/needs a base URL/);
    await expect(P3.saveModelProvider('broken2', { name: 'Broken', baseUrl: 'https://api.example.test' })).rejects.toThrow(/needs a default model/);
    await expect(P3.saveModelProvider('broken3', { name: 'Broken', baseUrl: 'https://api.example.test', model: 'm', mapping: '{bad' })).rejects.toThrow(/API mapping is not valid JSON/);
    await expect(P3.saveModelProvider('broken4', { name: 'Broken', baseUrl: 'https://api.example.test', model: 'm', mapping: {} })).rejects.toThrow(/needs a text and\/or image request/);
    await expect(P3.saveModelProvider('broken5', { name: 'Broken', baseUrl: 'https://api.example.test', model: 'm', mapping: { text: { path: '/x' }, auth: { header: 'Bad Header' } } })).rejects.toThrow(/auth\.header must be an HTTP header name/);
    await expect(P3.saveModelProvider('Broken Id', { name: 'Broken', baseUrl: 'https://api.example.test', model: 'm' })).rejects.toThrow(/provider id/);
    await expect(P3.saveModelProvider('openai', { name: 'OpenAI', baseUrl: 'https://api.example.test', model: 'm' })).rejects.toThrow(/reserved/);
    await expect(P3.saveModelProvider('nope', {})).rejects.toThrow(/unknown model provider/);
    await expect(P3.saveModelProvider('nope', { remove: true })).rejects.toThrow(/unknown model provider/);

    info = await P3.saveModelProvider('acme', {
      name: 'Acme 3D', baseUrl: 'https://api.acme.test/', model: 'acme-4',
      key: 'acme-secret-1234', env: 'ACME_KEY',
      mapping: { text: { path: '/v2/text', body: { prompt: '{{prompt}}', model: '{{model}}' } }, poll: { path: '/v2/text/{{taskId}}' } },
    });
    expect(row(info, 'acme')).toMatchObject({
      name: 'Acme 3D', baseUrl: 'https://api.acme.test', model: 'acme-4',
      configured: true, source: 'settings', hint: '…1234', env: ['ACME_KEY'],
    });
    expect(row(info, 'acme').mapping.poll.path).toBe('/v2/text/{{taskId}}');
    expect(row(info, 'acme').protocol).toBeUndefined();
    expect(row(info, 'acme').mode).toBeUndefined();
    expect(JSON.stringify(info)).not.toContain('acme-secret');
    expect(P3.resolveModelTarget({ provider: 'acme' })).toMatchObject({ id: 'acme', key: 'acme-secret-1234', model: 'acme-4', baseUrl: 'https://api.acme.test' });
    expect((fs.statSync(P3.CONFIG_FILE).mode & 0o777).toString(8)).toBe('600');

    process.env.ACME_KEY = 'acme-env-9999';
    expect(row(P3.listModelProviders(), 'acme')).toMatchObject({ configured: true, source: 'ACME_KEY', hint: '…9999' });
    expect(P3.resolveModelTarget({ provider: 'acme' }).key).toBe('acme-env-9999');
    delete process.env.ACME_KEY;

    info = await P3.saveModelProvider('acme', { model: 'acme-5', defaultFor: 'model' });
    expect(info.defaults.model).toBe('acme');
    expect(P3.resolveModelTarget({}).id).toBe('acme');
    expect(row(info, 'acme')).toMatchObject({ model: 'acme-5', baseUrl: 'https://api.acme.test' });
    await expect(P3.saveModelProvider('acme', { model: '' })).rejects.toThrow(/needs a default model/);

    info = await P3.saveModelProvider('beta', { name: 'Beta 3D', baseUrl: 'https://api.beta.test', model: 'beta-1', key: 'beta-secret-0000' });
    expect(info.defaults.model).toBe('acme');
    expect(P3.resolveModelTarget({ provider: 'beta' }).model).toBe('beta-1');
    info = await P3.saveModelProvider('acme', { remove: true });
    expect(row(info, 'acme')).toBeUndefined();
    expect(info.defaults.model).toBe('beta');
    info = await P3.saveModelProvider('beta', { key: '' });
    expect(row(info, 'beta')).toMatchObject({ configured: false, source: null, hint: null });
    expect(info.defaults.model).toBeNull();
    info = await P3.saveModelProvider('beta', { remove: true });
    expect(info.providers).toEqual([]);
    expect(info.defaults.model).toBeNull();
  });

  it('refuses generation without a provider or key before touching the network', async () => {
    let called = false;
    P3.setFetch(async () => { called = true; throw new Error('must not call'); });
    await expect(G3.genModel(ctxFor(freshRoot()), { prompt: 'a chest' })).rejects.toThrow(/no 3D model provider is configured/);
    await expect(G3.genModel(ctxFor(freshRoot()), { prompt: 'a chest', provider: 'nope' })).rejects.toThrow(/unknown model provider/);
    expect(called).toBe(false);

    await P3.saveModelProvider('mini', { name: 'Mini 3D', baseUrl: 'https://api.mini.test', model: 'mini-1', env: 'MINI_KEY' });
    await expect(G3.genModel(ctxFor(freshRoot()), { prompt: 'a chest', provider: 'mini' })).rejects.toThrow(/Mini 3D has no API key[\s\S]*MINI_KEY/);
    expect(called).toBe(false);

    await P3.saveModelProvider('mini', { key: 'mini-secret-1234' });
    const root = freshRoot();
    await expect(G3.genModel(ctxFor(root), { prompt: '', provider: 'mini' })).rejects.toThrow(/prompt or a reference image/);
    await expect(G3.genModel(ctxFor(root), { prompt: 'x'.repeat(1025), provider: 'mini' })).rejects.toThrow(/1025 characters; the limit is 1024/);
    await expect(G3.genModel(ctxFor(root), { prompt: 'a chest', provider: 'mini', faceLimit: 0 })).rejects.toThrow(/face-limit must be a positive integer/);
    await expect(G3.genModel(ctxFor(root), { ref: '../outside.png', provider: 'mini' })).rejects.toThrow(/escapes the project/);
    expect(called).toBe(false);
  });

  it('uses the default HTTP mapping for text and image, polls to success and never overwrites a model', async () => {
    const base = 'https://api.acme.test';
    await P3.saveModelProvider('acme', { name: 'Acme 3D', baseUrl: base, model: 'acme-v1', key: 'acme-secret-1234' });
    const calls = [];
    let created = 0;
    const polled = new Set();
    P3.setFetch(async (url, init = {}) => {
      const u = String(url);
      calls.push({ url: u, init });
      if (init.method === 'POST' && u === `${base}/text-to-3d`) return json({ id: `def-${++created}` });
      if (init.method === 'POST' && u === `${base}/image-to-3d`) return json({ id: `def-${++created}` });
      if (u.startsWith(`${base}/tasks/`)) {
        const id = u.slice(`${base}/tasks/`.length);
        if (!polled.has(id)) {
          polled.add(id);
          return json({ status: 'running', progress: 50 });
        }
        return json({ status: 'succeeded', result: { url: `${base}/files/${id}.glb?sig=secret` } });
      }
      if (u.startsWith(`${base}/files/`)) return new Response(GLB, { headers: { 'content-type': 'model/gltf-binary' } });
      throw new Error('unexpected request ' + u);
    });

    const root = freshRoot();
    const statuses = [];
    const r = await G3.genModel(ctxFor(root, (s) => statuses.push(s)), { prompt: 'a stone well', provider: 'acme', pollEvery: 1 });
    expect(r).toMatchObject({ path: 'models/a-stone-well.glb', source: 'models/a-stone-well.source.json', provider: 'acme', model: 'acme-v1', size: GLB.length, triangles: 12 });
    expect(r.mode).toBeUndefined();
    const submit = calls.find((c) => c.url === `${base}/text-to-3d`);
    expect(submit.init.headers.Authorization).toBe('Bearer acme-secret-1234');
    expect(JSON.parse(submit.init.body)).toEqual({ prompt: 'a stone well', model: 'acme-v1' });
    expect(statuses.some((s) => /Acme 3D running/i.test(s))).toBe(true);
    expect(calls.find((c) => c.url.startsWith(`${base}/files/`)).init.headers).toBeUndefined();
    const source = JSON.parse(fs.readFileSync(path.join(root, r.source), 'utf8'));
    expect(source).toMatchObject({ format: 'cosprite/source@1', kind: 'model', provider: 'acme', model: 'acme-v1', prompt: 'a stone well', taskId: 'def-1' });
    expect(source.mode).toBeUndefined();
    expect(JSON.stringify(source)).not.toContain('acme-secret');
    expect(JSON.stringify(source)).not.toContain('sig=secret');

    const r2 = await G3.genModel(ctxFor(root), { prompt: 'a stone well', provider: 'acme', pollEvery: 1 });
    expect(r2.path).toBe('models/a-stone-well-2.glb');
    expect(r2.source).toBe('models/a-stone-well-2.source.json');
    expect(r2.raw).not.toBe(r.raw);
    expect(fs.existsSync(path.join(root, r2.path))).toBe(true);
    expect(fs.existsSync(path.join(root, r2.raw))).toBe(true);

    const imgRoot = freshRoot();
    fs.mkdirSync(path.join(imgRoot, 'refs'), { recursive: true });
    fs.writeFileSync(path.join(imgRoot, 'refs', 'concept.png'), PNG_1X1);
    const r3 = await G3.genModel(ctxFor(imgRoot), { ref: 'refs/concept.png', name: 'well concept', provider: 'acme', pollEvery: 1 });
    expect(r3).toMatchObject({ path: 'models/well-concept.glb', provider: 'acme', model: 'acme-v1', triangles: 12 });
    const imgSubmit = calls.find((c) => c.url === `${base}/image-to-3d`);
    expect(JSON.parse(imgSubmit.init.body)).toEqual({ image_url: `data:image/png;base64,${PNG_1X1.toString('base64')}`, model: 'acme-v1' });
    const imgSource = JSON.parse(fs.readFileSync(path.join(imgRoot, r3.source), 'utf8'));
    expect(imgSource).toMatchObject({ provider: 'acme', model: 'acme-v1', ref: 'refs/concept.png', taskId: 'def-3' });
    expect(imgSource.prompt).toBeUndefined();
  });

  it('maps custom requests, templates, progress and result paths and writes provenance', async () => {
    const base = 'https://api.acme.test';
    await P3.saveModelProvider('acme', {
      name: 'Acme 3D', baseUrl: base, model: 'acme-4', key: 'acme-secret-1234',
      mapping: {
        taskIdPath: 'result',
        text: { path: '/v2/text', body: { prompt: '{{prompt}}', model: '{{model}}', target_polycount: '{{faceLimit}}', texture: '{{texture}}', missing: '{{notSet}}' }, poll: { path: '/v2/text/{{taskId}}' } },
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
    const r = await G3.genModel(ctxFor(root, (s) => statuses.push(s)), { prompt: 'a stone well', provider: 'acme', faceLimit: 4000, pollEvery: 1 });
    expect(r).toMatchObject({ path: 'models/a-stone-well.glb', source: 'models/a-stone-well.source.json', provider: 'acme', model: 'acme-4', size: GLB.length, triangles: 12 });
    const submit = calls.find((c) => c.url === `${base}/v2/text`);
    expect(submit.init.headers.Authorization).toBe('Bearer acme-secret-1234');
    expect(JSON.parse(submit.init.body)).toEqual({ prompt: 'a stone well', model: 'acme-4', target_polycount: 4000, texture: true });
    expect(calls.filter((c) => c.url === `${base}/v2/text/http-text-1`)).toHaveLength(2);
    expect(statuses.some((s) => /Acme 3D RUNNING.*30/.test(s))).toBe(true);
    expect(calls.find((c) => c.url === `${base}/files/text.glb?sig=secret`).init.headers).toBeUndefined();
    const source = JSON.parse(fs.readFileSync(path.join(root, r.source), 'utf8'));
    expect(source).toMatchObject({
      format: 'cosprite/source@1', kind: 'model', provider: 'acme', model: 'acme-4', prompt: 'a stone well',
      taskId: 'http-text-1', raw: r.raw, params: { texture: true, pbr: true, face_limit: 4000 },
    });
    expect(source.mode).toBeUndefined();
    expect(source.checks.ok).toBe(true);
    expect(JSON.stringify(source)).not.toMatch(/acme-secret|files\/text\.glb|sig=secret/);

    const imgRoot = freshRoot();
    fs.mkdirSync(path.join(imgRoot, 'refs'), { recursive: true });
    fs.writeFileSync(path.join(imgRoot, 'refs', 'concept.png'), PNG_1X1);
    const r2 = await G3.genModel(ctxFor(imgRoot), { ref: 'refs/concept.png', name: 'well concept', provider: 'acme', pollEvery: 1 });
    expect(r2).toMatchObject({ path: 'models/well-concept.glb', provider: 'acme', model: 'acme-4', triangles: 12 });
    const imageSubmit = calls.find((c) => c.url === `${base}/v2/image`);
    expect(JSON.parse(imageSubmit.init.body)).toEqual({
      image_url: `data:image/png;base64,${PNG_1X1.toString('base64')}`, model: 'acme-4',
    });
    const imageSource = JSON.parse(fs.readFileSync(path.join(imgRoot, r2.source), 'utf8'));
    expect(imageSource).toMatchObject({ provider: 'acme', model: 'acme-4', ref: 'refs/concept.png', taskId: 'http-image-2' });
    expect(imageSource.prompt).toBeUndefined();
    expect(calls.find((c) => c.url === `${base}/files/image.glb?sig=secret`).init.headers).toBeUndefined();
  });

  it('sends texture and face-limit variables and uses a direct result URL against the base URL', async () => {
    const base = 'https://api.tpl.test';
    await P3.saveModelProvider('tpl', {
      name: 'Template 3D', baseUrl: base, model: 'tpl-1', key: 'tpl-secret-1234',
      mapping: {
        text: { path: '/make', body: { p: '{{prompt}}', m: '{{model}}', tex: '{{texture}}', pbr: '{{pbr}}', lim: '{{faceLimit}}' } },
        poll: { statusPath: 'status', success: ['ok'], failure: ['no'], resultPath: 'url' },
      },
    });
    const calls = [];
    P3.setFetch(async (url, init = {}) => {
      const u = String(url);
      calls.push({ url: u, init });
      if (init.method === 'POST' && u === `${base}/make`) return json({ url: '/files/direct.glb' });
      if (u === `${base}/files/direct.glb`) return new Response(GLB, { headers: { 'content-type': 'model/gltf-binary' } });
      throw new Error('unexpected request ' + u);
    });
    const root = freshRoot();
    const r = await G3.genModel(ctxFor(root), { prompt: 'a tpl crate', provider: 'tpl', texture: false, faceLimit: 2500 });
    expect(r).toMatchObject({ provider: 'tpl', model: 'tpl-1', triangles: 12 });
    expect(JSON.parse(calls.find((c) => c.url === `${base}/make`).init.body)).toEqual({ p: 'a tpl crate', m: 'tpl-1', tex: false, pbr: false, lim: 2500 });
    const source = JSON.parse(fs.readFileSync(path.join(root, r.source), 'utf8'));
    expect(source).toMatchObject({ provider: 'tpl', model: 'tpl-1', taskId: 'direct', params: { texture: false, pbr: false, face_limit: 2500 } });
    expect(calls.find((c) => c.url === `${base}/files/direct.glb`).init.headers).toBeUndefined();
  });

  it('surfaces missing mapping, custom auth, failed polls and bad results without writing files', async () => {
    const base = 'https://api.mini.test';
    await P3.saveModelProvider('mini', {
      name: 'Mini 3D', baseUrl: base, model: 'mini-1', env: 'BROKEN_TEST_KEY',
      mapping: {
        auth: { header: 'X-API-Key', prefix: '' },
        text: { path: '/make', body: { prompt: '{{prompt}}' } },
        poll: { path: '/jobs/{{taskId}}', statusPath: 'state', success: ['ready'], failure: ['bad'], resultPath: 'url', errorPath: 'error.message' },
      },
    });
    let called = false;
    P3.setFetch(async () => { called = true; throw new Error('must not call'); });
    await expect(G3.genModel(ctxFor(freshRoot()), { prompt: 'a tiny well', provider: 'mini', pollEvery: 1 })).rejects.toThrow(/Mini 3D has no API key[\s\S]*BROKEN_TEST_KEY/);
    expect(called).toBe(false);

    process.env.BROKEN_TEST_KEY = 'mini-key-1234';
    const refRoot = freshRoot();
    fs.mkdirSync(path.join(refRoot, 'refs'), { recursive: true });
    fs.writeFileSync(path.join(refRoot, 'refs', 'concept.png'), PNG_1X1);
    await expect(G3.genModel(ctxFor(refRoot), { ref: 'refs/concept.png', provider: 'mini', pollEvery: 1 })).rejects.toThrow(/Mini 3D has no image-to-3D request mapping/);
    expect(called).toBe(false);

    const seen = [];
    let root = freshRoot();
    P3.setFetch(async (url, init = {}) => {
      seen.push({ url: String(url), init });
      if (init.method === 'POST') {
        expect(init.headers['X-API-Key']).toBe('mini-key-1234');
        return json({ id: 'mini-job-1' });
      }
      return json({ state: 'bad', error: { message: 'geometry exploded' } });
    });
    await expect(G3.genModel(ctxFor(root), { prompt: 'a tiny well', provider: 'mini', pollEvery: 1 })).rejects.toThrow(/Mini 3D task bad: geometry exploded[\s\S]*mini-job-1 was already submitted/);
    expect(seen.find((s) => s.init.method === 'POST').init.headers.Authorization).toBeUndefined();
    expect(fs.existsSync(path.join(root, 'models'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'generated'))).toBe(false);

    root = freshRoot();
    P3.setFetch(async (url, init = {}) => init.method === 'POST' ? json({ id: 'mini-net-1' }) : (() => { throw new Error('socket closed'); })());
    await expect(G3.genModel(ctxFor(root), { prompt: 'a tiny well', provider: 'mini', pollEvery: 1 })).rejects.toThrow(/checking the Mini 3D task failed: socket closed[\s\S]*mini-net-1 was already submitted/);
    expect(fs.existsSync(path.join(root, 'models'))).toBe(false);

    root = freshRoot();
    P3.setFetch(async () => json({ ok: true }));
    await expect(G3.genModel(ctxFor(root), { prompt: 'a tiny well', provider: 'mini', pollEvery: 1 })).rejects.toThrow(/response has no task id at "id" or model URL at "url"/);
    expect(fs.existsSync(path.join(root, 'models'))).toBe(false);

    root = freshRoot();
    P3.setFetch(async (url, init = {}) => init.method === 'POST' ? json({ id: 'mini-ok-1' }) : json({ state: 'ready' }));
    await expect(G3.genModel(ctxFor(root), { prompt: 'a tiny well', provider: 'mini', pollEvery: 1 })).rejects.toThrow(/Mini 3D task succeeded but returned no model URL at "url"/);
    expect(fs.existsSync(path.join(root, 'models'))).toBe(false);

    root = freshRoot();
    P3.setFetch(async (url, init = {}) => {
      if (init.method === 'POST') return json({ id: 'mini-bad-glb' });
      if (String(url) === `${base}/jobs/mini-bad-glb`) return json({ state: 'ready', url: `${base}/files/bad.glb` });
      return new Response('not a glb', { status: 200 });
    });
    await expect(G3.genModel(ctxFor(root), { prompt: 'a tiny well', provider: 'mini', pollEvery: 1 })).rejects.toThrow(/not a valid GLB[\s\S]*mini-bad-glb was already submitted/);
    expect(fs.existsSync(path.join(root, 'models'))).toBe(false);
  });
});

describe('mesh CLI 3D generation', () => {
  it('lists no providers, connects, updates and removes a generic provider without echoing its key', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-cli3d-'));
    fs.writeFileSync(path.join(dir, 'mapping.json'), JSON.stringify({
      text: { path: '/make', body: { prompt: '{{prompt}}' } },
      poll: { path: '/jobs/{{taskId}}', statusPath: 'status', success: ['done'], failure: ['failed'], resultPath: 'url' },
    }));
    const run = (args, extraEnv = {}) => execFileSync(process.execPath, [path.join(APP, 'bin', 'mesh.mjs'), ...args], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, COSPRITE_HOME: dir, ACME_KEY: '', ...extraEnv },
    });
    let out = run(['providers']);
    expect(out).toContain('no 3D model provider connected');
    expect(out).toContain('default 3D model provider: none');
    out = run(['providers', 'add', 'acme', '--name', 'Acme 3D', '--base-url', 'https://api.acme.test', '--model', 'acme-v1', '--key', 'acme-cli-secret-4321', '--env', 'ACME_KEY', '--mapping', '@mapping.json']);
    expect(out).toContain('✓ acme');
    expect(out).toContain('Acme 3D');
    expect(out).toContain('…4321');
    expect(out).toContain('acme-v1');
    expect(out).toContain('https://api.acme.test');
    expect(out).not.toContain('acme-cli-secret-4321');
    let cfg = JSON.parse(fs.readFileSync(path.join(dir, 'providers.json'), 'utf8'));
    expect(cfg.modelProviders.acme).toMatchObject({ name: 'Acme 3D', baseUrl: 'https://api.acme.test', model: 'acme-v1', env: 'ACME_KEY', key: 'acme-cli-secret-4321' });
    expect(cfg.modelProviders.acme.protocol).toBeUndefined();
    expect(cfg.modelProviders.acme.mapping.poll.resultPath).toBe('url');

    out = run(['providers', 'set', 'acme', '--key', 'acme-cli-secret-9999', '--model', 'acme-v2']);
    expect(out).toContain('✓ acme');
    expect(out).toContain('…9999');
    expect(out).toContain('acme-v2');
    expect(out).not.toContain('acme-cli-secret-9999');
    cfg = JSON.parse(fs.readFileSync(path.join(dir, 'providers.json'), 'utf8'));
    expect(cfg.modelProviders.acme).toMatchObject({ key: 'acme-cli-secret-9999', model: 'acme-v2' });

    out = run(['providers', 'remove', 'acme']);
    expect(out).not.toContain('✓ acme');
    expect(out).toContain('no 3D model provider connected');
    cfg = JSON.parse(fs.readFileSync(path.join(dir, 'providers.json'), 'utf8'));
    expect(cfg.modelProviders.acme).toBeUndefined();
  });

  it('connects a generic provider and generates through a local HTTP endpoint', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-cli3d-gen-'));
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
      const env = { ...process.env, COSPRITE_HOME: dir, ACME_KEY: '' };
      const run = (args) => execFileSync(process.execPath, [path.join(APP, 'bin', 'mesh.mjs'), ...args], { cwd: dir, encoding: 'utf8', env });
      let out = run(['providers', 'add', 'acme', '--name', 'Acme 3D', '--base-url', base, '--model', 'acme-v1', '--env', 'ACME_KEY', '--key', 'acme-cli-secret-5555', '--mapping', '@mapping.json']);
      expect(out).toContain('✓ acme');
      expect(out).not.toContain('acme-cli-secret-5555');

      const { stdout: genOut } = await execFileP(process.execPath, [path.join(APP, 'bin', 'mesh.mjs'), 'gen', 'a tiny acme crate', '--provider', 'acme', '--json'], { cwd: dir, encoding: 'utf8', env });
      const r = JSON.parse(genOut);
      expect(r).toMatchObject({ path: 'models/a-tiny-acme-crate.glb', source: 'models/a-tiny-acme-crate.source.json', provider: 'acme', model: 'acme-v1', triangles: 12 });
      expect(r.mode).toBeUndefined();
      expect(fs.existsSync(path.join(dir, r.path))).toBe(true);
      expect(fs.existsSync(path.join(dir, r.source))).toBe(true);
      expect(fs.existsSync(path.join(dir, r.raw))).toBe(true);
      const submit = requests.find((q) => q.method === 'POST' && q.url === '/v1/generate');
      expect(submit.auth).toBe('Bearer acme-cli-secret-5555');
      expect(JSON.parse(submit.body)).toEqual({ prompt: 'a tiny acme crate', model: 'acme-v1' });
      expect(requests.find((q) => q.url === '/v1/jobs/acme-1').auth).toBe('Bearer acme-cli-secret-5555');
      expect(requests.find((q) => q.url === '/model.glb').auth).toBeUndefined();
      expect(genOut).not.toContain('acme-cli-secret-5555');
      const source = JSON.parse(fs.readFileSync(path.join(dir, r.source), 'utf8'));
      expect(JSON.stringify(source)).not.toContain('acme-cli-secret-5555');

      const { stdout: textOut } = await execFileP(process.execPath, [path.join(APP, 'bin', 'mesh.mjs'), 'gen', 'a tiny acme crate', '--provider', 'acme'], { cwd: dir, encoding: 'utf8', env });
      expect(textOut).toContain('wrote models/a-tiny-acme-crate-2.glb');
      expect(textOut).toContain('acme acme-v1: 12 triangles');
      expect(textOut).not.toContain('acme-cli-secret-5555');
    } finally {
      await new Promise((ok) => server.close(ok));
    }
  });
});

describe('mocked app API flow for 3D generation', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('loads connected providers, posts the request to /api/gen/model and surfaces socket progress and warnings', async () => {
    const { api } = await import('../src/lib/api.ts');
    const { buildModelRequest, runModelGeneration, modelGenWarnings, defaultModelProviderId, modelProviderReady } = await import('../src/model3d/generate.ts');
    const fetchMock = vi.fn(async (url, init = {}) => {
      if (String(url) === '/api/gen/model-providers') {
        return new Response(JSON.stringify({
          providers: [{ id: 'acme', name: 'Acme 3D', blurb: 'Generic 3D provider.', env: ['ACME_KEY'], configured: true, source: 'settings', hint: '…1234', model: 'acme-v1', baseUrl: 'https://api.acme.test' }],
          defaults: { model: 'acme' }, configFile: '/tmp/providers.json',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      expect(String(url)).toBe('/api/gen/model');
      expect(init.method).toBe('POST');
      expect(init.headers['content-type']).toBe('application/json');
      const body = JSON.parse(init.body);
      expect(body).toEqual({ prompt: 'a treasure chest', provider: 'acme', model: 'acme-v1', texture: true, pbr: true, faceLimit: 20000, jobId: 'gen_flow_1' });
      expect(init.body).not.toContain('acme-secret');
      return new Response(JSON.stringify({
        ok: true,
        path: 'models/a-treasure-chest.glb', source: 'models/a-treasure-chest.source.json', raw: 'generated/a-treasure-chest-202601011200.glb',
        provider: 'acme', model: 'acme-v1', triangles: 12,
        checks: { ok: true, errors: [], warnings: [{ code: 'boundary-edge', path: 'primitives[0]', message: '4 boundary edges (open mesh or holes)' }] },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const info = await api.modelProviders();
    expect(defaultModelProviderId(info)).toBe('acme');
    expect(modelProviderReady(info, 'acme')).toBe(true);
    expect(JSON.stringify(info)).not.toContain('acme-secret');

    const listeners = new Set();
    const states = [];
    const built = buildModelRequest({ prompt: '  a treasure chest  ', provider: 'acme', model: 'acme-v1', texture: true, pbr: true, faceLimit: '20000' });
    expect(built.ok).toBe(true);
    const final = await runModelGeneration(built.body, {
      jobId: 'gen_flow_1',
      generate: async (payload) => {
        for (const l of listeners) l({ type: 'gen', id: payload.jobId, text: 'asking Acme 3D (acme-v1)' });
        const pending = api.generateModel(payload);
        for (const l of listeners) l({ type: 'gen', id: payload.jobId, text: 'Acme 3D running… 50%' });
        return pending;
      },
      subscribe: (handler) => { listeners.add(handler); return () => listeners.delete(handler); },
      onState: (s) => states.push(s),
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(states.map((s) => s.phase)).toEqual(['submitting', 'running', 'running', 'done']);
    expect(states[1].text).toBe('asking Acme 3D (acme-v1)');
    expect(states[2].text).toBe('Acme 3D running… 50%');
    expect(final.phase).toBe('done');
    expect(final.result).toMatchObject({ path: 'models/a-treasure-chest.glb', source: 'models/a-treasure-chest.source.json', raw: 'generated/a-treasure-chest-202601011200.glb' });
    expect(modelGenWarnings(final.result)).toEqual(['4 boundary edges (open mesh or holes)']);
    expect(listeners.size).toBe(0);
  });

  it('never starts a second request while one is pending and reports the server error', async () => {
    const { api } = await import('../src/lib/api.ts');
    const { buildModelRequest, runModelGeneration } = await import('../src/model3d/generate.ts');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: 'Acme 3D has no API key. Add one in cosprite under Providers → 3D model provider, or set ACME_KEY.' }),
      { status: 500, headers: { 'content-type': 'application/json' } },
    )));
    const built = buildModelRequest({ prompt: 'a lantern', provider: 'acme' });
    const failedStates = [];
    const failed = await runModelGeneration(built.body, {
      jobId: 'gen_err',
      generate: (payload) => api.generateModel(payload),
      onState: (s) => failedStates.push(s),
    });
    expect(failed.phase).toBe('error');
    expect(failed.error).toMatch(/ACME_KEY/);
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
