# Mesh formats, validation and render reference

The mesh CLI (`{{MESH}}`) and the 3D editor share the same loader, validator and renderer. Run
commands from the project folder. This page lists the full format support, validation codes,
render options and transform behaviour; for a step-by-step pass over one model see
`worked-example.md`.

## File formats

| Extension | Read | Write | Notes |
| --- | --- | --- | --- |
| `.glb` | yes | yes (preferred) | glTF 2.0 binary: JSON chunk + BIN chunk. Single buffer. |
| `.gltf` | yes | yes | glTF 2.0 JSON with an embedded `data:` buffer or a sibling `.bin`; external buffers and images resolve relative to the `.gltf` folder. |
| `.obj` | yes | converted to `.glb`/`.gltf` by `transform` | Wavefront OBJ. A sibling `.mtl` (via `mtllib`) supplies `Kd`, `d`/`Tr` and `map_Kd`; `map_Kd` textures are embedded as PNG/JPEG. |
| `.fbx` | yes | converted to `.glb`/`.gltf` by `transform` | FBX 7.0+ binary or ASCII. Keeps geometry, normals, UVs and flat material colours; embedded texture maps are skipped. |
| `.vox` | editor preview only | no | Not accepted by the mesh CLI. |

OBJ and FBX import goes through three.js loaders and produces the same normalised triangle model
as glTF: triangles (`mode` 4), world-space node transforms, material colours and optional
`baseColorTexture`. A converted model is always saved as glTF (`.glb` by default).

### glTF 2.0 coverage

- **Geometry:** triangle primitives (`mode` 4) with `POSITION`, optional `NORMAL`, optional
  `TEXCOORD_0` and optional indices. Other primitive modes are rejected with `unsupported-mode`.
- **Accessors:** byte offsets, byte strides, normalised integer components and all standard
  component types. Sparse accessors (base values plus sparse index/value overrides) decode
  directly; a sparse accessor does not need a base buffer view.
- **Nodes and scenes:** TRS (`translation`, `rotation`, `scale`) or `matrix`, composed through the
  node hierarchy and applied to world space before bounds, validation and rendering.
- **Materials and textures:** `baseColorFactor` and standard PBR texture references. The renderer
  samples `pbrMetallicRoughness.baseColorTexture` through `TEXCOORD_0` and multiplies it by
  `baseColorFactor`. Other PBR maps are counted and reported (for example `textures: 1`) but are
  not shaded. A missing/unreadable image, a missing image on an external path, or a textured
  primitive without UVs falls back to the flat base colour with one `warning:` on stderr.
- **Extensions:**
  - `KHR_draco_mesh_compression` decodes when a Draco decoder is available. The Node CLI loads the
    optional `draco3d` package automatically; the editor uses three's DRACO decoder.
  - `KHR_texture_basisu` and `.ktx2` images decode when a Basis transcoder is available (three's
    bundled transcoder is used by the Node CLI and editor); uncompressed RGBA KTX2 containers
    also decode with `ktx-parse`.
  - `KHR_texture_transform` is carried through scene export and applied when reading a material's
    texture transform.
  - `extensionsRequired` with no available decoder is an `unsupported-extension` error.
    `extensionsUsed` that was not decoded is a `used-extension` warning. Unknown extension names
    stay visible in `info` and `validate`.

### Loading errors

Errors print as `error <code>: <message>` (or a structured entry with `--json`) and exit 1:

| Code | Cause |
| --- | --- |
| `unsupported-format` | File extension is not `.glb`, `.gltf`, `.obj` or `.fbx`. |
| `not-found` | File cannot be read. |
| `bad-obj`, `bad-fbx` | The source file is empty, malformed or has no triangle geometry. FBX version errors mention that FBX 7.0+ is required. |
| `missing-buffer`, `bad-buffer`, `bad-path` | A `.gltf` buffer or image is missing, or a relative URI escapes the model folder. |
| `missing-image` | An external image referenced by a `.gltf` does not exist. |
| `decoder-unavailable` | Draco or compressed KTX2/Basis data is required, but its decoder is missing. Install `draco3d` or pass `dracoDecoder` / `ktx2Decoder` to the loader. |
| `bad-draco`, `bad-image`, `unsupported-mode`, `missing-position` | Malformed compressed data or an unsupported primitive. |
| `bad-glb`, `bad-json`, `unsupported-version`, `bad-accessor`, `bad-node`, `bad-material`, `bad-primitive` | Malformed glTF/GLB document or accessor/primitive. |

