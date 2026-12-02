/**
 * Tests for the publication contract in lib/attachment.js.
 *
 * The regression these guard is expensive: a published image block whose
 * `mediaType`/`bytes` described the pre-normalization bytes made the harness
 * fail its replay-time integrity check, and because the bad reference was
 * already in the transcript, every later turn of that Session died with
 * ATTACHMENT_CORRUPT before the model ran. The store's reference is therefore
 * copied verbatim, and a half-filled one throws at generation time.
 *
 * @module tests/attachment
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { attachmentBlock, normalizationHint } from '../lib/attachment.js'

/** The bytes we handed the store: a 1.4 MB PNG. */
const SUBMITTED = { mediaType: 'image/png', fileBytes: 1424703 }

/** What the store actually kept: the same picture, re-normalized to JPEG. */
const STORED_REF = {
  attachmentId: 'sha256:d3c8bcf1389228ab249ebd3cbc586b5114d43a87dfa88c8f3695090a2099376b',
  mediaType: 'image/jpeg',
  bytes: 134773,
  width: 1024,
  height: 1024,
}

test('the block carries the store\'s fields, not the ones we submitted', () => {
  const block = attachmentBlock(STORED_REF, null)
  assert.equal(block.attachmentId, STORED_REF.attachmentId)
  assert.equal(block.mediaType, 'image/jpeg')
  assert.equal(block.bytes, 134773)
  assert.equal(block.width, 1024)
  assert.equal(block.height, 1024)
  // The trap: these two are exactly what the old code wrote from the submit side.
  assert.notEqual(block.mediaType, SUBMITTED.mediaType)
  assert.notEqual(block.bytes, SUBMITTED.fileBytes)
})

test('a display name is attached, and nothing else is invented', () => {
  const named = attachmentBlock(STORED_REF, 'v11-smoke-apple.png')
  assert.equal(named.name, 'v11-smoke-apple.png')
  assert.deepEqual(Object.keys(named).sort(), ['attachmentId', 'bytes', 'height', 'mediaType', 'name', 'width'])
  assert.equal('name' in attachmentBlock(STORED_REF, null), false)
  assert.equal('name' in attachmentBlock(STORED_REF, ''), false)
})

test('originalDimensions survives, because it came from the store', () => {
  const ref = { ...STORED_REF, originalDimensions: { width: 2048, height: 2048 } }
  assert.deepEqual(attachmentBlock(ref, null).originalDimensions, { width: 2048, height: 2048 })
})

test('no store means no block', () => {
  assert.equal(attachmentBlock(null, 'x.png'), null)
  assert.equal(attachmentBlock(undefined, 'x.png'), null)
})

test('an incomplete reference fails here instead of in a later Session', () => {
  const cases = [
    ['attachmentId', { ...STORED_REF, attachmentId: '' }],
    ['mediaType', { ...STORED_REF, mediaType: undefined }],
    ['bytes', { ...STORED_REF, bytes: undefined }],
    ['width', { ...STORED_REF, width: undefined }],
    ['height', { ...STORED_REF, height: undefined }],
  ]
  for (const [field, ref] of cases) {
    assert.throws(() => attachmentBlock(ref, null), (error) => {
      assert.ok(error instanceof TypeError, `${field} should raise a TypeError`)
      assert.match(error.message, new RegExp(field === 'attachmentId' ? 'attachmentId' : field))
      return true
    }, `missing ${field} must not publish`)
  }
})

test('the hint only speaks when normalization changed the bytes', () => {
  assert.equal(normalizationHint('image/jpeg', 134773, STORED_REF), '')
  const hint = normalizationHint(SUBMITTED.mediaType, SUBMITTED.fileBytes, STORED_REF)
  assert.match(hint, /re-normalized to image\/jpeg, 134773 bytes/)
  assert.equal(normalizationHint(SUBMITTED.mediaType, SUBMITTED.fileBytes, null), '')
})
