/**
 * The model-facing tools of this bundle: `generate_image` and `edit_image`.
 *
 * Both call an OpenAI-compatible images API, write each result into the session
 * working directory, and attach it to the conversation when the current model
 * accepts image input. Everything with awkward edges — URL shapes, provider
 * quirks, retries, batching — lives in `lib/`, so this file is config,
 * credentials, workspace policy, and the model-facing contract.
 *
 * The API key is never stored in configuration: `apiKeyRef` names a credential
 * resolved per call through `ctx.credentials` (stored file, launch environment, or
 * a `.env` file), so the profile patch stays safe to sync and share.
 *
 * @module primoart-dsh-image-gen
 */

import path from 'node:path'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import Schema from '@deepseek-ai/schemastery'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { credentialRef } from '@deepseek-ai/dsh-credentials'

import { embedTextChunks } from './lib/png.js'
import { attachmentBlock, normalizationHint } from './lib/attachment.js'
import { mapPool, editImages, generateImages, MAX_IMAGE_BYTES } from './lib/client.js'
import { PLAN_DEFAULTS, planWork, summarizePlan } from './lib/batch.js'
import { profileNames, resolveEndpoint, resolveModelsUrl, resolveProfile } from './lib/endpoint.js'

/** Cordis plugin name used by loader diagnostics and the plugin row. */
export const name = 'primoart-image-gen'

/** This version, written into the metadata of generated files. */
const TOOL_VERSION = 'primoart-dsh-image-gen/2.0.0'

/** Services this plugin cannot work without; optional ones use `ctx.get`. */
export const inject = ['tools', 'fs', 'workingDirectory']

/** One named provider endpoint, layered over the flat defaults. */
const ProviderSchema = Schema.object({
  name: Schema.string().default('').description('Profile name, passed as the `profile` argument.'),
  baseUrl: Schema.string().default('').description('Overrides baseUrl for this profile.'),
  model: Schema.string().default('').description('Default image model for this profile.'),
  apiKeyRef: Schema.string().default('').description('Credential name for this profile.'),
  responseFormat: Schema.string().default('').description('Overrides responseFormat for this profile.'),
  defaultSize: Schema.string().default('').description('Overrides defaultSize for this profile.'),
  outputDir: Schema.string().default('').description('Overrides outputDir for this profile.'),
})

export const Config = Schema.object({
  baseUrl: Schema
    .string()
    .default('https://api.openai.com/v1')
    .description('Base URL of the OpenAI-compatible API (".../v1") or the full ".../images/generations" endpoint.'),
  model: Schema
    .string()
    .default('')
    .description('Default image model. Empty means the `model` argument is required on every call.'),
  apiKeyRef: Schema
    .string()
    .default('IMAGE_API_KEY')
    .description('Credential name holding the API key; resolved from the credential store, environment, or .env.'),
  outputDir: Schema
    .string()
    .default('generated')
    .description('Directory for saved images, relative to the session working directory. Empty means that directory.'),
  responseFormat: Schema
    .string()
    .default('auto')
    .description('Send `response_format`: auto (omit the field), b64_json, or url.'),
  defaultSize: Schema
    .string()
    .default('1024x1024')
    .description('`size` sent when a call omits it. Empty omits the field entirely.'),
  providers: Schema
    .array(ProviderSchema)
    .default([])
    .description('Named provider profiles; each field overrides the flat default when set, and `profile` selects one.'),
  timeoutSeconds: Schema
    .number()
    .default(300)
    .description('Budget for one tool call, including waits and every image in a batch.'),
  retryAttempts: Schema
    .number()
    .default(5)
    .description('Tries per image request. Only transient refusals (busy card, rate limit, 5xx) are retried; the '
      + 'default budget waits up to two minutes, which is what loading a model onto the card actually takes. Full '
      + 'jitter randomises each step down, so the average is nearer a minute.'),
  retryBaseSeconds: Schema
    .number()
    .default(8)
    .description('First backoff step between tries; each later step doubles it. A `Retry-After` header can raise '
      + 'the wait, never shorten it, because a busy queue drains slower than it asks you to poll.'),
  retryMaxSeconds: Schema
    .number()
    .default(90)
    .description('Ceiling for one backoff step.'),
  concurrency: Schema
    .number()
    .default(2)
    .description('How many image requests may be in flight inside one call. One card serves one or two at a time; '
      + 'raising this past what the card runs turns deliveries into retries.'),
  maxImages: Schema
    .number()
    .default(PLAN_DEFAULTS.maxImages)
    .description('Hard cap on images produced by one call, across all models and slots.'),
  writeMetadata: Schema
    .boolean()
    .default(true)
    .description('Write prompt and model into PNG tEXt chunks so files stay self-describing.'),
})

