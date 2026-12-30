---
name: rig3d-build
description: Use when giving a cosprite 3D glTF model a skeleton and skin (rigging) in its rig3d.json sidecar: auto-rig a biped from landmarks or place joints by hand, bind and weight mesh nodes, add IK chains and aim/limit/copy/transform constraints, and verify the rig before animating.
---

# Rig a 3D glTF model

Rig data lives in a sidecar next to the model: `body.glb` gets `body.rig3d.json`
(`cosprite/rig3d@1`). The `.glb` keeps the mesh, materials and skin weights (`JOINTS_0`/
`WEIGHTS_0` + inverse bind matrices); the sidecar holds the joints, roles, IK and limits.
Never hand-edit either: write ops to a JSON list and run `{{RIG3D}} apply <model.glb> ops.json`.
The op list is atomic — if any op fails, no file changes and the error names the op.

```sh
{{RIG3D}} info    <model.glb> [--json]                 # skins, joints, roles, clips
{{RIG3D}} ops                                          # list ops and eases
{{RIG3D}} render  <model.glb> .studio/tmp/rig.png --rig <rig3d.json> --clip idle --frame 0
{{RIG3D}} analyze <model.glb> --rig <rig3d.json> [--anim <anim3d.json>] [--clip ID] [--json]
```

## 0. Check the mesh first

Run `mesh-handbook` checks (`{{MESH}} info`, `validate`, `render`) before rigging. The mesh
should stand on its pivot with +Y up and a known size in metres. Note the mesh node names with
`{{RIG3D}} info <model.glb>`; `bind` targets them by node index or name.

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
`arm_l`, `arm_r`, `leg_l`, `leg_r`, `ground`), leg IK to `foot_ctrl_l`/`foot_ctrl_r` (pass
`"ik": false` to skip) and auto-weights any unskinned mesh node (pass `"bind": false` to skip).

**Anything else** (props, creatures, extra chains): add joints parent before child with their
bind transform relative to the parent:

```json
[
  { "op": "addJoint", "id": "root", "bind": { "t": [0, 0, 0] }, "control": true },
  { "op": "addJoint", "id": "body", "parent": "root", "bind": { "t": [0, 0.5, 0] } },
  { "op": "addJoint", "id": "lid", "parent": "body", "bind": { "t": [0, 0.3, 0], "r": [0, 0, 0, 1] } }
]
```

`r` is a quaternion `[x, y, z, w]`. `bindJoint` moves or reparents an existing joint, and
`node` attaches it to a glTF node.

## 2. Bind the mesh

- `{ "op": "bind", "node": "Body", "joints": ["hips", "spine", "chest"] }` computes smooth
  weights from distance to each joint segment (top 4, normalised) and writes `JOINTS_0`/`WEIGHTS_0`
  plus inverse bind matrices into the glTF.
- `{ "op": "bind", "node": "Hat", "joint": "head" }` binds a part rigidly to one joint.

Weight the limbs to their own chain, not the whole skeleton, or vertices will smear. `analyze`
reports `unweighted-vertex` and `weight-sum` problems; fix them with another `bind`.

## 3. IK and constraints

- IK works on any parent-to-child chain of two or more joints, listed root to tip:
  `{ "op": "addIK", "id": "tail", "joints": ["tail1", "tail2", "tail3"], "target": "tail_tip", "tip": "tail_end", "bend": [0, 0, 1] }`.
  Two-bone chains use the analytic solver; longer chains solve iteratively with the bend hint
  steering the bend plane and hard `limit` constraints respected during the solve. `target` may be
  a joint id or a fixed `[x, y, z]`; `bend` (or `pole`) is a non-zero world direction `[x, y, z]`
  or a pole joint id; `tip` overrides the chain's end point; `mix` (0..1) blends with FK.
- Constraints run after IK in list order, each applied before the next:
  - `limit`: `{ "op": "addConstraint", "type": "limit", "joint": "elbow_l", "channel": "rx", "min": 0, "max": 140 }`.
    Channels are `rx|ry|rz` (degrees offset from bind), `tx|ty|tz`, `sx|sy|sz`.
  - `aim`: point the joint's local +Y axis at a target: `{ "type": "aim", "joint": "head", "target": "look_ctrl", "offset": 0, "mix": 1 }`.
    `target` is a joint id or `[x, y, z]`; `offset` is world-space degrees about Z, `[x, y, z]`
    Euler degrees, or a quaternion `[x, y, z, w]`.
  - `copy`: copy another joint's world rotation and/or position:
    `{ "type": "copy", "joint": "hand_r", "target": "hand_ctrl", "rotation": true, "position": false, "offset": 0, "mix": 1 }`.
    `offset` for rotation accepts the same forms as `aim`.
  - `transform`: drive one local channel from another joint's local channel offset:
    `{ "type": "transform", "joint": "finger", "source": "hand", "from": "rx", "to": "rx", "factor": 1, "offset": 0, "mix": 1 }`.
    The source delta is measured from bind (rotation in degrees, translation in units, scale as a
    multiplier minus 1); destination rotation and translation add it, scale multiplies by
    `1 + delta`.

## 4. Check the rig

```sh
{{RIG3D}} analyze <model.glb> --rig <model>.rig3d.json
{{RIG3D}} render <model.glb> .studio/tmp/rig.png --rig <model>.rig3d.json --clip idle --frame 0
```

`analyze` exits 1 on skeleton errors (missing parents, cycles, bad roles, IK references, missing
skin weights) and warns about unweighted vertices and weight sums that are not 1. Read the
rendered PNG to check the mesh deforms where expected. Then use the `rig3d-animate` skill to add
clips in `<model>.anim3d.json`.
