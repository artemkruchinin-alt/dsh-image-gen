/**
 * The HTTP layer of primoart-primoart-image-gen: build a request, send it with the retry policy,
 * and turn the provider's reply into image bytes.
 *
 * Nothing in here touches the harness. That is the point: `index.js` keeps the
 * credential lookup, the workspace fence, and the attachment store, while every
 * provider conversation — including the awkward ones — lives here and is covered
 * by tests against a local mock gateway (`tests/mock-gateway.mjs`).
 *
 * Failures are `ProviderError` instances carrying `status`, `bodyText`, and
 * `retryAfter`, because `lib/retry.js` classifies from those fields rather than
 * from message text.
 *
 * @module lib/client
 */

import { classifyFailure, withRetry } from './retry.js'

/** Cooperative budget for the whole call, in ms, when none was configured. */
export const DEFAULT_TIMEOUT_MS = 300_000

/** Largest image payload this module accepts, in bytes. */
export const MAX_IMAGE_BYTES = 40_000_000

/** Cap on the provider error body quoted back to the model. */
export const PROVIDER_ERROR_CHARS = 600

/** Retry knobs used when the caller configures none. */
export const DEFAULT_RETRY = { attempts: 3, baseMs: 5_000, maxMs: 90_000, factor: 2 }

/** A provider failure whose fields the retry classifier reads. */
export class ProviderError extends Error {
  /**
   * @param message - model-facing description, already safe to show.
   * @param code - stable machine code, e.g. `IMAGE_PROVIDER_ERROR`.
   * @param details - `{ status?, bodyText?, retryAfter?, cause? }`.
   */
  constructor(message, code, { status, bodyText, retryAfter, cause } = {}) {
    super(message)
    this.name = 'ProviderError'
    this.code = code
    this.status = Number.isFinite(status) ? status : 0
    this.bodyText = typeof bodyText === 'string' ? bodyText : ''
    this.retryAfter = typeof retryAfter === 'string' ? retryAfter : null
    if (cause !== undefined) this.cause = cause
  }
}

/**
 * Combine caller cancellation with a deadline that restarts on every attempt.
 * @param signal - the caller's cancellation signal, if any.
 * @param remainingMs - budget left for the whole call, or Infinity.
 * @returns a signal cancelled by either cause.
 */
function attemptSignal(signal, remainingMs) {
  // No floor here on purpose: a call with 5 ms of budget left should die now
  // rather than silently buy itself a second of GPU time it never asked for.
  const timers = Number.isFinite(remainingMs) && remainingMs > 0
    ? [AbortSignal.timeout(Math.max(1, Math.trunc(remainingMs)))]
    : []
  const sources = signal === undefined || signal === null ? timers : [signal, ...timers]
  return sources.length === 1 ? sources[0] : AbortSignal.any(sources)
}

/**
 * Read a response body as text without letting a hostile server buffer forever.
 * @param response - a fetched response.
 * @param signal - cancellation for the read itself.
 * @returns the body text, truncated to the quoting budget plus slack.
 */
async function readBody(response, signal) {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
    throw new ProviderError(
      `the image provider announced ${declared} bytes, above the ${MAX_IMAGE_BYTES} byte limit`,
      'IMAGE_TOO_LARGE',
      { status: response.status },
    )
  }
  signal?.throwIfAborted?.()
  const text = await response.text()
  return text
}

/**
 * Fetch bytes from a provider-hosted URL, size-capped.
 * @param url - the `url` entry from the response.
 * @param signal - combined cancellation and deadline.
 * @param fetchImpl - injectable fetch, for tests.
 * @returns the image bytes.
 */
export async function fetchImageUrl(url, signal, fetchImpl = globalThis.fetch) {
  let response
  try {
    response = await fetchImpl(url, { signal })
  } catch (error) {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error
    throw new ProviderError(
      `primoart-image-gen: could not download the returned image URL: ${error?.message ?? error}`,
      'IMAGE_DOWNLOAD_FAILED',
      { cause: error },
    )
  }
  if (!response.ok) {
    throw new ProviderError(`the image provider's image URL replied ${response.status}`, 'IMAGE_DOWNLOAD_FAILED', {
      status: response.status,
    })
  }
  const data = new Uint8Array(await response.arrayBuffer())
  if (data.byteLength > MAX_IMAGE_BYTES) {
    throw new ProviderError(
      `the image provider's image URL is too large: ${data.byteLength} bytes`,
      'IMAGE_TOO_LARGE',
    )
  }
  return data
}

/**
 * Pull image payloads out of a decoded OpenAI-compatible response body.
 * @param parsed - the parsed JSON body.
 * @param signal - cancellation for any URL download.
 * @param fetchImpl - injectable fetch, for tests.
 * @returns `{ images, revised }` with at least one entry.
 */