/** Stable extension for each media type the durable attachment store accepts. */
const MEDIA_EXTENSIONS = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
}

/** A tool failure whose `code` survives into the tool result. */
class ImageGenError extends HarnessError {}

/**
 * Re-raise a client failure with harness identity, keeping the provider's code.
 * @param error - whatever the HTTP layer threw.
 * @returns never; always throws.
 */
function toToolError(error) {
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error
  throw new ImageGenError(
    error?.message ?? 'primoart-image-gen: the request failed without a message',
    typeof error?.code === 'string' ? error.code : 'IMAGE_REQUEST_FAILED',
  )
}

/**
 * Resolve the API key for one call; nothing is cached across calls.
 * @param ctx - plugin context whose optional `credentials` service answers lookups.
 * @param refName - configured credential name.
 * @returns the secret to send as a bearer token.
 */
async function resolveApiKey(ctx, refName) {
  const ref = String(refName ?? '').trim()
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) {
    throw new ImageGenError(
      `primoart-image-gen: apiKeyRef "${refName}" is not a credential name; use letters, digits, and underscores`,
      'IMAGE_KEY_REF_INVALID',
    )
  }
  const credentials = ctx.get('credentials')
  if (credentials !== undefined) {
    const hit = await credentials.resolve(credentialRef(ref))
    const value = typeof hit?.value === 'string' ? hit.value.trim() : ''
    if (value !== '') return value
  } else {
    const value = typeof process.env[ref] === 'string' ? process.env[ref].trim() : ''
    if (value !== '') return value
  }
  throw new ImageGenError(
    `no image API key: the credential "${ref}" is not configured. Store it once, either by adding the line `
      + `"  ${ref}: <your-key>" under "refs:" in $DSH_HOME/.credentials.yaml (the file is watched, no restart needed), `
      + `or by writing "${ref}=<your-key>" in $DSH_HOME/.env, or by exporting ${ref} before launching DeepSeek Harness.`,
    'IMAGE_API_KEY_MISSING',
  )
}

/**
 * Identify a PNG/JPEG/WebP/GIF payload from its leading bytes.
 * @param data - the fetched image bytes.
 * @returns the media type, or undefined for any other format.
 */
function sniffImageMediaType(data) {
  if (data.byteLength < 12) return undefined
  if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png'
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  const text = (offset, length) => Buffer.from(data.subarray(offset, offset + length)).toString('latin1')
  if (text(0, 4) === 'GIF8') return 'image/gif'
  if (text(0, 4) === 'RIFF' && text(8, 4) === 'WEBP') return 'image/webp'
  return undefined
}

/**
 * Turn a free-form name into one safe file stem.
 * @param raw - the requested name or prompt.
 * @returns a non-empty stem that is safe on Windows and POSIX.
 */
function fileStem(raw) {
  const cleaned = String(raw)
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}._ -]+/gu, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/^\.+/, '')
    .slice(0, 60)
    .replace(/[ .-]+$/, '')
  return cleaned === '' ? 'image' : cleaned
}

/**
 * Choose a writable path, adding `-2`, `-3`, … while the name is taken.
 * @param wanted - the preferred absolute path.
 * @param signal - aborts the probe loop.
 * @returns an absolute path that does not exist yet.
 */
async function pickDestination(wanted, signal) {
  const directory = path.dirname(wanted)
  const extension = path.extname(wanted)
  const stem = path.basename(wanted, extension)
  for (let attempt = 1; attempt <= 50; attempt += 1) {
    const candidate = path.join(directory, `${stem}${attempt === 1 ? '' : `-${attempt}`}${extension}`)
    try {
      signal?.throwIfAborted?.()
      await stat(candidate)
    } catch (error) {
      if (error && error.code === 'ENOENT') return candidate
      throw error
    }
  }
  throw new ImageGenError(`primoart-image-gen: 50 names based on "${stem}" already exist`, 'IMAGE_NAME_EXHAUSTED')
}

/**
 * Read the current model route and report whether it accepts image input.
 * @param ctx - plugin context with the optional `llm` service.
 * @param exec - the tool execution whose agent supplies the route.
 * @returns undefined when images may be attached; otherwise the refusal reason.
 */
