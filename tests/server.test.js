// Starts the real server against a throwaway project and exercises the HTTP and WebSocket API,
// including the security guards. COSPRITE_HOME keeps the project list out of your home folder.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createSprite, stringifySprite, pack } from '../shared/spritefmt.js';
import { makeAseprite } from './helpers/aseprite-fixture.js';

const PORT = 40000 + Math.floor(Math.random() * 9000);
const BASE = `http://127.0.0.1:${PORT}`;
let proc, root, home, parent, pickerDir;

const api = (p, opts = {}) => fetch(BASE + p, opts);
const post = (p, body, headers = {}) => api(p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

beforeAll(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ss-srv-')));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-home-'));
  parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ss-parent-')));
  const doc = createSprite(8, 8); doc.layers[0].cels[0] = new Uint32Array(64).fill(pack(255, 0, 0));
  fs.mkdirSync(path.join(root, 'characters'));
  fs.writeFileSync(path.join(root, 'characters', 'hero.sprite.json'), stringifySprite(doc));
  fs.writeFileSync(path.join(root, 'ball.aseprite'), makeAseprite());
  fs.writeFileSync(path.join(root, 'evil.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const openCodeBin = path.join(home, 'opencode-fixture.mjs');
  fs.copyFileSync(new URL('./helpers/opencode-fixture.mjs', import.meta.url), openCodeBin);
  fs.chmodSync(openCodeBin, 0o755);
  if (process.platform === 'linux') {
    pickerDir = path.join(home, 'picker-bin');
    fs.mkdirSync(pickerDir);
    const zenity = path.join(pickerDir, 'zenity');
    fs.writeFileSync(zenity, `#!/bin/sh
printf '%s\\n' "$@" > "$0.args"
[ -f "$0.cancel" ] && exit 1
cat "$0.choice"
`);
    fs.chmodSync(zenity, 0o755);
  }
  const spawnEnv = { ...process.env, COSPRITE_HOME: home, OPENCODE_BIN: openCodeBin };
  if (pickerDir) spawnEnv.PATH = pickerDir + path.delimiter + (process.env.PATH || '');
  proc = spawn(process.execPath, ['server/index.mjs', '--port', String(PORT), '--workspace', root, '--no-open'], { env: spawnEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((ok, bad) => {
    const t = setTimeout(() => bad(new Error('server did not start')), 20000);
    proc.stdout.on('data', (d) => { if (String(d).includes('running')) { clearTimeout(t); ok(); } });
    proc.on('exit', (c) => bad(new Error('server exited ' + c)));
  });
}, 30000);
afterAll(() => { proc?.kill(); });

describe('workspace API', () => {
  it('describes the open project', async () => {
    const info = await (await api('/api/info')).json();
    expect(info.workspace).toBe(root);
    expect(info.project.engine).toBe('none');
  });
  it('writes and reads files', async () => {
    expect((await api('/api/file', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: 'notes/a.txt', content: 'hello' }) })).status).toBe(200);
    expect(await (await api('/api/file?path=notes/a.txt')).text()).toBe('hello');
  });
  it('refuses paths outside the project', async () => {
    expect((await api('/api/file?path=../../etc/passwd')).status).toBe(400);
    expect((await api('/api/file', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: '../x.txt', content: 'x' }) })).status).toBe(400);
  });
  it('renders sprite and Aseprite previews as PNG', async () => {
    for (const p of ['characters/hero.sprite.json', 'ball.aseprite']) {
      const r = await api('/api/preview?path=' + encodeURIComponent(p));
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toContain('png');
    }
  });
  it('imports an Aseprite file as a sprite, keeping layers, timing and tags', async () => {
    const r = await (await post('/api/import-aseprite', { path: 'ball.aseprite' })).json();
    const doc = JSON.parse(fs.readFileSync(path.join(root, r.path), 'utf8'));
    expect(doc.layers.map((l) => l.name)).toEqual(['Base', 'Detail']);
    expect(doc.frames.map((f) => f.duration)).toEqual([120, 80]);
    expect(doc.tags[0].name).toBe('blink');
  });
  it('duplicates files and folders, and deletes into the trash', async () => {
    expect((await (await post('/api/duplicate', { path: 'characters/hero.sprite.json' })).json()).path).toBe('characters/hero copy.sprite.json');
    expect((await (await post('/api/duplicate', { path: 'characters' })).json()).path).toBe('characters copy');
    expect((await api('/api/file?path=' + encodeURIComponent('characters copy'), { method: 'DELETE' })).status).toBe(200);
    expect(fs.existsSync(path.join(root, 'characters copy'))).toBe(false);
    expect(fs.readdirSync(path.join(root, '.studio', 'trash')).some((n) => n.endsWith('characters copy'))).toBe(true);
  });
  it('lists the seeded sprite, codex and 3D skills', async () => {
    expect((await (await api('/api/skills')).json()).map((s) => s.name)).toEqual(['ai-sprite-sheet', 'animation-cycle', 'cosprite-imagegen', 'mesh-gen', 'mesh-handbook', 'pixel-sprite', 'rig-animate', 'rig-build', 'rig3d-animate', 'rig3d-build', 'scene3d-export', 'sprite-from-reference', 'tileset', 'vector-art', 'vector-edit', 'vector-handbook', 'vector-trace']);
  });
});

