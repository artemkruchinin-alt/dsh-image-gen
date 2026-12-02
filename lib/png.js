/**
 * Reads and writes PNG text metadata with no runtime dependency, so the plugin
 * can stamp the prompt, the model, and the generation parameters into the image
 * file it just saved.
 *
 * Three rules outrank everything else here:
 *  - Never corrupt a valid PNG. Anything this writer is not sure about — bytes
 *    that are not a PNG, a chunk stream that does not parse cleanly, a value that
 *    does not fit — makes it hand the caller back the input untouched.
 *  - Never throw. Metadata is a nicety: an image that cannot carry it is still
 *    the image the caller asked for, and the plugin has already done the work.
 *  - Never truncate silently. A value that does not fit is reported per entry
 *    (see `writeTextChunks`), so the caller can say so in its own words.
 *
 * Two chunk types are written, picked per value: a value that is already legal
 * `tEXt` Latin-1 text goes into `tEXt`, where the oldest reader in existence can
 * find it; anything else (Cyrillic, an em dash, an emoji) goes into `iTXt`, which
 * carries UTF-8 and therefore survives a Russian prompt byte for byte. `tEXt` and
 * `iTXt` of one keyword are treated as duplicates of each other, which is what
 * every reader assumes.
 *
 * PNG rules honoured (PNG/Tutorial 1.2, clause 4): a chunk is a 4-byte big-endian
 * data length, the 4 type bytes, that much data, and a 4-byte big-endian CRC-32
 * computed over the type bytes plus the data. `tEXt` data is `keyword`, one NUL,
 * then Latin-1 text. `iTXt` data is `keyword`, NUL, compression flag, compression
 * method, language tag, NUL, translated keyword, NUL, then UTF-8 text; this module
 * writes flag 0 and method 0, so the text is stored uncompressed and every decoder
 * can read it, with an empty language tag and an empty translated keyword.
 * A keyword is 1..79 bytes of codes 32-126 and 161-255 with no leading, trailing,
 * or consecutive spaces, no NBSP, and keywords are case-sensitive, so they are
 * compared byte for byte. A keyword cannot be Unicode in either chunk type: the
 * keyword field of `iTXt` is Latin-1 too, and only its text is UTF-8.
 *
 * Where this module is stricter or laxer than the spec, deliberately:
 *  - C0 controls other than TAB and LF, plus DEL and the C1 range, are dropped
 *    from text, and CR becomes LF. Nothing else is rewritten: with `iTXt` there is
 *    no reason to transliterate anything.
 *  - `zTXt` and compressed `iTXt` are neither read nor treated as duplicates: this
 *    module has no inflate, and reporting an empty value for text it cannot
 *    decompress would be a lie. Such a chunk is left exactly as it is, so a
 *    keyword that also exists compressed can end up present twice.
 *  - Junk after IEND is preserved verbatim, and new chunks never go there.
 *
 * Two spec facts decide placement: `tEXt` and `iTXt` carry no ordering constraint
 * at all, while PLTE, tRNS, bKGD, gAMA, and friends each have one. New chunks
 * therefore go immediately before the first IDAT — after every chunk that has to
 * precede the image data — which leaves every existing chunk exactly where it was,
 * cannot separate a run of consecutive IDAT chunks, and cannot come between PLTE
 * and the chunks that must follow it. When a keyword is already in the file, its
 * first chunk is rewritten in place as whichever type the value needs and any
 * later duplicate is dropped, because a second chunk with the same keyword is
 * legal but useless.
 *
 * Node 20, ESM, no dependencies.
 *
 * @module lib/png
 */

/** The 8 bytes every PNG starts with, NUL-free by design. */
const SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** Latin-1 text, readable by every PNG tool that knows text chunks at all. */
const TEXT_CHUNK = 'tEXt'

/** UTF-8 text, the only place a Cyrillic prompt can live in a PNG. */
const INTERNATIONAL_CHUNK = 'iTXt'

/** The four chunk types that carry text; the other two need inflate to read. */
const READABLE_TYPES = new Set([TEXT_CHUNK, INTERNATIONAL_CHUNK])

/**
 * Everything between the keyword separator and the UTF-8 text of an uncompressed
 * `iTXt` chunk with nothing to say: flag 0, method 0, empty language tag, empty
 * translated keyword, each string closed by its own NUL.
 */
