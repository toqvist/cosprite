// Animated GLB export: bake clips from a rig3d/anim3d sidecar pair through the shared evaluator
// and write glTF 2.0 animations on the original mesh, skin, materials, textures and node tree.
// Pure ESM (no Node APIs) so the CLI and the 3D export dialog run the exact same code.
import { serializeGLB, appendAccessor, align4, resolveBuffers } from '../mesh/gltf.js';
import { Rig3dError, parseRig3d } from './model.js';
import { parseAnim3d, findClip, clipFps, clipBakeFrames, clipTimes } from './clips.js';
import { prepareRig3d, evaluateClipPose, createPhysicsState } from './evaluate.js';

const cloneJson = (value) => JSON.parse(JSON.stringify(value));

function sourceModel(input) {
  if (!input || typeof input !== 'object') {
    throw new Rig3dError('bad-model', 'animated GLB export needs a loaded mesh or glTF document');
  }
  if (input.doc && typeof input.doc === 'object') {
    return { doc: input.doc, bin: input.bin ?? null, buffers: input.buffers ?? null };
  }
  if (input.json && typeof input.json === 'object') {
    return { doc: input.json, bin: input.bin ?? null, buffers: input.buffers ?? null };
  }
  return { doc: input, bin: null, buffers: null };
}

/** Pack every source buffer into one aligned buffer for GLB output and remap bufferViews. */
function flattenBuffers(doc, buffers) {
  const list = buffers.length ? buffers : [new Uint8Array(0)];
  if (list.length === 1) {
    const bytes = new Uint8Array(list[0] || 0);
    const first = doc.buffers?.[0] ? { ...doc.buffers[0] } : {};
    delete first.uri;
    first.byteLength = bytes.length;
    doc.buffers = [first];
    return [bytes];
  }
  const starts = [];
  let total = 0;
  for (const buf of list) {
    const bytes = buf || new Uint8Array(0);
    starts.push(align4(total));
    total = align4(total) + bytes.byteLength;
  }
  const merged = new Uint8Array(align4(total));
  list.forEach((buf, i) => { if (buf?.byteLength) merged.set(buf, starts[i]); });
  for (const bv of doc.bufferViews || []) {
    const old = bv.buffer ?? 0;
    if (!Number.isInteger(old) || old < 0 || old >= list.length) {
      throw new Rig3dError('bad-buffer', `bufferView references missing buffer ${old}`);
    }
    bv.byteOffset = (bv.byteOffset || 0) + starts[old];
    bv.buffer = 0;
  }
  const first = doc.buffers?.[0] ? { ...doc.buffers[0] } : {};
  delete first.uri;
  first.byteLength = merged.byteLength;
  doc.buffers = [first];
  return [merged];
}

/**
 * Resolve the clips requested for export. `refs` (clip ids or names) defaults to every clip.
 * Throws a clear Rig3dError when there is no animation document, no clips or an unknown clip.
 */
export function selectExportClips(animInput, refs = null) {
  if (!animInput || typeof animInput !== 'object') {
    throw new Rig3dError('no-clips', 'no animation clips to export: add a .anim3d.json sidecar beside the model (a static model stays in its rest pose)');
  }
  const anim = parseAnim3d(cloneJson(animInput));
  const clips = anim.clips || [];
  if (!clips.length) {
    throw new Rig3dError('no-clips', 'no animation clips to export: the anim3d document has no clips (a static model stays in its rest pose)');
  }
  if (refs == null) return { anim, clips: [...clips] };
  const refsList = Array.isArray(refs) ? refs : [refs];
  if (!refsList.length) throw new Rig3dError('no-clips', 'no clips selected to export; pass at least one clip id');
  const wanted = [];
  const seen = new Set();
  for (const ref of refsList) {
    if (typeof ref !== 'string' || !ref) throw new Rig3dError('bad-clip', 'clip id must be a non-empty string');
    const clip = findClip(anim, ref);
    if (!clip) {
      const available = clips.map((c) => c.id).join(', ') || 'none';
      throw new Rig3dError('unknown-clip', `no clip "${ref}". Clips: ${available}`);
    }
    if (!seen.has(clip.id)) {
      seen.add(clip.id);
      wanted.push(clip);
    }
  }
  return { anim, clips: wanted };
}

/**
 * Bake selected clips into a glTF 2.0 animated GLB.
 *
 * `modelInput` is a loaded mesh (`{ json, bin, buffers }`) or `{ doc, bin, buffers }`.
 * `rigInput` is a rig3d document/JSON string; `animInput` is an anim3d document.
 * `options.clips` selects clip ids/names (default: all clips); `options.clip` accepts one id.
 * Returns `{ glb, bytes, doc, bin, animations, clips }`; `glb` is the deterministic GLB byte array.
 */
