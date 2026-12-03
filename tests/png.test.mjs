/**
 * Structural tests for `lib/png.js`.
 *
 * The base image is a 1x1 transparent PNG kept inline as base64, so the suite
 * needs no fixtures, no network, and no image library. Everything the tests
 * believe about a result they verify themselves: `walk()` re-reads the chunk
 * stream and recomputes every CRC with its own bit-by-bit implementation, so a
 * bug in the module's table-driven CRC cannot hide here. The Cyrillic fixtures are
 * written as written, because that text is the thing under test; every other
 * character that could be lost in transit is a `\u` escape.
 *
 * Run with `node --test tests/png.test.mjs`.
 *
 * @module tests/png
 */

import assert from 'node:assert/strict'
import { deflateSync, inflateSync } from 'node:zlib'
import test from 'node:test'
import { embedTextChunks, readTextChunks, TEXT_LIMITS, writeTextChunks } from '../lib/png.js'

/** A 1x1 fully transparent RGBA PNG, 70 bytes. */
const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42m'
  + 'NkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

/** The signature, spelled out so a broken first chunk names itself. */
const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/** 'Кот в сапогах' - the reason `iTXt` exists. */
const CYRILLIC_TEXT = '\u041a\u043e\u0442 \u0432 \u0441\u0430\u043f\u043e\u0433\u0430\u0445'

/** '“Кот” — на крыше … © é 😀': quotes, dash, ellipsis, Latin-1, and an emoji. */
const MIXED_TEXT = '\u201cКот\u201d \u2014 \u043d\u0430 \u043a\u0440\u044b\u0448\u0435 \u2026 \u00a9 \u00e9 \u{1f638}'

/** 'Ключ': a keyword outside Latin-1, which has nowhere to go in any chunk. */
const CYRILLIC_KEYWORD = '\u041a\u043b\u044e\u0447'

/** Cyrillic spelled with '?', which is what a forced `tEXt` write must yield. */
const CYRILLIC_QUESTIONS = '??? ? ???????'

/**
 * Fresh bytes of the base image; every test gets its own copy.
 * @returns a mutable buffer of the 1x1 PNG.
 */
function base() {
  return Buffer.from(TINY_PNG, 'base64')
}

/**
 * View any byte collection as a Buffer.
 * @param value - bytes in any shape.
 * @returns a Buffer over the same content.
 */
function bytesOf(value) {
  return Buffer.isBuffer(value) ? value : Buffer.from(value)
}

/**
 * CRC-32 the way PNG defines it, written independently of the module under test
 * (bitwise, no table) so the two implementations cross-check each other.
 * @param bytes - the whole file.
 * @param start - first byte to include.
 * @param end - one past the last byte to include.
 * @returns the unsigned checksum over the type bytes plus the data.
 */
function crc32(bytes, start, end) {
  let crc = ~0
  for (let index = start; index < end; index += 1) {
    crc ^= bytes[index]
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
    }
  }
  return (~crc) >>> 0
}

/**
 * Read a big-endian 32-bit count.
 * @param bytes - the buffer.
 * @param offset - where the count starts.
 * @returns the unsigned value.
 */
function uint32(bytes, offset) {
  return bytes[offset] * 0x1000000
    + ((bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3])
}

/**
 * Find a NUL inside one chunk, and name the chunk when there is none.
 * @param input - the whole file.
 * @param from - first byte to look at.
 * @param end - one past the last byte of the chunk.
 * @param where - the chunk's identity, for the failure message.
 * @returns the offset of the NUL.
 */
function nulAt(input, from, end, where) {
  for (let index = from; index < end; index += 1) {
    if (input[index] === 0) return index
  }
  assert.fail(`${where}: no NUL separator after byte ${from}`)
}

/**
 * Walk a PNG chunk stream and name the first thing that is wrong.
 * @param bytes - the file to read.
 * @param label - what the bytes are, so a failure says which fixture broke.
 * @returns `{ chunks, trailerStart }`, where `chunks` carries the offsets and a
 *   verified CRC of every chunk, and `trailerStart` is the byte just past IEND.
 */
function walk(bytes, label) {
  const input = bytesOf(bytes)
  assert.ok(input.length >= 8, `${label}: only ${input.length} bytes, too short for a signature`)
  for (let index = 0; index < 8; index += 1) {
    assert.equal(input[index], SIGNATURE[index], `${label}: signature byte ${index} is 0x${input[index].toString(16)}`)
  }
  const chunks = []
  let offset = 8
  let trailerStart = -1
  while (offset + 12 <= input.length) {
    const length = uint32(input, offset)
    const type = input.subarray(offset + 4, offset + 8).toString('latin1')
    const where = `${label}: chunk ${chunks.length} (${type}) at byte ${offset}`
    assert.match(type, /^[A-Za-z]{4}$/, `${where}: chunk type bytes must be ASCII letters`)
    assert.ok(
      offset + 12 + length <= input.length,
      `${where}: declares ${length} data bytes but the file ends at ${input.length}`,
    )
    const crcAt = offset + 8 + length
    const computed = crc32(input, offset + 4, crcAt)
    const stored = uint32(input, crcAt)
    assert.equal(
      computed,
      stored,
      `${where}: CRC is 0x${stored.toString(16)} but these bytes compute 0x${computed.toString(16)}`,
    )
    chunks.push({ type, start: offset, dataStart: offset + 8, length, end: crcAt + 4 })
    offset = crcAt + 4
    if (type === 'IEND') {
      trailerStart = offset
      break
    }
  }
  return { chunks, trailerStart }
}

