# 3D rig, IK, constraints and op reference

Rig data lives beside the model in `<model>.rig3d.json` (`cosprite/rig3d@1`). The `.glb`/`.gltf`
keeps geometry, materials, skin weights (`JOINTS_0`/`WEIGHTS_0`) and inverse bind matrices; the
sidecar names the joints, their parent chain and roles, and stores IK, constraints, controls,
springs, parameters, blend shapes and switches. Older sidecars without the optional arrays stay
readable.

```sh
{{RIG3D}} info    <model.glb|gltf> [--rig rig3d.json] [--anim anim3d.json] [--json]
{{RIG3D}} ops
{{RIG3D}} apply   <model.glb|gltf> [--rig rig3d.json] [--anim anim3d.json] <ops.json|-> [--out out.glb] [--dry]
{{RIG3D}} analyze <model.glb|gltf> [--rig rig3d.json] [--anim anim3d.json] [--clip ID] [--ground Y] [--json]
```

Default sidecars are `<stem>.rig3d.json` and `<stem>.anim3d.json` next to the model. `apply`
reads `-` from stdin and applies ops atomically to a deep copy: if an op fails, nothing is written
and the error names the index and op. On success it prints a JSON summary of what was written and
the validation checks. `--out other.glb` writes the skin/sidecars beside the new model; `--dry`
prints the summary without touching disk.

```sh
{{RIG3D}} apply models/biped.glb ops-rig.json --dry
```

```json
{
  "ok": true,
  "dry": true,
  "wrote": { "gltf": null, "rig": null, "anim": null },
  "results": ["biped"],
  "checks": { "rig": { "ok": true, "errors": [], "warnings": [] }, "anim": null }
}
```

Re-running a skeleton build fails cleanly and leaves files unchanged:

```text
error: op 0 (addJoint): joint "root" already exists
```

## `rig3d ops`

```sh
{{RIG3D}} ops
```

Prints JSON with the live names; trust its lists over this page if they differ:

- **ops:** `addJoint`, `bindJoint`, `bind`, `autoRig`, `addIK`, `addConstraint`, `addSpring`,
  `addParam`, `addShape`, `addSwitch`, `setRoles`, `addClip`, `removeClip`, `setKey`, `motion`,
  `style`, `inbetween`, `overlap`, `settle`, `bake`.
- **motions:** `idle`, `breathe`, `blink`, `talk`, `walk`, `wave`, `nod`, `headTurn`, `shrug`,
  `jump`, `take`, `point`.
- **styles:** `limited-tv`, `full`, `snappy`, `rubber-hose`, `anime-limited`.
- **eases:** `linear`, `in`, `out`, `inOut`, `slowIn`, `slowOut`, `snap`, `anticipate`,
  `overshoot`, `back` (or a 4-number cubic-bezier array).

## `info` output

```sh
{{RIG3D}} info models/creature.glb
```

```text
creature.glb: 36 triangles, 72 vertices, 1 skin(s)
  rig creature.rig3d.json: 4 joints, 0 IK, 4 constraints, 1 springs, 1 params, 1 shapes, 1 switches
    joint root node 4 t(0, 0, 0)
    joint   body node 0 parent root t(0, 0, 0)
    joint     head node 1 parent body t(0, 1, 0)
    joint   look_ctrl node 7 parent root t(1, 2, 0)
  roles: root=root, hips=body, spine=body, head=head, face=[object Object]
  spring head_spring: head stiffness 120, damping 8
  param smile: [0..1] default 0 step 0.05 drives shape:Body.smile, switch:eyes.active
  shape 0.smile: 2 vertex delta(s)
  switch eyes: node 1 active open variants open, shut
  anim creature.anim3d.json: 2 clip(s) at 24 fps
    clip blink: 48f loop, 1 track(s)
    clip talk: 46f, 4 track(s)
```