## `info`

Prints counts, world bounds, pivot offset, extensions and every node/material. `--json` returns
the same data as an object (`file`, `format`, `stats`, `bounds`, `nodes`, `materials`, `textures`,
`images`, `extensionsRequired`, `extensionsUsed`, `extensionsDecoded`).

```sh
{{MESH}} info models/crate.glb
```

```text
crate.glb: 12 triangles, 36 vertices, 1 nodes, 1 meshes, 1 materials, 1 textures
  bounds size 1, 1, 1  min (-0.5, 0, -0.5)  max (0.5, 1, 0.5)
  pivot offset (0, 0, 0)
  node 0 "node_0" mesh 0
  material 0 "CrateMat" textured rgba(0.8, 0.4, 0.2, 1)
```

Commands run on the same project's imported formats:

```sh
{{MESH}} info models/crate.obj
```

```text
crate.obj: 12 triangles, 36 vertices, 1 nodes, 1 meshes, 1 materials, 1 textures
  bounds size 1, 1, 1  min (-0.5, 0, -0.5)  max (0.5, 1, 0.5)
  pivot offset (0, 0, 0)
  node 0 "node_0" mesh 0
  material 0 "CrateMat" textured rgba(0.8, 0.4, 0.2, 1)
```

```sh
{{MESH}} info models/crate.fbx
```

```text
crate.fbx: 12 triangles, 36 vertices, 1 nodes, 1 meshes, 1 materials, 0 textures
  bounds size 1, 1, 1  min (-0.5, 0, -0.5)  max (0.5, 1, 0.5)
  pivot offset (0, 0, 0)
  node 0 "Cube" mesh 0
  material 0 "Mat" untextured rgba(0.319, 0.319, 0.319, 1)
```

```sh
{{MESH}} info models/crate-draco.glb
```

```text
crate-draco.glb: 12 triangles, 24 vertices, 1 nodes, 1 meshes, 0 materials, 0 textures
  bounds size 1, 1, 1  min (-0.5, 0, -0.5)  max (0.5, 1, 0.5)
  pivot offset (0, 0, 0)
  extensions required: KHR_draco_mesh_compression
  extensions used: KHR_draco_mesh_compression
  extensions decoded: KHR_draco_mesh_compression
  node 0 "Cube" mesh 0
```

## `validate`

Checks scale, pivot, extensions, material/texture references, normals, UVs and topology. Errors
make the command exit 1; warnings do not. `--json` returns
`{ ok, errors, warnings, stats }` with each issue as `{ code, path, message, count? }`.

```sh
{{MESH}} validate models/crate.glb
```

```text
ok crate.glb: 12 triangles, 36 vertices
```

### Checks and codes

| Code | Severity | Check |
| --- | --- | --- |
| `no-geometry`, `no-bounds`, `zero-bounds` | error | Mesh has triangles and finite, non-zero bounds. `stats.unit` estimates the unit from the largest dimension (`millimetres`, `metres`, `centimetres` or `large`). |
| `pivot-offset` | warning | Bottom centre `(center.x, min.y, center.z)` should be at the origin within 1% of the largest dimension. Message gives the distance and percentage. |
| `missing-normals`, `invalid-normal` | error | Every primitive needs `NORMAL`; every normal must be finite and unit length (tolerance `1e-3`). |
| `missing-uvs` | warning | Primitive has no `TEXCOORD_0` and no textured material. |
| `textured-without-uvs` | error | A textured material is used by a primitive without `TEXCOORD_0`. |
| `uv-out-of-range` | warning | UV coordinates outside 0..1 (tolerance `1e-4`). |
| `bad-topology` | error | Index count is not a multiple of 3. |
| `index-out-of-range` | error | A triangle references a vertex outside the primitive. |
| `repeated-index` | error | A triangle repeats a vertex index. |
| `degenerate-triangle` | error | A triangle has zero area. |
| `non-manifold-edge` | error | An edge is shared by more than two triangles. |
| `boundary-edge` | warning (error with `--watertight`) | An edge belongs to one triangle (open surface or hole). Vertices are welded by exact position, so normal/UV seams do not count as holes. |
| `unsupported-extension`, `used-extension` | error / warning | Required extensions without a decoder, or optional extensions not decoded. |
| `invalid-material`, `invalid-texture`, `invalid-image` | error | Primitive or material references a missing material/texture/image; `KHR_texture_basisu.source` is checked too. |
| `unresolved-image` | warning | An image could not be read or decoded (renderer falls back to the flat base colour). |