/**
 * Assert what PNG clause 4 says about chunk order, after `walk()` has already
 * verified every CRC in the file.
 * @param bytes - the file to check.
 * @param label - what the bytes are.
 * @returns `{ chunks, order, trailerStart }` for further assertions.
 */
function assertValidPng(bytes, label) {
  const { chunks, trailerStart } = walk(bytes, label)
  assert.ok(chunks.length > 0, `${label}: no chunks at all`)
  assert.ok(trailerStart !== -1, `${label}: no IEND chunk`)
  const order = chunks.map(item => item.type)
  assert.equal(order[0], 'IHDR', `${label}: IHDR must come first, found ${order[0]}`)
  assert.equal(chunks[0].length, 13, `${label}: IHDR data must be 13 bytes, found ${chunks[0].length}`)
  assert.equal(order.filter(type => type === 'IHDR').length, 1, `${label}: exactly one IHDR is allowed`)
  const last = chunks[chunks.length - 1]
  assert.equal(last.type, 'IEND', `${label}: IEND must be the last chunk, found ${last.type}`)
  assert.equal(last.length, 0, `${label}: IEND must carry no data`)
  assert.equal(order.filter(type => type === 'IEND').length, 1, `${label}: only one IEND is allowed, got ${order.join(' ')}`)

  const firstIdat = order.indexOf('IDAT')
  const plte = order.indexOf('PLTE')
  if (plte !== -1) {
    assert.equal(order.filter(type => type === 'PLTE').length, 1, `${label}: only one PLTE is allowed`)
    assert.ok(firstIdat === -1 || plte < firstIdat, `${label}: PLTE (chunk ${plte}) must precede the first IDAT (${firstIdat})`)
  }
  const trns = order.indexOf('tRNS')
  if (trns !== -1) {
    if (plte !== -1) assert.ok(trns > plte, `${label}: tRNS (chunk ${trns}) must follow PLTE (${plte})`)
    assert.ok(firstIdat === -1 || trns < firstIdat, `${label}: tRNS (chunk ${trns}) must precede the first IDAT (${firstIdat})`)
  }
  const idats = order.reduce((all, type, index) => (type === 'IDAT' ? [...all, index] : all), [])
  assert.ok(idats.length > 0, `${label}: a PNG needs at least one IDAT, got ${order.join(' ')}`)
  for (let index = 1; index < idats.length; index += 1) {
    assert.equal(idats[index], idats[index - 1] + 1, `${label}: IDAT chunks must be consecutive, got ${idats.join(', ')}`)
  }
  return { chunks, order, trailerStart }
}

/**
 * Every text chunk, decoded by the test rather than by the module.
 * @param chunks - a chunk table from `assertValidPng`.
 * @param bytes - the file those chunks came from.
 * @param label - what the bytes are.
 * @returns one row per `tEXt` or `iTXt` chunk, in file order, carrying `keyword`,
 *   `value`, `chunk` (the chunk type), `start`, and for `iTXt` also `compressed`,
 *   `language`, and `translatedKeyword`.
 */
function textChunks(chunks, bytes, label) {
  const input = bytesOf(bytes)
  return chunks
    .filter(item => item.type === 'tEXt' || item.type === 'iTXt')
    .map((item) => {
      const end = item.dataStart + item.length
      const where = `${label}: ${item.type} chunk at byte ${item.start}`
      const nul = nulAt(input, item.dataStart, end, where)
      const keyword = input.subarray(item.dataStart, nul).toString('latin1')
      if (item.type === 'tEXt') {
        return { keyword, value: input.subarray(nul + 1, end).toString('latin1'), chunk: 'tEXt', start: item.start }
      }
      const compressed = input[nul + 1] !== 0
      const languageEnd = nulAt(input, nul + 3, end, `${where} (language tag)`)
      const translatedEnd = nulAt(input, languageEnd + 1, end, `${where} (translated keyword)`)
      const raw = input.subarray(translatedEnd + 1, end)
      return {
        keyword,
        value: compressed ? null : raw.toString('utf8'),
        chunk: 'iTXt',
        start: item.start,
        compressed,
        method: input[nul + 2],
        language: input.subarray(nul + 3, languageEnd).toString('latin1'),
        translatedKeyword: input.subarray(languageEnd + 1, translatedEnd).toString('utf8'),
        bytes: Buffer.from(raw),
      }
    })
}

/**
 * Assemble one chunk with a CRC the test computed itself.
 * @param type - the four-letter chunk type.
 * @param data - its payload.
 * @returns complete chunk bytes.
 */
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(crc32(out, 4, 4 + body.length), out.length - 4)
  return out
}

