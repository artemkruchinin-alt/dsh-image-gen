/**
 * Behaviour tests for the retry policy, driven entirely by injected `sleep` and
 * `now` so the whole suite runs without a single millisecond of real waiting.
 *
 * The provider bodies are the real ones from the shared gateway, quoted verbatim:
 * the point of this policy is those exact strings, not a paraphrase of them.
 *
 * @module tests/retry
 */

import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULTS,
  backoffSchedule,
  classifyFailure,
  defaultJitter,
  parseRetryAfter,
  withRetry,
} from '../lib/retry.js'

/** The gateway's VM went away. */
const BODY_UNAVAILABLE = '{"error":{"message":"Image backend is unavailable on VM101"}}'

/** The GPU is out of memory for image models. */
const BODY_VRAM = '{"error":{"message":"RTX 3090 has insufficient free VRAM for an image model"}}'

/** A contract mismatch: repeating it can never help. */
const BODY_BAD_ARGS = '{"error":{"message":"Supported options are n=1 and response_format=b64_json"}}'

/**
 * Build an error the way the transport will: message for humans, fields for the policy.
 * @param status - the HTTP status to report.
 * @param bodyText - the provider body.
 * @param retryAfter - optional `Retry-After` value.
 * @returns a thrown-ready error.
 */
function providerError(status, bodyText, retryAfter = undefined) {
  const error = new Error(`the image provider replied ${status}: ${bodyText}`)
  error.name = 'ImageGenError'
  error.status = status
  error.bodyText = bodyText
  if (retryAfter !== undefined) error.retryAfter = retryAfter
  return error
}

/**
 * An abort-shaped error, as `fetch` and `AbortSignal.timeout` throw them.
 * @returns an `Error` named `AbortError`.
 */
function abortError() {
  const error = new Error('The operation was aborted.')
  error.name = 'AbortError'
  return error
}

/** Identity jitter: makes every schedule in these tests predictable. */
const noJitter = delay => delay

describe('classifyFailure', () => {
  test('treats the real 502 unavailable body as retryable', () => {
    const verdict = classifyFailure({ status: 502, bodyText: BODY_UNAVAILABLE })
    assert.equal(verdict.retryable, true)
    assert.match(verdict.reason, /502/)
    assert.match(verdict.reason, /unavailable/)
  })

  test('treats the real 503 insufficient-VRAM body as retryable', () => {
    const verdict = classifyFailure({ status: 503, bodyText: BODY_VRAM })
    assert.equal(verdict.retryable, true)
    assert.match(verdict.reason, /503/)
    assert.match(verdict.reason, /insufficient free vram/)
  })

  test('does not retry the real n=1 / response_format 400', () => {
    const verdict = classifyFailure({ status: 400, bodyText: BODY_BAD_ARGS })
    assert.equal(verdict.retryable, false)
    assert.match(verdict.reason, /supported options/i)
  })

  test('does not retry auth and quota failures', () => {
    const cases = [
      [401, '{"error":{"message":"Incorrect API key provided"}}'],
      [402, '{"error":{"message":"Your credit balance has been exhausted","type":"insufficient_quota"}}'],
      [403, '{"error":{"message":"You do not have permission to use this model"}}'],
    ]
    for (const [status, bodyText] of cases) {
      const verdict = classifyFailure({ status, bodyText })
      assert.equal(verdict.retryable, false, `${status} must not be retried`)
      assert.equal(typeof verdict.reason, 'string')
    }
  })

  test('retries 429 and 500', () => {
    const limited = classifyFailure({ status: 429, bodyText: '{"error":{"message":"Too many open requests; try again shortly"}}' })
    assert.equal(limited.retryable, true)
    assert.match(limited.reason, /rate limited/)
    const broken = classifyFailure({ status: 500, bodyText: 'Internal Server Error' })
    assert.equal(broken.retryable, true)
    assert.match(broken.reason, /500/)
  })

  test('retries the other moment-was-wrong statuses', () => {
    for (const status of [408, 409, 425]) {
      assert.equal(classifyFailure({ status }).retryable, true, `${status} is retryable`)
    }
  })

  test('reads a transient state out of a 200 body', () => {
    const verdict = classifyFailure({ status: 200, bodyText: '{"error":{"message":"worker is busy, retry later"}}' })
    assert.equal(verdict.retryable, true)
    assert.match(verdict.reason, /busy/)
  })

  test('ignores the prompt echo in a successful body', () => {
    // "busy" and "loading" appear in the revised prompt, not in a failure state.
    const body = '{"data":[{"b64_json":"AAAA"}],"revised_prompt":"a busy street at dusk, loading a tram","prompt":"a busy street"}'
    const verdict = classifyFailure({ status: 200, bodyText: body })
    assert.equal(verdict.retryable, false)
  })

  test('a permanent phrase wins over a retryable status', () => {
    const verdict = classifyFailure({
      status: 429,
      bodyText: '{"error":{"message":"You exceeded your current quota, check your plan and billing details","type":"insufficient_quota"}}',
    })
    assert.equal(verdict.retryable, false)
  })

  test('never classifies an abort as retryable', () => {
    const aborted = classifyFailure({ status: 503, bodyText: BODY_VRAM, error: abortError() })
    assert.equal(aborted.retryable, false)
    assert.match(aborted.reason, /abort/i)
    const timeout = new Error('timed out')
    timeout.name = 'TimeoutError'
    assert.equal(classifyFailure({ status: 502, error: timeout }).retryable, false)
  })

  test('leaves a transport failure without a status to the caller', () => {
    const verdict = classifyFailure({ status: 0, error: new Error('socket hang up') })
    assert.equal(verdict.retryable, false)
    assert.match(verdict.reason, /before an HTTP status/)
  })

  test('mentions a Retry-After hint in the reason', () => {
    const verdict = classifyFailure({ status: 503, bodyText: BODY_VRAM, headerValue: '12' })
    assert.equal(verdict.retryable, true)
    assert.match(verdict.reason, /12000ms/)
  })
})

