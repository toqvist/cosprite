---
name: scene3d-export
description: Use when assembling cosprite 3D models into a prefab or scene, checking collision shapes and LOD levels, or exporting a merged GLB and engine folders from a scene3d.json file.
---

# Build a 3D prefab and export it

A 3D prefab is a `*.scene3d.json` file (`cosprite/scene3d@1`). It places glTF model instances in
one scene, lists optional collision shapes, and records LOD levels with view distances. The `.glb`
files stay the source of truth for geometry, materials and rigs; the scene file only references
them. Run every command from the project folder:

```sh
{{SCENE3D}} help
{{SCENE3D}} validate  <scene3d.json> [--json]
{{SCENE3D}} info      <scene3d.json> [--json]
{{SCENE3D}} collision <scene3d.json> [--fail-on-overlap] [--json]
{{SCENE3D}} lod       <scene3d.json> [--distance D] [--json]
{{SCENE3D}} render    <scene3d.json> .studio/tmp/<name>.png [--view front] [--size 512] [--texture|--no-texture]
{{SCENE3D}} export    <scene3d.json> <out.glb|out-dir> [--engine godot|unity|unreal|gamemaker|phaser|none] [--dry]
```

## 0. Check the models first

Every instance model must pass the `mesh-handbook` loop (`{{MESH}} validate`, `{{MESH}} render`).
Models should stand on their pivot with +Y up, sized in metres, so instances line up without
surprise scale factors.

## 1. Write the scene

```jsonc
{
  "format": "cosprite/scene3d@1",
  "units": "m",
  "instances": [
    { "id": "hero", "name": "Hero", "model": "models/hero.glb",
      "rig": "models/hero.rig3d.json", "clip": "idle",
      "transform": { "p": [0, 0, 0], "r": [0, 0, 0, 1], "s": [1, 1, 1] }, "visible": true },
    { "id": "crate", "model": "models/crate.glb",
      "transform": { "p": [3, 0, -1], "r": [0, 0, 0, 1], "s": [1, 1, 1] } }
  ],
  "collision": [
    { "id": "hero_box", "instance": "hero", "type": "box" },
    { "id": "crate_hull", "instance": "crate", "type": "convex" }
  ],
  "lods": [
    { "id": "hero_near", "instance": "hero", "model": "models/hero.glb", "maxDistance": 12 },
    { "id": "hero_far", "instance": "hero", "model": "models/hero_low.glb", "maxDistance": 40 }
  ],
  "meta": { "name": "Town square" }
}
```

Rules:

- **References** (`model`, `rig`, LOD `model`) are relative to the `scene3d.json` folder (pass
  `--root DIR` to resolve from a project root instead). Model references may be `.glb`, `.gltf`,
  `.obj` or `.fbx`; export always merges them into one `.glb`. Absolute paths and `..` escapes
  are errors.
- **Transforms** use `{ p, r, s }`: position in metres, quaternion `[x, y, z, w]`, scale.
- **Collision**: `instance` must exist. `box` uses the instance mesh bounds, or explicit local
  `size`/`center`; `sphere` uses an explicit `radius` or the mesh bound sphere, with optional local
  `center`; `convex` uses the mesh vertices or an explicit `points` list of at least four
  `[x, y, z]` points. Box colliders are world AABBs of the transformed local box; convex shapes
  use the point set directly.
- **LODs** group by `instance` (or `"default"` when omitted). Selection takes the first level
  whose `maxDistance` covers the view distance, else the last level; sort levels high detail first
  with increasing `maxDistance`, and omit `maxDistance` on the lowest detail level.
- **Instance clips** look for `<model>.anim3d.json` beside the model (`{{RIG3D}}` sidecars).

## 2. Validate and inspect

`validate` exits 1 on errors: bad format, duplicate ids, escaping or missing references, bad
transforms, invalid collision specs, unknown clip ids and bad LOD distances. Fix every error
before exporting. `info` prints per-instance triangle counts and bounds.

`collision` builds every collider in world space and reports pairwise overlaps between different
instances using GJK, so box, sphere and convex pairs share one deterministic test. Overlaps are
reported, not treated as errors, unless you pass `--fail-on-overlap`.

`lod` reports each level's triangle count and the selected level at sampled distances (or the one
`--distance D` you pass). Use it to check far levels really are cheaper.

`render` composites the visible instances into one world-space mesh and writes a deterministic
four-view PNG (or a single `--view` / `--turntable N` sheet). Read the PNG to check placement,
scale and orientation before finishing.

## 3. Export

- `export <scene3d.json> <out.glb>` writes one merged GLB: a shared mesh per unique model
  reference and one node per visible instance with its transform, so repeated instances share
  geometry. Hidden instances are skipped. Export is deterministic: the same inputs give identical
  bytes.
- `export <scene3d.json> <out-dir> --engine <engine>` writes the merged GLB into the engine's
  models folder and `<name>.scene3d.export.json` into its scenes folder (for example Godot
  `art/models/<name>.glb` and `art/layouts/<name>.scene3d.export.json`). The manifest lists nodes,
  collision shapes, LODs and stats. Godot `.tscn` scene generation is planned for later; import
  the GLB in the meantime.
- `--dry` prints what would be written without touching disk. After exporting, verify the GLB with
  `{{MESH}} validate <exported.glb>` and `{{MESH}} render <exported.glb>`.
