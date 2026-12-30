import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { loadMesh } from '../shared/mesh/model.js';
import { cubeDoc, cubeGLB } from './helpers/mesh-fixtures.js';
import {
  skinnedGLB, skinnedDoc, barRig, anim3d, cleanSpinClip, brokenSpinClip, bendClip,
} from './helpers/rig3d-fixtures.js';
import {
  createRig3d, parseRig3d, stringifyRig3d, validateRig3d, describeRig3d, validateFaceRole,
} from '../shared/rig3d/model.js';
import {
  createAnim3d, parseAnim3d, stringifyAnim3d, validateAnim3d, sampleClip, clipFrame, findClip, faceRoleTarget,
} from '../shared/rig3d/clips.js';
import { MOTIONS, STYLES, makeMotion, applyStyle } from '../shared/rig3d/motion.js';
import { validateMesh } from '../shared/mesh/validate.js';
import { parseGLB, readAccessor } from '../shared/mesh/gltf.js';
import { prepareRig3d, evaluatePose, evaluateFrame } from '../shared/rig3d/evaluate.js';
import { analyzeRig3d } from '../shared/rig3d/analyze.js';
import { exportAnimatedGlb, selectExportClips } from '../shared/rig3d/export.js';
import { applyOps } from '../shared/rig3d/api.js';
import { quatRotate, eulerDegFromQuat, quatAngleDeg } from '../shared/rig3d/math.js';
import { renderFourView } from '../shared/mesh/render.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, '..', 'bin', 'rig3d.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rig3d-test-'));
const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
const modelOf = () => loadMesh(skinnedGLB());
const near = (v, d = 6) => Number(Number(v).toFixed(d));

function rigState() {
  const { json, bin } = skinnedDoc();
  return { doc: json, bin: null, buffers: [bin], rig: barRig(), anim: anim3d([]), gltfName: 'body.glb' };
}
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** A three-joint chain (three unit segments) plus a look control, independent of the skinned bar. */
function chainRig({ ik = [], constraints = [] } = {}) {
  return {
    format: 'cosprite/rig3d@1',
    gltf: 'body.glb',
    skeleton: {
      joints: [
        { id: 'root', node: 0, parent: null, bind: { t: [0, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] }, length: 1 },
        { id: 'mid', node: 1, parent: 'root', bind: { t: [0, 1, 0], r: [0, 0, 0, 1], s: [1, 1, 1] }, length: 1 },
        { id: 'tip', node: 2, parent: 'mid', bind: { t: [0, 1, 0], r: [0, 0, 0, 1], s: [1, 1, 1] }, length: 1 },
        { id: 'look', node: 3, parent: null, bind: { t: [1, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1] }, length: 1 },
      ],
      roles: { root: 'root' },
    },
    ik,
    constraints,
    controls: [],
    meta: {},
  };
}
const BIPED_LANDMARKS = {
  hips: [0, 0.6, 0], chest: [0, 0.8, 0], neck: [0, 0.9, 0], head: [0, 1.0, 0],
  shoulder_l: [0.5, 0.8, 0], elbow_l: [0.6, 0.6, 0], wrist_l: [0.6, 0.4, 0],
  shoulder_r: [-0.5, 0.8, 0], elbow_r: [-0.6, 0.6, 0], wrist_r: [-0.6, 0.4, 0],
  hip_l: [0.2, 0.5, 0], knee_l: [0.2, 0.25, 0.1], ankle_l: [0.2, 0, 0], toe_l: [0.2, 0, 0.1],
  hip_r: [-0.2, 0.5, 0], knee_r: [-0.2, 0.25, 0.1], ankle_r: [-0.2, 0, 0], toe_r: [-0.2, 0, 0.1],
};

/** A cube-based auto-rigged biped with joints, roles and leg IK, and no face roles or parameters. */
function bipedState() {
  const { json, bin } = cubeDoc();
  const s = { doc: json, bin, buffers: [new Uint8Array(bin)], rig: null, anim: anim3d([]), gltfName: 'cube.glb' };
  return applyOps(s, [{ op: 'autoRig', landmarks: BIPED_LANDMARKS }]).state;
}

/** The biped plus shape- and parameter-driven face roles for blink, talk, brows and head turn. */
function faceRigState() {
  return applyOps(bipedState(), [
    { op: 'addShape', node: 'Cube', name: 'blink', move: [[0, 0, 0.1, 0]] },
    { op: 'addShape', node: 'Cube', name: 'mouth', move: [[1, 0, 0.1, 0]] },
    { op: 'addShape', node: 'Cube', name: 'brows', move: [[2, 0, 0.05, 0]] },
    { op: 'addParam', id: 'blink', min: 0, max: 1, default: 0, drive: [{ target: 'shape:Cube.blink', map: [[0, 0], [1, 1]] }] },
    { op: 'addParam', id: 'brows', min: -1, max: 1, default: 0 },
    { op: 'addParam', id: 'head_turn', min: -1, max: 1, default: 0 },
    { op: 'setRoles', roles: { face: {
      blink: { target: 'param:blink', open: 0, closed: 1, half: 0.5 },
      mouth: { target: 'shape:Cube.mouth', visemes: { rest: 0, A: 1, E: 0.6, O: 0.8, U: 0.4, MBP: 0, FV: 0.3, L: 0.5, WQ: 0.5, etc: 0.5 } },
      brows: 'param:brows',
      turn: 'param:head_turn',
    } } },
  ]).state;
}

let ffmpegAvailable = true;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { ffmpegAvailable = false; }

/** Minimal GIF89a block reader: canvas size, frame count, delays and whether any frame is transparent. */
function readGif(buf) {
  expect(buf.subarray(0, 6).toString('ascii')).toBe('GIF89a');
  const width = buf.readUInt16LE(6), height = buf.readUInt16LE(8);
  const packed = buf[10];
  let p = 13;
  if (packed & 0x80) p += 3 * (1 << ((packed & 7) + 1));
  const skipBlocks = () => { for (;;) { const n = buf[p++]; if (n === 0) break; p += n; } };
  const delays = [];
  let frames = 0, transparent = false;
  while (p < buf.length) {
    const marker = buf[p++];
    if (marker === 0x3b) break;
    if (marker === 0x21) {
      const label = buf[p++];
      if (label === 0xf9) {
        const size = buf[p++];
        if (buf[p] & 1) transparent = true;
        delays.push(buf.readUInt16LE(p + 1) * 10);
        p += size;
        skipBlocks();
      } else skipBlocks();
    } else if (marker === 0x2c) {
      frames++;
      const imgPacked = buf[p + 8];
      p += 9;
      if (imgPacked & 0x80) p += 3 * (1 << ((imgPacked & 7) + 1));
      p += 1;
      skipBlocks();
    } else throw new Error('unexpected GIF block 0x' + marker.toString(16));
  }
  return { width, height, frames, delays, transparent };
}

function validateAnimatedGlb(json, bin, expectedJoints) {
  expect(json.asset.version).toBe('2.0');
  expect(json.buffers).toHaveLength(1);
  expect(json.buffers[0].byteLength).toBeLessThanOrEqual(bin.byteLength);
  expect(bin.byteLength - json.buffers[0].byteLength).toBeLessThan(4);
  for (const bv of json.bufferViews) {
    expect(bv.buffer).toBe(0);
    expect((bv.byteOffset || 0) + bv.byteLength).toBeLessThanOrEqual(json.buffers[0].byteLength);
  }
  const buffers = [bin];
  for (const animation of json.animations) {
    expect(typeof animation.name).toBe('string');
    expect(animation.channels).toHaveLength(expectedJoints * 3);
    const seen = new Set();
    for (const chan of animation.channels) {
      expect(Number.isInteger(chan.sampler)).toBe(true);
      expect(chan.sampler).toBeGreaterThanOrEqual(0);
      expect(chan.sampler).toBeLessThan(animation.samplers.length);
      expect(Number.isInteger(chan.target.node)).toBe(true);
      expect(chan.target.node).toBeGreaterThanOrEqual(0);
      expect(chan.target.node).toBeLessThan(json.nodes.length);
      expect(['translation', 'rotation', 'scale']).toContain(chan.target.path);
      const targetKey = chan.target.node + ':' + chan.target.path;
      expect(seen.has(targetKey)).toBe(false);
      seen.add(targetKey);
      const sampler = animation.samplers[chan.sampler];
      expect(['LINEAR', 'STEP', 'CUBICSPLINE']).toContain(sampler.interpolation || 'LINEAR');
      const inputAcc = json.accessors[sampler.input];
      expect(inputAcc).toMatchObject({ type: 'SCALAR', componentType: 5126 });
      expect(Array.isArray(inputAcc.min)).toBe(true);
      expect(Array.isArray(inputAcc.max)).toBe(true);
      const times = readAccessor(json, sampler.input, buffers);
      expect(times.length).toBeGreaterThanOrEqual(2);
      expect(times[0]).toBeCloseTo(inputAcc.min[0], 6);
      expect(times[times.length - 1]).toBeCloseTo(inputAcc.max[0], 6);
      for (let i = 1; i < times.length; i++) expect(times[i]).toBeGreaterThan(times[i - 1]);
      const comps = chan.target.path === 'rotation' ? 4 : 3;
      const outAcc = json.accessors[sampler.output];
      expect(outAcc).toMatchObject({ componentType: 5126, type: comps === 4 ? 'VEC4' : 'VEC3', count: times.length });
      const values = readAccessor(json, sampler.output, buffers);
      expect(values.length).toBe(times.length * comps);
      expect(Array.from(values).every(Number.isFinite)).toBe(true);
      if (comps === 4) {
        for (let i = 0; i < values.length; i += 4) {
          expect(Math.hypot(values[i], values[i + 1], values[i + 2], values[i + 3])).toBeCloseTo(1, 5);
        }
      }
    }
  }
}

function animationChannel(json, bin, animation, node, path) {
  const chan = animation.channels.find((c) => c.target.node === node && c.target.path === path);
  if (!chan) throw new Error(`missing channel for node ${node} ${path}`);
  const sampler = animation.samplers[chan.sampler];
  return {
    times: readAccessor(json, sampler.input, [bin]),
    values: readAccessor(json, sampler.output, [bin]),
    sampler,
  };
}

function writeProject(dir, opts = {}) {
  const glb = path.join(dir, 'body.glb');
  const rig = path.join(dir, 'body.rig3d.json');
  const anim = path.join(dir, 'body.anim3d.json');
  fs.writeFileSync(glb, skinnedGLB(opts));
  fs.writeFileSync(rig, JSON.stringify(barRig(), null, 2));
  fs.writeFileSync(anim, JSON.stringify(anim3d([bendClip(), cleanSpinClip(), brokenSpinClip()]), null, 2));
  return { glb, rig, anim };
}

describe('rig3d sidecar format', () => {
  it('creates, stringifies and parses a rig3d document with ordered keys', () => {
    const rig = barRig();
    const text = stringifyRig3d(rig);
    expect(text.indexOf('"format"')).toBeLessThan(text.indexOf('"skeleton"'));
    expect(text.indexOf('"skeleton"')).toBeLessThan(text.indexOf('"roles"'));
    const parsed = parseRig3d(text);
    expect(parsed).toEqual(rig);
    const fresh = createRig3d({ gltf: 'body.glb' });
    expect(fresh.format).toBe('cosprite/rig3d@1');
    expect(fresh.gltf).toBe('body.glb');
    expect(fresh.skeleton.joints).toEqual([]);
    expect(validateRig3d(fresh, { model: { nodes: [] } }).ok).toBe(true);
  });

  it('rejects wrong format, duplicate joints, unknown parents, cycles and bad roles', () => {
    expect(() => parseRig3d('{"format":"cosprite/rig@1"}')).toThrow(/format/);
    const dup = barRig();
    dup.skeleton.joints.push({ ...dup.skeleton.joints[0] });
    expect(validateRig3d(dup, { model: { nodes: [{}, {}, {}] } }).errors.map((e) => e.code)).toContain('duplicate-joint');
    const missingParent = barRig();
    missingParent.skeleton.joints[1].parent = 'ghost';
    const r1 = validateRig3d(missingParent, { model: { nodes: [{}, {}, {}] } });
    expect(r1.errors.map((e) => e.code)).toContain('parent-unknown');
    const cycle = barRig();
    cycle.skeleton.joints[0].parent = 'tip';
    const r2 = validateRig3d(cycle, { model: { nodes: [{}, {}, {}] } });
    expect(r2.errors.map((e) => e.code)).toContain('joint-cycle');
    const role = barRig();
    role.skeleton.roles.head = 'nope';
    const r3 = validateRig3d(role, { model: { nodes: [{}, {}, {}] } });
    expect(r3.errors.map((e) => e.code)).toContain('role-unknown');
  });

  it('validates the joint node index against the glTF nodes', () => {
    const rig = barRig();
    rig.skeleton.joints[1].node = 9;
    const r = validateRig3d(rig, { model: { nodes: [{}, {}, {}] } });
    expect(r.errors.map((e) => e.code)).toContain('joint-node-missing');
  });

  it('describes a rig with joint depths and a stable hash', () => {
    const a = describeRig3d(barRig());
    const b = describeRig3d(barRig());
    expect(a.joints).toEqual([
      expect.objectContaining({ id: 'base', name: 'Base', parent: null, node: 1, depth: 0, length: 1 }),
      expect.objectContaining({ id: 'tip', name: 'Tip', parent: 'base', node: 2, depth: 1, length: 1 }),
    ]);
    expect(a.joints[1].bind).toEqual({ t: [0, 1, 0], r: [0, 0, 0, 1], s: [1, 1, 1] });
    expect(a.hash).toBe(b.hash);
    expect(a.hash).toMatch(/^[0-9a-f]{8}$/);
  });
});

describe('anim3d clips and sampling', () => {
  it('parses, stringifies and validates clips and targets', () => {
    const doc = anim3d([cleanSpinClip(), bendClip()]);
    expect(parseAnim3d(stringifyAnim3d(doc))).toEqual(doc);
    const res = validateAnim3d(doc, barRig());
    expect(res.ok).toBe(true);
    const bad = anim3d([{ id: 'c', length: 10, tracks: [{ target: 'bone:base.rotation', keys: [{ f: 0, v: 1 }] }] }]);
    const r = validateAnim3d(bad, barRig());
    expect(r.errors.map((e) => e.code)).toContain('bad-target');
  });

  it('rejects wrong format and bad fps', () => {
    expect(() => parseAnim3d('{"format":"cosprite/anim3d@2"}')).toThrow(/format/);
    const r = validateAnim3d({ format: 'cosprite/anim3d@1', fps: 0, clips: [] });
    expect(r.errors.map((e) => e.code)).toContain('bad-fps');
  });

  it('samples keys with linear interpolation, loop wrap and clamping', () => {
    const clip = bendClip('b', 90, 24);
    expect(sampleClip(clip, 0)['joint:base.rx']).toBe(90);
    expect(sampleClip(clip, 24)['joint:base.rx']).toBe(90);
    const spin = cleanSpinClip();
    expect(sampleClip(spin, 6)['joint:base.rx']).toBeCloseTo(90, 8);
    expect(sampleClip(spin, 24)['joint:base.rx']).toBeCloseTo(0, 6);
    expect(clipFrame(spin, 24)).toBe(0);
    expect(sampleClip(spin, 24, { wrap: false })['joint:base.rx']).toBeCloseTo(360, 6);
    expect(sampleClip(spin, -6)['joint:base.rx']).toBeCloseTo(270, 6);
  });
});

