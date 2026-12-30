# Scene3D prefabs, collision, LOD, rendering and export reference

A scene3d file (`<name>.scene3d.json`, format `cosprite/scene3d@1`) places model instances with
transforms, adds collision shapes and LOD levels, and exports to one merged GLB or an engine-shaped
folder. File references are relative to the scene3d file's folder (or `--root DIR` when given).

```sh
{{SCENE3D}} info      <scene3d.json> [--root DIR] [--json]
{{SCENE3D}} validate  <scene3d.json> [--root DIR] [--json]        # exits 1 on errors
{{SCENE3D}} collision <scene3d.json> [--root DIR] [--fail-on-overlap] [--json]
{{SCENE3D}} lod       <scene3d.json> [--root DIR] [--distance D] [--json]
{{SCENE3D}} render    <scene3d.json> [out.png] [--root DIR] [--view front|right|back|left]
                      [--views four|front,right,back,left] [--turntable N] [--columns C] [--size S]
                      [--background transparent|#rrggbb] [--wireframe] [--texture|--no-texture]
{{SCENE3D}} export    <scene3d.json> <out.glb|out-dir> [--engine none|godot|unity|unreal|gamemaker|phaser]
                      [--root DIR] [--dry] [--json]
```

## Scene file shape

```jsonc
{
  "format": "cosprite/scene3d@1",
  "units": "m",
  "meta": { "name": "Harbor crates" },
  "instances": [
    {
      "id": "crate_a",                    // required, unique
      "name": "Crate A",                  // optional display/node name (defaults to id)
      "model": "crate.glb",               // .glb, .gltf, .obj or .fbx, relative path
      "rig": "crate.rig3d.json",          // optional, validated if present
      "clip": "idle",                     // optional, needs <model>.anim3d.json with that clip
      "transform": { "p": [0, 0, 0], "r": [0, 0, 0, 1], "s": [1, 1, 1] },
      "visible": true
    },
    { "id": "crate_b", "name": "Crate B", "model": "crate-split.glb",
      "transform": { "p": [1.5, 0, 0], "r": [0, 0, 0, 1], "s": [1, 1, 1] }, "visible": true }
  ],
  "collision": [
    { "id": "crate_a_box", "instance": "crate_a", "type": "box" },
    { "id": "crate_b_sphere", "instance": "crate_b", "type": "sphere", "radius": 0.6 }
  ],
  "lods": [
    { "id": "crate_a_near", "instance": "crate_a", "model": "crate.glb", "maxDistance": 10 },
    { "id": "crate_a_far", "instance": "crate_a", "model": "crate-from-obj.glb" }
  ]
}
```

- `units` defaults to `"m"`; anything else warns `non-metre-units`.
- Transforms default to identity: `p` is a 3-vector, `r` a unit quaternion `[x, y, z, w]` (or any
  non-zero quaternion), `s` a 3-vector. A zero scale warns `zero-scale`.
- References may use subfolders inside the scene folder but must stay inside it: absolute paths,
  URLs/`scheme:` references and `..` escapes are rejected (`absolute-ref`, `escaping-ref`,
  `bad-ref`). Use forward slashes.
- `rig` must be `.rig3d.json` and validate; `clip` looks for `<model-stem>.anim3d.json` beside the
  model. Both are validated, but **rendering and export are static**: the visible instances render
  in their rest pose, and the merged GLB does not carry skins, skeletons or animations. Export an
  animated model GLB separately for moving characters.

## `info` and `validate`

```sh
{{SCENE3D}} info models/harbor.scene3d.json
```

```text
harbor.scene3d.json (cosprite/scene3d@1): 2 instance(s), 2 visible, 2 collider(s), 2 LOD level(s)
  instance crate_a "Crate A": crate.glb — 12 triangles, size (1, 1, 1)
  instance crate_b "Crate B": crate-split.glb — 12 triangles, size (1, 1, 1)
  lod crate_a_near for crate_a: crate.glb up to 10
  lod crate_a_far for crate_a: crate-from-obj.glb
```

```sh
{{SCENE3D}} validate models/harbor.scene3d.json
```

```text
ok harbor.scene3d.json: 2 instance(s), 2 collider(s), 2 LOD level(s)
```