Example with failures and `--watertight`:

```sh
{{MESH}} validate models/broken.glb --watertight
```

```text
invalid broken.glb: 2 error(s), 1 warning(s)
  error invalid-normal [primitives[0]]: 2 normals are zero-length or not unit length
  error boundary-edge [primitives[0]]: 4 boundary edges (open mesh or holes)
  warning uv-out-of-range [primitives[0]]: 1 UV coordinates lie outside 0..1
```

Without `--watertight` the same file reports one error and two warnings (`boundary-edge` is a
warning). `--json` adds `stats` and `ok: false` around the same `errors`/`warnings` entries.

```sh
{{MESH}} validate models/roof.glb --watertight
```

```text
ok roof.glb: 396 triangles, 792 vertices
```

A material-seamed character mesh such as the sample `models/ninja.glb` reports its seams only
with `--watertight` (8 errors, `boundary-edge` per primitive); without the flag they are warnings
that do not fail the check.

## `render`

Writes a deterministic PNG with a fixed top-left lambert light and orthographic framing. Run it
from the project folder and write previews under `.studio/tmp/`.

| Option | Values | Default |
| --- | --- | --- |
| `out.png` | output path; parent folders are created | `<model-dir>/<stem>.four-view.png` |
| `--views` | `four` (front, right, back, left) or a comma list of `front,right,back,left` | `four` (2 columns: front, right / back, left) |
| `--turntable N` | 1–64 frames around the vertical axis | off |
| `--columns C` | sheet columns for `--turntable` | 4 |
| `--size S` | integer 16–2048 per panel, in pixels | 256 |
| `--background` | `transparent` or `#rgb`/`#rrggbb` | `transparent` |
| `--wireframe` | overlay triangle edges | off |
| `--texture` / `--no-texture` | sample `baseColorTexture` or use flat `baseColorFactor` | textures on |

View directions are glTF `+Y` up: front looks along `-Z`, right along `-X`, back along `+Z`,
left along `+X`. The command prints the written path and sheet dimensions:

```sh
{{MESH}} render models/crate.glb .studio/tmp/crate.png
{{MESH}} render models/crate.glb .studio/tmp/crate-turn.png --turntable 4 --size 128
{{MESH}} render models/crate.glb .studio/tmp/crate-front.png --views front --size 256
```

```text
wrote .studio/tmp/crate.png (512x512)
wrote .studio/tmp/crate-turn.png (512x128)
wrote .studio/tmp/crate-front.png (256x256)
```

`--background "#223344" --wireframe --no-texture` are accepted together. A missing texture prints
one `warning: ...` on stderr and the render still succeeds. Always open the PNG you wrote; confirm
the silhouette, that the model sits on its pivot, that the front view has the expected face, and
that winding is not flipped.

## `transform`

Applies a combined `translate × rotate × scale × pivot` transform to the root nodes, writes glTF
and prints the new bounds. Root `matrix` nodes are converted to TRS.

```sh
{{MESH}} transform <in> [out] [--scale S|x,y,z] [--rotate rx,ry,rz] [--translate x,y,z]
          [--pivot origin|feet|center]
```

- `--scale`, `--rotate` (degrees), `--translate` take one number (uniform / X only) or three
  comma-separated numbers.
- `--pivot feet` moves the bottom centre of the bounds to the origin before the other
  operations; `center` moves the bounds centre; `origin` (default) leaves the pivot alone.
- `out` defaults to the input for `.glb`/`.gltf`, or `<stem>.glb` for `.obj`/`.fbx`. Output format
  follows the `out` extension (`.glb` or `.gltf`). Writing `.gltf` copies external buffers beside
  the output; prefer `.glb` when moving files between folders.

```sh
{{MESH}} transform models/crate.glb models/crate-2m.glb --scale 2 --pivot feet
{{MESH}} transform models/crate.obj models/crate-from-obj.glb
```

```text
wrote models/crate-2m.glb: bounds size 2, 2, 2  min (-1, 0, -1)  max (1, 2, 1)
wrote models/crate-from-obj.glb: bounds size 1, 1, 1  min (-0.5, 0, -0.5)  max (0.5, 1, 0.5)
```

`transform` is for small corrections (scale, origin, final orientation). Re-export from the authoring
tool or generator when geometry itself is wrong.
