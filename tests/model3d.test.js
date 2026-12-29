import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { cubeGLB, cubeGLTF, cubeExternalGLTF } from './helpers/mesh-fixtures.js';
import { loadMesh } from '../shared/mesh/model.js';
import { openModel, mget, mset, modelEditNode, modelCommit, modelUndo, modelRedo, saveModel, onModelFs } from '../src/model3d/mstore.ts';
import { MM } from '../src/model3d/lib.ts';
import { buildTHREEScene } from '../src/model3d/load.ts';

// A tiny in-memory project behind the file API: GET /api/file serves `served`, PUT records writes.
let served;
let writes;
let fetchMock;

function bytesOf(entry) {
  return entry?.bytes instanceof Uint8Array ? entry.bytes : Buffer.from(entry.bytes || []);
}

beforeEach(() => {
  served = new Map();
  writes = [];
  fetchMock = vi.fn(async (url, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase();
    if (method === 'PUT') {
      const body = JSON.parse(init.body);
      writes.push(body);
      if (body.base64) served.set(body.path, { bytes: Buffer.from(body.base64, 'base64') });
      else served.set(body.path, { text: body.content });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const u = new URL(String(url), 'http://local');
    const p = u.searchParams.get('path');
    const entry = served.get(p);
    if (!entry) return new Response('missing', { status: 404, statusText: 'Not Found' });
    if (entry.text != null) return new Response(entry.text, { status: 200 });
    return new Response(bytesOf(entry), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  mset({
    path: null, format: null, doc: null, model: null, bin: null, buffers: null,
    past: [], future: [], savedText: '', saveState: 'saved', error: null,
    sel: [], view: 'persp', wireframe: false, grid: true, axes: true, fit: 0, tick: 0,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('3D model store: open, edit, save and undo', () => {
  it('opens a .glb, edits a node position, saves the GLB, and undoes or redoes it', async () => {
    const initial = new Uint8Array(cubeGLB());
    served.set('models/cube.glb', { bytes: initial });
    expect(await openModel('models/cube.glb')).toBe(true);
    let s = mget();
    expect(s.error).toBeNull();
    expect(s.format).toBe('glb');
    expect(s.model.bounds.size).toEqual([1, 1, 1]);
    expect(s.model.stats.triangles).toBe(12);
    expect(s.savedText).toBe(Buffer.from(initial).toString('base64'));

    // Edit the node's translation: the normalised model bounds move by +2 on X.
    modelEditNode(0, { translation: [2, 0, 0] });
    s = mget();
    expect(s.saveState).toBe('dirty');
    expect(s.past.length).toBe(1);
    expect(s.doc.nodes[0].translation).toEqual([2, 0, 0]);
    expect(s.model.bounds.min.map((v) => Number(v.toFixed(6)))).toEqual([1.5, 0, -0.5]);
    expect(s.model.bounds.max.map((v) => Number(v.toFixed(6)))).toEqual([2.5, 1, 0.5]);

    // Save writes base64 GLB bytes through PUT /api/file and the written file re-parses.
    await saveModel();
    expect(writes.length).toBe(1);
    expect(writes[0].path).toBe('models/cube.glb');
    expect(typeof writes[0].base64).toBe('string');
    const saved = loadMesh(new Uint8Array(Buffer.from(writes[0].base64, 'base64')));
    expect(saved.nodes[0].translation).toEqual([2, 0, 0]);
    expect(saved.bounds.min[0]).toBeCloseTo(1.5, 6);
    expect(mget().saveState).toBe('saved');

    // Undo restores the original transform and saves the original file again.
    modelUndo();
    s = mget();
    expect(s.doc.nodes[0].translation || [0, 0, 0]).toEqual([0, 0, 0]);
    expect(s.model.bounds.size).toEqual([1, 1, 1]);
    expect(s.future.length).toBe(1);
    await saveModel();
    expect(writes.length).toBe(2);
    const undone = loadMesh(new Uint8Array(Buffer.from(writes[1].base64, 'base64')));
    expect(undone.nodes[0].translation || [0, 0, 0]).toEqual([0, 0, 0]);

    // Redo moves it again and saves the moved version.
    modelRedo();
    expect(mget().doc.nodes[0].translation).toEqual([2, 0, 0]);
    await saveModel();
    expect(writes.length).toBe(3);
    const redone = loadMesh(new Uint8Array(Buffer.from(writes[2].base64, 'base64')));
    expect(redone.nodes[0].translation).toEqual([2, 0, 0]);
  });

  it('opens a .gltf with an external .bin, resolves it relative to the model, and saves JSON', async () => {
    const { gltf, bin } = cubeExternalGLTF();
    served.set('assets/robot.gltf', { text: gltf });
    served.set('assets/cube.bin', { bytes: new Uint8Array(bin) });
    expect(await openModel('assets/robot.gltf')).toBe(true);
    let s = mget();
    expect(s.error).toBeNull();
    expect(s.format).toBe('gltf');
    expect(s.model.bounds.size).toEqual([1, 1, 1]);
    expect(s.model.stats.triangles).toBe(12);
    expect(s.savedText).toBe(gltf);

    modelEditNode(0, { translation: [0, 3, 0] });
    await saveModel();
    expect(writes.length).toBe(1);
    expect(writes[0].path).toBe('assets/robot.gltf');
    expect(writes[0].base64).toBeUndefined();
    const written = JSON.parse(writes[0].content);
    expect(written.nodes[0].translation).toEqual([0, 3, 0]);
    expect(written.buffers[0].uri).toBe('cube.bin'); // external buffer reference stays intact
    expect(loadMesh(writes[0].content, { buffers: { 'cube.bin': new Uint8Array(bin) } }).bounds.min[1]).toBeCloseTo(3, 6);
  });

  it('reports a malformed .glb as an error state instead of throwing', async () => {
    served.set('models/broken.glb', { bytes: new Uint8Array(Buffer.from('not a glb at all')) });
    expect(await openModel('models/broken.glb')).toBe(false);
    const s = mget();
    expect(s.error).toMatch(/GLB|glTF/i);
    expect(s.doc).toBeNull();
    expect(s.model).toBeNull();
    expect(s.path).toBe('models/broken.glb');
  });

  it('takes an external transform edit from disk as one undoable step', async () => {
    served.set('models/cube.glb', { bytes: new Uint8Array(cubeGLB()) });
    await openModel('models/cube.glb');
    modelEditNode(0, { translation: [2, 0, 0] });
    await saveModel();

    // A CLI or other app writes a different transform to the same path.
    served.set('models/cube.glb', { bytes: new Uint8Array(cubeGLB({ translation: [0, 0, 5] })) });
    expect(await onModelFs('models/cube.glb')).toBe(true);
    let s = mget();
    expect(s.doc.nodes[0].translation).toEqual([0, 0, 5]);
    expect(s.model.bounds.center[2]).toBeCloseTo(5, 6);
    expect(s.past.length).toBe(2);
    expect(s.saveState).toBe('saved');

    // The same content again is our own save or a no-op, so it is ignored.
    expect(await onModelFs('models/cube.glb')).toBe(false);

    // Undo returns to the editor's previous transform and saves it over the external edit.
    modelUndo();
    expect(mget().doc.nodes[0].translation).toEqual([2, 0, 0]);
    const before = writes.length;
    await saveModel();
    expect(writes.length).toBe(before + 1);
    const saved = loadMesh(new Uint8Array(Buffer.from(writes.at(-1).base64, 'base64')));
    expect(saved.nodes[0].translation).toEqual([2, 0, 0]);
  });

  it('commits plain document edits with shared validation usable in the browser', () => {
    const doc = JSON.parse(cubeGLTF());
    const next = MM.setNodeTRS(doc, 0, { scale: [2, 2, 2] });
    mset({
      path: 'models/cube.gltf', format: 'gltf', doc, model: MM.loadMesh(doc), bin: null,
      buffers: null, savedText: 'x', past: [], future: [],
    });
    // The fixture embeds its buffer as a data: URI, so no external buffer map is needed here.
    modelCommit(next);
    expect(mget().model.bounds.size).toEqual([2, 2, 2]);
    expect(mget().past.length).toBe(1);
  });
});

describe('3D scene builder', () => {
  it('builds one three.js mesh per primitive with base colour, normals and node tags', async () => {
    const model = loadMesh(cubeGLB({ color: [0.2, 0.4, 0.6, 1] }));
    const { object, bounds } = await buildTHREEScene(model);
    expect(bounds.size).toEqual([1, 1, 1]);
    expect(object.children.length).toBe(1);
    const mesh = object.children[0];
    expect(mesh.userData).toMatchObject({ nodeIndex: 0, primitiveIndex: 0, nodeName: 'Cube' });
    expect(mesh.geometry.attributes.position.count).toBe(24);
    expect(mesh.geometry.attributes.normal.count).toBe(24);
    expect(mesh.geometry.attributes.uv.count).toBe(24);
    expect(mesh.geometry.index.count).toBe(36);
    expect(mesh.material.color.r).toBeCloseTo(0.2, 6);
    expect(mesh.material.color.g).toBeCloseTo(0.4, 6);
    expect(mesh.material.color.b).toBeCloseTo(0.6, 6);
    expect(mesh.material.opacity).toBe(1);
    expect(mesh.material.wireframe).toBe(false);

    const wire = await buildTHREEScene(model, { wireframe: true });
    expect(wire.object.children[0].material.wireframe).toBe(true);
  });
});