/**
 * A `tEXt` chunk carrying this keyword and Latin-1 text.
 * @param keyword - the keyword, Latin-1.
 * @param value - the text, Latin-1.
 * @returns complete chunk bytes.
 */
function textChunk(keyword, value) {
  return chunk('tEXt', Buffer.concat([
    Buffer.from(keyword, 'latin1'),
    Buffer.from([0]),
    Buffer.from(value, 'latin1'),
  ]))
}

/**
 * An `iTXt` chunk, built field by field so the fixtures prove the module is not
 * merely agreeing with its own idea of the layout.
 * @param keyword - the keyword, Latin-1.
 * @param value - the text, stored as UTF-8 (or deflated UTF-8 when compressed).
 * @param options - `{ compressed, language, translatedKeyword }`.
 * @returns complete chunk bytes.
 */
function intlTextChunk(keyword, value, options = {}) {
  const compressed = options.compressed === true
  const text = Buffer.from(value, 'utf8')
  return chunk('iTXt', Buffer.concat([
    Buffer.from(keyword, 'latin1'),
    Buffer.from([0]),
    Buffer.from([compressed ? 1 : 0, 0]),
    Buffer.from(options.language ?? '', 'latin1'),
    Buffer.from([0]),
    Buffer.from(options.translatedKeyword ?? '', 'utf8'),
    Buffer.from([0]),
    compressed ? deflateSync(text) : text,
  ]))
}

/**
 * A `zTXt` chunk: Latin-1 text that this module must leave alone unread.
 * @param keyword - the keyword, Latin-1.
 * @param value - the text, Latin-1.
 * @returns complete chunk bytes.
 */
function compressedTextChunk(keyword, value) {
  return chunk('zTXt', Buffer.concat([
    Buffer.from(keyword, 'latin1'),
    Buffer.from([0]),
    Buffer.from([0]),
    deflateSync(Buffer.from(value, 'latin1')),
  ]))
}

/**
 * Build a fixture PNG with extra chunks spliced in just before the first IDAT,
 * which is where a real encoder would put them.
 * @param extras - chunk buffers to insert.
 * @param from - the base file to modify.
 * @returns the modified PNG bytes.
 */
function withChunks(extras, from = base()) {
  const { chunks } = walk(from, 'fixture')
  const target = chunks.find(item => item.type === 'IDAT') ?? chunks.find(item => item.type === 'IEND')
  return Buffer.concat([from.subarray(0, target.start), ...extras, from.subarray(target.start)])
}

/**
 * Concatenate the payloads of every IDAT chunk: the compressed image stream.
 * @param chunks - a chunk table.
 * @param bytes - the file those chunks came from.
 * @returns the concatenated image data.
 */
function imagePayload(chunks, bytes) {
  const input = bytesOf(bytes)
  return Buffer.concat(chunks
    .filter(item => item.type === 'IDAT')
    .map(item => input.subarray(item.dataStart, item.dataStart + item.length)))
}

/**
 * The text rows of a written file, without the fixture-only extras.
 * @param bytes - a PNG the module produced.
 * @param label - what the bytes are.
 * @returns `{ keyword, value, chunk }` per text chunk, in file order.
 */
function writtenText(bytes, label) {
  return textChunks(assertValidPng(bytes, label).chunks, bytes, label)
    .map(entry => ({ keyword: entry.keyword, value: entry.value, chunk: entry.chunk }))
}

test('embedding keeps the file a structurally valid PNG', () => {
  const input = base()
  const original = Buffer.from(input)
  const out = bytesOf(embedTextChunks(input, [
    { keyword: 'Software', value: 'primoart-dsh-image-gen' },
    { keyword: 'prompt', value: 'a red fox' },
  ]))

  assert.notEqual(out, input, 'a successful embed must return new bytes')
  assert.deepEqual([...input], [...original], 'the caller\'s buffer must not be written into')

  const { chunks, order } = assertValidPng(out, 'embedded')
  const written = textChunks(chunks, out, 'embedded')
  assert.equal(written.length, 2, `expected two text chunks, got ${order.join(' ')}`)
  for (const [index, entry] of written.entries()) {
    assert.ok(entry.start >= chunks[0].end, `${entry.keyword}: text must follow IHDR, starts at ${entry.start}`)
    assert.ok(
      entry.start < chunks[order.indexOf('IDAT')].start,
      `${entry.keyword}: text must precede the first IDAT at ${chunks[order.indexOf('IDAT')].start}`,
    )
    if (index > 0) assert.ok(entry.start > written[index - 1].start, 'new chunks must keep caller order')
  }
  assert.equal(chunks[order.indexOf('IDAT') - 1].type, 'tEXt', 'new chunks must sit right before the first IDAT')
  assert.equal(written[0].keyword, 'Software')
  assert.equal(written[1].keyword, 'prompt')
})

