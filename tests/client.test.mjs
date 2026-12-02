import assert from 'node:assert/strict'
import test from 'node:test'

import { editImages, generateImages, ProviderError, refusesMask, sendRequest } from '../lib/client.js'
import { startMockGateway, TINY_PNG } from './mock-gateway.mjs'

/** Retry knobs that keep the suite honest about policy without real waiting. */
const FAST_RETRY = { attempts: 3, baseMs: 1, maxMs: 2 }

/** Not a real key shape on purpose: the release gate forbids key-like literals. */
const TOKEN = 'gateway-test-token'

/**
 * Run one test against a fresh mock gateway.
 * @param behaviors - the scripted answers, see `startMockGateway`.
 * @param run - `(gateway) => assertion`, closed over the server afterwards.
 * @returns whatever the assertions produced.
 */
async function withGateway(behaviors, run) {
  const gateway = await startMockGateway({ behaviors })
  try {
    return await run(gateway)
  } finally {
    await gateway.close()
  }
}

test('generateImages returns decoded bytes from a b64_json reply', async () => {
  await withGateway(null, async gateway => {
    const result = await generateImages({
      endpoint: `${gateway.baseUrl}/images/generations`,
      apiKey: TOKEN,
      body: { model: 'flux3-image-klein', prompt: 'a red apple' },
      retry: FAST_RETRY,
    })
    assert.equal(result.images.length, 1)
    assert.deepEqual(Buffer.from(result.images[0].data), TINY_PNG)
    assert.equal(result.images[0].url, null)
    assert.equal(result.revised, null)

    const [call] = gateway.calls
    assert.equal(call.method, 'POST')
    assert.equal(call.url, '/v1/images/generations')
    assert.equal(call.headers.authorization, `Bearer ${TOKEN}`)
    assert.equal(call.headers['content-type'], 'application/json')
    assert.deepEqual(JSON.parse(call.body), { model: 'flux3-image-klein', prompt: 'a red apple' })
  })
})

test('generateImages downloads a url entry and keeps the provider URL', async () => {
  await withGateway({
    json: { data: [{ url: 'http://REPLACED/files/one.png', revised_prompt: 'a red apple, studio lit' }] },
  }, async gateway => {
    const result = await generateImages({
      endpoint: `${gateway.baseUrl}/images/generations`,
      apiKey: TOKEN,
      body: { model: 'm', prompt: 'p' },
      retry: FAST_RETRY,
      // The scripted body carries a placeholder host; rewrite it per call index.
      fetchImpl: (url, init) => globalThis.fetch(
        String(url).startsWith('http://REPLACED') ? String(url).replace('http://REPLACED', gateway.apiBase) : url,
        init,
      ),
    })
    assert.equal(result.images.length, 1)
    assert.deepEqual(Buffer.from(result.images[0].data), TINY_PNG)
    assert.equal(result.images[0].url, 'http://REPLACED/files/one.png')
    assert.equal(result.revised, 'a red apple, studio lit')
  })
})

test('a transient 503 while the model loads is retried and then succeeds', async () => {
  await withGateway(index => index === 0
    ? {
        status: 503,
        raw: '{"error":{"message":"RTX 3090 has insufficient free VRAM for an image model"}}',
      }
    : null, async gateway => {
    const notices = []
    const result = await generateImages({
      endpoint: `${gateway.baseUrl}/images/generations`,
      apiKey: TOKEN,
      body: { model: 'm', prompt: 'p' },
      retry: FAST_RETRY,
      onRetry: detail => notices.push(detail),
    })
    assert.equal(result.images.length, 1)
    assert.equal(gateway.calls.length, 2, 'one busy answer, one success')
    assert.equal(notices.length, 1)
    assert.match(notices[0].reason, /VRAM|vram|memory/i)
    assert.equal(notices[0].attempt, 1)
  })
})

test('a 400 about supported options is never retried', async () => {
  await withGateway({
    status: 400,
    raw: '{"error":{"message":"Supported options are n=1 and response_format=b64_json"}}',
  }, async gateway => {
    await assert.rejects(
      generateImages({
        endpoint: `${gateway.baseUrl}/images/generations`,
        apiKey: TOKEN,
        body: { model: 'm', prompt: 'p', n: 4 },
        retry: FAST_RETRY,
      }),
      error => error instanceof ProviderError
        && error.code === 'IMAGE_PROVIDER_ERROR'
        && error.message.includes('Supported options are n=1'),
    )
    assert.equal(gateway.calls.length, 1, 'the gateway cannot change its mind about n')
  })
})