describe('parseRetryAfter', () => {
  const nowMs = Date.UTC(2026, 11, 2, 12, 0, 0)

  test('reads delta-seconds', () => {
    assert.equal(parseRetryAfter('120', nowMs), 120_000)
    assert.equal(parseRetryAfter('0', nowMs), 0)
    assert.equal(parseRetryAfter('  7 ', nowMs), 7000)
  })

  test('reads an HTTP-date in the future', () => {
    assert.equal(parseRetryAfter(new Date(nowMs + 15_000).toUTCString(), nowMs), 15_000)
  })

  test('clamps an HTTP-date in the past to zero', () => {
    assert.equal(parseRetryAfter(new Date(nowMs - 4000).toUTCString(), nowMs), 0)
  })

  test('clamps a negative delta to zero', () => {
    assert.equal(parseRetryAfter('-5', nowMs), 0)
  })

  test('clamps an absurd hint to the documented ceiling', () => {
    assert.equal(parseRetryAfter('99999', nowMs), DEFAULTS.retryAfterMaxMs)
    assert.equal(DEFAULTS.retryAfterMaxMs, 300_000)
  })

  test('returns null for garbage and for a missing header', () => {
    assert.equal(parseRetryAfter('soon-ish', nowMs), null)
    assert.equal(parseRetryAfter('', nowMs), null)
    assert.equal(parseRetryAfter(null, nowMs), null)
    assert.equal(parseRetryAfter(undefined, nowMs), null)
    assert.equal(parseRetryAfter('NaN', nowMs), null)
  })
})