`--json` adds the full rig, clips, skins and `checks.rig` / `checks.anim` validation arrays. Object-valued
roles such as `face` print as `[object Object]` in the text summary; read them from `--json`.

## Sidecar shape

```jsonc
{
  "format": "cosprite/rig3d@1",
  "gltf": "body.glb",                    // sibling file name, no paths
  "skeleton": {
    "joints": [
      { "id": "root", "node": 4, "parent": null, "bind": { "t": [0, 0, 0], "r": [0, 0, 0, 1], "s": [1, 1, 1] }, "control": true }
    ],
    "roles": { "root": "root", "hips": "hips", "spine": ["spine"], "arm_l": ["upperarm_l", "forearm_l", "hand_l"], "ground": 0.08 }
  },
  "ik": [ { "id": "leg_l", "joints": ["thigh_l", "shin_l"], "target": "foot_ctrl_l", "bend": [0, 0, 1], "tip": "foot_l" } ],
  "constraints": [ /* see below */ ],
  "controls": [ { "id": "foot_ctrl_l", "joint": "foot_ctrl_l" } ],
  "springs": [ /* ... */ ],
  "params": [ /* ... */ ],
  "shapes": [ /* ... */ ],
  "switches": [ /* ... */ ]
}
```

Joint `bind` is local to the parent. `node` is the glTF node index the joint animates; `control:
true` marks a joint that carries no skin weights (IK/aim handles). `gltf` must be a sibling file
name, never an absolute or escaping path.

## Skeleton and binding ops

| op | fields | behaviour |
| --- | --- | --- |
| `autoRig` | `landmarks`, optional `ik: false`, `bind: false`, `node`, `bend: [x,y,z]` | Landmark-driven biped. Required: `hips`, `chest`. Optional: `neck`, `head` (or `headTop`), `shoulder_l/r`, `elbow_l/r`, `wrist_l/r`, `hand_l/r`, `hip_l/r`, `knee_l/r`, `ankle_l/r`, `toe_l/r`, `ground`. Creates `root`, `hips`, `spine`, optional `neck`, `head`, arm chain `upperarm_*`/`forearm_*`/`hand_*`, leg chain `thigh_*`/`shin_*`/`foot_*`, control joints `foot_ctrl_*`, roles (`root`, `hips`, `spine`, `head`, `arm_*`, `leg_*`, `foot_ctrl_*`, `ground`), leg IK and auto skin binding for unskinned mesh nodes. `ground` defaults to the lowest of hips and ankles. `ik: false` skips controls/IK; `bind: false` skips skinning; `node` binds that mesh node only. `_l` is the character's own left (`+X` when facing `+Z`). |
| `addJoint` | `id`, optional `name`, `parent`, `node`, `bind: { t, r, s }`, `length`, `control` | Adds a joint; parent must exist. With `node` it attaches to an existing glTF node (bind defaults from the node); without it creates a glTF joint node and attaches it under the parent's node. `r` is a quaternion `[x, y, z, w]`. |
| `bindJoint` | `id` (or `joint`), optional `node`, `parent`, `bind`, `length`, `name`, `control` | Moves or reparents an existing joint; rejects cycles. Setting `bind` updates the joint's glTF node TRS. `control: false` clears the flag. |
| `bind` | `node`, and either `joint` or `joints: [...]` | `joint` = rigid bind (weight 1). `joints` = smooth weights from each vertex to the nearest joint segments (up to 4 influences, inverse-square distance falloff, normalised, 1% of bounds epsilon). Writes `JOINTS_0`/`WEIGHTS_0`, a skin and inverse bind matrices into the glTF and sets `node.skin`. Reuses an existing skin with the same joint list. Without `joint`/`joints` it uses all non-control joints. |
| `setRoles` | `roles: { ... }` | Merges into `skeleton.roles`. Values name existing joints (string or list); `ground` is a number; `facing` is a string; `face` is validated (see below). Roles drive library motions, IK defaults, contact analysis and face acting. |