test('a 429 honours Retry-After and keeps trying', async () => {
  await withGateway(index => index === 0
    ? { status: 429, raw: '{"error":{"message":"too many requests"}}', headers: { 'retry-after': '0' } }
    : null, async gateway => {
    const notices = []
    await generateImages({
      endpoint: `${gateway.baseUrl}/images/generations`,
      apiKey: TOKEN,
      body: { model: 'm', prompt: 'p' },
      retry: FAST_RETRY,
      onRetry: detail => notices.push(detail),
    })
    assert.equal(gateway.calls.length, 2)
    assert.equal(notices[0].delayMs, 0, 'the hint beats the schedule')
  })
})

test('exhausting attempts reports how many tries happened', async () => {
  await withGateway({ status: 502, raw: '{"error":{"message":"Image backend is unavailable on VM101"}}' },
    async gateway => {
      await assert.rejects(
        generateImages({
          endpoint: `${gateway.baseUrl}/images/generations`,
          apiKey: TOKEN,
          body: { model: 'm', prompt: 'p' },
          retry: { attempts: 2, baseMs: 1, maxMs: 2 },
        }),
        error => error instanceof ProviderError
          && error.message.includes('gave up after 2 attempts')
          && !error.message.includes(TOKEN),
      )
      assert.equal(gateway.calls.length, 2)
    })
})

test('a 200 with no images is reported once, not hammered', async () => {
  await withGateway({ json: { data: [] } }, async gateway => {
    await assert.rejects(
      generateImages({
        endpoint: `${gateway.baseUrl}/images/generations`,
        apiKey: TOKEN,
        body: { model: 'm', prompt: 'p' },
        retry: FAST_RETRY,
      }),
      error => error instanceof ProviderError && error.code === 'IMAGE_PROVIDER_EMPTY',
    )
    assert.equal(gateway.calls.length, 1, 'an empty answer is a contract mismatch, not a busy card')
  })
})

test('a 200 with a non-JSON body is a protocol failure, retried once at most', async () => {
  await withGateway({ status: 200, raw: '<html>proxy page</html>', contentType: 'text/html' }, async gateway => {
    await assert.rejects(
      generateImages({
        endpoint: `${gateway.baseUrl}/images/generations`,
        apiKey: TOKEN,
        body: { model: 'm', prompt: 'p' },
        retry: FAST_RETRY,
      }),
      error => error instanceof ProviderError
        && error.code === 'IMAGE_PROVIDER_PROTOCOL'
        && error.message.includes('proxy page'),
    )
    assert.equal(gateway.calls.length, 1)
  })
})

test('editImages sends multipart fields plus image and mask parts', async () => {
  await withGateway(null, async gateway => {
    const result = await editImages({
      endpoint: `${gateway.baseUrl}/images/edits`,
      apiKey: TOKEN,
      fields: { model: 'flux3-image-klein', prompt: 'remove the apple', size: '' },
      image: { data: TINY_PNG, type: 'image/png', filename: 'source.png' },
      mask: { data: TINY_PNG, type: 'image/png', filename: 'mask.png' },
      retry: FAST_RETRY,
    })
    assert.equal(result.images.length, 1)

    const [call] = gateway.calls
    assert.equal(call.url, '/v1/images/edits')
    assert.match(String(call.headers['content-type']), /^multipart\/form-data; boundary=/)
    assert.doesNotMatch(String(call.headers['content-type'] || ''), /application\/json/)
    assert.ok(call.body.includes('name="model"'), 'model travels as a form field')
    assert.ok(call.body.includes('remove the apple'))
    assert.ok(call.body.includes('name="image"'), 'the source image is a part')
    assert.ok(call.body.includes('filename="source.png"'))
    assert.ok(call.body.includes('name="mask"'), 'the mask is a part too')
    assert.ok(call.byteLength > TINY_PNG.byteLength * 2, 'both images are really in the body')
    // An empty field is dropped rather than sent as an empty string.
    assert.ok(!call.body.includes('name="size"'), 'blank fields are omitted')
  })
})