const ITXt_PLAIN_HEADER = new Uint8Array([0x00, 0x00, 0x00, 0x00])

/** Largest chunk data length PNG can count (a signed 31-bit length field). */
const MAX_CHUNK_DATA = 0x7fffffff

/**
 * The ceilings this module refuses to cross. Each one produces a reported
 * `skipped` entry rather than a smaller write, so nothing disappears quietly.
 *
 * @typedef {object} TextLimits
 * @property {number} keywordBytes - longest keyword the spec allows: 80 is invalid.
 * @property {number} valueBytes - longest single text value, counted in encoded
 *   bytes, which is one byte per character in `tEXt` and up to four in `iTXt`. A
 *   provider prompt has room to spare, and it stays far below what any reader
 *   tolerates.
 * @property {number} addedBytes - largest growth one call may add to a file.
 * @property {number} inputBytes - largest file this module will parse at all.
 */
export const TEXT_LIMITS = {
  keywordBytes: 79,
  valueBytes: 8192,
  addedBytes: 65536,
  inputBytes: 40 * 1024 * 1024,
}

/**
 * Build the CRC-32 table PNG mandates: the reflected form of the 0x04c11db7
 * polynomial, so the loop below needs no bit reversal of its own.
 * @returns 256 precomputed remainders.
 */
function buildCrcTable() {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
}

const CRC_TABLE = buildCrcTable()

/**
 * CRC-32 over one byte range, exactly as a PNG chunk CRC is defined: it covers
 * the type bytes and the data, never the length field and never the CRC itself.
 * @param bytes - the whole file.
 * @param start - first byte to include.
 * @param end - one past the last byte to include.
 * @returns the unsigned checksum.
 */
