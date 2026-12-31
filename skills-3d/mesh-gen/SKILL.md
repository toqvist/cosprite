---
name: mesh-gen
description: Use when the user asks to generate a 3D model from a prompt or a reference image through a connected 3D provider: how to connect a generic HTTP provider, set its key, run one paid generation with the mesh CLI, check the saved GLB and its provenance, prepare true-resolution reference views, and clean palette-bound output.
---

# Generating 3D models (generic HTTP providers)

cosprite can generate a 3D model through a generic HTTP JSON provider the user connects, and save
it into the project as a glTF binary GLB plus a provenance sidecar. The user pays for every
generation through that provider's account at its own prices; cosprite has no rate table or cost
estimate for the provider, so check the provider's pricing when the user asks about cost. Treat
each call as a paid action.

Full provider, mapping, template and CLI reference:
[`references/providers.md`](references/providers.md).

## Reference inputs and approval

- **Detailed 3D generation needs true-resolution turnaround views.** Prepare front, right, back
  and left views at **at least 512 px per view** (for example 512×512 or 1024×1024 per view), with
  true, distinct left and right views (not mirrored copies), a plain solid background, and clean
  silhouette detail. Match the reference detail to the generator quality: a detailed model
  cannot recover detail that is not in the image.
- **Never upscale small pixel art for a detailed generation.** A 64×64 turnaround enlarged 16×
  with nearest-neighbour becomes 16 px blocks and a 16 px outline, which the generator bakes into
  faceted geometry and a mottled texture. If the design is genuinely low-poly, use a low-poly
  provider/mode instead; otherwise redraw the turnaround at true resolution.
- **Show the actual upload on the paid-generation approval card.** The card must include the exact
  reference images being sent and the provider quality settings (provider, model,
  geometry/texture quality, texture alignment, face/triangle limit, texture and PBR flags, and
  cost when known) before the user approves a paid call. The app dialog and CLI summary show the
  provider model; the sidecar records the request params and reference path.
- **Generated bakes are temporary for palette-bound art.** For pixel-art or limited-palette
  output, the provider's 2K JPEG bake is only a colour guide. After geometry cleanup, replace it
  with a small PNG palette atlas and a nearest sampler using:
  ```sh
  {{MESH}} palette models/<name>.glb models/<name>-palette.glb --palette scenes/palette.hex
  ```
  The helper projects faces onto the four views, quantizes them to the palette, writes the
  palette PNG atlas and remaps UVs; inspect the render before using it. Do not ship JPEG textures
  or linear filtering for flat-colour art.
- **Run the quality gate before and after cleanup.** For palette-bound assets run
  `{{MESH}} quality models/<name>.glb --palette <palette> --watertight --json` (or `validate
  --quality --palette ... --watertight --json`) before editing and again after cleanup and
  palette re-baking. `stats.quality` gives the before/after counts: connected parts, UV overlap
  pairs, off-palette pixels, JPEG textures and non-nearest samplers. All must be zero except
  `connectedParts`, which must be 1.

## Connecting a 3D provider

A provider is an HTTP JSON API added without changing code. Add one in the app
(Providers → 3D model provider) or with `{{MESH}} providers add`:

```sh
{{MESH}} providers add <id> --name NAME --base-url URL --model MODEL \
  [--key K] [--env VAR] [--mapping JSON|@file]
{{MESH}} providers set <id> [--key K] [--model M]
{{MESH}} providers remove <id>
{{MESH}} providers
```

`--mapping` accepts inline JSON or `@path.json` with `text` and/or `image` request templates
(`path`, optional `body`), optional `taskIdPath` (default `id`) and `poll` (`path`,
`statusPath`, `success`, `failure`, `resultPath`, optional `errorPath` and `progressPath`).
Templates use `{{prompt}}`, `{{model}}`, `{{faceLimit}}`, `{{texture}}`, `{{pbr}}`,
`{{image_data_url}}`, `{{image_base64}}`, `{{image_mime}}`, `{{image_name}}`, and `poll.path` may
use `{{taskId}}`. Empty values are dropped from request bodies. Without a mapping, the default is
`/text-to-3d` and `/image-to-3d`, polling `/tasks/{{taskId}}`, success `succeeded`, failure
`failed`, result `result.url`. `auth` overrides the default `Authorization: Bearer <key>` header.