export function exportAnimatedGlb(modelInput, rigInput, animInput, options = {}) {
  const source = sourceModel(modelInput);
  const refs = options.clips !== undefined ? options.clips : options.clip;
  const { anim, clips } = selectExportClips(animInput, refs ?? null);
  if (!rigInput) {
    throw new Rig3dError('no-rig', 'animated GLB export needs a rig3d skeleton; add a rig with the rig3d-build skill (a static model stays in its rest pose)');
  }
  const rig = typeof rigInput === 'string' ? parseRig3d(rigInput) : parseRig3d(cloneJson(rigInput));
  if (!(rig.skeleton?.joints || []).length) {
    throw new Rig3dError('no-rig', 'animated GLB export needs at least one joint in the rig3d skeleton');
  }

  let resolved;
  try {
    resolved = resolveBuffers(source.doc, { bin: source.bin, buffers: source.buffers });
  } catch (e) {
    throw new Rig3dError('bad-buffer', e?.message || 'could not resolve model buffers');
  }
  const outDoc = cloneJson(source.doc);
  if (typeof outDoc.asset?.version !== 'string' || !outDoc.asset.version.startsWith('2')) {
    throw new Rig3dError('unsupported-version', `only glTF 2.0 is supported (found asset.version ${JSON.stringify(outDoc.asset?.version ?? null)})`);
  }
  const buffers = flattenBuffers(outDoc, resolved);
  const nodes = outDoc.nodes || [];
  let ctx;
  try {
    ctx = prepareRig3d({ json: outDoc, nodes }, rig);
  } catch (e) {
    throw new Rig3dError(e?.code || 'bad-rig', e?.message || 'invalid rig3d skeleton');
  }
  const nodeByJoint = new Map();
  const nodeSeen = new Set();
  for (const id of ctx.order) {
    const joint = ctx.byId.get(id);
    if (!Number.isInteger(joint.node) || joint.node < 0 || joint.node >= nodes.length) {
      throw new Rig3dError('joint-node-missing', `joint "${id}" needs a glTF node to animate`);
    }
    if (nodeSeen.has(joint.node)) {
      throw new Rig3dError('duplicate-joint-node', `node ${joint.node} is targeted by more than one joint`);
    }
    nodeSeen.add(joint.node);
    nodeByJoint.set(id, joint.node);
  }

  const animations = [];
  const clipSummary = [];
  for (const clip of clips) {
    const fps = clipFps(clip, anim);
    const frames = clipBakeFrames(clip);
    const times = Float32Array.from(clipTimes(clip, fps));
    const input = appendAccessor(outDoc, buffers, times, 'SCALAR', 5126, {
      min: [times[0]],
      max: [times[times.length - 1]],
    });
    // Springs follow the clip's timeline from the resting pose, so step them sequentially with
    // loop pre-roll (matching evaluateFrame) instead of starting fresh on every sampled frame.
    let poses;
    if (Array.isArray(ctx.rig.springs) && ctx.rig.springs.length) {
      const physics = createPhysicsState();
      const pre = clip.loop ? Math.ceil(clip.length || 0) : 0;
      const last = frames[frames.length - 1];
      const byFrame = new Map();
      for (let f = -pre; f <= last; f++) {
        const pose = evaluateClipPose(ctx, clip, f, { fps, physics, dt: 1 / fps });
        if (f >= 0) byFrame.set(f, pose);
      }
      poses = frames.map((frame) => byFrame.get(frame));
    } else {
      poses = frames.map((frame) => evaluateClipPose(ctx, clip, frame, { fps }));
    }
    const samplers = [];
    const channels = [];
    for (const id of ctx.order) {
      const node = nodeByJoint.get(id);
      for (const [path, field, size] of [['translation', 't', 3], ['rotation', 'r', 4], ['scale', 's', 3]]) {
        const flat = new Float32Array(frames.length * size);
        for (let i = 0; i < poses.length; i++) {
          const values = poses[i].joints[id][field];
          for (let c = 0; c < size; c++) flat[i * size + c] = values[c];
        }
        const output = appendAccessor(outDoc, buffers, flat, size === 3 ? 'VEC3' : 'VEC4', 5126);
        const sampler = samplers.length;
        samplers.push({ input, output, interpolation: 'LINEAR' });
        channels.push({ sampler, target: { node, path } });
      }
    }
    const name = clip.name != null && clip.name !== '' ? String(clip.name) : clip.id;
    animations.push({ name, samplers, channels });
    clipSummary.push({
      id: clip.id,
      name,
      fps,
      length: clip.length,
      loop: !!clip.loop,
      frames: frames.length,
      duration: times[times.length - 1],
      channels: channels.length,
      samplers: samplers.length,
    });
  }
  outDoc.animations = animations;
  const bin = buffers[0];
  const glb = serializeGLB(outDoc, bin);
  return {
    glb,
    bytes: glb,
    doc: outDoc,
    bin,
    animations,
    clips: clipSummary,
  };
}