test('editImages drops the mask and retries once when the endpoint refuses it', async () => {
  await withGateway(index => (index === 0
    ? { status: 400, raw: '{"error":{"message":"Unsupported upload field: mask","code":400}}' }
    : null), async gateway => {
    const result = await editImages({
      endpoint: `${gateway.baseUrl}/images/edits`,
      apiKey: TOKEN,
      fields: { model: 'flux3-image-klein', prompt: 'replace the apple with a tomato' },
      image: { data: TINY_PNG, type: 'image/png', filename: 'source.png' },
      mask: { data: TINY_PNG, type: 'image/png', filename: 'mask.png' },
      retry: FAST_RETRY,
    })
    assert.equal(result.images.length, 1)
    assert.equal(result.maskDropped, true, 'the caller is told the masked area was not honoured')
    assert.equal(gateway.calls.length, 2)
    assert.ok(gateway.calls[0].body.includes('name="mask"'), 'the first try carries the mask')
    assert.ok(!gateway.calls[1].body.includes('name="mask"'), 'the retry sends the source only')
    assert.ok(gateway.calls[1].body.includes('filename="source.png"'), 'the source still travels')
  })
})

test('editImages does not retry a refusal that is not about the mask', async () => {
  await withGateway({ status: 400, raw: '{"error":{"message":"prompt is too long"}}' }, async gateway => {
    await assert.rejects(
      editImages({
        endpoint: `${gateway.baseUrl}/images/edits`,
        apiKey: TOKEN,
        fields: { model: 'flux3-image-klein', prompt: 'too long' },
        image: { data: TINY_PNG, type: 'image/png', filename: 'source.png' },
        mask: { data: TINY_PNG, type: 'image/png', filename: 'mask.png' },
        retry: FAST_RETRY,
      }),
      error => error instanceof ProviderError && error.code === 'IMAGE_PROVIDER_ERROR',
    )
    assert.equal(gateway.calls.length, 1, 'a 400 about the prompt is the caller mistake, not the endpoint')
  })
})

test('refusesMask answers only for a 400 that names the mask', () => {
  assert.equal(refusesMask({ status: 400, bodyText: 'Unsupported upload field: mask' }), true)
  assert.equal(refusesMask({ status: 400, bodyText: 'size must be 1024x1024' }), false)
  assert.equal(refusesMask({ status: 503, bodyText: 'the mask worker is busy' }), false)
  assert.equal(refusesMask(undefined), false)
})

test('editImages refuses to run without source bytes', async () => {
  await assert.rejects(
    editImages({ endpoint: 'http://127.0.0.1:1/v1/images/edits', apiKey: TOKEN, fields: {} }),
    error => error instanceof ProviderError && error.code === 'IMAGE_SOURCE_MISSING',
  )
})

test('the caller signal cancels an in-flight request', async () => {
  await withGateway({ delayMs: 5_000 }, async gateway => {
    const controller = new AbortController()
    const pending = sendRequest({
      endpoint: `${gateway.baseUrl}/images/generations`,
      apiKey: TOKEN,
      body: { model: 'm', prompt: 'p' },
      signal: controller.signal,
      timeoutMs: 30_000,
      retry: FAST_RETRY,
    })
    // Cancel only once the request is genuinely in flight, otherwise the test
    // measures its own race instead of the cancellation path.
    for (let waited = 0; gateway.calls.length === 0 && waited < 2_000; waited += 10) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.ok(gateway.calls.length >= 1, 'the request reached the gateway')
    controller.abort()
    await assert.rejects(pending, error => error?.name === 'AbortError' || error?.name === 'TimeoutError')
    assert.equal(gateway.calls.length, 1, 'a cancelled call is not retried')
  })
})

test('a per-call deadline aborts a slow gateway instead of hanging', async () => {
  await withGateway({ delayMs: 5_000 }, async gateway => {
    await assert.rejects(
      sendRequest({
        endpoint: `${gateway.baseUrl}/images/generations`,
        apiKey: TOKEN,
        body: { model: 'm', prompt: 'p' },
        timeoutMs: 150,
        retry: { attempts: 1, baseMs: 1, maxMs: 2 },
      }),
      error => error?.name === 'AbortError' || error?.name === 'TimeoutError',
    )
    assert.ok(gateway.calls.length >= 1)
  })
})