test('embedding leaves the chunks it was not asked to touch alone', () => {
  const input = withChunks([
    chunk('gAMA', Buffer.from([0x00, 0x00, 0xb1, 0xaf])),
    chunk('pHYs', Buffer.from([0, 0, 0x2d, 0x07, 0, 0, 0x2d, 0x07, 1])),
  ])
  const source = assertValidPng(input, 'fixture')
  const out = bytesOf(embedTextChunks(input, [{ keyword: 'prompt', value: 'a red fox' }]))
  const after = assertValidPng(out, 'embedded')

  const pick = (table, type) => table.chunks.filter(item => item.type === type)
  for (const type of ['IHDR', 'gAMA', 'pHYs', 'IDAT', 'IEND']) {
    const before = pick(source, type)
    const now = pick(after, type)
    assert.equal(now.length, before.length, `${type} must still appear exactly once`)
    for (const [index, item] of now.entries()) {
      assert.deepEqual(
        [...out.subarray(item.start, item.end)],
        [...input.subarray(before[index].start, before[index].end)],
        `the ${type} chunk must survive this rewrite byte for byte`,
      )
    }
  }
  assert.deepEqual(
    inflateSync(imagePayload(after.chunks, out)),
    inflateSync(imagePayload(source.chunks, input)),
    'the image data must still decode to the same pixels',
  )
})

test('ASCII and Latin-1 values stay in tEXt', () => {
  const out = embedTextChunks(base(), [
    { keyword: 'Software', value: 'primoart-dsh-image-gen 2.0' },
    { keyword: 'Copyright', value: 'caf\u00e9 \u00a9 2026' },
    { keyword: 'Description', value: 'line one\r\nline two' },
  ])
  const table = assertValidPng(out, 'latin-1')
  assert.deepEqual(table.order.filter(type => type === 'iTXt'), [], 'nothing here needs iTXt')
  assert.deepEqual(writtenText(out, 'latin-1'), [
    { keyword: 'Software', value: 'primoart-dsh-image-gen 2.0', chunk: 'tEXt' },
    { keyword: 'Copyright', value: 'caf\u00e9 \u00a9 2026', chunk: 'tEXt' },
    // CR is not tEXt text at all, so it becomes the linefeed the spec asks for.
    { keyword: 'Description', value: 'line one\nline two', chunk: 'tEXt' },
  ])
  assert.deepEqual(readTextChunks(out), writtenText(out, 'latin-1'))
})

test('a non-Latin-1 value goes to iTXt and reads back byte for byte', () => {
  const out = embedTextChunks(base(), [{ keyword: 'Prompt', value: CYRILLIC_TEXT }])
  const table = assertValidPng(out, 'iTXt')
  assert.deepEqual(table.order.filter(type => type === 'tEXt'), [], 'Cyrillic must not be squeezed into tEXt')

  const written = textChunks(table.chunks, out, 'iTXt')
  assert.equal(written.length, 1)
  assert.equal(written[0].chunk, 'iTXt')
  assert.equal(written[0].keyword, 'Prompt')
  assert.equal(written[0].value, CYRILLIC_TEXT, 'the text must survive the round trip unchanged')
  assert.equal(written[0].compressed, false, 'the compression flag must stay 0 so every decoder reads it')
  assert.equal(written[0].method, 0, 'the compression method must be 0 for uncompressed text')
  assert.equal(written[0].language, '', 'an unknown language is an empty language tag')
  assert.equal(written[0].translatedKeyword, '')
  assert.deepEqual(
    [...written[0].bytes],
    [...Buffer.from(CYRILLIC_TEXT, 'utf8')],
    'the chunk must carry exactly the UTF-8 bytes of the prompt',
  )
  assert.deepEqual(readTextChunks(out), [{ keyword: 'Prompt', value: CYRILLIC_TEXT, chunk: 'iTXt' }])
})

test('mixed and astral text survives through readTextChunks', () => {
  const out = embedTextChunks(base(), [
    { keyword: 'Prompt', value: MIXED_TEXT },
    { keyword: 'Model', value: 'some-model' },
  ])
  const written = writtenText(out, 'mixed')
  assert.deepEqual(written, [
    { keyword: 'Prompt', value: MIXED_TEXT, chunk: 'iTXt' },
    { keyword: 'Model', value: 'some-model', chunk: 'tEXt' },
  ])
  assert.deepEqual(readTextChunks(out), written)
  // Quotes, dash, ellipsis, the Latin-1 sign, the accented letter, and the emoji
  // are all still there, and none of them is a question mark.
  const prompt = readTextChunks(out).find(entry => entry.keyword === 'Prompt')
  assert.ok(!prompt.value.includes('?'), 'no character may be replaced with ?')
})