describe('pose evaluation and skinning', () => {
  it('skinned fixture GLBs carry required glTF 2.0 POSITION bounds and image mimeType', () => {
    for (const [opts, mimeType] of [[{}, null], [{ textured: true }, 'image/png']]) {
      const model = loadMesh(skinnedGLB(opts));
      const json = model.json;
      const posIndex = json.meshes[0].primitives[0].attributes.POSITION;
      const acc = json.accessors[posIndex];
      expect(acc.min).toEqual([-0.25, 0, 0]);
      expect(acc.max).toEqual([0.25, 2, 0]);
      const positions = model.primitives[0].positions;
      for (let i = 0; i < positions.length; i += 3) {
        for (let c = 0; c < 3; c++) {
          expect(positions[i + c]).toBeGreaterThanOrEqual(acc.min[c]);
          expect(positions[i + c]).toBeLessThanOrEqual(acc.max[c]);
        }
      }
      if (mimeType) expect(json.images).toEqual([{ bufferView: expect.any(Number), mimeType }]);
      else expect(json.images).toBeUndefined();
    }
  });

  it('skinned bar rotates deterministically: +90° about X moves vertex 2 to (-0.25, 0, 2)', () => {
    const model = modelOf();
    expect(model.skins.length).toBe(1);
    expect(model.primitives[0].skinned).toBe(true);
    expect(model.primitives[0].skin.joints).toEqual([1, 2]);
    const ctx = prepareRig3d(model, barRig());
    const rest = evaluatePose(ctx, {});
    expect(rest.model.bounds.min.map((v) => near(v))).toEqual([-0.25, 0, 0]);
    expect(rest.model.bounds.max.map((v) => near(v))).toEqual([0.25, 2, 0]);
    const posed = evaluatePose(ctx, { 'joint:base.rx': 90 });
    const p = posed.model.primitives[0].positions;
    expect([near(p[6]), near(p[7]), near(p[8])]).toEqual([-0.25, 0, 2]);
    const n = posed.model.primitives[0].normals;
    expect([near(n[0]), near(n[1]), near(n[2])]).toEqual([0, -1, 0]);
    const again = evaluatePose(ctx, { 'joint:base.rx': 90 });
    expect(Array.from(again.model.primitives[0].positions)).toEqual(Array.from(p));
  });

  it('keeps posed skinned normals unit and valid under non-uniform joint scale', () => {
    const ctx = prepareRig3d(modelOf(), barRig());
    const posed = evaluatePose(ctx, {
      'joint:base.rx': 90,
      'joint:base.sx': 2, 'joint:base.sy': 0.5, 'joint:base.sz': 3,
    });
    const normals = posed.model.primitives[0].normals;
    for (let i = 0; i < normals.length; i += 3) {
      expect(Math.hypot(normals[i], normals[i + 1], normals[i + 2])).toBeCloseTo(1, 6);
    }
    expect([near(normals[0]), near(normals[1]), near(normals[2])]).toEqual([0, -1, 0]);
    const validation = validateMesh(posed.model);
    expect(validation.ok).toBe(true);
    expect(validation.errors).toEqual([]);
  });

  it('keeps posed rigid node normals unit and valid under scaled joints', () => {
    const rig = {
      format: 'cosprite/rig3d@1',
      gltf: 'cube.glb',
      skeleton: {
        joints: [{ id: 'root', node: 0, parent: null, bind: { t: [0, 1, 0], r: [0, 0, 0, 1], s: [2, 0.5, 3] } }],
        roles: {},
      },
      ik: [], constraints: [], controls: [], meta: {},
    };
    const posed = evaluatePose(prepareRig3d(loadMesh(cubeGLB()), rig), { 'joint:root.rx': 45 });
    const normals = posed.model.primitives[0].normals;
    for (let i = 0; i < normals.length; i += 3) {
      expect(Math.hypot(normals[i], normals[i + 1], normals[i + 2])).toBeCloseTo(1, 6);
    }
    // The +Z face normal tilts to -Y/+Z, unchanged in direction by the non-uniform scale.
    expect([near(normals[0]), near(normals[1]), near(normals[2])]).toEqual([0, near(-Math.SQRT1_2), near(Math.SQRT1_2)]);
    const validation = validateMesh(posed.model);
    expect(validation.ok).toBe(true);
    expect(validation.errors).toEqual([]);
  });

  it('evaluates parent-to-child transforms and offsets in the parent frame', () => {
    const ctx = prepareRig3d(modelOf(), barRig());
    const pose = evaluatePose(ctx, { 'joint:base.rx': 90 });
    // Base rotates about X: tip origin (0,1,0) becomes (0,0,1).
    expect(pose.joints.tip.worldPos.map((v) => near(v))).toEqual([0, 0, 1]);
    // Moving the child through its own offset ty=0.5 stays along the rotated parent's Y axis.
    const moved = evaluatePose(ctx, { 'joint:base.rx': 90, 'joint:tip.ty': 0.5 });
    expect(moved.joints.tip.worldPos.map((v) => near(v))).toEqual([0, 0, 1.5]);
  });

  it('solves two-bone IK toward a target and respects mix', () => {
    const rig = barRig();
    rig.ik = [{ id: 'reach', joints: ['base', 'tip'], target: [1, 0, 0], bend: [0, 0, 1] }];
    const ctx = prepareRig3d(modelOf(), rig);
    const pose = evaluatePose(ctx, {});
    expect(pose.ik.reach.reached).toBe(true);
    expect(pose.ik.reach.tip[0]).toBeCloseTo(1, 4);
    expect(pose.ik.reach.tip[1]).toBeCloseTo(0, 4);
    expect(pose.ik.reach.tip[2]).toBeCloseTo(0, 4);
    expect(pose.joints.tip.worldPos[2]).toBeGreaterThan(0);
    const halfRig = barRig();
    halfRig.ik = [{ id: 'reach', joints: ['base', 'tip'], target: [1, 0, 0], bend: [0, 0, 1], mix: 0 }];
    const rest = evaluatePose(prepareRig3d(modelOf(), halfRig), {});
    expect(rest.joints.tip.worldPos.map((v) => near(v))).toEqual([0, 1, 0]);
  });

  it('clamps a joint limit constraint at evaluation', () => {
    const rig = barRig();
    rig.constraints = [{ type: 'limit', joint: 'base', channel: 'rx', min: -30, max: 30 }];
    const pose = evaluatePose(prepareRig3d(modelOf(), rig), { 'joint:base.rx': 90 });
    expect(pose.joints.tip.worldPos[1]).toBeCloseTo(Math.cos(Math.PI / 6), 5);
    expect(pose.joints.tip.worldPos[2]).toBeCloseTo(0.5, 5);
  });

  it('evaluates a clip frame deterministically', () => {
    const anim = anim3d([cleanSpinClip(), bendClip()]);
    const a = evaluateFrame(modelOf(), barRig(), anim, 'spin', 6);
    const b = evaluateFrame(modelOf(), barRig(), anim, 'spin', 6);
    expect(a.channels['joint:base.rx']).toBe(90);
    expect(a.joints.tip.worldPos.map((v) => near(v))).toEqual([0, 0, 1]);
    expect(Array.from(a.model.primitives[0].positions)).toEqual(Array.from(b.model.primitives[0].positions));
    const bend = evaluateFrame(modelOf(), barRig(), anim, 'bend', 12);
    expect(bend.model.primitives[0].positions[8]).toBeCloseTo(2, 5);
  });
});

describe('rig3d IK chains and constraints', () => {
  const evalRig = (rig, channels = {}) => evaluatePose(prepareRig3d(null, rig), channels, { mesh: false });

  it('solves a three-bone IK chain to a reachable target and steers with bend hints', () => {
    const rig = chainRig({ ik: [{ id: 'chain', joints: ['root', 'mid', 'tip'], target: [2, 2, 0], bend: [0, 0, 1] }] });
    const pose = evalRig(rig);
    expect(pose.ik.chain.reached).toBe(true);
    expect(dist(pose.ik.chain.tip, [2, 2, 0])).toBeLessThan(1e-3);
    expect(pose.joints.root.worldPos.map(near)).toEqual([0, 0, 0]);
    expect(pose.joints.mid.worldPos[2]).toBeGreaterThan(0.01);

    const up = evalRig(chainRig({ ik: [{ id: 'chain', joints: ['root', 'mid', 'tip'], target: [0, 2, 0], bend: [0, 0, 1] }] }));
    const down = evalRig(chainRig({ ik: [{ id: 'chain', joints: ['root', 'mid', 'tip'], target: [0, 2, 0], bend: [0, 0, -1] }] }));
    expect(up.ik.chain.reached).toBe(true);
    expect(down.ik.chain.reached).toBe(true);
    expect(dist(up.ik.chain.tip, [0, 2, 0])).toBeLessThan(1e-3);
    expect(dist(down.ik.chain.tip, [0, 2, 0])).toBeLessThan(1e-3);
    expect(up.joints.mid.worldPos[2]).toBeGreaterThan(0.05);
    expect(down.joints.mid.worldPos[2]).toBeLessThan(-0.05);
  });

  it('extends an unreachable chain target and reports the miss', () => {
    const rig = chainRig({ ik: [{ id: 'chain', joints: ['root', 'mid', 'tip'], target: [10, 0, 0], bend: [0, 0, 1] }] });
    const pose = evalRig(rig);
    expect(pose.ik.chain.reached).toBe(false);
    expect(pose.ik.chain.distance).toBeCloseTo(10, 4);
    expect(pose.ik.chain.reach).toBeCloseTo(3, 4);
    expect(pose.ik.chain.tip.map((v) => near(v, 3))).toEqual([3, 0, 0]);
    expect(pose.joints.mid.worldPos.map((v) => near(v, 5))).toEqual([1, 0, 0]);
    expect(pose.joints.tip.worldPos.map((v) => near(v, 5))).toEqual([2, 0, 0]);
  });

  it('aims a joint at a target with an optional world-space offset', () => {
    const aim = evalRig(chainRig({ constraints: [{ type: 'aim', joint: 'root', target: 'look' }] }));
    expect(quatRotate(aim.worldQuat.root, [0, 1, 0]).map((v) => near(v, 4))).toEqual([1, 0, 0]);
    const offset = evalRig(chainRig({ constraints: [{ type: 'aim', joint: 'root', target: 'look', offset: 90 }] }));
    expect(quatRotate(offset.worldQuat.root, [0, 1, 0]).map((v) => near(v, 4))).toEqual([0, 1, 0]);
    // Aim toward a fixed world point as well as a joint id.
    const fixed = evalRig(chainRig({ constraints: [{ type: 'aim', joint: 'root', target: [0, 0, 1] }] }));
    expect(quatRotate(fixed.worldQuat.root, [0, 1, 0]).map((v) => near(v, 4))).toEqual([0, 0, 1]);
  });

  it('copies world rotation and position with offset and position-only options', () => {
    const rotated = { 'joint:look.rz': 90 };
    const copyRot = evalRig(chainRig({ constraints: [{ type: 'copy', joint: 'root', target: 'look' }] }), rotated);
    expect(quatRotate(copyRot.worldQuat.root, [0, 1, 0]).map((v) => near(v, 4))).toEqual([-1, 0, 0]);
    const offset = evalRig(chainRig({ constraints: [{ type: 'copy', joint: 'root', target: 'look', offset: [0, 0, 90] }] }), rotated);
    expect(quatRotate(offset.worldQuat.root, [0, 1, 0]).map((v) => near(v, 4) || 0)).toEqual([0, -1, 0]);
    const copyPos = evalRig(chainRig({ constraints: [{ type: 'copy', joint: 'root', target: 'look', rotation: false, position: true }] }));
    expect(copyPos.joints.root.worldPos.map((v) => near(v, 5))).toEqual([1, 0, 0]);
    expect(copyPos.joints.look.worldPos.map((v) => near(v, 5))).toEqual([1, 0, 0]);
    expect(quatRotate(copyPos.worldQuat.root, [0, 1, 0]).map((v) => near(v, 4))).toEqual([0, 1, 0]);
  });

  it('transform maps a source local channel offset onto a destination channel', () => {
    const rig = chainRig({ constraints: [{ type: 'transform', joint: 'mid', source: 'look', from: 'rx', to: 'rx', factor: 2, offset: 5 }] });
    const pose = evalRig(rig, { 'joint:look.rx': 30 });
    expect(eulerDegFromQuat(pose.locals.mid.r)[0]).toBeCloseTo(65, 4);
    const half = Math.PI * 65 / 360;
    expect(pose.joints.mid.r[0]).toBeCloseTo(Math.sin(half), 5);
    expect(pose.joints.mid.r[3]).toBeCloseTo(Math.cos(half), 5);
  });

  it('applies constraints in list order after IK', () => {
    const rotated = { 'joint:look.rz': 90 };
    const copyThenLimit = evalRig(chainRig({
      constraints: [
        { type: 'copy', joint: 'root', target: 'look' },
        { type: 'limit', joint: 'root', channel: 'rz', min: -30, max: 30 },
      ],
    }), rotated);
    expect(quatRotate(copyThenLimit.worldQuat.root, [0, 1, 0]).map((v) => near(v, 4))).toEqual([-0.5, 0.866, 0]);

    const limitThenCopy = evalRig(chainRig({
      constraints: [
        { type: 'limit', joint: 'root', channel: 'rz', min: -30, max: 30 },
        { type: 'copy', joint: 'root', target: 'look' },
      ],
    }), rotated);
    expect(quatRotate(limitThenCopy.worldQuat.root, [0, 1, 0]).map((v) => near(v, 4))).toEqual([-1, 0, 0]);

    const ikThenCopy = evalRig(chainRig({
      ik: [{ id: 'chain', joints: ['root', 'mid', 'tip'], target: [2, 2, 0], bend: [0, 0, 1] }],
      constraints: [{ type: 'copy', joint: 'root', target: 'look' }],
    }), rotated);
    expect(ikThenCopy.ik.chain.reached).toBe(true);
    expect(quatRotate(ikThenCopy.worldQuat.root, [0, 1, 0]).map((v) => near(v, 4))).toEqual([-1, 0, 0]);
  });

  it('respects hard limits during chain IK and evaluates deterministically on repeat', () => {
    const rig = chainRig({
      ik: [{ id: 'chain', joints: ['root', 'mid', 'tip'], target: [2, 2, 0], bend: [0, 0, 1] }],
      constraints: [{ type: 'limit', joint: 'mid', channel: 'rx', min: -5, max: 5 }],
    });
    const ctx = prepareRig3d(null, rig);
    const a = evaluatePose(ctx, {}, { mesh: false });
    const b = evaluatePose(ctx, {}, { mesh: false });
    const c = evalRig(rig);
    expect(a.ik.chain.reached).toBe(true);
    expect(Math.abs(eulerDegFromQuat(a.locals.mid.r)[0])).toBeLessThanOrEqual(5.0001);
    expect(JSON.stringify(a.joints)).toBe(JSON.stringify(b.joints));
    expect(JSON.stringify(a.joints)).toBe(JSON.stringify(c.joints));
    expect(JSON.stringify(a.ik)).toBe(JSON.stringify(b.ik));
    expect(JSON.stringify(a.ik)).toBe(JSON.stringify(c.ik));
  });
});