describe('security', () => {
  it('rejects foreign Host headers (DNS rebinding)', async () => {
    const r = await new Promise((ok) => {
      import('node:http').then(({ request }) => {
        const q = request({ host: '127.0.0.1', port: PORT, path: '/api/tree', headers: { Host: 'evil.example:' + PORT } }, (res) => ok(res.statusCode));
        q.end();
      });
    });
    expect(r).toBe(403);
  });
  it('rejects writes from other websites', async () => {
    expect((await post('/api/mkdir', { path: 'x' }, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await post('/api/mkdir', { path: 'x' }, { Origin: `http://127.0.0.1:${PORT}` })).status).toBe(200);
  });
  it('refuses WebSockets from other origins and without an origin', async () => {
    for (const origin of ['https://evil.example', undefined]) {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, origin ? { origin } : {});
      const outcome = await new Promise((ok) => { ws.on('open', () => ok('open')); ws.on('unexpected-response', (_q, res) => ok(res.statusCode)); ws.on('error', () => ok('error')); });
      ws.terminate();
      expect(outcome).not.toBe('open');
    }
  });
  it('serves workspace files with a sandbox CSP so they cannot run scripts', async () => {
    const r = await api('/api/file?path=evil.svg');
    expect(r.headers.get('content-security-policy')).toContain('sandbox');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
  });
});

describe('chat prompt assembly (via the custom-command provider)', () => {
  it('adds the skill, referenced assets with a rendered PNG, and the project folder map', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { origin: `http://127.0.0.1:${PORT}` });
    await new Promise((ok) => ws.on('open', ok));
    let out = '';
    const done = new Promise((ok) => ws.on('message', (d) => { const m = JSON.parse(d); if (m.chatId !== 't') return; if (m.ev.kind === 'text_delta') out += m.ev.text; if (m.ev.kind === 'done') ok(); }));
    ws.send(JSON.stringify({ type: 'chat:send', chatId: 't', provider: 'custom', customCommand: 'printf "%s" {prompt}', prompt: 'Recolour it', refs: ['characters/hero.sprite.json'], skills: ['pixel-sprite'], images: [] }));
    await done; ws.close();
    expect(out).toContain('Recolour it');
    expect(out).toContain('<skill name="pixel-sprite">');
    expect(out).toContain('Referenced assets: characters/hero.sprite.json');
    expect(out).toContain('[Project:');
    expect(fs.existsSync(path.join(root, '.studio', 'refs', 'hero.png'))).toBe(true);
  }, 20000);
});

