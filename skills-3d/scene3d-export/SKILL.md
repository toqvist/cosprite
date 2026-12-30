---
name: scene3d-export
description: Use when assembling cosprite 3D models into a prefab or scene, checking collision shapes and LOD levels, rendering a composite preview, or exporting a texture-preserving merged GLB and engine folders from a scene3d.json file.
---

# Build a 3D prefab and export it

A 3D prefab is a `*.scene3d.json` file (`cosprite/scene3d@1`). It places glTF model instances in
one scene, lists optional collision shapes, and records LOD levels with view distances. The `.glb`
files stay the source of truth for geometry, materials and rigs; the scene file only references
them. Run every command from the project folder.

Full schema, validation codes, collision and LOD rules, merge and manifest reference:
[`references/scene-and-export.md`](references/scene-and-export.md).

```sh
{{SCENE3D}} help
{{SCENE3D}} validate  <scene3d.json> [--root DIR] [--json]
{{SCENE3D}} info      <scene3d.json> [--root DIR] [--json]
{{SCENE3D}} collision <scene3d.json> [--root DIR] [--fail-on-overlap] [--json]
{{SCENE3D}} lod       <scene3d.json> [--root DIR] [--distance D] [--json]
{{SCENE3D}} render    <scene3d.json> .studio/tmp/<name>.png [--root DIR] [--view front] [--views four] \
                      [--turntable N] [--columns C] [--size S] [--background transparent|#rrggbb] \
                      [--wireframe] [--texture|--no-texture]
{{SCENE3D}} export    <scene3d.json> <out.glb|out-dir> [--engine godot|unity|unreal|gamemaker|phaser|none] \
                      [--root DIR] [--dry] [--json]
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
    { "id": "hero_far", "instance": "hero", "model": "models/hero_low.glb" }
  ],
  "meta": { "name": "Town square" }
}
```

Rules (full tables and examples in `references/scene-and-export.md`):

- **References** (`model`, `rig`, LOD `model`) are relative to the `scene3d.json` folder (pass
  `--root DIR` to resolve from a project root instead). Model references may be `.glb`, `.gltf`,
  `.obj` or `.fbx`; export always merges them into one `.glb`. Absolute paths, URLs and `..`
  escapes are errors.
- **Transforms** use `{ p, r, s }`: position in metres, non-zero quaternion `[x, y, z, w]`, scale.
- **Units** default to `"m"`; other values warn `non-metre-units`.
- **Collision**: `instance` must exist. `box` uses the mesh bounds (or explicit local `size`/
  `center`, treated as a world AABB after transform); `sphere` uses explicit `radius` or the
  farthest transformed vertex, with optional `center`; `convex` uses the mesh vertices or an
  explicit `points` list of at least four `[x, y, z]` points. Overlaps are tested only between
  colliders of different instances, using GJK for every mix of box/sphere/convex.
- **LODs** group by `instance` (or `"default"` when omitted). Sort levels high detail first with
  increasing `maxDistance`, and omit `maxDistance` on the lowest-detail level. Selection picks
  the first level covering the view distance, else the last level.
- **Instance clips** look for `<model-stem>.anim3d.json` beside the model. `rig` and `clip` are
  validated, but rendering and merging are static (rest pose); animated GLB export is a separate
  model step.

## 2. Validate, inspect, check collision and LOD, render

- `validate` exits 1 on errors: bad format, duplicate ids, escaping or missing references, bad
  transforms, invalid collision specs, unknown clip ids and bad LOD distances. Fix every error
  before exporting.
- `info` prints per-instance triangle counts and bounds plus LOD entries.
- `collision` builds every collider in world space and reports pairwise overlaps between
  different instances. Overlaps are reported but exit 0 unless you pass `--fail-on-overlap`.
- `lod` reports each level's triangle count and the selected level at sampled distances (or the
  one `--distance D` you pass). Use it to check far levels really are cheaper.
- `render` composites the visible instances into one world-space mesh and writes a deterministic
  preview: four views by default, or `--view right`, `--views front,right`, or a `--turntable N`
  sheet. Read the PNG to check placement, scale and orientation before finishing.

## 3. Export

- `export <scene3d.json> <out.glb>` writes one merged GLB: a shared mesh per unique model
  reference, one node per visible instance with its non-identity transform, and a deterministic
  binary layout. Hidden instances are skipped. Materials and base-colour PNG/JPEG textures are
  preserved and deduplicated across instances (same image bytes and sampler share one image/
  texture/sampler; same material definition shares one material), including `TEXCOORD_0` UVs,
  normals, `baseColorFactor`, `alphaMode` and `doubleSided`, plus `KHR_texture_transform` when
  present. Metallic/roughness, normal, occlusion and emissive maps, skins, rigs and animations
  are not carried into the merge; finish those on the exported GLB if needed.
- `export <scene3d.json> <out-dir> --engine <engine>` writes the merged GLB into the engine's
  models folder and `<name>.scene3d.export.json` into its scenes folder, for example Godot
  `art/models/<name>.glb` and `art/layouts/<name>.scene3d.export.json`. The manifest
  (`cosprite/scene3d-export@1`) lists nodes, collision shapes, LODs and stats; the `glb` field is
  relative to the manifest's scenes folder. Godot `.tscn` scene generation is planned for later;
  import the GLB in the meantime.
- `--dry` prints what would be written without touching disk. After exporting, verify the GLB
  with `{{MESH}} validate <exported.glb>` and `{{MESH}} render <exported.glb>`.
