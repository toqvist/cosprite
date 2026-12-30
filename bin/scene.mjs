#!/usr/bin/env node
// CLI for agents and humans to validate, inspect, collision-check, LOD-summarise, render and export
// scene3d.json prefabs (cosprite/scene3d@1) into a merged GLB and engine folders.
import fs from 'node:fs';
import path from 'node:path';
import { parseScene3d, validateScene3d } from '../shared/scene3d/model.js';
import { collisionReport } from '../shared/scene3d/collision.js';
import { lodReport } from '../shared/scene3d/lod.js';
import { sceneContext, composeScene, exportScene } from '../shared/scene3d/export.js';
import { renderFourView, renderTurntable, VIEW_ORDER } from '../shared/mesh/render.js';
import { ENGINES } from '../server/projects.mjs';

const [cmd, ...rest] = process.argv.slice(2);
const flags = {}; const pos = [];
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith('--')) { const k = rest[i].slice(2); const v = rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[++i] : true; flags[k] = v; }
  else pos.push(rest[i]);
}
const die = (m, code = 1) => { console.error(m); process.exit(code); };
const r = (v, d = 4) => Number(Number(v).toFixed(d));
const vec = (v, d = 4) => (v ? v.map((x) => r(x, d)).join(', ') : '—');

const help = `scene <command>
  info      <scene3d.json> [--root DIR] [--json]
            instances, model bounds/triangles, collision and LOD counts, validation checks
  validate  <scene3d.json> [--root DIR] [--json]
            references, transforms, collision shapes and LOD levels; exits 1 on errors
  collision <scene3d.json> [--root DIR] [--fail-on-overlap] [--json]
            world bounds, box/sphere/convex colliders and overlaps (GJK); exits 1 on errors,
            and on overlaps with --fail-on-overlap
  lod       <scene3d.json> [--root DIR] [--distance D] [--json]
            LOD levels, triangle counts and per-distance selection
  export    <scene3d.json> <out.glb|out-dir> [--engine none|godot|unity|unreal|gamemaker|phaser]
            [--root DIR] [--dry] [--json]
            a .glb path writes the merged prefab; a folder writes the engine models folder,
            a .glb there and a .scene3d.export.json scene stub in the engine scenes folder
  render    <scene3d.json> [out.png] [--root DIR] [--view front|right|back|left]
            [--views four|front,right,back,left] [--turntable N] [--columns C] [--size S]
            [--background transparent|#rrggbb] [--wireframe] [--texture|--no-texture]
            deterministic composite preview of the visible instances; base colour textures render by
            default, --no-texture shades with flat material colours
  help

Scene file: <name>.scene3d.json   format cosprite/scene3d@1
References (models, rigs) are relative to the scene3d.json folder unless --root is given.
Model references may be .glb, .gltf, .obj or .fbx (glTF is preferred for export).
Collision shapes: box (size/center local), sphere (radius/center), convex (points or mesh).
LOD levels: { id, instance?, model, maxDistance? }; selection picks the first level whose
maxDistance covers the view distance, else the last level. Pass .studio/tmp/... as the output
path to keep previews out of the asset browser.
The merge keeps positions, normals, UVs, materials and base-colour PNG/JPEG textures,
deduplicated by content and sampler; skins, rigs, animations and non-base-colour PBR maps are
not carried into the static merge.

Skill and reference: scene3d-export (references/scene-and-export.md) for schema, validation
codes, collision and LOD rules, merge behaviour, manifest format and engine folders.`;

function rootOption() {
  if (flags.root && flags.root !== true) return path.resolve(String(flags.root));
  return null;
}

function loadSceneOrDie() {
  const file = pos[0];
  if (!file) die(help);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { die(`error: cannot read ${file}: ${e.message}`); }
  let scene;
  try { scene = parseScene3d(text); } catch (e) { die(`error: ${e.message}`); }
  return { file, scene };
}

function printChecks(errors, warnings) {
  for (const e of errors) console.log(`  error ${e.code} [${e.path}]: ${e.message}`);
  for (const w of warnings) console.log(`  warning ${w.code} [${w.path}]: ${w.message}`);
}

if (!cmd || cmd === 'help' || flags.help) { console.log(help); process.exit(0); }