describe('rig3d analysis', () => {
  it('flags a broken loop seam but passes a clean 360° spin', () => {
    const model = modelOf();
    const anim = anim3d([cleanSpinClip(), brokenSpinClip()]);
    const clean = analyzeRig3d(model, barRig(), anim, { clip: 'spin' });
    expect(clean.ok).toBe(true);
    expect(clean.warnings).toEqual([]);
    expect(clean.clips.spin.loopSeam.poseDeg).toBe(0);
    expect(clean.clips.spin.loopSeam.velocityDeg).toBe(0);
    const broken = analyzeRig3d(model, barRig(), anim, { clip: 'broken' });
    expect(broken.ok).toBe(true);
    const warn = broken.warnings.find((w) => w.code === 'loop-seam');
    expect(warn).toBeTruthy();
    expect(warn.clip).toBe('broken');
    expect(broken.clips.broken.loopSeam.poseDeg).toBeCloseTo(90, 4);
    expect(broken.clips.broken.loopSeam.poseDist).toBeCloseTo(Math.SQRT2, 3);
  });

  it('reports unweighted vertices and weight sums that do not add to 1', () => {
    const bad = loadMesh(skinnedGLB({ unweighted: 1, badSum: 0 }));
    const rep = analyzeRig3d(bad, barRig(), null, {});
    expect(rep.ok).toBe(true);
    expect(rep.weights).toMatchObject({ skinnedPrimitives: 1, vertices: 4, unweighted: 1, badSums: 1 });
    expect(rep.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(['unweighted-vertex', 'weight-sum']));
    const good = analyzeRig3d(modelOf(), barRig(), null, {});
    expect(good.weights).toMatchObject({ unweighted: 0, badSums: 0 });
  });

  it('reports skeleton errors and exits false when the rig is invalid', () => {
    const rig = barRig();
    rig.skeleton.joints[1].parent = 'ghost';
    const rep = analyzeRig3d(modelOf(), rig, null, {});
    expect(rep.ok).toBe(false);
    expect(rep.errors.map((e) => e.code)).toContain('parent-unknown');
  });

  it('reports root motion distance, root drift and spike pops in clips', () => {
    const model = modelOf();
    const rig = barRig();
    const doc = anim3d([
      {
        id: 'jump', length: 10, loop: false,
        tracks: [
          { target: 'joint:base.tx', keys: [{ f: 0, v: 0, interp: 'linear' }, { f: 10, v: 10, interp: 'linear' }] },
          { target: 'joint:base.rx', keys: [{ f: 0, v: 0, interp: 'linear' }, { f: 5, v: 0, interp: 'linear' }, { f: 6, v: 80, interp: 'linear' }, { f: 10, v: 80, interp: 'linear' }] },
        ],
      },
      {
        id: 'drift', length: 10, loop: true,
        tracks: [{ target: 'joint:base.tx', keys: [{ f: 0, v: 0, interp: 'linear' }, { f: 10, v: 1, interp: 'linear' }] }],
      },
    ]);
    const rep = analyzeRig3d(model, rig, doc, { clip: 'jump' });
    expect(rep.clips.jump.rootMotion.distance).toBeCloseTo(10, 4);
    expect(rep.warnings.some((w) => w.code === 'pop')).toBe(true);
    const drift = analyzeRig3d(model, rig, doc, { clip: 'drift' });
    expect(drift.warnings.some((w) => w.code === 'root-drift')).toBe(true);
  });

  it('flags left and right limbs moving in exact sync as twinning', () => {
    const model = modelOf();
    const rig = barRig();
    rig.skeleton.roles = { ...rig.skeleton.roles, arm_l: 'base', arm_r: 'tip' };
    const synced = anim3d([{
      id: 'sync', length: 8, loop: false,
      tracks: [
        { target: 'joint:base.rx', keys: [{ f: 0, v: 0, interp: 'linear' }, { f: 8, v: 60, interp: 'linear' }] },
        { target: 'joint:tip.rx', keys: [{ f: 0, v: 0, interp: 'linear' }, { f: 8, v: 60, interp: 'linear' }] },
      ],
    }]);
    const rep = analyzeRig3d(model, rig, synced, { clip: 'sync' });
    expect(rep.clips.sync.twinning.arm.correlation).toBeCloseTo(1, 2);
    const warn = rep.warnings.find((w) => w.code === 'twinning');
    expect(warn).toBeTruthy();
    expect(warn.clip).toBe('sync');
    expect(warn.message).toMatch(/arms move in exact sync/);

    const offset = anim3d([{
      id: 'offset', length: 8, loop: false,
      tracks: [
        { target: 'joint:base.rx', keys: [{ f: 0, v: 0, interp: 'linear' }, { f: 8, v: 60, interp: 'linear' }] },
        { target: 'joint:tip.rx', keys: [{ f: 0, v: 0, interp: 'linear' }, { f: 4, v: 50, interp: 'linear' }, { f: 8, v: 10, interp: 'linear' }] },
      ],
    }]);
    const varied = analyzeRig3d(model, rig, offset, { clip: 'offset' });
    expect(varied.warnings.some((w) => w.code === 'twinning')).toBe(false);
  });

  it('warns when an IK solver cannot reach its target', () => {
    const model = modelOf();
    const rig = barRig();
    rig.ik = [{ id: 'reach', joints: ['base', 'tip'], target: [10, 0, 0], bend: [0, 0, 1] }];
    const doc = anim3d([{ id: 'still', length: 4, loop: false, tracks: [] }]);
    const rep = analyzeRig3d(model, rig, doc, { clip: 'still' });
    const warn = rep.warnings.find((w) => w.code === 'ik-reach');
    expect(warn).toBeTruthy();
    expect(warn.clip).toBe('still');
    expect(warn.count).toBe(5);
    expect(warn.message).toMatch(/IK "reach" cannot reach its target on 5 frame\(s\)/);
    expect(rep.clips.still.warnings.some((w) => w.code === 'ik-reach')).toBe(true);

    const reachableRig = barRig();
    reachableRig.ik = [{ id: 'reach', joints: ['base', 'tip'], target: [1, 0, 0], bend: [0, 0, 1] }];
    const ok = analyzeRig3d(model, reachableRig, doc, { clip: 'still' });
    expect(ok.warnings.some((w) => w.code === 'ik-reach')).toBe(false);
  });
});

describe('rig3d ops', () => {
  const state = () => ({ doc: skinnedDoc().json, bin: null, buffers: [skinnedDoc().bin], rig: barRig(), anim: anim3d([]), gltfName: 'body.glb' });

  it('applies ops on a deep copy and leaves the input untouched on failure', () => {
    const s = state();
    const before = JSON.stringify(s.rig);
    expect(() => applyOps(s, [
      { op: 'addJoint', id: 'extra', parent: 'tip', bind: { t: [0, 1, 0] } },
      { op: 'setKey', clip: 'missing', target: 'joint:base.rx', keys: [{ f: 0, v: 0 }] },
    ])).toThrow(/op 1 \(setKey\): unknown clip/);
    expect(JSON.stringify(s.rig)).toBe(before);
    expect(s.rig.skeleton.joints.length).toBe(2);
    const res = applyOps(s, [
      { op: 'addJoint', id: 'extra', parent: 'tip', bind: { t: [0, 1, 0] } },
      { op: 'addClip', id: 'idle', length: 12, loop: true },
      { op: 'setKey', clip: 'idle', target: 'joint:base.rx', keys: [{ f: 0, v: 0 }, { f: 12, v: 0 }] },
    ]);
    expect(res.results).toEqual(['extra', 'idle', 'joint:base.rx']);
    expect(res.state.rig.skeleton.joints.map((j) => j.id)).toEqual(['base', 'tip', 'extra']);
    expect(res.state.anim.clips[0].id).toBe('idle');
    expect(s.rig.skeleton.joints.length).toBe(2);
  });

  it('supports addJoint, bindJoint, addIK, addConstraint and bake', () => {
    const s = state();
    const res = applyOps(s, [
      { op: 'addJoint', id: 'upper', parent: 'base', bind: { t: [0, 1, 0] } },
      { op: 'addJoint', id: 'lower', parent: 'upper', bind: { t: [0, 1, 0] } },
      { op: 'bindJoint', id: 'lower', parent: 'upper', bind: { t: [0, 1, 0], r: [0, 0, 0, 1] } },
      { op: 'addIK', id: 'arm', joints: ['upper', 'lower'], target: [1, 1, 0], bend: [0, 0, 1] },
      { op: 'addConstraint', type: 'limit', joint: 'upper', channel: 'rx', min: -20, max: 20 },
      { op: 'addClip', id: 'wave', length: 8, loop: true },
      { op: 'setKey', clip: 'wave', target: 'joint:upper.rx', keys: [{ f: 0, v: 0 }, { f: 4, v: 20 }, { f: 8, v: 0 }] },
      { op: 'bake', clip: 'wave', every: 2 },
    ]);
    expect(res.state.rig.ik[0]).toMatchObject({ id: 'arm', joints: ['upper', 'lower'], target: [1, 1, 0] });
    expect(res.state.rig.constraints[0]).toMatchObject({ type: 'limit', joint: 'upper', channel: 'rx', min: -20, max: 20 });
    expect(res.state.anim.clips[0].tracks[0].keys.map((k) => k.f)).toEqual([0, 2, 4, 6, 8]);
    expect(res.state.anim.clips[0].tracks[0].keys[2].v).toBe(20);
  });

  it('auto-rigs a cube from landmarks, binds skin weights and passes analysis', () => {
    const { json, bin } = cubeDoc();
    const s = { doc: json, bin, buffers: [new Uint8Array(bin)], rig: null, anim: null, gltfName: 'cube.glb' };
    const landmarks = {
      hips: [0, 0.6, 0], chest: [0, 0.8, 0], neck: [0, 0.9, 0], head: [0, 1.0, 0],
      shoulder_l: [0.5, 0.8, 0], elbow_l: [0.6, 0.6, 0], wrist_l: [0.6, 0.4, 0],
      shoulder_r: [-0.5, 0.8, 0], elbow_r: [-0.6, 0.6, 0], wrist_r: [-0.6, 0.4, 0],
      hip_l: [0.2, 0.5, 0], knee_l: [0.2, 0.25, 0.1], ankle_l: [0.2, 0, 0], toe_l: [0.2, 0, 0.1],
      hip_r: [-0.2, 0.5, 0], knee_r: [-0.2, 0.25, 0.1], ankle_r: [-0.2, 0, 0], toe_r: [-0.2, 0, 0.1],
    };
    const res = applyOps(s, [{ op: 'autoRig', landmarks }]);
    const rig = res.state.rig;
    expect(rig.skeleton.roles).toMatchObject({ root: 'root', hips: 'hips', head: 'head', arm_l: expect.arrayContaining(['upperarm_l']), leg_r: expect.arrayContaining(['thigh_r']) });
    expect(rig.ik.map((x) => x.id)).toEqual(['leg_l', 'leg_r']);
    expect(rig.controls.map((x) => x.id)).toEqual(['foot_ctrl_l', 'foot_ctrl_r']);
    const model = loadMesh(res.state.doc, { buffers: res.state.buffers });
    expect(model.skins.length).toBe(1);
    expect(model.primitives[0].skinned).toBe(true);
    const rep = analyzeRig3d(model, rig, null, {});
    expect(rep.ok).toBe(true);
    expect(rep.weights.unweighted).toBe(0);
    expect(rep.weights.badSums).toBe(0);
    // Rigid bind to one joint writes a single-joint skin.
    const bound = applyOps(res.state, [{ op: 'bind', node: 'Cube', joint: 'head' }]);
    const m2 = loadMesh(bound.state.doc, { buffers: bound.state.buffers });
    expect(m2.primitives[0].skin.joints).toEqual([bound.state.rig.skeleton.joints.find((j) => j.id === 'head').node]);
  });
});

describe('rig3d extended IK and constraint validation', () => {
  const state = () => ({ doc: skinnedDoc().json, bin: null, buffers: [skinnedDoc().bin], rig: chainRig(), anim: anim3d([]), gltfName: 'body.glb' });
  const run = (op) => applyOps(state(), [op]);

  it('addIK accepts chains of any length and rejects bad chains, targets and bend settings', () => {
    const res = run({ op: 'addIK', id: 'tail', joints: ['root', 'mid', 'tip'], target: [2, 2, 0], tip: 'look', bend: [0, 0, 1], mix: 0.8 });
    expect(res.results).toEqual(['tail']);
    expect(res.state.rig.ik[0]).toEqual({ id: 'tail', joints: ['root', 'mid', 'tip'], target: [2, 2, 0], tip: 'look', bend: [0, 0, 1], mix: 0.8 });
    const pole = run({ op: 'addIK', id: 'tail', joints: ['root', 'mid', 'tip'], target: 'look', pole: 'look' });
    expect(pole.state.rig.ik[0].bend).toBe('look');

    expect(() => run({ op: 'addIK', id: 'a', joints: ['root'], target: [0, 0, 0] })).toThrow(/at least two joints/);
    expect(() => run({ op: 'addIK', id: 'a', joints: ['root', 'tip'], target: [0, 0, 0] })).toThrow(/not a child of/);
    expect(() => run({ op: 'addIK', id: 'a', joints: ['root', 'mid'], target: 'ghost' })).toThrow(/unknown target joint "ghost"/);
    expect(() => run({ op: 'addIK', id: 'a', joints: ['root', 'mid'], target: [1, 2] })).toThrow(/target must be a joint id or \[x,y,z\]/);
    expect(() => run({ op: 'addIK', id: 'a', joints: ['root', 'mid'], target: [0, 0, 1], tip: 'ghost' })).toThrow(/unknown tip joint "ghost"/);
    expect(() => run({ op: 'addIK', id: 'a', joints: ['root', 'mid'], target: [0, 0, 1], bend: [0, 0, 0] })).toThrow(/non-zero/);
    expect(() => run({ op: 'addIK', id: 'a', joints: ['root', 'mid'], target: [0, 0, 1], bend: [1, 2] })).toThrow(/non-zero/);
    expect(() => run({ op: 'addIK', id: 'a', joints: ['root', 'mid'], target: [0, 0, 1], pole: 'ghost' })).toThrow(/unknown bend pole joint/);
    expect(() => run({ op: 'addIK', id: 'a', joints: ['root', 'mid'], target: [0, 0, 1], mix: 2 })).toThrow(/mix must be between 0 and 1/);
  });

  it('addConstraint supports aim, limit, copy and transform and rejects bad fields', () => {
    const res = applyOps(state(), [
      { op: 'addConstraint', type: 'aim', joint: 'root', target: 'look', offset: [0, 0, 90], mix: 0.5 },
      { op: 'addConstraint', type: 'limit', joint: 'mid', channel: 'rx', min: -45, max: 45 },
      { op: 'addConstraint', type: 'copy', joint: 'root', target: 'look', position: true, offset: 45 },
      { op: 'addConstraint', type: 'transform', joint: 'mid', source: 'look', from: 'rx', to: 'tx', factor: 2, offset: 1, mix: 0.25 },
    ]);
    expect(res.results).toEqual(['aim:root', 'mid.rx', 'copy:root', 'transform:mid']);
    const cs = res.state.rig.constraints;
    expect(cs[0]).toMatchObject({ type: 'aim', joint: 'root', target: 'look', offset: [0, 0, 90], mix: 0.5 });
    expect(cs[1]).toMatchObject({ type: 'limit', joint: 'mid', channel: 'rx', min: -45, max: 45 });
    expect(cs[2]).toMatchObject({ type: 'copy', joint: 'root', target: 'look', position: true, offset: 45 });
    expect(cs[3]).toMatchObject({ type: 'transform', joint: 'mid', source: 'look', from: 'rx', to: 'tx', factor: 2, offset: 1, mix: 0.25 });

    expect(() => run({ op: 'addConstraint', type: 'spring', joint: 'root' })).toThrow(/aim, limit, copy or transform/);
    expect(() => run({ op: 'addConstraint', type: 'aim', joint: 'root' })).toThrow(/aim constraint needs a target/);
    expect(() => run({ op: 'addConstraint', type: 'aim', joint: 'root', target: 'ghost' })).toThrow(/unknown target joint/);
    expect(() => run({ op: 'addConstraint', type: 'aim', joint: 'root', target: 'look', offset: 'up' })).toThrow(/offset must be/);
    expect(() => run({ op: 'addConstraint', type: 'copy', joint: 'root' })).toThrow(/copy constraint needs a target joint id/);
    expect(() => run({ op: 'addConstraint', type: 'copy', joint: 'root', target: 'ghost' })).toThrow(/unknown target joint/);
    expect(() => run({ op: 'addConstraint', type: 'copy', joint: 'root', target: 'look', rotation: 'yes' })).toThrow(/rotation must be true or false/);
    expect(() => run({ op: 'addConstraint', type: 'copy', joint: 'root', target: 'look', rotation: false })).toThrow(/needs rotation or position/);
    expect(() => run({ op: 'addConstraint', type: 'copy', joint: 'root', target: 'look', position: 1 })).toThrow(/position must be true or false/);
    expect(() => run({ op: 'addConstraint', type: 'copy', joint: 'root', target: 'look', offset: [0, 0, 0, 0] })).toThrow(/offset must be/);
    expect(() => run({ op: 'addConstraint', type: 'transform', joint: 'mid' })).toThrow(/transform constraint needs a source joint id/);
    expect(() => run({ op: 'addConstraint', type: 'transform', joint: 'mid', source: 'ghost' })).toThrow(/unknown source joint/);
    expect(() => run({ op: 'addConstraint', type: 'transform', joint: 'mid', source: 'look', from: 'qq' })).toThrow(/from channel must be/);
    expect(() => run({ op: 'addConstraint', type: 'transform', joint: 'mid', source: 'look', to: 'qq' })).toThrow(/to channel must be/);
    expect(() => run({ op: 'addConstraint', type: 'transform', joint: 'mid', source: 'look', factor: 'x' })).toThrow(/factor must be a finite number/);
    expect(() => run({ op: 'addConstraint', type: 'limit', joint: 'mid', channel: 'rx', min: 5, max: -5 })).toThrow(/min <= max/);
    expect(() => run({ op: 'addConstraint', type: 'limit', joint: 'mid', channel: 'rx', min: 0, max: 5, mix: 2 })).toThrow(/mix must be between 0 and 1/);
  });

  it('validates extended IK chains and constraint definitions in the sidecar', () => {
    const good = chainRig({
      ik: [{ id: 'chain', joints: ['root', 'mid', 'tip'], target: [2, 2, 0], bend: [0, 0, 1] }],
      constraints: [
        { type: 'aim', joint: 'root', target: 'look', offset: 45 },
        { type: 'limit', joint: 'mid', channel: 'rx', min: -30, max: 30 },
        { type: 'copy', joint: 'root', target: 'look', position: true, offset: [0, 0, 1, 0] },
        { type: 'transform', joint: 'mid', source: 'look', from: 'rx', to: 'rx', factor: 1, offset: 0 },
      ],
    });
    expect(validateRig3d(good).ok).toBe(true);

    const badChain = chainRig({ ik: [{ id: 'chain', joints: ['root', 'tip'], target: [0, 0, 0] }] });
    expect(validateRig3d(badChain).errors.map((e) => e.code)).toContain('ik-chain');
    const badBend = chainRig({ ik: [{ id: 'chain', joints: ['root', 'mid'], target: [0, 0, 0], bend: [0, 0, 0] }] });
    expect(validateRig3d(badBend).errors.map((e) => e.code)).toContain('bad-ik');
    const badPole = chainRig({ ik: [{ id: 'chain', joints: ['root', 'mid'], target: [0, 0, 0], pole: 'ghost' }] });
    expect(validateRig3d(badPole).errors.map((e) => e.code)).toContain('bad-ik');
    const badType = chainRig({ constraints: [{ type: 'spring', joint: 'root' }] });
    expect(validateRig3d(badType).errors.map((e) => e.code)).toContain('bad-constraint');
    const badAim = chainRig({ constraints: [{ type: 'aim', joint: 'root', target: 'ghost' }] });
    expect(validateRig3d(badAim).errors.map((e) => e.code)).toContain('constraint-target');
    const badCopy = chainRig({ constraints: [{ type: 'copy', joint: 'root', target: 'look', rotation: 'yes' }] });
    expect(validateRig3d(badCopy).errors.map((e) => e.code)).toContain('bad-constraint');
    const badTransform = chainRig({ constraints: [{ type: 'transform', joint: 'mid', source: 'look', to: 'nope' }] });
    expect(validateRig3d(badTransform).errors.map((e) => e.code)).toContain('constraint-channel');
  });
});