test('a second call replaces its keywords instead of duplicating them', () => {
  const entries = [{ keyword: 'Software', value: 'first' }, { keyword: 'prompt', value: 'один' }]
  const once = embedTextChunks(base(), entries)
  const twice = embedTextChunks(once, entries)
  const table = assertValidPng(twice, 'embedded twice')
  assert.equal(
    textChunks(table.chunks, twice, 'embedded twice').length,
    2,
    `a repeated call must not add chunks, got ${table.order.join(' ')}`,
  )
  assert.deepEqual(readTextChunks(twice), [
    { keyword: 'Software', value: 'first', chunk: 'tEXt' },
    { keyword: 'prompt', value: 'один', chunk: 'iTXt' },
  ])

  const updated = embedTextChunks(twice, { prompt: 'two' })
  assertValidPng(updated, 'updated')
  assert.deepEqual(readTextChunks(updated), [
    { keyword: 'Software', value: 'first', chunk: 'tEXt' },
    { keyword: 'prompt', value: 'two', chunk: 'tEXt' },
  ])
  assert.deepEqual(writeTextChunks(updated, { prompt: 'three' }).results, [
    { keyword: 'prompt', status: 'replaced', reason: null },
  ])
})

test('switching a keyword between the two chunk types leaves exactly one chunk', () => {
  const asText = embedTextChunks(base(), { Prompt: 'a cat' })
  const textTable = assertValidPng(asText, 'tEXt first')
  const textSlot = textChunks(textTable.chunks, asText, 'tEXt first')
  assert.deepEqual(writtenText(asText, 'tEXt first'), [
    { keyword: 'Prompt', value: 'a cat', chunk: 'tEXt' },
  ])

  const asIntl = embedTextChunks(asText, { Prompt: 'КОТ' })
  const intlTable = assertValidPng(asIntl, 'tEXt to iTXt')
  assert.deepEqual(
    intlTable.order.filter(type => type === 'tEXt' || type === 'iTXt'),
    ['iTXt'],
    `the old tEXt must be gone, got ${intlTable.order.join(' ')}`,
  )
  assert.equal(textChunks(intlTable.chunks, asIntl, 'tEXt to iTXt')[0].start, textSlot[0].start)
  assert.deepEqual(readTextChunks(asIntl), [{ keyword: 'Prompt', value: 'КОТ', chunk: 'iTXt' }])

  const backToText = embedTextChunks(asIntl, { Prompt: 'a cat' })
  const backTable = assertValidPng(backToText, 'iTXt to tEXt')
  assert.deepEqual(
    backTable.order.filter(type => type === 'tEXt' || type === 'iTXt'),
    ['tEXt'],
    `the iTXt must be gone, got ${backTable.order.join(' ')}`,
  )
  assert.equal(textChunks(backTable.chunks, backToText, 'iTXt to tEXt')[0].start, textSlot[0].start)
  assert.deepEqual(readTextChunks(backToText), [{ keyword: 'Prompt', value: 'a cat', chunk: 'tEXt' }])
})

test('a forced chunk type applies to every value', () => {
  const forcedText = writeTextChunks(base(), [{ keyword: 'Prompt', value: CYRILLIC_TEXT }], { chunk: 'text' })
  assertValidPng(forcedText.data, 'forced tEXt')
  assert.deepEqual(readTextChunks(forcedText.data), [
    { keyword: 'Prompt', value: CYRILLIC_QUESTIONS, chunk: 'tEXt' },
  ], 'a forced tEXt must transliterate rather than emit invalid bytes')

  const forcedIntl = writeTextChunks(base(), [{ keyword: 'Software', value: 'plain ascii' }], { chunk: 'iTXt' })
  assertValidPng(forcedIntl.data, 'forced iTXt')
  assert.deepEqual(readTextChunks(forcedIntl.data), [
    { keyword: 'Software', value: 'plain ascii', chunk: 'iTXt' },
  ], 'forcing iTXt must still be readable')
})

test('foreign tEXt chunks survive next to the new ones', () => {
  const input = withChunks([
    textChunk('Comment', 'made by some other tool'),
    intlTextChunk('Author', 'Кто-то ещё', { language: 'ru', translatedKeyword: 'Автор' }),
  ])
  const source = assertValidPng(input, 'foreign fixture')
  const out = embedTextChunks(input, [{ keyword: 'prompt', value: 'a red fox' }])
  const { chunks, order } = assertValidPng(out, 'foreign text')

  assert.deepEqual(readTextChunks(out), [
    { keyword: 'Comment', value: 'made by some other tool', chunk: 'tEXt' },
    { keyword: 'Author', value: 'Кто-то ещё', chunk: 'iTXt' },
    { keyword: 'prompt', value: 'a red fox', chunk: 'tEXt' },
  ])
  const foreign = textChunks(source.chunks, input, 'foreign fixture')
  assert.equal(foreign[1].language, 'ru', 'the fixture really has a language tag to lose')
  assert.equal(foreign[1].translatedKeyword, 'Автор')
  for (const [index, item] of source.chunks.entries()) {
    if (item.type !== 'tEXt' && item.type !== 'iTXt') continue
    assert.deepEqual(
      [...bytesOf(out).subarray(item.start, item.end)],
      [...bytesOf(input).subarray(item.start, item.end)],
      `the foreign ${item.type} chunk at byte ${item.start} must not be rewritten at all`,
    )
  }
  const written = textChunks(chunks, out, 'foreign text')
  assert.ok(
    written[2].start > written[0].start && written[2].start < chunks[order.indexOf('IDAT')].start,
    'the new chunk must join the header block without moving the foreign ones',
  )
})

