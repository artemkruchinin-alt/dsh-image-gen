/**
 * Retry policy for image generation, kept out of `index.js` so the transport
 * stays a single readable POST.
 *
 * The shared image gateway answers the way a busy print queue does now: within
 * two seconds it returns `502 {"error":{"message":"Image backend is unavailable
 * on VM101"}}`, or `503 {"error":{"message":"RTX 3090 has insufficient free
 * VRAM for an image model"}}`, and some endpoints hide the same condition inside
 * a `200` body. The operator says the card reports "busy" and loads the
 * requested model itself, so a later attempt can succeed where an immediate one
 * cannot. That makes retry a policy question — which failures are transient, how
 * long to wait, how much total wall-clock a model-facing tool may spend — and
 * not a transport detail.
 *
 * Two rules shape everything below, and both come from cost rather than taste:
 * - A request that already reached the backend may have consumed a generation
 *   slot, so anything ambiguous (a socket reset mid-POST, quota, auth, bad
 *   arguments) is **not** retried here. `retryable: false` means "the caller
 *   decides", not "the request was useless".
 * - Never hammer. `400 {"error":{"message":"Supported options are n=1 and
 *   response_format=b64_json"}}` is a contract mismatch: repeating it five times
 *   only burns the rate budget of a gateway that is already short on VRAM.
 *
 * Zero runtime dependencies; Node 20+.
 *
 * @module lib/retry
 */

/** Tunable knobs, exported so a caller can show or override one policy. */
export const DEFAULTS = {
  /** Total tries, including the first one; `1` disables retrying. */
  attempts: 1,
  /** First backoff step in ms; image backends page models in seconds. */
  baseMs: 5000,
  /** Ceiling for one step, so exponential growth cannot outlive the tool call. */
  maxMs: 60_000,
  /** Multiplier applied per attempt. */
  factor: 2,
  /** Whole-call budget in ms, or `null` for "no wall-clock cap". */
  deadlineMs: null,
  /** Time held back from the deadline so the last attempt can still finish. */
  reservedMs: 250,
  /** Ceiling for a server-supplied `Retry-After`, in ms. */
  retryAfterMaxMs: 300_000,
}

/** Statuses that mean "the request was fine, the moment was not". */
const RETRYABLE_STATUS_LABELS = new Map([
  [408, 'timed out on the gateway'],
  [409, 'conflicted with in-flight state'],
  [425, 'arrived too early'],
  [429, 'was rate limited'],
])

/**
 * Phrases that mean "come back once the GPU has caught up". Matched on word
 * boundaries so `oom` cannot be found inside `classroom`.
 */
const TRANSIENT_PHRASES = [
  'unavailable',
  'busy',
  'queued',
  'in the queue',
  'waiting',
  'loading',
  'load the model',
  'out of memory',
  'oom',
  'insufficient free vram',
  'no worker',
  'no available runtime',
  'temporarily',
  'try again',
  'retry later',
  'cold start',
  'warming up',
  'rate limit',
]

/**
 * Phrases that mean "no attempt will ever work". Checked before the transient
 * list and before the status, because a `429 insufficient_quota` or a `503
 * invalid api key` must stop the loop on the first try.
 */
const PERMANENT_PHRASES = [
  'invalid api key',
  'incorrect api key',
  'invalid_api_key',
  'invalid api_key',
  'not authorized',
  'unauthorized',
  'authentication',
  'forbidden',
  'permission',
  'insufficient quota',
  'insufficient_quota',
  'quota',
  'billing',
  'credit balance',
  'payment required',
  'exceeded your current quota',
  'invalid request',
  'invalid_request',
  'invalid parameter',
  'unknown parameter',
  'unsupported',
  'not supported',
  'supported options',
  'model not found',
  'model_not_found',
  'unknown model',
  'no such model',
  'content policy',
  'safety system',
]

/** Body characters worth scanning; anything longer is a stack trace, not a reason. */
const FAILURE_TEXT_CHARS = 800

/**
 * JSON keys whose string values describe the failure. Scanning only these is
 * deliberate: an OpenAI-compatible body echoes the prompt in `prompt` and
 * `revised_prompt`, so a request about "a busy street at dusk" would otherwise
 * read as a transient backend state on a successful `200`.
 */
