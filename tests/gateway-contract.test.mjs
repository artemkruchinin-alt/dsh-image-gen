/**
 * Contract tests against two live HTTP endpoints at once.
 *
 * The unit tests elsewhere drive the client through scripted answers one call at
 * a time. These here are about the shapes that only appear when several vendors
 * are real and simultaneously reachable, which is exactly what the release had no
 * proof of: which endpoint a named profile actually reaches, whether a path-prefixed
 * vendor is addressable, and how a queue-full GPU answers when the card is shared.
 *
 * The refusals are not invented. They were recorded from a live gateway:
 *
 *   503 {"error":{"message":"The RTX 3090 image queue is full. Retry after the active requests finish."}}
 *       retry-after: 5
 *   400 {"error":{"message":"Unsupported upload field: mask","type":"gateway_error","code":400}}
 *
 * Both are reproduced over a socket here so a future change to backoff or to the
 * edit parts cannot quietly undo them. No test in this file waits in real time:
 * the retry policy takes an injected sleeper, so a five-try sequence costs nothing.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { editImages, generateImages } from '../lib/client.js'
import { resolveEndpoint, resolveProfile } from '../lib/endpoint.js'
import { startMockGateway, TINY_PNG } from './mock-gateway.mjs'

/** Recorded from the live gateway, verbatim, including the message wording. */
const QUEUE_FULL = '{"error":{"message":"The RTX 3090 image queue is full. Retry after the active requests finish."}}'
const MASK_REFUSED = '{"error":{"message":"Unsupported upload field: mask","type":"gateway_error","code":400}}'

/** Not a real key shape on purpose: the release gate forbids key-like literals. */
const GPU_KEY = 'gateway-gpu-token'
const CLOUD_KEY = 'gateway-cloud-token'

/**
 * A retry policy that keeps every knob at production values except waiting.
 * @param overrides - policy fields to change for one scenario.
 * @returns a `retry` option object with an inert sleeper.
 */
function timedPolicy(overrides = {}) {
  const waits = []
  return {
    waits,
    retry: {
      attempts: 5,
      baseMs: 8_000,
      maxMs: 90_000,
      factor: 2,
      jitter: ms => ms,
      sleep: async ms => { waits.push(ms) },
      ...overrides,
    },
  }
}

/** Start one gateway, run against it, close it. */
async function withGateway(behaviors, run) {
  const gateway = await startMockGateway({ behaviors })
  try {
    return await run(gateway)
  } finally {
    await gateway.close()
  }
}

/** Start two gateways, run against both, close both. */
async function withTwoGateways(first, second, run) {
  const a = await startMockGateway({ behaviors: first })
  const b = await startMockGateway({ behaviors: second })
  try {
    return await run(a, b)
  } finally {
    await Promise.all([a.close(), b.close()])
  }
}

test('a queue-full 503 is retried until the queue drains, on a real socket', async () => {
  await withGateway(index => (index < 3
    ? { status: 503, raw: QUEUE_FULL, headers: { 'retry-after': '5' } }
    : null), async gateway => {
    const policy = timedPolicy()
    const response = await generateImages({
      endpoint: `${gateway.baseUrl}/images/generations`,
      apiKey: GPU_KEY,
      body: { model: 'flux3-image-klein', prompt: 'a red apple', size: '1024x1024' },
      retry: policy.retry,
    })

    assert.equal(response.images.length, 1, 'the image that arrives after the queue drains is delivered')
    assert.equal(gateway.calls.length, 4, 'three refusals and the request that got through')
    assert.deepEqual(policy.waits, [8000, 16000, 32000],
      'the five second hint may not shorten a schedule that is already longer')
  })
})

test('a longer Retry-After raises the wait above the schedule', async () => {
  await withGateway(index => (index === 0
    ? { status: 503, raw: QUEUE_FULL, headers: { 'retry-after': '30' } }
    : null), async gateway => {
    const policy = timedPolicy({ baseMs: 100 })
    const response = await generateImages({
      endpoint: `${gateway.baseUrl}/images/generations`,
      apiKey: GPU_KEY,
      body: { model: 'flux3-image-klein', prompt: 'a red apple' },
      retry: policy.retry,
    })
    assert.equal(response.images.length, 1)
    assert.deepEqual(policy.waits, [30000], 'the server asked for at least 30s, so 100ms is not a wait')
  })
})

