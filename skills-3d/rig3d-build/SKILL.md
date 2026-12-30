---
name: rig3d-build
description: Use when giving a cosprite 3D glTF model a skeleton and skin (rigging) in its rig3d.json sidecar: auto-rig a biped from landmarks or place joints by hand, bind and weight mesh nodes, add any-chain IK and aim/limit/copy/transform constraints, springs, parameters, blend shapes and switches, and verify the rig before animating.
---

# Rig a 3D glTF model

Rig data lives in a sidecar next to the model: `body.glb` gets `body.rig3d.json`
(`cosprite/rig3d@1`). The `.glb` keeps the mesh, materials and skin weights (`JOINTS_0`/
`WEIGHTS_0` + inverse bind matrices); the sidecar holds the joints, roles, IK, constraints,
controls, springs, parameters, blend shapes and switches. Older sidecars without those optional
parts stay readable. Never hand-edit either: write ops to a JSON list and run
`{{RIG3D}} apply <model.glb> ops.json`. The op list is atomic — if any op fails, no file changes
and the error names the op.

Full op, sidecar, IK, constraint, spring, parameter, blend shape, switch and validation reference:
[`references/rig-and-ops.md`](references/rig-and-ops.md).

```sh
{{RIG3D}} info    <model.glb|gltf> [--rig rig3d.json] [--anim anim3d.json] [--json]
{{RIG3D}} ops                                          # list ops, motions, styles and eases
{{RIG3D}} apply   <model.glb|gltf> ops.json [--rig rig3d.json] [--anim anim3d.json] [--out out.glb] [--dry]
{{RIG3D}} render  <model.glb|gltf> .studio/tmp/rig.png --rig <rig3d.json> [--anim <anim3d.json>] [--clip idle] [--frame 0]
{{RIG3D}} analyze <model.glb|gltf> [--rig rig3d.json] [--anim anim3d.json] [--clip ID] [--ground Y] [--json]
```

## 0. Check the mesh first

Run the `mesh-handbook` loop (`{{MESH}} info`, `validate`, `render`) before rigging. The mesh
should stand on its pivot with +Y up and a known size in metres. Note mesh node names with
`{{RIG3D}} info <model.glb>`; `bind` targets nodes by index or name.

## 1. Build the skeleton

**A biped:** one `autoRig` with landmarks in model space (same units as the mesh). `_l` is the
character's own left (on the +X side when the character faces +Z):

```json
[
  { "op": "autoRig",
    "landmarks": {
      "hips": [0, 0.95, 0], "chest": [0, 1.35, 0], "neck": [0, 1.48, 0], "head": [0, 1.68, 0],
      "shoulder_l": [0.18, 1.42, 0], "elbow_l": [0.42, 1.25, 0], "wrist_l": [0.52, 1.02, 0],
      "shoulder_r": [-0.18, 1.42, 0], "elbow_r": [-0.42, 1.25, 0], "wrist_r": [-0.52, 1.02, 0],
      "hip_l": [0.10, 0.92, 0], "knee_l": [0.11, 0.50, 0.02], "ankle_l": [0.11, 0.08, 0], "toe_l": [0.11, 0.02, 0.14],
      "hip_r": [-0.10, 0.92, 0], "knee_r": [-0.11, 0.50, 0.02], "ankle_r": [-0.11, 0.08, 0], "toe_r": [-0.11, 0.02, 0.14]
    } }
]
```

`autoRig` adds `root`, `hips`, `spine`, `neck`, `head`, arm chains (`upperarm_*`, `forearm_*`,
`hand_*`), leg chains (`thigh_*`, `shin_*`, `foot_*`), roles (`root`, `hips`, `spine`, `head`,
`arm_l`, `arm_r`, `leg_l`, `leg_r`, `foot_ctrl_*`, `ground`), leg IK to `foot_ctrl_l`/
`foot_ctrl_r` (pass `"ik": false` to skip) and smooth auto-weights any unskinned mesh node (pass
`"bind": false` to skip; `node` limits binding to one mesh node; `bend` sets the knee/elbow hint).

**Anything else** (props, creatures, extra chains): add joints parent before child with their
bind transform relative to the parent, then bind. `addJoint` accepts `id`, `parent`, `node`,
`bind: { t, r, s }` (`r` is a quaternion `[x, y, z, w]`), `length` and `control: true` for
non-deforming handle joints. `bindJoint` moves, reparents or re-binds an existing joint.

```json
[
  { "op": "addJoint", "id": "root", "bind": { "t": [0, 0, 0] }, "control": true },
  { "op": "addJoint", "id": "body", "parent": "root", "bind": { "t": [0, 0.5, 0] } },
  { "op": "addJoint", "id": "head", "parent": "body", "bind": { "t": [0, 0.8, 0], "r": [0, 0, 0, 1] } },
  { "op": "bind", "node": "Body", "joints": ["body", "head"] },
  { "op": "bind", "node": "Hat", "joint": "head" }
]
```

## 2. Bind the mesh

- `{ "op": "bind", "node": "Body", "joints": ["hips", "spine", "chest"] }` computes smooth
  weights from distance to each joint segment (top 4 influences, inverse-square falloff,
  normalised) and writes `JOINTS_0`/`WEIGHTS_0` plus inverse bind matrices into the glTF.
- `{ "op": "bind", "node": "Hat", "joint": "head" }` binds a part rigidly to one joint.
- Omitting both `joint` and `joints` uses every non-control joint.

Weight limbs to their own chain, not the whole skeleton, or vertices will smear. `analyze`
reports `unweighted-vertex` and `weight-sum` warnings; fix them with another `bind`.

## 3. IK and constraints

