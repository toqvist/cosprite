---
name: rig3d-build
description: Use when giving a cosprite 3D glTF model a skeleton and skin (rigging) in its rig3d.json sidecar: auto-rig a biped from landmarks or place joints by hand, bind and weight mesh nodes, add two-bone IK and joint limits, and verify the rig before animating.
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

## 3. IK and limits

- Two-bone IK: `{ "op": "addIK", "id": "leg_l", "joints": ["thigh_l", "shin_l"], "target": "foot_ctrl_l", "tip": "foot_l", "bend": [0, 0, 1] }`.
  `target` may be a joint id or a fixed `[x, y, z]`; `bend` picks the knee/elbow pole direction;
  `mix` (0..1) blends with FK.
- Joint limits: `{ "op": "addConstraint", "type": "limit", "joint": "elbow_l", "channel": "rx", "min": 0, "max": 140 }`.
  Channels are `rx|ry|rz` (degrees offset from bind), `tx|ty|tz`, `sx|sy|sz`.

## 4. Check the rig

```sh
{{RIG3D}} analyze <model.glb> --rig <model>.rig3d.json
{{RIG3D}} render <model.glb> .studio/tmp/rig.png --rig <model>.rig3d.json --clip idle --frame 0
```

`analyze` exits 1 on skeleton errors (missing parents, cycles, bad roles, IK references, missing
skin weights) and warns about unweighted vertices and weight sums that are not 1. Read the
rendered PNG to check the mesh deforms where expected. Then use the `rig3d-animate` skill to add
clips in `<model>.anim3d.json`.