Example manual chain:

```json
[
  { "op": "addJoint", "id": "root", "bind": { "t": [0, 0, 0] }, "control": true },
  { "op": "addJoint", "id": "body", "parent": "root", "bind": { "t": [0, 0.5, 0] } },
  { "op": "addJoint", "id": "head", "parent": "body", "bind": { "t": [0, 0.8, 0], "r": [0, 0, 0, 1] } },
  { "op": "bind", "node": "Body", "joints": ["body", "head"] },
  { "op": "bind", "node": "Hat", "joint": "head" }
]
```

Weight each limb to its own chain rather than the whole skeleton; binding a limb to every joint
smears vertices when it bends. `analyze` warns on unweighted vertices and weight sums outside 1 ±
0.02.

## IK and constraints

### `addIK`

```json
{ "op": "addIK", "id": "tail", "joints": ["tail1", "tail2", "tail3"],
  "target": "tail_tip", "tip": "tail_end", "bend": [0, 0, 1], "mix": 1 }
```

- `joints` (alias `bones`) is a chain of 2 or more joints ordered root to tip; each must be a
  child of the previous one. Any length and any parent-to-child chain works (legs, arms, tails,
  tentacles, ropes).
- `target` is a joint id (usually a control you animate) or a fixed world point `[x, y, z]`.
- `tip` optionally names a joint whose position should reach the target (the chain's end point
  otherwise).
- `bend` (alias `pole`) is a non-zero world direction `[x, y, z]` or a pole joint id; it steers
  the bend plane so knees/elbows bend the intended way. The same `id` replaces an existing solver.
- `mix` (0..1) blends between FK and the solved pose.

Two-joint chains use the analytic solver. Longer chains solve iteratively (FABRIK-style) with the
bend hint steering the bend plane and hard `limit` constraints respected during the solve. The
solved result is available to later constraints and springs in the same evaluation.

### `addConstraint`

Constraints run in list order after FK and IK, each applied before the next. All accept `mix`
(0..1, default 1). Re-adding a `limit` for the same `joint` + `channel` replaces it; other
constraints append, so use a fresh rig if you need to remove one.

| `type` | fields | behaviour |
| --- | --- | --- |
| `limit` | `joint`, `channel`, `min`, `max`, optional `mix` | Clamps one local channel to `min..max` (local Euler degrees for `rx/ry/rz`, local translation for `tx/ty/tz`, scale factor for `sx/sy/sz`). `channel` is `rx ry rz tx ty tz sx sy sz`. |
| `aim` | `joint`, `target` (joint id or `[x,y,z]`), optional `offset`, `mix` | Points the joint's local `+Y` axis at the target. `offset` is world-space degrees about Z, `[rx,ry,rz]` Euler degrees, or a quaternion `[x,y,z,w]`. |
| `copy` | `joint`, `target` (joint id), optional `rotation` (default true), `position` (default false), `offset`, `mix` | Copies another joint's world rotation and/or world position. `offset` rotates the copied rotation (same forms as `aim`). `rotation:false` with `position` true copies only position. |
| `transform` | `joint`, `source` (or `target`), `from` (default `rx`), `to` (default `rx`), optional `factor` (default 1), `offset` (default 0), `mix` | Drives one local channel from another joint's local channel offset from bind. Rotation offsets are degrees, translation units, scale a multiplier (`s - 1`). Destination rotation/translation add `amount`; scale multiplies by `1 + amount`; `amount = (sourceDelta × factor + offset) × mix`. |