test('a repeated keyword in the file collapses to one chunk at the first slot', () => {
  const input = withChunks([
    textChunk('Software', 'old one'),
    chunk('gAMA', Buffer.from([0x00, 0x00, 0xb1, 0xaf])),
    textChunk('Software', 'old two'),
    intlTextChunk('Software', 'старый три'),
  ])
  const before = assertValidPng(input, 'duplicates')
  assert.equal(
    before.order.filter(type => type === 'tEXt' || type === 'iTXt').length,
    3,
    'the fixture starts with three chunks for one keyword',
  )

  const out = embedTextChunks(input, [{ keyword: 'Software', value: 'current' }])
  const after = assertValidPng(out, 'deduplicated')
  assert.deepEqual(
    after.order.filter(type => type === 'tEXt' || type === 'iTXt'),
    ['tEXt'],
    `only one chunk per keyword may remain, got ${after.order.join(' ')}`,
  )
  const afterText = textChunks(after.chunks, out, 'deduplicated')
  assert.equal(afterText[0].value, 'current')
  assert.equal(afterText[0].start, textChunks(before.chunks, input, 'duplicates')[0].start)
  assert.equal(
    after.order[after.order.indexOf('tEXt') + 1],
    'gAMA',
    `the surviving order must be unchanged, got ${after.order.join(' ')}`,
  )
  assert.deepEqual(writeTextChunks(input, { Software: 'current' }).results, [
    { keyword: 'Software', status: 'replaced', reason: null },
  ])
})

test('keyword matching is case-sensitive, as the spec defines it', () => {
  const input = withChunks([intlTextChunk('Comment', 'замечание файла')])
  const report = writeTextChunks(input, { comment: 'ours' })
  assert.deepEqual(report.results, [{ keyword: 'comment', status: 'written', reason: null }])
  assertValidPng(report.data, 'case-sensitive')
  assert.deepEqual(readTextChunks(report.data), [
    { keyword: 'Comment', value: 'замечание файла', chunk: 'iTXt' },
    { keyword: 'comment', value: 'ours', chunk: 'tEXt' },
  ])
})

test('compressed text is left unread and untouched', () => {
  const input = withChunks([
    intlTextChunk('Comment', 'иностранное', { compressed: true }),
    compressedTextChunk('Author', 'somebody'),
  ])
  const source = assertValidPng(input, 'compressed fixture')
  const out = embedTextChunks(input, [{ keyword: 'prompt', value: 'a red fox' }])
  const after = assertValidPng(out, 'compressed kept')

  assert.deepEqual(readTextChunks(out), [{ keyword: 'prompt', value: 'a red fox', chunk: 'tEXt' }],
    'compressed text must not be reported as an empty value')
  for (const type of ['zTXt', 'iTXt']) {
    const before = source.chunks.filter(item => item.type === type)
    const now = after.chunks.filter(item => item.type === type)
    assert.equal(now.length, before.length, `the ${type} chunk must still be there`)
    assert.deepEqual(
      [...bytesOf(out).subarray(now[0].start, now[0].end)],
      [...bytesOf(input).subarray(before[0].start, before[0].end)],
      `the compressed ${type} chunk must not change by one byte`,
    )
  }
})

test('compressed text with the same keyword is replaced, not duplicated', () => {
  const input = withChunks([intlTextChunk('Comment', 'иностранное', { compressed: true })])
  const out = embedTextChunks(input, [{ keyword: 'Comment', value: 'ours' }])
  const table = assertValidPng(out, 'compressed overwritten')
  assert.deepEqual(
    table.order.filter(type => type === 'tEXt' || type === 'iTXt'),
    ['tEXt'],
    `one keyword means one chunk, got ${table.order.join(' ')}`,
  )
  assert.deepEqual(readTextChunks(out), [{ keyword: 'Comment', value: 'ours', chunk: 'tEXt' }])
})

test('bytes that are not a usable PNG come back untouched', () => {
  const cases = [
    ['jpeg', Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      Buffer.from([0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
      Buffer.from([0xff, 0xd9]),
    ])],
    ['gif', Buffer.from('GIF89a\u0001\u0000\u0001\u0000\u0080\u0000\u0000\u0000\u0000\u0000;\u0000\u0000', 'latin1')],
    ['too short', Buffer.from([0x89, 0x50, 0x4e, 0x47])],
    ['empty', Buffer.alloc(0)],
    ['signature only', Buffer.from(SIGNATURE)],
    ['garbage', Buffer.from('not a png at all, just text bytes', 'latin1')],
    ['near-miss signature', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(64, 0x41)])],
    ['truncated mid-chunk', base().subarray(0, 40)],
    ['an ArrayBuffer, not a PNG', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6, 7, 8]).buffer],
    ['not bytes at all', 'iVBORw0KGgo='],
  ]
  for (const [label, input] of cases) {
    const entries = [{ keyword: 'prompt', value: 'a red fox' }]
    const out = embedTextChunks(input, entries)
    assert.equal(out, input, `${label}: the value must be handed straight back`)
    if (typeof input !== 'string') {
      assert.deepEqual([...bytesOf(out)], [...bytesOf(input)], `${label}: not one byte may change`)
    }
    const reason = typeof input === 'string' ? 'bad-input' : 'not-png'
    assert.deepEqual(
      writeTextChunks(input, entries).results,
      [{ keyword: 'prompt', status: 'skipped', reason }],
      `${label}: the outcome must be reported`,
    )
    assert.deepEqual(readTextChunks(input), [], `${label}: nothing is readable in it`)
  }
})

