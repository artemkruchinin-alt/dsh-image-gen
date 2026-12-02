# dsh-image-gen

Image generation for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) through any
**OpenAI-compatible images API** (`POST /v1/images/generations`). One model-facing tool,
`generate_image`: the picture is written into the session workspace **and** shown inline in the
conversation.

DSH has no built-in image output — a model entry describes only its *input* modalities, and the agent
loop turns tool results into images. So image generation reaches the harness through a tool, which is
what this bundle is.

## What the tool does

`generate_image(prompt, size?, quality?, model?, n?, filename?, save_path?)`

1. `POST`s the prompt to the configured endpoint with a bearer key.
2. Decodes each result (`b64_json`, or `url` which it then downloads) and identifies the format from
   the bytes — PNG, JPEG, WebP, GIF.
3. Writes it into the **session working directory**: under `outputDir` by default, or at `save_path`,
   always kept inside that directory; a taken name becomes `name-2`, `name-3`, … The write is
   announced with `fs/observed`, so the changed-files panel sees it.
4. Stores it in the durable attachment store and returns it as an image block, so it renders inline and
   stays downloadable, while the file remains available for `present`, links, and later edits.

If the active chat model does not declare image input, the file is still saved and the result says why
nothing was attached.

## Install

```powershell
# from a repository (pinned to the commit you want auto-updates for)
dsh plugin --profile desktop add github:<owner>/dsh-image-gen

# or from a packed artifact
npm pack
dsh plugin --profile desktop add .\dsh-image-gen-1.0.0.tgz
```

Both routes work from the **Plugins** page too, and an agent with the `plugin_manager` tool can install
it. A code change in an already installed bundle needs an app restart to load the new module
generation; a configuration change applies to the running profile.

## Configure

| Field | Default | Meaning |
|---|---|---|
| `baseUrl` | `https://api.openai.com/v1` | `.../v1`, a bare host, or the full `.../images/generations` endpoint |
| `model` | *(empty)* | default image model; empty makes the `model` argument required |
| `apiKeyRef` | `IMAGE_API_KEY` | credential name that holds the key |
| `outputDir` | `generated` | where files are saved, relative to the session working directory |
| `responseFormat` | `auto` | `auto` omits the field; `b64_json` / `url` sends `response_format` |
| `defaultSize` | `1024x1024` | `size` when a call omits it; empty omits the field |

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

Renaming the credential is just `apiKeyRef: MY_PROVIDER_KEY`. Nothing secret lands in the patch file, so
your profile configuration stays safe to sync, screenshot, and share.

## Provider quirks worth knowing

Real endpoints differ, and the tool reports whatever the provider says instead of hiding it:

- **`n` is often capped at 1.** Many self-hosted gateways answer `400 Supported options are n=1 …`;
  a batch is then several calls, not one.
- **Some endpoints ignore `size`** and always return square output; the reported pixel size is what
  actually came back, so a capped request is visible.
- **`response_format` may be required** by some relays (`responseFormat: b64_json`) and rejected by
  others (keep `auto`).

## Failures you may see

| Message | Cause |
|---|---|
| `no image API key: the credential "…" is not configured` | the reference above has no value |
| `the image provider replied <status>` | the provider's own error body is quoted verbatim |
| `… returned a format this harness cannot store` | a format outside PNG/JPEG/WebP/GIF |
| `… resolves outside the session working directory` | `save_path` tried to escape the workspace |
| `… does not declare image input` | the chat model cannot receive images; files are still saved |

## Requirements

DeepSeek Harness **0.2.x** (built and tested against `0.2.2-rc.5`). Peers are declared as ranges over
the 0.2.x line; the plugin manager refuses an install whose declared peers reject the running version,
so widen the range only if you have tested it.

## Layout

- `index.js` — the plugin: config schema, endpoint resolution, credential lookup, save + attach, tool schema.
- `cordis.patch.yml` — the profile row that mounts it, with commented defaults.
- `locale/*.json` — `meta.title` / `meta.description` for the Plugins page (en, ru, zh, ja, de, es, fr, pt).
- `docs/DETAIL.md`, `docs/preview.svg` — the one-image detail document (English and Russian).
- `tools/publish-check.mjs` — release gate: refuses key literals, bearer tokens, and private paths.
- `INSTALL.md` — Russian walkthrough for rolling the bundle out to several machines.

Run `npm run check` before committing or publishing.

## License

MIT — see [LICENSE](LICENSE).