describe('rig3d parameters, shapes, switches and roles', () => {
  it('evaluates parameters with range, step, default and drivers on shapes and joints', () => {
    const res = applyOps(rigState(), [
      { op: 'addShape', node: 'Body', name: 'smile', move: [[2, 0.25, 0, 0], [3, 0.25, 0, 0]] },
      { op: 'addParam', id: 'smile', min: 0, max: 1, step: 0.1, default: 0, drive: [{ target: 'shape:Body.smile', map: [[0, 0], [1, 1]] }] },
      { op: 'addParam', id: 'bend', min: -1, max: 1, default: 0, drive: [{ target: 'joint:base.rx', map: [[-1, -45], [0, 0], [1, 45]] }] },
    ]);
    expect(res.state.rig.params[0]).toMatchObject({ id: 'smile', min: 0, max: 1, step: 0.1, default: 0 });
    expect(res.state.rig.shapes[0]).toMatchObject({ node: 0, name: 'smile', deltas: [[2, 0.25, 0, 0], [3, 0.25, 0, 0]] });
    const model = loadMesh(res.state.doc, { buffers: res.state.buffers });
    const ctx = prepareRig3d(model, res.state.rig);
    const rest = evaluatePose(ctx, {});
    expect(rest.params).toMatchObject({ smile: 0, bend: 0 });
    expect(rest.model.primitives[0].positions[6]).toBeCloseTo(-0.25, 6);
    const half = evaluatePose(ctx, { 'param:smile': 0.5 });
    expect(half.params.smile).toBe(0.5);
    expect(half.model.primitives[0].positions[6]).toBeCloseTo(-0.125, 6);
    const full = evaluatePose(ctx, { 'param:smile': 1, 'param:bend': 5 });
    expect(full.params).toMatchObject({ smile: 1, bend: 1 });
    expect(full.model.primitives[0].positions[6]).toBeCloseTo(0, 6);
    // param clamp to max 1 drives base.rx to 45°: tip at (0, 1, 0) rotates to (0, cos45, sin45)
    expect(full.joints.tip.worldPos[1]).toBeCloseTo(Math.SQRT1_2, 6);
    expect(full.joints.tip.worldPos[2]).toBeCloseTo(Math.SQRT1_2, 6);
    // a clip drives the parameter and the shape follows
    const clip = anim3d([{ id: 'grin', length: 10, loop: false, tracks: [
      { target: 'param:smile', keys: [{ f: 0, v: 0, interp: 'linear' }, { f: 10, v: 1, interp: 'linear' }] },
      { target: 'param:bend', keys: [{ f: 0, v: 0, interp: 'linear' }, { f: 10, v: 1, interp: 'linear' }] },
    ] }]);
    const mid = evaluateFrame(model, res.state.rig, clip, 'grin', 5);
    expect(mid.params.smile).toBeCloseTo(0.5, 6);
    expect(mid.model.primitives[0].positions[6]).toBeCloseTo(-0.125, 6);
  });

  it('evaluates slider parameter overrides over sampled clip channels deterministically', () => {
    const res = applyOps(rigState(), [
      { op: 'addParam', id: 'bend', min: -1, max: 1, default: 0, drive: [{ target: 'joint:base.rx', map: [[-1, -45], [0, 0], [1, 45]] }] },
      { op: 'addParam', id: 'curl', min: 0, max: 1, step: 0.05, default: 0.5, drive: [{ target: 'joint:tip.rx', map: [[0, 0], [1, 30]] }] },
    ]);
    const model = loadMesh(res.state.doc, { buffers: res.state.buffers });
    const clip = anim3d([{ id: 'wave', length: 10, loop: false, tracks: [
      { target: 'param:bend', keys: [{ f: 0, v: 0, interp: 'linear' }, { f: 10, v: 1, interp: 'linear' }] },
    ] }]);
    const ctx = prepareRig3d(model, res.state.rig);
    const at5 = sampleClip(findClip(clip, 'wave'), 5, { fps: 24 });
    const fromClip = evaluatePose(ctx, at5);
    expect(fromClip.params).toEqual({ bend: 0.5, curl: 0.5 });
    // bend=0.5 maps base.rx to 22.5° about X: the tip node moves from (0, 1, 0) to (0, cos22.5°, sin22.5°).
    expect(fromClip.joints.tip.worldPos[1]).toBeCloseTo(Math.cos(Math.PI / 8), 6);
    expect(fromClip.joints.tip.worldPos[2]).toBeCloseTo(Math.sin(Math.PI / 8), 6);

    // Slider overrides layer over the sampled clip channels: explicit values win and clamp to the range.
    const overridden = evaluatePose(ctx, { ...at5, 'param:bend': -3, 'param:curl': 2 });
    expect(overridden.params).toEqual({ bend: -1, curl: 1 });
    expect(overridden.joints.tip.worldPos[1]).toBeCloseTo(Math.SQRT1_2, 6);
    expect(overridden.joints.tip.worldPos[2]).toBeCloseTo(-Math.SQRT1_2, 6);
    expect(quatAngleDeg(overridden.joints.base.r, [0, 0, 0, 1])).toBeCloseTo(45, 6);
    expect(quatAngleDeg(overridden.joints.tip.r, [0, 0, 0, 1])).toBeCloseTo(30, 6);

    // Repeat evaluation gives the same vertices and rotations, matching deterministic renders.
    const again = evaluatePose(ctx, { ...at5, 'param:bend': -3, 'param:curl': 2 });
    expect(Array.from(again.model.primitives[0].positions)).toEqual(Array.from(overridden.model.primitives[0].positions));
    expect(again.joints.tip.r).toEqual(overridden.joints.tip.r);
  });

  it('simulates spring follow-through that lags, settles and is deterministic', () => {
    const res = applyOps(rigState(), [
      { op: 'addSpring', id: 'flop', joints: ['tip'], stiffness: 120, damping: 8, inertia: 0 },
      { op: 'addClip', id: 'kick', length: 30, loop: false },
      { op: 'setKey', clip: 'kick', target: 'joint:base.rx', keys: [{ f: 0, v: 0, interp: 'step' }, { f: 4, v: 60, interp: 'step' }, { f: 30, v: 60 }] },
    ]);
    expect(res.state.rig.springs[0]).toMatchObject({ id: 'flop', joints: ['tip'], stiffness: 120, damping: 8 });
    const model = loadMesh(res.state.doc, { buffers: res.state.buffers });
    const rest = evaluateFrame(model, res.state.rig, res.state.anim, 'kick', 0);
    expect(quatAngleDeg(rest.joints.tip.r, [0, 0, 0, 1])).toBeLessThan(1e-6);
    const kick = evaluateFrame(model, res.state.rig, res.state.anim, 'kick', 6);
    const lag = quatAngleDeg(kick.joints.tip.r, [0, 0, 0, 1]);
    expect(lag).toBeGreaterThan(1);
    const settled = evaluateFrame(model, res.state.rig, res.state.anim, 'kick', 30);
    expect(quatAngleDeg(settled.joints.tip.r, [0, 0, 0, 1])).toBeLessThan(lag);
    const again = evaluateFrame(model, res.state.rig, res.state.anim, 'kick', 6);
    expect(Array.from(again.model.primitives[0].positions)).toEqual(Array.from(kick.model.primitives[0].positions));
    // without a spring the tip follows the parent rigidly
    const plain = barRig();
    const noSpring = evaluateFrame(model, plain, res.state.anim, 'kick', 6);
    expect(quatAngleDeg(noSpring.joints.tip.r, [0, 0, 0, 1])).toBeLessThan(1e-6);
  });

  it('applies blend shapes and switches variants from clips', () => {
    const { json, bin } = cubeDoc();
    json.nodes = [
      { name: 'body', mesh: 0 },
      { name: 'Eyes', children: [2, 3] },
      { name: 'open', mesh: 0 },
      { name: 'shut', mesh: 0, translation: [3, 0, 0] },
    ];
    json.scenes = [{ nodes: [0, 1] }];
    const state = { doc: json, bin: null, buffers: [bin], rig: { format: 'cosprite/rig3d@1', gltf: 'cube.glb', skeleton: { joints: [], roles: {} }, ik: [], constraints: [], controls: [], meta: {} }, anim: null, gltfName: 'cube.glb' };
    const res = applyOps(state, [
      { op: 'addSwitch', id: 'eyes', node: 'Eyes', active: 'open' },
      { op: 'addShape', node: 'body', name: 'tall', move: [[2, 0, 0.5, 0]] },
    ]);
    expect(res.state.rig.switches[0]).toMatchObject({ id: 'eyes', active: 'open', variants: { open: 2, shut: 3 } });
    const model = loadMesh(res.state.doc, { buffers: res.state.buffers });
    const ctx = prepareRig3d(model, res.state.rig);
    const open = evaluatePose(ctx, {});
    expect(open.switches.eyes).toBe('open');
    expect(open.model.primitives.map((p) => p.nodeIndex)).toEqual([0, 2]);
    const shut = evaluatePose(ctx, { 'switch:eyes.active': 'shut' });
    expect(shut.switches.eyes).toBe('shut');
    expect(shut.model.primitives.map((p) => p.nodeIndex)).toEqual([0, 3]);
    const clip = anim3d([
      { id: 'blink', length: 10, loop: false, tracks: [{ target: 'switch:eyes.active', keys: [{ f: 0, v: 'open' }, { f: 5, v: 'shut' }] }] },
      { id: 'morph', length: 10, loop: false, tracks: [{ target: 'shape:body.tall', keys: [{ f: 0, v: 0, interp: 'linear' }, { f: 10, v: 1, interp: 'linear' }] }] },
    ]);
    expect(evaluateFrame(model, res.state.rig, clip, 'blink', 5).switches.eyes).toBe('shut');
    const morphed = evaluateFrame(model, res.state.rig, clip, 'morph', 10);
    expect(morphed.model.bounds.max[1]).toBeCloseTo(1.5, 6);
  });

  it('merges role mappings with setRoles', () => {
    const res = applyOps(rigState(), [{ op: 'setRoles', roles: { arm_l: ['base', 'tip'], facing: 'front', ground: 0 } }]);
    expect(res.state.rig.skeleton.roles).toMatchObject({ root: 'base', arm_l: ['base', 'tip'], facing: 'front', ground: 0 });
    expect(() => applyOps(rigState(), [{ op: 'setRoles', roles: { arm_l: 'ghost' } }])).toThrow(/unknown/);
  });

  it('rejects invalid spring, param, shape, switch and clip targets', () => {
    const s = rigState();
    const before = JSON.stringify(s.rig);
    expect(() => applyOps(s, [{ op: 'addSpring', id: 's', joints: ['ghost'] }])).toThrow(/unknown joint/);
    expect(() => applyOps(s, [{ op: 'addParam', id: 'p', min: 1, max: 0 }])).toThrow(/greater than/);
    expect(() => applyOps(s, [{ op: 'addParam', id: 'p', step: 0 }])).toThrow(/step/);
    expect(() => applyOps(s, [{ op: 'addParam', id: 'p', drive: [{ target: 'nonsense' }] }])).toThrow(/bad drive target/);
    expect(() => applyOps(s, [{ op: 'addShape', node: 'Body', name: 'bad', move: [[99, 1, 0, 0]] }])).toThrow(/does not exist/);
    expect(() => applyOps(s, [{ op: 'addShape', node: 'Body', name: 'bad', positions: [[0, 0, 0]] }])).toThrow(/needs 4 vertices/);
    expect(() => applyOps(s, [{ op: 'addSwitch', id: 'x', node: 'Body' }])).toThrow(/no child nodes/);
    expect(() => applyOps(s, [{ op: 'addSwitch', id: 'x', node: 'Body', variants: { a: 'ghost' } }])).toThrow(/unknown node/);
    expect(JSON.stringify(s.rig)).toBe(before);
    const bad = barRig();
    bad.springs = [{ id: 's', joints: ['ghost'] }];
    bad.params = [{ id: 'p', min: 2, max: 1, step: -1, default: 0, drive: [{ target: 'shape:Body.missing' }] }];
    bad.shapes = [{ node: 99, name: 's', deltas: [[0, 1, 0, 0]] }];
    bad.switches = [{ id: 'x', node: 99, active: 'a', variants: { a: 99 } }];
    const rep = validateRig3d(bad, { model: modelOf() });
    expect(rep.ok).toBe(false);
    expect(rep.errors.map((e) => e.code)).toEqual(expect.arrayContaining(['spring-joint', 'param-range', 'bad-param-step', 'shape-node', 'switch-node', 'drive-target-unknown']));
    const anim = anim3d([{ id: 'bad', length: 10, tracks: [
      { target: 'param:missing', keys: [{ f: 0, v: 0 }] },
      { target: 'shape:Body.missing', keys: [{ f: 0, v: 0 }] },
      { target: 'switch:missing.active', keys: [{ f: 0, v: 'a' }] },
    ] }]);
    const av = validateAnim3d(anim, bad, modelOf());
    expect(av.errors.map((e) => e.code)).toEqual(expect.arrayContaining(['unknown-param', 'unknown-shape', 'unknown-switch']));
    // apply validates against raw glTF nodes before a model is loaded.
    const rawDoc = { nodes: [{ name: 'Body' }, { name: 'Eyes', children: [2, 3] }, { name: 'open' }, { name: 'shut' }] };
    const rawRig = { format: 'cosprite/rig3d@1', gltf: 'body.glb', skeleton: { joints: [], roles: {} }, ik: [], constraints: [], controls: [], switches: [{ id: 'eyes', node: 1, active: 'open' }] };
    expect(validateRig3d(rawRig, { model: rawDoc }).errors).toEqual([]);
    const noModel = { ...rawRig, shapes: [{ node: 0, name: 'smile', deltas: [[0, 0.1, 0, 0]] }], params: [{ id: 'smile', min: 0, max: 1, step: 0.1, default: 0, drive: [{ target: 'shape:Body.smile', map: [[0, 0], [1, 1]] }] }] };
    expect(validateRig3d(noModel).errors).toEqual([]);
  });

  it('loads older rig sidecars without the new optional parts', () => {
    const old = parseRig3d(JSON.stringify({
      format: 'cosprite/rig3d@1', gltf: 'body.glb',
      skeleton: { joints: barRig().skeleton.joints, roles: { root: 'base', hips: 'base' } },
      ik: [], constraints: [], controls: [], meta: {},
    }));
    expect(old.springs).toBeUndefined();
    expect(old.params).toBeUndefined();
    expect(old.shapes).toBeUndefined();
    expect(old.switches).toBeUndefined();
    expect(validateRig3d(old, { model: modelOf() }).ok).toBe(true);
    const text = stringifyRig3d(old);
    expect(text).not.toMatch(/"springs"|"params"|"shapes"|"switches"/);
    expect(parseRig3d(text)).toEqual(old);
    const pose = evaluatePose(prepareRig3d(modelOf(), old), { 'joint:base.rx': 90 });
    expect(pose.joints.tip.worldPos.map((v) => near(v))).toEqual([0, 0, 1]);
  });
});