`info` adds loaded triangle counts and each instance's mesh size (JSON adds bounds and per-instance
fields); both exit 1 on errors and print each error and warning with path and code. Validation error codes: `bad-json`, `bad-scene3d`, `bad-format`,
`bad-meta`, `bad-instance`, `bad-instance-id`, `duplicate-instance`, `bad-instance-name`,
`bad-visible`, `bad-ref`, `absolute-ref`, `escaping-ref`, `bad-model-format`, `missing-model`,
`missing-rig`, `bad-rig-format`, `bad-rig`, `bad-clip`, `missing-anim`, `bad-anim`, `unknown-clip`,
`bad-transform`, `bad-collider`, `bad-collider-id`, `duplicate-collider`, `collider-instance`,
`bad-collider-type`, `bad-collider-size`, `bad-collider-radius`, `bad-collider-points`,
`bad-collider-center`, `bad-lod`, `bad-lod-id`, `duplicate-lod`, `lod-instance`,
`missing-lod-model`, `bad-lod-distance`. Warnings: `non-metre-units`, `zero-scale`,
`duplicate-lod-distance`.

A badly referenced scene:

```sh
{{SCENE3D}} validate models/bad.scene3d.json
```

```text
problems bad.scene3d.json: 1 instance(s), 1 collider(s), 1 LOD level(s)
  error missing-model [instances[0].model]: instance "a" references missing model "missing.glb"
  error collider-instance [collision[0].instance]: collider "a" references unknown instance "nope"
  error bad-lod-distance [lods[0].maxDistance]: lod "a_lod" maxDistance must be a positive number
  warning zero-scale [instances[0].transform.s]: instance "a" has a zero scale on an axis
```

`--json` returns `{ file, ok, errors, warnings, counts, instances }` for `validate` (and richer
per-instance reports for `info`, `collision`, `lod`).

## Collision shapes and overlaps

Colliders are defined in the instance's local space; all three types are treated as convex shapes
world-transformed by the instance transform.

| `type` | fields | world shape |
| --- | --- | --- |
| `box` | optional `size: [x,y,z]` (positive, defaults to the model bounds size), optional `center: [x,y,z]` offset added to the model bounds centre (default `[0,0,0]`) | the eight transformed corners reduced to a world axis-aligned box (a rotated box becomes its AABB) |
| `sphere` | optional `radius` (positive; when omitted, the farthest transformed vertex from the centre), optional `center` offset from the model bounds centre | a world sphere: centre transformed by the instance matrix; a supplied `radius` is used in world units (it is not multiplied by instance scale), while an omitted radius is computed from transformed vertices |
| `convex` | optional `points: [[x,y,z], ...]` (at least 4 local points); when omitted, all transformed mesh vertices are used | convex hull support points, deduplicated to 6 decimal places |

- `validate` rejects a collider whose `instance` does not exist (`collider-instance`), a missing
  type, invalid sizes/radii/points, or duplicate collider ids. A collider whose mesh has no usable
  bounds/vertices is a `collision` error.
- Overlap checks run on every pair of colliders belonging to **different instances** (colliders on
  the same instance are never tested against each other), using GJK on support functions, so any
  mix of box, sphere and convex is handled deterministically.
- Without `--fail-on-overlap`, overlaps are printed but the command still exits 0; with
  `--fail-on-overlap` any overlap exits 1. Validation errors always exit 1 and also appear in the
  `errors` list (`collider`, `missing-collider-model`, `model-load`).

```sh
{{SCENE3D}} collision models/harbor.scene3d.json
```

```text
ok harbor.scene3d.json: 2 instance(s), 2 collider(s), 0 overlap(s)
  instance crate_a: bounds (-0.5, 0, -0.5)..(0.5, 1, 0.5) size (1, 1, 1)
  instance crate_b: bounds (1, 0, -0.5)..(2, 1, 0.5) size (1, 1, 1)
  collider crate_a_box [box] on crate_a: center (0, 0.5, 0) size (1, 1, 1)
  collider crate_b_sphere [sphere] on crate_b: center (1.5, 0.5, 0) size (—) radius 0.6
```

An overlapping pair with `--fail-on-overlap`:

```sh
{{SCENE3D}} collision models/overlap.scene3d.json --fail-on-overlap
```

