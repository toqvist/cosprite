---
name: mesh-gen
description: Use when the user asks to generate a 3D model from a prompt or a reference image with their own Tripo key: how to set the key, run one paid generation with the mesh CLI, and check the saved GLB and its provenance.
---

# Generating 3D models (BYOK Tripo)

cosprite can generate a 3D model with the user's own Tripo account and save it into the project as
a glTF binary GLB plus a provenance sidecar. The user pays for every generation with their Tripo
credits: the default H3.5 model costs about 30–40 credits per call before options (`texture=false`
and `pbr=false` is the cheaper tier). Treat each call as a paid action.

## The key

- The user adds their key once, either in the app (Providers → 3D model providers) or with
  `{{MESH}} providers set tripo --key …`. It is stored in the user's own `~/.cosprite/providers.json`
  (mode 600), or the user can set `TRIPO_API_KEY` in the environment.
- Never ask the user to paste a key into chat, never write a key into a project file, a skill, a
  source sidecar or a report, and never echo it in output. The CLI only prints the last four
  characters as a hint.
- `{{MESH}} providers` lists whether Tripo is ready and its default model id.

## One generation per request

Run **one** generation only when the user asked for a model. Do not retry a failed task blindly:
a task that was accepted may already have been billed. If the CLI says the task was already
submitted, report the task id and error to the user instead of submitting again.

```sh
{{MESH}} gen "a low-poly wooden treasure chest with iron hinges" models/treasure-chest.glb
{{MESH}} gen "a treasure chest" --ref models/concept.png --face-limit 20000
{{MESH}} gen "a treasure chest" models/chest.glb --model v3.5-20261108 --no-texture
```

- `--ref <image>` sends a project image (PNG, JPEG or WebP, max 20 MB) to image-to-model; without
  it the prompt goes to text-to-model.
- `--no-texture` turns off both texture and PBR (Tripo forces texture back on when PBR is on).
- `--face-limit N` asks for a lower polycount suitable for a game engine.
- Output goes to the project's models folder for its engine layout unless an out path is given.
  An existing file is never overwritten: a second run gets `-2` in its name.
- The raw download is kept in `generated/` so the paid result is never lost.

## Check the result before finishing

The CLI saves `<name>.glb` and `<name>.source.json` (format `cosprite/source@1`) next to it. The
sidecar records the prompt or reference, provider, model id, task id, raw download path and the
validation checks; it contains no key and no signed URL.

1. Read the JSON summary: triangle count, bounds and any validation errors.
2. Render the four-view preview and look at the PNG with your Read tool:
   ```sh
   {{MESH}} validate models/<name>.glb
   {{MESH}} render models/<name>.glb .studio/tmp/<name>.png --size 512
   ```
3. Fix scale, pivot or orientation with `{{MESH}} transform` only when asked or when validation
   says the model is off; re-run `validate` and `render` afterwards. If the mesh has validation
   errors, report them with the model path so the user can decide whether to re-generate (another
   paid call) or repair it.
