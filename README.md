# primoart-dsh-image-gen

**primoArt** image generation and image editing for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
through any **OpenAI-compatible images API** (`POST /v1/images/generations`,
`POST /v1/images/edits`). Two model-facing tools, `generate_image` and `edit_image`: pictures are
written into the session workspace **and** shown inline in the conversation.

DSH has no built-in image output — a model entry describes only its *input* modalities, and the agent
loop turns tool results into images. So image generation reaches the harness through a tool, which is
what this bundle is.

## What the tools do

`generate_image(prompt, size?, quality?, model?, models?, n?, profile?, filename?, save_path?)`

`edit_image(prompt, image, mask?, model?, size?, profile?, filename?, save_path?)`

1. Resolve a provider **profile**, its endpoint, and a bearer key from the credential store.
2. Build a work plan: `n` variants per model, optionally the same prompt across several `models`.
   Requests go out one-image-per-call (`n=1`), because that is what real gateways accept; a few run in
   parallel, bounded by `concurrency`.
3. Retry transient refusals — a busy card, a rate limit, a 5xx — with exponential backoff. A `Retry-After`
   header can lengthen the wait but never shorten it: a gateway polling hint describes its queue, not your
   place in it. A `400` about unsupported arguments is never retried: hammering it cannot help.
4. Decode each result (`b64_json`, or `url` which it then downloads), identify the format from the
   bytes, and embed prompt/model metadata into PNG files.
5. Write it into the **session working directory** (`outputDir` by default, or `save_path`), always
   kept inside that directory; a taken name becomes `name-2`, `name-3`, … The write is announced with
   `fs/observed`, so the changed-files panel sees it.
6. Store it in the durable attachment store and return it as an image block, so it renders inline and
   stays downloadable, while the file remains available for `present`, links, and later edits.

One failed image never discards the rest: it comes back under `failures` with the provider's own
message. If the active chat model does not declare image input, files are still saved and the result
says why nothing was attached.

### Comparing models honestly

`models: ["flux3-image-klein", "qwen-image-2.1-turbo"]` with `n: 2` produces four images, interleaved
per model, so a run cut short by `maxImages` still shows both models. Each result carries its model and
label, and the summary line states what was planned versus delivered.

### Editing, and what a mask really costs

`edit_image` posts the source and, when you pass one, a mask part. Some deployments take `image` only
and answer `400 Unsupported upload field: mask`. The tool recognises that one refusal, retries once
without the mask, and reports it in the result: the whole image was repainted and the masked area is not
preserved. Said out loud rather than hidden, because a repaint is not what a mask asked for.

## Install

```powershell
# from a repository (pinned to the commit you want auto-updates for)
dsh plugin --profile desktop add github:<owner>/dsh-image-gen

# or from a packed artifact
npm pack
dsh plugin --profile desktop add .\primoart-dsh-image-gen-2.0.1.tgz
```

The published package name is **`primoart-dsh-image-gen`**: an agent holding the `plugin_manager` tool
installs it from the npm registry by that name (the tool asks which registry to use), and the same
install works from the **Plugins** page. The GitHub route stays useful when you want a specific commit.

Both routes work from the **Plugins** page too, and an agent with the `plugin_manager` tool can install
it. A code change in an already installed bundle needs an app restart to load the new module
generation; a configuration change applies to the running profile.

The package also ships `skills/primoart-image-gen/SKILL.md` — the conventions this plugin works best under: file
naming, variant batches in one call, honest model comparison, and refining a saved picture with
`edit_image` instead of regenerating it. Copy that folder into `~/.dsh/skills/` to hand it to an agent;
the tools work exactly the same without it. [INSTALL.md](INSTALL.md) has the per-machine walkthrough.

## Configure

| Field | Default | Meaning |
|---|---|---|
| `baseUrl` | `https://api.openai.com/v1` | `.../v1`, a bare host, or the full `.../images/generations` endpoint |
| `model` | *(empty)* | default image model; empty makes the `model` argument required |
| `apiKeyRef` | `IMAGE_API_KEY` | credential name that holds the key |
| `outputDir` | `generated` | where files are saved, relative to the session working directory |
| `responseFormat` | `auto` | `auto` omits the field; `b64_json` / `url` sends `response_format` |
| `defaultSize` | `1024x1024` | `size` when a call omits it; empty omits the field |
| `providers` | `[]` | named profiles, each field overriding the flat default (see below) |
| `timeoutSeconds` | `300` | budget for one call, including waits and every image in a batch |
| `retryAttempts` | `5` | tries per image request; only transient refusals are retried |
| `retryBaseSeconds` | `8` | first backoff step (it doubles; full jitter randomises each step down) |
| `retryMaxSeconds` | `90` | ceiling for one backoff step |
| `concurrency` | `2` | how many requests one call may have in flight; one card serves one or two at a time |
| `maxImages` | `8` | hard cap on images per call, across models and slots |
| `writeMetadata` | `true` | embed prompt and model into PNG files |

One card runs one or two images at a time. Point `concurrency: 8` at a single RTX 3090 and the gateway
answers `503 the image queue is full` faster than that queue drains: in a measured run of eight images
at eight in flight, four arrived and four reported the gateway's own refusal after their retries ran
out. The default of 2 is a measurement, not timidity; raise `retryAttempts` before raising this.

### Several providers

