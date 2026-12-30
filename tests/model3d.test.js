import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { PNG } from 'pngjs';
import { cubeGLB, cubeGLTF, cubeExternalGLTF, cubeOBJ, cubeMTL, TEXTURE_BYTES, TEXTURE_PNG_SOLID } from './helpers/mesh-fixtures.js';
import { loadMesh } from '../shared/mesh/model.js';
import { validateMesh } from '../shared/mesh/validate.js';
import { renderFourView } from '../shared/mesh/render.js';
import {
  openModel, mget, mset, modelEditNode, modelEditMaterial, modelSetMaterialTexture, modelCommit,
  modelUndo, modelRedo, saveModel, onModelFs, setClipId, setFrame, setPlaying, advanceFrame,
  poseJointProps, sampledChannels, selectJoint, setModelToast,
  modelAddPrimitive, modelDuplicateSelection, modelDeleteSelection, modelSetTool, modelTransformSelection,
  beginModelGesture, endModelGesture, setSceneViewDistance,
  evaluateModelPose, rigParamRows, rigParamChannels, setRigParam, resetRigParams,
  modelSetEditMode, modelSetMeshSelMode, modelSetMeshTarget, modelSelectMeshVertices, modelSelectMeshFaces,
  modelClearMeshSelection, modelMoveSelectedVertices, modelDeleteSelectedFaces, modelDuplicateSelectedFaces,
  modelMirrorSelectedFaces, modelOffsetSelectedUVs, modelScaleSelectedUVs, modelRotateSelectedUVs,
  modelMoveVertices, modelDeleteFaces, modelDuplicateFaces, modelMirrorFaces, modelOffsetUVs,
  rigAddJoint, rigUpdateJoint, rigRenameJoint, rigDeleteJoint, rigAssignRole, rigRemoveRole,
  rigAutoRig, rigBindMesh, rigUnbindMesh, rigAddIK, rigUpdateIK, rigDeleteIK,
  rigAddConstraint, rigUpdateConstraint, rigDeleteConstraint, autoRigLandmarks,
  sceneAddModel, sceneReplaceModel, sceneUpdateInstance, sceneDuplicateSelection,
  sceneAddCollider, sceneUpdateCollider, sceneAddLod, sceneUpdateLod, sceneSetLodModel, sceneTransformSelection,
} from '../src/model3d/mstore.ts';
import { loadSceneFile } from '../src/model3d/scene.ts';
import { kindOfPath, isScene3dPath, isGltfPath, isMeshModelPath, model3dKindOfPath, opensIn3DView } from '../src/lib/api.ts';
import { trsMatrix, eulerToQuat } from '../shared/mesh/gltf.js';
import { skinnedGLB, barRig, anim3d, cleanSpinClip, brokenSpinClip, bendClip } from './helpers/rig3d-fixtures.js';
import { prepareRig3d, evaluatePose, evaluateFrame } from '../shared/rig3d/evaluate.js';
import { analyzeRig3d } from '../shared/rig3d/analyze.js';
import { MM } from '../src/model3d/lib.ts';
import { buildTHREEScene, createTextureCache } from '../src/model3d/load.ts';
import { boneOverlaySegments, createBoneOverlayObject, createMeshSelectionObject, nearestVertexInFace, jointWorldPositions, jointScreenPositions, pickJointAt } from '../src/lib/model3d.ts';
import { formatAnalyzeReport, runRigAnalysis, buildJointTree, jointRoleMap } from '../src/model3d/ModelInspector.tsx';
import { GenerateModelDialog } from '../src/model3d/GenerateModel.tsx';
import {
  buildModelRequest, isModelRefImage, normalizeFaceLimit, modelReferenceAssets,
  defaultModelProviderId, defaultModelForProvider, modelCostWarning, modelProviderReady,
  initialModelGenJob, canSubmitModelGen, reduceModelGenJob, applyModelGenEvent,
  modelGenWarnings, modelGenErrors,
} from '../src/model3d/generate.ts';
import { modelShortcut, handleModelKey, exportShortcutTarget, MODEL_SHORTCUT_HELP, isTypingTarget } from '../src/model3d/keys.ts';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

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
    path: null, format: null, savePath: null, doc: null, model: null, bin: null, buffers: null, images: {}, reloadTick: 0,
    past: [], future: [], savedText: '', savedBuffers: [], saveState: 'saved', error: null,
    sel: [], selJoint: null, tool: 'select', editMode: 'object', meshSelMode: 'face', meshTarget: null, meshVertexSel: [], meshFaceSel: [],
    view: 'persp', wireframe: false, textures: true, showBones: false, grid: true, axes: true, fit: 0, tick: 0,
    rigPath: null, rig: null, rigSaved: '', rigError: null,
    animPath: null, anim: null, animSaved: '', animError: null,
    posed: null, clipId: null, frame: 0, playing: false, params: {},
    scene: null,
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

  it('imports an .obj with its MTL and texture, then saves edits as GLB', async () => {
    served.set('models/cube.obj', { text: cubeOBJ({ mtllib: 'cube.mtl', material: 'CubeMat' }) });
    served.set('models/cube.mtl', { text: cubeMTL({ texture: 'tex.png' }) });
    served.set('models/tex.png', { bytes: new Uint8Array(TEXTURE_PNG_SOLID) });
    expect(await openModel('models/cube.obj')).toBe(true);
    let s = mget();
    expect(s.error).toBeNull();
    expect(s.format).toBe('glb');
    expect(s.savePath).toBe('models/cube.glb');
    expect(s.model.stats.triangles).toBe(12);
    expect(s.model.bounds.size).toEqual([1, 1, 1]);
    expect(s.model.materials[0].baseColorFactor).toEqual([0.8, 0.4, 0.2, 1]);
    expect(Buffer.from(s.model.materials[0].baseColorTexture.image.bytes)).toEqual(TEXTURE_PNG_SOLID);

    modelEditNode(0, { translation: [0, 2, 0] });
    await saveModel();
    expect(writes.length).toBe(1);
    expect(writes[0].path).toBe('models/cube.glb');
    const saved = loadMesh(new Uint8Array(Buffer.from(writes[0].base64, 'base64')));
    expect(saved.bounds.min[1]).toBeCloseTo(2, 6);
    expect(mget().path).toBe('models/cube.glb');
    expect(mget().savePath).toBeNull();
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

  it('switches to the next model only once it is loaded, keeping path and geometry together', async () => {
    served.set('models/first.glb', { bytes: new Uint8Array(cubeGLB()) });
    served.set('models/second.glb', { bytes: new Uint8Array(cubeGLB({ translation: [5, 0, 0] })) });
    expect(await openModel('models/first.glb')).toBe(true);

    // Hold the second file's response open so the in-flight state can be inspected.
    let releaseSecond;
    const secondGate = new Promise((r) => { releaseSecond = r; });
    let markSecondRequested;
    const secondRequested = new Promise((r) => { markSecondRequested = r; });
    const respond = fetchMock;
    vi.stubGlobal('fetch', async (url, init = {}) => {
      const method = String(init.method || 'GET').toUpperCase();
      if (method === 'GET' && new URL(String(url), 'http://local').searchParams.get('path') === 'models/second.glb') {
        markSecondRequested();
        await secondGate;
      }
      return respond(url, init);
    });

    const pending = openModel('models/second.glb');
    await secondRequested;
    const mid = mget();
    // The previous file stays loaded under its own path while the next one is still arriving.
    expect(mid.path).toBe('models/first.glb');
    expect(mid.model.bounds.center[0]).toBeCloseTo(0, 6);

    releaseSecond();
    expect(await pending).toBe(true);
    const s = mget();
    expect(s.path).toBe('models/second.glb');
    expect(s.model.bounds.center[0]).toBeCloseTo(5, 6);
  });

  it('ignores an earlier open that finishes after a later one', async () => {
    served.set('models/old.glb', { bytes: new Uint8Array(cubeGLB({ translation: [3, 0, 0] })) });
    served.set('models/new.glb', { bytes: new Uint8Array(cubeGLB({ translation: [7, 0, 0] })) });
    let releaseOld;
    const oldGate = new Promise((r) => { releaseOld = r; });
    let markOldRequested;
    const oldRequested = new Promise((r) => { markOldRequested = r; });
    const respond = fetchMock;
    vi.stubGlobal('fetch', async (url, init = {}) => {
      const method = String(init.method || 'GET').toUpperCase();
      if (method === 'GET' && new URL(String(url), 'http://local').searchParams.get('path') === 'models/old.glb') {
        markOldRequested();
        await oldGate;
      }
      return respond(url, init);
    });

    const older = openModel('models/old.glb');
    await oldRequested;
    expect(await openModel('models/new.glb')).toBe(true);
    releaseOld();
    expect(await older).toBe(false);
    const s = mget();
    expect(s.path).toBe('models/new.glb');
    expect(s.model.bounds.center[0]).toBeCloseTo(7, 6);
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

  it('opens rig and clip sidecars, poses frames, keys pose edits and saves them', async () => {
    served.set('models/body.glb', { bytes: new Uint8Array(skinnedGLB()) });
    served.set('models/body.rig3d.json', { text: JSON.stringify(barRig(), null, 2) });
    served.set('models/body.anim3d.json', { text: JSON.stringify(anim3d([cleanSpinClip(), bendClip()]), null, 2) });
    expect(await openModel('models/body.glb')).toBe(true);
    let s = mget();
    expect(s.rig.skeleton.joints.map((j) => j.id)).toEqual(['base', 'tip']);
    expect(s.anim.clips.map((c) => c.id)).toEqual(['spin', 'bend']);
    expect(s.clipId).toBe('spin');
    expect(s.posed.bounds.max.map((v) => Number(v.toFixed(4)))).toEqual([0.25, 2, 0]);

    // The bend clip holds a 90° rotation about X: the top edge moves to z=2, y=0.
    setClipId('bend');
    s = mget();
    expect(s.clipId).toBe('bend');
    expect(s.posed.bounds.min.map((v) => Number(v.toFixed(4)))).toEqual([-0.25, 0, 0]);
    expect(s.posed.bounds.max.map((v) => Number(v.toFixed(4)))).toEqual([0.25, 0, 2]);

    // Scrubbing the spin clip to frame 6 puts base at 90° (z extent 2).
    setClipId('spin');
    setFrame(6);
    s = mget();
    expect(s.frame).toBe(6);
    expect(s.posed.bounds.max.map((v) => Number(v.toFixed(4)))).toEqual([0.25, 0, 2]);

    // Editing a joint field while a clip is active sets a key on the clip.
    selectJoint('base');
    poseJointProps('base', { rx: 45 });
    s = mget();
    expect(s.past.length).toBe(1);
    expect(s.anim.clips.find((c) => c.id === 'spin').tracks.map((t) => t.target)).toEqual(['joint:base.rx']);
    expect(Number(sampledChannels(s)['joint:base.rx'].toFixed(4))).toBe(45);
    expect(s.posed.bounds.max.map((v) => Number(v.toFixed(4)))).toEqual([0.25, 1.4142, 1.4142]);

    await saveModel();
    expect(writes.map((w) => w.path)).toEqual(['models/body.anim3d.json']);
    const savedAnim = JSON.parse(writes[0].content);
    const spin = savedAnim.clips.find((c) => c.id === 'spin');
    expect(spin.tracks[0].keys.find((k) => k.f === 6).v).toBe(45);
    expect(mget().saveState).toBe('saved');

    // Undo and redo move between the original 90° key and the 45° key.
    modelUndo();
    expect(Number(sampledChannels(mget())['joint:base.rx'].toFixed(4))).toBe(90);
    modelRedo();
    expect(Number(sampledChannels(mget())['joint:base.rx'].toFixed(4))).toBe(45);

    // Playback advances one frame and wraps at the clip length.
    setFrame(23);
    setPlaying(true);
    advanceFrame();
    expect(mget().frame).toBe(0);
    expect(mget().playing).toBe(true);
    setPlaying(false);
  });

  it('edits the bind pose when no clip is selected and saves the rig sidecar', async () => {
    served.set('models/body.glb', { bytes: new Uint8Array(skinnedGLB()) });
    served.set('models/body.rig3d.json', { text: JSON.stringify(barRig(), null, 2) });
    expect(await openModel('models/body.glb')).toBe(true);
    expect(mget().anim).toBeNull();
    expect(mget().clipId).toBeNull();
    poseJointProps('base', { rx: 90 });
    const s = mget();
    expect(s.rig.skeleton.joints[0].bind.r.map((v) => Number(v.toFixed(4)))).toEqual([0.7071, 0, 0, 0.7071]);
    expect(s.posed.bounds.max.map((v) => Number(v.toFixed(4)))).toEqual([0.25, 0, 2]);
    await saveModel();
    expect(writes.map((w) => w.path)).toEqual(['models/body.rig3d.json']);
    expect(JSON.parse(writes[0].content).skeleton.joints[0].bind.r.map((v) => Number(v.toFixed(4)))).toEqual([0.7071, 0, 0, 0.7071]);
  });

  it('keeps showBones as view-only state outside undo and saved files', async () => {
    served.set('models/body.glb', { bytes: new Uint8Array(skinnedGLB()) });
    served.set('models/body.rig3d.json', { text: JSON.stringify(barRig(), null, 2) });
    served.set('models/body.anim3d.json', { text: JSON.stringify(anim3d([cleanSpinClip()]), null, 2) });
    expect(await openModel('models/body.glb')).toBe(true);
    expect(mget().showBones).toBe(false);
    mset({ showBones: true });
    expect(mget().showBones).toBe(true);
    expect(mget().saveState).toBe('saved');
    expect(mget().past.length).toBe(0);
    await saveModel();
    expect(writes.length).toBe(0);

    // A rig edit still saves only rig content; the overlay flag is never serialized.
    setClipId(null);
    poseJointProps('base', { rx: 30 });
    expect(mget().past.length).toBe(1);
    expect(mget().showBones).toBe(true);
    await saveModel();
    expect(writes.map((w) => w.path)).toEqual(['models/body.rig3d.json']);
    expect(writes[0].content).not.toContain('showBones');
    expect(JSON.parse(writes[0].content).skeleton.joints[0].bind.r).toBeTruthy();

    // Undo restores the rig snapshot without touching the view toggle.
    modelUndo();
    expect(mget().showBones).toBe(true);
    expect(mget().past.length).toBe(0);

    // Model saves and downloads only carry the model document.
    modelEditNode(0, { translation: [1, 0, 0] });
    await saveModel();
    const glbWrite = writes.find((w) => w.path === 'models/body.glb');
    expect(glbWrite).toBeTruthy();
    const savedText = Buffer.from(glbWrite.base64, 'base64').toString('utf8');
    expect(savedText).not.toContain('showBones');
    expect(mget().showBones).toBe(true);

    // The view choice follows the editor across files, like wireframe and grid.
    served.set('models/cube.glb', { bytes: new Uint8Array(cubeGLB()) });
    expect(await openModel('models/cube.glb')).toBe(true);
    expect(mget().showBones).toBe(true);
  });

  it('reloads an external rig or clip sidecar edit as one undoable step', async () => {
    served.set('models/body.glb', { bytes: new Uint8Array(skinnedGLB()) });
    served.set('models/body.rig3d.json', { text: JSON.stringify(barRig(), null, 2) });
    served.set('models/body.anim3d.json', { text: JSON.stringify(anim3d([cleanSpinClip()]), null, 2) });
    await openModel('models/body.glb');
    const rig = barRig();
    rig.skeleton.joints[0].name = 'Base Renamed';
    served.set('models/body.rig3d.json', { text: JSON.stringify(rig, null, 2) });
    expect(await onModelFs('models/body.rig3d.json')).toBe(true);
    let s = mget();
    expect(s.rig.skeleton.joints[0].name).toBe('Base Renamed');
    expect(s.past.length).toBe(1);
    expect(await onModelFs('models/body.rig3d.json')).toBe(false);
    modelUndo();
    expect(mget().rig.skeleton.joints[0].name).toBe('Base');

    const anim = anim3d([cleanSpinClip(), bendClip()]);
    served.set('models/body.anim3d.json', { text: JSON.stringify(anim, null, 2) });
    expect(await onModelFs('models/body.anim3d.json')).toBe(true);
    s = mget();
    expect(s.anim.clips.map((c) => c.id)).toEqual(['spin', 'bend']);
    expect(s.clipId).toBe('spin');
  });

  it('keeps textures on by default and external image bytes through edits and undo', async () => {
    const gltf = cubeGLTF({ textured: true, texture: 'split', textureStorage: 'uri' });
    served.set('models/box.gltf', { text: gltf });
    served.set('models/tex.png', { bytes: new Uint8Array(TEXTURE_BYTES.split) });
    expect(await openModel('models/box.gltf')).toBe(true);
    let s = mget();
    expect(s.textures).toBe(true);
    expect(s.images).toHaveProperty('tex.png');
    expect(Buffer.from(s.model.materials[0].baseColorTexture.image.bytes)).toEqual(TEXTURE_BYTES.split);

    mset({ textures: false });
    modelEditNode(0, { translation: [1, 0, 0] });
    expect(Buffer.from(mget().model.materials[0].baseColorTexture.image.bytes)).toEqual(TEXTURE_BYTES.split);
    modelUndo();
    expect(Buffer.from(mget().model.materials[0].baseColorTexture.image.bytes)).toEqual(TEXTURE_BYTES.split);

    // Opening another file keeps the toggle, matching the wireframe/grid/axes choices.
    expect(await openModel('models/box.gltf')).toBe(true);
    expect(mget().textures).toBe(false);
  });

  it('survives an external reload of a .gltf with its external image bytes', async () => {
    const gltf = cubeGLTF({ textured: true, texture: 'split', textureStorage: 'uri' });
    served.set('models/box.gltf', { text: gltf });
    served.set('models/tex.png', { bytes: new Uint8Array(TEXTURE_BYTES.split) });
    expect(await openModel('models/box.gltf')).toBe(true);
    const updated = gltf.replace('"name": "Cube"', '"name": "Cube 2"');
    served.set('models/box.gltf', { text: updated });
    expect(await onModelFs('models/box.gltf')).toBe(true);
    expect(mget().model.materials[0].baseColorTexture.image.bytes).toBeTruthy();
  });

  it('opens a .glb with an external sibling image and decodes its texture', async () => {
    const glb = cubeGLB({ textured: true, texture: 'split', textureStorage: 'uri', imageUri: 'Textures/colormap.png' });
    served.set('models/kenney/car.glb', { bytes: new Uint8Array(glb) });
    served.set('models/kenney/Textures/colormap.png', { bytes: new Uint8Array(TEXTURE_BYTES.split) });
    expect(await openModel('models/kenney/car.glb')).toBe(true);
    const s = mget();
    expect(s.error).toBeNull();
    expect(s.images).toHaveProperty('Textures/colormap.png');
    expect(Buffer.from(s.images['Textures/colormap.png'])).toEqual(TEXTURE_BYTES.split);
    const image = s.model.materials[0].baseColorTexture.image;
    expect(image.uri).toBe('Textures/colormap.png');
    expect(image.mimeType).toBe('image/png');
    expect(Buffer.from(image.bytes)).toEqual(TEXTURE_BYTES.split);

    const decoded = [];
    const cache = createTextureCache();
    const decodeImage = async (img) => { decoded.push(img); return { width: 8, height: 8, close() {} }; };
    const { object } = await buildTHREEScene(s.model, { textures: true, textureCache: cache, decodeImage });
    expect(decoded).toHaveLength(1);
    expect(decoded[0].uri).toBe('Textures/colormap.png');
    expect(Buffer.from(decoded[0].bytes)).toEqual(TEXTURE_BYTES.split);
    expect(object.children[0].material.map).toBeTruthy();
    cache.dispose();
  });

  it('adds each primitive, duplicates and deletes nodes as undoable saves that round-trip', async () => {
    served.set('models/cube.glb', { bytes: new Uint8Array(cubeGLB()) });
    expect(await openModel('models/cube.glb')).toBe(true);
    expect(mget().tool).toBe('select');
    modelSetTool('rotate');
    expect(mget().tool).toBe('rotate');
    modelSetTool('select');

    for (const [kind, triangles] of [['box', 12], ['sphere', 288], ['plane', 2]]) {
      mset({ sel: [] });
      modelAddPrimitive(kind, { translation: [2, 0, 0] });
      let s = mget();
      expect(s.doc.nodes.length).toBe(2);
      expect(s.sel).toEqual([1]);
      expect(s.model.stats.nodes).toBe(2);
      expect(s.model.stats.triangles).toBe(12 + triangles);
      expect(s.past.length).toBe(1);
      expect(s.saveState).toBe('dirty');
      await saveModel();
      const saved = loadMesh(new Uint8Array(Buffer.from(writes.at(-1).base64, 'base64')));
      expect(saved.stats.nodes).toBe(2);
      expect(saved.stats.triangles).toBe(12 + triangles);
      expect(saved.bounds.max[0]).toBeCloseTo(2.5, 6);
      modelUndo();
      s = mget();
      expect(s.doc.nodes.length).toBe(1);
      expect(s.model.stats.triangles).toBe(12);
      expect(s.future.length).toBe(1);
      modelRedo();
      expect(mget().doc.nodes.length).toBe(2);
      modelUndo();
      await saveModel();
      const restored = loadMesh(new Uint8Array(Buffer.from(writes.at(-1).base64, 'base64')));
      expect(restored.stats.nodes).toBe(1);
      mset({ past: [], future: [] });
    }
  });

  it('duplicates and deletes the selected node with one undo step each and saves both', async () => {
    const initial = Buffer.from(cubeGLB()).toString('base64');
    served.set('models/cube.glb', { bytes: new Uint8Array(Buffer.from(initial, 'base64')) });
    expect(await openModel('models/cube.glb')).toBe(true);
    mset({ sel: [0] });
    modelDuplicateSelection();
    let s = mget();
    expect(s.doc.nodes.length).toBe(2);
    expect(s.doc.nodes[1].name).toBe('Cube copy');
    expect(s.sel).toEqual([1]);
    expect(s.model.stats.triangles).toBe(24);
    expect(s.past.length).toBe(1);
    await saveModel();
    expect(writes.at(-1).path).toBe('models/cube.glb');
    const duplicated = loadMesh(new Uint8Array(Buffer.from(writes.at(-1).base64, 'base64')));
    expect(duplicated.stats.nodes).toBe(2);
    expect(duplicated.stats.triangles).toBe(24);

    modelDeleteSelection();
    s = mget();
    expect(s.doc.nodes.length).toBe(1);
    expect(s.sel).toEqual([]);
    expect(s.model.stats.triangles).toBe(12);
    expect(s.past.length).toBe(2);
    await saveModel();
    expect(loadMesh(new Uint8Array(Buffer.from(writes.at(-1).base64, 'base64'))).stats.nodes).toBe(1);

    // Undo back to the duplicate, then to the original; redo restores each step.
    modelUndo();
    expect(mget().model.stats.nodes).toBe(2);
    modelUndo();
    expect(mget().model.stats.nodes).toBe(1);
    await saveModel();
    expect(writes.at(-1).base64).toBe(initial);
    modelRedo();
    expect(mget().model.stats.nodes).toBe(2);
    modelRedo();
    expect(mget().model.stats.nodes).toBe(1);
    expect(mget().future.length).toBe(0);
  });

  it('saves an external .gltf buffer when geometry is added and restores it on undo', async () => {
    const { gltf, bin } = cubeExternalGLTF();
    served.set('assets/robot.gltf', { text: gltf });
    served.set('assets/cube.bin', { bytes: new Uint8Array(bin) });
    expect(await openModel('assets/robot.gltf')).toBe(true);
    modelAddPrimitive('box', { translation: [0, 2, 0] });
    await saveModel();
    const gltfWrite = writes.find((w) => w.path === 'assets/robot.gltf');
    const binWrite = writes.find((w) => w.path === 'assets/cube.bin');
    expect(gltfWrite).toBeTruthy();
    expect(binWrite).toBeTruthy();
    expect(JSON.parse(gltfWrite.content).nodes.length).toBe(2);
    const writtenBin = Buffer.from(binWrite.base64, 'base64');
    const saved = loadMesh(gltfWrite.content, { buffers: { 'cube.bin': new Uint8Array(writtenBin) } });
    expect(saved.stats.nodes).toBe(2);
    expect(saved.stats.triangles).toBe(24);
    expect(saved.bounds.max[1]).toBeCloseTo(2.5, 6);
    expect(mget().saveState).toBe('saved');

    const writeCount = writes.length;
    modelUndo();
    await saveModel();
    expect(writes.slice(writeCount).map((w) => w.path).sort()).toEqual(['assets/cube.bin', 'assets/robot.gltf']);
    const undoneGltf = writes.filter((w) => w.path === 'assets/robot.gltf').at(-1);
    const undoneBin = writes.filter((w) => w.path === 'assets/cube.bin').at(-1);
    const restored = loadMesh(undoneGltf.content, { buffers: { 'cube.bin': Buffer.from(undoneBin.base64, 'base64') } });
    expect(restored.stats.nodes).toBe(1);
  });

  it('moves, rotates and scales selected nodes through world transforms and one drag history step', async () => {
    served.set('models/cube.glb', { bytes: new Uint8Array(cubeGLB()) });
    expect(await openModel('models/cube.glb')).toBe(true);
    mset({ sel: [0] });

    // A drag records no history until the gesture ends.
    beginModelGesture();
    expect(modelTransformSelection(trsMatrix([1, 2, 0], [0, 0, 0, 1], [1, 1, 1]), { record: false })).toBe(true);
    expect(mget().past.length).toBe(0);
    expect(mget().doc.nodes[0].translation).toEqual([1, 2, 0]);
    endModelGesture(true);
    expect(mget().past.length).toBe(1);
    await saveModel();
    const moved = loadMesh(new Uint8Array(Buffer.from(writes.at(-1).base64, 'base64')));
    expect(moved.nodes[0].translation).toEqual([1, 2, 0]);
    expect(moved.bounds.min.map((v) => Number(v.toFixed(4)))).toEqual([0.5, 2, -0.5]);
    modelUndo();
    expect(mget().doc.nodes[0].translation || [0, 0, 0]).toEqual([0, 0, 0]);

    modelTransformSelection(trsMatrix([0, 0, 0], eulerToQuat([0, 0, Math.PI / 2]), [1, 1, 1]));
    expect(mget().doc.nodes[0].rotation.map((v) => Number(v.toFixed(6)))).toEqual([0, 0, Math.SQRT1_2, Math.SQRT1_2].map((v) => Number(v.toFixed(6))));
    modelUndo();

    modelTransformSelection(trsMatrix([0, 0, 0], [0, 0, 0, 1], [2, 1, 1]));
    expect(mget().doc.nodes[0].scale).toEqual([2, 1, 1]);
    expect(mget().model.bounds.size).toEqual([2, 1, 1]);
    await saveModel();
    const scaled = loadMesh(new Uint8Array(Buffer.from(writes.at(-1).base64, 'base64')));
    expect(scaled.nodes[0].scale).toEqual([2, 1, 1]);
    expect(scaled.bounds.size).toEqual([2, 1, 1]);
    modelUndo();
    expect(mget().doc.nodes[0].scale || [1, 1, 1]).toEqual([1, 1, 1]);
    await saveModel();
    const restored = loadMesh(new Uint8Array(Buffer.from(writes.at(-1).base64, 'base64')));
    expect(restored.bounds.size).toEqual([1, 1, 1]);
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

const pixelAt = (png, x, y) => Array.from(png.data.slice((y * png.width + x) * 4, (y * png.width + x) * 4 + 4));

describe('3D material and texture editing', () => {
  it('edits material properties, refreshes the preview, saves, reloads and undoes', async () => {
    served.set('models/box.gltf', { text: cubeGLTF({ color: [0.5, 0.5, 0.5, 1] }) });
    expect(await openModel('models/box.gltf')).toBe(true);
    expect(modelEditMaterial(0, { name: 'Painted', baseColorFactor: [0.2, 0.4, 0.6, 0.8], alphaMode: 'BLEND', doubleSided: true })).toBe(true);
    let s = mget();
    expect(s.saveState).toBe('dirty');
    expect(s.past).toHaveLength(1);
    expect(s.model.materials[0]).toMatchObject({ name: 'Painted', alphaMode: 'BLEND', doubleSided: true });
    expect(s.model.materials[0].baseColorFactor).toEqual([0.2, 0.4, 0.6, 0.8]);

    // Rebuilding the three.js scene picks up the edited material.
    const { object } = await buildTHREEScene(s.model, { textures: true });
    const mat = object.children[0].material;
    expect(mat.name).toBe('Painted');
    expect(mat.side).toBe(THREE.DoubleSide);
    expect(mat.transparent).toBe(true);
    expect(mat.opacity).toBeCloseTo(0.8, 6);
    expect(mat.color.r).toBeCloseTo(0.2, 6);
    expect(mat.color.g).toBeCloseTo(0.4, 6);
    expect(mat.color.b).toBeCloseTo(0.6, 6);

    // Undo and redo cover material changes as one step each.
    modelUndo();
    s = mget();
    expect(s.model.materials[0]).toMatchObject({ name: 'colour', alphaMode: 'OPAQUE', doubleSided: false });
    expect(s.future).toHaveLength(1);
    await saveModel();
    modelRedo();
    expect(mget().model.materials[0].name).toBe('Painted');

    await saveModel();
    expect(writes.at(-1).path).toBe('models/box.gltf');
    expect(JSON.parse(writes.at(-1).content).materials[0]).toMatchObject({ name: 'Painted', alphaMode: 'BLEND', doubleSided: true });
    // Reload the saved file: the material edits survive.
    expect(await openModel('models/box.gltf')).toBe(true);
    s = mget();
    expect(s.model.materials[0]).toMatchObject({ name: 'Painted', alphaMode: 'BLEND', doubleSided: true });
    expect(s.model.materials[0].baseColorFactor).toEqual([0.2, 0.4, 0.6, 0.8]);
    expect(s.model.materials[0].baseColorTexture).toBeNull();
  });

  it('assigns a project image inside the model folder and renders, saves and reloads it', async () => {
    served.set('models/box.gltf', { text: cubeGLTF({ color: [1, 1, 1, 1] }) });
    served.set('models/textures/wood.png', { bytes: new Uint8Array(TEXTURE_BYTES.split) });
    expect(await openModel('models/box.gltf')).toBe(true);
    expect(await modelSetMaterialTexture(0, 'models/textures/wood.png')).toBe(true);
    let s = mget();
    expect(s.doc.images[0].uri).toBe('textures/wood.png');
    expect(s.images).toHaveProperty('textures/wood.png');
    expect(s.past).toHaveLength(1);
    expect(Buffer.from(s.model.materials[0].baseColorTexture.image.bytes)).toEqual(TEXTURE_BYTES.split);

    const decoded = [];
    const cache = createTextureCache();
    const decodeImage = async (img) => { decoded.push(img); return { width: 8, height: 8, close() {} }; };
    const { object } = await buildTHREEScene(s.model, { textures: true, textureCache: cache, decodeImage });
    expect(object.children[0].material.map).toBeTruthy();
    expect(decoded[0].uri).toBe('textures/wood.png');
    cache.dispose();

    const pngBytes = renderFourView(s.model, { size: 64, shading: 'flat', views: ['front'] });
    const png = PNG.sync.read(pngBytes);
    expect(pixelAt(png, 20, 32)[0]).toBeGreaterThan(pixelAt(png, 20, 32)[2]);
    expect(pixelAt(png, 44, 32)[2]).toBeGreaterThan(pixelAt(png, 44, 32)[0]);

    await saveModel();
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0].content).images[0].uri).toBe('textures/wood.png');
    expect(await openModel('models/box.gltf')).toBe(true);
    s = mget();
    expect(Buffer.from(s.model.materials[0].baseColorTexture.image.bytes)).toEqual(TEXTURE_BYTES.split);
    const reloaded = renderFourView(s.model, { size: 64, shading: 'flat', views: ['front'] });
    expect(Buffer.compare(Buffer.from(reloaded), Buffer.from(pngBytes))).toBe(0);
  });

  it('embeds an image from another project folder, replaces and clears it, and keeps undo and save in step', async () => {
    served.set('models/box.gltf', { text: cubeGLTF({ color: [1, 1, 1, 1] }) });
    served.set('assets/wood.png', { bytes: new Uint8Array(TEXTURE_BYTES.solid) });
    served.set('assets/tiles.png', { bytes: new Uint8Array(TEXTURE_BYTES.split) });
    expect(await openModel('models/box.gltf')).toBe(true);
    expect(await modelSetMaterialTexture(0, 'assets/wood.png')).toBe(true);
    let s = mget();
    expect(s.doc.images).toHaveLength(1);
    expect(s.doc.images[0].uri).toMatch(/^data:image\/png;base64,/);
    expect(Buffer.from(s.model.materials[0].baseColorTexture.image.bytes)).toEqual(TEXTURE_BYTES.solid);
    const solidPng = PNG.sync.read(renderFourView(s.model, { size: 64, shading: 'flat', views: ['front'] }));
    expect(pixelAt(solidPng, 32, 32)).toEqual([51, 102, 153, 255]);

    // Replacing reuses the embedded image entry instead of appending another image.
    expect(await modelSetMaterialTexture(0, 'assets/tiles.png')).toBe(true);
    s = mget();
    expect(s.past).toHaveLength(2);
    expect(s.doc.images).toHaveLength(1);
    expect(Buffer.from(s.model.materials[0].baseColorTexture.image.bytes)).toEqual(TEXTURE_BYTES.split);
    const splitPng = PNG.sync.read(renderFourView(s.model, { size: 64, shading: 'flat', views: ['front'] }));
    expect(pixelAt(splitPng, 20, 32)[0]).toBeGreaterThan(pixelAt(splitPng, 20, 32)[2]);

    modelUndo();
    expect(Buffer.from(mget().model.materials[0].baseColorTexture.image.bytes)).toEqual(TEXTURE_BYTES.solid);
    modelRedo();
    expect(Buffer.from(mget().model.materials[0].baseColorTexture.image.bytes)).toEqual(TEXTURE_BYTES.split);

    await saveModel();
    expect(writes.at(-1).path).toBe('models/box.gltf');
    expect(JSON.parse(writes.at(-1).content).images[0].uri).toMatch(/^data:image\/png;base64,/);
    expect(await openModel('models/box.gltf')).toBe(true);
    expect(Buffer.from(mget().model.materials[0].baseColorTexture.image.bytes)).toEqual(TEXTURE_BYTES.split);

    // Clearing removes the base-colour texture and renders flat colour again.
    expect(await modelSetMaterialTexture(0, null, 0)).toBe(true);
    s = mget();
    expect(s.model.materials[0].baseColorTexture).toBeNull();
    expect(s.model.materials[0].textured).toBe(false);
    expect(validateMesh(s.model).errors).toEqual([]);
    const flatPng = renderFourView(s.model, { size: 64, shading: 'flat', views: ['front'] });
    expect(Buffer.compare(Buffer.from(flatPng), Buffer.from(renderFourView(s.model, { size: 64, shading: 'flat', views: ['front'], textures: false })))).toBe(0);
    modelUndo();
    expect(Buffer.from(mget().model.materials[0].baseColorTexture.image.bytes)).toEqual(TEXTURE_BYTES.split);
    const restored = renderFourView(mget().model, { size: 64, shading: 'flat', views: ['front'] });
    expect(Buffer.compare(Buffer.from(restored), Buffer.from(flatPng))).not.toBe(0);
  });

  it('refreshes validation warnings after texture edits and creates a material on an untextured node', async () => {
    served.set('models/plain.gltf', { text: cubeGLTF({ color: [1, 1, 1, 1], uvs: false }) });
    served.set('assets/wood.png', { bytes: new Uint8Array(TEXTURE_BYTES.solid) });
    expect(await openModel('models/plain.gltf')).toBe(true);
    let res = validateMesh(mget().model);
    expect(res.ok).toBe(true);
    expect(res.warnings.map((w) => w.code)).toContain('missing-uvs');

    expect(await modelSetMaterialTexture(0, 'assets/wood.png')).toBe(true);
    res = validateMesh(mget().model);
    expect(res.ok).toBe(false);
    expect(res.errors.map((e) => e.code)).toContain('textured-without-uvs');

    expect(await modelSetMaterialTexture(0, null, 0)).toBe(true);
    res = validateMesh(mget().model);
    expect(res.ok).toBe(true);
    expect(res.errors.map((e) => e.code)).not.toContain('textured-without-uvs');
    expect(res.warnings.map((w) => w.code)).toContain('missing-uvs');

    // A model with no material gets one created by the first material edit.
    served.set('models/bare.gltf', { text: cubeGLTF() });
    expect(await openModel('models/bare.gltf')).toBe(true);
    expect(mget().doc.materials).toBeUndefined();
    expect(modelEditMaterial(0, { name: 'Paint', baseColorFactor: [0.8, 0.2, 0.2, 1], doubleSided: true })).toBe(true);
    let s = mget();
    expect(s.doc.materials).toHaveLength(1);
    expect(s.model.primitives[0].materialIndex).toBe(0);
    expect(s.model.materials[0]).toMatchObject({ name: 'Paint', doubleSided: true });
    const { object } = await buildTHREEScene(s.model, { textures: true });
    expect(object.children[0].material.name).toBe('Paint');
    expect(object.children[0].material.side).toBe(THREE.DoubleSide);
    modelUndo();
    expect(mget().doc.materials).toBeUndefined();
    expect(mget().model.primitives[0].material.name).toBe('default');
  });

  it('opens a model with an escaping image path safely and warns before falling back to flat colour', async () => {
    const doc = JSON.parse(cubeGLTF({ textured: true }));
    doc.images[0].uri = '../../escape.png';
    served.set('models/badtex.gltf', { text: JSON.stringify(doc) });
    expect(await openModel('models/badtex.gltf')).toBe(true);
    const s = mget();
    expect(s.error).toBeNull();
    expect(s.model.materials[0].baseColorTexture.image.error).toBe('bad path');
    const warnings = [];
    const cache = createTextureCache();
    const { object } = await buildTHREEScene(s.model, {
      textures: true, textureCache: cache,
      decodeImage: async () => { throw new Error('should not decode'); },
      onWarning: (m) => warnings.push(m),
    });
    expect(object.children[0].material.map).toBeNull();
    expect(warnings).toEqual(['texture 0 (../../escape.png): bad path; using base colour']);
    cache.dispose();
    const warning = validateMesh(s.model).warnings.find((w) => w.code === 'unresolved-image');
    expect(warning?.message).toMatch(/bad path/);
  });

  it('refuses escaping, missing and non-image image paths without changing the model', async () => {
    served.set('models/box.gltf', { text: cubeGLTF({ color: [1, 1, 1, 1] }) });
    served.set('assets/photo.gif', { bytes: new Uint8Array(Buffer.from('GIF89a', 'ascii')) });
    expect(await openModel('models/box.gltf')).toBe(true);
    const toasts = [];
    setModelToast((t) => toasts.push(t));
    try {
      expect(await modelSetMaterialTexture(0, '../escape.png')).toBe(false);
      expect(toasts.at(-1)).toMatch(/escapes the project/);
      expect(await modelSetMaterialTexture(0, '/etc/passwd')).toBe(false);
      expect(toasts.at(-1)).toMatch(/not a relative path/);
      expect(await modelSetMaterialTexture(0, 'assets/missing.png')).toBe(false);
      expect(toasts.at(-1)).toMatch(/Could not read image assets\/missing\.png/);
      expect(await modelSetMaterialTexture(0, 'assets/photo.gif')).toBe(false);
      expect(toasts.at(-1)).toMatch(/Only PNG and JPEG/);
      const s = mget();
      expect(s.past).toHaveLength(0);
      expect(s.saveState).toBe('saved');
      expect(s.model.materials[0].baseColorTexture).toBeNull();
    } finally {
      setModelToast(() => {});
    }
  });
});

describe('3D mesh and UV editing', () => {
  const primTarget = { nodeIndex: 0, primitiveIndex: 0 };

  it('moves vertices and edits UVs through Mesh mode, saves, reloads identical geometry and UVs, and undoes or redoes', async () => {
    served.set('models/cube.glb', { bytes: new Uint8Array(cubeGLB()) });
    expect(await openModel('models/cube.glb')).toBe(true);
    expect(mget().editMode).toBe('object');
    modelSetEditMode('mesh');
    let s = mget();
    expect(s.editMode).toBe('mesh');
    expect(s.meshTarget).toEqual(primTarget);

    modelSetMeshSelMode('vertex');
    expect(mget().meshSelMode).toBe('vertex');
    modelSelectMeshVertices([0, 1, 2, 3]);
    expect(mget().meshVertexSel).toEqual([0, 1, 2, 3]);
    expect(mget().meshFaceSel).toEqual([]);
    expect(modelMoveSelectedVertices([0, 1, 0])).toBe(true);
    s = mget();
    expect(s.saveState).toBe('dirty');
    expect(s.past.length).toBe(1);
    expect(s.model.bounds.max[1]).toBeCloseTo(2, 6);
    expect(s.model.bounds.min[1]).toBeCloseTo(0, 6);
    expect(validateMesh(s.model).errors).toEqual([]);

    // Undo restores the original bounds and redo puts the moved vertices back.
    modelUndo();
    expect(mget().model.bounds.max[1]).toBeCloseTo(1, 6);
    expect(mget().meshVertexSel).toEqual([0, 1, 2, 3]);
    modelRedo();
    expect(mget().model.bounds.max[1]).toBeCloseTo(2, 6);

    modelSetMeshSelMode('face');
    modelSelectMeshFaces([0, 1]);
    expect(mget().meshFaceSel).toEqual([0, 1]);
    expect(mget().meshVertexSel).toEqual([]);
    expect(modelOffsetSelectedUVs([0.05, 0.05])).toBe(true);
    expect(modelScaleSelectedUVs([0.5, 0.5])).toBe(true);
    expect(modelRotateSelectedUVs(90)).toBe(true);
    s = mget();
    expect(s.past.length).toBe(4);
    expect(s.meshFaceSel).toEqual([0, 1]);
    expect(validateMesh(s.model).errors).toEqual([]);
    const editedPositions = Array.from(s.model.primitives[0].positions);
    const editedUVs = Array.from(s.model.primitives[0].uvs);
    expect(editedUVs[0]).toBeCloseTo(0.8, 5);

    // The last UV edit undoes and redoes as one step.
    modelUndo();
    expect(Array.from(mget().model.primitives[0].uvs)).not.toEqual(editedUVs);
    modelRedo();
    expect(Array.from(mget().model.primitives[0].uvs)).toEqual(editedUVs);

    await saveModel();
    expect(writes.at(-1).path).toBe('models/cube.glb');
    expect(mget().saveState).toBe('saved');
    const saved = loadMesh(new Uint8Array(Buffer.from(writes.at(-1).base64, 'base64')));
    expect(Array.from(saved.primitives[0].positions)).toEqual(editedPositions);
    expect(Array.from(saved.primitives[0].uvs)).toEqual(editedUVs);
    expect(saved.bounds.max[1]).toBeCloseTo(2, 6);
    expect(validateMesh(saved).errors).toEqual([]);

    // Reopening the saved file shows the same geometry and UVs.
    expect(await openModel('models/cube.glb')).toBe(true);
    s = mget();
    expect(s.editMode).toBe('object');
    expect(Array.from(s.model.primitives[0].positions)).toEqual(editedPositions);
    expect(Array.from(s.model.primitives[0].uvs)).toEqual(editedUVs);
  });

  it('duplicates, mirrors and deletes selected faces as undoable saves', async () => {
    served.set('models/cube.glb', { bytes: new Uint8Array(cubeGLB()) });
    expect(await openModel('models/cube.glb')).toBe(true);
    modelSetEditMode('mesh');
    modelSelectMeshFaces([0, 1]);

    expect(modelDuplicateSelectedFaces({ offset: [0, 0, 1] })).toBe(true);
    let s = mget();
    expect(s.meshFaceSel).toEqual([12, 13]);
    expect(s.model.stats.triangles).toBe(14);
    expect(s.model.bounds.max[2]).toBeCloseTo(1.5, 6);
    expect(s.past.length).toBe(1);
    await saveModel();
    let saved = loadMesh(new Uint8Array(Buffer.from(writes.at(-1).base64, 'base64')));
    expect(saved.stats.triangles).toBe(14);
    expect(saved.bounds.max[2]).toBeCloseTo(1.5, 6);

    expect(modelDeleteSelectedFaces()).toBe(true);
    s = mget();
    expect(s.model.stats.triangles).toBe(12);
    expect(s.meshFaceSel).toEqual([]);
    expect(s.past.length).toBe(2);
    modelUndo();
    expect(mget().model.stats.triangles).toBe(14);
    modelRedo();
    expect(mget().model.stats.triangles).toBe(12);
    modelUndo();

    // Mirror the +X face across x = 1: the copy lands at x = 1.5 and is selected.
    modelSelectMeshFaces([4, 5]);
    expect(modelMirrorSelectedFaces('x', { plane: 1 })).toBe(true);
    s = mget();
    expect(s.meshFaceSel).toEqual([14, 15]);
    expect(s.model.stats.triangles).toBe(16);
    expect(s.model.bounds.max[0]).toBeCloseTo(1.5, 6);
    expect(s.model.primitives[0].normals[28 * 3]).toBeCloseTo(-1, 6);
    await saveModel();
    saved = loadMesh(new Uint8Array(Buffer.from(writes.at(-1).base64, 'base64')));
    expect(saved.stats.triangles).toBe(16);
    expect(saved.bounds.max[0]).toBeCloseTo(1.5, 6);

    modelUndo();
    expect(mget().model.stats.triangles).toBe(14);
    expect(mget().model.bounds.max[0]).toBeCloseTo(0.5, 6);
    expect(mget().meshFaceSel).toEqual([]);
    modelRedo();
    s = mget();
    expect(s.model.stats.triangles).toBe(16);
    expect(s.model.bounds.max[0]).toBeCloseTo(1.5, 6);
    expect(s.meshFaceSel).toEqual([]);
  });

  it('prunes stale selections and rejects invalid indices without committing', async () => {
    served.set('models/cube.glb', { bytes: new Uint8Array(cubeGLB()) });
    expect(await openModel('models/cube.glb')).toBe(true);
    modelSetEditMode('mesh');
    expect(modelSetMeshTarget(0, 3)).toBe(false);
    expect(modelSetMeshTarget(9, 0)).toBe(false);
    modelSelectMeshFaces([0, 99, -1, 1]);
    expect(mget().meshFaceSel).toEqual([0, 1]);
    modelClearMeshSelection();
    expect(mget().meshFaceSel).toEqual([]);
    modelSelectMeshFaces([0, 1]);
    modelDeleteSelectedFaces();
    const pastAfterDelete = mget().past.length;
    // Invalid face indices sent straight to the store are rejected without a commit.
    mset({ meshFaceSel: [99] });
    const before = mget().doc;
    expect(modelDeleteSelectedFaces()).toBe(false);
    expect(mget().doc).toBe(before);
    expect(mget().past.length).toBe(pastAfterDelete);
    expect(modelMoveSelectedVertices([1, 0, 0])).toBe(false);
  });

  it('saves mesh edits to an external .gltf buffer and reloads them', async () => {
    const { gltf, bin } = cubeExternalGLTF();
    served.set('assets/robot.gltf', { text: gltf });
    served.set('assets/cube.bin', { bytes: new Uint8Array(bin) });
    expect(await openModel('assets/robot.gltf')).toBe(true);
    modelSetEditMode('mesh');
    modelSelectMeshVertices([0, 1, 2, 3]);
    expect(modelMoveSelectedVertices([1, 0, 0])).toBe(true);
    await saveModel();
    const gltfWrite = writes.filter((w) => w.path === 'assets/robot.gltf').at(-1);
    const binWrite = writes.filter((w) => w.path === 'assets/cube.bin').at(-1);
    expect(gltfWrite).toBeTruthy();
    expect(binWrite).toBeTruthy();
    const savedBin = new Uint8Array(Buffer.from(binWrite.base64, 'base64'));
    const reloaded = loadMesh(gltfWrite.content, { buffers: [savedBin] });
    expect(reloaded.bounds.max[0]).toBeCloseTo(1.5, 6);
    expect(validateMesh(reloaded).errors).toEqual([]);
    expect(await openModel('assets/robot.gltf')).toBe(true);
    expect(mget().model.bounds.max[0]).toBeCloseTo(1.5, 6);
  });

  it('highlights selected faces and vertices and picks the nearest vertex of a hit triangle', () => {
    const model = loadMesh(cubeGLB());
    const prim = model.primitives[0];
    // Triangle 0 of the cube uses vertices 0, 1, 2 at (-0.5,0,0.5), (0.5,0,0.5), (0.5,1,0.5).
    expect(nearestVertexInFace(prim, 0, [0.4, 0.1, 0.5])).toBe(1);
    expect(nearestVertexInFace(prim, 0, [-0.4, 0.1, 0.5])).toBe(0);
    expect(nearestVertexInFace(prim, 99, [0, 0, 0])).toBeNull();
    expect(nearestVertexInFace(prim, null, [0, 0, 0])).toBeNull();

    const overlay = createMeshSelectionObject({ positions: prim.positions, indices: prim.indices, faces: [0], vertices: [1, 2] });
    expect(overlay).toBeTruthy();
    expect(overlay.children.some((c) => c.isMesh)).toBe(true);
    expect(overlay.children.some((c) => c.isLineSegments)).toBe(true);
    expect(overlay.children.filter((c) => c.isPoints).length).toBe(2);
    const fill = overlay.children.find((c) => c.isMesh);
    expect(fill.material.color.getHex()).toBe(0xf59e0b);
    expect(createMeshSelectionObject({ positions: prim.positions, indices: prim.indices, faces: [], vertices: [] })).toBeNull();
  });

  it('routes duplicate, delete and escape shortcuts to the mesh selection in Mesh mode', async () => {
    served.set('models/cube.glb', { bytes: new Uint8Array(cubeGLB()) });
    expect(await openModel('models/cube.glb')).toBe(true);
    modelSetEditMode('mesh');
    modelSetMeshSelMode('face');
    modelSelectMeshFaces([0, 1]);
    const key = (k, extra = {}) => ({ key: k, ...extra });

    expect(handleModelKey(key('d'))).toEqual({ kind: 'duplicate' });
    expect(mget().model.stats.triangles).toBe(14);
    expect(mget().meshFaceSel).toEqual([12, 13]);
    expect(handleModelKey(key('Delete'))).toEqual({ kind: 'delete' });
    expect(mget().model.stats.triangles).toBe(12);
    expect(mget().editMode).toBe('mesh');

    modelSelectMeshFaces([0, 1]);
    expect(handleModelKey(key('Escape'))).toEqual({ kind: 'escape' });
    expect(mget().meshFaceSel).toEqual([]);
    expect(mget().editMode).toBe('mesh');
    expect(mget().sel).toEqual([0]);

    handleModelKey(key('w'));
    expect(mget().tool).toBe('select');
  });

  it('exposes the mesh library aliases from the store', () => {
    expect(modelMoveVertices).toBe(modelMoveSelectedVertices);
    expect(modelDeleteFaces).toBe(modelDeleteSelectedFaces);
    expect(modelDuplicateFaces).toBe(modelDuplicateSelectedFaces);
    expect(modelMirrorFaces).toBe(modelMirrorSelectedFaces);
    expect(modelOffsetUVs).toBe(modelOffsetSelectedUVs);
  });
});

describe('3D scene builder', () => {
  it('maps base colour textures on by default and leaves maps off when textures are disabled', async () => {
    const model = loadMesh(cubeGLB({ textured: true, texture: 'solid', color: [0.2, 0.4, 0.6, 1] }));
    const cache = createTextureCache();
    let decodeCalls = 0, closed = 0;
    const decodeImage = async () => {
      decodeCalls++;
      return { width: 8, height: 8, close: () => { closed++; } };
    };
    const { object } = await buildTHREEScene(model, { textures: true, textureCache: cache, decodeImage });
    const mesh = object.children[0];
    expect(mesh.material.map).toBeTruthy();
    expect(mesh.material.map.flipY).toBe(false);
    expect(mesh.material.map.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(mesh.material.map.wrapS).toBe(THREE.RepeatWrapping);
    expect(mesh.material.map.minFilter).toBe(THREE.LinearFilter);
    expect(mesh.material.color.r).toBeCloseTo(0.2, 6);
    expect(mesh.material.color.g).toBeCloseTo(0.4, 6);
    expect(mesh.material.color.b).toBeCloseTo(0.6, 6);
    expect(mesh.geometry.attributes.position.count).toBe(24);
    expect(mesh.geometry.attributes.uv.count).toBe(24);
    expect(mesh.geometry.index.count).toBe(36);

    // Rebuilding (a pose frame, a toggle back on) reuses the cached texture and decodes once.
    const again = await buildTHREEScene(model, { textures: true, textureCache: cache, decodeImage });
    expect(again.object.children[0].material.map).toBe(mesh.material.map);
    expect(decodeCalls).toBe(1);

    const off = await buildTHREEScene(model, { textures: false, textureCache: cache, decodeImage });
    expect(off.object.children[0].material.map).toBeNull();
    expect(decodeCalls).toBe(1);

    cache.dispose();
    expect(closed).toBe(1);
  });

  it('falls back to colour without a map and reports a warning when decoding fails', async () => {
    const model = loadMesh(cubeGLB({ textured: true, texture: 'solid' }));
    const warnings = [];
    const cache = createTextureCache();
    const decodeImage = async () => { throw new Error('boom'); };
    const { object } = await buildTHREEScene(model, { textures: true, textureCache: cache, decodeImage, onWarning: (m) => warnings.push(m) });
    expect(object.children[0].material.map).toBeNull();
    expect(warnings).toEqual(['texture 0 (image 0): boom; using base colour']);
    // A failed image stays failed without decoding again.
    let calls = 0;
    const again = await buildTHREEScene(model, { textures: true, textureCache: cache, decodeImage: async () => { calls++; return { close() {} }; } });
    expect(again.object.children[0].material.map).toBeNull();
    expect(calls).toBe(0);
  });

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

describe('3D rig parameter sliders', () => {
  // Bend drives base.rx (-45..45°), Tip drives tip.rx (0..30°); both default to the rest pose.
  const paramRig = () => barRig({
    extra: {
      params: [
        { id: 'bend', name: 'Bend', min: -1, max: 1, step: 0.1, default: 0,
          drive: [{ target: 'joint:base.rx', map: [[-1, -45], [0, 0], [1, 45]] }] },
        { id: 'tip', name: 'Tip', min: 0, max: 1, step: 0.05, default: 0,
          drive: [{ target: 'joint:tip.rx', map: [[0, 0], [1, 30]] }] },
      ],
    },
  });
  const rounded = (values) => values.map((v) => Number(v.toFixed(4)));

  it('builds slider rows and evaluator channels from rig parameters with clamped overrides', () => {
    const rig = paramRig();
    expect(rigParamRows(rig)).toEqual([
      { id: 'bend', name: 'Bend', min: -1, max: 1, step: 0.1, default: 0, value: 0 },
      { id: 'tip', name: 'Tip', min: 0, max: 1, step: 0.05, default: 0, value: 0 },
    ]);
    expect(rigParamRows(rig, { bend: 5, tip: -2, ghost: 1 })).toEqual([
      { id: 'bend', name: 'Bend', min: -1, max: 1, step: 0.1, default: 0, value: 1 },
      { id: 'tip', name: 'Tip', min: 0, max: 1, step: 0.05, default: 0, value: 0 },
    ]);
    expect(rigParamRows(rig, { bend: NaN })[0].value).toBe(0);
    // Missing ranges, steps and names fall back to usable defaults; duplicate ids keep the first.
    expect(rigParamRows({
      params: [
        { id: 'plain', default: 0.25 },
        { id: 'first', min: 2, max: 6, default: 4, step: -1 },
        { id: 'first', min: 0, max: 1 },
        null,
      ],
    })).toEqual([
      { id: 'plain', name: 'plain', min: -1, max: 1, step: 0.01, default: 0.25, value: 0.25 },
      { id: 'first', name: 'first', min: 2, max: 6, step: 0.01, default: 4, value: 4 },
    ]);
    expect(rigParamChannels(rig)).toEqual({});
    expect(rigParamChannels(rig, { bend: 2, tip: -0.5, ghost: 1 })).toEqual({ 'param:bend': 1, 'param:tip': 0 });
    expect(rigParamChannels({ params: [{ id: 'x', min: -2, max: -1 }] }, { x: 5 })).toEqual({ 'param:x': -1 });
    expect(rigParamChannels(rig, { bend: NaN })).toEqual({});
  });

  it('previews sliders live on bind and clip poses, resets, and stays out of saves and undo', async () => {
    const rig = paramRig();
    const anim = anim3d([{ id: 'wave', length: 10, loop: false, tracks: [
      { target: 'param:bend', keys: [{ f: 0, v: 0, interp: 'linear' }, { f: 10, v: 1, interp: 'linear' }] },
    ] }]);
    served.set('models/body.glb', { bytes: new Uint8Array(skinnedGLB()) });
    served.set('models/body.rig3d.json', { text: JSON.stringify(rig, null, 2) });
    served.set('models/body.anim3d.json', { text: JSON.stringify(anim, null, 2) });
    expect(await openModel('models/body.glb')).toBe(true);
    let s = mget();
    expect(s.params).toEqual({});
    expect(evaluateModelPose(s, { mesh: false }).params).toEqual({ bend: 0, tip: 0 });
    expect(rounded(s.posed.bounds.max)).toEqual([0.25, 2, 0]);

    // Scrubbing samples the clip's parameter; a slider override wins over that channel and clamps.
    setFrame(5);
    s = mget();
    expect(evaluateModelPose(s, { mesh: false }).params.bend).toBeCloseTo(0.5, 6);
    expect(rounded(s.posed.bounds.max)).toEqual([0.25, 1.8478, 0.7654]);
    setRigParam('bend', -9);
    s = mget();
    expect(s.params).toEqual({ bend: -1 });
    expect(evaluateModelPose(s, { mesh: false }).params).toEqual({ bend: -1, tip: 0 });
    expect(rounded(s.posed.bounds.min)).toEqual([-0.25, 0, -1.4142]);
    expect(rounded(s.posed.bounds.max)).toEqual([0.25, 1.4142, 0]);
    expect(s.past.length).toBe(0);
    expect(s.saveState).toBe('saved');

    // A second parameter poses the tip joint while the clip stays on frame 5; unknown ids and NaN are ignored.
    const beforeTip = Array.from(s.posed.primitives[0].positions);
    setRigParam('tip', 1);
    s = mget();
    expect(s.params).toEqual({ bend: -1, tip: 1 });
    expect(Array.from(s.posed.primitives[0].positions)).not.toEqual(beforeTip);
    setRigParam('ghost', 1);
    setRigParam('tip', NaN);
    expect(mget().params).toEqual({ bend: -1, tip: 1 });

    // Reset pose drops the overrides; with a clip active its own parameter value shows again.
    resetRigParams();
    s = mget();
    expect(s.params).toEqual({});
    expect(evaluateModelPose(s, { mesh: false }).params.bend).toBeCloseTo(0.5, 6);
    expect(rounded(s.posed.bounds.max)).toEqual([0.25, 1.8478, 0.7654]);

    // On the bind pose, dragging changes the pose live and Reset pose restores the defaults.
    setClipId(null);
    await saveModel();
    s = mget();
    expect(s.params).toEqual({});
    expect(rounded(s.posed.bounds.max)).toEqual([0.25, 2, 0]);
    setRigParam('bend', 1);
    s = mget();
    expect(rounded(s.posed.bounds.max)).toEqual([0.25, 1.4142, 1.4142]);
    resetRigParams();
    expect(rounded(mget().posed.bounds.max)).toEqual([0.25, 2, 0]);

    // Slider values never schedule a save or reach the sidecar; undo history stays untouched.
    setRigParam('bend', 1);
    expect(mget().saveState).toBe('saved');
    expect(mget().past.length).toBe(0);
    await saveModel();
    expect(writes.length).toBe(0);

    // An undoable rig edit records only the rig change and keeps the transient slider value.
    poseJointProps('base', { rx: 10 });
    s = mget();
    expect(s.past.length).toBe(1);
    expect(s.params).toEqual({ bend: 1 });
    await saveModel();
    expect(writes.map((w) => w.path)).toEqual(['models/body.rig3d.json']);
    const saved = JSON.parse(writes[0].content);
    expect(saved.params).toEqual(rig.params);
    expect(saved.skeleton.joints[0].bind.r.map((v) => Number(v.toFixed(4)))).not.toEqual([0, 0, 0, 1]);

    // Undo and redo leave slider values alone and still evaluate them on the restored rig.
    modelUndo();
    s = mget();
    expect(s.params).toEqual({ bend: 1 });
    expect(s.past.length).toBe(0);
    expect(s.future.length).toBe(1);
    expect(evaluateModelPose(s, { mesh: false }).params).toEqual({ bend: 1, tip: 0 });
    expect(rounded(s.posed.bounds.max)).toEqual([0.25, 1.4142, 1.4142]);
    modelRedo();
    s = mget();
    expect(s.params).toEqual({ bend: 1 });
    expect(s.past.length).toBe(1);
    expect(s.future.length).toBe(0);

    // Opening another file clears transient slider values.
    setRigParam('tip', 1);
    expect(Object.keys(mget().params).sort()).toEqual(['bend', 'tip']);
    served.set('models/cube.glb', { bytes: new Uint8Array(cubeGLB()) });
    expect(await openModel('models/cube.glb')).toBe(true);
    expect(mget().params).toEqual({});
  });
});

describe('3D skeleton overlay helpers', () => {
  const rounded = (values) => values.map((v) => Number(v.toFixed(6)));

  it('builds joint points and parent-child segments from the evaluated pose', () => {
    const model = loadMesh(skinnedGLB());
    const rig = barRig();
    const rest = boneOverlaySegments(rig, evaluatePose(prepareRig3d(model, rig), {}));
    expect(rounded(rest.points)).toEqual([0, 0, 0, 0, 1, 0]);
    expect(rounded(rest.segments)).toEqual([0, 0, 0, 0, 1, 0]);

    // The bend clip rotates base 90° about X: the tip moves from (0,1,0) to (0,0,1), matching the skinned mesh.
    const bent = evaluateFrame(model, rig, anim3d([bendClip()]), 'bend', 12);
    const overlay = boneOverlaySegments(rig, bent);
    expect(rounded(overlay.points)).toEqual([0, 0, 0, 0, 0, 1]);
    expect(rounded(overlay.segments)).toEqual([0, 0, 0, 0, 0, 1]);
    expect(rounded(overlay.points.slice(3))).toEqual(rounded(bent.joints.tip.worldPos));
  });

  it('skips joints without finite positions and root joints without a parent segment', () => {
    expect(boneOverlaySegments(null, null)).toEqual({ segments: [], points: [] });
    expect(boneOverlaySegments(barRig(), { joints: { base: { worldPos: [0, 0, 0] } } })).toEqual({ segments: [], points: [0, 0, 0] });
    expect(boneOverlaySegments(barRig(), { joints: { base: { worldPos: [0, 0, 0] }, tip: { worldPos: [0, NaN, 0] } } })).toEqual({ segments: [], points: [0, 0, 0] });
  });

  it('builds an overlay object drawn above textures and wireframe', () => {
    const model = loadMesh(skinnedGLB());
    const rig = barRig();
    const pose = evaluatePose(prepareRig3d(model, rig), {});
    const group = createBoneOverlayObject(rig, pose);
    expect(group.name).toBe('bones');
    expect(group.children.map((c) => c.type)).toEqual(['LineSegments', 'Points', 'Points']);
    for (const child of group.children) {
      expect(child.material.depthTest).toBe(false);
      expect(child.material.depthWrite).toBe(false);
      expect(child.frustumCulled).toBe(false);
      expect(child.renderOrder).toBeGreaterThan(0);
      expect(child.geometry.attributes.position.count).toBe(2);
    }
    expect(group.children[0].material.color.getHex()).not.toBe(group.children[2].material.color.getHex());
    expect(createBoneOverlayObject(null, null)).toBeNull();
    group.traverse((c) => { c.geometry?.dispose(); c.material?.dispose?.(); });
  });
});

describe('3D rig report formatting', () => {
  it('formats clean and broken clip findings in the shared analysis shape with clip labels', () => {
    const model = loadMesh(skinnedGLB());
    const rig = barRig();
    const anim = anim3d([cleanSpinClip(), brokenSpinClip()]);

    const clean = runRigAnalysis(model, rig, anim, 'spin');
    expect(clean).toEqual(analyzeRig3d(model, rig, anim, { clip: 'spin' }));
    expect(formatAnalyzeReport(clean)).toEqual({ ok: true, errors: 0, warnings: 0, infos: 0, lines: [] });

    const broken = runRigAnalysis(model, rig, anim, 'broken');
    expect(broken).toEqual(analyzeRig3d(model, rig, anim, { clip: 'broken' }));
    const formatted = formatAnalyzeReport(broken);
    expect(formatted).toMatchObject({ ok: true, errors: 0, warnings: 1, infos: 0 });
    expect(formatted.lines).toEqual([
      expect.objectContaining({ level: 'warn', code: 'loop-seam', clip: 'broken', message: expect.stringContaining('loop does not close') }),
    ]);
  });

  it('puts errors first, keeps info entries separate and analyses only the rig in rest pose', () => {
    const model = loadMesh(skinnedGLB());
    const badRig = barRig();
    badRig.skeleton.roles.head = 'ghost';
    const bad = runRigAnalysis(model, badRig, null, null);
    expect(bad).toEqual(analyzeRig3d(model, badRig, null, {}));
    const failed = formatAnalyzeReport(bad);
    expect(failed).toMatchObject({ ok: false, errors: 1, warnings: 0, infos: 0 });
    expect(failed.lines[0]).toMatchObject({ level: 'error', code: 'role-unknown' });

    const cubeModel = loadMesh(cubeGLB());
    const cubeRig = {
      format: 'cosprite/rig3d@1', gltf: 'cube.glb',
      skeleton: { joints: [{ id: 'root', node: 0, parent: null }], roles: { root: 'root', hips: 'root' } },
      ik: [], constraints: [], controls: [], meta: {},
    };
    const info = formatAnalyzeReport(runRigAnalysis(cubeModel, cubeRig, null, null));
    expect(info).toMatchObject({ ok: true, errors: 0, warnings: 0, infos: 1 });
    expect(info.lines).toEqual([expect.objectContaining({ level: 'info', code: 'no-skin' })]);
  });
});

describe('3D scene routing helpers', () => {
  it('recognises .scene3d.json as a scene that opens in the 3D view while .scene.json stays 2D', () => {
    expect(isScene3dPath('models/rooftop.scene3d.json')).toBe(true);
    expect(isScene3dPath('models/rooftop.glb')).toBe(false);
    expect(isGltfPath('models/rooftop.glb')).toBe(true);
    expect(isGltfPath('models/rooftop.gltf')).toBe(true);
    expect(isGltfPath('models/rooftop.obj')).toBe(false);
    expect(isGltfPath('models/rooftop.scene3d.json')).toBe(false);
    expect(isMeshModelPath('models/rooftop.obj')).toBe(true);
    expect(isMeshModelPath('models/rooftop.fbx')).toBe(true);
    expect(isMeshModelPath('models/rooftop.scene3d.json')).toBe(false);
    expect(model3dKindOfPath('models/rooftop.scene3d.json')).toBe('scene3d');
    expect(model3dKindOfPath('models/rooftop.glb')).toBe('gltf');
    expect(model3dKindOfPath('models/rooftop.obj')).toBe('mesh');
    expect(model3dKindOfPath('models/rooftop.fbx')).toBe('mesh');
    expect(model3dKindOfPath('models/level.scene.json')).toBeNull();
    expect(opensIn3DView('models/rooftop.scene3d.json')).toBe(true);
    expect(opensIn3DView('models/rooftop.glb')).toBe(true);
    expect(opensIn3DView('models/rooftop.obj')).toBe(true);
    expect(opensIn3DView('models/rooftop.fbx')).toBe(true);
    expect(opensIn3DView('sprites/hero.sprite.json')).toBe(false);
    expect(kindOfPath('models/rooftop.scene3d.json')).toBe('model');
    expect(kindOfPath('models/level.scene.json')).toBe('scene');
  });
});

describe('3D scene loading and preview helpers', () => {
  const sceneDoc = (extra = {}) => ({
    format: 'cosprite/scene3d@1',
    units: 'm',
    instances: [
      { id: 'a', name: 'Cube A', model: 'models/cube.glb', transform: { p: [0, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] }, visible: true },
      { id: 'b', name: 'Cube B', model: 'models/cube.glb', transform: { p: [3, 0, 0], r: [0, Math.SQRT1_2, 0, Math.SQRT1_2], s: [1, 1, 1] }, visible: true },
      { id: 'hidden', name: 'Hidden cube', model: 'models/cube.glb', transform: { p: [10, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] }, visible: false },
    ],
    collision: [{ id: 'a_box', instance: 'a', type: 'box' }, { id: 'b_box', instance: 'b', type: 'box' }],
    lods: [],
    meta: { name: 'Test scene' },
    ...extra,
  });

  it('loads instances relative to the scene folder, validates, composes transforms and selects LODs', async () => {
    served.set('scenes/models/cube.glb', { bytes: new Uint8Array(cubeGLB()) });
    served.set('scenes/models/low.glb', { bytes: new Uint8Array(cubeGLB({ openBox: true })) });
    served.set('scenes/demo.scene3d.json', {
      text: JSON.stringify(sceneDoc({
        lods: [
          { id: 'a_near', instance: 'a', model: 'models/cube.glb', maxDistance: 10 },
          { id: 'a_far', instance: 'a', model: 'models/low.glb' },
        ],
      })),
    });
    expect(await openModel('scenes/demo.scene3d.json')).toBe(true);
    let s = mget();
    expect(s.error).toBeNull();
    expect(s.format).toBe('scene3d');
    expect(s.scene.summary).toMatchObject({
      format: 'cosprite/scene3d@1', units: 'm', name: 'Test scene', ok: true, distance: 0,
      counts: { instances: 3, visible: 2, hidden: 1, collision: 2, lods: 2, lodGroups: 1, triangles: 24, vertices: 48 },
    });
    expect(s.scene.summary.bounds.min).toEqual([-0.5, 0, -0.5]);
    expect(s.scene.summary.bounds.max).toEqual([3.5, 1, 0.5]);
    expect(s.scene.summary.errors).toEqual([]);
    expect(s.scene.summary.instances[0]).toMatchObject({ id: 'a', modelRef: 'models/cube.glb', lodId: 'a_near', visible: true, triangles: 12 });
    expect(s.scene.summary.instances[1]).toMatchObject({ id: 'b', modelRef: 'models/cube.glb', lodId: null, visible: true, triangles: 12 });
    expect(s.scene.summary.instances[2]).toMatchObject({ id: 'hidden', visible: false });
    expect(s.scene.summary.lodSelections).toEqual([
      { instance: 'a', lod: 'a_near', model: 'models/cube.glb', maxDistance: 10 },
    ]);
    // Hidden instance at x=10 is skipped; visible instances keep their transforms.
    expect(s.model.primitives).toHaveLength(2);
    expect(s.model.nodes.map((n) => n.name)).toEqual(['Cube A', 'Cube B', 'Hidden cube']);
    expect(s.model.stats.triangles).toBe(24);

    // A view distance inside the same LOD level keeps the composed model and selection.
    const before = s.model;
    setSceneViewDistance(5);
    expect(mget().model).toBe(before);

    // A farther view distance selects the low-detail LOD for instance a.
    setSceneViewDistance(11);
    s = mget();
    expect(s.scene.summary.distance).toBe(11);
    expect(s.scene.summary.lodSelections).toEqual([
      { instance: 'a', lod: 'a_far', model: 'models/low.glb', maxDistance: null },
    ]);
    expect(s.scene.summary.instances[0]).toMatchObject({ lodId: 'a_far', modelRef: 'models/low.glb', triangles: 10 });
    expect(s.scene.summary.counts).toMatchObject({ triangles: 22, vertices: 44 });
    expect(s.model.primitives).toHaveLength(2);
    expect(s.model.stats.triangles).toBe(22);
    expect(s.scene.summary.bounds.min).toEqual([-0.5, 0, -0.5]);
    expect(s.scene.summary.bounds.max).toEqual([3.5, 1, 0.5]);

    // The existing 3D view still opens glTF files unchanged after a scene.
    served.set('models/plain.glb', { bytes: new Uint8Array(cubeGLB()) });
    expect(await openModel('models/plain.glb')).toBe(true);
    expect(mget().format).toBe('glb');
    expect(mget().scene).toBeNull();
  });

  it('loads OBJ and FBX models referenced by a browser 3D scene', async () => {
    served.set('scenes/models/cube.obj', { text: cubeOBJ() });
    served.set('scenes/models/cube.fbx', { bytes: new Uint8Array(fs.readFileSync(path.join(FIXTURES, 'cube.fbx'))) });
    served.set('scenes/mixed.scene3d.json', {
      text: JSON.stringify({
        format: 'cosprite/scene3d@1',
        instances: [
          { id: 'obj', model: 'models/cube.obj' },
          { id: 'fbx', model: 'models/cube.fbx', transform: { p: [2, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] } },
        ],
      }),
    });
    expect(await openModel('scenes/mixed.scene3d.json')).toBe(true);
    const s = mget();
    expect(s.error).toBeNull();
    expect(s.format).toBe('scene3d');
    expect(s.scene.summary.ok).toBe(true);
    expect(s.scene.summary.errors).toEqual([]);
    expect(s.scene.summary.counts.instances).toBe(2);
    expect(s.scene.summary.counts.triangles).toBe(24);
    expect(s.scene.summary.instances.map((i) => i.modelRef)).toEqual(['models/cube.obj', 'models/cube.fbx']);
    expect(s.model.primitives).toHaveLength(2);
  });

  it('resolves rigs relative to the scene folder and reports a missing rig clearly', async () => {
    served.set('scenes/models/bar.glb', { bytes: new Uint8Array(skinnedGLB()) });
    served.set('scenes/models/bar.rig3d.json', { text: JSON.stringify(barRig(), null, 2) });
    served.set('scenes/rig.scene3d.json', {
      text: JSON.stringify({
        format: 'cosprite/scene3d@1',
        instances: [{ id: 'bar', model: 'models/bar.glb', rig: 'models/bar.rig3d.json' }],
      }),
    });
    const good = await loadSceneFile('scenes/rig.scene3d.json');
    expect(good.summary.ok).toBe(true);
    expect(good.summary.instances[0]).toMatchObject({ id: 'bar', rig: 'models/bar.rig3d.json', modelRef: 'models/bar.glb' });

    served.delete('scenes/models/bar.rig3d.json');
    const missing = await loadSceneFile('scenes/rig.scene3d.json');
    expect(missing.summary.ok).toBe(false);
    const issue = missing.summary.errors.find((e) => e.code === 'missing-rig');
    expect(issue).toBeTruthy();
    expect(issue.path).toBe('instances[0].rig');
    expect(issue.message).toBe('instance "bar" references missing rig "models/bar.rig3d.json"');
  });

  it('reports missing and escaping model references with clear messages and no unsafe fetch', async () => {
    served.set('scenes/models/cube.glb', { bytes: new Uint8Array(cubeGLB()) });
    served.set('scenes/broken.scene3d.json', {
      text: JSON.stringify({
        format: 'cosprite/scene3d@1',
        instances: [
          { id: 'ok', model: 'models/cube.glb' },
          { id: 'gone', model: 'models/missing.glb' },
          { id: 'escape', model: '../outside.glb' },
        ],
      }),
    });
    expect(await openModel('scenes/broken.scene3d.json')).toBe(true);
    const s = mget();
    expect(s.error).toBeNull();
    expect(s.scene.summary.ok).toBe(false);
    expect(s.scene.summary.counts).toMatchObject({ instances: 3, visible: 3, triangles: 12 });
    expect(s.scene.summary.errors.map((e) => e.code)).toEqual(expect.arrayContaining(['missing-model', 'escaping-ref']));
    const missing = s.scene.summary.errors.find((e) => e.code === 'missing-model');
    expect(missing.message).toBe('instance "gone" references missing model "models/missing.glb"');
    const escape = s.scene.summary.errors.find((e) => e.code === 'escaping-ref');
    expect(escape.message).toBe('instance "escape" reference escapes its folder: ../outside.glb');
    // The valid instance still renders; the bad references never reached the file API.
    expect(s.model.primitives).toHaveLength(1);
    const fetched = fetchMock.mock.calls.map(([url]) => String(url));
    expect(fetched.some((url) => url.includes('outside.glb'))).toBe(false);
    expect(fetched.some((url) => url.includes('missing.glb'))).toBe(true);

    // A scene with only bad references opens with an empty composition and errors listed.
    served.set('scenes/gone.scene3d.json', {
      text: JSON.stringify({ format: 'cosprite/scene3d@1', instances: [{ id: 'x', model: 'models/missing.glb' }] }),
    });
    expect(await openModel('scenes/gone.scene3d.json')).toBe(true);
    expect(mget().scene.summary.ok).toBe(false);
    expect(mget().model.primitives).toEqual([]);
  });

  it('rejects a malformed scene document with the parser error message', async () => {
    served.set('scenes/notascene.scene3d.json', { text: '{"format":"cosprite/scene@1"}' });
    await expect(loadSceneFile('scenes/notascene.scene3d.json')).rejects.toThrow(/expected format "cosprite\/scene3d@1"/);
    expect(await openModel('scenes/notascene.scene3d.json')).toBe(false);
    expect(mget().error).toMatch(/expected format/);
    expect(mget().scene).toBeNull();
  });
});

describe('3D model generation helpers', () => {
  it('builds a trimmed text-to-model request and omits empty optional fields', () => {
    expect(buildModelRequest({ prompt: '  a wooden chest  ', provider: 'tripo', model: ' v3.1 ', ref: '', faceLimit: '' })).toEqual({
      ok: true,
      errors: [],
      body: { prompt: 'a wooden chest', provider: 'tripo', model: 'v3.1', texture: true, pbr: true },
    });
    expect(buildModelRequest({ prompt: 'a barrel', provider: 'tripo', model: '' }).body).toEqual({
      prompt: 'a barrel', provider: 'tripo', texture: true, pbr: true,
    });
  });

  it('accepts a reference image alone and enforces PNG, JPEG or WebP inside the project', () => {
    expect(isModelRefImage('refs/concept.png')).toBe(true);
    expect(isModelRefImage('refs/Concept.JPEG')).toBe(true);
    expect(isModelRefImage('refs/concept.webp')).toBe(true);
    expect(isModelRefImage('refs/concept.gif')).toBe(false);
    expect(buildModelRequest({ provider: 'tripo', ref: ' refs/concept.PNG ' })).toEqual({
      ok: true,
      errors: [],
      body: { ref: 'refs/concept.PNG', provider: 'tripo', texture: true, pbr: true },
    });
    for (const ref of ['refs/concept.gif', '/etc/concept.png', '../outside.png', 'refs/../secret.png']) {
      const r = buildModelRequest({ provider: 'tripo', ref });
      expect(r.ok).toBe(false);
      expect(r.errors.length).toBeGreaterThan(0);
    }
  });

  it('validates prompt length, required input, provider and face limit, and turns PBR off without texture', () => {
    const none = buildModelRequest({ provider: 'tripo' });
    expect(none).toMatchObject({ ok: false, errors: expect.arrayContaining(['Give a prompt or pick a reference image']) });
    expect(buildModelRequest({ prompt: 'x'.repeat(1025), provider: 'tripo' }).errors[0]).toMatch(/1025 characters; the limit is 1024/);
    expect(buildModelRequest({ prompt: 'x' }).errors).toContain('Choose a provider');
    expect(normalizeFaceLimit('')).toEqual({ ok: true });
    expect(normalizeFaceLimit('20000')).toEqual({ ok: true, value: 20000 });
    for (const bad of ['0', '-1', '1.5', 'many', '1e4']) expect(normalizeFaceLimit(bad).ok).toBe(false);
    const r = buildModelRequest({ prompt: 'a barrel', provider: 'tripo', texture: false, pbr: true, faceLimit: ' 5000 ' });
    expect(r.body).toEqual({ prompt: 'a barrel', provider: 'tripo', texture: false, pbr: false, faceLimit: 5000 });
    expect(buildModelRequest({ prompt: 'a barrel', provider: 'tripo', faceLimit: '0' }).ok).toBe(false);
  });

  it('lists only PNG, JPEG and WebP project assets for the reference picker', () => {
    const tree = [
      { name: 'refs', path: 'refs', type: 'dir', children: [
        { name: 'concept.png', path: 'refs/concept.png', type: 'file' },
        { name: 'photo.JPG', path: 'refs/photo.JPG', type: 'file' },
        { name: 'web.webp', path: 'refs/web.webp', type: 'file' },
        { name: 'anim.gif', path: 'refs/anim.gif', type: 'file' },
        { name: 'icon.svg', path: 'refs/icon.svg', type: 'file' },
      ] },
      { name: 'other.jpeg', path: 'other.jpeg', type: 'file' },
    ];
    expect(modelReferenceAssets(tree)).toEqual([
      { path: 'refs/concept.png', name: 'concept.png' },
      { path: 'refs/photo.JPG', name: 'photo.JPG' },
      { path: 'refs/web.webp', name: 'web.webp' },
      { path: 'other.jpeg', name: 'other.jpeg' },
    ]);
  });

  it('picks the configured default provider and reports a missing key', () => {
    const info = {
      providers: [
        { id: 'tripo', name: 'Tripo', blurb: '', site: '', env: ['TRIPO_API_KEY'], configured: false, source: null, hint: null, model: 'v3.5-20261108' },
        { id: 'other', name: 'Other', blurb: '', site: '', env: [], configured: true, source: 'settings', hint: '…abcd', model: 'm2' },
      ],
      defaults: { model: 'other' },
      configFile: '/tmp/providers.json',
    };
    expect(defaultModelProviderId(info)).toBe('other');
    expect(defaultModelForProvider(info, 'tripo')).toBe('v3.5-20261108');
    expect(modelProviderReady(info, 'other')).toBe(true);
    expect(modelProviderReady(info, 'tripo')).toBe(false);
    expect(defaultModelProviderId({ ...info, defaults: { model: null } })).toBe('other');
    expect(defaultModelProviderId({ ...info, providers: [info.providers[0]], defaults: { model: null } })).toBe('tripo');
    expect(defaultModelProviderId(null)).toBe('');
  });

  it('warns that a 3D run is billed at the selected provider and model’s own prices, with no built-in estimate', () => {
    const acme = { id: 'acme', name: 'Acme 3D', blurb: '', env: [], configured: true, source: 'settings', hint: '…1234', model: 'acme-4', baseUrl: 'https://api.acme.test' };
    const withModel = modelCostWarning(acme, 'acme-5');
    expect(withModel).toContain('Acme 3D (acme-5)');
    expect(withModel).toMatch(/billed to your provider account/);
    expect(withModel).toMatch(/own prices/);
    expect(withModel).toMatch(/does not know or estimate the cost/);
    expect(withModel).toMatch(/pricing before running/);
    expect(withModel).toMatch(/cannot be undone/);
    expect(withModel).not.toMatch(/Tripo|H3\.5|30–40/);

    expect(modelCostWarning(acme, '')).toContain('Acme 3D (acme-4)');
    const none = modelCostWarning(null, '');
    expect(none).toContain('your connected provider');
    expect(none).toMatch(/does not know or estimate the cost/);
    expect(none).not.toContain('Acme 3D');
  });

  it('renders the unknown-pricing cost warning in the Generate 3D model dialog', () => {
    const html = renderToStaticMarkup(React.createElement(GenerateModelDialog, { close: () => {} }));
    expect(html).toContain('Each run with your connected provider is billed to your provider account');
    expect(html).toMatch(/does not know or estimate the cost/);
    expect(html).toMatch(/Check the provider’s pricing before running/);
    expect(html).not.toMatch(/Tripo|H3\.5|30–40/);
  });

  it('tracks job phases from socket events and ignores a second submit while busy', () => {
    const jobId = 'gen_1';
    let s = initialModelGenJob();
    expect(canSubmitModelGen(s)).toBe(true);
    s = reduceModelGenJob(s, { type: 'submit' });
    expect(s).toMatchObject({ phase: 'submitting', text: 'starting…', error: null, result: null });
    expect(canSubmitModelGen(s)).toBe(false);
    expect(reduceModelGenJob(s, { type: 'submit' })).toBe(s);
    expect(applyModelGenEvent(s, jobId, { type: 'gen', id: 'other', text: 'nope' })).toBe(s);
    s = applyModelGenEvent(s, jobId, { type: 'gen', id: jobId, text: 'asking Tripo (v3.5-20261108)' });
    expect(s).toMatchObject({ phase: 'running', text: 'asking Tripo (v3.5-20261108)' });
    s = applyModelGenEvent(s, jobId, { type: 'gen', id: jobId, text: 'Tripo running… 50%' });
    expect(s).toMatchObject({ phase: 'running', text: 'Tripo running… 50%' });
    const result = {
      path: 'models/chest.glb',
      source: 'models/chest.source.json',
      raw: 'generated/chest-1.glb',
      checks: { ok: true, errors: [], warnings: [{ code: 'boundary-edge', path: 'primitives[0]', message: '4 boundary edges (open mesh or holes)' }, 'UVs outside 0..1'] },
    };
    s = applyModelGenEvent(s, jobId, { type: 'gen', id: jobId, done: true, result });
    expect(s).toMatchObject({ phase: 'done', text: 'saved models/chest.glb', error: null, result });
    expect(canSubmitModelGen(s)).toBe(true);
    expect(applyModelGenEvent(s, jobId, { type: 'gen', id: jobId, text: 'late progress' })).toBe(s);
    expect(modelGenWarnings(s.result)).toEqual(['4 boundary edges (open mesh or holes)', 'UVs outside 0..1']);
    expect(modelGenErrors(s.result)).toEqual([]);
    const f = applyModelGenEvent(reduceModelGenJob(s, { type: 'submit' }), jobId, { type: 'gen', id: jobId, done: true, error: 'Tripo task failed: geometry' });
    expect(f).toMatchObject({ phase: 'error', error: 'Tripo task failed: geometry', result: null });
    expect(canSubmitModelGen(f)).toBe(true);
  });

  it('reports validation errors from a generated model as well as warnings', () => {
    const result = { path: 'models/x.glb', checks: { ok: false, warnings: ['w'], errors: [{ code: 'missing-normals', message: 'primitive has no NORMAL attribute' }, 'bad index'] } };
    expect(modelGenWarnings(result)).toEqual(['w']);
    expect(modelGenErrors(result)).toEqual(['primitive has no NORMAL attribute', 'bad index']);
  });
});

describe('3D keyboard shortcuts', () => {
  const key = (k, extra = {}) => ({ key: k, ...extra });

  it('maps view, display, playback and tool keys to 3D actions', () => {
    expect(modelShortcut(key('1'))).toEqual({ kind: 'view', view: 'front' });
    expect(modelShortcut(key('2'))).toEqual({ kind: 'view', view: 'right' });
    expect(modelShortcut(key('3'))).toEqual({ kind: 'view', view: 'back' });
    expect(modelShortcut(key('4'))).toEqual({ kind: 'view', view: 'left' });
    expect(modelShortcut(key('g'))).toEqual({ kind: 'toggle', prop: 'grid' });
    expect(modelShortcut(key('A'))).toEqual({ kind: 'toggle', prop: 'axes' });
    expect(modelShortcut(key('z'))).toEqual({ kind: 'toggle', prop: 'wireframe' });
    expect(modelShortcut(key('t'))).toEqual({ kind: 'toggle', prop: 'textures' });
    expect(modelShortcut(key('f'))).toEqual({ kind: 'fit' });
    expect(modelShortcut(key('Enter'))).toEqual({ kind: 'playPause' });
    expect(modelShortcut(key(','))).toEqual({ kind: 'frame', delta: -1 });
    expect(modelShortcut(key('.'))).toEqual({ kind: 'frame', delta: 1 });
    expect(modelShortcut(key('ArrowLeft'))).toEqual({ kind: 'frame', delta: -1 });
    expect(modelShortcut(key('ArrowRight'))).toEqual({ kind: 'frame', delta: 1 });
    expect(modelShortcut(key('q'))).toEqual({ kind: 'tool', tool: 'select' });
    expect(modelShortcut(key('w'))).toEqual({ kind: 'tool', tool: 'move' });
    expect(modelShortcut(key('e'))).toEqual({ kind: 'tool', tool: 'rotate' });
    expect(modelShortcut(key('r'))).toEqual({ kind: 'tool', tool: 'scale' });
    expect(modelShortcut(key('d'))).toEqual({ kind: 'duplicate' });
    expect(modelShortcut(key('d', { metaKey: true }))).toEqual({ kind: 'duplicate' });
    expect(modelShortcut(key('D', { ctrlKey: true }))).toEqual({ kind: 'duplicate' });
    expect(modelShortcut(key('Delete'))).toEqual({ kind: 'delete' });
    expect(modelShortcut(key('Backspace'))).toEqual({ kind: 'delete' });
    expect(modelShortcut(key('Escape'))).toEqual({ kind: 'escape' });
  });

  it('does not claim global shortcuts or fire while typing, in dialogs, or with Alt', () => {
    for (const ev of [
      key('z', { metaKey: true }), key('z', { metaKey: true, shiftKey: true }), key('y', { metaKey: true }), key('s', { metaKey: true }),
      key('j', { metaKey: true }), key('k', { metaKey: true }), key('g', { metaKey: true }), key('1', { metaKey: true }), key('2', { metaKey: true }), key('b', { metaKey: true }),
      key('c', { metaKey: true }), key('x', { metaKey: true }), key('v', { metaKey: true }), key('a', { metaKey: true }),
      key('e', { metaKey: true }), key('E', { metaKey: true, shiftKey: true }), key('Tab'), key('?'),
    ]) expect(modelShortcut(ev)).toBeNull();

    expect(modelShortcut(key('1', { typing: true }))).toBeNull();
    expect(modelShortcut(key('g', { dialogOpen: true }))).toBeNull();
    expect(modelShortcut(key('d', { metaKey: true, typing: true }))).toBeNull();
    expect(modelShortcut(key('Delete', { dialogOpen: true }))).toBeNull();
    expect(modelShortcut(key('1', { altKey: true }))).toBeNull();
    expect(modelShortcut(key('d', { metaKey: true, altKey: true }))).toBeNull();
  });

  it('keeps view and display shortcuts alive in a read-only scene but blocks editing keys', () => {
    for (const k of ['q', 'w', 'e', 'r', 'd', 'Delete', 'Backspace', 'Escape']) {
      expect(modelShortcut(key(k, { readOnly: true }))).toBeNull();
    }
    expect(modelShortcut(key('d', { metaKey: true, readOnly: true }))).toBeNull();
    expect(modelShortcut(key('1', { readOnly: true }))).toEqual({ kind: 'view', view: 'front' });
    expect(modelShortcut(key('g', { readOnly: true }))).toEqual({ kind: 'toggle', prop: 'grid' });
    expect(modelShortcut(key('f', { readOnly: true }))).toEqual({ kind: 'fit' });
    expect(modelShortcut(key('Enter', { readOnly: true }))).toEqual({ kind: 'playPause' });
    expect(modelShortcut(key('.', { readOnly: true }))).toEqual({ kind: 'frame', delta: 1 });
  });

  it('routes shift-command-E to the model export dialog only from the 3D view', () => {
    const exportKey = { key: 'E', metaKey: true, shiftKey: true };
    expect(exportShortcutTarget({ ...exportKey, view: 'model' })).toBe('model');
    expect(exportShortcutTarget({ ...exportKey, view: 'sprite' })).toBe('sprite');
    expect(exportShortcutTarget({ ...exportKey, view: 'vector' })).toBe('vector');
    expect(exportShortcutTarget({ key: 'E', ctrlKey: true, shiftKey: true, view: 'model' })).toBe('model');
    expect(exportShortcutTarget({ ...exportKey, view: 'scene' })).toBeNull();
    expect(exportShortcutTarget({ ...exportKey, view: 'image' })).toBeNull();
    expect(exportShortcutTarget({ ...exportKey, view: 'model', typing: true })).toBeNull();
    expect(exportShortcutTarget({ ...exportKey, view: 'model', dialogOpen: true })).toBeNull();
    expect(exportShortcutTarget({ ...exportKey, view: 'model', altKey: true })).toBeNull();
    expect(exportShortcutTarget({ key: 'e', metaKey: true, view: 'model' })).toBeNull();
    expect(exportShortcutTarget({ key: 'e', shiftKey: true, view: 'model' })).toBeNull();
    expect(exportShortcutTarget({ key: 's', metaKey: true, shiftKey: true, view: 'model' })).toBeNull();
  });

  it('lists the 3D bindings for the ? dialog and detects typing targets', () => {
    const help = MODEL_SHORTCUT_HELP.map(([k, v]) => k + ' ' + v).join('\n');
    for (const label of [
      'Select, move, rotate, scale', 'Front, right, back, left view', 'Grid / axes', 'Wireframe / textures', 'Fit to view',
      'Play / pause clip', 'Previous / next frame', 'Duplicate selected node', 'Delete selected node', 'Export model',
    ]) expect(help).toContain(label);
    expect(MODEL_SHORTCUT_HELP.some(([k]) => k.includes('⇧⌘E'))).toBe(true);

    expect(isTypingTarget({ tagName: 'INPUT' })).toBe(true);
    expect(isTypingTarget({ tagName: 'TEXTAREA' })).toBe(true);
    expect(isTypingTarget({ tagName: 'SELECT' })).toBe(true);
    expect(isTypingTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    expect(isTypingTarget({ tagName: 'DIV', closest: (sel) => sel === '.xterm' })).toBe(true);
    expect(isTypingTarget({ tagName: 'DIV', closest: () => null })).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });

  it('applies view, display, fit and tool shortcuts to the 3D store', async () => {
    served.set('models/cube.glb', { bytes: new Uint8Array(cubeGLB()) });
    expect(await openModel('models/cube.glb')).toBe(true);
    mset({ view: 'persp', grid: true, axes: true, wireframe: false, textures: true, fit: 0, tool: 'select' });

    expect(handleModelKey(key('1'))).toEqual({ kind: 'view', view: 'front' });
    expect(mget().view).toBe('front');
    expect(handleModelKey(key('2'))).toEqual({ kind: 'view', view: 'right' });
    expect(mget().view).toBe('right');
    expect(handleModelKey(key('3'))).toEqual({ kind: 'view', view: 'back' });
    expect(mget().view).toBe('back');
    expect(handleModelKey(key('4'))).toEqual({ kind: 'view', view: 'left' });
    expect(mget().view).toBe('left');

    handleModelKey(key('g'));
    expect(mget().grid).toBe(false);
    handleModelKey(key('g'));
    expect(mget().grid).toBe(true);
    handleModelKey(key('a'));
    expect(mget().axes).toBe(false);
    handleModelKey(key('z'));
    expect(mget().wireframe).toBe(true);
    handleModelKey(key('t'));
    expect(mget().textures).toBe(false);
    handleModelKey(key('f'));
    expect(mget().fit).toBe(1);

    handleModelKey(key('w'));
    expect(mget().tool).toBe('move');
    handleModelKey(key('e'));
    expect(mget().tool).toBe('rotate');
    handleModelKey(key('r'));
    expect(mget().tool).toBe('scale');
    handleModelKey(key('q'));
    expect(mget().tool).toBe('select');
  });

  it('duplicates, deletes, deselects, plays and steps through the handler', async () => {
    served.set('models/cube.glb', { bytes: new Uint8Array(cubeGLB()) });
    expect(await openModel('models/cube.glb')).toBe(true);
    const nodes0 = mget().doc.nodes.length;
    mset({ sel: [0], tool: 'move' });

    expect(handleModelKey(key('d'))).toEqual({ kind: 'duplicate' });
    expect(mget().doc.nodes.length).toBe(nodes0 + 1);
    expect(mget().sel).toEqual([nodes0]);
    expect(handleModelKey(key('d', { metaKey: true }))).toEqual({ kind: 'duplicate' });
    expect(mget().doc.nodes.length).toBe(nodes0 + 2);

    expect(handleModelKey(key('Delete'))).toEqual({ kind: 'delete' });
    expect(mget().doc.nodes.length).toBe(nodes0 + 1);

    mset({ sel: [0], tool: 'rotate' });
    expect(handleModelKey(key('Escape'))).toEqual({ kind: 'escape' });
    expect(mget().sel).toEqual([]);
    expect(mget().tool).toBe('select');

    mset({
      anim: { clips: [{ id: 'spin', name: 'Spin', length: 4, fps: 12, loop: true, tracks: [] }] },
      clipId: 'spin', frame: 0, playing: false,
    });
    expect(handleModelKey(key('Enter'))).toEqual({ kind: 'playPause' });
    expect(mget().playing).toBe(true);
    expect(handleModelKey(key('Enter'))).toEqual({ kind: 'playPause' });
    expect(mget().playing).toBe(false);

    expect(handleModelKey(key('.'))).toEqual({ kind: 'frame', delta: 1 });
    expect(mget().frame).toBe(1);
    expect(handleModelKey(key('ArrowRight'))).toEqual({ kind: 'frame', delta: 1 });
    expect(mget().frame).toBe(2);
    expect(handleModelKey(key(','))).toEqual({ kind: 'frame', delta: -1 });
    expect(mget().frame).toBe(1);
    expect(handleModelKey(key('ArrowLeft'))).toEqual({ kind: 'frame', delta: -1 });
    expect(mget().frame).toBe(0);
  });

  it('leaves state untouched for typing, dialog, modifier and global keys, and when readOnly is set', async () => {
    served.set('models/cube.glb', { bytes: new Uint8Array(cubeGLB()) });
    expect(await openModel('models/cube.glb')).toBe(true);
    const nodes0 = mget().doc.nodes.length;
    mset({ view: 'persp', grid: true, axes: true, wireframe: false, textures: true, tool: 'move', sel: [0], frame: 0, playing: false });

    for (const ev of [
      key('1', { typing: true }), key('g', { typing: true }), key('w', { dialogOpen: true }),
      key('Delete', { dialogOpen: true }), key('d', { metaKey: true, typing: true }), key('Enter', { dialogOpen: true }),
      key('1', { altKey: true }), key('d', { metaKey: true, altKey: true }),
      key('z', { metaKey: true }), key('z', { metaKey: true, shiftKey: true }), key('s', { metaKey: true }),
      key('j', { metaKey: true }), key('k', { metaKey: true }), key('g', { metaKey: true }), key('1', { metaKey: true }), key('2', { metaKey: true }), key('b', { metaKey: true }),
      key('c', { metaKey: true }), key('x', { metaKey: true }), key('v', { metaKey: true }), key('a', { metaKey: true }),
      key('Tab'), key('?'),
    ]) expect(handleModelKey(ev)).toBeNull();

    expect(mget()).toMatchObject({ view: 'persp', grid: true, axes: true, wireframe: false, textures: true, tool: 'move', sel: [0], frame: 0, playing: false });
    expect(mget().doc.nodes.length).toBe(nodes0);

    mset({ format: 'scene3d', view: 'persp', grid: true, tool: 'select', sel: [0] });
    expect(handleModelKey(key('2', { readOnly: true }))).toEqual({ kind: 'view', view: 'right' });
    expect(mget().view).toBe('right');
    expect(handleModelKey(key('g', { readOnly: true }))).toEqual({ kind: 'toggle', prop: 'grid' });
    expect(mget().grid).toBe(false);
    expect(handleModelKey(key('w', { readOnly: true }))).toBeNull();
    expect(handleModelKey(key('Delete', { readOnly: true }))).toBeNull();
    expect(handleModelKey(key('d', { metaKey: true, readOnly: true }))).toBeNull();
    expect(mget()).toMatchObject({ tool: 'select', sel: [0] });
  });
});

describe('3D rig authoring actions', () => {
  const openCube = async () => {
    served.set('models/cube.glb', { bytes: new Uint8Array(cubeGLB()) });
    expect(await openModel('models/cube.glb')).toBe(true);
  };

  it('creates a joint hierarchy with parents and roles, renames, rejects invalid parenting inline and deletes joints undoably', async () => {
    await openCube();
    expect(mget().rig).toBeNull();
    expect(rigAddJoint({ id: 'root', name: 'Root', role: 'root' })).toBe('root');
    expect(mget().rigError).toBeNull();
    expect(rigAddJoint({ id: 'hips', name: 'Hips', parent: 'root', role: 'hips' })).toBe('hips');
    expect(rigAddJoint({ id: 'upperarm_l', parent: 'hips', role: 'arm_l' })).toBe('upperarm_l');
    expect(rigAddJoint({ id: 'forearm_l', parent: 'upperarm_l' })).toBe('forearm_l');
    expect(rigAssignRole('arm_l', 'forearm_l')).toBe(true);
    expect(rigAddJoint({ id: 'ghost', parent: 'nope' })).toBeNull();
    expect(mget().rigError).toMatch(/unknown parent joint/i);

    let s = mget();
    expect(s.rig.skeleton.joints.map((j) => j.id)).toEqual(['root', 'hips', 'upperarm_l', 'forearm_l']);
    expect(s.rig.skeleton.roles).toEqual({ root: 'root', hips: 'hips', arm_l: ['upperarm_l', 'forearm_l'] });
    expect(s.selJoint).toBe('forearm_l');
    expect(buildJointTree(s.rig).map((r) => [r.id, r.depth])).toEqual([['root', 0], ['hips', 1], ['upperarm_l', 2], ['forearm_l', 3]]);
    expect(jointRoleMap(s.rig)).toEqual({ root: ['root'], hips: ['hips'], upperarm_l: ['arm_l'], forearm_l: ['arm_l'] });

    expect(rigUpdateJoint('root', { parent: 'forearm_l' })).toBe(false);
    expect(mget().rigError).toMatch(/cycle/i);
    expect(mget().rig.skeleton.joints[0].parent).toBeNull();
    expect(mget().past.length).toBe(5);
    expect(rigRenameJoint('hips', 'Pelvis')).toBe(true);
    expect(mget().rigError).toBeNull();
    expect(mget().rig.skeleton.joints.find((j) => j.id === 'hips').name).toBe('Pelvis');
    expect(rigRenameJoint('hips', '  ')).toBe(false);
    expect(mget().rigError).toMatch(/name cannot be empty/i);

    const beforeDelete = mget().past.length;
    expect(rigDeleteJoint('root')).toBe(false);
    expect(mget().rigError).toMatch(/child joints/i);
    expect(rigDeleteJoint('forearm_l')).toBe(true);
    expect(mget().rig.skeleton.joints.map((j) => j.id)).toEqual(['root', 'hips', 'upperarm_l']);
    expect(mget().rig.skeleton.roles.arm_l).toEqual(['upperarm_l']);
    expect(mget().past.length).toBe(beforeDelete + 1);
    expect(rigRemoveRole('arm_l', 'upperarm_l')).toBe(true);
    expect(mget().rig.skeleton.roles.arm_l).toBeUndefined();

    modelUndo();
    expect(mget().rig.skeleton.roles.arm_l).toEqual(['upperarm_l']);
    modelUndo();
    expect(mget().rig.skeleton.joints.map((j) => j.id)).toContain('forearm_l');
    modelRedo();
    expect(mget().rig.skeleton.joints.map((j) => j.id)).not.toContain('forearm_l');
    await saveModel();
  });

  it('binds a mesh node, reports invalid skin targets inline, and undoes the binding', async () => {
    await openCube();
    expect(rigBindMesh(0)).toBe(false);
    expect(mget().rigError).toMatch(/at least one joint/i);
    expect(rigAddJoint({ id: 'root', role: 'root' })).toBe('root');
    expect(rigAddJoint({ id: 'tip', parent: 'root' })).toBe('tip');
    expect(rigBindMesh(0, { joint: 'missing' })).toBe(false);
    expect(mget().rigError).toMatch(/unknown joint "missing"/i);
    expect(mget().doc.skins || []).toHaveLength(0);
    expect(mget().past.length).toBe(2);

    expect(rigBindMesh(0)).toBe(true);
    let s = mget();
    expect(s.rigError).toBeNull();
    expect(s.doc.skins).toHaveLength(1);
    expect(s.doc.skins[0].joints).toHaveLength(2);
    expect(s.model.primitives[0].skinned).toBe(true);
    expect(s.posed).not.toBeNull();
    expect(s.past.length).toBe(3);
    expect(rigBindMesh(99)).toBe(false);
    expect(mget().rigError).toMatch(/node 99 does not exist/i);

    modelUndo();
    s = mget();
    expect(s.doc.skins || []).toHaveLength(0);
    expect(s.model.primitives[0].skinned).toBe(false);
    expect(s.rig.skeleton.joints).toHaveLength(2);
    modelRedo();
    expect(mget().model.primitives[0].skinned).toBe(true);
    expect(rigDeleteJoint('tip')).toBe(false);
    expect(mget().rigError).toMatch(/mesh skin/i);
    expect(rigUnbindMesh(0)).toBe(true);
    expect(mget().rigError).toBeNull();
    expect(mget().model.primitives[0].skinned).toBe(false);
    expect(mget().doc.skins || []).toHaveLength(0);
    expect(rigDeleteJoint('tip')).toBe(true);
    expect(mget().rig.skeleton.joints.map((j) => j.id)).toEqual(['root']);
    modelUndo();
    expect(mget().rig.skeleton.joints).toHaveLength(2);
    expect(mget().model.primitives[0].skinned).toBe(false);
    modelUndo();
    expect(mget().model.primitives[0].skinned).toBe(true);
    await saveModel();
  });

  it('auto-rigs from mesh bounds, edits IK and constraints with inline validation, and saves a reloadable rig sidecar', async () => {
    await openCube();
    const bounds = mget().model.bounds;
    const landmarks = autoRigLandmarks(bounds);
    expect(landmarks.hips[1]).toBeCloseTo(bounds.min[1] + (bounds.max[1] - bounds.min[1]) * 0.5, 6);
    expect(rigAutoRig()).toBe(true);
    let s = mget();
    expect(s.rigError).toBeNull();
    const ids = s.rig.skeleton.joints.map((j) => j.id);
    expect(ids).toEqual(expect.arrayContaining([
      'root', 'hips', 'spine', 'neck', 'head',
      'upperarm_l', 'forearm_l', 'hand_l', 'upperarm_r', 'forearm_r', 'hand_r',
      'thigh_l', 'shin_l', 'foot_l', 'thigh_r', 'shin_r', 'foot_r', 'foot_ctrl_l', 'foot_ctrl_r',
    ]));
    expect(s.rig.skeleton.roles.root).toBe('root');
    expect(s.rig.skeleton.roles.arm_l).toEqual(['upperarm_l', 'forearm_l', 'hand_l']);
    expect(s.rig.skeleton.roles.leg_r).toEqual(['thigh_r', 'shin_r', 'foot_r']);
    expect(s.rig.ik.map((x) => x.id)).toEqual(['leg_l', 'leg_r']);
    expect(s.rig.ik[0].target).toBe('foot_ctrl_l');
    expect(s.doc.skins).toHaveLength(1);
    expect(s.model.primitives[0].skinned).toBe(true);
    expect(s.posed).not.toBeNull();
    expect(s.past.length).toBe(1);
    const rigAfterAuto = JSON.stringify(s.rig);
    expect(rigAutoRig()).toBe(false);
    expect(mget().rigError).toMatch(/already exists/i);
    expect(JSON.stringify(mget().rig)).toBe(rigAfterAuto);
    expect(mget().past.length).toBe(1);

    expect(rigAddIK({ id: 'arm_ik_l', joints: 'upperarm_l, forearm_l', target: 'hand_l', tip: 'hand_l', bend: '[0,0,1]', mix: '0.5' })).toBe('arm_ik_l');
    s = mget();
    expect(s.rig.ik.find((x) => x.id === 'arm_ik_l')).toEqual({ id: 'arm_ik_l', joints: ['upperarm_l', 'forearm_l'], target: 'hand_l', tip: 'hand_l', bend: [0, 0, 1], mix: 0.5 });
    expect(rigAddIK({ id: 'bad_ik', joints: 'forearm_l, upperarm_l', target: [0, 0, 0] })).toBeNull();
    expect(mget().rigError).toMatch(/ordered root to tip/i);
    expect(rigAddIK({ id: 'bad_target', joints: 'upperarm_l, forearm_l', target: 'missing_target' })).toBeNull();
    expect(mget().rigError).toMatch(/unknown target joint "missing_target"/i);
    expect(rigUpdateIK('arm_ik_l', { id: 'arm_ik_l', joints: 'upperarm_l, forearm_l', target: [0.5, 1.5, 0.5], bend: 'hand_l', mix: '' })).toBe('arm_ik_l');
    s = mget();
    expect(s.rig.ik.find((x) => x.id === 'arm_ik_l').target).toEqual([0.5, 1.5, 0.5]);
    expect(s.rig.ik.find((x) => x.id === 'arm_ik_l').bend).toBe('hand_l');
    expect(s.rig.ik.find((x) => x.id === 'arm_ik_l').mix).toBeUndefined();
    expect(rigDeleteIK('arm_ik_l')).toBe(true);
    expect(mget().rig.ik.some((x) => x.id === 'arm_ik_l')).toBe(false);
    modelUndo();
    expect(mget().rig.ik.find((x) => x.id === 'arm_ik_l').bend).toBe('hand_l');

    expect(rigAddConstraint({ type: 'limit', joint: 'shin_l', channel: 'rx', min: '-30', max: '30' })).toBe(true);
    expect(rigAddConstraint({ type: 'aim', joint: 'head', target: 'hand_l', offset: '15' })).toBe(true);
    expect(rigAddConstraint({ type: 'copy', joint: 'hand_r', target: 'hand_l', rotation: true, position: false, offset: '[0, 0, 90]' })).toBe(true);
    expect(rigAddConstraint({ type: 'transform', joint: 'shin_r', source: 'shin_l', from: 'rx', to: 'rz', factor: '0.5', offset: '5' })).toBe(true);
    s = mget();
    expect(s.rig.constraints).toHaveLength(4);
    expect(s.rig.constraints[0]).toEqual({ type: 'limit', joint: 'shin_l', channel: 'rx', min: -30, max: 30 });
    expect(s.rig.constraints[1]).toEqual({ type: 'aim', joint: 'head', target: 'hand_l', offset: 15 });
    expect(s.rig.constraints[2]).toEqual({ type: 'copy', joint: 'hand_r', target: 'hand_l', rotation: true, position: false, offset: [0, 0, 90] });
    expect(s.rig.constraints[3]).toEqual({ type: 'transform', joint: 'shin_r', source: 'shin_l', from: 'rx', to: 'rz', factor: 0.5, offset: 5 });

    const consBefore = JSON.stringify(mget().rig.constraints);
    const pastBefore = mget().past.length;
    expect(rigAddConstraint({ type: 'limit', joint: 'shin_l', channel: 'rx', min: '60', max: '-60' })).toBe(false);
    expect(mget().rigError).toMatch(/min <= max/i);
    expect(JSON.stringify(mget().rig.constraints)).toBe(consBefore);
    expect(mget().past.length).toBe(pastBefore);
    expect(rigAddConstraint({ type: 'copy', joint: 'hand_r', target: 'missing', rotation: true, position: false })).toBe(false);
    expect(mget().rigError).toMatch(/unknown target joint/i);

    expect(rigUpdateConstraint(0, { type: 'limit', joint: 'shin_l', channel: 'rx', min: '-10', max: '10' })).toBe(true);
    expect(mget().rig.constraints[0]).toEqual({ type: 'limit', joint: 'shin_l', channel: 'rx', min: -10, max: 10 });
    expect(mget().rig.constraints).toHaveLength(4);
    expect(rigDeleteConstraint(1)).toBe(true);
    expect(mget().rig.constraints.map((c) => c.type)).toEqual(['limit', 'copy', 'transform']);
    modelUndo();
    expect(mget().rig.constraints.map((c) => c.type)).toEqual(['limit', 'aim', 'copy', 'transform']);

    await saveModel();
    s = mget();
    expect(s.saveState).toBe('saved');
    const rigWrite = writes.find((w) => w.path === 'models/cube.rig3d.json');
    expect(rigWrite).toBeTruthy();
    expect(writes.some((w) => w.path === 'models/cube.glb')).toBe(true);
    const savedRig = JSON.parse(rigWrite.content);
    expect(savedRig.skeleton.roles.arm_l).toEqual(['upperarm_l', 'forearm_l', 'hand_l']);
    expect(savedRig.constraints.map((c) => c.type)).toEqual(['limit', 'aim', 'copy', 'transform']);

    expect(await openModel('models/cube.glb')).toBe(true);
    s = mget();
    expect(s.rigError).toBeNull();
    expect(s.rigPath).toBe('models/cube.rig3d.json');
    expect(s.rig.skeleton.joints.map((j) => j.id)).toEqual(ids);
    expect(s.rig.skeleton.roles).toEqual(savedRig.skeleton.roles);
    expect(s.rig.ik).toEqual(savedRig.ik);
    expect(s.rig.constraints).toEqual(savedRig.constraints);
    const nonControl = savedRig.skeleton.joints.filter((j) => !j.control).length;
    expect(s.doc.skins).toHaveLength(1);
    expect(s.doc.skins[0].joints).toHaveLength(nonControl);
    expect(s.model.primitives[0].skinned).toBe(true);
    expect(s.posed).not.toBeNull();
  });

  it('projects joints to screen pixels, picks the nearest joint and marks the selected joint in the overlay', () => {
    const model = loadMesh(new Uint8Array(skinnedGLB()));
    const rig = barRig();
    const pose = evaluatePose(prepareRig3d(model, rig), {});
    const world = jointWorldPositions(rig, pose);
    expect(world.get('base')).toEqual([0, 0, 0]);
    expect(world.get('tip')).toEqual([0, 1, 0]);
    const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
    camera.position.set(0, 0.5, 5);
    camera.lookAt(0, 0.5, 0);
    camera.updateMatrixWorld();
    const screen = jointScreenPositions(rig, pose, camera, 400, 400);
    const basePt = screen.find((p) => p.id === 'base');
    const tipPt = screen.find((p) => p.id === 'tip');
    expect(basePt.x).toBeCloseTo(200, 1);
    expect(tipPt.x).toBeCloseTo(200, 1);
    expect(tipPt.y).toBeLessThan(basePt.y);
    expect(pickJointAt(rig, pose, camera, 400, 400, tipPt.x, tipPt.y)).toBe('tip');
    expect(pickJointAt(rig, pose, camera, 400, 400, basePt.x, basePt.y)).toBe('base');
    expect(pickJointAt(rig, pose, camera, 400, 400, 5, 5)).toBeNull();
    const group = createBoneOverlayObject(rig, pose, { selectedJoint: 'tip' });
    const mark = group.getObjectByName('selected-joint');
    expect(mark).toBeTruthy();
    expect(Array.from(mark.geometry.attributes.position.array)).toEqual([0, 1, 0]);
    expect(createBoneOverlayObject(rig, pose, { selectedJoint: null }).getObjectByName('selected-joint')).toBeUndefined();
  });
});

describe('3D scene composer: edit, save, reload, undo and live composition', () => {
  const editScene = (extra = {}) => ({
    format: 'cosprite/scene3d@1',
    units: 'm',
    instances: [
      { id: 'a', name: 'Cube A', model: 'models/cube.glb', transform: { p: [0, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] }, visible: true },
    ],
    collision: [],
    lods: [],
    meta: { name: 'Edit scene' },
    ...extra,
  });

  const seedScene = (scenePath = 'scenes/demo.scene3d.json', scene = editScene()) => {
    served.set('scenes/models/cube.glb', { bytes: new Uint8Array(cubeGLB()) });
    served.set('scenes/models/low.glb', { bytes: new Uint8Array(cubeGLB({ openBox: true })) });
    served.set('assets/other.glb', { bytes: new Uint8Array(cubeGLB()) });
    served.set(scenePath, { text: JSON.stringify(scene, null, 2) });
  };

  it('opens a scene, adds and places a model, edits collision and LODs, saves and reloads it', async () => {
    seedScene();
    expect(await openModel('scenes/demo.scene3d.json')).toBe(true);
    expect(mget().scene.summary.ok).toBe(true);
    expect(mget().scene.summary.counts.triangles).toBe(12);

    expect(await sceneAddModel('scenes/models/low.glb')).toBe(true);
    let s = mget();
    expect(s.doc.instances.map((i) => i.id)).toEqual(['a', 'low']);
    expect(s.doc.instances[1]).toEqual({
      id: 'low', model: 'models/low.glb',
      transform: { p: [0, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] }, visible: true,
    });
    expect(s.sel).toEqual([1]);
    expect(s.past.length).toBe(1);
    expect(s.saveState).toBe('dirty');
    expect(s.scene.summary.ok).toBe(true);
    expect(s.scene.summary.counts).toMatchObject({ instances: 2, triangles: 22 });
    expect(s.model.primitives).toHaveLength(2);
    expect(s.model.stats.triangles).toBe(22);

    // Place and rotate the new model: the composed viewport bounds update immediately.
    expect(sceneUpdateInstance(1, { transform: { p: [2, 0, 0], r: [0, Math.SQRT1_2, 0, Math.SQRT1_2] } })).toBe(true);
    s = mget();
    expect(s.doc.instances[1].transform).toEqual({
      p: [2, 0, 0], r: [0, Math.SQRT1_2, 0, Math.SQRT1_2], s: [1, 1, 1],
    });
    expect(s.scene.summary.bounds.min[0]).toBeCloseTo(-0.5, 6);
    expect(s.scene.summary.bounds.max[0]).toBeCloseTo(2.5, 6);
    expect(s.model.bounds.max[0]).toBeCloseTo(2.5, 6);
    expect(s.past.length).toBe(2);

    // Add all three collision shapes; invalid values reach validateScene3d and clear on repair.
    expect(sceneAddCollider('box', 1)).toBe(true);
    expect(sceneUpdateCollider('low_box', { size: [2, 2, 2], center: [0, 1, 0] })).toBe(true);
    expect(sceneAddCollider('sphere', 1)).toBe(true);
    expect(sceneUpdateCollider('low_sphere', { radius: 0.75, center: [0, 1, 0] })).toBe(true);
    expect(sceneAddCollider('convex', 1)).toBe(true);
    expect(sceneUpdateCollider('low_convex', { points: [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]] })).toBe(true);
    s = mget();
    expect(s.doc.collision).toEqual([
      { id: 'low_box', instance: 'low', type: 'box', size: [2, 2, 2], center: [0, 1, 0] },
      { id: 'low_sphere', instance: 'low', type: 'sphere', radius: 0.75, center: [0, 1, 0] },
      { id: 'low_convex', instance: 'low', type: 'convex', points: [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]] },
    ]);
    expect(s.scene.summary.ok).toBe(true);
    expect(sceneUpdateCollider('low_box', { size: [0, 2, 2] })).toBe(true);
    s = mget();
    expect(s.scene.summary.ok).toBe(false);
    expect(s.scene.summary.errors).toEqual([expect.objectContaining({ code: 'bad-collider-size', path: 'collision[0].size' })]);
    expect(sceneUpdateCollider('low_box', { size: [2, 2, 2] })).toBe(true);
    expect(mget().scene.summary.ok).toBe(true);

    // Add two LOD levels with distances and a replaced model, then check live LOD switching.
    expect(sceneAddLod(1)).toBe(true);
    expect(sceneUpdateLod('low_lod', { maxDistance: 8 })).toBe(true);
    expect(sceneAddLod(1)).toBe(true);
    expect(await sceneSetLodModel('low_lod_2', 'scenes/models/cube.glb')).toBe(true);
    s = mget();
    expect(s.doc.lods).toEqual([
      { id: 'low_lod', instance: 'low', model: 'models/low.glb', maxDistance: 8 },
      { id: 'low_lod_2', instance: 'low', model: 'models/cube.glb' },
    ]);
    expect(s.scene.summary.ok).toBe(true);
    expect(s.scene.summary.lodSelections).toEqual([
      { instance: 'low', lod: 'low_lod', model: 'models/low.glb', maxDistance: 8 },
    ]);
    expect(s.scene.summary.instances[1].lodId).toBe('low_lod');
    expect(s.model.stats.triangles).toBe(22);
    setSceneViewDistance(10);
    s = mget();
    expect(s.scene.summary.lodSelections).toEqual([
      { instance: 'low', lod: 'low_lod_2', model: 'models/cube.glb', maxDistance: null },
    ]);
    expect(s.scene.summary.instances[1].lodId).toBe('low_lod_2');
    expect(s.model.stats.triangles).toBe(24);
    expect(sceneUpdateLod('low_lod', { maxDistance: 0 })).toBe(true);
    s = mget();
    expect(s.scene.summary.ok).toBe(false);
    expect(s.scene.summary.errors).toEqual([expect.objectContaining({ code: 'bad-lod-distance', path: 'lods[0].maxDistance' })]);
    expect(sceneUpdateLod('low_lod', { maxDistance: 8 })).toBe(true);
    expect(mget().scene.summary.ok).toBe(true);

    // Save writes the canonical .scene3d.json; reloading from it gives the same scene.
    await saveModel();
    expect(writes.length).toBe(1);
    expect(writes[0].path).toBe('scenes/demo.scene3d.json');
    const saved = JSON.parse(writes[0].content);
    expect(saved.instances.map((i) => i.id)).toEqual(['a', 'low']);
    expect(saved.instances[1]).toMatchObject({
      id: 'low', model: 'models/low.glb',
      transform: { p: [2, 0, 0], r: [0, Math.SQRT1_2, 0, Math.SQRT1_2], s: [1, 1, 1] },
    });
    expect(saved.collision).toHaveLength(3);
    expect(saved.lods).toEqual([
      { id: 'low_lod', instance: 'low', model: 'models/low.glb', maxDistance: 8 },
      { id: 'low_lod_2', instance: 'low', model: 'models/cube.glb' },
    ]);
    expect(mget().savedText).toBe(writes[0].content);
    expect(mget().saveState).toBe('saved');

    mset({ path: null, format: null, doc: null, model: null, scene: null, past: [], future: [], sel: [], savedText: '' });
    expect(await openModel('scenes/demo.scene3d.json')).toBe(true);
    s = mget();
    expect(s.error).toBeNull();
    expect(s.doc.instances.map((i) => i.id)).toEqual(['a', 'low']);
    expect(s.doc.instances[1].transform.p).toEqual([2, 0, 0]);
    expect(s.doc.collision).toHaveLength(3);
    expect(s.doc.lods).toHaveLength(2);
    expect(s.scene.summary.ok).toBe(true);
    expect(s.scene.summary.errors).toEqual([]);
    expect(s.scene.summary.bounds.max[0]).toBeCloseTo(2.5, 6);
    expect(s.model.primitives).toHaveLength(2);
    setSceneViewDistance(10);
    expect(mget().scene.summary.lodSelections[0].lod).toBe('low_lod_2');
    expect(mget().model.stats.triangles).toBe(24);
  });

  it('replaces and hides a model, follows reference rules, and undoes or redoes edits', async () => {
    seedScene('scenes/replace.scene3d.json', editScene({ meta: { name: 'Replace scene' } }));
    expect(await openModel('scenes/replace.scene3d.json')).toBe(true);
    mset({ sel: [0] });

    expect(await sceneReplaceModel('scenes/models/low.glb')).toBe(true);
    let s = mget();
    expect(s.doc.instances[0].model).toBe('models/low.glb');
    expect(s.scene.summary.ok).toBe(true);
    expect(s.scene.summary.instances[0].modelRef).toBe('models/low.glb');
    expect(s.model.stats.triangles).toBe(10);
    expect(s.past.length).toBe(1);

    // A model outside the scene folder violates the reference rule and leaves the scene untouched.
    const beforeReject = JSON.stringify(s.doc);
    const fetchCount = fetchMock.mock.calls.length;
    expect(await sceneReplaceModel('assets/other.glb')).toBe(false);
    s = mget();
    expect(JSON.stringify(s.doc)).toBe(beforeReject);
    expect(s.past.length).toBe(1);
    expect(fetchMock.mock.calls.length).toBe(fetchCount);

    // Hiding updates the live composition; undo restores visibility, then the previous model.
    expect(sceneUpdateInstance(0, { name: 'Low', visible: false })).toBe(true);
    s = mget();
    expect(s.doc.instances[0]).toMatchObject({ name: 'Low', visible: false, model: 'models/low.glb' });
    expect(s.scene.summary.counts).toMatchObject({ instances: 1, visible: 0, hidden: 1, triangles: 0 });
    expect(s.model.primitives).toHaveLength(0);
    expect(s.past.length).toBe(2);

    modelUndo();
    s = mget();
    expect(s.doc.instances[0]).toMatchObject({ model: 'models/low.glb', visible: true });
    expect(s.doc.instances[0].name).toBe('Cube A');
    expect(s.model.stats.triangles).toBe(10);
    expect(s.future.length).toBe(1);

    modelUndo();
    s = mget();
    expect(s.doc.instances[0].model).toBe('models/cube.glb');
    expect(s.model.stats.triangles).toBe(12);
    expect(s.past.length).toBe(0);

    modelRedo();
    s = mget();
    expect(s.doc.instances[0].model).toBe('models/low.glb');
    expect(s.model.stats.triangles).toBe(10);
    expect(s.future.length).toBe(1);

    await saveModel();
    expect(writes.length).toBe(1);
    expect(writes[0].path).toBe('scenes/replace.scene3d.json');
    expect(JSON.parse(writes[0].content).instances[0].model).toBe('models/low.glb');
    expect(mget().saveState).toBe('saved');
  });

  it('transforms selected instances live during a gesture, records one history entry and updates bounds', async () => {
    seedScene('scenes/gesture.scene3d.json');
    expect(await openModel('scenes/gesture.scene3d.json')).toBe(true);
    expect(await sceneAddModel('scenes/models/low.glb')).toBe(true);
    expect(mget().model.primitives).toHaveLength(2);

    beginModelGesture();
    const baseDoc = mget().doc;
    expect(sceneTransformSelection(trsMatrix([1, 0, 0]), { record: false, baseDoc })).toBe(true);
    expect(sceneTransformSelection(trsMatrix([2, 0, 0]), { record: false, baseDoc })).toBe(true);
    let s = mget();
    expect(s.doc.instances[1].transform.p).toEqual([2, 0, 0]);
    expect(s.model.bounds.max[0]).toBeCloseTo(2.5, 6);
    expect(s.past.length).toBe(1);
    endModelGesture(true);
    s = mget();
    expect(s.past.length).toBe(2);

    modelUndo();
    expect(mget().doc.instances[1].transform.p).toEqual([0, 0, 0]);
    expect(mget().model.bounds.max[0]).toBeCloseTo(0.5, 6);
    modelRedo();
    expect(mget().doc.instances[1].transform.p).toEqual([2, 0, 0]);
    expect(mget().model.bounds.max[0]).toBeCloseTo(2.5, 6);

    // A direct transform also composes with rotation and scale.
    expect(sceneTransformSelection(trsMatrix([0, 3, 0], [0, 0, 0, 1], [2, 2, 2]))).toBe(true);
    s = mget();
    expect(s.doc.instances[1].transform).toEqual({ p: [4, 3, 0], r: [0, 0, 0, 1], s: [2, 2, 2] });
    expect(s.scene.summary.ok).toBe(true);
    expect(s.model.bounds.max[1]).toBeCloseTo(5, 6);

    // External reload of the scene text is undoable.
    const savedBefore = JSON.stringify(s.doc);
    const external = editScene({ instances: [s.doc.instances[0], { ...s.doc.instances[1], name: 'Changed outside' }] });
    served.set('scenes/gesture.scene3d.json', { text: JSON.stringify(external) });
    expect(await onModelFs('scenes/gesture.scene3d.json')).toBe(true);
    s = mget();
    expect(s.doc.instances[1].name).toBe('Changed outside');
    expect(s.past.length).toBeGreaterThan(2);
    modelUndo();
    expect(JSON.stringify(mget().doc)).toBe(savedBefore);
  });

  it('edits selected scene instances through viewport shortcuts', async () => {
    const key = (k, extra = {}) => ({ key: k, ...extra });
    seedScene('scenes/keys.scene3d.json');
    expect(await openModel('scenes/keys.scene3d.json')).toBe(true);
    mset({ sel: [0], tool: 'select' });

    expect(handleModelKey(key('w'))).toEqual({ kind: 'tool', tool: 'move' });
    expect(mget().tool).toBe('move');

    expect(handleModelKey(key('d'))).toEqual({ kind: 'duplicate' });
    expect(mget().doc.instances).toHaveLength(2);
    expect(mget().sel).toEqual([1]);

    expect(handleModelKey(key('d', { metaKey: true }))).toEqual({ kind: 'duplicate' });
    expect(mget().doc.instances).toHaveLength(3);

    expect(handleModelKey(key('Delete'))).toEqual({ kind: 'delete' });
    expect(mget().doc.instances).toHaveLength(2);
    expect(mget().sel).toEqual([]);

    expect(handleModelKey(key('Escape'))).toEqual({ kind: 'escape' });
    expect(mget().tool).toBe('select');
  });
});