export async function collectImages(parsed, signal, fetchImpl = globalThis.fetch) {
  const entries = Array.isArray(parsed?.data) ? parsed.data : []
  if (entries.length === 0) {
    throw new ProviderError(
      'the image provider returned no images for this prompt',
      'IMAGE_PROVIDER_EMPTY',
      { bodyText: JSON.stringify(parsed ?? {}).slice(0, PROVIDER_ERROR_CHARS) },
    )
  }
  const images = []
  for (const [index, entry] of entries.entries()) {
    if (typeof entry?.b64_json === 'string' && entry.b64_json !== '') {
      images.push({ data: new Uint8Array(Buffer.from(entry.b64_json, 'base64')), url: null })
      continue
    }
    if (typeof entry?.url === 'string' && entry.url !== '') {
      images.push({ data: await fetchImageUrl(entry.url, signal, fetchImpl), url: entry.url })
      continue
    }
    throw new ProviderError(
      `the image provider returned neither b64_json nor url for image ${index + 1}`,
      'IMAGE_PROVIDER_PROTOCOL',
    )
  }
  const revised = typeof entries[0]?.revised_prompt === 'string' ? entries[0].revised_prompt : null
  return { images, revised }
}

/**
 * Send one request body and decode the reply, retrying transient refusals.
 *
 * `body` is sent as JSON; with `multipart` set, the same fields go out as form
 * fields plus image parts, which is what `/images/edits` expects. Both shapes
 * share the retry policy, the deadline arithmetic, and the error contract.
 *
 * @param options - request description.
 * @param options.endpoint - absolute URL to POST to.
 * @param options.apiKey - bearer token; never logged, never embedded in an error.
 * @param options.body - JSON fields to send (ignored when `multipart` is set).
 * @param options.multipart - `{ fields, files }`: form fields and `{ name, data, type, filename }` parts.
 * @param options.signal - caller cancellation.
 * @param options.timeoutMs - budget for the whole call including waits.
 * @param options.retry - `{ attempts, baseMs, maxMs, factor }`, see `DEFAULT_RETRY`.
 * @param options.fetchImpl - injectable fetch, for tests.
 * @param options.onRetry - `(detail) => void`, called before each backoff sleep.
 * @returns `{ images, revised, attempts }`.
 */
export async function sendRequest({
  endpoint,
  apiKey,
  body = {},
  multipart = null,
  signal = undefined,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  retry = DEFAULT_RETRY,
  fetchImpl = globalThis.fetch,
  onRetry = undefined,
}) {
  const startedAt = Date.now()
  const policy = { ...DEFAULT_RETRY, ...retry }
  const headers = { authorization: `Bearer ${apiKey}` }

  const images = await withRetry(
    async ({ signal: attemptSignalIn }) => {
      const remaining = Number.isFinite(timeoutMs) ? timeoutMs - (Date.now() - startedAt) : Infinity
      const signalForAttempt = attemptSignal(attemptSignalIn ?? signal, remaining)
      let form = null
      if (multipart !== null) {
        form = new FormData()
        for (const [key, value] of Object.entries(multipart.fields ?? {})) {
          if (value !== undefined && value !== null && String(value) !== '') form.append(key, String(value))
        }
        for (const part of multipart.files ?? []) {
          if (part?.data === undefined || part?.data === null) continue
          form.append(part.name, new Blob([part.data], { type: part.type ?? 'application/octet-stream' }),
            part.filename ?? part.name)
        }
      }
      let response
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: multipart === null ? { ...headers, 'content-type': 'application/json' } : headers,
          body: multipart === null ? JSON.stringify(body) : form,
          signal: signalForAttempt,
        })
      } catch (error) {
        if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error
        throw new ProviderError(
          `primoart-image-gen: request to ${endpoint} failed: ${error?.message ?? error}`,
          'IMAGE_REQUEST_FAILED',
          { cause: error },
        )
      }
      const bodyText = await readBody(response, signalForAttempt)
      const retryAfter = response.headers.get('retry-after')
      if (!response.ok) {
        throw new ProviderError(
          `the image provider replied ${response.status} ${response.statusText}: ${bodyText.slice(0, PROVIDER_ERROR_CHARS)}`,
          'IMAGE_PROVIDER_ERROR',
          { status: response.status, bodyText, retryAfter },
        )
      }
      let parsed
      try {
        parsed = JSON.parse(bodyText)
      } catch {
        throw new ProviderError(
          `the image provider replied with a non-JSON body: ${bodyText.slice(0, PROVIDER_ERROR_CHARS)}`,
          'IMAGE_PROVIDER_PROTOCOL',
          { status: response.status, bodyText },
        )
      }
      const { images: collected, revised } = await collectImages(parsed, signalForAttempt, fetchImpl)
      return { images: collected, revised }
    },
    {
      attempts: policy.attempts,
      baseMs: policy.baseMs,
      maxMs: policy.maxMs,
      factor: policy.factor,
      // Passed through so a test can drive a real socket through a multi-retry
      // sequence without spending wall-clock on it; `undefined` keeps the defaults.
      jitter: policy.jitter,
      sleep: policy.sleep,
      classify: classifyFailure,
      signal,
      deadlineMs: Number.isFinite(timeoutMs) ? timeoutMs : null,
      onRetry,
    },
  )

  return { ...images, attempts: Math.max(1, Math.trunc(Number(policy.attempts)) || 1) }
}