- **IK** works on any parent-to-child chain of two or more joints, listed root to tip:
  `{ "op": "addIK", "id": "tail", "joints": ["tail1", "tail2", "tail3"], "target": "tail_tip", "tip": "tail_end", "bend": [0, 0, 1] }`.
  Two-joint chains use the analytic solver; longer chains solve iteratively (FABRIK-style) with
  the bend hint steering the bend plane while respecting `limit` constraints. `target` may be a
  joint id (usually a control) or fixed `[x, y, z]`; `bend` (alias `pole`) is a non-zero world
  direction or pole joint id; `tip` overrides the chain end point; `mix` (0..1) blends with FK.
- **Constraints** run after IK in list order, each applied before the next, all accepting `mix`
  (default 1). Use `{ "op": "addConstraint", "type": "...", ... }`:
  - `limit`: clamps one local channel value at a joint: `{ "type": "limit", "joint": "elbow_l", "channel": "rx", "min": 0, "max": 140 }`.
    Channels are `rx|ry|rz` (local Euler degrees), `tx|ty|tz` (local translation units),
    `sx|sy|sz` (scale factor).
  - `aim`: points the joint's local +Y axis at a joint or fixed point; optional `offset` (world
    degrees about Z, Euler degrees `[x,y,z]`, or quaternion `[x,y,z,w]`):
    `{ "type": "aim", "joint": "head", "target": "look_ctrl", "offset": 0, "mix": 1 }`.
  - `copy`: copies another joint's world rotation and/or position (`rotation` defaults true,
    `position` false; `offset` as in `aim`):
    `{ "type": "copy", "joint": "hand_r", "target": "hand_ctrl", "rotation": true, "position": false, "mix": 1 }`.
  - `transform`: drives one local channel from another joint's local channel offset from bind:
    `{ "type": "transform", "joint": "finger", "source": "hand", "from": "rx", "to": "rx", "factor": 1, "offset": 0, "mix": 1 }`.
    Rotation offsets in degrees, translation in units, scale as a multiplier minus 1; the result
    adds to destination rotation/translation and multiplies scale by `1 + amount`.
- **Roles** drive motions, IK defaults, contact analysis and face acting:
  `{ "op": "setRoles", "roles": { "root": "root", "hips": "hips", "spine": "spine", "head": "head", "arm_l": ["upperarm_l", "forearm_l", "hand_l"], "ground": 0 } }`
  merges into `skeleton.roles`; non-`face`/`facing`/`ground` values must name existing joints.
  `face` targets are anim3d channels; see the `rig3d-animate` reference.

## 4. Springs, parameters, blendshapes and switches

- **Springs** (secondary motion):
  `{ "op": "addSpring", "id": "scarf", "joints": ["scarf1", "scarf2"], "stiffness": 120, "damping": 8, "gravity": 0, "inertia": 0.5, "mix": 1, "limit": 80 }`.
  Each joint's world rotation chases its animated target like a damped angular spring; defaults
  are stiffness 150, damping 10, gravity 0, inertia 1, mix 1, limit 80. `gravity` pulls down,
  `limit` caps lag in degrees, `mix` blends with FK. `joints` accepts `bones` as an alias.
- **Parameters**:
  `{ "op": "addParam", "id": "smile", "min": 0, "max": 1, "step": 0.05, "default": 0, "drive": [{ "target": "shape:Body.smile", "map": [[0, 0], [1, 1]] }, { "target": "switch:eyes.active", "map": [[0, "open"], [1, "shut"]] }] }`.
  A named number in `min..max` with a default inside the range. Each `drive` maps it
  piecewise-linearly (`map: [[in, out], ...]`, at least two pairs, strings for switches) or with
  `factor`/`offset` onto any joint, param, shape or switch channel. Numeric drivers add (scale
  multiplies); switch outputs replace. Key the parameter in a clip with `param:<id>`.
- **Blend shapes**:
  `{ "op": "addShape", "node": "Body", "name": "smile", "move": [[2, 0.1, 0, 0], [3, 0.1, 0, 0]] }`
  (or `deltas`, or full `positions` with the same vertex count). `move` entries are
  `[vertexIndex, dx, dy, dz]` in the mesh node's local space; vertex indices count that node's
  primitives in order. Drive the weight with `shape:<node>.<name>` (clamped 0..1).
- **Switches**:
  `{ "op": "addSwitch", "id": "eyes", "node": "Eyes", "active": "open" }`.
  Without `variants` the node's direct glTF children are the variants named by child node name;
  pass `variants: { "open": "EyeOpen", "shut": "EyeShut" }` for explicit nodes. The active variant
  (and its subtree) is shown; the others are hidden from render and export. Drive it with
  `switch:<id>.active` or `switch:<nodeName>.active`, using variant names (stepped) or numeric
  variant indices.

## 5. Check the rig

```sh
{{RIG3D}} analyze <model.glb|gltf> [--rig <model>.rig3d.json]
{{RIG3D}} render <model.glb|gltf> .studio/tmp/rig.png [--rig <model>.rig3d.json] --clip idle --frame 0
```

`analyze` exits 1 on skeleton errors (bad parents, cycles, bad roles, missing IK joints/targets,
bad constraints or springs, invalid parameters/shapes/switches) and on unknown clip targets; it
reports rig-part counts and details, and warns on unweighted vertices and weight sums outside
1 ± 0.02. `info` prints the same parts; `info --json` includes the `checks` arrays. Treat
non-empty errors as a blocker.

Read the rendered PNG to check the mesh deforms where expected. Then use the `rig3d-animate`
skill and its `references/animation-and-render.md` reference to add clips in
`<model>.anim3d.json`.