```text
ok overlap.scene3d.json: 2 instance(s), 2 collider(s), 1 overlap(s)
  instance a: bounds (-0.5, 0, -0.5)..(0.5, 1, 0.5) size (1, 1, 1)
  instance b: bounds (0, 0, -0.5)..(1, 1, 0.5) size (1, 1, 1)
  collider a_box [box] on a: center (0, 0.5, 0) size (1, 1, 1)
  collider b_box [box] on b: center (0.5, 0.5, 0) size (1, 1, 1)
  overlap a_box [box] × b_box [box] (a × b)
```

(Exit code 1. The JSON shape is `{ file, ok, errors, warnings, instances, colliders, overlaps }`,
where each overlap lists `a`, `b`, `instances: [a, b]` and `types: [typeA, typeB]`.)

## LOD levels

Each LOD entry is `{ id, instance?, model, maxDistance? }`. Entries with the same `instance` (or
none, grouped as `"default"`) form a LOD group. Levels are sorted high detail first: finite
`maxDistance` ascending, then unbounded levels in input order. Selection for a view distance picks
the first level whose `maxDistance` is absent (unbounded) or at least the distance; if every
level is bounded and the distance is beyond the last, the last (lowest-detail) level is returned.
A missing `maxDistance` is unbounded; zero/negative/non-numeric is `bad-lod-distance`; duplicate
finite distances in one group warn `duplicate-lod-distance`.

```sh
{{SCENE3D}} lod models/harbor.scene3d.json
```

```text
ok harbor.scene3d.json: 1 LOD group(s)
  group crate_a:
    crate_a_near: crate.glb — 12 triangles, up to 10
    crate_a_far: crate-from-obj.glb — 12 triangles, unbounded
  distance 0 → crate_a_near (12 triangles)
  distance 1 → crate_a_near (12 triangles)
  distance 5 → crate_a_near (12 triangles)
  distance 10 → crate_a_near (12 triangles)
  distance 20 → crate_a_far (12 triangles)
  distance 50 → crate_a_far (12 triangles)
  distance 100 → crate_a_far (12 triangles)
```

Default sample distances are `[0, 1, 5, 10, 20, 50, 100]`; `--distance D` reports one distance:

```sh
{{SCENE3D}} lod models/harbor.scene3d.json --distance 20
```

```text
ok harbor.scene3d.json: 1 LOD group(s)
  group crate_a:
    crate_a_near: crate.glb — 12 triangles, up to 10
    crate_a_far: crate-from-obj.glb — 12 triangles, unbounded
  distance 20 → crate_a_far (12 triangles)
```

`--json` returns `{ file, ok, errors, warnings, groups: [{ instance, levels: [{ id, model,
maxDistance, triangles, vertices, bounds }] }], selections: [{ instance, distance, lod,
triangles }] }`.

## Scene preview render

The preview composites the visible instances with the deterministic software rasterizer,
transforms normals with the inverse-transpose and samples base-colour textures. Hidden instances
are skipped; with no visible instances it fails with `error: scene has no visible instances to
render`. Validation errors stop the render. Without an explicit output path a still writes
`<stem>.scene3d.png` and a turntable writes `<stem>.scene3d.turntable.png` beside the scene; pass
`.studio/tmp/...` as the output argument to keep previews out of the asset folders.

```sh
{{SCENE3D}} render models/harbor.scene3d.json .studio/tmp/harbor.png
{{SCENE3D}} render models/harbor.scene3d.json .studio/tmp/harbor-turn.png --turntable 4 --size 96
```

```text
wrote .../.studio/tmp/harbor.png (512x512)
wrote .../.studio/tmp/harbor-turn.png (384x96)
```

- Default: 2×2 four-view sheet for the 256-pixel cell size, order front, right / back, left.
  `--view right` writes a single view; `--views front,right` picks a list; `--size S` is the cell
  size (default 256, 16–2048).
- `--turntable N` (or bare `--turntable` = 8) writes N yawed views with `--columns C` (default 4).
- `--background transparent` (default) or `#rrggbb`; `--wireframe`; textures render by default and
  `--no-texture` shades flat with the base colour factor. Preview warnings on stderr fall back to
  base colour.

## GLB assembly and texture-preserving merge

`export <scene> <out.glb>` or a directory runs `assembleSceneGLB` over the **visible** instances:

- **Meshes:** one shared glTF mesh per unique model reference path (resolved relative to the scene
  folder). Two instances of `crate.glb` share one mesh and become two nodes; visually identical
  models at different paths (e.g. `crate.glb` and `crate-from-obj.glb`) remain separate meshes.
  Hidden instances are excluded and counted as `hidden` in stats.