describe.skipIf(process.platform === 'win32')('OpenCode provider', () => {
  it('detects the configured CLI and lists unique models', async () => {
    const agents = await (await api('/api/agents')).json();
    expect(agents.opencode).toMatchObject({ name: 'OpenCode', version: '1.19.6', available: true });
    const catalog = await (await api('/api/models?provider=opencode')).json();
    expect(catalog.source).toBe('cli');
    expect(catalog.models.map((m) => m.id)).toEqual(['default', 'local/preview']);
  });

  async function chat(payload) {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { origin: BASE });
    try {
      await new Promise((ok, bad) => { ws.once('open', ok); ws.once('error', bad); });
      const events = [];
      const done = new Promise((ok, bad) => {
        const timer = setTimeout(() => bad(new Error('OpenCode did not finish')), 5000);
        ws.on('message', (d) => {
          const m = JSON.parse(d);
          if (m.chatId !== 'opencode-test') return;
          events.push(m.ev);
          if (m.ev.kind === 'done') { clearTimeout(timer); ok(events); }
        });
      });
      ws.send(JSON.stringify({ type: 'chat:send', chatId: 'opencode-test', provider: 'opencode', ...payload }));
      return await done;
    } finally { ws.close(); }
  }

  it('passes the project, model, prompt and images, then resumes the same chat', async () => {
    const image = '.studio/ref art.png';
    fs.writeFileSync(path.join(root, image), 'fixture image');
    const events = await chat({ prompt: '--attach is text\nDraw my sprite.', model: 'local/preview', images: [image], refs: ['characters/hero.sprite.json'], skills: ['pixel-sprite'] });
    const { args, prompt, cwd, pwd } = JSON.parse(events.find((e) => e.kind === 'text').text);
    expect(args).toEqual(['run', '--format', 'json', '--model=local/preview', '--file=' + path.join(root, image)]);
    expect(prompt).toContain('--attach is text\nDraw my sprite.');
    expect(prompt).toContain('<skill name="pixel-sprite">');
    expect(prompt).toContain('Referenced assets: characters/hero.sprite.json');
    expect(cwd).toBe(root);
    expect(pwd).toBe(root);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'session', id: 'ses_cosprite' }),
      expect.objectContaining({ kind: 'tool_start', id: 'call_1', name: 'read' }),
      expect.objectContaining({ kind: 'tool_result', output: 'sprite read', isError: false }),
      expect.objectContaining({ kind: 'usage', input: 20, output: 4 }),
      expect.objectContaining({ kind: 'done', ok: true }),
    ]));
    const resumed = await chat({ prompt: 'Now animate it', sessionId: 'ses_cosprite', model: 'default' });
    expect(JSON.parse(resumed.find((e) => e.kind === 'text').text).args).toEqual(['run', '--format', 'json', '--session=ses_cosprite']);
  });

  it('reports a structured CLI error even if the exit code is zero', async () => {
    const events = await chat({ prompt: 'fixture-error' });
    expect(events).toEqual(expect.arrayContaining([
      { kind: 'error', text: 'Test model unavailable' },
      expect.objectContaining({ kind: 'done', ok: false }),
    ]));
  });
});

