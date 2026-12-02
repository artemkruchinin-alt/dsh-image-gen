/**
 * A scriptable stand-in for an image gateway, used only by the test suite.
 *
 * Real providers are the awkward part of this plugin — a 503 while the GPU loads,
 * a 400 that rejects `n>1`, a body that echoes the prompt — so those behaviours are
 * reproduced here instead of being tested against somebody's hardware.
 *
 * @module tests/mock-gateway
 */

import { createServer } from 'node:http'

/** A 1x1 transparent PNG, the smallest payload a provider can honestly return. */
export const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
)

/** One scripted answer for one request. */
const DEFAULT_BEHAVIOR = {
  status: 200,
  json: { data: [{ b64_json: TINY_PNG.toString('base64') }] },
  headers: {},
  delayMs: 0,
  raw: null,
  contentType: 'application/json',
}

/**
 * Start a mock gateway on a free loopback port.
 * @param options - setup knobs.
 * @param options.behaviors - a function of the 0-based call index returning a behavior
 * object (`{ status, json, raw, headers, delayMs, contentType }`), or an array consumed
 * in order with the last entry repeating.
 * @returns `{ baseUrl, apiBase, calls, callsTo, reset, close }`.
 */
export async function startMockGateway({ behaviors = null } = {}) {
  /** @type {{method: string, url: string, headers: Record<string, string|string[]>, body: string}[]} */
  const calls = []

  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      calls.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: body.toString('latin1'),
        byteLength: body.byteLength,
      })
      const index = calls.length - 1
      const scripted = typeof behaviors === 'function'
        ? behaviors(index)
        : Array.isArray(behaviors)
          ? behaviors[Math.min(index, behaviors.length - 1)]
          : behaviors
      const behavior = { ...DEFAULT_BEHAVIOR, ...(scripted ?? {}) }

      const finish = () => {
        if ((req.url ?? '').endsWith('/files/one.png')) {
          res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(TINY_PNG.byteLength) })
          res.end(TINY_PNG)
          return
        }
        const payload = behavior.raw !== null
          ? Buffer.from(behavior.raw, 'utf8')
          : Buffer.from(JSON.stringify(behavior.json), 'utf8')
        res.writeHead(behavior.status, {
          'content-type': behavior.contentType,
          'content-length': String(payload.byteLength),
          ...behavior.headers,
        })
        res.end(payload)
      }

      if (behavior.delayMs > 0) setTimeout(finish, behavior.delayMs)
      else finish()
    })
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const apiBase = `http://127.0.0.1:${typeof address === 'object' && address !== null ? address.port : 0}`

  return {
    apiBase,
    baseUrl: `${apiBase}/v1`,
    calls,
    /** Requests that hit one path, e.g. `/v1/images/generations`. */
    callsTo: path => calls.filter(call => call.url === path),
    reset: () => {
      calls.length = 0
    },
    close: () => new Promise(resolve => server.close(resolve)),
  }
}