test('two named profiles reach two live endpoints with their own model and key', async () => {
  await withTwoGateways(null, null, async (gpu, cloud) => {
    const providers = [
      { name: 'gpu', baseUrl: gpu.baseUrl, model: 'flux3-image-klein', apiKeyRef: 'GPU_IMAGE_KEY' },
      { name: 'cloud', baseUrl: cloud.baseUrl, model: 'seedream', apiKeyRef: 'OPENAI_IMAGE_KEY' },
    ]
    const gpuProfile = resolveProfile({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-image-1' }, providers, 'gpu')
    const cloudProfile = resolveProfile({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-image-1' }, providers, 'cloud')
    assert.equal(gpuProfile.baseUrl, gpu.baseUrl)
    assert.equal(cloudProfile.baseUrl, cloud.baseUrl)
    assert.equal(cloudProfile.model, 'seedream', 'the flat default model does not leak into a profile')

    const policy = timedPolicy()
    for (const [profile, key] of [[gpuProfile, GPU_KEY], [cloudProfile, CLOUD_KEY]]) {
      const response = await generateImages({
        endpoint: resolveEndpoint(profile.baseUrl, 'generate'),
        apiKey: key,
        body: { model: profile.model, prompt: 'a red apple' },
        retry: policy.retry,
      })
      assert.equal(response.images.length, 1)
    }

    // Crossing wires between vendors is the failure this test exists to catch:
    // both servers must have seen exactly one request, with their own model.
    assert.equal(gpu.calls.length, 1)
    assert.equal(cloud.calls.length, 1)
    assert.equal(JSON.parse(gpu.calls[0].body).model, 'flux3-image-klein')
    assert.equal(JSON.parse(cloud.calls[0].body).model, 'seedream')
    assert.equal(gpu.calls[0].headers.authorization, `Bearer ${GPU_KEY}`)
    assert.equal(cloud.calls[0].headers.authorization, `Bearer ${CLOUD_KEY}`)
  })
})

test('a vendor behind a path prefix is addressable for both generate and edit', async () => {
  // Self-hosted gateways live under a prefix, like /image-api/v1. Profiles must
  // carry that prefix to both endpoints, not just to the one the plugin started with.
  await withGateway(null, async gateway => {
    const base = `${gateway.apiBase}/image-api/v1`
    const generated = await generateImages({
      endpoint: resolveEndpoint(base, 'generate'),
      apiKey: GPU_KEY,
      body: { model: 'flux3-image-klein', prompt: 'a red apple' },
      retry: timedPolicy().retry,
    })
    const edited = await editImages({
      endpoint: resolveEndpoint(base, 'edit'),
      apiKey: GPU_KEY,
      fields: { model: 'flux3-image-klein', prompt: 'replace the apple with a tomato' },
      image: { data: TINY_PNG, type: 'image/png', filename: 'source.png' },
      retry: timedPolicy().retry,
    })

    assert.equal(generated.images.length, 1)
    assert.equal(edited.images.length, 1)
    assert.equal(edited.maskDropped, false, 'this vendor is not asked for a mask')
    assert.equal(gateway.callsTo('/image-api/v1/images/generations').length, 1)
    assert.equal(gateway.callsTo('/image-api/v1/images/edits').length, 1)
  })
})

test('one vendor takes a mask and the other refuses it, and the caller is told', async () => {
  await withTwoGateways(
    index => (index === 0 ? { status: 400, raw: MASK_REFUSED } : null),
    null,
    async (strict, lenient) => {
      const policy = timedPolicy()
      const mask = { data: TINY_PNG, type: 'image/png', filename: 'mask.png' }

      const strictResult = await editImages({
        endpoint: `${strict.baseUrl}/images/edits`,
        apiKey: GPU_KEY,
        fields: { model: 'flux3-image-klein', prompt: 'replace the apple with a tomato' },
        image: { data: TINY_PNG, type: 'image/png', filename: 'source.png' },
        mask,
        retry: policy.retry,
      })
      const lenientResult = await editImages({
        endpoint: `${lenient.baseUrl}/images/edits`,
        apiKey: CLOUD_KEY,
        fields: { model: 'seedream', prompt: 'replace the apple with a tomato' },
        image: { data: TINY_PNG, type: 'image/png', filename: 'source.png' },
        mask,
        retry: timedPolicy().retry,
      })

      assert.equal(strictResult.maskDropped, true)
      assert.equal(strict.calls.length, 2, 'the retry is one request, not a loop')
      assert.ok(strict.calls[0].body.includes('name="mask"'))
      assert.ok(!strict.calls[1].body.includes('name="mask"'), 'the retry carries the source only')

      assert.equal(lenientResult.maskDropped, false)
      assert.equal(lenient.calls.length, 1, 'a vendor that takes the mask is not asked twice')
      assert.ok(lenient.calls[0].body.includes('name="mask"'), 'the mask still travels where it is welcome')
    },
  )
})