async function imageRouteRefusal(ctx, exec) {
  const llm = ctx.get('llm')
  const routed = exec.agent?.session.requestHeader()?.config
  const provider = routed?.provider ?? exec.agent?.options.provider
  const model = routed?.model ?? exec.agent?.options.model
  if (llm === undefined || provider === undefined || model === undefined) {
    return 'the current model route could not be resolved'
  }
  try {
    const info = await llm.resolveModelInfo(provider, model, exec.signal)
    if (info.inputModalities === undefined || !info.inputModalities.includes('image')) {
      return `model "${model}" does not declare image input, so images stay file-only here`
    }
    return undefined
  } catch {
    return 'the current model route could not be verified'
  }
}

/**
 * Split the `models` argument, which the schema declares as a list but which
 * models sometimes hand over as a comma-separated string.
 * @param value - the raw argument.
 * @returns an array of strings, or undefined when nothing was passed.
 */
function normalizeModelList(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') {
    return value.split(',').map(entry => entry.trim()).filter(entry => entry !== '')
  }
  if (Array.isArray(value)) return value.map(entry => (typeof entry === 'string' ? entry.trim() : entry))
  return [value]
}

/**
 * Build the tEXt entries written into a generated PNG.
 * @param details - what to record.
 * @returns keyword/value pairs, values already clamped to a sane length.
 */
function metadataEntries({ prompt, model, label, size, source }) {
  // Clip by length only. Stripping non-ASCII here would defeat the point: the
  // writer routes anything non-Latin-1 into an iTXt chunk, so Cyrillic survives
  // intact, and control characters are its job to drop, not ours.
  const clip = (value, max) => String(value ?? '').slice(0, max)
  const entries = [
    { keyword: 'Prompt', value: clip(prompt, 900) },
    { keyword: 'Model', value: clip(model, 200) },
    { keyword: 'Tool', value: TOOL_VERSION },
  ]
  if (label !== undefined && label !== '') entries.push({ keyword: 'Label', value: clip(label, 200) })
  if (size !== undefined && size !== '') entries.push({ keyword: 'Requested Size', value: clip(size, 40) })
  if (source !== undefined && source !== '') entries.push({ keyword: 'Source Image', value: clip(source, 300) })
  return entries
}

/**
 * Register the tools and their model-facing behavior.
 * @param ctx - the plugin context; registration unregisters on plugin dispose.
 * @param config - validated plugin configuration.
 */