try {
  if (cmd === 'info') {
    const { file, scene } = loadSceneOrDie();
    const ctx = sceneContext(file, { root: rootOption() });
    const validation = validateScene3d(scene, ctx);
    const instances = scene.instances.map((inst) => {
      let model = null, error = null;
      try { model = ctx.loadModel(inst); } catch (e) { error = e.message; }
      let triangles = 0, vertices = 0;
      for (const p of model?.primitives || []) {
        vertices += Math.floor(p.positions.length / 3);
        triangles += Math.floor(p.indices.length / 3);
      }
      return {
        id: inst.id, name: inst.name ?? inst.id, model: inst.model, visible: inst.visible !== false,
        triangles: model ? triangles : null, vertices: model ? vertices : null,
        bounds: model ? model.bounds : null,
        ...(inst.rig != null ? { rig: inst.rig } : {}),
        ...(inst.clip != null ? { clip: inst.clip } : {}),
        ...(error ? { error } : {}),
      };
    });
    const report = {
      file, format: scene.format, units: scene.units,
      counts: {
        instances: scene.instances.length, collision: scene.collision.length, lods: scene.lods.length,
        visible: scene.instances.filter((i) => i.visible !== false).length,
      },
      instances,
      collision: scene.collision,
      lods: scene.lods,
      checks: { ok: validation.ok, errors: validation.errors, warnings: validation.warnings },
    };
    if (flags.json) { console.log(JSON.stringify(report, null, 2)); process.exit(validation.ok ? 0 : 1); }
    console.log(`${path.basename(file)} (${scene.format}): ${report.counts.instances} instance(s), ${report.counts.visible} visible, ${scene.collision.length} collider(s), ${scene.lods.length} LOD level(s)`);
    for (const inst of instances) {
      const b = inst.bounds;
      const size = b ? `size (${vec(b.size)})` : 'no bounds';
      console.log(`  instance ${inst.id}${inst.name !== inst.id ? ` "${inst.name}"` : ''}: ${inst.model}${inst.visible ? '' : ' (hidden)'} — ${inst.triangles ?? '?'} triangles, ${size}`);
      if (inst.error) console.log(`    error: ${inst.error}`);
    }
    for (const lod of scene.lods) {
      console.log(`  lod ${lod.id}${lod.instance ? ` for ${lod.instance}` : ''}: ${lod.model}${lod.maxDistance != null ? ` up to ${lod.maxDistance}` : ''}`);
    }
    printChecks(validation.errors, validation.warnings);
    process.exit(validation.ok ? 0 : 1);
  } else if (cmd === 'validate') {
    const { file, scene } = loadSceneOrDie();
    const ctx = sceneContext(file, { root: rootOption() });
    const report = validateScene3d(scene, ctx);
    if (flags.json) { console.log(JSON.stringify({ file, ...report }, null, 2)); process.exit(report.ok ? 0 : 1); }
    console.log(`${report.ok ? 'ok' : 'problems'} ${path.basename(file)}: ${report.counts.instances} instance(s), ${report.counts.collision} collider(s), ${report.counts.lods} LOD level(s)`);
    printChecks(report.errors, report.warnings);
    process.exit(report.ok ? 0 : 1);
  } else if (cmd === 'collision') {
    const { file, scene } = loadSceneOrDie();
    const ctx = sceneContext(file, { root: rootOption() });
    const report = collisionReport(scene, ctx);
    const failOverlap = !!flags['fail-on-overlap'];
    const ok = report.ok && !(failOverlap && report.overlaps.length > 0);
    if (flags.json) { console.log(JSON.stringify({ file, ...report, ok }, null, 2)); process.exit(ok ? 0 : 1); }
    console.log(`${report.ok ? 'ok' : 'problems'} ${path.basename(file)}: ${report.instances.length} instance(s), ${report.colliders.length} collider(s), ${report.overlaps.length} overlap(s)`);
    for (const inst of report.instances) {
      const b = inst.bounds;
      console.log(`  instance ${inst.id}${inst.visible ? '' : ' (hidden)'}: ${b ? `bounds (${vec(b.min)})..(${vec(b.max)}) size (${vec(b.size)})` : 'no bounds'}`);
    }
    for (const c of report.colliders) {
      let extra = '';
      if (c.type === 'sphere') extra = ` radius ${r(c.radius)}`;
      else if (c.type === 'convex') extra = ` ${c.vertexCount} point(s)`;
      console.log(`  collider ${c.id} [${c.type}] on ${c.instance}: center (${vec(c.center)}) size (${vec(c.size)})${extra}`);
    }
    for (const o of report.overlaps) console.log(`  overlap ${o.a} [${o.types[0]}] × ${o.b} [${o.types[1]}] (${o.instances[0]} × ${o.instances[1]})`);
    printChecks(report.errors, report.warnings);
    process.exit(ok ? 0 : 1);
  } else if (cmd === 'lod') {
    const { file, scene } = loadSceneOrDie();
    const ctx = sceneContext(file, { root: rootOption() });
    let distances;
    if (flags.distance != null && flags.distance !== true) {
      const d = Number(flags.distance);
      if (!Number.isFinite(d)) die('error: --distance must be a number');
      distances = [d];
    }
    const report = lodReport(scene, { ...ctx, distances });
    if (flags.json) { console.log(JSON.stringify({ file, ...report }, null, 2)); process.exit(report.ok ? 0 : 1); }
    console.log(`${report.ok ? 'ok' : 'problems'} ${path.basename(file)}: ${report.groups.length} LOD group(s)`);
    for (const g of report.groups) {
      console.log(`  group ${g.instance}:`);
      for (const l of g.levels) {
        console.log(`    ${l.id}: ${l.model} — ${l.triangles ?? '?'} triangles${l.maxDistance != null ? `, up to ${r(l.maxDistance)}` : ', unbounded'}`);
      }
    }
    for (const sel of report.selections) {
      console.log(`  distance ${r(sel.distance)} → ${sel.lod ?? 'none'}${sel.triangles != null ? ` (${sel.triangles} triangles)` : ''}`);
    }
    printChecks(report.errors, report.warnings);
    process.exit(report.ok ? 0 : 1);
  } else if (cmd === 'export') {
    const file = pos[0], out = pos[1];
    if (!file || !out) die(help);
    const engine = typeof flags.engine === 'string' ? flags.engine : 'none';
    if (!ENGINES[engine]) die(`error: unknown engine "${engine}" (use ${Object.keys(ENGINES).join(', ')})`);
    const { scene } = loadSceneOrDie();
    const report = exportScene(file, out, {
      engine, root: rootOption(), dry: !!flags.dry, scene,
      context: sceneContext(file, { root: rootOption() }),
    });
    if (flags.json) { console.log(JSON.stringify({ file, ...report }, null, 2)); process.exit(report.ok ? 0 : 1); }
    if (!report.ok) {
      printChecks(report.errors, report.warnings);
      process.exit(1);
    }
    const s = report.stats;
    console.log(`${flags.dry ? 'would write' : 'wrote'} ${report.files.join(', ')}`);
    console.log(`  ${s.instances} instance(s)${s.hidden ? `, ${s.hidden} hidden` : ''}, ${s.meshes} mesh(es), ${s.triangles} triangles, ${s.vertices} vertices`);
    if (s.bounds) console.log(`  bounds (${vec(s.bounds.min)})..(${vec(s.bounds.max)}) size (${vec(s.bounds.size)})`);
    if (report.engine) console.log(`  engine ${report.engine}${report.stub ? `, scene stub ${report.stub}` : ''}`);
    printChecks(report.errors || [], report.warnings);
  } else if (cmd === 'render') {
    const file = pos[0];
    if (!file) die(help);
    const outArg = pos[1] || null;
    const { scene } = loadSceneOrDie();
    const ctx = sceneContext(file, { root: rootOption() });
    const validation = validateScene3d(scene, ctx);
    if (!validation.ok) {
      printChecks(validation.errors, validation.warnings);
      die('error: scene has validation errors; fix them before rendering');
    }
    let composed;
    try { composed = composeScene(scene, ctx); } catch (e) { die(`error: ${e.message}`); }
    if (!composed.primitives.length) die('error: scene has no visible instances to render');
    const size = flags.size != null && flags.size !== true ? Number(flags.size) : 256;
    if (!Number.isInteger(size) || size < 16 || size > 2048) die('error: --size must be an integer between 16 and 2048');
    const background = flags.background && flags.background !== true ? String(flags.background) : 'transparent';
    const wireframe = !!flags.wireframe;
    const textures = !flags['no-texture'];
    const onWarning = (message) => console.error('warning: ' + message);
    const abs = path.resolve(file);
    const stem = path.basename(abs).replace(/\.scene3d\.json$/i, '');
    const dir = path.dirname(abs);
    try {
      if (flags.turntable != null) {
        const frames = flags.turntable === true ? 8 : Number(flags.turntable);
        if (!Number.isInteger(frames) || frames < 1 || frames > 64) die('error: --turntable must be an integer between 1 and 64');
        const columns = flags.columns != null && flags.columns !== true ? Number(flags.columns) : 4;
        const cols = Math.max(1, Math.min(frames, Number.isInteger(columns) && columns > 0 ? columns : 4));
        const rows = Math.ceil(frames / cols);
        const out = outArg ? path.resolve(outArg) : path.join(dir, `${stem}.scene3d.turntable.png`);
        const png = renderTurntable(composed, { frames, size, background, wireframe, columns: cols, textures, onWarning });
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, png);
        console.log(`wrote ${out} (${cols * size}x${rows * size})`);
      } else {
        let list;
        if (flags.view != null && flags.view !== true) {
          if (!VIEW_ORDER.includes(String(flags.view))) die(`error: unknown view "${flags.view}" (use ${VIEW_ORDER.join(', ')})`);
          list = [String(flags.view)];
        } else if (flags.views == null || flags.views === true || flags.views === 'four') list = [...VIEW_ORDER];
        else {
          list = String(flags.views).split(',').map((v) => v.trim());
          for (const v of list) if (!VIEW_ORDER.includes(v)) die(`error: unknown view "${v}" (use four or ${VIEW_ORDER.join(', ')})`);
        }
        const cols = list.length <= 1 ? 1 : 2;
        const rows = Math.ceil(list.length / cols);
        const out = outArg ? path.resolve(outArg) : path.join(dir, `${stem}.scene3d.png`);
        const png = renderFourView(composed, { size, background, wireframe, views: list, textures, onWarning });
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, png);
        console.log(`wrote ${out} (${cols * size}x${rows * size})`);
      }
    } catch (e) { die(`error: ${e.message}`); }
  } else {
    die(help);
  }
} catch (e) {
  die('error: ' + (e?.message || e));
}