describe('animated GLB export', () => {
  it('bakes every clip into glTF animations matching evaluated poses and preserves the model', () => {
    const model = modelOf();
    const glb = skinnedGLB();
    const rig = barRig();
    const anim = anim3d([cleanSpinClip(), bendClip()]);
    const originalDoc = JSON.parse(JSON.stringify(model.json));
    const beforeModel = JSON.stringify(model.json);
    const result = exportAnimatedGlb(model, rig, anim);
    expect(JSON.stringify(model.json)).toBe(beforeModel);
    expect(result.glb).toBe(result.bytes);
    const { json, bin } = parseGLB(result.glb);
    expect(result.glb).toBeInstanceOf(Uint8Array);
    expect(json.animations.map((a) => a.name)).toEqual(['spin', 'bend']);
    expect(result.clips.map((c) => c.id)).toEqual(['spin', 'bend']);

    for (const key of ['scene', 'scenes', 'nodes', 'meshes', 'materials', 'skins']) {
      expect(json[key]).toEqual(originalDoc[key]);
    }
    expect(json.accessors.slice(0, originalDoc.accessors.length)).toEqual(originalDoc.accessors);
    expect(json.bufferViews.slice(0, originalDoc.bufferViews.length)).toEqual(originalDoc.bufferViews);
    expect(Buffer.from(bin.subarray(0, model.bin.byteLength))).toEqual(Buffer.from(model.bin));
    validateAnimatedGlb(json, bin, 2);
    expect(validateMesh(loadMesh(result.glb)).ok).toBe(true);
    // Re-import through shared/mesh keeps the skinned geometry intact.
    const reimport = loadMesh(result.glb);
    expect(reimport.primitives[0].skinned).toBe(true);
    expect(reimport.primitives[0].skin.joints).toEqual([1, 2]);
    expect(Array.from(reimport.primitives[0].positions)).toEqual(Array.from(model.primitives[0].positions));

    const ctx = prepareRig3d(model, rig);
    for (const clip of anim.clips) {
      const animation = json.animations.find((a) => a.name === clip.id);
      const fps = clip.fps ?? anim.fps;
      const frames = [0, 1, 2, 3, 6, 12, 18, 23, 24];
      const poses = new Map(frames.map((f) => [f, evaluatePose(ctx, sampleClip(clip, f, { fps }))]));
      const times = readAccessor(json, animation.samplers[0].input, [bin]);
      expect(times).toHaveLength(25);
      for (let f = 0; f <= 24; f++) expect(times[f]).toBeCloseTo(f / fps, 5);
      for (const [node, jointId] of [[1, 'base'], [2, 'tip']]) {
        for (const [path, key] of [['translation', 't'], ['rotation', 'r'], ['scale', 's']]) {
          const channel = animationChannel(json, bin, animation, node, path);
          const comps = key === 'r' ? 4 : 3;
          for (const f of frames) {
            const expected = poses.get(f).joints[jointId][key];
            for (let c = 0; c < comps; c++) expect(channel.values[f * comps + c]).toBeCloseTo(expected[c], 5);
          }
        }
      }
    }
    // The spin clip turns base 90° about X at frame 6.
    const spin = json.animations.find((a) => a.name === 'spin');
    const spinRot = animationChannel(json, bin, spin, 1, 'rotation').values;
    expect(spinRot[6 * 4]).toBeCloseTo(Math.SQRT1_2, 5);
    expect(spinRot[6 * 4 + 3]).toBeCloseTo(Math.SQRT1_2, 5);
  });

  it('is deterministic and uses clip fps, length, loop wrap and evaluator constraints', () => {
    const model = modelOf();
    const rig = barRig();
    const loopClip = {
      id: 'loop', length: 12, loop: true, fps: 12,
      tracks: [{ target: 'joint:base.rx', keys: [{ f: 0, v: 0, interp: 'linear' }, { f: 12, v: 90, interp: 'linear' }] }],
    };
    const holdClip = {
      id: 'hold', length: 12, loop: false, fps: 12,
      tracks: [{ target: 'joint:base.rx', keys: [{ f: 0, v: 0, interp: 'linear' }, { f: 12, v: 90, interp: 'linear' }] }],
    };
    const anim = anim3d([loopClip, holdClip]);
    const a = exportAnimatedGlb(model, rig, anim);
    const b = exportAnimatedGlb(model, rig, anim);
    expect(Buffer.from(a.glb).equals(Buffer.from(b.glb))).toBe(true);
    const { json, bin } = parseGLB(a.glb);
    validateAnimatedGlb(json, bin, 2);
    for (const animation of json.animations) {
      const times = readAccessor(json, animation.samplers[0].input, [bin]);
      expect(Array.from(times)).toHaveLength(13);
      expect(times[0]).toBe(0);
      expect(times[12]).toBeCloseTo(1, 5); // 12 frames at 12 fps
    }
    const loopRot = animationChannel(json, bin, json.animations[0], 1, 'rotation').values;
    expect(loopRot[12 * 4]).toBeCloseTo(0, 5); // loop wraps frame 12 back to frame 0
    expect(loopRot[12 * 4 + 3]).toBeCloseTo(1, 5);
    const holdRot = animationChannel(json, bin, json.animations[1], 1, 'rotation').values;
    expect(holdRot[12 * 4]).toBeCloseTo(Math.SQRT1_2, 5); // non-loop clamps at 90°
    expect(holdRot[12 * 4 + 3]).toBeCloseTo(Math.SQRT1_2, 5);

    const limited = barRig();
    limited.constraints = [{ type: 'limit', joint: 'base', channel: 'rx', min: -30, max: 30 }];
    const limitedOut = exportAnimatedGlb(model, limited, anim3d([bendClip()]));
    const parsedLimited = parseGLB(limitedOut.glb);
    const limitedRot = animationChannel(parsedLimited.json, parsedLimited.bin, parsedLimited.json.animations[0], 1, 'rotation').values;
    expect(limitedRot[0]).toBeCloseTo(Math.sin(Math.PI / 12), 5);
    expect(limitedRot[3]).toBeCloseTo(Math.cos(Math.PI / 12), 5);
  });

  it('bakes spring follow-through against the evaluated timeline', () => {
    const res = applyOps(rigState(), [
      { op: 'addSpring', id: 'flop', joints: ['tip'], stiffness: 120, damping: 8, inertia: 0 },
      { op: 'addClip', id: 'kick', length: 30, loop: false },
      { op: 'setKey', clip: 'kick', target: 'joint:base.rx', keys: [{ f: 0, v: 0, interp: 'step' }, { f: 4, v: 60, interp: 'step' }, { f: 30, v: 60 }] },
    ]);
    const model = loadMesh(res.state.doc, { buffers: res.state.buffers });
    const out = exportAnimatedGlb(model, res.state.rig, res.state.anim);
    const { json, bin } = parseGLB(out.glb);
    const tipRot = animationChannel(json, bin, json.animations[0], 2, 'rotation').values;
    const rest = Array.from(tipRot.slice(0, 4));
    for (let i = 0; i < 4; i++) expect(rest[i]).toBeCloseTo([0, 0, 0, 1][i], 5);
    const kick = evaluateFrame(model, res.state.rig, res.state.anim, 'kick', 6);
    const lag = quatAngleDeg(kick.joints.tip.r, [0, 0, 0, 1]);
    expect(lag).toBeGreaterThan(1);
    const at6 = Array.from(tipRot.slice(6 * 4, 6 * 4 + 4));
    for (let i = 0; i < 4; i++) expect(at6[i]).toBeCloseTo(kick.joints.tip.r[i], 5);
    expect(quatAngleDeg(at6, [0, 0, 0, 1])).toBeGreaterThan(1);
    validateAnimatedGlb(json, bin, 2);
  });

  it('preserves materials, textures and embedded image bytes', () => {
    const glb = skinnedGLB({ textured: true });
    const model = loadMesh(glb);
    const rig = barRig();
    const anim = anim3d([bendClip()]);
    const result = exportAnimatedGlb(model, rig, anim);
    const original = parseGLB(glb);
    const { json, bin } = parseGLB(result.glb);
    for (const key of ['nodes', 'meshes', 'materials', 'textures', 'images', 'skins']) {
      expect(json[key]).toEqual(original.json[key]);
    }
    const reimport = loadMesh(result.glb);
    expect(validateMesh(reimport).ok).toBe(true);
    expect(reimport.materials[0].baseColorTexture).toBeTruthy();
    expect(Buffer.from(reimport.materials[0].baseColorTexture.image.bytes))
      .toEqual(Buffer.from(model.materials[0].baseColorTexture.image.bytes));
    validateAnimatedGlb(json, bin, 2);
  });

  it('selects clips and reports clear rest-pose and no-clip errors', () => {
    const model = modelOf();
    const rig = barRig();
    const anim = anim3d([cleanSpinClip(), bendClip()]);
    const only = exportAnimatedGlb(model, rig, anim, { clips: ['bend'] });
    const parsed = parseGLB(only.glb);
    expect(parsed.json.animations.map((a) => a.name)).toEqual(['bend']);
    expect(selectExportClips(anim, ['bend']).clips.map((c) => c.id)).toEqual(['bend']);
    const named = anim3d([{ ...cleanSpinClip('s'), name: 'Spin Name' }]);
    expect(parseGLB(exportAnimatedGlb(model, rig, named, { clips: ['Spin Name'] }).glb).json.animations[0].name).toBe('Spin Name');
    const codeOf = (fn) => { try { fn(); return null; } catch (e) { return e.code; } };
    expect(codeOf(() => exportAnimatedGlb(model, rig, anim, { clips: ['nope'] }))).toBe('unknown-clip');
    expect(() => exportAnimatedGlb(model, rig, anim, { clips: ['nope'] })).toThrow(/no clip "nope".*bend/);
    expect(codeOf(() => exportAnimatedGlb(model, rig, null))).toBe('no-clips');
    expect(() => exportAnimatedGlb(model, rig, anim3d([]))).toThrow(/no animation clips to export/);
    expect(codeOf(() => exportAnimatedGlb(model, null, anim))).toBe('no-rig');
    expect(() => exportAnimatedGlb(model, { ...rig, skeleton: { joints: [], roles: {} } }, anim)).toThrow(/at least one joint/);
    expect(() => exportAnimatedGlb(model, rig, anim, { clips: [] })).toThrow(/no clips selected/);
  });
});