export function apply(ctx, config) {
  /** Total budget for one call, in ms, shared by every request it fans out into. */
  const timeoutMs = Math.max(1_000, Math.trunc(Number(config.timeoutSeconds) || 300) * 1000)
  const retryPolicy = {
    attempts: Math.max(1, Math.trunc(Number(config.retryAttempts) || 1)),
    baseMs: Math.max(0, Math.trunc((Number(config.retryBaseSeconds) || 5) * 1000)),
    maxMs: Math.max(1_000, Math.trunc((Number(config.retryMaxSeconds) || 90) * 1000)),
  }
  const poolWidth = Math.max(1, Math.trunc(Number(config.concurrency) || 2))
  const imageCap = Math.max(1, Math.trunc(Number(config.maxImages) || PLAN_DEFAULTS.maxImages))

  /**
   * Resolve the flat profile a call should use, turning a bad name into a
   * model-facing argument error that lists what exists.
   * @param wanted - the `profile` argument, possibly empty.
   * @returns the merged profile shape.
   */
  function pickProfile(wanted) {
    try {
      return resolveProfile(config, config.providers, wanted)
    } catch (error) {
      const names = profileNames(config.providers)
      throw new ToolArgsError([
        `${error.message} Available profiles: ${names.length > 0 ? names.join(', ') : 'none configured'}.`,
      ])
    }
  }

  /**
   * Request-body scaffolding shared by generation and editing.
   * @param profile - the resolved profile.
   * @param args - tool arguments.
   * @param model - the model this particular job targets.
   * @returns the JSON fields to send, with omissions already applied.
   */
  function requestFields(profile, args, model) {
    const fields = { model, prompt: args.prompt }
    const size = String(args.size ?? profile.defaultSize ?? '').trim()
    if (size !== '') fields.size = size
    if (args.quality !== undefined) fields.quality = args.quality
    const format = String(profile.responseFormat ?? 'auto').trim().toLowerCase()
    if (format !== '' && format !== 'auto') {
      if (format !== 'b64_json' && format !== 'url') {
        throw new ImageGenError(
          `primoart-image-gen: responseFormat must be auto, b64_json, or url (got "${profile.responseFormat}")`,
          'IMAGE_CONFIG_INVALID',
        )
      }
      fields.response_format = format
    }
    return fields
  }

  /**
   * Save one image inside the session working directory and report its paths.
   * @param cwd - the session working directory.
   * @param boundary - resolved `cwd`, the containment boundary.
   * @param requested - path relative to `cwd` (or absolute).
   * @param data - the image bytes.
   * @param exec - tool execution supplying cancellation and observation.
   * @returns the canonical absolute path and the display path of the written file.
   */
  async function saveImageFile(cwd, boundary, requested, data, exec) {
    const target = await ctx.fs.resolve(requested, { cwd, signal: exec.signal })
    if (boundary !== undefined && !ctx.fs.contains(boundary, target)) {
      throw new ImageGenError(
        `"${requested}" resolves outside the session working directory, and primoart-image-gen only writes inside it`,
        'IMAGE_OUTPUT_OUTSIDE_WORKSPACE',
      )
    }
    const absolute = ctx.fs.processPath(target)
    await mkdir(path.dirname(absolute), { recursive: true })
    const destination = await pickDestination(absolute, exec.signal)
    await writeFile(destination, data, { signal: exec.signal })
    const written = await ctx.fs.resolve(destination, { cwd, signal: exec.signal })
    try {
      const info = await ctx.fs.stat(written, exec.signal)
      if (info !== undefined) ctx.emit('fs/observed', written, { kind: 'present', version: info.version }, exec)
    } catch {
      // Observation only: the file is already on disk.
    }
    return { path: ctx.fs.processPath(written), displayPath: written.displayPath }
  }

  /**
   * Persist and attach one provider image, capturing per-image problems as notes.
   * @param work - the job description this image belongs to.
   * @param image - `{ data, url }` from the HTTP layer.
   * @param state - shared call state (`cwd`, `boundary`, `refusal`, `notice`).
   * @param exec - tool execution.
   * @returns an entry for the tool output.
   */
  async function deliver(work, image, state, exec) {
    const entry = {
      model: work.model,
      label: work.label,
      path: null,
      displayPath: null,
      mediaType: '',
      bytes: 0,
      width: 0,
      height: 0,
      // Facts about the workspace file, kept separate from the attachment's,
      // because the store normalizes what it keeps.
      fileMediaType: '',
      fileBytes: 0,
      attachment: null,
      attachmentId: null,
      providerUrl: image.url ?? null,
      note: null,
    }
    const mediaType = sniffImageMediaType(image.data)
    if (mediaType === undefined) {
      entry.note = 'not saved: the provider returned a format this harness cannot store '
        + '(only PNG, JPEG, WebP, and GIF are accepted)'
      return entry
    }
    let data = image.data
    if (config.writeMetadata && mediaType === 'image/png') {
      try {
        data = embedTextChunks(data, metadataEntries({
          prompt: work.prompt,
          model: work.model,
          label: work.label,
          size: work.size,
          source: work.source,
        }))
      } catch (error) {
        // Metadata is a nicety; a writer bug must not cost the user their image.
        entry.note = `saved without embedded metadata: ${error?.message ?? error}`
      }
    }
    entry.fileMediaType = mediaType
    entry.fileBytes = data.byteLength
    // Until publication says otherwise, the conversation copy is these bytes.
    entry.mediaType = mediaType
    entry.bytes = data.byteLength

    if (state.cwd === undefined) {
      entry.note = entry.note ?? 'not saved: this call has no session working directory'
    } else {
      try {
        const extension = MEDIA_EXTENSIONS[mediaType]
        const stem = fileStem(work.stem)
        const requested = work.savePath === undefined
          ? path.join(work.outputDir ?? '', `${stem}${extension}`)
          : (path.extname(work.savePath) === '' ? `${work.savePath}${extension}` : work.savePath)
        const written = await saveImageFile(state.cwd, state.boundary, requested, data, exec)
        entry.path = written.path
        entry.displayPath = written.displayPath
      } catch (error) {
        if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error
        entry.note = entry.note === null ? `not saved: ${error?.message ?? error}` : `${entry.note}; not saved either`
      }
    }

    if (state.refusal !== undefined) {
      entry.note = entry.note === null
        ? `not shown in the conversation: ${state.refusal}`
        : `${entry.note}; not shown here either`
      return entry
    }
    try {
      const attachments = ctx.get('attachments')
      const ref = await attachments.saveImage({
        data,
        mediaType,
        name: entry.displayPath === null
          ? `${fileStem(work.stem)}.${mediaType.split('/')[1]}`
          : entry.displayPath.split(/[\\/]/).pop(),
      })
      // The store owns these fields from here on. It may hand back a different
      // encoding than `data` (a large PNG comes back re-normalized), and the
      // harness verifies all four against the stored bytes on every later turn,
      // so a copy of our own numbers would poison the Session permanently.
      const block = attachmentBlock(ref, entry.displayPath === null
        ? null
        : entry.displayPath.split(/[\\/]/).pop())
      entry.attachment = block
      entry.attachmentId = block.attachmentId
      entry.mediaType = block.mediaType
      entry.bytes = block.bytes
      entry.width = block.width
      entry.height = block.height
    } catch (error) {
      if (error?.name === 'AbortError') throw error
      entry.note = `not shown in the conversation: ${error?.message ?? error}`
    }
    return entry
  }

  /**
   * Read a workspace image to send as an edit source or mask.
   * @param requested - path relative to the session working directory.
   * @param cwd - the session working directory.
   * @param boundary - containment boundary for the fence.
   * @param exec - tool execution.
   * @param role - 'image' or 'mask', used in messages.
   * @returns `{ data, type, filename, displayPath }` for the multipart part.
   */
  async function readWorkspaceImage(requested, cwd, boundary, exec, role) {
    const target = await ctx.fs.resolve(requested, { cwd, signal: exec.signal })
    if (boundary !== undefined && !ctx.fs.contains(boundary, target)) {
      throw new ImageGenError(
        `"${requested}" resolves outside the session working directory, and primoart-image-gen only reads inside it`,
        'IMAGE_INPUT_OUTSIDE_WORKSPACE',
      )
    }
    const absolute = ctx.fs.processPath(target)
    let data
    try {
      data = new Uint8Array(await readFile(absolute, { signal: exec.signal }))
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error
      throw new ImageGenError(
        `primoart-image-gen: could not read the ${role} "${requested}": ${error?.message ?? error}`,
        'IMAGE_INPUT_UNREADABLE',
      )
    }
    if (data.byteLength > MAX_IMAGE_BYTES) {
      throw new ImageGenError(
        `the ${role} file is ${data.byteLength} bytes, above the ${MAX_IMAGE_BYTES} byte limit`,
        'IMAGE_TOO_LARGE',
      )
    }
    const type = sniffImageMediaType(data)
    if (type === undefined) {
      throw new ImageGenError(
        `the ${role} "${requested}" is not a PNG, JPEG, WebP, or GIF image`,
        'IMAGE_UNSUPPORTED_FORMAT',
      )
    }
    return { data, type, filename: path.basename(absolute), displayPath: requested }
  }

  /** Shared output declaration: one shape for both tools keeps rendering honest. */
  const output = {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        summary: { type: 'string', required: true },
        endpoint: { type: 'string', required: true },
        profile: { type: 'string', required: true },
        models: { type: 'array', required: true, items: { type: 'string' } },
        notice: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
        images: {
          type: 'array',
          required: true,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              model: { type: 'string', required: true },
              label: { type: 'string', required: true },
              path: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
              displayPath: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
              mediaType: { type: 'string', required: true },
              bytes: { type: 'integer', required: true },
              width: { type: 'integer', required: true },
              height: { type: 'integer', required: true },
              fileMediaType: { type: 'string', required: true },
              fileBytes: { type: 'integer', required: true },
              attachment: {
                required: true,
                oneOf: [
                  { type: 'null' },
                  {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      attachmentId: { type: 'string', required: true },
                      mediaType: { type: 'string', required: true },
                      bytes: { type: 'integer', required: true },
                      width: { type: 'integer', required: true },
                      height: { type: 'integer', required: true },
                      name: { type: 'string' },
                      originalDimensions: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                          width: { type: 'integer', required: true },
                          height: { type: 'integer', required: true },
                        },
                      },
                    },
                  },
                ],
              },
              attachmentId: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
              providerUrl: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
              note: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
            },
          },
        },
        failures: {
          type: 'array',
          required: true,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              model: { type: 'string', required: true },
              label: { type: 'string', required: true },
              error: { type: 'string', required: true },
            },
          },
        },
      },
    },
    render: (_args, value) => {
      const blocks = [{
        type: 'text',
        text: `${value.summary} via ${value.endpoint}${
          value.profile === '' ? '' : ` (profile "${value.profile}")`
        }${value.notice === null ? '' : `; ${value.notice}`}`,
      }]
      for (const image of value.images) {
        // Leading newline: the harness concatenates text blocks, so without it the
        // header and every image line run together into one unreadable sentence.
        const saved = image.path === null
          ? 'not saved'
          : `saved to ${image.path} (${image.fileMediaType}, ${image.fileBytes} bytes)`
        const shown = image.attachment === null
          ? ''
          : `; shown here as ${image.width}x${image.height} ${image.mediaType}`
            + normalizationHint(image.fileMediaType, image.fileBytes, image.attachment)
        blocks.push({
          type: 'text',
          text: `\n${image.label}: ${saved}${shown}${image.note === null ? '' : `; ${image.note}`}`,
        })
        // The block is the store's own reference, byte for byte: re-deriving any
        // field here is what made old Sessions unreadable.
        if (image.attachment !== null) {
          blocks.push({ type: 'image', attachment: image.attachment })
        }
      }
      for (const failure of value.failures) {
        blocks.push({ type: 'text', text: `\nfailed ${failure.label} (${failure.model}): ${failure.error}` })
      }
      return blocks
    },
    presentationMeta: (_args, value) => ({
      paths: value.images.map(image => image.path).filter(entry => entry !== null),
    }),
  }

  /**
   * Shared call scaffolding: profile, key, endpoint, workspace, and route check.
   * @param args - tool arguments.
   * @param exec - tool execution.
   * @param operation - `generate` or `edit`.
   * @returns everything both tools need before talking to a provider.
   */
  async function prepare(args, exec, operation) {
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
    if (prompt === '') throw new ToolArgsError(['prompt must be a non-empty string'])
    for (const [key, value] of Object.entries({ save_path: args.save_path, image: args.image, mask: args.mask })) {
      if (typeof value === 'string' && value.includes('\0')) throw new ToolArgsError([`${key} must not contain NUL`])
    }
    const profile = pickProfile(args.profile)
    const apiKey = await resolveApiKey(ctx, profile.apiKeyRef)
    let endpoint
    try {
      endpoint = resolveEndpoint(profile.baseUrl, operation)
    } catch (error) {
      const models = resolveModelsUrl(profile.baseUrl)
      throw new ImageGenError(
        `${error.message} (configured baseUrl: "${profile.baseUrl}"${
          models === '' ? '' : `; the model list lives at ${models}`
        })`,
        'IMAGE_CONFIG_INVALID',
      )
    }
    const cwd = exec.agent === undefined ? undefined : await ctx.workingDirectory.ensure(exec.agent, exec.signal)
    const boundary = cwd === undefined
      ? undefined
      : await ctx.fs.resolve(cwd, { cwd, signal: exec.signal })
    const attachments = ctx.get('attachments')
    const refusal = attachments === undefined
      ? 'no attachment store is mounted, so images stay file-only here'
      : await imageRouteRefusal(ctx, exec)
    return { profile, apiKey, endpoint, cwd, boundary, refusal, prompt }
  }

  ctx.tools.register(defineTool({
    name: 'generate_image',
    description: 'Generate images with the configured image model through an OpenAI-compatible images API. '
      + 'Each result is saved into the workspace and shown in the conversation. '
      + 'Write the prompt as a visual description: subject, style, lighting, composition. '
      + 'Pass `n` for several variants, or `models` to run the same prompt across models for a comparison.',
    parameters: {
      prompt: {
        type: 'string',
        required: true,
        description: 'What to draw: subject, style, medium, lighting, composition. Specific beats vague.',
      },
      size: {
        type: 'string',
        description: 'Image size such as 1024x1024, 1024x1536, 1536x1024, or auto. Omit for the configured default.',
      },
      quality: {
        type: 'string',
        enum: ['low', 'medium', 'high', 'auto'],
        description: 'Quality preset. Omit unless a specific quality was requested.',
      },
      model: {
        type: 'string',
        description: 'Image model override. Omit to use the model set in the plugin or provider profile config.',
      },
      models: {
        type: 'array',
        items: { type: 'string' },
        description: 'Run the same prompt across these models, one entry per model, for an A/B comparison. '
          + 'Overrides `model`. Images interleave so a cut-off run still covers every model.',
      },
      n: {
        type: 'integer',
        description: 'How many variants to make per model, 1 to 4. Each is a separate request.',
      },
      profile: {
        type: 'string',
        description: 'Named provider profile from the plugin config. Omit for the default endpoint.',
      },
      filename: {
        type: 'string',
        description: 'File stem to save under, without extension. Defaults to a stem derived from the prompt.',
      },
      save_path: {
        type: 'string',
        description: 'Where to save, relative to the session working directory, e.g. assets/hero.png. '
          + 'Stays inside that directory, and a free name is picked when the requested one is taken. '
          + 'Omit to use the configured output directory.',
      },
    },
    output,
    // A generation call mutates nothing but the files it creates, and every save
    // picks a free filename, so two calls can never collide.
    isConcurrencySafe: () => true,
    timeoutMs,
    async execute(args, exec) {
      const context = await prepare(args, exec, 'generate')
      const requestedModels = normalizeModelList(args.models)
      let plan
      try {
        plan = planWork({
          model: String(args.model ?? context.profile.model ?? '').trim(),
          models: requestedModels,
          n: args.n ?? 1,
          maxImages: imageCap,
        })
      } catch (error) {
        if (error instanceof RangeError) throw new ToolArgsError([error.message])
        throw error
      }

      const savePath = typeof args.save_path === 'string' && args.save_path.trim() !== ''
        ? args.save_path.trim()
        : undefined
      // One save path across a batch is a collision by definition, so only the
      // single-image case may honour it literally; anything larger gets stems.
      const sharedPath = savePath !== undefined && plan.jobs.length === 1 ? savePath : undefined
      const baseStem = savePath !== undefined && plan.jobs.length === 1 ? undefined : (args.filename ?? context.prompt)
      const size = String(args.size ?? context.profile.defaultSize ?? '').trim()
      const notices = []
      if (plan.truncated !== null) notices.push(plan.truncated)

      const outcomes = await mapPool(plan.jobs, poolWidth, async job => {
        const response = await generateImages({
          endpoint: context.endpoint,
          apiKey: context.apiKey,
          body: requestFields(context.profile, { ...args, prompt: context.prompt }, job.model),
          signal: exec.signal,
          timeoutMs,
          retry: retryPolicy,
        })
        return { job, response }
      })

      const state = { cwd: context.cwd, boundary: context.boundary, refusal: context.refusal }
      const images = []
      const failures = []
      for (const [index, outcome] of outcomes.entries()) {
        const job = plan.jobs[index]
        if (!outcome.ok) {
          failures.push({ model: job.model, label: job.label, error: outcome.error?.message ?? String(outcome.error) })
          continue
        }
        const { response } = outcome.value
        const multi = plan.jobs.length > 1
        for (const [slot, image] of response.images.entries()) {
          const stem = baseStem === undefined
            ? undefined
            : multi ? `${baseStem} ${job.label}${slot === 0 ? '' : ` ${slot + 1}`}` : baseStem
          images.push(await deliver({
            model: job.model,
            label: job.label,
            stem: stem ?? `${job.label}`,
            prompt: context.prompt,
            size,
            savePath: sharedPath,
            outputDir: context.profile.outputDir,
          }, image, state, exec))
        }
        if (typeof response.revised === 'string' && response.revised !== '' && notices.length < 2) {
          notices.push(`the provider revised the prompt for ${job.label}: ${response.revised}`)
        }
      }

      const summary = images.length === 0
        ? `nothing came back; ${summarizePlan(plan)}`
        : `${summarizePlan(plan)}; ${images.length} image(s) came back from ${
            new Set(images.map(image => image.model)).size
          } model(s)`
      return {
        summary,
        endpoint: context.endpoint,
        profile: context.profile.name,
        models: plan.modelsUsed,
        notice: notices.length === 0 ? null : notices.join('; '),
        images,
        failures,
      }
    },
    presentCall(args) {
      const preview = args.prompt.length > 60 ? `${args.prompt.slice(0, 60)}…` : args.prompt
      const scope = Array.isArray(args.models) && args.models.length > 1 ? `${args.models.length} models` : '1 model'
      return { card: 'generic', title: `Generate image: ${preview} (${scope})` }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'edit_image',
    description: 'Edit an existing image in the workspace through an OpenAI-compatible /images/edits endpoint: '
      + 'describe the change, optionally pass a mask, and the result is saved and shown like a generation. '
      + 'Use this to refine a previous result instead of generating a new one from scratch.',
    parameters: {
      prompt: {
        type: 'string',
        required: true,
        description: 'What to change about the image. Keep the rest of the scene described so it is preserved.',
      },
      image: {
        type: 'string',
        required: true,
        description: 'Source image path, relative to the session working directory, e.g. generated/apple.png.',
      },
      mask: {
        type: 'string',
        description: 'Optional mask image (PNG with transparency) marking the area to change.',
      },
      model: {
        type: 'string',
        description: 'Image model override. Omit to use the model set in the plugin or provider profile config.',
      },
      size: {
        type: 'string',
        description: 'Output size. Omit for the configured default.',
      },
      profile: {
        type: 'string',
        description: 'Named provider profile from the plugin config. Omit for the default endpoint.',
      },
      filename: {
        type: 'string',
        description: 'File stem for the result, without extension. Defaults to the source name plus "-edit".',
      },
      save_path: {
        type: 'string',
        description: 'Where to save the result, inside the session working directory. '
          + 'A free name is picked when the requested one is taken.',
      },
    },
    output,
    // Editing writes a new file and never overwrites the source, so parallel
    // edits of the same image cannot clobber each other.
    isConcurrencySafe: () => true,
    timeoutMs,
    async execute(args, exec) {
      const context = await prepare(args, exec, 'edit')
      const source = String(args.image ?? '').trim()
      if (source === '') throw new ToolArgsError(['image must be a path to an image inside the workspace'])
      if (context.cwd === undefined) {
        throw new ImageGenError(
          'this call has no session working directory, so there is nothing to read the source image from',
          'IMAGE_OUTPUT_OUTSIDE_WORKSPACE',
        )
      }
      const image = await readWorkspaceImage(source, context.cwd, context.boundary, exec, 'source image')
      const mask = typeof args.mask === 'string' && args.mask.trim() !== ''
        ? await readWorkspaceImage(args.mask.trim(), context.cwd, context.boundary, exec, 'mask')
        : null
      const model = String(args.model ?? context.profile.model ?? '').trim()
      if (model === '') {
        throw new ToolArgsError(['no image model is configured: pass `model`, or set `model` in the primoart-image-gen plugin config'])
      }

      let response
      try {
        response = await editImages({
          endpoint: context.endpoint,
          apiKey: context.apiKey,
          fields: requestFields(context.profile, args, model),
          image,
          mask,
          signal: exec.signal,
          timeoutMs,
          retry: retryPolicy,
        })
      } catch (error) {
        toToolError(error)
      }

      const size = String(args.size ?? context.profile.defaultSize ?? '').trim()
      const stem = args.filename ?? `${fileStem(source.split(/[\\/]/).pop().replace(/\.[^.]+$/, ''))}-edit`
      const savePath = typeof args.save_path === 'string' && args.save_path.trim() !== ''
        ? args.save_path.trim()
        : undefined
      const state = { cwd: context.cwd, boundary: context.boundary, refusal: context.refusal }
      const images = []
      for (const [slot, entry] of response.images.entries()) {
        images.push(await deliver({
          model,
          label: `${model}-edit${slot === 0 ? '' : `-${slot + 1}`}`,
          stem: response.images.length > 1 ? `${stem} ${slot + 1}` : stem,
          prompt: context.prompt,
          size,
          source: image.displayPath,
          savePath,
          outputDir: context.profile.outputDir,
        }, entry, state, exec))
      }
      const failures = []
      const notices = []
      if (mask !== null && response.maskDropped === true) {
        notices.push('this provider refused the mask, so the whole image was repainted and the '
          + 'masked area is not preserved; ask for the change in words, or point the profile at an endpoint that takes masks')
      }
      if (typeof response.revised === 'string' && response.revised !== '') {
        notices.push(`the provider revised the instruction: ${response.revised}`)
      }
      return {
        summary: `edited ${image.displayPath} with ${model}; ${images.length} result(s)`,
        endpoint: context.endpoint,
        profile: context.profile.name,
        models: [model],
        notice: notices.length === 0 ? null : notices.join('; '),
        images,
        failures,
      }
    },
    presentCall(args) {
      const preview = args.prompt.length > 60 ? `${args.prompt.slice(0, 60)}…` : args.prompt
      return { card: 'generic', title: `Edit image: ${preview}` }
    },
  }))
}