- **Nodes:** one node per visible instance, named `name` or its `id`, carrying only the non-identity
  parts of `{p, r, s}` (translation/rotation/scale). Order matches the scene's instance order.
- **Geometry:** positions (Float32), normals (Float32, when present), `TEXCOORD_0` (Float32, when
  present) and indices (`Uint16`, or `Uint32` when a primitive's largest index exceeds 65535). Every
  mesh/material/primitive keeps its vertex and index buffers inside one binary GLB.
- **Materials:** deduplicated by `(name, baseColorFactor, alphaMode, doubleSided, texture
  reference)`. The output material keeps `name`, `pbrMetallicRoughness.baseColorFactor`, and
  `alphaMode` (when not `OPAQUE`) and `doubleSided` (when true), plus `baseColorTexture` when the
  source has a decodable PNG/JPEG base-colour image.
- **Textures and images:** base-colour image bytes are embedded in the GLB buffer and deduplicated
  by `(mimeType, sha256(bytes))`; samplers are deduplicated by `(magFilter, minFilter, wrapS,
  wrapT)` and preserved (named when the source sampler had a name); textures are deduplicated by
  `(image, sampler)`. `texCoord` is kept when the source defined it; a `KHR_texture_transform` is
  copied and added to `extensionsUsed`.
- **Not carried by the merge:** only the base-colour texture is kept. Metallic/roughness, normal,
  occlusion and emissive textures, metallic/roughness factors, emissive factors, `alphaCutoff`,
  skins, skins' inverse bind matrices, rigs, cameras, lights and animations are not written. Model
  sources should therefore use glTF materials for geometry and base colour; finish PBR materials
  on the exported GLB if a target engine needs them. Images whose bytes are missing or cannot be
  identified as PNG/JPEG are skipped (the material falls back to its base colour factor).
- **Output document:** `asset: { version: "2.0", generator: "cosprite-scene3d" }`, one scene named
  from `meta.name` or `meta.title` (fallback `Scene`), nodes, meshes, materials, optional
  `textures/images/samplers`, `extensionsUsed` (when `KHR_texture_transform` is used), one padded
  binary buffer.

Example with the same textured crate placed twice:

```json
{
  "format": "cosprite/scene3d@1",
  "units": "m",
  "meta": { "name": "Crate yard" },
  "instances": [
    { "id": "left", "model": "crate.glb", "transform": { "p": [-1, 0, 0] } },
    { "id": "right", "model": "crate.glb", "transform": { "p": [1, 0, 0] } }
  ]
}
```

```sh
{{SCENE3D}} export models/textured.scene3d.json .studio/tmp/textured.glb
{{MESH}} info .studio/tmp/textured.glb
```

```text
wrote .../.studio/tmp/textured.glb
  2 instance(s), 1 mesh(es), 24 triangles, 72 vertices
  bounds (-1.5, 0, -0.5)..(1.5, 1, 0.5) size (3, 1, 1)
textured.glb: 24 triangles, 72 vertices, 2 nodes, 1 meshes, 1 materials, 1 textures
  bounds size 3, 1, 1  min (-1.5, 0, -0.5)  max (1.5, 1, 0.5)
  pivot offset (0, 0, 0)
  node 0 "left" mesh 0
  node 1 "right" mesh 0
  material 0 "CrateMat" textured rgba(0.8, 0.4, 0.2, 1)
```

One material/texture is shared, the mesh is shared, and the two nodes carry the two placements.
If a scene references a model with a missing texture, the merge simply skips the undecodable image
and keeps `baseColorFactor`; `mesh info` then reports `0 textures` on that material.

## Exporting to a `.glb` or an engine folder

```sh
{{SCENE3D}} export models/harbor.scene3d.json build/harbor.glb
```

```text
wrote .../build/harbor.glb
  2 instance(s), 2 mesh(es), 24 triangles, 60 vertices
  bounds (-0.5, 0, -0.5)..(2, 1, 0.5) size (2.5, 1, 1)
```

A path ending in `.glb` writes only that file. Any other path (including a folder that does not
exist yet) is an export root: the merged GLB goes into the selected engine's models folder as
`<stem>.glb`, and `<stem>.scene3d.export.json` goes into its scenes folder. `--engine` defaults to
`none`. Unknown engines fail before touching files:

```sh
{{SCENE3D}} export models/harbor.scene3d.json build/out --engine bogus
```

```text
error: unknown engine "bogus" (use none, godot, unity, unreal, gamemaker, phaser)
```

| `--engine` | models folder | scenes folder |
| --- | --- | --- |
| `none` | `models/` | `scenes/` |
| `godot` | `art/models/` | `art/layouts/` |
| `unity` | `Assets/Art/Models/` | `Assets/Art/Layouts/` |
| `unreal` | `Content/Art/Models/` | `Content/Art/Layouts/` |
| `gamemaker` | `models/` | `rooms/layouts/` |
| `phaser` | `public/assets/models/` | `src/levels/` |

```sh
{{SCENE3D}} export models/harbor.scene3d.json build/godot --engine godot
```

```text
wrote .../build/godot/art/models/harbor.glb, .../build/godot/art/layouts/harbor.scene3d.export.json
  2 instance(s), 2 mesh(es), 24 triangles, 60 vertices
  bounds (-0.5, 0, -0.5)..(2, 1, 0.5) size (2.5, 1, 1)
  engine godot, scene stub .../build/godot/art/layouts/harbor.scene3d.export.json
```

`--dry` runs validation and assembly, prints the paths that would be written, and writes nothing:

```sh
{{SCENE3D}} export models/harbor.scene3d.json build/godot --engine godot --dry
```

```text
would write .../build/godot/art/models/harbor.glb, .../build/godot/art/layouts/harbor.scene3d.export.json
  2 instance(s), 2 mesh(es), 24 triangles, 60 vertices
  bounds (-0.5, 0, -0.5)..(2, 1, 0.5) size (2.5, 1, 1)
  engine godot, scene stub .../build/godot/art/layouts/harbor.scene3d.export.json
```

The folder export manifest (`<stem>.scene3d.export.json`, format
`cosprite/scene3d-export@1`, `generator: "cosprite-scene3d"`) has:

```jsonc
{
  "format": "cosprite/scene3d-export@1",
  "engine": "godot",
  "engineName": "Godot",
  "scene": "harbor",
  "glb": "../models/harbor.glb",       // relative to the manifest's scenes folder
  "generator": "cosprite-scene3d",
  "nodes": [
    { "name": "Crate A", "instance": "crate_a", "mesh": "crate.glb",
      "translation": [0, 0, 0], "rotation": [0, 0, 0, 1], "scale": [1, 1, 1] },
    { "name": "Crate B", "instance": "crate_b", "mesh": "crate-split.glb",
      "translation": [1.5, 0, 0], "rotation": [0, 0, 0, 1], "scale": [1, 1, 1] }
  ],
  "collision": [ /* scene collision definitions, unchanged */ ],
  "lods": [ /* scene LOD entries, unchanged */ ],
  "stats": {
    "instances": 2, "triangles": 24, "vertices": 60,
    "bounds": { "min": [-0.5, 0, -0.5], "max": [2, 1, 0.5], "size": [2.5, 1, 1], "center": [0.75, 0.5, 0] }
  },
  "notes": "Import the GLB into Godot; a .tscn scene export is planned for later."
}
```

(Other engines use `Import the GLB into <Engine>; this manifest lists the instances for
placement.` with the engine's display name. No `.tscn`/prefab file is generated yet.)

Output rules:

- A path ending in `.glb` writes only that file. A `.gltf` or `.json` output path is rejected
  with `bad-output` (without writing): export writes a `.glb` file or a directory.
- A folder path writes both files and reports `files: [glb, stub]`; validation errors make the
  export fail (`ok: false`, no files written) and exit 1 after printing the validation errors.
- `--json` returns `{ file, ok, errors, mode: "glb"|"dir", engine, outDir?, glb, stub, files,
  stats, warnings }`; stats include `instances`, `hidden`, `meshes`, `materials`, `triangles`,
  `vertices`, `uniqueTriangles`, `uniqueVertices`, `bounds`, and when present `images`, `textures`,
  `samplers`. `uniqueTriangles`/`uniqueVertices` count each shared mesh once; `triangles` and
  `vertices` sum every visible instance.
- Export is deterministic: byte-identical inputs give the same GLB and manifest, and directory
  output creates folders as needed.