describe('backoffSchedule', () => {
  test('has one entry per retry', () => {
    assert.deepEqual(backoffSchedule(1, { baseMs: 100, maxMs: 1000 }), [])
    assert.deepEqual(backoffSchedule(0, { baseMs: 100, maxMs: 1000 }), [])
    assert.deepEqual(backoffSchedule(-3, { baseMs: 100, maxMs: 1000 }), [])
    assert.equal(backoffSchedule(5, { baseMs: 10, maxMs: 1000, jitter: noJitter }).length, 4)
  })

  test('grows monotonically under a deterministic jitter', () => {
    const delays = backoffSchedule(5, { baseMs: 100, maxMs: 100_000, factor: 2, jitter: noJitter })
    assert.deepEqual(delays, [100, 200, 400, 800])
    for (let index = 1; index < delays.length; index += 1) {
      assert.ok(delays[index] >= delays[index - 1], 'never shrinks')
    }
  })

  test('is capped by maxMs', () => {
    const delays = backoffSchedule(6, { baseMs: 1000, maxMs: 2500, factor: 2, jitter: noJitter })
    assert.deepEqual(delays, [1000, 2000, 2500, 2500, 2500])
    assert.ok(delays.every(delay => delay <= 2500))
  })

  test('is deterministic under an injected jitter', () => {
    const jitter = delay => Math.floor(delay * 0.75)
    const first = backoffSchedule(4, { baseMs: 1000, maxMs: 100_000, factor: 2, jitter })
    const second = backoffSchedule(4, { baseMs: 1000, maxMs: 100_000, factor: 2, jitter })
    assert.deepEqual(first, [750, 1500, 3000])
    assert.deepEqual(first, second)
  })

  test('default full jitter stays inside the capped delay', () => {
    const delays = backoffSchedule(9, { baseMs: 1000, maxMs: 4000 })
    assert.equal(delays.length, 8)
    assert.ok(delays.every(delay => delay >= 0 && delay <= 4000))
    assert.equal(defaultJitter(0), 0)
  })
})