function crc32(bytes, start, end) {
  let crc = 0xffffffff
  for (let index = start; index < end; index += 1) {
    crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * Read a big-endian 32-bit count.
 * @param bytes - the buffer to read from.
 * @param offset - where the count starts.
 * @returns the value as a non-negative number, safe past 2^31.
 */
function readUInt32(bytes, offset) {
  return bytes[offset] * 0x1000000
    + ((bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3])
}

/**
 * Write a big-endian 32-bit count.
 * @param bytes - the buffer to write into.
 * @param offset - where the count goes.
 * @param value - the value; `>>>` keeps unsigned values unsigned.
 * @returns {void}
 */
function writeUInt32(bytes, offset, value) {
  bytes[offset] = Math.floor(value / 0x1000000) & 0xff
  bytes[offset + 1] = (value >>> 16) & 0xff
  bytes[offset + 2] = (value >>> 8) & 0xff
  bytes[offset + 3] = value & 0xff
}

/**
 * Decode Latin-1 bytes as a string. Latin-1 maps one byte to one code unit, so
 * this is a widening copy rather than a real decode.
 * @param bytes - the buffer to read from.
 * @param start - first byte.
 * @param end - one past the last byte.
 * @returns the text, code units 0..255 only.
 */
function latin1(bytes, start, end) {
  return Buffer.from(bytes.subarray(start, end)).toString('latin1')
}

/**
 * Accept the byte containers a caller plausibly holds: `Uint8Array` (including
 * `Buffer`), `ArrayBuffer`, or any other typed view over one.
 * @param data - the candidate value.
 * @returns a byte view, or undefined for anything that cannot be bytes.
 */
function asBytes(data) {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  return undefined
}

/**
 * Describe a PNG as a chunk table, and nothing else.
 *
 * The walk is strict on purpose: a stream that stops early, a chunk that runs
 * past the end of the buffer, a type byte outside A-Za-z, or a first chunk that
 * is not a 13-byte IHDR all mean the file is not something to splice bytes into.
 * A truncated stream returns undefined, so a half-downloaded image keeps its
 * bytes instead of gaining a chunk nobody can read.
 * @param bytes - the candidate file.
 * @returns the chunk table plus the insertion index, or undefined when the bytes
 *   must be left alone.
 */
function parseChunks(bytes) {
  if (bytes.length > TEXT_LIMITS.inputBytes) return undefined
  if (bytes.length < SIGNATURE.length) return undefined
  for (let index = 0; index < SIGNATURE.length; index += 1) {
    if (bytes[index] !== SIGNATURE[index]) return undefined
  }

  const chunks = []
  let offset = SIGNATURE.length
  let afterTrailer = -1
  while (offset + 12 <= bytes.length) {
    const length = readUInt32(bytes, offset)
    if (length > MAX_CHUNK_DATA) return undefined
    const typeStart = offset + 4
    const dataStart = offset + 8
    const end = dataStart + length + 4
    if (end > bytes.length) return undefined
    for (let index = 0; index < 4; index += 1) {
      const code = bytes[typeStart + index]
      const letter = (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)
      if (!letter) return undefined
    }
    const type = latin1(bytes, typeStart, typeStart + 4)
    chunks.push({ type, start: offset, dataStart, length, end })
    offset = end
    if (type === 'IEND') {
      afterTrailer = end
      break
    }
  }

  if (chunks.length === 0) return undefined
  if (chunks[0].type !== 'IHDR' || chunks[0].length !== 13) return undefined
  const trailer = chunks.findIndex(chunk => chunk.type === 'IEND')
  if (trailer === -1) return undefined

  // Before the first IDAT, because that is the last position at which a chunk
  // with no ordering constraint can still join the header block. A file with no
  // IDAT is not renderable, but it is still a chunk stream that may be annotated.
  const before = chunks.find(chunk => chunk.type === 'IDAT') ?? chunks[trailer]

  return {
    chunks,
    insertBefore: chunks.indexOf(before),
    // Anything past IEND is junk another tool appended: not ours to move or drop.
    trailerStart: afterTrailer,
  }
}

/**
 * Locate the NUL that ends a text chunk's keyword.
 * @param bytes - the whole file.
 * @param start - first data byte of the chunk.
 * @param end - one past its last data byte.
 * @returns the offset of the NUL, or -1 for a chunk that has none.
 */
function findNull(bytes, start, end) {
  for (let index = start; index < end; index += 1) {
    if (bytes[index] === 0) return index
  }
  return -1
}

/**
 * Read one text chunk back out, whichever of the two types it is.
 *
 * A chunk with no NUL separator — invalid, but seen in the wild — reports its
 * whole payload as the keyword and an empty value, because that is the most the
 * bytes can honestly say.
 * @param bytes - the whole file.
 * @param chunk - a row of the chunk table whose type is `tEXt` or `iTXt`.
 * @returns `{ keyword, value, chunk }`, or undefined when the text is compressed:
 *   there is no inflate here, and an empty string would be a lie about it.
 */
function decodeTextChunk(bytes, chunk) {
  const end = chunk.dataStart + chunk.length
  const nul = findNull(bytes, chunk.dataStart, end)
  const keyword = latin1(bytes, chunk.dataStart, nul === -1 ? end : nul)
  if (chunk.type === TEXT_CHUNK) {
    return { keyword, value: nul === -1 ? '' : latin1(bytes, nul + 1, end), chunk: chunk.type }
  }
  // keyword NUL, flag, method, language tag NUL, translated keyword NUL, text.
  if (nul === -1 || nul + 5 > end) return { keyword, value: '', chunk: chunk.type }
  if (bytes[nul + 1] !== 0) return undefined
  // The language tag starts past the flag and method bytes, so the search must
  // begin there: starting one byte earlier would read the method byte, which is
  // 0 for uncompressed text, as the tag's own terminator.
  const languageEnd = findNull(bytes, nul + 3, end)
  if (languageEnd === -1) return { keyword, value: '', chunk: chunk.type }
  const translatedEnd = findNull(bytes, languageEnd + 1, end)
  if (translatedEnd === -1) return { keyword, value: '', chunk: chunk.type }
  return {
    keyword,
    value: Buffer.from(bytes.subarray(translatedEnd + 1, end)).toString('utf8'),
    chunk: chunk.type,
  }
}

/**
 * Read every text chunk out of a PNG, in file order.
 * @param data - PNG bytes as `Uint8Array`, `Buffer`, or `ArrayBuffer`.
 * @returns one `{ keyword, value, chunk }` per readable text chunk, where `chunk`
 *   names the chunk type the value came from (`'tEXt'` or `'iTXt'`), and an empty
 *   array for anything that is not a parseable PNG — callers never need a guard.
 *   Compressed text (`zTXt`, or `iTXt` with its compression flag set) is skipped
 *   rather than reported as empty.
 */
export function readTextChunks(data) {
  const bytes = asBytes(data)
  const parsed = bytes === undefined ? undefined : parseChunks(bytes)
  if (parsed === undefined) return []
  const found = []
  for (const chunk of parsed.chunks) {
    if (!READABLE_TYPES.has(chunk.type)) continue
    const entry = decodeTextChunk(bytes, chunk)
    if (entry !== undefined) found.push(entry)
  }
  return found
}

/**
 * Whether a Latin-1 code is welcome inside `tEXt` text.
 *
 * The spec allows any Latin-1 character here and only asks for LF newlines, but
 * control bytes other than TAB and LF have no business in a prompt and break
 * naive readers, terminals, and JSON wrappers, so they never reach `tEXt`.
 * @param code - a Latin-1 code, 0..255.
 * @returns true when the byte may be written as is.
 */
function isLatin1TextCode(code) {
  return code === 0x09
    || code === 0x0a
    || (code >= 0x20 && code <= 0x7e)
    || (code >= 0xa1 && code <= 0xff)
}

/**
 * Whether a Unicode code point is welcome inside `iTXt` text.
 *
 * Wider than the Latin-1 rule on purpose: UTF-8 can spell the character, so only
 * the controls that carry no text at all are dropped.
 * @param code - any Unicode code point.
 * @returns true when the character may be written.
 */
function isUtf8TextCode(code) {
  if (code === 0x09 || code === 0x0a) return true
  if (code <= 0x1f) return false
  return !(code >= 0x7f && code <= 0x9f)
}

/**
 * Fold every spelling of a newline to the single linefeed both chunk types ask
 * for. Done before the chunk type is chosen, so text that only needed a CR to
 * clean up still lands in `tEXt`.
 * @param text - the text as given.
 * @returns the same text with CRLF and lone CR reduced to LF.
 */
function normalizeNewlines(text) {
  return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text
}

/**
 * Whether a string already is legal `tEXt` Latin-1 text, byte for byte.
 * @param text - text whose newlines are already folded.
 * @returns true when writing it as Latin-1 loses nothing.
 */
function isLatin1Text(text) {
  for (let index = 0; index < text.length; index += 1) {
    if (!isLatin1TextCode(text.charCodeAt(index))) return false
  }
  return true
}

/**
 * Latin-1 bytes of text that `isLatin1Text` accepted.
 * @param text - representable text.
 * @returns one byte per character.
 */
function latin1BytesOf(text) {
  const bytes = new Uint8Array(text.length)
  for (let index = 0; index < text.length; index += 1) bytes[index] = text.charCodeAt(index)
  return bytes
}

/**
 * Latin-1 bytes of text that is not representable, for a caller that forced
 * `tEXt`: every character Latin-1 cannot spell becomes one `?`, one per character
 * rather than one per code unit, so invalid bytes are never produced.
 * @param text - the text to transliterate.
 * @returns the closest legal Latin-1 spelling.
 */
function foldedLatin1BytesOf(text) {
  const bytes = []
  for (const character of text) {
    const code = character.codePointAt(0)
    bytes.push(code <= 0xff && isLatin1TextCode(code) ? code : 0x3f)
  }
  return Uint8Array.from(bytes)
}

/**
 * UTF-8 bytes of `iTXt` text, minus the controls no reader should ever see.
 * @param text - text whose newlines are already folded.
 * @returns its UTF-8 encoding, code points kept whole.
 */
function utf8BytesOf(text) {
  let kept = ''
  for (const character of text) {
    if (isUtf8TextCode(character.codePointAt(0))) kept += character
  }
  return Buffer.from(kept, 'utf8')
}

/**
 * Validate and encode a text keyword.
 *
 * Nothing is repaired here: a keyword is an identifier, and quietly rewriting an
 * illegal one would let two callers collide on a keyword neither of them chose.
 * The keyword field is Latin-1 in `iTXt` as well as in `tEXt`, so a Unicode
 * keyword has nowhere to go and is refused rather than transliterated.
 * @param keyword - the candidate keyword.
 * @returns its Latin-1 bytes, or undefined when it is not a legal keyword.
 */
function encodeKeyword(keyword) {
  if (typeof keyword !== 'string') return undefined
  if (keyword.length === 0 || keyword.length > TEXT_LIMITS.keywordBytes) return undefined
  if (keyword.startsWith(' ') || keyword.endsWith(' ') || keyword.includes('  ')) return undefined
  const bytes = new Uint8Array(keyword.length)
  for (let index = 0; index < keyword.length; index += 1) {
    const code = keyword.charCodeAt(index)
    if (code > 0xff) return undefined
    if (code === 0xa0) return undefined
    const printable = (code >= 0x20 && code <= 0x7e) || (code >= 0xa1 && code <= 0xff)
    if (!printable) return undefined
    bytes[index] = code
  }
  return bytes
}

/**
 * Build one complete text chunk, CRC included.
 * @param type - `'tEXt'` or `'iTXt'`.
 * @param keywordBytes - an already validated keyword.
 * @param bodyBytes - everything after the keyword separator: the text itself, or
 *   the `iTXt` header fields followed by it.
 * @returns the length, type, data, and CRC bytes of one chunk.
 */
function buildTextChunk(type, keywordBytes, bodyBytes) {
  const dataLength = keywordBytes.length + 1 + bodyBytes.length
  const chunk = new Uint8Array(dataLength + 12)
  writeUInt32(chunk, 0, dataLength)
  for (let index = 0; index < 4; index += 1) chunk[4 + index] = type.charCodeAt(index)
  chunk.set(keywordBytes, 8)
  chunk[8 + keywordBytes.length] = 0
  chunk.set(bodyBytes, 9 + keywordBytes.length)
  writeUInt32(chunk, dataLength + 8, crc32(chunk, 4, dataLength + 8))
  return chunk
}

/**
 * Choose the chunk type one value belongs in, and encode it.
 * @param text - text whose newlines are already folded.
 * @param forced - a chunk type the caller demanded, or null to choose.
 * @returns `{ type, body, textSize }`, where `body` is everything after the
 *   keyword separator, and `textSize` is the encoded text alone, so a limit on
 *   value length is not charged for the `iTXt` header fields.
 */
function encodeValue(text, forced) {
  if (forced === null && isLatin1Text(text)) {
    return { type: TEXT_CHUNK, body: latin1BytesOf(text), textSize: text.length }
  }
  if (forced === TEXT_CHUNK) {
    const body = isLatin1Text(text) ? latin1BytesOf(text) : foldedLatin1BytesOf(text)
    return { type: TEXT_CHUNK, body, textSize: body.length }
  }
  const encoded = utf8BytesOf(text)
  return {
    type: INTERNATIONAL_CHUNK,
    body: Buffer.concat([ITXt_PLAIN_HEADER, encoded]),
    textSize: encoded.length,
  }
}

/**
 * Accept the three shapes a caller plausibly means by "metadata".
 * @param entries - `{ keyword, value }` objects, `[keyword, value]` pairs, or a
 *   plain object mapping keywords to values.
 * @param results - the report to append a `bad-entries` row to when `entries` is
 *   neither an array nor an object.
 * @returns the requested pairs in caller order, with null standing for an element
 *   that is not an entry at all, so the report keeps the caller's ordering.
 */
function entryPairs(entries, results) {
  if (Array.isArray(entries)) {
    return entries.map((entry) => {
      if (Array.isArray(entry)) return [entry[0], entry[1]]
      if (entry !== null && typeof entry === 'object') return [entry.keyword, entry.value]
      return null
    })
  }
  if (entries !== null && typeof entries === 'object') return Object.entries(entries)
  results.push({ keyword: '', status: 'skipped', reason: 'bad-entries' })
  return []
}

/**
 * Coerce one entry value to text. Only strings and the primitives that have one
 * obvious spelling are accepted; a missing value is a caller mistake, not an
 * empty string.
 * @param value - the value as given.
 * @returns the text, or null when there is no value to write.
 */
function valueText(value) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  return null
}

/**
 * One row per entry the caller asked for, in the order it asked.
 *
 * @typedef {object} TextEntryResult
 * @property {string} keyword - the keyword as given ('' when there was none).
 * @property {'written'|'replaced'|'skipped'} status - what happened to it.
 * @property {string|null} reason - null on success, otherwise one of
 *   `not-png` (bytes were not a PNG this writer may splice), `bad-input` (the
 *   bytes argument was not bytes at all), `bad-entries`, `bad-entry`,
 *   `bad-keyword`, `missing-value`, `value-too-large` (over `maxValueBytes`),
 *   `over-budget` (over `maxAddedBytes`), or `superseded` (the same keyword came
 *   again later in the same call, and the last spelling wins).
 *
 * The chunk type a successful row ended up using is not reported here; read it
 * back with `readTextChunks`, which names the chunk every value came from.
 */

/**
 * Embed text metadata and report what each entry did.
 *
 * Chunk choice: a value that is already legal Latin-1 goes to `tEXt`; a value
 * with anything else in it goes to uncompressed `iTXt`, so a Cyrillic prompt
 * survives intact. A keyword already present in the other text chunk type is
 * rewritten in place as the type this value needs, and any duplicate of it is
 * dropped, because readers treat `tEXt` and `iTXt` of one keyword as one value.
 *
 * Limits: a keyword must already be a legal keyword (1..79 Latin-1 bytes,
 * printable, no leading, trailing, or consecutive spaces, no NBSP); one value may
 * be at most `options.maxValueBytes` or `TEXT_LIMITS.valueBytes` bytes long after
 * encoding — one byte per character in `tEXt`, up to four in `iTXt`; and the
 * growth of the file is capped at `options.maxAddedBytes` or
 * `TEXT_LIMITS.addedBytes`. Growth is counted as `new chunk size - old chunk
 * size` for a replacement and as the whole chunk size for an insertion, clamped at
 * zero, and entries are charged in the order given — so an entry that no longer
 * fits is skipped, never trimmed.
 * @param data - the image bytes as `Uint8Array`, `Buffer`, or `ArrayBuffer`.
 * @param entries - `{ keyword, value }` objects, `[keyword, value]` pairs, or a
 *   plain object mapping keywords to values.
 * @param options - `{ maxValueBytes?, maxAddedBytes?, chunk? }` to tighten the
 *   defaults. `chunk` forces a type for every entry: `'text'` (or `'tEXt'`) keeps
 *   everything Latin-1, with characters Latin-1 cannot spell written as `?`, and
 *   `'international'` (or `'iTXt'`) keeps everything UTF-8. Left alone, the type
 *   is chosen per value as described above; `maxAddedBytes: 0` turns writing off
 *   without an error.
 * @returns `{ data, results }` where `data` is the new bytes, or the value that
 *   was passed in whenever nothing was written, and `results` is one
 *   {@link TextEntryResult} per entry.
 */
export function writeTextChunks(data, entries, options = {}) {
  const results = []
  const pairs = entryPairs(entries, results)
  const bytes = asBytes(data)
  const parsed = bytes === undefined ? undefined : parseChunks(bytes)
  const unusable = bytes === undefined ? 'bad-input' : parsed === undefined ? 'not-png' : null

  const requested = String(options.chunk ?? '').toLowerCase()
  const forced = requested === 'text'
    ? TEXT_CHUNK
    : requested === 'international' || requested === 'itxt'
      ? INTERNATIONAL_CHUNK
      : null

  const valueLimit = Number.isFinite(options.maxValueBytes) && options.maxValueBytes > 0
    ? Math.floor(options.maxValueBytes)
    : TEXT_LIMITS.valueBytes
  const addedLimit = Number.isFinite(options.maxAddedBytes) && options.maxAddedBytes >= 0
    ? Math.floor(options.maxAddedBytes)
    : TEXT_LIMITS.addedBytes

  /** Planned writes in caller order, each holding its own report row. */
  const planned = []
  /** Exact keyword -> planned write, so a repeated keyword keeps one slot. */
  const byKeyword = new Map()

  for (const pair of pairs) {
    if (pair === null) {
      results.push({ keyword: '', status: 'skipped', reason: 'bad-entry' })
      continue
    }
    const [keyword, raw] = pair
    const report = {
      keyword: typeof keyword === 'string' ? keyword : String(keyword ?? ''),
      status: 'skipped',
      reason: unusable,
    }
    results.push(report)
    if (unusable !== null) continue

    const keywordBytes = encodeKeyword(keyword)
    if (keywordBytes === undefined) {
      report.reason = 'bad-keyword'
      continue
    }
    const text = valueText(raw)
    if (text === null) {
      report.reason = 'missing-value'
      continue
    }
    const value = encodeValue(normalizeNewlines(text), forced)
    if (value.textSize > valueLimit) {
      report.reason = 'value-too-large'
      continue
    }

    const key = latin1(keywordBytes, 0, keywordBytes.length)
    const earlier = byKeyword.get(key)
    if (earlier !== undefined) {
      earlier.report.status = 'skipped'
      earlier.report.reason = 'superseded'
      planned.splice(planned.indexOf(earlier), 1)
    }
    const write = { key, keywordBytes, type: value.type, body: value.body, report }
    byKeyword.set(key, write)
    planned.push(write)
  }

  if (parsed === undefined || planned.length === 0) return { data, results }

  /** Every existing text chunk per keyword, in file order, both chunk types. */
  const existing = new Map()
  for (const [index, chunk] of parsed.chunks.entries()) {
    if (!READABLE_TYPES.has(chunk.type)) continue
    const end = chunk.dataStart + chunk.length
    const nul = findNull(bytes, chunk.dataStart, end)
    const keyword = latin1(bytes, chunk.dataStart, nul === -1 ? end : nul)
    const matches = existing.get(keyword)
    if (matches === undefined) existing.set(keyword, [index])
    else matches.push(index)
  }

  /** Chunk index -> replacement bytes. */
  const replacements = new Map()
  /** Chunk indexes of duplicate text chunks dropped along the way. */
  const dropped = new Set()
  /** Bytes for keywords the file did not have yet. */
  const inserted = []
  let added = 0

  for (const write of planned) {
    const chunk = buildTextChunk(write.type, write.keywordBytes, write.body)
    const matches = existing.get(write.key) ?? []
    const previous = matches.length === 0 ? 0 : parsed.chunks[matches[0]].length + 12
    const growth = Math.max(0, chunk.length - previous)
    if (growth > addedLimit - added) {
      write.report.reason = 'over-budget'
      continue
    }
    added += growth
    if (matches.length > 0) {
      // Keep the first position so the file's own layout survives this rewrite —
      // neither text chunk type has an ordering constraint, so switching types
      // in place is legal — and drop the rest: one chunk per keyword is what
      // every reader expects.
      replacements.set(matches[0], chunk)
      for (const index of matches.slice(1)) dropped.add(index)
      write.report.status = 'replaced'
    } else {
      inserted.push(chunk)
      write.report.status = 'written'
    }
  }

  if (replacements.size === 0 && dropped.size === 0 && inserted.length === 0) {
    return { data, results }
  }

  const segments = [bytes.subarray(0, SIGNATURE.length)]
  let total = SIGNATURE.length
  for (const [index, chunk] of parsed.chunks.entries()) {
    if (index === parsed.insertBefore) {
      for (const fresh of inserted) {
        segments.push(fresh)
        total += fresh.length
      }
    }
    if (dropped.has(index)) continue
    const fresh = replacements.get(index)
    const segment = fresh ?? bytes.subarray(chunk.start, chunk.end)
    segments.push(segment)
    total += segment.length
  }
  // Junk appended after IEND is preserved verbatim, and stays last.
  if (parsed.trailerStart < bytes.length) {
    const trailer = bytes.subarray(parsed.trailerStart)
    segments.push(trailer)
    total += trailer.length
  }

  const out = new Uint8Array(total)
  let cursor = 0
  for (const segment of segments) {
    out.set(segment, cursor)
    cursor += segment.length
  }
  return { data: out, results }
}

/**
 * Embed text metadata into a PNG, choosing `tEXt` or `iTXt` per value.
 * @param data - the image bytes as `Uint8Array`, `Buffer`, or `ArrayBuffer`.
 * @param entries - `{ keyword, value }` objects, `[keyword, value]` pairs, or a
 *   plain object mapping keywords to values.
 * @param options - `{ maxValueBytes?, maxAddedBytes?, chunk? }`; see
 *   `writeTextChunks`. Omit it to keep Latin-1 values in `tEXt` and store anything
 *   else as uncompressed UTF-8 `iTXt`.
 * @returns the annotated PNG, or `data` itself — same object, unchanged — when
 *   the bytes are not a PNG, when `entries` is empty, or when every entry was
 *   rejected. It never throws and never rewrites a byte it was not asked to.
 *   Per-entry outcomes, including the size limits, are only visible through
 *   `writeTextChunks`.
 */
export function embedTextChunks(data, entries, options = {}) {
  return writeTextChunks(data, entries, options).data
}
