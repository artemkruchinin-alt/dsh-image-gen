/**
 * Adds the model-facing `generate_image` tool: it calls an OpenAI-compatible
 * `POST /images/generations` endpoint, writes each result into the session
 * working directory, and attaches the images to the conversation when the
 * current model accepts image input.
 *
 * The API key is never stored in configuration: `apiKeyRef` names a credential
 * resolved through `ctx.credentials` (stored file, launch environment, or a
 * `.env` file), so the profile patch stays safe to sync and share.
 *
 * @module @local/dsh-image-gen
 */

import path from 'node:path'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import Schema from '@deepseek-ai/schemastery'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { credentialRef } from '@deepseek-ai/dsh-credentials'

/** Cordis plugin name used by loader diagnostics and the plugin row. */
export const name = 'image-gen'

/** Services this plugin cannot work without; optional ones use `ctx.get`. */
export const inject = ['tools', 'fs', 'workingDirectory']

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
})

/** Cooperative budget for one generation request (ms); generation is slow. */
const REQUEST_TIMEOUT_MS = 300_000

/** Largest image this plugin will accept, in bytes. */
const MAX_IMAGE_BYTES = 40_000_000

/** Cap on the provider error body quoted back to the model. */
const PROVIDER_ERROR_CHARS = 600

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
 * Build the endpoint URL from a configured base URL.
 * @param baseUrl - `.../v1`, a bare host, or the full generations endpoint.
 * @returns the absolute endpoint to POST to.
 */
function imagesEndpoint(baseUrl) {
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '')
  if (base === '') throw new ImageGenError('image-gen: `baseUrl` is empty', 'IMAGE_CONFIG_INVALID')
  if (/\/images\/generations$/.test(base)) return base
  if (/\/v\d+$/.test(base)) return `${base}/images/generations`
  return `${base}/v1/images/generations`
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
      `image-gen: apiKeyRef "${refName}" is not a credential name; use letters, digits, and underscores`,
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
      signal?.throwIfAborted()
      await stat(candidate)
    } catch (error) {
      if (error && error.code === 'ENOENT') return candidate
      throw error
    }
  }
  throw new ImageGenError(`image-gen: 50 names based on "${stem}" already exist`, 'IMAGE_NAME_EXHAUSTED')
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
 * Download one provider-hosted image URL.
 * @param url - the image URL from the provider response.
 * @param signal - combined cancellation and deadline.
 * @returns the image bytes.
 */
async function fetchImageUrl(url, signal) {
  let response
  try {
    response = await fetch(url, { signal })
  } catch (error) {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error
    throw new ImageGenError(
      `image-gen: could not download the returned image URL: ${error?.message ?? error}`,
      'IMAGE_DOWNLOAD_FAILED',
    )
  }
  if (!response.ok) throw new ImageGenError(`the image provider's image URL replied ${response.status}`, 'IMAGE_DOWNLOAD_FAILED')
  const declared = Number(response.headers.get('content-length'))
  const size = Number.isFinite(declared) ? declared : undefined
  if (size !== undefined && size > MAX_IMAGE_BYTES) {
    throw new ImageGenError(`the image provider's image URL is too large: ${size} bytes`, 'IMAGE_TOO_LARGE')
  }
  const data = new Uint8Array(await response.arrayBuffer())
  if (data.byteLength > MAX_IMAGE_BYTES) {
    throw new ImageGenError(`the image provider's image URL is too large: ${data.byteLength} bytes`, 'IMAGE_TOO_LARGE')
  }
  return data
}

/**
 * POST one generation request and return one byte payload per returned image.
 * @param endpoint - the generations endpoint.
 * @param headers - completed request headers, including the credential.
 * @param body - the JSON request body.
 * @param exec - tool execution supplying cancellation.
 * @returns ordered `{ data, url? }` entries plus the provider's revision note.
 */