describe('projects', () => {
  it('creates a Godot project with its folders, switches to it, and back', async () => {
    const r = await post('/api/projects/create', { name: 'Test Game', parent, engine: 'godot' });
    expect(r.status).toBe(200);
    const made = path.join(parent, 'Test Game');
    for (const d of ['art/characters', 'art/items', 'assets/sprites', 'assets/audio/sfx', 'scenes', 'scripts']) expect(fs.existsSync(path.join(made, d))).toBe(true);
    expect(fs.readFileSync(path.join(made, 'CLAUDE.md'), 'utf8')).toContain('@.studio/agent-guide.md');
    expect((await (await api('/api/info')).json()).project).toMatchObject({ name: 'Test Game', engine: 'godot' });
    expect((await post('/api/projects/create', { name: 'Test Game', parent, engine: 'godot' })).status).toBe(409);
    await post('/api/projects/open', { path: root });
    expect((await (await api('/api/info')).json()).workspace).toBe(root);
    const reg = JSON.parse(fs.readFileSync(path.join(home, 'projects.json'), 'utf8'));
    expect(reg.projects.map((p) => p.path)).toContain(made);
  });
  it('never overwrites an existing CLAUDE.md or AGENTS.md', async () => {
    const own = fs.mkdtempSync(path.join(parent, 'own-'));
    fs.writeFileSync(path.join(own, 'CLAUDE.md'), '# Team rules\n');
    fs.writeFileSync(path.join(own, 'AGENTS.md'), '# Our agents\n');
    await post('/api/projects/open', { path: own });
    expect(fs.readFileSync(path.join(own, 'CLAUDE.md'), 'utf8')).toMatch(/^# Team rules[\s\S]*@\.studio\/agent-guide\.md/);
    expect(fs.readFileSync(path.join(own, 'AGENTS.md'), 'utf8')).toMatch(/^# Our agents/);
    await post('/api/projects/open', { path: root });
  });
});

describe.skipIf(process.platform !== 'linux')('Linux folder picker API', () => {
  const pickerFile = (name) => path.join(pickerDir, 'zenity.' + name);
  const pickedArgs = () => fs.readFileSync(pickerFile('args'), 'utf8').trim().split('\n');
  afterAll(() => {
    fs.rmSync(pickerFile('cancel'), { force: true });
    fs.rmSync(pickerFile('choice'), { force: true });
  });
  it('returns the chosen folder with the requested start and prompt', async () => {
    fs.rmSync(pickerFile('cancel'), { force: true });
    fs.writeFileSync(pickerFile('choice'), parent + '\n');
    const r = await (await post('/api/pick-folder', { start: root, prompt: 'Open a folder as a project (for example your Godot or Unity project)' })).json();
    expect(r).toEqual({ path: parent });
    expect(pickedArgs()).toEqual([
      '--file-selection', '--directory', '--title=Open a folder as a project (for example your Godot or Unity project)', `--filename=${root}/`,
    ]);
  });
  it('returns canceled when dismissed and starts in the home folder for a missing start', async () => {
    fs.writeFileSync(pickerFile('cancel'), '');
    const r = await (await post('/api/pick-folder', { start: path.join(parent, 'missing'), prompt: 'Where should the new project go?' })).json();
    expect(r).toEqual({ canceled: true });
    expect(pickedArgs()).toEqual([
      '--file-selection', '--directory', '--title=Where should the new project go?', `--filename=${os.homedir()}/`,
    ]);
  });
});

describe('AI generation API', () => {
  it('lists providers without ever returning a key', async () => {
    const r = await (await post('/api/gen/providers', { id: 'replicate', key: 'r8_secret_abcd' })).json();
    expect(r.providers.find((p) => p.id === 'replicate')).toMatchObject({ configured: true, hint: '…abcd', source: 'settings' });
    const text = await (await api('/api/gen/providers')).text();
    expect(text).not.toContain('r8_secret');
    expect(JSON.parse(text)).toHaveProperty('ffmpeg');
    await post('/api/gen/providers', { id: 'replicate', key: '' });
  });
  it('lists and saves 3D model providers without returning keys, and routes model generation', async () => {
    const saved = await (await post('/api/gen/model-providers', { id: 'tripo', key: 'trip_secret_wxyz', model: 'v3.1-20260211' })).json();
    expect(saved.providers.find((p) => p.id === 'tripo')).toMatchObject({ configured: true, hint: '…wxyz', source: 'settings', model: 'v3.1-20260211' });
    const withFal = await (await post('/api/gen/model-providers', { id: 'fal', key: 'fal_secret_abcd', mode: 'low-poly', defaultFor: 'model' })).json();
    expect(withFal.providers.find((p) => p.id === 'tripo')).toMatchObject({ configured: true, hint: '…wxyz', source: 'settings' });
    expect(withFal.providers.find((p) => p.id === 'fal')).toMatchObject({
      configured: true, hint: '…abcd', source: 'settings', mode: 'low-poly', model: 'hyper3d/lowpoly',
      modes: [{ id: 'standard' }, { id: 'low-poly' }],
    });
    expect(withFal.defaults.model).toBe('fal');
    const text = await (await api('/api/gen/model-providers')).text();
    expect(text).not.toContain('trip_secret');
    expect(text).not.toContain('fal_secret');
    await post('/api/gen/model-providers', { id: 'fal', key: '', model: '', mode: '' });
    expect((await (await api('/api/gen/model-providers')).json()).providers.find((p) => p.id === 'fal').configured).toBe(false);
    await post('/api/gen/model-providers', { id: 'tripo', key: '', model: '' });
    expect((await (await api('/api/gen/model-providers')).json()).providers.find((p) => p.id === 'tripo').configured).toBe(false);
    // The model op is wired into the generation route (an unknown provider is rejected by the pipeline, not as a missing op).
    const r = await post('/api/gen/model', { prompt: 'a chest', provider: 'nope' });
    expect(r.status).not.toBe(404);
    expect((await r.json()).error).toMatch(/unknown model provider/);
  });
  it('connects and removes a custom 3D model provider without returning its key', async () => {
    const created = await post('/api/gen/model-providers', {
      id: 'meshy', name: 'Meshy', protocol: 'http', baseUrl: 'https://api.meshy.ai', model: 'meshy-4',
      key: 'meshy_secret_1234', env: 'MESHY_KEY',
      mapping: { text: { path: '/openapi/v2/text-to-3d', body: { prompt: '{{prompt}}', ai_model: '{{model}}' } }, poll: { path: '/openapi/v2/text-to-3d/{{taskId}}', statusPath: 'status', success: ['SUCCEEDED'], failure: ['FAILED'], resultPath: 'model_urls.glb' } },
    });
    expect(created.status).toBe(200);
    const saved = await created.json();
    expect(saved.providers.find((p) => p.id === 'meshy')).toMatchObject({
      name: 'Meshy', custom: true, protocol: 'http', baseUrl: 'https://api.meshy.ai', model: 'meshy-4',
      configured: true, hint: '…1234', source: 'settings', env: ['MESHY_KEY'],
    });
    expect(saved.providers.find((p) => p.id === 'meshy').mapping.poll.resultPath).toBe('model_urls.glb');
    expect(JSON.stringify(saved)).not.toContain('meshy_secret');
    const text = await (await api('/api/gen/model-providers')).text();
    expect(text).not.toContain('meshy_secret');
    const picked = await (await post('/api/gen/model-providers', { id: 'meshy', defaultFor: 'model' })).json();
    expect(picked.defaults.model).toBe('meshy');
    const removed = await (await post('/api/gen/model-providers', { id: 'meshy', remove: true })).json();
    expect(removed.providers.find((p) => p.id === 'meshy')).toBeUndefined();
    expect(removed.defaults.model).toBeNull();
  });
  it('turns a sheet image in the project into a sprite and reports progress on the socket', async () => {
    const { fakeSheet } = await import('./helpers/fake-sheet.js');
    const { encodeRGBA } = await import('../server/gen/media.mjs');
    fs.writeFileSync(path.join(root, 'walk-sheet.png'), encodeRGBA(fakeSheet(4, { offsets: [0, 4, -4, 2] })));
    const r = await (await post('/api/gen/from-image', { image: 'walk-sheet.png', frameSize: 16, colors: 4, jobId: 'job1' })).json();
    expect(r).toMatchObject({ ok: true, path: 'characters/walk-sheet.sprite.json', frames: 4 });
    expect(fs.existsSync(path.join(root, r.path))).toBe(true);
    const bad = await post('/api/gen/from-image', { image: '../../etc/passwd' });
    expect(bad.status).toBe(400);
    expect((await post('/api/gen/nope', {})).status).toBe(404);
  });
});