const MESSAGE_KEYS = new Set([
  'message',
  'msg',
  'error',
  'error_message',
  'detail',
  'details',
  'reason',
  'code',
  'type',
  'status',
  'state',
  'hint',
])

/** Name of the response header a gateway uses to say when to come back. */
const RETRY_AFTER_HEADER = 'retry-after'

/**
 * Build one alternation regex for a phrase list, whitespace-tolerant.
 * @param phrases - lowercase phrases to look for.
 * @returns a case-insensitive regex with word boundaries.
 */
function phraseMatcher(phrases) {
  const body = phrases
    .map(phrase => phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'))
    .join('|')
  return new RegExp(`\\b(?:${body})\\b`, 'i')
}

const TRANSIENT_FAILURE = phraseMatcher(TRANSIENT_PHRASES)
const PERMANENT_FAILURE = phraseMatcher(PERMANENT_PHRASES)

/**
 * Whether a thrown value is cooperative cancellation rather than a failure.
 * `TimeoutError` comes from `AbortSignal.timeout`, which `index.js` already
 * treats as cancellation, so both names stay outside the retry policy.
 * @param error - whatever was thrown.
 * @returns true for aborts and caller-owned timeouts.
 */
function isAbortLike(error) {
  const name = error?.name
  return name === 'AbortError' || name === 'TimeoutError'
}

/**
 * Make an abort-shaped error for the default sleep, matching what `fetch` throws.
 * @param message - explanatory text kept off the retry path.
 * @returns an `Error` whose `name` is `AbortError`.
 */
function abortError(message = 'The operation was aborted.') {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

/**
 * Collect the strings that actually explain a failure out of a response body.
 * @param bodyText - the raw provider body.
 * @returns text to keyword-match, possibly empty.
 */
function failureText(bodyText) {
  const raw = String(bodyText ?? '').trim()
  if (raw === '') return ''
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    // Plain text and HTML error pages have no structure to abuse: match them as-is.
    return raw.slice(0, FAILURE_TEXT_CHARS)
  }
  const found = []
  const visit = (node, key, depth) => {
    if (node === null || node === undefined || depth > 4) return
    if (typeof node === 'string') {
      if (key !== undefined && MESSAGE_KEYS.has(key)) found.push(node)
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, key, depth + 1)
      return
    }
    if (typeof node === 'object') {
      for (const [child, value] of Object.entries(node)) visit(value, child, depth + 1)
    }
  }
  visit(parsed, undefined, 0)
  // A JSON body without a recognised message field is not keyword-scanned: the
  // prompt echo lives in the same document, and an unrecognised shape is a
  // protocol question for the caller, not a transient state.
  return found.length === 0 ? '' : found.join(' | ').slice(0, FAILURE_TEXT_CHARS)
}

/**
 * First phrase from a compiled matcher, normalised for a human-readable reason.
 * @param matcher - regex built by `phraseMatcher`.
 * @param text - text to scan.
 * @returns the matched phrase in lowercase, or null.
 */
function firstPhrase(matcher, text) {
  if (text === '') return null
  const match = matcher.exec(text)
  matcher.lastIndex = 0
  return match === null ? null : match[0].toLowerCase()
}

/**
 * Classify one failed attempt as worth repeating or not.
 *
 * Precedence, highest first: an abort (never retryable), a permanent phrase
 * (never retryable, even on `429`/`5xx`), a retryable status, then a transient
 * phrase on any other status. A `Retry-After` header only sharpens the reason: a
 * server can ask for a delay on a request that must not be repeated.
 *
 * @param failure - what the transport learned about the failed attempt.
 * @param failure.status - HTTP status, or 0 when none arrived.
 * @param failure.bodyText - the response body, JSON or text.
 * @param failure.headerValue - the `Retry-After` header value, if present.
 * @param failure.error - the thrown error, when there was one.
 * @returns `{ retryable, reason }` with `reason` a short human string.
 */
