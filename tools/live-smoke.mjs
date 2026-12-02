/**
 * Live smoke runner: drives the plugin's own provider path and reports what the
 * gateway actually did, without the DSH app.
 *
 * `lib/` holds the whole provider conversation, so this proves endpoint
 * resolution, the work plan, one-image-per-request batching, backoff, and PNG
 * metadata against real hardware or the mock gateway, from a plain Node process.
 * It composes the same calls `index.js` composes. What it cannot prove is
 * publication into the attachment store: that service exists only inside a
 * running profile, so the report ends by saying so.
 *
 * The key is never read from a file, a prompt, or the command line. Point at an
 * environment variable with `--key-from-env` (default `IMAGE_API_KEY`); the value
 * is never echoed. `--mock` needs no key at all.
 *
 *   node tools/live-smoke.mjs --mock
 *   node tools/live-smoke.mjs --base-url https://gpu.lan/v1 --model flux.1-schnell --n 2
 *   node tools/live-smoke.mjs --base-url https://gpu.lan/v1 --models a-turbo,b-klein
 *
 * Exits non-zero when a planned image did not arrive, so it can gate a release.
 *
 * @module tools/live-smoke
 */

import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'

import { resolveEndpoint, resolveModelsUrl } from '../lib/endpoint.js'
import { generateImages, mapPool, MAX_IMAGE_BYTES } from '../lib/client.js'
import { PLAN_DEFAULTS, planWork, summarizePlan } from '../lib/batch.js'
import { embedTextChunks, readTextChunks } from '../lib/png.js'
import { attachmentBlock } from '../lib/attachment.js'

const TOOL_VERSION = 'dsh-image-gen/live-smoke'
const DEFAULT_PROMPT = 'a red apple on a white table, single product photo, soft window light'

/** Parse the flat flag list; no dependency, so the tool runs anywhere. */
function readArgs(argv) {
  const options = {
    baseUrl: '',
    models: [],
    n: 1,
    size: '1024x1024',
    prompt: DEFAULT_PROMPT,
    responseFormat: 'auto',
    keyFromEnv: 'IMAGE_API_KEY',
    outDir: '.smoke',
    concurrency: 2,
    attempts: 5,
    baseMs: 8_000,
    timeoutMs: 300_000,
    listOnly: false,
    mock: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = () => {
      const next = argv[index + 1]
      if (next === undefined || next.startsWith('--')) throw new Error(`${flag} needs a value`)
      index += 1
      return next
    }
    switch (flag) {
      case '--mock': options.mock = true; break
      case '--list': options.listOnly = true; break
      case '--base-url': options.baseUrl = value(); break
      case '--model': options.models = [value()]; break
      case '--models': options.models = value().split(',').map(entry => entry.trim()).filter(Boolean); break
      case '--n': options.n = Number(value()); break
      case '--size': options.size = value(); break
      case '--prompt': options.prompt = value(); break
      case '--response-format': options.responseFormat = value(); break
      case '--key-from-env': options.keyFromEnv = value(); break
      case '--out': options.outDir = value(); break
      case '--concurrency': options.concurrency = Number(value()); break
      case '--attempts': options.attempts = Number(value()); break
      case '--timeout-ms': options.timeoutMs = Number(value()); break
      default: throw new Error(`unknown flag ${flag}`)
    }
  }
  return options
}

/**
 * What the attachment store re-derives from the bytes it keeps.
 *
 * `collectImages` hands out plain `Uint8Array`s, not `Buffer`s, so the view is
 * widened here rather than trusting methods that only exist on `Buffer`.
 *
 * @param data - image bytes as they landed in the workspace.
 * @returns media type, length, intrinsic size, and the id the store would use.
 */
