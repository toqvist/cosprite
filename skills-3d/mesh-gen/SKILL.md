---
name: mesh-gen
description: Use when the user asks to generate a 3D model from a prompt or a reference image through a connected 3D provider: how to connect a generic HTTP provider, set its key, run one paid generation with the mesh CLI, and check the saved GLB and its provenance.
---

# Generating 3D models (generic HTTP providers)

cosprite can generate a 3D model through a generic HTTP JSON provider the user connects, and save
it into the project as a glTF binary GLB plus a provenance sidecar. The user pays for every
generation through that provider's account at its own prices; cosprite has no rate table or cost
estimate for the provider, so check the provider's pricing when the user asks about cost. Treat
each call as a paid action.

## Connecting a 3D provider

A provider is an HTTP JSON API added without changing code. Add one in the app
(Providers → 3D model provider) or with `{{MESH}} providers add`:

```sh
{{MESH}} providers add <id> --name NAME --base-url URL --model MODEL \
  [--key K] [--env VAR] [--mapping JSON|@file]
{{MESH}} providers set <id> [--key K] [--model M]
{{MESH}} providers remove <id>
```

- `--mapping` connects any asynchronous JSON API: a JSON object with `text` and/or `image`
  request templates (`path`, optional `body`), an optional `taskIdPath` (default `id`) and a
  `poll` description (`path`, `statusPath`, `success`, `failure`, `resultPath`, optional
  `errorPath` and `progressPath`). The mapping may be inline JSON or a file passed as
  `@path.json`. Without a mapping, it defaults to `/text-to-3d` and `/image-to-3d`, polling
  `/tasks/{{taskId}}`, success `succeeded`, failure `failed` and result `result.url`.
  Templates can use `{{prompt}}`, `{{model}}`, `{{faceLimit}}`, `{{texture}}`, `{{pbr}}`,
  `{{image_data_url}}`, `{{image_base64}}`, `{{image_mime}}` and `{{image_name}}`; `path` and
  `poll.path` may use `{{taskId}}`. Values are dropped from a request body when empty or missing.
  `poll` and `auth` override the defaults (default auth is header `Authorization` with prefix
  `Bearer `; set `prefix: ""` and another header name for keys sent in another header).
- Example mapping:

```json
{
  "taskIdPath": "job.id",
  "text": {
    "path": "/v1/generate",
    "body": { "prompt": "{{prompt}}", "model": "{{model}}", "texture": "{{texture}}" }
  },
  "image": {
    "path": "/v1/generate-from-image",
    "body": { "image": "{{image_data_url}}", "prompt": "{{prompt}}", "model": "{{model}}" }
  },
  "poll": {
    "path": "/v1/jobs/{{taskId}}",
    "statusPath": "state",
    "success": ["done"],
    "failure": ["failed"],
    "resultPath": "output.glb"
  }
}
```

## The keys

- The user adds each key once, either in the app (Providers → 3D model provider) or with
  `{{MESH}} providers add <id> … --key …` / `{{MESH}} providers set <id> --key …`. Keys are stored
  in the user's own `~/.cosprite/providers.json` (mode 600), or the user can name an optional
  environment variable with `--env VAR` and set it in their environment.
- Never ask the user to paste a key into chat, never write a key into a project file, a skill, a
  source sidecar or a report, and never echo it in output. The CLI only prints the last four
  characters as a hint.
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

- `--provider ID` chooses a connected provider. Without it, the configured default for 3D is used
  (or the first ready provider).
- `--ref <image>` sends a project image (PNG, JPEG or WebP, max 20 MB) to the provider's image
  request; without it the prompt goes to the text request.
- `--no-texture` asks for geometry without textures (`texture=false` and `pbr=false`);
  `--face-limit N` asks for a lower polycount (sent as `face_limit`). Whether a provider honours
  them depends on its mapping.
- Output goes to the project's models folder for its engine layout unless an out path is given.
  An existing file is never overwritten: a second run gets `-2` in its name.
- The raw download is kept in `generated/` so the paid result is never lost.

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
3. Fix scale, pivot or orientation with `{{MESH}} transform` only when asked or when validation
   says the model is off; re-run `validate` and `render` afterwards. If the mesh has validation
   errors, report them with the model path so the user can decide whether to re-generate (another
   paid call) or repair it.