export function classifyFailure({ status = 0, bodyText = '', headerValue = null, error = null } = {}) {
  if (isAbortLike(error)) {
    return { retryable: false, reason: 'the caller aborted the request; there is nothing to retry' }
  }
  const code = Number.isFinite(status) ? Math.trunc(status) : 0
  const text = failureText(bodyText)
  const hint = headerValue === null || headerValue === undefined
    ? null
    : parseRetryAfter(String(headerValue), Date.now())

  const permanent = firstPhrase(PERMANENT_FAILURE, text)
  if (permanent !== null) {
    return {
      retryable: false,
      reason: `the gateway rejected the request itself (${permanent}); only a different request can succeed`,
    }
  }

  const transient = firstPhrase(TRANSIENT_FAILURE, text)
  const suffix = hint === null ? '' : `, the gateway asked to wait at least ${hint}ms`
  if (code >= 500 && code <= 599) {
    return {
      retryable: true,
      reason: `HTTP ${code} is a transient upstream failure${transient === null ? '' : ` (${transient})`}${suffix}`,
    }
  }
  const label = RETRYABLE_STATUS_LABELS.get(code)
  if (label !== undefined) {
    return {
      retryable: true,
      reason: `HTTP ${code} ${label}${transient === null ? '' : ` (${transient})`}${suffix}`,
    }
  }
  if (code >= 400 && code < 500) {
    return {
      retryable: false,
      reason: `HTTP ${code} is a client error; the request has to change, not repeat`,
    }
  }
  if (transient !== null) {
    return {
      retryable: true,
      reason: `HTTP ${code || 'no status'} reported a transient backend state (${transient})${suffix}`,
    }
  }
  if (code === 0) {
    return {
      retryable: false,
      reason: 'the connection failed before an HTTP status arrived, and the backend may already have started the generation',
    }
  }
  return { retryable: false, reason: `HTTP ${code} carries no transient signal` }
}

/**
 * Read a `Retry-After` header as a delay.
 *
 * Supports the two legal forms — delta-seconds and an HTTP-date — plus the two
 * illegal ones a real gateway sends: a negative delta, which clamps to 0, and an
 * absurd delta such as `3600`. The ceiling is `DEFAULTS.retryAfterMaxMs`
 * (300000ms by default), chosen against this plugin's 300s per-request budget: a
 * hint longer than the whole tool call means "answer in a later call", and
 * honouring it verbatim would park a model-facing tool for an hour.
 *
 * @param headerValue - the raw header, or null.
 * @param nowMs - clock used only for the HTTP-date form, in epoch ms.
 * @returns the delay in ms clamped to `[0, retryAfterMaxMs]`, or null when absent or unparseable.
 */
export function parseRetryAfter(headerValue, nowMs = Date.now()) {
  const raw = String(headerValue ?? '').trim()
  if (raw === '') return null
  const ceiling = DEFAULTS.retryAfterMaxMs

  if (/^-?\d+(?:\.\d+)?$/.test(raw)) {
    const seconds = Number(raw)
    if (!Number.isFinite(seconds)) return null
    return Math.min(ceiling, Math.max(0, Math.ceil(seconds * 1000)))
  }

  const stamp = Date.parse(raw)
  if (!Number.isFinite(stamp)) return null
  const clock = Number.isFinite(nowMs) ? nowMs : Date.now()
  return Math.min(ceiling, Math.max(0, stamp - clock))
}

/**
 * Default jitter: full jitter, a uniform draw in `[0, cappedDelay)`.
 *
 * Full jitter rather than equal jitter because many harnesses share this
 * gateway: correlated retry waves from synchronised callers are exactly what
 * turns one "insufficient free VRAM" into an outage. A caller that needs a
 * predictable sequence — a test, or a single-seat operator — injects
 * `jitter: (ms) => ms`.
 *
 * @param cappedDelay - the exponential delay after the `maxMs` cap.
 * @param index - zero-based position in the schedule.
 * @returns the jittered delay in ms.
 */
export function defaultJitter(cappedDelay, index = 0) {
  void index
  return Math.random() * Math.max(0, cappedDelay)
}

/**
 * The wait before each retry, as a plain array so a caller can log or assert it.
 *
 * @param attempts - total tries, including the first one.
 * @param options - the backoff knobs.
 * @param options.baseMs - first step in ms.
 * @param options.maxMs - ceiling for one step.
 * @param options.factor - multiplier per attempt.
 * @param options.jitter - `(cappedDelay, index) => delay`; inject for determinism.
 * @returns an array of `max(attempts - 1, 0)` delays in ms, each clamped to `[0, maxMs]`.
 */