test('an oversized value is refused and never trimmed', () => {
  const input = base()
  const tooBig = 'x'.repeat(TEXT_LIMITS.valueBytes + 1)
  const report = writeTextChunks(input, [{ keyword: 'prompt', value: tooBig }])
  assert.deepEqual(report.results, [{ keyword: 'prompt', status: 'skipped', reason: 'value-too-large' }])
  assert.equal(report.data, input, 'a refused value must leave the file alone')
  assert.deepEqual(readTextChunks(report.data), [])

  const fits = writeTextChunks(input, [{ keyword: 'prompt', value: 'x'.repeat(TEXT_LIMITS.valueBytes) }])
  assert.deepEqual(fits.results, [{ keyword: 'prompt', status: 'written', reason: null }])
  assert.equal(readTextChunks(fits.data)[0].value.length, TEXT_LIMITS.valueBytes)

  // UTF-8 counts bytes, not characters: just over half that many Cyrillic
  // characters is already over the limit.
  const cyrillic = writeTextChunks(input, [{ keyword: 'prompt', value: '\u0430'.repeat(TEXT_LIMITS.valueBytes / 2 + 1) }])
  assert.deepEqual(cyrillic.results, [{ keyword: 'prompt', status: 'skipped', reason: 'value-too-large' }])
  assert.equal(cyrillic.data, input)

  const tightened = writeTextChunks(input, [{ keyword: 'prompt', value: 'abcdef' }], { maxValueBytes: 4 })
  assert.deepEqual(tightened.results, [{ keyword: 'prompt', status: 'skipped', reason: 'value-too-large' }])
  assert.equal(tightened.data, input)
})

test('one call cannot grow the file past its budget', () => {
  const input = base()
  const entries = []
  // Each entry alone is under the cap; together twelve of them are not.
  for (let index = 0; index < 12; index += 1) {
    entries.push({ keyword: `K${index}`, value: 'x'.repeat(8000) })
  }
  const report = writeTextChunks(input, entries)
  assertValidPng(report.data, 'budgeted')
  const written = report.results.filter(entry => entry.status === 'written')
  const skipped = report.results.filter(entry => entry.status === 'skipped')
  assert.ok(
    written.length > 0 && written.length < entries.length,
    `expected a partial write, got ${JSON.stringify(report.results)}`,
  )
  for (const entry of skipped) {
    assert.equal(entry.reason, 'over-budget', `${entry.keyword}: the budget is the only reason allowed here`)
  }
  const growth = bytesOf(report.data).length - input.length
  assert.ok(growth <= TEXT_LIMITS.addedBytes, `the file grew by ${growth} bytes, over the ${TEXT_LIMITS.addedBytes} budget`)
  assert.equal(readTextChunks(report.data).length, written.length)

  const disabled = writeTextChunks(input, [{ keyword: 'prompt', value: 'a red fox' }], { maxAddedBytes: 0 })
  assert.deepEqual(disabled.results, [{ keyword: 'prompt', status: 'skipped', reason: 'over-budget' }])
  assert.equal(disabled.data, input, 'a call that writes nothing must return the same bytes')
})

test('junk after IEND stays where it was', () => {
  const junk = Buffer.from('trailing junk from another tool', 'latin1')
  const input = Buffer.concat([base(), junk])
  const out = bytesOf(embedTextChunks(input, [{ keyword: 'prompt', value: 'a red fox' }]))
  const { chunks, order, trailerStart } = assertValidPng(out, 'trailing junk')
  assert.equal(order[order.length - 1], 'IEND')
  assert.equal(order[order.length - 2], 'IDAT', 'IEND must still follow the image data')
  assert.deepEqual([...out.subarray(trailerStart)], [...junk], 'the junk must sit right after IEND, still last')
  assert.ok(chunks[order.indexOf('IDAT') - 1].type === 'tEXt', 'the new chunk must land before the image data')
})

