#!/usr/bin/env node
// CLI for agents and humans to rig, skin, pose, animate and analyse glTF models in cosprite.
// Skeleton and clips live in sidecars next to the model: <model>.rig3d.json and <model>.anim3d.json.
import fs from 'node:fs';
import path from 'node:path';
import { loadMeshFromFile, writeMeshDocument, renderOutputKind, writeFrameSequence } from '../shared/mesh/io.js';
import { renderFourView, renderTurntable, renderSheet, renderFrameSequence, VIEW_ORDER } from '../shared/mesh/render.js';
import { parseRig3d, stringifyRig3d, validateRig3d, describeRig3d } from '../shared/rig3d/model.js';
import { parseAnim3d, stringifyAnim3d, validateAnim3d, describeAnim3d, findClip, sampleClip } from '../shared/rig3d/clips.js';
import { prepareRig3d, evaluatePose } from '../shared/rig3d/evaluate.js';
import { analyzeRig3d } from '../shared/rig3d/analyze.js';
import { applyOps, OPS } from '../shared/rig3d/api.js';
import { EASES } from '../shared/rig/curves.js';

const [cmd, ...rest] = process.argv.slice(2);
const flags = {}; const pos = [];
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith('--')) { const k = rest[i].slice(2); const v = rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[++i] : true; flags[k] = v; }
  else pos.push(rest[i]);
}
const die = (m, code = 1) => { console.error(m); process.exit(code); };
const r = (v, d = 4) => Number(Number(v).toFixed(d));
const vec = (v, d = 4) => (v ? v.map((x) => r(x, d)).join(', ') : '—');

const help = `rig3d <command>
  info    <model.glb|gltf> [--rig rig3d.json] [--anim anim3d.json] [--json]
          skeleton joints, roles, springs, parameters, shapes, switches, IK, skins and clips
  apply   <model.glb|gltf> [--rig rig3d.json] [--anim anim3d.json] <ops.json|-> [--out out.glb] [--dry]
          run a list of ops atomically (see: rig3d ops); sidecars default to <model>.rig3d.json
          and <model>.anim3d.json next to the model
  render  <model.glb|gltf> [out.png|out.gif|out.mp4|out/] --rig rig3d.json [--anim anim3d.json]
          [--clip ID] [--frame N | --from A --to B] [--fps F] [--view front|right|back|left]
          [--sheets [--every N] [--columns C]] [--turntable N]
          [--size S] [--views four|front,right,back,left] [--background transparent|#rrggbb] [--wireframe]
          [--texture|--no-texture]
          Poses the model through the shared evaluator and renders with the deterministic rasterizer.
          .png writes one posed still (or four views); .gif animates with gifenc (no ffmpeg needed),
          .mp4 animates with ffmpeg, and a folder (out/ or no extension) writes frame_0000.png
          frames. Animation output defaults to the whole clip; looping clips omit the duplicate
          last frame unless --to is given. Base colour textures render by default; --no-texture
          shades with flat material colours.
  analyze <model.glb|gltf> --rig rig3d.json [--anim anim3d.json] [--clip ID] [--ground Y] [--json]
          skeleton validity, rig parts (springs, params, shapes, switches), skin weight sums,
          unweighted vertices, loop seam, pops, contacts, root motion; exits 1 on errors
  ops     list ops and eases

Rig sidecar:  <model>.rig3d.json   format cosprite/rig3d@1
Clip sidecar: <model>.anim3d.json  format cosprite/anim3d@1
Rig parts (all optional; older sidecars without them stay readable):
  springs   [{ id, joints, stiffness, damping, gravity, inertia, mix, limit }]
            secondary motion: each joint's world rotation chases its animated target
  params    [{ id, min, max, step, default, drive: [{ target, map | factor/offset }] }]
            named controls driving joint, shape or switch channels
  shapes    [{ node, name, deltas: [[vertex, dx, dy, dz], ...] }]
            blend shapes on a mesh node's vertices (vertex indices across its primitives)
  switches  [{ id, node, active, variants: { name: nodeIndex } }]
            mutually exclusive variant nodes; inactive variants are hidden
  roles     skeleton.roles maps role names to joints or joint chains
Ops: addJoint bindJoint bind autoRig addIK addConstraint addSpring addParam addShape addSwitch
     setRoles addClip removeClip setKey bake (see: rig3d ops)
Channels: joint:<id>.rx|ry|rz (degrees offset from bind), tx|ty|tz (units offset),
          sx|sy|sz (scale multiplier), param:<id>, shape:<node>.<name>,
          switch:<id>.active. IK solves two-bone chains analytically and longer chains
          iteratively with a bend hint and joint limits. Constraints (aim, limit, copy, transform)
          apply in list order after IK; springs simulate frame by frame. Rendering is deterministic;
          previews go to .studio/tmp/.`;