export function backoffSchedule(attempts, {
  baseMs = DEFAULTS.baseMs,
  maxMs = DEFAULTS.maxMs,
  factor = DEFAULTS.factor,
  jitter = defaultJitter,
} = {}) {
  const total = Math.max(0, Math.trunc(Number(attempts)) || 0)
  const first = Math.max(0, Number(baseMs) || 0)
  const ceiling = Math.max(0, Number(maxMs) || 0)
  const step = Math.max(1, Number(factor) || 1)
  const source = typeof jitter === 'function' ? jitter : defaultJitter
  const delays = []
  for (let index = 0; index + 1 < total; index += 1) {
    // `factor ** index` is computed, not accumulated, so one bad factor cannot
    // poison the rest of the schedule.
    const capped = Math.min(ceiling, first * step ** index)
    const jittered = Number(source(capped, index))
    delays.push(Math.min(ceiling, Math.max(0, Math.floor(Number.isFinite(jittered) ? jittered : capped))))
  }
  return delays
}

/**
 * Default wait: `setTimeout`, cancellable, because a retry loop that ignores
 * `exec.signal` keeps a cancelled tool call alive for a whole backoff step.
 * @param ms - how long to wait.
 * @param signal - cooperative cancellation.
 * @returns a promise that resolves after `ms` or rejects with an abort error.
 */
async function defaultSleep(ms, signal) {
  const wait = Math.max(0, Math.floor(Number(ms) || 0))
  return await new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason instanceof Error ? signal.reason : abortError())
      return
    }
    let timer
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason instanceof Error ? signal.reason : abortError())
    }
    timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, wait)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/**
 * Build the classification input from a thrown error.
 *
 * The convention this plugin's transport follows: attach `status`, `bodyText`,
 * and `retryAfter` (or a `response` carrying them) to the error you throw.
 * Attaching data to the error keeps one failure path — a thrown exception — for
 * both "what happened" and "what should we do about it".
 *
 * @param error - the thrown value.
 * @returns the argument for `classifyFailure`.
 */
function failureOf(error) {
  const response = error?.response
  const header = error?.retryAfter ?? response?.headers?.get?.(RETRY_AFTER_HEADER) ?? null
  return {
    status: Number(error?.status ?? response?.status ?? 0) || 0,
    bodyText: typeof error?.bodyText === 'string'
      ? error.bodyText
      : typeof response?.bodyText === 'string' ? response.bodyText : '',
    headerValue: header === undefined ? null : header,
    error,
  }
}

/**
 * Coerce a classifier result, so a custom `classify` cannot break the loop.
 * @param classify - the injected classifier.
 * @param failure - argument for it.
 * @returns `{ retryable, reason }`.
 */
function verdictOf(classify, failure) {
  let verdict
  try {
    verdict = classify(failure)
  } catch {
    return { retryable: false, reason: 'the retry classifier itself failed; not retrying an unknown failure' }
  }
  if (verdict === null || typeof verdict !== 'object' || typeof verdict.retryable !== 'boolean') {
    return { retryable: false, reason: 'the retry classifier returned no verdict; not retrying an unknown failure' }
  }
  return { retryable: verdict.retryable, reason: typeof verdict.reason === 'string' ? verdict.reason : null }
}

/**
 * Append the attempt count to the losing error, in place.
 *
 * The error keeps its class and stack: a caller still catches `ImageGenError`
 * and the harness still maps its `code`. Only `message` grows, because "the
 * gateway 502'd" and "the gateway 502'd three times" are different answers for
 * the model, and a retry loop must not change what the caller catches.
 *
 * @param error - the error about to be rethrown.
 * @param attemptsMade - how many tries actually happened.
 * @param reason - the last classification reason, or null.
 * @returns the same error object.
 */
function annotate(error, attemptsMade, reason) {
  if (error === null || (typeof error !== 'object' && typeof error !== 'string')) return error
  const note = ` [gave up after ${attemptsMade} attempt${attemptsMade === 1 ? '' : 's'}${
    reason === null || reason === '' ? '' : `: ${reason}`}]`
  const message = typeof error.message === 'string' ? error.message : String(error)
  if (message.includes('[gave up after ')) return error
  try {
    error.message = `${message}${note}`
  } catch {
    // A frozen error stays as it is; the attempt count is a nicety, not a contract.
  }
  return error
}