describe('withRetry', () => {
  test('succeeds on the third attempt with the expected sleeps', async () => {
    let clock = 0
    const sleeps = []
    const seen = []
    const controller = new AbortController()
    const value = await withRetry(async ({ attempt, signal }) => {
      seen.push(attempt)
      assert.equal(signal, controller.signal)
      const body = attempt === 1 ? BODY_UNAVAILABLE : BODY_VRAM
      if (attempt < 3) throw providerError(attempt === 1 ? 502 : 503, body)
      return { images: 1 }
    }, {
      attempts: 4,
      baseMs: 500,
      maxMs: 5000,
      factor: 2,
      jitter: noJitter,
      signal: controller.signal,
      sleep: async ms => { sleeps.push(ms); clock += ms },
      now: () => clock,
    })
    assert.deepEqual(value, { images: 1 })
    assert.deepEqual(seen, [1, 2, 3])
    assert.deepEqual(sleeps, [500, 1000])
  })

  test('gives up after the attempts and rethrows the last error, annotated', async () => {
    let clock = 0
    const sleeps = []
    const errors = [
      providerError(503, BODY_VRAM),
      providerError(502, BODY_UNAVAILABLE),
      providerError(503, BODY_VRAM),
    ]
    let call = 0
    await assert.rejects(
      () => withRetry(async () => {
        call += 1
        throw errors[call - 1]
      }, {
        attempts: 3,
        baseMs: 1000,
        maxMs: 8000,
        jitter: noJitter,
        sleep: async ms => { sleeps.push(ms); clock += ms },
        now: () => clock,
      }),
      error => {
        assert.equal(error, errors[2]) // the LAST error, same instance, not a wrapper
        assert.equal(error.name, 'ImageGenError')
        assert.match(error.message, /^the image provider replied 503/)
        assert.match(error.message, /gave up after 3 attempts/)
        return true
      },
    )
    assert.equal(call, 3)
    assert.deepEqual(sleeps, [1000, 2000])
  })

  test('leaves a first-attempt permanent failure untouched', async () => {
    const error = providerError(400, BODY_BAD_ARGS)
    let calls = 0
    await assert.rejects(
      () => withRetry(async () => { calls += 1; throw error }, { attempts: 5, sleep: async () => {} }),
      caught => {
        assert.equal(caught, error)
        assert.equal(caught.message.includes('gave up after'), false)
        return true
      },
    )
    assert.equal(calls, 1)
  })

  test('annotates when a permanent failure arrives after a retry', async () => {
    let clock = 0
    let calls = 0
    const permanent = providerError(400, BODY_BAD_ARGS)
    await assert.rejects(
      () => withRetry(async () => {
        calls += 1
        if (calls === 1) throw providerError(502, BODY_UNAVAILABLE)
        throw permanent
      }, {
        attempts: 5,
        baseMs: 400,
        jitter: noJitter,
        sleep: async ms => { clock += ms },
        now: () => clock,
      }),
      error => {
        assert.equal(error, permanent)
        assert.match(error.message, /gave up after 2 attempts/)
        return true
      },
    )
    assert.equal(calls, 2)
  })

  test('rethrows an abort raised mid-sleep and never calls the task again', async () => {
    let calls = 0
    await assert.rejects(
      () => withRetry(async () => { calls += 1; throw providerError(502, BODY_UNAVAILABLE) }, {
        attempts: 4,
        baseMs: 1000,
        jitter: noJitter,
        sleep: async () => { throw abortError() },
      }),
      error => {
        assert.equal(error.name, 'AbortError')
        return true
      },
    )
    assert.equal(calls, 1)
  })

  test('rethrows an abort raised by the task itself', async () => {
    let calls = 0
    const sleeps = []
    await assert.rejects(
      () => withRetry(async () => { calls += 1; throw abortError() }, {
        attempts: 4,
        sleep: async ms => { sleeps.push(ms) },
      }),
      error => {
        assert.equal(error.name, 'AbortError')
        return true
      },
    )
    assert.equal(calls, 1)
    assert.deepEqual(sleeps, [])
  })

  test('does not start the first attempt on an already-aborted signal', async () => {
    const controller = new AbortController()
    controller.abort()
    let calls = 0
    await assert.rejects(
      () => withRetry(async () => { calls += 1; return 'no' }, {
        attempts: 3,
        signal: controller.signal,
        sleep: async () => {},
      }),
      error => {
        assert.equal(error.name, 'AbortError')
        return true
      },
    )
    assert.equal(calls, 0)
  })

  test('the default sleep is cancellable without a real wait', async () => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 5)
    let calls = 0
    await assert.rejects(
      () => withRetry(async () => { calls += 1; throw providerError(502, BODY_UNAVAILABLE) }, {
        attempts: 5,
        baseMs: 30_000,
        jitter: noJitter,
        signal: controller.signal,
      }),
      error => {
        assert.equal(error.name, 'AbortError')
        return true
      },
    )
    assert.equal(calls, 1)
  })

  test('honours Retry-After over the schedule', async () => {
    let clock = 0
    const sleeps = []
    let calls = 0
    const value = await withRetry(async () => {
      calls += 1
      if (calls === 1) throw providerError(503, BODY_VRAM, '3')
      if (calls === 2) throw providerError(429, '{"error":{"message":"Too many open requests"}}', '1.5')
      return 'done'
    }, {
      attempts: 5,
      baseMs: 500,
      jitter: noJitter,
      sleep: async ms => { sleeps.push(ms); clock += ms },
      now: () => clock,
    })
    assert.equal(value, 'done')
    assert.deepEqual(sleeps, [3000, 1500])
  })

  test('a hint shorter than the step does not cut the backoff short', async () => {
    let clock = 0
    const sleeps = []
    let calls = 0
    const value = await withRetry(async () => {
      calls += 1
      if (calls <= 2) throw providerError(503, BODY_VRAM, '5')
      return 'done'
    }, {
      attempts: 5,
      baseMs: 8000,
      maxMs: 90000,
      jitter: noJitter,
      sleep: async ms => { sleeps.push(ms); clock += ms },
      now: () => clock,
    })
    assert.equal(value, 'done')
    // The gateway asked for 5s; the queue really needs longer, and the schedule
    // already says 8s then 16s, so the hint must not buy a shorter wait.
    assert.deepEqual(sleeps, [8000, 16000])
  })

  test('honours an HTTP-date Retry-After against the injected clock', async () => {
    let clock = 0
    const sleeps = []
    let calls = 0
    await withRetry(async () => {
      calls += 1
      if (calls === 1) throw providerError(503, BODY_VRAM, new Date(2000).toUTCString())
      return 'done'
    }, {
      attempts: 3,
      baseMs: 500,
      jitter: noJitter,
      sleep: async ms => { sleeps.push(ms); clock += ms },
      now: () => clock,
    })
    assert.deepEqual(sleeps, [2000])
  })

  test('a deadline shortens the sleep and stops a doomed attempt', async () => {
    let clock = 0
    const sleeps = []
    let calls = 0
    await assert.rejects(
      () => withRetry(async () => { calls += 1; throw providerError(503, BODY_VRAM) }, {
        attempts: 6,
        baseMs: 5000,
        maxMs: 60_000,
        jitter: noJitter,
        deadlineMs: 1000,
        sleep: async ms => { sleeps.push(ms); clock += ms },
        now: () => clock,
      }),
      error => {
        assert.match(error.message, /gave up after 2 attempts/)
        return true
      },
    )
    // 1000ms budget minus the reserved head room, then no room left for a third try.
    assert.deepEqual(sleeps, [1000 - DEFAULTS.reservedMs])
    assert.equal(calls, 2)
  })

  test('does not sleep at all once the deadline is spent', async () => {
    let clock = 0
    const sleeps = []
    let calls = 0
    await assert.rejects(
      () => withRetry(async () => {
        calls += 1
        clock = 900 // the attempt itself burned the budget
        throw providerError(502, BODY_UNAVAILABLE)
      }, {
        attempts: 5,
        baseMs: 50,
        jitter: noJitter,
        deadlineMs: 1000,
        sleep: async ms => { sleeps.push(ms); clock += ms },
        now: () => clock,
      }),
      error => {
        assert.match(error.message, /gave up after 1 attempt\b/)
        return true
      },
    )
    assert.deepEqual(sleeps, [])
    assert.equal(calls, 1)
  })

  test('reports every retry through onRetry before sleeping', async () => {
    let clock = 0
    const order = []
    let calls = 0
    await assert.rejects(
      () => withRetry(async () => {
        calls += 1
        if (calls === 3) throw providerError(400, BODY_BAD_ARGS)
        throw providerError(calls === 1 ? 502 : 503, calls === 1 ? BODY_UNAVAILABLE : BODY_VRAM)
      }, {
        attempts: 9,
        baseMs: 100,
        maxMs: 1000,
        jitter: noJitter,
        onRetry: detail => { order.push(['onRetry', detail]) },
        sleep: async ms => { order.push(['sleep', ms]); clock += ms },
        now: () => clock,
      }),
      () => true,
    )
    assert.deepEqual(order.map(entry => entry[0]), ['onRetry', 'sleep', 'onRetry', 'sleep'])
    assert.equal(order[0][1].attempt, 1)
    assert.equal(order[0][1].delayMs, 100)
    assert.match(order[0][1].reason, /unavailable/)
    assert.deepEqual(order[1], ['sleep', 100])
    assert.equal(order[2][1].attempt, 2)
    assert.equal(order[2][1].delayMs, 200)
    assert.match(order[2][1].reason, /insufficient free vram/)
    assert.deepEqual(order[3], ['sleep', 200])
  })

  test('attempts 1 is the documented no-retry default', async () => {
    let calls = 0
    const error = providerError(502, BODY_UNAVAILABLE)
    await assert.rejects(
      () => withRetry(async () => { calls += 1; throw error }, { sleep: async () => { throw new Error('must not sleep') } }),
      caught => {
        assert.equal(caught, error)
        return true
      },
    )
    assert.equal(calls, 1)
  })

  test('a throwing classifier stops the loop instead of looping blindly', async () => {
    let calls = 0
    await assert.rejects(
      () => withRetry(async () => { calls += 1; throw providerError(502, BODY_UNAVAILABLE) }, {
        attempts: 4,
        classify: () => { throw new Error('classifier exploded') },
        sleep: async () => {},
      }),
      () => true,
    )
    assert.equal(calls, 1)
  })

  test('passes the signal through to the injected sleep', async () => {
    const controller = new AbortController()
    let calls = 0
    const seen = []
    await withRetry(async () => { calls += 1; if (calls === 1) throw providerError(502, BODY_UNAVAILABLE); return 'ok' }, {
      attempts: 3,
      baseMs: 10,
      jitter: noJitter,
      signal: controller.signal,
      sleep: async (ms, signal) => { seen.push({ ms, signal }) },
    })
    assert.equal(seen.length, 1)
    assert.equal(seen[0].signal, controller.signal)
    assert.equal(seen[0].ms, 10)
  })
})