```json
[
  { "op": "addConstraint", "type": "limit", "joint": "elbow_l", "channel": "rx", "min": 0, "max": 140 },
  { "op": "addConstraint", "type": "limit", "joint": "head", "channel": "ry", "min": -60, "max": 60 },
  { "op": "addConstraint", "type": "aim", "joint": "head", "target": "look_ctrl", "offset": 0, "mix": 1 },
  { "op": "addConstraint", "type": "copy", "joint": "hand_r", "target": "hand_ctrl", "rotation": true, "position": false, "offset": 0, "mix": 1 },
  { "op": "addConstraint", "type": "transform", "joint": "finger", "source": "hand", "from": "rx", "to": "rx", "factor": 1, "offset": 0, "mix": 1 }
]
```

## Springs

```json
{ "op": "addSpring", "id": "scarf", "joints": ["scarf1", "scarf2"],
  "stiffness": 120, "damping": 8, "gravity": 0, "inertia": 0.5, "mix": 1, "limit": 80 }
```

Each joint's world rotation chases its animated target (parent world × local target) like a
damped angular spring. `joints` (alias `bones`) is a non-empty joint list; `id` replaces a spring
with the same id. Defaults when omitted: `stiffness: 150`, `damping: 10`, `gravity: 0`,
`inertia: 1`, `mix: 1`, `limit: 80`. Common start: stiffness 100–160, damping 6–10, inertia 0.5.
`gravity` pulls the chain down, `limit` caps the lag in degrees, `mix` blends with the FK target.
The solver advances with 4 fixed substeps per frame, so the same clip frame is deterministic.
Stateful playback and animated GLB export carry the physics state from frame to frame and
pre-roll one loop before frame 0 for looping clips; single-frame CLI rendering evaluates from
rest at that frame, so use an exported GLB or the editor to preview spring lag.

## Parameters, blend shapes and switches

### `addParam`

```json
{ "op": "addParam", "id": "smile", "min": 0, "max": 1, "step": 0.05, "default": 0,
  "drive": [
    { "target": "shape:Body.smile", "map": [[0, 0], [1, 1]] },
    { "target": "switch:eyes.active", "map": [[0, "open"], [1, "shut"]] },
    { "target": "joint:head.rx", "factor": 0.5, "offset": 0 }
  ] }
```

A named number in `min..max` (defaults `-1..1`). `default` is optional (it defaults to 0 clamped into the
range) and must lie within `min..max`; `step` is optional and positive, and `name` is optional. Each
`drive` entry targets a valid channel
(`joint:<id>.<ch>`, `param:<id>`, `shape:<node>.<name>`, `switch:<id>.active`):

- `map: [[in, out], ...]` has at least two pairs and interpolates piecewise-linearly (stepped for
  switches). Switch outputs must be strings; numeric targets need numeric outputs.
- `factor`/`offset` drive `x × factor + offset`.
- Numeric drivers add to existing numeric channels (scale channels multiply by the driven value);
  switch outputs replace the channel.
- Key the parameter in a clip with target `param:<id>`. A parameter left at its default does not
  hide a clip's own switch keys; when the parameter itself is keyed, its switch drive applies.
  Parameters clamp to `min..max`; `info`/`analyze` list each parameter and its targets.

### `addShape`

```json
{ "op": "addShape", "node": "Body", "name": "smile", "move": [[2, 0.1, 0, 0], [3, 0.1, 0, 0]] }
```

- `node` is a mesh node name or index. `move`/`deltas` is a list of `[vertexIndex, dx, dy, dz]`
  in the node's local space; vertex indices count that node's primitives in order. Duplicate
  indices in one list are summed and zero deltas dropped.
- `positions` (or `points`) accepts a full flat or per-vertex position list matching the node's
  total vertex count; deltas are computed against the current positions.
- Drive the blend weight with `shape:<node>.<name>` (0..1, clamped). The same node + name
  replaces an existing shape. Deltas blend linearly on top of the mesh positions before skinning.

### `addSwitch`

```json
{ "op": "addSwitch", "id": "eyes", "node": "Eyes", "active": "open",
  "variants": { "open": "EyeOpen", "shut": "EyeShut" } }
```