describe('bin/rig3d.mjs CLI', () => {
  it('prints info for a model with rig and clips', () => {
    const dir = tmp();
    const { glb } = writeProject(dir);
    const res = runCli(['info', glb, '--json']);
    expect(res.status).toBe(0);
    const info = JSON.parse(res.stdout);
    expect(info.format).toBe('glb');
    expect(info.rig.format).toBe('cosprite/rig3d@1');
    expect(info.rig.joints.map((j) => j.id)).toEqual(['base', 'tip']);
    expect(info.anim.clips.map((c) => c.id)).toEqual(['bend', 'spin', 'broken']);
  });

  it('applies ops atomically and leaves files byte-identical when an op fails', () => {
    const dir = tmp();
    const { glb, rig, anim } = writeProject(dir);
    const beforeRig = fs.readFileSync(rig);
    const beforeAnim = fs.readFileSync(anim);
    const badOps = path.join(dir, 'bad.json');
    fs.writeFileSync(badOps, JSON.stringify([
      { op: 'setKey', clip: 'missing', target: 'joint:base.rx', keys: [{ f: 0, v: 0 }] },
    ]));
    const bad = runCli(['apply', glb, badOps]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/op 0 \(setKey\): unknown clip "missing"/);
    expect(fs.readFileSync(rig).equals(beforeRig)).toBe(true);
    expect(fs.readFileSync(anim).equals(beforeAnim)).toBe(true);

    const ops = path.join(dir, 'ops.json');
    fs.writeFileSync(ops, JSON.stringify([
      { op: 'addClip', id: 'idle', length: 24, loop: true },
      { op: 'setKey', clip: 'idle', target: 'joint:base.rx', keys: [{ f: 0, v: 0 }, { f: 24, v: 0 }] },
      { op: 'addJoint', id: 'extra', parent: 'tip', bind: { t: [0, 1, 0] } },
    ]));
    const ok = runCli(['apply', glb, ops]);
    expect(ok.status).toBe(0);
    const out = JSON.parse(ok.stdout);
    expect(out.wrote.rig).toBe(rig);
    expect(out.wrote.anim).toBe(anim);
    expect(JSON.parse(fs.readFileSync(rig, 'utf8')).skeleton.joints.map((j) => j.id)).toEqual(['base', 'tip', 'extra']);
    const clips = JSON.parse(fs.readFileSync(anim, 'utf8')).clips.map((c) => c.id);
    expect(clips).toContain('idle');
    expect(JSON.parse(ok.stdout).checks.rig.ok).toBe(true);
  });

  it('analyzes clips and flags the broken loop while passing the clean one', () => {
    const dir = tmp();
    const { glb } = writeProject(dir);
    const bad = runCli(['analyze', glb, '--clip', 'broken', '--json']);
    expect(bad.status).toBe(0);
    const badRep = JSON.parse(bad.stdout);
    expect(badRep.ok).toBe(true);
    expect(badRep.warnings.map((w) => w.code)).toContain('loop-seam');
    expect(badRep.clips.broken.loopSeam.poseDeg).toBeCloseTo(90, 4);
    const clean = runCli(['analyze', glb, '--clip', 'spin', '--json']);
    expect(clean.status).toBe(0);
    expect(JSON.parse(clean.stdout).warnings).toEqual([]);
    const missing = runCli(['analyze', glb, '--clip', 'nope']);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/no clip "nope"/);
  });

  it('analyze exits 1 when the skeleton or weights have errors', () => {
    const dir = tmp();
    const { glb } = writeProject(dir);
    const badRig = path.join(dir, 'bad.rig3d.json');
    const rig = barRig();
    rig.skeleton.joints[1].parent = 'ghost';
    fs.writeFileSync(badRig, JSON.stringify(rig));
    const res = runCli(['analyze', glb, '--rig', badRig]);
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/parent-unknown/);
  });

  it('renders a posed frame and contact sheets deterministically', () => {
    const dir = tmp();
    const { glb } = writeProject(dir);
    const outA = path.join(dir, 'frameA.png');
    const outB = path.join(dir, 'frameB.png');
    const a = runCli(['render', glb, outA, '--clip', 'bend', '--frame', '12', '--size', '32']);
    expect(a.status).toBe(0);
    const b = runCli(['render', glb, outB, '--clip', 'bend', '--frame', '12', '--size', '32']);
    expect(b.status).toBe(0);
    expect(fs.readFileSync(outA).equals(fs.readFileSync(outB))).toBe(true);
    const png = PNG.sync.read(fs.readFileSync(outA));
    expect(png.width).toBeGreaterThan(0);
    expect(png.height).toBeGreaterThan(0);
    const sheet = path.join(dir, 'sheet.png');
    const s = runCli(['render', glb, sheet, '--clip', 'bend', '--sheets', '--every', '6', '--size', '24']);
    expect(s.status).toBe(0);
    const spng = PNG.sync.read(fs.readFileSync(sheet));
    expect(spng.width).toBeGreaterThan(png.width);
    const rest = path.join(dir, 'rest.png');
    const r = runCli(['render', glb, rest, '--clip', 'spin', '--frame', '0', '--size', '32']);
    expect(r.status).toBe(0);
    // The 90° bent bar is visibly different from the rest pose.
    expect(fs.readFileSync(outA).equals(fs.readFileSync(rest))).toBe(false);
  });

  it('renders deterministic non-empty onion and trails PNGs, including contact sheets', () => {
    const dir = tmp();
    const { glb } = writeProject(dir);
    const nonEmpty = (png) => png.data.some((v, i) => i % 4 === 3 && v > 0);

    const onionA = path.join(dir, 'onionA.png');
    const onionB = path.join(dir, 'onionB.png');
    const onionArgs = ['render', glb, onionA, '--clip', 'spin', '--frame', '9', '--onion', '--before', '2', '--after', '1', '--every', '1', '--size', '32'];
    expect(runCli(onionArgs).status).toBe(0);
    expect(runCli([...onionArgs.slice(0, 2), onionB, ...onionArgs.slice(3)]).status).toBe(0);
    expect(fs.readFileSync(onionA).equals(fs.readFileSync(onionB))).toBe(true);
    const opng = PNG.sync.read(fs.readFileSync(onionA));
    expect(opng.width).toBe(32);
    expect(opng.height).toBe(32);
    expect(nonEmpty(opng)).toBe(true);
    const plainOnion = path.join(dir, 'plain-onion.png');
    expect(runCli(['render', glb, plainOnion, '--clip', 'spin', '--frame', '9', '--size', '32', '--views', 'front']).status).toBe(0);
    expect(fs.readFileSync(onionA).equals(fs.readFileSync(plainOnion))).toBe(false);

    const trailsA = path.join(dir, 'trailsA.png');
    const trailsB = path.join(dir, 'trailsB.png');
    const trailArgs = ['render', glb, trailsA, '--clip', 'spin', '--trails', '--from', '0', '--to', '24', '--every', '2', '--joints', 'tip', '--size', '48'];
    expect(runCli(trailArgs).status).toBe(0);
    expect(runCli([...trailArgs.slice(0, 2), trailsB, ...trailArgs.slice(3)]).status).toBe(0);
    expect(fs.readFileSync(trailsA).equals(fs.readFileSync(trailsB))).toBe(true);
    const tpng = PNG.sync.read(fs.readFileSync(trailsA));
    expect(tpng.width).toBe(48);
    expect(tpng.height).toBe(48);
    expect(nonEmpty(tpng)).toBe(true);
    const plainTrails = path.join(dir, 'plain-trails.png');
    expect(runCli(['render', glb, plainTrails, '--clip', 'spin', '--frame', '0', '--size', '48', '--views', 'front']).status).toBe(0);
    expect(fs.readFileSync(trailsA).equals(fs.readFileSync(plainTrails))).toBe(false);

    const onionSheet = path.join(dir, 'onion-sheet.png');
    const os = runCli(['render', glb, onionSheet, '--clip', 'spin', '--onion', '--sheets', '--from', '0', '--to', '12', '--every', '6', '--before', '1', '--after', '0', '--ghost-every', '2', '--columns', '2', '--size', '24']);
    expect(os.status).toBe(0);
    const ospng = PNG.sync.read(fs.readFileSync(onionSheet));
    expect(ospng.width).toBe(48);
    expect(ospng.height).toBe(48);
    expect(nonEmpty(ospng)).toBe(true);

    const trailsSheet = path.join(dir, 'trails-sheet.png');
    const ts = runCli(['render', glb, trailsSheet, '--clip', 'spin', '--trails', '--sheets', '--from', '0', '--to', '12', '--every', '6', '--joints', 'tip', '--size', '24', '--columns', '3']);
    expect(ts.status).toBe(0);
    const tspng = PNG.sync.read(fs.readFileSync(trailsSheet));
    expect(tspng.width).toBe(72);
    expect(tspng.height).toBe(24);
    expect(nonEmpty(tspng)).toBe(true);
  });

  it('renders textures by default and flat with --no-texture', () => {
    const dir = tmp();
    const { glb } = writeProject(dir, { textured: true });
    const plainDir = tmp();
    const plain = writeProject(plainDir).glb;
    const on = path.join(dir, 'tex-on.png');
    const off = path.join(dir, 'tex-off.png');
    const base = path.join(dir, 'tex-base.png');
    const a = runCli(['render', glb, on, '--clip', 'spin', '--frame', '0', '--size', '32', '--texture']);
    const b = runCli(['render', glb, off, '--clip', 'spin', '--frame', '0', '--size', '32', '--no-texture']);
    const c = runCli(['render', plain, base, '--clip', 'spin', '--frame', '0', '--size', '32']);
    expect(a.status).toBe(0);
    expect(b.status).toBe(0);
    expect(b.stderr).toBe('');
    expect(c.status).toBe(0);
    expect(fs.readFileSync(on).equals(fs.readFileSync(off))).toBe(false);
    expect(fs.readFileSync(off).equals(fs.readFileSync(base))).toBe(true);
  });

  it('solves a three-bone IK chain through apply, analyze and render', () => {
    const dir = tmp();
    const glb = path.join(dir, 'body.glb');
    const rig = path.join(dir, 'body.rig3d.json');
    const anim = path.join(dir, 'body.anim3d.json');
    fs.writeFileSync(glb, skinnedGLB());
    const rigDoc = chainRig();
    rigDoc.skeleton.joints = rigDoc.skeleton.joints.filter((j) => j.id !== 'look');
    for (const [id, node] of [['root', 1], ['mid', 2], ['tip', 0]]) rigDoc.skeleton.joints.find((j) => j.id === id).node = node;
    fs.writeFileSync(rig, JSON.stringify(rigDoc, null, 2));
    fs.writeFileSync(anim, JSON.stringify(anim3d([{ id: 'hold', length: 2, loop: false, tracks: [] }]), null, 2));

    const ops = path.join(dir, 'ops.json');
    fs.writeFileSync(ops, JSON.stringify([
      { op: 'addIK', id: 'chain', joints: ['root', 'mid', 'tip'], target: [2, 2, 0], bend: [0, 0, 1] },
      { op: 'addConstraint', type: 'limit', joint: 'mid', channel: 'rx', min: -180, max: 180 },
    ]));
    const applied = runCli(['apply', glb, ops]);
    expect(applied.status).toBe(0);
    const appliedOut = JSON.parse(applied.stdout);
    expect(appliedOut.checks.rig.ok).toBe(true);
    const written = JSON.parse(fs.readFileSync(rig, 'utf8'));
    expect(written.ik[0]).toMatchObject({ id: 'chain', joints: ['root', 'mid', 'tip'], target: [2, 2, 0], bend: [0, 0, 1] });
    expect(written.constraints[0]).toMatchObject({ type: 'limit', joint: 'mid', channel: 'rx' });

    const analyzed = runCli(['analyze', glb, '--clip', 'hold', '--json']);
    expect(analyzed.status).toBe(0);
    const report = JSON.parse(analyzed.stdout);
    expect(report.ok).toBe(true);
    expect(report.clips.hold.ik.chain).toMatchObject({ frames: 3, reached: 3, missed: 0 });
    expect(report.warnings.filter((w) => w.code === 'ik-reach')).toEqual([]);

    const out = path.join(dir, 'chain.png');
    const rendered = runCli(['render', glb, out, '--clip', 'hold', '--size', '32']);
    expect(rendered.status).toBe(0);
    expect(fs.existsSync(out)).toBe(true);
  });

  it('renders a PNG frame folder from evaluated poses deterministically', () => {
    const dir = tmp();
    const { glb } = writeProject(dir);
    const outDir = path.join(dir, 'frames');
    const res = runCli(['render', glb, outDir, '--clip', 'bend', '--from', '0', '--to', '2', '--size', '32']);
    expect(res.status).toBe(0);
    expect(res.stderr).toBe('');
    const names = fs.readdirSync(outDir).sort();
    expect(names).toEqual(['frame_0000.png', 'frame_0001.png', 'frame_0002.png']);
    // The 90° bend clip evaluates to the same pose the shared evaluator gives; the front view
    // matches renderFourView byte for byte when every frame has the same bounds.
    const pose = evaluateFrame(modelOf(), barRig(), anim3d([bendClip()]), 'bend', 1).model;
    const expected = renderFourView(pose, { size: 32, views: ['front'] });
    for (const name of names) expect(fs.readFileSync(path.join(outDir, name)).equals(expected)).toBe(true);
    // A folder given with a trailing slash writes the same deterministic bytes.
    const outDir2 = path.join(dir, 'frames2');
    const again = runCli(['render', glb, outDir2 + '/', '--clip', 'bend', '--from', '0', '--to', '2', '--size', '32']);
    expect(again.status).toBe(0);
    for (const name of names) expect(fs.readFileSync(path.join(outDir2, name)).equals(fs.readFileSync(path.join(outDir, name)))).toBe(true);
    // Animation flags reach the shared renderer: white background and flat colours.
    const whiteDir = path.join(dir, 'white');
    const white = runCli(['render', glb, whiteDir, '--clip', 'bend', '--from', '0', '--to', '0', '--size', '32', '--background', '#ffffff', '--no-texture']);
    expect(white.status).toBe(0);
    const flat = renderFourView(pose, { size: 32, views: ['front'], background: '#ffffff', textures: false });
    expect(fs.readFileSync(path.join(whiteDir, 'frame_0000.png')).equals(flat)).toBe(true);
  });

  it('collects loop frames deterministically: a looping clip omits the duplicate end frame', () => {
    const dir = tmp();
    const { glb } = writeProject(dir);
    const outDir = path.join(dir, 'spin');
    const res = runCli(['render', glb, outDir, '--clip', 'spin', '--size', '16']);
    expect(res.status).toBe(0);
    const names = fs.readdirSync(outDir).sort();
    expect(names.length).toBe(24);
    expect(names[0]).toBe('frame_0000.png');
    expect(names[23]).toBe('frame_0023.png');
    // A full spin changes pose between frame 0 and frame 6 (quarter turn).
    expect(fs.readFileSync(path.join(outDir, 'frame_0000.png')).equals(fs.readFileSync(path.join(outDir, 'frame_0006.png')))).toBe(false);
    // An explicit range writes exactly the requested inclusive frames, deterministically.
    const rangeDir = path.join(dir, 'range');
    const rangeAgainDir = path.join(dir, 'range2');
    const range = runCli(['render', glb, rangeDir, '--clip', 'spin', '--from', '2', '--to', '4', '--size', '16']);
    const rangeAgain = runCli(['render', glb, rangeAgainDir, '--clip', 'spin', '--from', '2', '--to', '4', '--size', '16']);
    expect(range.status).toBe(0);
    expect(rangeAgain.status).toBe(0);
    expect(fs.readdirSync(rangeDir).sort()).toEqual(['frame_0000.png', 'frame_0001.png', 'frame_0002.png']);
    for (const name of fs.readdirSync(rangeDir)) {
      expect(fs.readFileSync(path.join(rangeAgainDir, name)).equals(fs.readFileSync(path.join(rangeDir, name)))).toBe(true);
    }
    expect(fs.readFileSync(path.join(rangeDir, 'frame_0000.png')).equals(fs.readFileSync(path.join(rangeDir, 'frame_0001.png')))).toBe(false);
  });

  it('renders an animated GIF with gifenc without ffmpeg and writes it deterministically', () => {
    const dir = tmp();
    const { glb } = writeProject(dir);
    const emptyPath = path.join(dir, 'empty-path');
    fs.mkdirSync(emptyPath);
    const env = { ...process.env, PATH: emptyPath };
    const outA = path.join(dir, 'spin.gif');
    const outB = path.join(dir, 'spin2.gif');
    const args = (out) => ['render', glb, out, '--clip', 'spin', '--from', '0', '--to', '3', '--size', '16', '--fps', '10'];
    const a = spawnSync(process.execPath, [CLI, ...args(outA)], { encoding: 'utf8', env });
    expect(a.status).toBe(0);
    expect(a.stderr).toBe('');
    const bufA = fs.readFileSync(outA);
    expect(readGif(bufA)).toEqual({ width: 16, height: 16, frames: 4, delays: [100, 100, 100, 100], transparent: true });
    const b = spawnSync(process.execPath, [CLI, ...args(outB)], { encoding: 'utf8', env });
    expect(b.status).toBe(0);
    expect(bufA.equals(fs.readFileSync(outB))).toBe(true);
  });

  it('renders an animated MP4 when ffmpeg is present and fails clearly without it', () => {
    const dir = tmp();
    const { glb } = writeProject(dir);
    const emptyPath = path.join(dir, 'empty-path');
    fs.mkdirSync(emptyPath);
    const missingOut = path.join(dir, 'missing.mp4');
    const missing = spawnSync(process.execPath, [CLI, 'render', glb, missingOut, '--clip', 'spin', '--from', '0', '--to', '1', '--size', '16'], {
      encoding: 'utf8', env: { ...process.env, PATH: emptyPath },
    });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/MP4 needs ffmpeg on PATH; render a \.gif or a PNG folder/);
    expect(fs.existsSync(missingOut)).toBe(false);
    if (!ffmpegAvailable) return;
    const out = path.join(dir, 'spin.mp4');
    const res = runCli(['render', glb, out, '--clip', 'spin', '--from', '0', '--to', '3', '--size', '32', '--fps', '12']);
    expect(res.status).toBe(0);
    expect(res.stderr).toBe('');
    expect(fs.statSync(out).size).toBeGreaterThan(100);
    const dec = spawnSync('ffmpeg', ['-v', 'error', '-i', out, '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', '-'], { maxBuffer: 1 << 24 });
    expect(dec.status).toBe(0);
    const frame = PNG.sync.read(dec.stdout);
    expect([frame.width, frame.height]).toEqual([32, 32]);
    const all = spawnSync('ffmpeg', ['-v', 'error', '-i', out, '-f', 'null', '-'], { encoding: 'utf8' });
    expect(all.status).toBe(0);
  });

  it('reports springs, params, shapes and switches in info and analyze', () => {
    const dir = tmp();
    const res = applyOps(rigState(), [
      { op: 'addShape', node: 'Body', name: 'smile', move: [[2, 0.25, 0, 0]] },
      { op: 'addParam', id: 'smile', min: 0, max: 1, step: 0.25, default: 0, drive: [{ target: 'shape:Body.smile', map: [[0, 0], [1, 1]] }] },
      { op: 'addSpring', id: 'flop', joints: ['tip'], stiffness: 120, damping: 8 },
      { op: 'addClip', id: 'demo', length: 12, loop: false },
      { op: 'setKey', clip: 'demo', target: 'param:smile', keys: [{ f: 0, v: 0, interp: 'linear' }, { f: 12, v: 1, interp: 'linear' }] },
    ]);
    const glb = path.join(dir, 'body.glb');
    const rig = path.join(dir, 'body.rig3d.json');
    const anim = path.join(dir, 'body.anim3d.json');
    fs.writeFileSync(glb, skinnedGLB());
    fs.writeFileSync(rig, stringifyRig3d(res.state.rig));
    fs.writeFileSync(anim, stringifyAnim3d(res.state.anim));
    const info = runCli(['info', glb, '--json']);
    expect(info.status).toBe(0);
    const infoJson = JSON.parse(info.stdout);
    expect(infoJson.rig.springs.map((s) => s.id)).toEqual(['flop']);
    expect(infoJson.rig.params).toEqual([expect.objectContaining({ id: 'smile', min: 0, max: 1, step: 0.25, default: 0 })]);
    expect(infoJson.rig.shapes[0]).toMatchObject({ node: 0, name: 'smile' });
    const helpInfo = runCli(['info', glb]);
    expect(helpInfo.status).toBe(0);
    expect(helpInfo.stdout).toMatch(/springs.*params.*shapes.*switches/);
    expect(helpInfo.stdout).toMatch(/param smile/);
    expect(helpInfo.stdout).toMatch(/shape 0\.smile/);
    const an = runCli(['analyze', glb, '--json']);
    expect(an.status).toBe(0);
    const rep = JSON.parse(an.stdout);
    expect(rep.ok).toBe(true);
    expect(rep.skeleton).toMatchObject({ springs: 1, params: 1, shapes: 1, switches: 0 });
    expect(rep.springs.map((s) => s.id)).toEqual(['flop']);
    expect(rep.params.map((p) => p.id)).toEqual(['smile']);
    expect(rep.clips.demo.warnings).toEqual([]);
    const human = runCli(['analyze', glb]);
    expect(human.stdout).toMatch(/rig parts: 1 springs, 1 params, 1 shapes, 0 switches/);
    expect(human.stdout).toMatch(/spring flop/);
    const help = runCli(['help']);
    expect(help.stdout).toMatch(/addSpring/);
    expect(help.stdout).toMatch(/shape:<node>\.<name>/);
  });

  it('exports animated GLBs from the CLI deterministically and keeps static exports unchanged', () => {
    const dir = tmp();
    const { glb } = writeProject(dir);
    const before = fs.readFileSync(glb);
    expect(parseGLB(before).json.animations).toBeUndefined();
    const outA = path.join(dir, 'outA.glb');
    const res = runCli(['export', glb, outA, '--clip', 'bend']);
    expect(res.status).toBe(0);
    expect(fs.readFileSync(glb).equals(before)).toBe(true);
    const parsed = parseGLB(fs.readFileSync(outA));
    expect(parsed.json.animations.map((a) => a.name)).toEqual(['bend']);
    expect(parsed.json.animations[0].channels).toHaveLength(6);
    validateAnimatedGlb(parsed.json, parsed.bin, 2);
    expect(validateMesh(loadMesh(fs.readFileSync(outA))).ok).toBe(true);

    const outB = path.join(dir, 'outB.glb');
    expect(runCli(['export', glb, outB, '--clip', 'bend']).status).toBe(0);
    expect(fs.readFileSync(outA).equals(fs.readFileSync(outB))).toBe(true);

    const allOut = path.join(dir, 'all.glb');
    const all = runCli(['export', glb, allOut, '--json']);
    expect(all.status).toBe(0);
    expect(JSON.parse(all.stdout).clips.map((c) => c.id)).toEqual(['bend', 'spin', 'broken']);
    expect(parseGLB(fs.readFileSync(allOut)).json.animations.map((a) => a.name)).toEqual(['bend', 'spin', 'broken']);

    const multiOut = path.join(dir, 'multi.glb');
    const multi = runCli(['export', glb, multiOut, '--clip', 'spin', '--clip', 'bend']);
    expect(multi.status).toBe(0);
    expect(parseGLB(fs.readFileSync(multiOut)).json.animations.map((a) => a.name)).toEqual(['spin', 'bend']);
    const multiListOut = path.join(dir, 'multi-list.glb');
    const multiList = runCli(['export', glb, multiListOut, '--clip', 'spin', 'bend']);
    expect(multiList.status).toBe(0);
    expect(parseGLB(fs.readFileSync(multiListOut)).json.animations.map((a) => a.name)).toEqual(['spin', 'bend']);

    const bad = runCli(['export', glb, path.join(dir, 'bad.glb'), '--clip', 'nope']);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/no clip "nope"/);
    expect(fs.existsSync(path.join(dir, 'bad.glb'))).toBe(false);

    const opsFile = path.join(dir, 'noop.json');
    fs.writeFileSync(opsFile, '[]');
    const staticOut = path.join(dir, 'static.glb');
    expect(runCli(['apply', glb, opsFile, '--out', staticOut]).status).toBe(0);
    expect(parseGLB(fs.readFileSync(staticOut)).json.animations).toBeUndefined();
  });

  it('reports a clear missing rig or no-clip message for export', () => {
    const dir = tmp();
    const { glb } = writeProject(dir);
    const noRig = runCli(['export', glb, path.join(dir, 'a.glb'), '--rig', path.join(dir, 'missing.rig3d.json')]);
    expect(noRig.status).toBe(1);
    expect(noRig.stderr).toMatch(/no rig file found/);
    expect(fs.existsSync(path.join(dir, 'a.glb'))).toBe(false);
    const noAnim = runCli(['export', glb, path.join(dir, 'b.glb'), '--anim', path.join(dir, 'missing.anim3d.json')]);
    expect(noAnim.status).toBe(1);
    expect(noAnim.stderr).toMatch(/no clips to export/);
    expect(noAnim.stderr).toMatch(/rest pose/);
    expect(fs.existsSync(path.join(dir, 'b.glb'))).toBe(false);
    const emptyAnim = path.join(dir, 'empty.anim3d.json');
    fs.writeFileSync(emptyAnim, JSON.stringify(anim3d([])));
    const empty = runCli(['export', glb, path.join(dir, 'c.glb'), '--anim', emptyAnim]);
    expect(empty.status).toBe(1);
    expect(empty.stderr).toMatch(/no clips to export/);
  });

  it('fails clearly on a missing rig or malformed ops file', () => {
    const dir = tmp();
    const { glb } = writeProject(dir);
    const noRig = runCli(['render', glb, path.join(dir, 'x.png'), '--rig', path.join(dir, 'missing.rig3d.json')]);
    expect(noRig.status).toBe(1);
    expect(noRig.stderr).toMatch(/rig file not found/);
    const badJson = path.join(dir, 'notjson.json');
    fs.writeFileSync(badJson, '{oops');
    const res = runCli(['apply', glb, badJson]);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/error:/);
  });
});