async function requestImages(endpoint, headers, body, exec) {
  const signal = AbortSignal.any([exec.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
  let response
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    })
  } catch (error) {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error
    throw new ImageGenError(`image-gen: request to ${endpoint} failed: ${error?.message ?? error}`, 'IMAGE_REQUEST_FAILED')
  }
  const payload = await response.text()
  if (!response.ok) {
    throw new ImageGenError(
      `the image provider replied ${response.status} ${response.statusText}: ${payload.slice(0, PROVIDER_ERROR_CHARS)}`,
      'IMAGE_PROVIDER_ERROR',
    )
  }
  let parsed
  try {
    parsed = JSON.parse(payload)
  } catch {
    throw new ImageGenError(
      `the image provider replied with a non-JSON body: ${payload.slice(0, PROVIDER_ERROR_CHARS)}`,
      'IMAGE_PROVIDER_PROTOCOL',
    )
  }
  const entries = Array.isArray(parsed?.data) ? parsed.data : []
  if (entries.length === 0) {
    throw new ImageGenError(
      `the image provider returned no images: ${payload.slice(0, PROVIDER_ERROR_CHARS)}`,
      'IMAGE_PROVIDER_EMPTY',
    )
  }
  const images = []
  for (const [index, entry] of entries.entries()) {
    if (typeof entry?.b64_json === 'string' && entry.b64_json !== '') {
      images.push({ data: Buffer.from(entry.b64_json, 'base64') })
      continue
    }
    if (typeof entry?.url === 'string' && entry.url !== '') {
      images.push({ data: await fetchImageUrl(entry.url, signal), url: entry.url })
      continue
    }
    throw new ImageGenError(
      `the image provider returned neither b64_json nor url for image ${index + 1}`,
      'IMAGE_PROVIDER_PROTOCOL',
    )
  }
  const revised = typeof parsed.data[0]?.revised_prompt === 'string' ? parsed.data[0].revised_prompt : null
  return { images, revised }
}

/**
 * Save one image inside the session working directory and report its paths.
 * @param ctx - plugin context with the `fs` service.
 * @param exec - tool execution supplying cancellation and observation.
 * @param cwd - the session working directory.
 * @param requested - path relative to `cwd` (or absolute) ending in an extension.
 * @param boundary - resolved `cwd`, the containment boundary.
 * @param data - the image bytes.
 * @returns the canonical absolute path and the display path of the written file.
 */