```yaml
providers:
  - name: gpu
    baseUrl: http://gpu.lan:4000/image-api/v1
    model: flux3-image-klein
  - name: cloud
    baseUrl: https://api.openai.com/v1
    model: gpt-image-1
    apiKeyRef: OPENAI_IMAGE_KEY
```

A call selects one with `profile: "cloud"`; omitting it uses the first profile. This keeps a single
`generate_image` tool instead of one per provider, so nothing collides.

### The API key

The key never appears in configuration. `apiKeyRef` names a credential resolved per call by the harness
credential seam, first match wins:

1. `$DSH_HOME/.credentials.yaml` under `refs:` — the file is watched, so it applies without a restart:
   ```yaml
   version: 1
   refs:
     IMAGE_API_KEY: <your-key>
   ```
2. the environment DeepSeek Harness was launched with,
3. `<cwd>/.env`, then `$DSH_HOME/.env`.

Nothing secret lands in the patch file, so your profile configuration stays safe to sync, screenshot,
and share.

## Provider quirks worth knowing

Real endpoints differ, and the tool reports whatever the provider says instead of hiding it:

- **`n` is often capped at 1.** Many self-hosted gateways answer `400 Supported options are n=1 …`.
  This plugin never sends `n>1`: variants are separate requests, so the cap costs you nothing.
- **A GPU card that is busy is a wait, not an error.** `503 insufficient VRAM`, `502 backend
  unavailable`, and `429` are retried with growing pauses until the model finishes loading; a retry
  budget spent returns `gave up after N attempts` with the last provider message.
- **Some endpoints ignore `size`** and always return square output; the reported pixel size is what
  actually came back.
- **`response_format` may be required** by some relays (`responseFormat: b64_json`) and rejected by
  others (keep `auto`).
- **Edits need `/images/edits`.** Not every relay implements it; the provider's own `404`/`400` is
  reported verbatim.

## Failures you may see

| Message | Cause |
|---|---|
| `no image API key: the credential "…" is not configured` | the reference above has no value |
| `the image provider replied <status>` | the provider's own error body is quoted verbatim |
| `… [gave up after N attempts: …]` | transient refusals continued past the retry budget |
| `no provider profile named "…"` | `profile` typo; the message lists what is configured |
| `… resolves outside the session working directory` | a path tried to escape the workspace |
| `the source image "…" is not a PNG, JPEG, WebP, or GIF image` | `edit_image` was handed something else |
| `… does not declare image input` | the chat model cannot receive images; files are still saved |
| `failed <label> (<model>): …` under `failures` | one image of a batch did not make it; the others did |

## Development

```
npm test      # node --test, pure modules against a mock gateway
npm run check # release gate: no secrets, intact declarations, docs that name real settings
npm run verify
npm run smoke -- --mock   # drive the provider path end to end, offline
```

These run from a clone. The published bundle ships runtime files only (module, `lib/`, locales, docs,
skill), so an installed plugin carries no test or tool code — and nothing in the plugin reads them.

- `index.js` — the two tools: config schema, credentials, workspace policy, output contract.
- `lib/endpoint.js` — URL and profile resolution, table-driven.
- `lib/client.js` — HTTP, multipart edits, bounded parallelism, the error contract.
- `lib/retry.js` — what counts as transient, backoff, `Retry-After`, deadlines.
- `lib/batch.js` — the `models × n` work plan and its caps.
- `lib/attachment.js` — the one place a stored reference becomes an image block.
- `lib/png.js` — PNG `tEXt` metadata writer and reader.
- `tests/` — unit tests plus a scriptable mock gateway (`tests/mock-gateway.mjs`) that reproduces the
  awkward provider behaviours offline.
- `tests/gateway-contract.test.mjs` — two live endpoints at once: a queue-full `503` retried until the
  queue drains, a server hint that raises the wait, two named profiles that must not cross wires, a
  vendor behind a path prefix, and one vendor taking a mask while the other refuses it. The refusals are
  copied from a real gateway, so the contract survives whoever edits backoff next.
- `tools/publish-check.mjs` — release gate: refuses key literals, bearer tokens, and private paths, and
  refuses documentation that advertises a setting the code never declares.
- `tools/live-smoke.mjs` — runs the same provider path against real hardware, or `--mock` for an offline
  rehearsal. It reads the key from an environment variable only, never from a file or a flag:
  `IMAGE_API_KEY=... npm run smoke -- --base-url https://gpu.lan/v1 --models a-turbo,b-klein --n 2`.
  It cannot mount the attachment store, so still make one image inside a conversation.
- `tools/publish.ps1` — the release sequence in one sitting: gate, tests, "is this version already
  in the registry", the tarball you are about to ship, a confirmation, the publish, and a read-back
  of what the registry now reports. It never touches your npm credential — if you are not signed in
  it says so and stops. `pwsh tools/publish.ps1 -DryRun` rehearses without publishing.
- `INSTALL.md` — Russian walkthrough for rolling the bundle out to several machines.
- `CHANGELOG.md` — release notes.

## Requirements

DeepSeek Harness **0.2.x** (built and tested against `0.2.2-rc.5`). Peers are declared as ranges over
the 0.2.x line; the plugin manager refuses an install whose declared peers reject the running version.
Node 20+ for the tests.

## License

MIT — see [LICENSE](LICENSE).