describe('rig3d motion library, styles and acting tools', () => {
  it('generates role-driven motions deterministically and validates them', () => {
    const state = faceRigState();
    const rig = state.rig;
    const model = loadMesh(state.doc, { buffers: state.buffers });
    const specs = {
      idle: {}, breathe: {}, blink: { length: 48 }, talk: { text: 'Hello there', length: 40 },
      walk: { length: 24 }, wave: { side: 'r' }, nod: {}, headTurn: {}, shrug: {}, jump: {}, take: {}, point: { side: 'l' },
    };
    expect(Object.keys(MOTIONS)).toEqual(expect.arrayContaining(Object.keys(specs)));
    const clips = [];
    for (const [type, opts] of Object.entries(specs)) {
      const a = makeMotion(rig, type, { fps: 24, ...opts, id: type });
      const b = makeMotion(rig, type, { fps: 24, ...opts, id: type });
      expect(a).toEqual(b);
      expect(a.length).toBeGreaterThan(0);
      expect(a.tracks.length).toBeGreaterThan(0);
      for (const tr of a.tracks) {
        expect(tr.target).toMatch(/^(joint:[^.]+\.(rx|ry|rz|tx|ty|tz|sx|sy|sz)|param:.+|shape:.+|switch:.+)$/);
        expect(tr.keys.length).toBeGreaterThan(0);
        for (const k of tr.keys) {
          expect(Number.isFinite(k.f)).toBe(true);
          expect(k.f).toBeGreaterThanOrEqual(0);
          expect(k.f).toBeLessThanOrEqual(a.length);
          expect(Object.keys(k).every((key) => ['f', 'v', 'ease', 'interp'].includes(key))).toBe(true);
        }
      }
      clips.push(a);
    }
    expect(validateAnim3d(anim3d(clips), rig, model).errors).toEqual([]);
    const byType = Object.fromEntries(clips.map((c) => [c.id, c]));
    const targets = (clip) => clip.tracks.map((t) => t.target);

    expect(targets(byType.idle)).toEqual(expect.arrayContaining([
      'joint:hips.ty', 'joint:spine.sy', 'joint:head.rz', 'joint:upperarm_l.rz', 'joint:forearm_r.rz',
    ]));
    expect(byType.breathe.tracks.map((t) => t.target)).toEqual(targets(byType.idle));

    const blink = byType.blink.tracks.find((t) => t.target === 'param:blink');
    expect(blink.keys.some((k) => k.v === 1 && k.interp === 'linear')).toBe(true);
    expect(blink.keys[0]).toMatchObject({ f: 0, v: 0 });
    expect(blink.keys[blink.keys.length - 1].v).toBe(0);

    expect(targets(byType.talk)).toEqual(expect.arrayContaining(['shape:Cube.mouth', 'joint:head.rx', 'param:brows']));
    const mouth = byType.talk.tracks.find((t) => t.target === 'shape:Cube.mouth');
    expect(mouth.keys.some((k) => k.v > 0)).toBe(true);
    expect(mouth.keys[0].v).toBe(0);
    expect(mouth.keys[mouth.keys.length - 1].v).toBe(0);

    const walk = byType.walk;
    expect(walk.loop).toBe(true);
    expect(targets(walk)).toEqual(expect.arrayContaining([
      'joint:foot_ctrl_l.tz', 'joint:foot_ctrl_l.ty', 'joint:foot_ctrl_r.tz', 'joint:foot_ctrl_r.ty',
      'joint:hips.ty', 'joint:upperarm_l.rx', 'joint:upperarm_r.rx', 'joint:head.rz',
    ]));
    for (const tr of walk.tracks) expect(tr.keys[tr.keys.length - 1].v).toBeCloseTo(tr.keys[0].v, 6);

    const wave = byType.wave;
    expect(wave.length).toBe(60);
    const upperWave = wave.tracks.find((t) => t.target === 'joint:upperarm_r.rz');
    expect(upperWave.keys.some((k) => Math.abs(k.v - -118) < 1e-4)).toBe(true);
    expect(wave.tracks.find((t) => t.target === 'joint:hand_r.rz').modifiers[0]).toMatchObject({ type: 'sine' });

    const nod = byType.nod.tracks.find((t) => t.target === 'joint:head.rx');
    expect(nod.keys.find((k) => k.f === 7)).toMatchObject({ v: 10, ease: 'snap' });

    expect(byType.headTurn.tracks.find((t) => t.target === 'param:head_turn').keys).toEqual([
      { f: 0, v: 0, ease: 'inOut' }, { f: 16, v: 1 },
    ]);
    expect(byType.headTurn.tracks.find((t) => t.target === 'joint:head.rx').keys.find((k) => k.f === 8).v).toBe(6);

    const shrugL = byType.shrug.tracks.find((t) => t.target === 'joint:upperarm_l.rz');
    const shrugR = byType.shrug.tracks.find((t) => t.target === 'joint:upperarm_r.rz');
    expect(shrugL.keys.some((k) => k.v === 18)).toBe(true);
    expect(shrugR.keys.some((k) => k.v === -15.3)).toBe(true);

    const jumpRoot = byType.jump.tracks.find((t) => t.target === 'joint:root.ty');
    expect(Math.max(...jumpRoot.keys.map((k) => k.v))).toBeGreaterThan(0.2);
    expect(Math.min(...byType.jump.tracks.find((t) => t.target === 'joint:hips.ty').keys.map((k) => k.v))).toBeLessThan(-0.05);

    expect(Math.min(...byType.take.tracks.find((t) => t.target === 'joint:hips.ty').keys.map((k) => k.v))).toBeLessThan(0);
    expect(Math.max(...byType.take.tracks.find((t) => t.target === 'joint:spine.sy').keys.map((k) => k.v))).toBe(1.15);
    expect(byType.take.tracks.some((t) => t.target === 'param:brows')).toBe(true);
    expect(byType.take.tracks.some((t) => t.target === 'joint:forearm_r.rz')).toBe(true);

    const point = byType.point.tracks.find((t) => t.target === 'joint:upperarm_l.rz');
    expect(point.keys.some((k) => k.v === 85 && k.ease === 'overshoot')).toBe(true);
    expect(() => makeMotion(rig, 'moonwalk')).toThrow(/unknown motion "moonwalk".*Motions:/);
  });

  it('evaluates parameter-driven blink and shape-driven talk through the rig', () => {
    const state = faceRigState();
    const res = applyOps(state, [
      { op: 'motion', clip: 'blink', type: 'blink', length: 48, seed: 3, doubleChance: 0 },
      { op: 'motion', clip: 'talk', type: 'talk', text: 'Hello Bob!', length: 36 },
    ]);
    const model = loadMesh(res.state.doc, { buffers: res.state.buffers });
    expect(validateAnim3d(res.state.anim, res.state.rig, model).ok).toBe(true);
    const blink = findClip(res.state.anim, 'blink');
    const closed = blink.tracks[0].keys.reduce((best, k) => (k.v > best.v ? k : best), blink.tracks[0].keys[0]);
    expect(closed.v).toBe(1);
    const closedPose = evaluateFrame(model, res.state.rig, res.state.anim, 'blink', closed.f);
    expect(closedPose.params.blink).toBeCloseTo(1, 6);
    expect(closedPose.shapes['0.blink']).toBeCloseTo(1, 6);
    const restPose = evaluateFrame(model, res.state.rig, res.state.anim, 'blink', 0);
    expect(restPose.params.blink).toBe(0);
    expect(restPose.shapes['0.blink'] ?? 0).toBe(0);
    expect(closedPose.model.primitives[0].positions[1] - restPose.model.primitives[0].positions[1]).toBeCloseTo(0.1, 4);

    const talk = findClip(res.state.anim, 'talk');
    const mouth = talk.tracks.find((t) => t.target === 'shape:Cube.mouth');
    const open = mouth.keys.reduce((best, k) => (k.v > best.v ? k : best), mouth.keys[0]);
    expect(open.v).toBeGreaterThan(0);
    const openPose = evaluateFrame(model, res.state.rig, res.state.anim, 'talk', open.f);
    expect(openPose.shapes['0.mouth']).toBeGreaterThan(0);
  });

  it('runs body motions without face or parameter roles and rejects missing face roles', () => {
    const base = bipedState();
    const body = ['idle', 'breathe', 'walk', 'wave', 'nod', 'headTurn', 'shrug', 'jump', 'take', 'point'];
    const ops = body.map((type) => ({ op: 'motion', clip: type, type }));
    const res = applyOps(base, ops);
    expect(res.results).toEqual(body);
    const model = loadMesh(res.state.doc, { buffers: res.state.buffers });
    expect(validateAnim3d(res.state.anim, res.state.rig, model).errors).toEqual([]);
    for (const type of body) expect(findClip(res.state.anim, type).tracks.length).toBeGreaterThan(0);
    expect(findClip(res.state.anim, 'headTurn').tracks.map((t) => t.target)).toEqual(expect.arrayContaining(['joint:head.ry', 'joint:head.rx']));
    const again = applyOps(base, ops);
    expect(JSON.stringify(again.state.anim)).toBe(JSON.stringify(res.state.anim));
    expect(() => applyOps(base, [{ op: 'motion', clip: 'blink', type: 'blink' }])).toThrow(/blink needs roles.face.blink/);
    expect(() => applyOps(base, [{ op: 'motion', clip: 'talk', type: 'talk' }])).toThrow(/talk needs roles.face.mouth/);
    const bar = { doc: skinnedDoc().json, bin: null, buffers: [skinnedDoc().bin], rig: barRig(), anim: anim3d([]), gltfName: 'body.glb' };
    expect(() => applyOps(bar, [{ op: 'motion', clip: 'w', type: 'wave' }])).toThrow(/wave needs roles.arm_r/);
    expect(() => applyOps(bar, [{ op: 'motion', clip: 'p', type: 'point' }])).toThrow(/point needs roles.arm_r/);
  });

  it('applies the five style presets with timing, amplitude, overlap and bounce changes', () => {
    const ops = [
      { op: 'addClip', id: 'lim', length: 24, loop: false },
      { op: 'setKey', clip: 'lim', target: 'joint:upperarm_r.rz', keys: [{ f: 0, v: 0 }, { f: 12, v: 60 }, { f: 24, v: 0 }] },
      { op: 'setKey', clip: 'lim', target: 'param:blink', keys: [{ f: 0, v: 0 }, { f: 12, v: 1 }, { f: 24, v: 0 }] },
      { op: 'style', clip: 'lim', style: 'limited-tv' },
      { op: 'addClip', id: 'full', length: 24, loop: false },
      { op: 'setKey', clip: 'full', target: 'joint:upperarm_r.rz', keys: [{ f: 0, v: 0 }, { f: 12, v: 60 }, { f: 24, v: 0 }] },
      { op: 'style', clip: 'full', style: 'full' },
      { op: 'addClip', id: 'snap', length: 24, loop: false },
      { op: 'setKey', clip: 'snap', target: 'joint:upperarm_r.rz', keys: [{ f: 0, v: 0 }, { f: 12, v: 60 }, { f: 24, v: 0 }] },
      { op: 'style', clip: 'snap', style: 'snappy' },
      { op: 'addClip', id: 'rub', length: 24, loop: false },
      { op: 'setKey', clip: 'rub', target: 'joint:hips.ty', keys: [{ f: 0, v: 0 }, { f: 24, v: 0 }] },
      { op: 'setKey', clip: 'rub', target: 'joint:upperarm_r.rz', keys: [{ f: 0, v: 0 }, { f: 12, v: 60 }, { f: 24, v: 0 }] },
      { op: 'style', clip: 'rub', style: 'rubber-hose' },
      { op: 'addClip', id: 'anime', length: 24, loop: false },
      { op: 'setKey', clip: 'anime', target: 'joint:upperarm_r.rz', keys: [{ f: 0, v: 0 }, { f: 12, v: 60 }, { f: 24, v: 0 }] },
      { op: 'style', clip: 'anime', style: 'anime-limited' },
    ];
    const res = applyOps(faceRigState(), ops);
    const clip = (id) => findClip(res.state.anim, id);
    const values = (c, target) => c.tracks.find((t) => t.target === target).keys.map((k) => k.v);

    const lim = clip('lim');
    expect(lim.step).toBe(2);
    expect(lim.style).toBe('limited-tv');
    expect(Math.max(...values(lim, 'joint:upperarm_r.rz'))).toBeCloseTo(60 * STYLES['limited-tv'].body, 4);
    expect(lim.tracks.find((t) => t.target === 'joint:upperarm_r.rz').keys.some((k) => k.interp === 'step')).toBe(true);
    expect(Math.max(...values(lim, 'param:blink'))).toBe(1);
    expect(sampleClip(lim, 4)['joint:upperarm_r.rz']).toBe(sampleClip(lim, 5)['joint:upperarm_r.rz']);

    const full = clip('full');
    expect(full.step).toBeUndefined();
    expect(full.style).toBe('full');
    expect(full.tracks.map((t) => t.target)).toEqual(expect.arrayContaining([
      'joint:upperarm_r.rz', 'joint:forearm_r.rz', 'joint:hand_r.rz',
    ]));
    expect(full.tracks.find((t) => t.target === 'joint:forearm_r.rz').keys.some((k) => Math.abs(k.v) > 0.5)).toBe(true);

    const snap = clip('snap');
    expect(snap.step).toBeUndefined();
    expect(snap.style).toBe('snappy');
    expect(Math.max(...values(snap, 'joint:upperarm_r.rz'))).toBeCloseTo(60 * STYLES.snappy.body, 4);
    const snapKeys = snap.tracks.find((t) => t.target === 'joint:upperarm_r.rz').keys;
    expect(snapKeys.some((k) => k.interp === 'step')).toBe(true);
    expect(snapKeys.some((k) => k.ease === 'overshoot')).toBe(true);

    const rub = clip('rub');
    expect(rub.style).toBe('rubber-hose');
    expect(Math.max(...values(rub, 'joint:upperarm_r.rz'))).toBeCloseTo(60 * STYLES['rubber-hose'].body, 4);
    expect(rub.tracks.find((t) => t.target === 'joint:hips.ty').modifiers.some((m) => m.type === 'sine' && m.amp > 0)).toBe(true);

    const anime = clip('anime');
    expect(anime.step).toBe(3);
    expect(anime.style).toBe('anime-limited');
    expect(Math.max(...values(anime, 'joint:upperarm_r.rz'))).toBeCloseTo(60 * STYLES['anime-limited'].body, 4);
    expect(anime.tracks.find((t) => t.target === 'joint:upperarm_r.rz').keys.some((k) => k.interp === 'step')).toBe(true);

    expect(() => applyOps(faceRigState(), [{ op: 'addClip', id: 'x', length: 12 }, { op: 'style', clip: 'x', style: 'nope' }])).toThrow(/unknown style "nope"/);
    expect(() => applyOps(faceRigState(), [{ op: 'style', clip: 'ghost', style: 'full' }])).toThrow(/unknown clip/);
  });

  it('inbetweens, overlaps and settles clips with exact key shapes', () => {
    const s = applyOps(bipedState(), [
      { op: 'addClip', id: 'act', length: 24, loop: false },
      { op: 'inbetween', clip: 'act', from: { 'joint:upperarm_r.rz': 0, 'joint:upperarm_r.rx': 0 }, to: { 'joint:upperarm_r.rz': 90, 'joint:upperarm_r.rx': -30 }, f0: 0, f1: 12, spacing: 'inOut' },
      { op: 'inbetween', clip: 'act', from: { 'joint:spine.rz': 0 }, to: { 'joint:spine.rz': 12 }, f0: 12, f1: 24, breakdown: { at: 0.5, favor: 0.7, offsets: { 'joint:spine.rz': -3 } } },
    ]);
    const clip = findClip(s.state.anim, 'act');
    expect(clip.tracks.find((t) => t.target === 'joint:upperarm_r.rz').keys).toEqual([
      { f: 0, v: 0, ease: 'inOut' }, { f: 12, v: 90 },
    ]);
    expect(clip.tracks.find((t) => t.target === 'joint:upperarm_r.rx').keys).toEqual([
      { f: 0, v: 0, ease: 'inOut' }, { f: 12, v: -30 },
    ]);
    expect(clip.tracks.find((t) => t.target === 'joint:spine.rz').keys).toEqual([
      { f: 12, v: 0, ease: 'slowOut' }, { f: 18, v: 5.4, ease: 'slowIn' }, { f: 24, v: 12 },
    ]);
    expect(clip.length).toBe(24);

    const ov = applyOps(bipedState(), [
      { op: 'addClip', id: 'ov', length: 24, loop: false },
      { op: 'setKey', clip: 'ov', target: 'joint:upperarm_r.rz', keys: [{ f: 0, v: 0, interp: 'linear' }, { f: 24, v: 60, interp: 'linear' }] },
      { op: 'overlap', clip: 'ov', chain: ['upperarm_r', 'forearm_r', 'hand_r'], delay: 2, decay: 0.6 },
    ]);
    const ovClip = findClip(ov.state.anim, 'ov');
    const fore = ovClip.tracks.find((t) => t.target === 'joint:forearm_r.rz');
    const hand = ovClip.tracks.find((t) => t.target === 'joint:hand_r.rz');
    expect(fore.keys.length).toBe(25);
    expect(fore.keys.find((k) => k.f === 14).v).toBeCloseTo(-5, 4);
    expect(hand.keys.find((k) => k.f === 14).v).toBeCloseTo(-6, 4);
    expect(fore.keys[0].v).toBe(0);

    const own = applyOps(bipedState(), [
      { op: 'addClip', id: 'own', length: 24, loop: false },
      { op: 'setKey', clip: 'own', target: 'joint:upperarm_r.rz', keys: [{ f: 0, v: 0, interp: 'linear' }, { f: 24, v: 60, interp: 'linear' }] },
      { op: 'setKey', clip: 'own', target: 'joint:forearm_r.rz', keys: [{ f: 0, v: 10 }, { f: 24, v: 10 }] },
      { op: 'overlap', clip: 'own', chain: ['upperarm_r', 'forearm_r'], delay: 2, decay: 0.6 },
    ]);
    expect(findClip(own.state.anim, 'own').tracks.find((t) => t.target === 'joint:forearm_r.rz').keys.find((k) => k.f === 14).v).toBeCloseTo(5, 4);

    const se = applyOps(bipedState(), [
      { op: 'addClip', id: 'st', length: 12, loop: false },
      { op: 'setKey', clip: 'st', target: 'joint:upperarm_r.rz', keys: [{ f: 0, v: 0 }, { f: 12, v: 60 }] },
      { op: 'settle', clip: 'st', target: 'joint:upperarm_r.rz', overshoot: 0.2, frames: 8, bounces: 2 },
    ]);
    const stClip = findClip(se.state.anim, 'st');
    const stTrack = stClip.tracks.find((t) => t.target === 'joint:upperarm_r.rz');
    expect(stTrack.keys.map((k) => k.f)).toEqual([0, 12, 14.6667, 17.3333, 20]);
    expect(stTrack.keys[1].v).toBe(72);
    expect(stTrack.keys[1].ease).toBe('slowIn');
    expect(stTrack.keys[2].v).toBeCloseTo(54.6, 4);
    expect(stTrack.keys[3].v).toBeCloseTo(62.43, 4);
    expect(stTrack.keys[4].v).toBe(60);
    expect(stClip.length).toBe(20);

    expect(() => applyOps(bipedState(), [{ op: 'addClip', id: 'x', length: 12 }, { op: 'inbetween', clip: 'x', from: { 'joint:ghost.rx': 0 }, to: {}, f0: 0, f1: 6 }])).toThrow(/unknown joint "ghost"/);
    expect(() => applyOps(bipedState(), [{ op: 'addClip', id: 'x', length: 12 }, { op: 'overlap', clip: 'x', chain: ['upperarm_r'] }])).toThrow(/at least two/);
    expect(() => applyOps(bipedState(), [{ op: 'addClip', id: 'x', length: 12 }, { op: 'overlap', clip: 'x', chain: ['upperarm_r', 'ghost'] }])).toThrow(/unknown chain joint "ghost"/);
    expect(() => applyOps(bipedState(), [{ op: 'addClip', id: 'x', length: 12 }, { op: 'settle', clip: 'x', target: 'joint:ghost.rx' }])).toThrow(/unknown joint "ghost"/);
  });

  it('keeps bake deterministic across styles, modifiers and stepped timing', () => {
    const base = applyOps(bipedState(), [
      { op: 'motion', clip: 'walk', type: 'walk', style: 'limited-tv', length: 24 },
      { op: 'motion', clip: 'bounce', type: 'idle', style: 'rubber-hose', length: 24 },
    ]);
    const bakedA = applyOps(base.state, [{ op: 'bake', clip: 'walk', every: 1 }, { op: 'bake', clip: 'bounce', every: 1 }]);
    const bakedB = applyOps(base.state, [{ op: 'bake', clip: 'walk', every: 1 }, { op: 'bake', clip: 'bounce', every: 1 }]);
    expect(JSON.stringify(bakedA.state.anim)).toBe(JSON.stringify(bakedB.state.anim));
    for (const id of ['walk', 'bounce']) {
      const pre = findClip(base.state.anim, id);
      const post = findClip(bakedA.state.anim, id);
      expect(post.step).toBeUndefined();
      expect(post.tracks.every((t) => t.modifiers === undefined)).toBe(true);
      for (let f = 0; f <= Math.round(pre.length); f++) {
        const a = sampleClip(pre, f), b = sampleClip(post, f);
        for (const target of Object.keys(a)) expect(b[target]).toBeCloseTo(a[target], 4);
      }
    }
  });

  it('validates face roles and accepts switch targets as well as parameters and shapes', () => {
    const state = faceRigState();
    const model = loadMesh(state.doc, { buffers: state.buffers });
    expect(validateRig3d(state.rig, { model }).ok).toBe(true);
    expect(faceRoleTarget({ param: 'blink' })).toBe('param:blink');
    expect(faceRoleTarget({ shape: 'Cube.mouth' })).toBe('shape:Cube.mouth');
    expect(faceRoleTarget({ switch: 'eyes' })).toBe('switch:eyes.active');
    const switchRig = {
      format: 'cosprite/rig3d@1', gltf: 'body.glb',
      skeleton: { joints: [], roles: { face: { blink: { target: 'switch:eyes.active', open: 'open', half: 'half', closed: 'shut' } } } },
      switches: [{ id: 'eyes', node: 1, active: 'open', variants: { open: 1, half: 2, shut: 3 } }],
    };
    expect(validateFaceRole(switchRig.skeleton.roles.face, switchRig)).toEqual([]);
    const blink = makeMotion(switchRig, 'blink', { length: 48, seed: 5 });
    expect(blink.tracks[0].target).toBe('switch:eyes.active');
    expect(blink.tracks[0].keys.every((k) => typeof k.v === 'string')).toBe(true);
    expect(blink.tracks[0].keys.some((k) => k.v === 'shut')).toBe(true);
    expect(validateAnim3d(anim3d([blink]), switchRig).errors).toEqual([]);
    const bad = { blink: { target: 'param:missing', open: 0, closed: 1 }, mouth: { target: 'shape:Cube.mouth', visemes: { A: 1 } }, brows: 5 };
    const codes = validateFaceRole(bad, state.rig, model).map((e) => e.code);
    expect(codes).toEqual(expect.arrayContaining(['face-target-unknown', 'bad-face-visemes', 'bad-face-target']));
    expect(validateFaceRole({ blink: { target: 'param:blink', open: 'open', closed: 1 } }, state.rig, model).map((e) => e.code)).toContain('bad-face-value');
    expect(() => applyOps(bipedState(), [{ op: 'setRoles', roles: { face: { blink: { target: 'param:missing', open: 0, closed: 1 } } } }])).toThrow(/unknown parameter "missing"/);
    expect(() => applyOps(faceRigState(), [{ op: 'setRoles', roles: { face: { mouth: { target: 'shape:Cube.missing', visemes: { rest: 0 } } } } }])).toThrow(/unknown shape "Cube.missing"/);
  });

  it('lists motions and styles in ops and applies them by name through the CLI', () => {
    const opsOut = runCli(['ops']);
    expect(opsOut.status).toBe(0);
    const listed = JSON.parse(opsOut.stdout);
    expect(listed.motions).toEqual(expect.arrayContaining([
      'idle', 'breathe', 'blink', 'talk', 'walk', 'wave', 'nod', 'headTurn', 'shrug', 'jump', 'take', 'point',
    ]));
    expect(Object.keys(listed.styles)).toEqual(expect.arrayContaining(['limited-tv', 'full', 'snappy', 'rubber-hose', 'anime-limited']));
    expect(listed.styles['limited-tv']).toMatch(/Held poses/);
    expect(listed.ops).toEqual(expect.arrayContaining(['motion', 'style', 'inbetween', 'overlap', 'settle', 'bake']));

    const dir = tmp();
    const { glb } = writeProject(dir);
    const opsFile = path.join(dir, 'ops.json');
    fs.writeFileSync(opsFile, JSON.stringify([
      { op: 'motion', clip: 'idle', type: 'idle', style: 'limited-tv', length: 24 },
      { op: 'addClip', id: 'act', length: 24, loop: false },
      { op: 'inbetween', clip: 'act', from: { 'joint:base.rz': 0 }, to: { 'joint:base.rz': 40 }, f0: 0, f1: 12 },
      { op: 'overlap', clip: 'act', chain: ['base', 'tip'], delay: 2, decay: 0.6 },
      { op: 'settle', clip: 'act', target: 'joint:base.rz', frames: 4 },
      { op: 'style', clip: 'act', style: 'snappy' },
    ]));
    const applied = runCli(['apply', glb, opsFile]);
    expect(applied.status).toBe(0);
    const out = JSON.parse(applied.stdout);
    expect(out.checks.anim.ok).toBe(true);
    const anim = JSON.parse(fs.readFileSync(path.join(dir, 'body.anim3d.json'), 'utf8'));
    const idle = anim.clips.find((c) => c.id === 'idle');
    expect(idle.style).toBe('limited-tv');
    expect(idle.step).toBe(2);
    expect(idle.tracks.length).toBeGreaterThan(0);
    const act = anim.clips.find((c) => c.id === 'act');
    expect(act.style).toBe('snappy');
    expect(act.step).toBeUndefined();
    expect(act.tracks.map((t) => t.target)).toEqual(expect.arrayContaining(['joint:base.rz', 'joint:tip.rz']));

    const bakeFile = path.join(dir, 'bake.json');
    fs.writeFileSync(bakeFile, JSON.stringify([{ op: 'bake', clip: 'idle', every: 1 }]));
    const b1 = runCli(['apply', glb, bakeFile, '--dry']);
    const b2 = runCli(['apply', glb, bakeFile, '--dry']);
    expect(b1.status).toBe(0);
    expect(JSON.parse(b1.stdout).ok).toBe(true);
    expect(b2.stdout).toBe(b1.stdout);

    const badFile = path.join(dir, 'bad.json');
    fs.writeFileSync(badFile, JSON.stringify([{ op: 'motion', clip: 'x', type: 'moonwalk' }]));
    const bad = runCli(['apply', glb, badFile]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/unknown motion "moonwalk".*Motions:/);
  });
});