async function saveImageFile(ctx, exec, cwd, requested, boundary, data) {
  const target = await ctx.fs.resolve(requested, { cwd, signal: exec.signal })
  if (boundary !== undefined && !ctx.fs.contains(boundary, target)) {
    throw new ImageGenError(
      `"${requested}" resolves outside the session working directory, and image-gen only writes inside it`,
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
 * Register the tool and its model-facing behavior.
 * @param ctx - the plugin context; registration unregisters on plugin dispose.
 * @param config - validated plugin configuration.
 */
export function apply(ctx, config) {
  ctx.tools.register(defineTool({
    name: 'generate_image',
    description: 'Generate images with the configured image model through an OpenAI-compatible images API. '
      + 'Each result is saved into the workspace and shown in the conversation. '
      + 'Write the prompt as a visual description: subject, style, lighting, composition.',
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
        description: 'Image model override. Omit to use the model set in the plugin configuration.',
      },
      n: {
        type: 'integer',
        description: 'How many images to generate, 1 to 4. Defaults to 1.',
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
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          model: { type: 'string', required: true },
          endpoint: { type: 'string', required: true },
          revisedPrompt: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
          notice: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
          images: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
                displayPath: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
                mediaType: { type: 'string', required: true },
                bytes: { type: 'integer', required: true },
                width: { type: 'integer', required: true },
                height: { type: 'integer', required: true },
                attachmentId: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
                providerUrl: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
                note: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const blocks = [{
          type: 'text',
          text: `${value.images.length} image(s) from model ${value.model} via ${value.endpoint}`
            + `${value.revisedPrompt === null ? '' : `; the provider revised the prompt: ${value.revisedPrompt}`}`
            + `${value.notice === null ? '' : `; ${value.notice}`}`,
        }]
        for (const image of value.images) {
          blocks.push({
            type: 'text',
            text: `${image.width}x${image.height} ${image.mediaType}, ${image.bytes} bytes, `
              + `${image.path === null ? 'not saved' : `saved to ${image.path}`}`
              + `${image.note === null ? '' : `; ${image.note}`}`,
          })
          if (image.attachmentId !== null) {
            blocks.push({
              type: 'image',
              attachment: {
                attachmentId: image.attachmentId,
                mediaType: image.mediaType,
                bytes: image.bytes,
                width: image.width,
                height: image.height,
                ...(image.displayPath === null
                  ? {}
                  : { name: image.displayPath.split(/[\\/]/).pop() }),
              },
            })
          }
        }
        return blocks
      },
      presentationMeta: (_args, value) => ({
        paths: value.images.map(image => image.path).filter(entry => entry !== null),
      }),
    },
    // A generation call mutates nothing but the files it creates, and every save
    // picks a free filename, so two calls can never collide.
    isConcurrencySafe: () => true,
    timeoutMs: REQUEST_TIMEOUT_MS,
    async execute(args, exec) {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (prompt === '') throw new ToolArgsError(['prompt must be a non-empty string'])
      const count = args.n === undefined ? 1 : args.n
      if (!Number.isInteger(count) || count < 1 || count > 4) {
        throw new ToolArgsError(['n must be an integer between 1 and 4'])
      }
      const model = (args.model ?? config.model ?? '').trim()
      if (model === '') {
        throw new ToolArgsError(['no image model is configured: pass `model`, or set `model` in the image-gen plugin config'])
      }
      if (typeof args.save_path === 'string' && args.save_path.includes('\0')) {
        throw new ToolArgsError(['save_path must not contain NUL'])
      }

      const endpoint = imagesEndpoint(config.baseUrl)
      const apiKey = await resolveApiKey(ctx, config.apiKeyRef)

      const body = { model, prompt }
      const size = (args.size ?? config.defaultSize ?? '').trim()
      if (size !== '') body.size = size
      if (args.quality !== undefined) body.quality = args.quality
      if (count > 1) body.n = count
      const responseFormat = String(config.responseFormat ?? 'auto').trim().toLowerCase()
      if (responseFormat !== '' && responseFormat !== 'auto') {
        if (responseFormat !== 'b64_json' && responseFormat !== 'url') {
          throw new ImageGenError(
            `image-gen: responseFormat must be auto, b64_json, or url (got "${config.responseFormat}")`,
            'IMAGE_CONFIG_INVALID',
          )
        }
        body.response_format = responseFormat
      }

      const { images, revised } = await requestImages(endpoint, { authorization: `Bearer ${apiKey}` }, body, exec)

      // Saving needs a session working directory; without one the image can
      // still reach the conversation as an attachment.
      const cwd = exec.agent === undefined ? undefined : await ctx.workingDirectory.ensure(exec.agent, exec.signal)
      const boundary = cwd === undefined
        ? undefined
        : await ctx.fs.resolve(cwd, { cwd, signal: exec.signal })
      const attachments = ctx.get('attachments')
      const refusal = attachments === undefined
        ? 'no attachment store is mounted, so images stay file-only here'
        : await imageRouteRefusal(ctx, exec)
      let notice = null
      if (refusal !== undefined) notice = refusal

      const saved = []
      for (const [index, image] of images.entries()) {
        const data = image.data
        const mediaType = sniffImageMediaType(data)
        if (mediaType === undefined) {
          throw new ImageGenError(
            'the image provider returned a format this harness cannot store; only PNG, JPEG, WebP, and GIF are accepted',
            'IMAGE_UNSUPPORTED_FORMAT',
          )
        }
        const extension = MEDIA_EXTENSIONS[mediaType]
        const stem = fileStem(args.filename ?? (index === 0 ? prompt : `${prompt} ${index + 1}`))
        const requestedName = typeof args.save_path === 'string' && args.save_path.trim() !== ''
          ? args.save_path.trim()
          : undefined
        let requested = requestedName ?? path.join(config.outputDir ?? '', `${stem}${extension}`)
        if (requestedName !== undefined && path.extname(requested) === '') requested = `${requested}${extension}`
        const entry = {
          path: null,
          displayPath: null,
          mediaType,
          bytes: data.byteLength,
          width: 0,
          height: 0,
          attachmentId: null,
          providerUrl: image.url ?? null,
          note: null,
        }

        if (cwd === undefined) {
          entry.note = 'not saved: this call has no session working directory'
        } else {
          try {
            const written = await saveImageFile(ctx, exec, cwd, requested, boundary, data)
            entry.path = written.path
            entry.displayPath = written.displayPath
          } catch (error) {
            if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error
            entry.note = `not saved: ${error?.message ?? error}`
          }
        }

        if (refusal !== undefined) {
          entry.note = entry.note === null ? `not shown in the conversation: ${refusal}` : `${entry.note}; not shown here either`
        } else {
          try {
            const ref = await attachments.saveImage({
              data,
              mediaType,
              name: entry.displayPath === null
                ? `${stem}${extension}`
                : entry.displayPath.split(/[\\/]/).pop(),
            })
            entry.attachmentId = ref.attachmentId
            entry.width = ref.width
            entry.height = ref.height
          } catch (error) {
            if (error?.name === 'AbortError') throw error
            entry.note = `not shown in the conversation: ${error?.message ?? error}`
          }
        }
        saved.push(entry)
      }

      return { model, endpoint, revisedPrompt: revised, notice, images: saved }
    },
    presentCall(args) {
      const preview = args.prompt.length > 70 ? `${args.prompt.slice(0, 70)}…` : args.prompt
      return { card: 'generic', title: `Generate image: ${preview}` }
    },
  }))
}