Example mapping:

```json
{
  "taskIdPath": "job.id",
  "text": { "path": "/v1/generate", "body": { "prompt": "{{prompt}}", "model": "{{model}}" } },
  "image": { "path": "/v1/generate-from-image", "body": { "image": "{{image_data_url}}", "prompt": "{{prompt}}" } },
  "poll": { "path": "/v1/jobs/{{taskId}}", "statusPath": "state", "success": ["done"],
            "failure": ["failed"], "resultPath": "output.glb" }
}
```

## The keys

- The user adds each key once in the app or with `providers add … --key …` /
  `providers set <id> --key …`. Keys are stored in the user's own `~/.cosprite/providers.json`
  (mode 600), or an optional environment variable named with `--env VAR`. Never ask the user to
  paste a key into chat, never write one into a project file, skill, source sidecar or report,
  and never echo it; the CLI prints only the last four characters as a hint.
- `{{MESH}} providers` lists whether each provider is ready, its default model and base URL.
  `--model` overrides the provider's model or endpoint id; the default for 3D can be picked in the
  settings.

## One generation per request

Run **one** generation only when the user asked for a model. Do not retry a failed task blindly:
a task that was accepted may already have been billed. If the CLI says the task was already
submitted, report the task id and error to the user instead of submitting again.

```sh
{{MESH}} providers
{{MESH}} gen "a low-poly wooden treasure chest with iron hinges" models/treasure-chest.glb --provider <id>
{{MESH}} gen "a treasure chest" --ref models/concept.png --provider <id> --face-limit 4000
{{MESH}} gen "a treasure chest" models/chest.glb --provider <id> --model endpoint-or-model --no-texture
```

- `--provider ID` chooses a connected provider; without it the configured default for 3D is used
  (or the first ready provider).
- `--ref <image>` sends a project image (PNG, JPEG or WebP, max 20 MB) to the provider's image
  request; without it the prompt goes to the text request. The reference path is recorded in the
  sidecar, not embedded in it.
- `--texture` (default) and `--no-texture` choose textured or untextured geometry (`texture=false` and `pbr=false`);
  `--face-limit N` asks for a lower polycount (`face_limit`). Whether a provider honours them
  depends on its mapping. For low-poly output, use a provider or `--model` configured for it.
- Output goes to the project's models folder for its engine layout unless an out path is given.
  An existing file is never overwritten: a second run gets `-2` in its name. The raw download is
  kept in `generated/` so the paid result is never lost.

## Check the result before finishing

The CLI saves `<name>.glb` and `<name>.source.json` (format `cosprite/source@1`) next to it. The
sidecar records the prompt or reference, provider, model, task id, raw download path, request
options and the validation checks; it contains no key and no signed URL.

1. Read the JSON summary: triangle count, bounds and any validation errors.
2. Render the four-view preview and look at the PNG with your Read tool:
   ```sh
   {{MESH}} validate models/<name>.glb
   {{MESH}} render models/<name>.glb .studio/tmp/<name>.png --size 512
   ```
   For palette-bound art, also run the quality gate `{{MESH}} quality models/<name>.glb
   --palette <palette> --watertight --json` before cleanup and again after the palette pass,
   then render and look at the result again.
3. Fix scale, pivot or orientation with `{{MESH}} transform` only when asked or when validation
   says the model is off; re-run `validate` and `render` afterwards. If the mesh has validation
   errors, report them with the model path so the user can decide whether to re-generate (another
   paid call) or repair it.