test('entries that cannot be used are reported, not guessed at', () => {
  const longKeyword = 'way too long a keyword, '.repeat(4)
  const report = writeTextChunks(base(), [
    { keyword: '', value: 'no keyword' },
    { keyword: ' leading', value: 'x' },
    { keyword: 'trailing ', value: 'x' },
    { keyword: 'two  spaces', value: 'x' },
    { keyword: CYRILLIC_KEYWORD, value: 'x' },
    { keyword: longKeyword, value: 'x' },
    { keyword: 'no-value' },
    { keyword: 'obj', value: { nested: true } },
    'a bare string is not an entry',
    ['pair-keyword', 'pair value'],
    { keyword: 'K', value: 42 },
  ])
  assert.deepEqual(report.results.map(entry => [entry.keyword, entry.status, entry.reason]), [
    ['', 'skipped', 'bad-keyword'],
    [' leading', 'skipped', 'bad-keyword'],
    ['trailing ', 'skipped', 'bad-keyword'],
    ['two  spaces', 'skipped', 'bad-keyword'],
    [CYRILLIC_KEYWORD, 'skipped', 'bad-keyword'],
    [longKeyword, 'skipped', 'bad-keyword'],
    ['no-value', 'skipped', 'missing-value'],
    ['obj', 'skipped', 'missing-value'],
    ['', 'skipped', 'bad-entry'],
    ['pair-keyword', 'written', null],
    ['K', 'written', null],
  ])
  assert.deepEqual(readTextChunks(report.data), [
    { keyword: 'pair-keyword', value: 'pair value', chunk: 'tEXt' },
    { keyword: 'K', value: '42', chunk: 'tEXt' },
  ])

  const notEntries = writeTextChunks(base(), 'prompt=a red fox')
  assert.deepEqual(notEntries.results, [{ keyword: '', status: 'skipped', reason: 'bad-entries' }])
  assert.deepEqual(readTextChunks(notEntries.data), [])
})

test('a malformed text chunk is read honestly and never throws', () => {
  const input = withChunks([
    // A tEXt chunk with no NUL separator at all.
    chunk('tEXt', Buffer.from('just one long word', 'latin1')),
    // An iTXt chunk whose field layout stops after the keyword.
    chunk('iTXt', Buffer.concat([Buffer.from('Prompt', 'latin1'), Buffer.from([0])])),
    // An iTXt chunk whose text is deflated, so unreadable without inflate.
    intlTextChunk('Hidden', 'текст', { compressed: true }),
  ])
  const out = embedTextChunks(input, [{ keyword: 'Prompt', value: 'a red fox' }])
  assert.deepEqual(readTextChunks(input), [
    { keyword: 'just one long word', value: '', chunk: 'tEXt' },
    { keyword: 'Prompt', value: '', chunk: 'iTXt' },
  ], 'a chunk that cannot be read must say so with an empty value, not a crash')
  assert.deepEqual(readTextChunks(out), [
    { keyword: 'just one long word', value: '', chunk: 'tEXt' },
    { keyword: 'Prompt', value: 'a red fox', chunk: 'tEXt' },
  ], 'the truncated iTXt must be overwritten in place, not left beside a new chunk')
})

test('a Unicode keyword is refused rather than transliterated', () => {
  const input = base()
  const report = writeTextChunks(input, [{ keyword: CYRILLIC_KEYWORD, value: CYRILLIC_TEXT }])
  assert.deepEqual(report.results, [{ keyword: CYRILLIC_KEYWORD, status: 'skipped', reason: 'bad-keyword' }])
  assert.equal(report.data, input, 'nothing is written when the only entry is refused')
})

test('the last spelling of a keyword wins inside one call', () => {
  const report = writeTextChunks(base(), [
    { keyword: 'Software', value: 'draft' },
    { keyword: 'prompt', value: 'kept' },
    { keyword: 'prompt', value: 'окончательный' },
  ])
  assertValidPng(report.data, 'superseded')
  assert.deepEqual(report.results, [
    { keyword: 'Software', status: 'written', reason: null },
    { keyword: 'prompt', status: 'skipped', reason: 'superseded' },
    { keyword: 'prompt', status: 'written', reason: null },
  ])
  assert.deepEqual(readTextChunks(report.data), [
    { keyword: 'Software', value: 'draft', chunk: 'tEXt' },
    { keyword: 'prompt', value: 'окончательный', chunk: 'iTXt' },
  ])
})

test('an empty request changes nothing at all', () => {
  for (const empty of [[], {}, null, undefined]) {
    const input = base()
    const out = embedTextChunks(input, empty)
    assert.equal(out, input, `${JSON.stringify(empty) ?? 'undefined'} must hand the bytes straight back`)
    assert.deepEqual(readTextChunks(out), [])
  }
})

test('plain objects, buffers, and ArrayBuffers all behave', () => {
  const buffer = base()
  const written = embedTextChunks(buffer, { Software: 'primoart-dsh-image-gen' })
  assert.ok(written instanceof Uint8Array, 'a write always yields bytes')
  assert.deepEqual(readTextChunks(written), [{ keyword: 'Software', value: 'primoart-dsh-image-gen', chunk: 'tEXt' }])

  const view = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  assert.equal(embedTextChunks(view, []), view, 'a typed view counts as bytes too')

  const plain = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
  assert.ok(plain instanceof ArrayBuffer)
  assert.ok(embedTextChunks(plain, []) instanceof ArrayBuffer, 'an ArrayBuffer with nothing to write stays one')
  const embedded = embedTextChunks(plain, { Prompt: 'кот' })
  assert.ok(embedded instanceof Uint8Array, 'an ArrayBuffer that gains metadata comes back as bytes')
  assert.deepEqual(readTextChunks(embedded), [{ keyword: 'Prompt', value: 'кот', chunk: 'iTXt' }])
})