A switch shows one variant node's subtree and hides the others. `node` is the parent node. Without
`variants`, its direct glTF children are the variants, named by child node name (falling back to
`variant_0`, …); `active` defaults to the first variant and `id` defaults to the node name or
index. With `variants`, the map names variants to glTF node names or indices. Drive it with
`switch:<id>.active` (or `switch:<nodeName>.active`); values are variant names, applied stepped.
Inactive variants are hidden from render and export.

## Face roles

`setRoles` accepts a `face` object whose targets are valid anim3d channels. It is validated
everywhere the rig is checked:

```json
{
  "op": "setRoles",
  "roles": {
    "face": {
      "blink": { "target": "param:blink", "open": 0, "closed": 1, "half": 0.5 },
      "mouth": { "target": "shape:Head.mouth", "visemes": { "rest": 0, "A": 1, "MBP": 0 } },
      "brows": "param:brows",
      "turn": "param:head_turn"
    }
  }
}
```

`blink` must be an object `{ target, open, closed, half? }`; `mouth` must be an object
`{ target, visemes }` whose `visemes` includes a `rest` value; `brows` and `turn` are optional
channel strings. `blink` values and every viseme can be numbers (param/shape weights) or switch
variant names, matching the target kind. See the `rig3d-animate` reference for how `blink` and
`talk` use these.

## Checking the rig

```sh
{{RIG3D}} analyze models/creature.glb
```

```text
ok creature.glb: 4 joints, 1 skinned primitive(s)
  rig parts: 1 springs, 1 params, 1 shapes, 1 switches
    spring head_spring: head
    param smile: [0..1] default 0 step 0.05
    shape 0.smile: 2 vertex delta(s)
    switch eyes: active open variants open, shut
  weights: 24 vertices, 0 unweighted, 0 bad sums
  clip blink: 48f @ 24 fps loop
    loop seam: pose 0° / 0, velocity 0.01° / 0
    root motion: 0 (0, 0, 0)
  clip talk: 46f @ 24 fps
    root motion: 0 (0, 0, 0)
```

`analyze` exits 1 on any error and prints warnings/comments for each clip. Rig validation codes
(`info --json` / `analyze --json`):

`missing-gltf`, `bad-gltf-path`, `bad-joint`, `bad-joint-id`, `duplicate-joint`,
`duplicate-joint-node`, `joint-node-missing`, `missing-joint-node`, `bad-joint-node`,
`bad-joint-length`, `bad-bind`, `parent-unknown`, `joint-cycle`, `role-unknown`, `bad-role`,
`missing-role`, `bad-ik`, `ik-joint`, `ik-chain`, `ik-target`, `ik-tip`, `bad-constraint`,
`constraint-joint`, `constraint-channel`, `constraint-range`, `constraint-target`,
`constraint-source`, `constraint-mix`, `bad-control`, `control-joint`, `bad-shapes`,
`bad-shape`, `bad-shape-name`, `shape-node`, `bad-shape-delta`, `shape-vertex`,
`duplicate-shape`, `bad-switches`, `bad-switch`, `bad-switch-id`, `switch-node`,
`switch-active`, `duplicate-switch`, `bad-params`, `bad-param`, `bad-param-id`,
`bad-param-default`, `bad-param-range`, `param-range`, `param-default`, `bad-param-step`,
`duplicate-param`, `bad-drive`, `bad-drive-target`, `drive-target-unknown`,
`bad-drive-map`, `bad-springs`, `bad-spring`, `bad-spring-id`, `spring-joint`,
`duplicate-spring`, `bad-face`, `bad-face-target`, `face-target-unknown`,
`bad-face-value`, `bad-face-visemes`.

Weight/info checks from `analyze` are `unweighted-vertex`, `weight-sum` and `no-skin`; treat
non-empty `checks.rig.errors` from `info --json` as a blocker. Clip validation codes are listed in
`rig3d-animate/references/animation-and-render.md`.