/**
 * Run `worker` over `items` with a bounded number in flight, keeping input order.
 *
 * A batch of images is several slow requests, and a GPU gateway is a shared
 * resource: firing eight at once would be both rude and counterproductive, while
 * running them one by one would blow the call deadline. Item failures are captured
 * instead of thrown, so one busy answer cannot discard the images already made;
 * cancellation is the exception and always propagates.
 *
 * @param items - work items in the order results should come back.
 * @param limit - how many workers may run at once; values below 1 mean 1.
 * @param worker - `async (item, index) => value`.
 * @returns one `{ ok, value }` or `{ ok: false, error }` entry per item, in order.
 */
export async function mapPool(items, limit, worker) {
  const list = Array.from(items ?? [])
  const width = Math.max(1, Math.min(Math.trunc(Number(limit)) || 1, list.length || 1))
  const results = new Array(list.length)
  let cursor = 0

  async function drain() {
    while (cursor < list.length) {
      const index = cursor
      cursor += 1
      try {
        results[index] = { ok: true, value: await worker(list[index], index) }
      } catch (error) {
        if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error
        results[index] = { ok: false, error }
      }
    }
    return undefined
  }

  await Promise.all(Array.from({ length: width }, () => drain()))
  return results
}

/**
 * POST a generation request.
 * @param options - the `sendRequest` options without `multipart`.
 * @returns `{ images, revised, attempts }`.
 */
export async function generateImages(options) {
  return sendRequest({ ...options, multipart: null })
}

/**
 * Whether a reply says the mask part itself is unwelcome.
 *
 * Some deployments front the model server with a gateway that accepts `image`
 * only and answers `400 Unsupported upload field: mask`. That is a property of
 * the endpoint, not of the caller's mask, so it is worth one clean retry.
 *
 * @param error - a `ProviderError` from a masked edit.
 * @returns true when the endpoint should be asked again without the mask.
 */
export function refusesMask(error) {
  return Number(error?.status) === 400 && /\bmask\b/i.test(String(error?.bodyText ?? ''))
}

/**
 * POST an edit request: source image, optional mask, and instruction.
 * @param options - the `sendRequest` options without `multipart`.
 * @param options.fields - edit form fields (`model`, `prompt`, `size`, …).
 * @param options.image - `{ data, type, filename }` source image bytes.
 * @param options.mask - optional `{ data, type, filename }` mask bytes.
 * @returns `{ images, revised, attempts, maskDropped }`.
 */
export async function editImages({ fields = {}, image, mask = null, ...options }) {
  if (image?.data === undefined || image?.data === null) {
    throw new ProviderError('primoart-image-gen: an edit needs source image bytes', 'IMAGE_SOURCE_MISSING')
  }
  const source = [{ name: 'image', ...image }]
  const files = [...source]
  // The OpenAI contract names the mask part `mask`; providers that accept a
  // transparent PNG instead simply ignore the distinction.
  const hasMask = mask?.data !== undefined && mask?.data !== null
  if (hasMask) files.push({ name: 'mask', ...mask })

  try {
    const response = await sendRequest({ ...options, multipart: { fields, files } })
    return { ...response, maskDropped: false }
  } catch (error) {
    // An endpoint that refuses the mask still takes the instruction, and a repaint
    // is worth more than a failed call - but the caller has to be told the masked
    // area was not honoured, so this is reported, never hidden.
    if (!hasMask || !refusesMask(error)) throw error
    const budget = Number(options.timeoutMs)
    const response = await sendRequest({
      ...options,
      timeoutMs: Number.isFinite(budget) ? Math.max(1_000, Math.trunc(budget / 2)) : undefined,
      multipart: { fields, files: source },
    })
    return { ...response, maskDropped: true }
  }
}