function inspect(data) {
  const bytes = Buffer.isBuffer(data)
    ? data
    : Buffer.from(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength)
  let mediaType = 'application/octet-stream'
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') mediaType = 'image/jpeg'
  else if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') mediaType = 'image/png'
  else if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') mediaType = 'image/webp'
  else if (bytes.subarray(0, 6).toString('ascii').startsWith('GIF8')) mediaType = 'image/gif'
  const png = mediaType === 'image/png' && bytes.byteLength > 33
  return {
    mediaType,
    bytes: bytes.byteLength,
    width: png ? bytes.readUInt32BE(16) : 0,
    height: png ? bytes.readUInt32BE(20) : 0,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

/** Mirror of the plugin's request body for one job. */
function requestFields(options, prompt, model) {
  const body = { model, prompt, n: 1 }
  if (options.size !== '') body.size = options.size
  if (options.responseFormat !== 'auto' && options.responseFormat !== '') {
    body.response_format = options.responseFormat
  }
  return body
}

async function main() {
  const options = readArgs(process.argv.slice(2))
  const report = []
  const say = line => {
    report.push(line)
    console.log(line)
  }

  let gateway = null
  let baseUrl = options.baseUrl
  let apiKey = process.env[options.keyFromEnv] ?? ''
  if (options.mock) {
    const { startMockGateway, TINY_PNG } = await import('../tests/mock-gateway.mjs')
    gateway = await startMockGateway({
      behaviors: () => ({ status: 200, json: { data: [{ b64_json: TINY_PNG.toString('base64') }] } }),
    })
    baseUrl = gateway.baseUrl
    if (apiKey === '') apiKey = 'mock-key'
    say(`mock gateway at ${baseUrl} (payload is the 1x1 PNG the suite ships)`)
  }
  if (baseUrl === '') throw new Error('pass --base-url, or --mock')
  if (apiKey === '') throw new Error(`no key: export ${options.keyFromEnv}, or point --key-from-env at the name you use`)

  if (options.models.length === 0 || options.listOnly) {
    const response = await fetch(resolveModelsUrl(baseUrl), { headers: { authorization: `Bearer ${apiKey}` } })
    const text = await response.text()
    if (!response.ok) throw new Error(`GET ${resolveModelsUrl(baseUrl)} replied ${response.status}: ${text.slice(0, 200)}`)
    say(`models: ${(JSON.parse(text).data ?? []).map(entry => entry.id).join(', ')}`)
    if (options.listOnly) return
    throw new Error('no --model given; above is what the endpoint serves')
  }

  const outDir = path.resolve(options.outDir)
  await mkdir(outDir, { recursive: true })
  const endpoint = resolveEndpoint(baseUrl, 'generate')
  const plan = planWork({ model: '', models: options.models, n: options.n, maxImages: options.models.length * options.n })
  say(`POST ${endpoint}`)
  say(`plan: ${summarizePlan(plan)}${plan.truncated === null ? '' : ` (${plan.truncated})`}`)

  const retries = []
  const startedAt = Date.now()
  const outcomes = await mapPool(plan.jobs, options.concurrency, async job => {
    const response = await generateImages({
      endpoint,
      apiKey,
      body: requestFields(options, options.prompt, job.model),
      timeoutMs: options.timeoutMs,
      retry: { attempts: options.attempts, baseMs: options.baseMs, maxMs: 90_000, factor: 2 },
      onRetry: detail => retries.push(`${job.label}: attempt ${detail.attempt} slept ${Math.round(detail.delayMs / 1000)}s (${detail.reason})`),
    })
    return { job, response, seconds: null }
  })

  const images = []
  const failures = []
  for (const [index, outcome] of outcomes.entries()) {
    const job = plan.jobs[index]
    if (!outcome.ok) {
      failures.push(`${job.label}: ${outcome.error?.message ?? outcome.error}`)
      continue
    }
    const raw = outcome.value.response.images[0]?.data
    if (raw === undefined) {
      failures.push(`${job.label}: the provider replied without image bytes`)
      continue
    }
    const facts = inspect(raw)
    if (facts.mediaType === 'application/octet-stream') {
      failures.push(`${job.label}: unrecognised image signature (${raw.subarray(0, 8).toString('hex')})`)
      continue
    }
    if (raw.byteLength > MAX_IMAGE_BYTES) {
      failures.push(`${job.label}: ${facts.bytes} bytes exceeds the ${MAX_IMAGE_BYTES} byte cap`)
      continue
    }
    // Same entries and keywords the tool writes, so a run here says something
    // about the metadata a user will actually find in a generated file.
    const entries = [
      { keyword: 'Prompt', value: options.prompt.slice(0, 900) },
      { keyword: 'Model', value: job.model.slice(0, 200) },
      { keyword: 'Tool', value: TOOL_VERSION },
      { keyword: 'Label', value: job.label.slice(0, 200) },
      { keyword: 'Requested Size', value: options.size.slice(0, 40) },
    ]
    const embedded = embedTextChunks(raw, entries)
    // Model ids travel in paths here, and a namespaced id carries a separator.
    const stem = job.model.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+/, '') || 'model'
    const file = path.join(outDir, `${stem}-slot${job.slot}.png`)
    await writeFile(file, embedded)
    const readBack = new Map(readTextChunks(embedded).map(entry => [entry.keyword, entry.value]))
    // This is the field set the harness re-verifies against the stored object on
    // every later turn, so the published block must equal it exactly.
    const block = attachmentBlock({ attachmentId: `sha256:${facts.sha256}`, ...facts }, path.basename(file))
    const honest = block.mediaType === facts.mediaType && block.bytes === facts.bytes
      && block.width === facts.width && block.height === facts.height
    const metadata = entries.every(entry => readBack.get(entry.keyword) === entry.value)
    images.push({
      label: job.label,
      file,
      facts,
      tries: outcome.value.response.attempts ?? 1,
      note: honest && metadata ? 'block honest, metadata readable' : `block honest=${honest}, metadata=${metadata}`,
    })
  }

  for (const image of images) {
    say(`${image.label}: ${image.facts.mediaType} ${image.facts.bytes}b ${image.facts.width}x${image.facts.height}`
      + `  attempts<=${image.tries}  sha256:${image.facts.sha256.slice(0, 12)}  ${image.note}`)
    say(`  saved ${path.relative(process.cwd(), image.file)}`)
  }
  for (const line of failures) say(`FAILED ${line}`)
  for (const line of retries) say(`RETRY ${line}`)
  say(`delivered ${images.length}/${plan.jobs.length} in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
  if (images.length > 0) say('note: publication into the attachment store needs the app; make one image in a conversation too')

  await writeFile(path.join(outDir, 'smoke-report.txt'), report.join('\n'))
  if (images.length !== plan.jobs.length) process.exitCode = 1
  if (gateway !== null) await gateway.close()
}

main().catch(error => {
  console.error(`live-smoke: ${error?.message ?? error}`)
  process.exitCode = 1
})