function defaultPaths(file) {
  const abs = path.resolve(file);
  const stem = abs.replace(/\.(glb|gltf)$/i, '');
  return { rig: stem + '.rig3d.json', anim: stem + '.anim3d.json' };
}

function sidecarPath(flag, def) {
  if (typeof flag === 'string') return path.resolve(flag);
  return def;
}

function readRig(file, required = false) {
  if (!fs.existsSync(file)) {
    if (required) die(`error: rig file not found: ${file}`);
    return null;
  }
  try { return parseRig3d(fs.readFileSync(file, 'utf8')); }
  catch (e) { die(`error: ${e.message}`); }
}

function readAnim(file, required = false) {
  if (!fs.existsSync(file)) {
    if (required) die(`error: anim file not found: ${file}`);
    return null;
  }
  try { return parseAnim3d(fs.readFileSync(file, 'utf8')); }
  catch (e) { die(`error: ${e.message}`); }
}

function loadModelOrDie(file) {
  try { return loadMeshFromFile(file); }
  catch (e) { die(`error: ${e.message}`); }
}

const parsed = { ...flags };
delete parsed.help;
if (!cmd || cmd === 'help' || flags.help) { console.log(help); process.exit(0); }

try {
  if (cmd === 'ops') {
    console.log(JSON.stringify({ ops: Object.keys(OPS), eases: Object.keys(EASES) }, null, 2));
  } else if (cmd === 'info') {
    const file = pos[0] || die(help);
    const defs = defaultPaths(file);
    const rigPath = sidecarPath(flags.rig, defs.rig);
    const animPath = sidecarPath(flags.anim, defs.anim);
    const model = loadModelOrDie(file);
    const rig = readRig(rigPath);
    const anim = readAnim(animPath);
    const info = {
      file,
      format: model.format,
      stats: model.stats,
      bounds: model.bounds,
      rigFile: rig ? rigPath : null,
      animFile: anim ? animPath : null,
      rig: rig ? describeRig3d(rig, model) : null,
      anim: anim ? describeAnim3d(anim) : null,
      skins: (model.skins || []).map((s) => ({ index: s.index, joints: s.joints.length, name: s.name })),
      checks: {
        rig: rig ? validateRig3d(rig, { model }) : null,
        anim: anim ? validateAnim3d(anim, rig, model) : null,
      },
    };
    if (flags.json) { console.log(JSON.stringify(info, null, 2)); process.exit(0); }
    const s = model.stats;
    console.log(`${path.basename(file)}: ${s.triangles} triangles, ${s.vertices} vertices, ${model.skins.length} skin(s)`);
    if (rig) {
      const parts = ['springs', 'params', 'shapes', 'switches'].map((k) => `${(info.rig[k] || []).length} ${k}`).join(', ');
      console.log(`  rig ${path.basename(rigPath)}: ${rig.skeleton.joints.length} joints, ${rig.ik.length} IK, ${rig.constraints.length} constraints, ${parts}`);
      for (const j of info.rig.joints) {
        const b = j.bind;
        console.log(`    joint ${'  '.repeat(j.depth)}${j.id} node ${j.node}${j.parent ? ` parent ${j.parent}` : ''} t(${vec(b.t)})`);
      }
      console.log(`  roles: ${Object.entries(info.rig.roles).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join('→') : v}`).join(', ') || 'none'}`);
      for (const sp of info.rig.springs || []) {
        console.log(`  spring ${sp.id}: ${(sp.joints || sp.bones || []).join('→')} stiffness ${sp.stiffness ?? 150}, damping ${sp.damping ?? 10}`);
      }
      for (const p of info.rig.params || []) {
        const driveList = (p.drive || []).map((d) => d.target).join(', ');
        console.log(`  param ${p.id}: [${p.min ?? -1}..${p.max ?? 1}] default ${p.default ?? 0}${p.step != null ? ` step ${p.step}` : ''}${driveList ? ` drives ${driveList}` : ''}`);
      }
      for (const s of info.rig.shapes || []) {
        console.log(`  shape ${s.node}.${s.name}: ${(s.deltas || []).length} vertex delta(s)`);
      }
      for (const sw of info.rig.switches || []) {
        console.log(`  switch ${sw.id}: node ${sw.node} active ${sw.active} variants ${Object.keys(sw.variants || {}).join(', ')}`);
      }
    } else console.log('  rig: none');
    if (anim) {
      console.log(`  anim ${path.basename(animPath)}: ${anim.clips.length} clip(s) at ${anim.fps} fps`);
      for (const c of info.anim.clips) console.log(`    clip ${c.id}: ${c.length}f${c.loop ? ' loop' : ''}, ${c.tracks.length} track(s)`);
    } else console.log('  anim: none');
    for (const k of ['rig', 'anim']) {
      const chk = info.checks[k];
      if (!chk) continue;
      if (chk.errors.length) for (const e of chk.errors) console.log(`  error ${e.code} [${e.path}]: ${e.message}`);
      if (chk.warnings.length) for (const w of chk.warnings) console.log(`  warning ${w.code} [${w.path}]: ${w.message}`);
    }
  } else if (cmd === 'apply') {
    const file = pos[0]; const opsFile = pos[1];
    if (!file || !opsFile) die(help);
    const defs = defaultPaths(file);
    const rigPath = sidecarPath(flags.rig, defs.rig);
    const animPath = sidecarPath(flags.anim, defs.anim);
    const model = loadModelOrDie(file);
    const rig = readRig(rigPath);
    const anim = readAnim(animPath);
    let ops;
    try { ops = JSON.parse(opsFile === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(opsFile, 'utf8')); }
    catch (e) { die(`error: cannot read ops: ${e.message}`); }
    if (!Array.isArray(ops)) ops = [ops];
    const outGlb = typeof flags.out === 'string' ? path.resolve(flags.out) : path.resolve(file);
    if (!/\.(glb|gltf)$/i.test(outGlb)) die('error: --out must be .glb or .gltf');
    const input = { doc: model.json, bin: model.bin, buffers: model.buffers, rig, anim, gltfName: path.basename(file) };
    const before = {
      doc: JSON.stringify(model.json),
      buffers: (model.buffers || []).map((b) => Buffer.from(b).toString('base64')),
      rig: rig ? stringifyRig3d(rig) : null,
      anim: anim ? stringifyAnim3d(anim) : null,
    };
    let result;
    try { result = applyOps(input, ops); }
    catch (e) { die(`error: ${e.message}`); }
    const next = result.state;
    const nextGltfName = path.basename(outGlb);
    if (next.rig) next.rig.gltf = nextGltfName;
    const after = {
      doc: JSON.stringify(next.doc),
      buffers: (next.buffers || []).map((b) => Buffer.from(b).toString('base64')),
      rig: next.rig ? stringifyRig3d(next.rig) : null,
      anim: next.anim ? stringifyAnim3d(next.anim) : null,
    };
    const glbChanged = before.doc !== after.doc || before.buffers.join('|') !== after.buffers.join('|');
    const rigOut = next.rig && (flags.rig ? rigPath : flags.out ? path.resolve(path.dirname(outGlb), nextGltfName.replace(/\.(glb|gltf)$/i, '.rig3d.json')) : rigPath);
    const animOut = next.anim && (flags.anim ? animPath : flags.out ? path.resolve(path.dirname(outGlb), nextGltfName.replace(/\.(glb|gltf)$/i, '.anim3d.json')) : animPath);
    const rigChanged = !!next.rig && (before.rig !== after.rig || !rig || (flags.rig && rigPath !== defs.rig));
    const animChanged = !!next.anim && (before.anim !== after.anim || !anim || (flags.anim && animPath !== defs.anim));
    const wrote = { gltf: null, rig: null, anim: null };
    if (!flags.dry) {
      if (glbChanged || flags.out) {
        const format = outGlb.toLowerCase().endsWith('.gltf') ? 'gltf' : 'glb';
        writeMeshDocument(outGlb, next.doc, { format, bin: next.bin, buffers: next.buffers });
        wrote.gltf = outGlb;
      }
      if (rigChanged && next.rig) {
        fs.mkdirSync(path.dirname(rigOut), { recursive: true });
        fs.writeFileSync(rigOut, stringifyRig3d(next.rig));
        wrote.rig = rigOut;
      }
      if (animChanged && next.anim) {
        fs.mkdirSync(path.dirname(animOut), { recursive: true });
        fs.writeFileSync(animOut, stringifyAnim3d(next.anim));
        wrote.anim = animOut;
      }
    }
    const modelForCheck = { nodes: next.doc.nodes || [] };
    const checks = {
      rig: next.rig ? validateRig3d(next.rig, { model: modelForCheck }) : null,
      anim: next.anim ? validateAnim3d(next.anim, next.rig, modelForCheck) : null,
    };
    console.log(JSON.stringify({ ok: true, dry: !!flags.dry, wrote, results: result.results, checks }, null, 2));
  } else if (cmd === 'render') {
    const file = pos[0] || die(help);
    const outArg = pos[1] || null;
    const defs = defaultPaths(file);
    const rigPath = sidecarPath(flags.rig, defs.rig);
    const rig = readRig(rigPath, true);
    const animPath = sidecarPath(flags.anim, defs.anim);
    const anim = readAnim(animPath);
    const model = loadModelOrDie(file);
    let clip = null;
    if (anim) {
      if (typeof flags.clip === 'string') {
        clip = findClip(anim, flags.clip);
        if (!clip) die(`error: no clip "${flags.clip}". Clips: ${(anim.clips || []).map((c) => c.id).join(', ') || 'none'}`);
      } else clip = (anim.clips || [])[0] || null;
    } else if (typeof flags.clip === 'string') die(`error: no anim3d file for clip "${flags.clip}"`);
    const ctx = prepareRig3d(model, rig);
    const sampleFps = clip?.fps ?? anim?.fps ?? 24;
    const frame = flags.frame != null && flags.frame !== true ? Number(flags.frame) : 0;
    if (!Number.isFinite(frame)) die('error: --frame must be a number');
    const poseAt = (f) => {
      const channels = clip ? sampleClip(clip, f, { fps: sampleFps }) : {};
      return evaluatePose(ctx, channels).model;
    };
    const size = flags.size != null && flags.size !== true ? Number(flags.size) : 256;
    if (!Number.isInteger(size) || size < 16 || size > 2048) die('error: --size must be an integer between 16 and 2048');
    const background = flags.background && flags.background !== true ? String(flags.background) : 'transparent';
    const wireframe = !!flags.wireframe;
    const textures = !flags['no-texture'];
    const onWarning = (message) => console.error('warning: ' + message);
    const stem = path.basename(file).replace(/\.(glb|gltf)$/i, '');
    const dir = path.dirname(path.resolve(file));
    const tag = `${clip ? clip.id + '.' : 'pose.'}f${frame}`;
    const outKind = renderOutputKind(outArg);
    try {
      if (outKind !== 'png') {
        if (flags.sheets || flags.sheet || flags.turntable != null) die('error: --sheets and --turntable write PNG files; use a .png output');
        if (!clip) die('error: animation output needs a clip (use --clip ID with an anim3d file)');
        const fps = flags.fps != null && flags.fps !== true ? Number(flags.fps) : sampleFps;
        if (!Number.isFinite(fps) || fps <= 0) die('error: --fps must be a positive number');
        const from = flags.from != null && flags.from !== true ? Number(flags.from) : 0;
        const to = flags.to != null && flags.to !== true ? Number(flags.to) : Math.round(clip.length) - (clip.loop ? 1 : 0);
        if (!Number.isInteger(from) || from < 0) die('error: --from must be a non-negative integer');
        if (!Number.isInteger(to) || to < from) die('error: --to must be an integer >= --from');
        let view = flags.view != null && flags.view !== true ? String(flags.view) : 'front';
        if ((flags.view == null || flags.view === true) && typeof flags.views === 'string' && flags.views !== 'four' && !flags.views.includes(',')) view = flags.views;
        if (!VIEW_ORDER.includes(view)) die(`error: unknown view "${view}" (use ${VIEW_ORDER.join(', ')})`);
        const models = [];
        for (let f = from; f <= to; f++) models.push(poseAt(f));
        const frames = renderFrameSequence(models, { size, background, view, wireframe, textures, onWarning });
        const out = path.resolve(outArg);
        const transparent = background === 'transparent' || background === 'none';
        await writeFrameSequence(out, frames.length, (i) => frames[i], { fps, transparent, folder: outKind === 'frames' });
        console.log(`wrote ${outKind === 'frames' ? out + path.sep : out} (${frames.length} frames${outKind === 'frames' ? '' : ` at ${fps} fps`})`);
      } else if (flags.sheets || flags.sheet) {
        if (!clip) die('error: --sheets needs a clip');
        const every = flags.every != null && flags.every !== true ? Number(flags.every) : 1;
        if (!Number.isInteger(every) || every < 1) die('error: --every must be a positive integer');
        const length = Math.round(clip.length);
        const frames = [];
        const last = clip.loop ? length - 1 : length;
        for (let f = 0; f <= last; f += every) frames.push(f);
        if (!frames.length) frames.push(0);
        const models = frames.map((f) => poseAt(f));
        const columns = flags.columns != null && flags.columns !== true ? Number(flags.columns) : 4;
        const view = flags.view && flags.view !== true ? String(flags.view) : 'front';
        if (!VIEW_ORDER.includes(view)) die(`error: unknown view "${view}" (use ${VIEW_ORDER.join(', ')})`);
        const out = outArg ? path.resolve(outArg) : path.join(dir, `${stem}.${clip.id}.sheet.png`);
        const png = renderSheet(models, { size, background, wireframe, view, columns: Number.isInteger(columns) && columns > 0 ? columns : 4, textures, onWarning });
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, png);
        console.log(`wrote ${out} (${frames.length} frames)`);
      } else if (flags.turntable != null) {
        const frames = flags.turntable === true ? 8 : Number(flags.turntable);
        if (!Number.isInteger(frames) || frames < 1 || frames > 64) die('error: --turntable must be an integer between 1 and 64');
        const columns = flags.columns != null && flags.columns !== true ? Number(flags.columns) : 4;
        const cols = Math.max(1, Math.min(frames, Number.isInteger(columns) && columns > 0 ? columns : 4));
        const rows = Math.ceil(frames / cols);
        const out = outArg ? path.resolve(outArg) : path.join(dir, `${stem}.${tag}.turntable.png`);
        const png = renderTurntable(poseAt(frame), { frames, size, background, wireframe, columns: cols, textures, onWarning });
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, png);
        console.log(`wrote ${out} (${cols * size}x${rows * size})`);
      } else {
        const raw = flags.views == null || flags.views === true || flags.views === 'four' ? VIEW_ORDER : String(flags.views).split(',').map((v) => v.trim());
        for (const v of raw) if (!VIEW_ORDER.includes(v)) die(`error: unknown view "${v}" (use four or ${VIEW_ORDER.join(', ')})`);
        if (!raw.length) die('error: no views given');
        const cols = raw.length <= 1 ? 1 : 2;
        const rows = Math.ceil(raw.length / cols);
        const out = outArg ? path.resolve(outArg) : path.join(dir, `${stem}.${tag}.png`);
        const png = renderFourView(poseAt(frame), { size, background, wireframe, views: raw, textures, onWarning });
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, png);
        console.log(`wrote ${out} (${cols * size}x${rows * size})`);
      }
    } catch (e) {
      die(`error: ${e.message}`);
    }
  } else if (cmd === 'analyze') {
    const file = pos[0] || die(help);
    const defs = defaultPaths(file);
    const rigPath = sidecarPath(flags.rig, defs.rig);
    const rig = readRig(rigPath, true);
    const animPath = sidecarPath(flags.anim, defs.anim);
    const anim = readAnim(animPath);
    const model = loadModelOrDie(file);
    if (typeof flags.clip === 'string' && !findClip(anim, flags.clip)) {
      die(`error: no clip "${flags.clip}". Clips: ${(anim?.clips || []).map((c) => c.id).join(', ') || 'none'}`);
    }
    const ground = flags.ground != null && flags.ground !== true ? Number(flags.ground) : undefined;
    if (ground !== undefined && !Number.isFinite(ground)) die('error: --ground must be a number');
    const report = analyzeRig3d(model, rig, anim, { clip: typeof flags.clip === 'string' ? flags.clip : undefined, ground });
    if (flags.json) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`${report.ok ? 'ok' : 'problems'} ${path.basename(file)}: ${report.skeleton.joints} joints, ${report.weights.skinnedPrimitives} skinned primitive(s)`);
      console.log(`  rig parts: ${report.skeleton.springs} springs, ${report.skeleton.params} params, ${report.skeleton.shapes} shapes, ${report.skeleton.switches} switches`);
      for (const sp of report.springs || []) console.log(`    spring ${sp.id}: ${(sp.joints || sp.bones || []).join('→')}`);
      for (const p of report.params || []) console.log(`    param ${p.id}: [${p.min ?? -1}..${p.max ?? 1}] default ${p.default ?? 0}${p.step != null ? ` step ${p.step}` : ''}`);
      for (const s of report.shapes || []) console.log(`    shape ${s.node}.${s.name}: ${(s.deltas || []).length} vertex delta(s)`);
      for (const sw of report.switches || []) console.log(`    switch ${sw.id}: active ${sw.active} variants ${Object.keys(sw.variants || {}).join(', ')}`);
      console.log(`  weights: ${report.weights.vertices} vertices, ${report.weights.unweighted} unweighted, ${report.weights.badSums} bad sums`);
      for (const [id, c] of Object.entries(report.clips)) {
        console.log(`  clip ${id}: ${c.frames}f @ ${c.fps} fps${c.loop ? ' loop' : ''}${c.pops ? `, ${c.pops} pop(s)` : ''}`);
        if (c.loopSeam) console.log(`    loop seam: pose ${c.loopSeam.poseDeg}° / ${c.loopSeam.poseDist}, velocity ${c.loopSeam.velocityDeg}° / ${c.loopSeam.velocityDist}`);
        if (c.rootMotion) console.log(`    root motion: ${c.rootMotion.distance} (${vec(c.rootMotion.delta)})`);
        for (const [id, ikStat] of Object.entries(c.ik || {})) console.log(`    ik ${id}: ${ikStat.reached}/${ikStat.frames} reached, max distance ${ikStat.maxDistance}`);
        for (const [tip, ct] of Object.entries(c.contacts)) console.log(`    contact ${tip}: ${ct.plantedFrames} planted, slide ${ct.slidePerFrame}/frame`);
      }
      for (const e of report.errors) console.log(`  error ${e.code} [${e.path || ''}]: ${e.message}`);
      for (const w of report.warnings) console.log(`  warning ${w.code}${w.clip ? ` [${w.clip}]` : ''}: ${w.message}`);
    }
    process.exit(report.ok ? 0 : 1);
  } else {
    die(help);
  }
} catch (e) {
  die('error: ' + (e?.message || e));
}