/**
 * Run a task with a retry policy tuned for a shared GPU gateway.
 *
 * Waits `max(schedule[i], Retry-After)` between tries, clipped to the remaining deadline.
 * With `deadlineMs` set, the loop reserves `DEFAULTS.reservedMs` and stops
 * before a sleep that would leave no room for the next attempt — a tool call
 * that starts an attempt it cannot finish is worse than one that reports
 * "busy" early. Aborts rethrow immediately, from the task and from the sleep.
 *
 * @param task - `(context) => value | Promise<value>`; throws to signal failure.
 * @param context.attempt - the 1-based attempt number.
 * @param context.signal - the caller's cancellation signal, passed through.
 * @param options - the policy.
 * @param options.attempts - total tries, including the first one.
 * @param options.baseMs - first backoff step in ms.
 * @param options.maxMs - ceiling for one step.
 * @param options.factor - multiplier per attempt.
 * @param options.jitter - `(cappedDelay, index) => delay`.
 * @param options.sleep - `(ms, signal) => Promise`, injectable for tests.
 * @param options.classify - `(failure) => { retryable, reason }`.
 * @param options.signal - cooperative cancellation.
 * @param options.deadlineMs - whole-call budget in ms, or null for none.
 * @param options.onRetry - `(detail) => void`, called before each sleep.
 * @param options.now - `() => epoch ms`, injectable clock for tests.
 * @returns the task's value.
 * @throws the last error, annotated with the attempt count, or the abort as-is.
 */
export async function withRetry(task, {
  attempts = DEFAULTS.attempts,
  baseMs = DEFAULTS.baseMs,
  maxMs = DEFAULTS.maxMs,
  factor = DEFAULTS.factor,
  jitter = defaultJitter,
  sleep = defaultSleep,
  classify = classifyFailure,
  signal = undefined,
  deadlineMs = DEFAULTS.deadlineMs,
  onRetry = undefined,
  now = Date.now,
} = {}) {
  const total = Math.max(1, Math.trunc(Number(attempts)) || 1)
  const schedule = backoffSchedule(total, { baseMs, maxMs, factor, jitter })
  const budget = Number.isFinite(deadlineMs) && deadlineMs > 0 ? Number(deadlineMs) : null
  const reserve = Math.max(0, Number(DEFAULTS.reservedMs))
  const clock = typeof now === 'function' ? now : Date.now
  const startedAt = clock()
  let lastError = null
  let lastReason = null
  let attemptsMade = 0

  for (let attempt = 1; attempt <= total; attempt += 1) {
    signal?.throwIfAborted?.()
    attemptsMade = attempt
    try {
      return await task({ attempt, signal })
    } catch (error) {
      // Cancellation is not a failure: rethrow before any classification, so a
      // killed tool call never waits or tries again.
      if (isAbortLike(error)) throw error
      lastError = error

      const failure = failureOf(error)
      const verdict = verdictOf(classify, failure)
      lastReason = verdict.reason
      if (!verdict.retryable) {
        // Silence on the first try keeps a plain 400 as readable to the model as
        // the gateway wrote it; a note only matters once retrying was attempted.
        throw attemptsMade > 1 ? annotate(lastError, attemptsMade, lastReason) : lastError
      }

      if (attempt >= total) break

      const remaining = budget === null ? Infinity : budget - (clock() - startedAt)
      const usable = remaining === Infinity ? Infinity : remaining - reserve
      if (usable <= 0) break // The next attempt could not fit; report now instead of at timeout.

      const hint = failure.headerValue === null ? null : parseRetryAfter(String(failure.headerValue), clock())
      const planned = schedule[attempt - 1] ?? 0
      // A server hint is a floor, not a schedule. A gateway saying "retry in 5s"
      // measures its own queue, not your place in it: under load the queue drains
      // slower than that, and a wait shorter than the backoff step just spends an
      // attempt on the same refusal. Waiting the longer of the two costs nothing
      // that was not already going to be spent.
      const wanted = Math.max(planned, hint ?? 0)
      const delay = Math.max(0, Math.min(wanted, usable === Infinity ? Number.MAX_SAFE_INTEGER : usable))
      onRetry?.({ attempt, delayMs: delay, reason: lastReason, hintMs: hint })
      await sleep(delay, signal)
    }
  }

  throw annotate(lastError, attemptsMade, lastReason)
}
