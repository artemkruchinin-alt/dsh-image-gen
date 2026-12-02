import assert from 'node:assert/strict'
import test from 'node:test'

import { OPERATION_PATHS, profileNames, resolveEndpoint, resolveModelsUrl, resolveProfile } from '../lib/endpoint.js'

test('resolveEndpoint builds the generations URL from every configured shape', () => {
  const cases = [
    ['https://api.openai.com/v1', 'https://api.openai.com/v1/images/generations'],
    ['https://api.openai.com/v1/', 'https://api.openai.com/v1/images/generations'],
    ['http://gpu.lan:8000', 'http://gpu.lan:8000/v1/images/generations'],
    ['http://gpu.lan:4000/image-api/v1', 'http://gpu.lan:4000/image-api/v1/images/generations'],
    ['http://10.0.0.5:4000/image-api/v1/', 'http://10.0.0.5:4000/image-api/v1/images/generations'],
    // A full endpoint is used verbatim instead of appending a second path.
    ['http://gpu.lan:8000/v1/images/generations', 'http://gpu.lan:8000/v1/images/generations'],
    ['https://api.example.test/v2', 'https://api.example.test/v2/images/generations'],
  ]
  for (const [input, expected] of cases) {
    assert.equal(resolveEndpoint(input, 'generate'), expected, input)
  }
})

test('resolveEndpoint rewrites the same root for edits', () => {
  assert.equal(resolveEndpoint('https://api.openai.com/v1', 'edit'), 'https://api.openai.com/v1/images/edits')
  assert.equal(
    resolveEndpoint('http://gpu.lan:4000/image-api/v1', 'edit'),
    'http://gpu.lan:4000/image-api/v1/images/edits',
  )
  assert.equal(
    resolveEndpoint('http://gpu.lan:8000/v1/images/generations', 'edit'),
    'http://gpu.lan:8000/v1/images/edits',
  )
})

test('resolveEndpoint rejects nonsense', () => {
  assert.throws(() => resolveEndpoint('', 'generate'), RangeError)
  assert.throws(() => resolveEndpoint('   ', 'generate'), RangeError)
  assert.throws(() => resolveEndpoint('https://api.openai.com/v1', 'upscale'), RangeError)
})

test('resolveModelsUrl strips the image path and keeps the API root', () => {
  assert.equal(resolveModelsUrl('https://api.openai.com/v1'), 'https://api.openai.com/v1/models')
  assert.equal(resolveModelsUrl('http://gpu.lan:4000/image-api/v1'), 'http://gpu.lan:4000/image-api/v1/models')
  assert.equal(
    resolveModelsUrl('http://gpu.lan:4000/image-api/v1/images/generations'),
    'http://gpu.lan:4000/image-api/v1/models',
  )
  assert.equal(resolveModelsUrl(''), '')
})

test('profileNames lists configured names and skips unnamed entries', () => {
  assert.deepEqual(profileNames(undefined), [])
  assert.deepEqual(profileNames([]), [])
  assert.deepEqual(
    profileNames([{ name: ' local ' }, { baseUrl: 'x' }, { name: 'openai' }, null]),
    ['local', 'openai'],
  )
})

test('resolveProfile falls back to flat config when no profiles exist', () => {
  const config = {
    baseUrl: 'http://gpu.lan:4000/image-api/v1',
    model: 'flux3-image-klein',
    apiKeyRef: 'IMAGE_API_KEY',
    responseFormat: 'auto',
    defaultSize: '1024x1024',
    outputDir: 'generated',
  }
  assert.deepEqual(resolveProfile(config, [], ''), { name: '', ...config })
  assert.throws(() => resolveProfile(config, [], 'gpu'), /no provider profiles/)
})

test('resolveProfile merges a named profile over the defaults', () => {
  const config = {
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-image-1',
    apiKeyRef: 'IMAGE_API_KEY',
    responseFormat: 'auto',
    defaultSize: '1024x1024',
    outputDir: 'generated',
  }
  const providers = [
    { name: 'gpu', baseUrl: 'http://gpu.lan:4000/image-api/v1', model: 'qwen-image-2.1-turbo' },
    { name: 'cloud', apiKeyRef: 'CLOUD_IMAGE_KEY', defaultSize: '' },
  ]
  const gpu = resolveProfile(config, providers, 'gpu')
  assert.equal(gpu.name, 'gpu')
  assert.equal(gpu.baseUrl, 'http://gpu.lan:4000/image-api/v1')
  assert.equal(gpu.model, 'qwen-image-2.1-turbo')
  // Fields the profile does not mention keep the flat defaults.
  assert.equal(gpu.apiKeyRef, 'IMAGE_API_KEY')
  assert.equal(gpu.outputDir, 'generated')

  const cloud = resolveProfile(config, providers, 'cloud')
  assert.equal(cloud.baseUrl, 'https://api.openai.com/v1')
  assert.equal(cloud.apiKeyRef, 'CLOUD_IMAGE_KEY')
  // An explicitly blank value means "omit", so it overrides rather than being ignored.
  assert.equal(cloud.defaultSize, '')

  // Without a name the first profile wins, so a multi-provider setup still works.
  assert.equal(resolveProfile(config, providers, '').name, 'gpu')
})

test('resolveProfile reports a typo with the available names', () => {
  const providers = [{ name: 'gpu' }, { name: 'cloud' }]
  assert.throws(
    () => resolveProfile({ baseUrl: 'x' }, providers, 'gpux'),
    error => error instanceof RangeError
      && error.message.includes('gpux')
      && error.message.includes('gpu, cloud'),
  )
})

test('the exported path table matches what resolveEndpoint appends', () => {
  assert.equal(OPERATION_PATHS.generate, '/images/generations')
  assert.equal(OPERATION_PATHS.edit, '/images/edits')
  assert.ok(resolveEndpoint('http://h/v1', 'generate').endsWith(OPERATION_PATHS.generate))
})
