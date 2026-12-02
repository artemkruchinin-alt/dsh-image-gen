/**
 * The one place that turns a durable attachment reference into a tool-output
 * image block.
 *
 * The harness re-verifies every stored image when it replays conversation
 * history: it hashes the stored object, re-derives its media type and intrinsic
 * size from those bytes, and compares all four fields against the reference
 * that was written into the transcript. A block that carries any other value —
 * usually the type and byte length of the bytes *before* normalization — makes
 * that check fail, and because the bad reference is already persisted, every
 * later turn in that Session dies before the model is even called. So the
 * reference the store hands back is copied verbatim; nothing else is trusted.
 *
 * @module attachment
 */

/** The four fields the harness verifies against the stored object. */
const VERIFIED_FIELDS = Object.freeze(['mediaType', 'bytes', 'width', 'height'])

/**
 * Build the `attachment` object for one published image.
 *
 * @param ref - the reference returned by the attachment store, or `null` when
 *   no store is mounted and the image stayed file-only.
 * @param displayName - optional basename shown in the transcript; it is display
 *   metadata and never part of the verified set.
 * @returns a plain object carrying exactly the store's fields, or `null`.
 * @throws {TypeError} when a field the harness verifies is missing, so a
 *   half-filled reference fails at generation time instead of bricking a
 *   Session later.
 */
export function attachmentBlock (ref, displayName) {
  if (ref === null || ref === undefined) return null
  if (typeof ref.attachmentId !== 'string' || ref.attachmentId === '') {
    throw new TypeError('attachment reference has no attachmentId')
  }
  const block = {}
  for (const field of VERIFIED_FIELDS) {
    const value = ref[field]
    if (value === undefined || value === null || value === '') {
      throw new TypeError(`attachment reference is missing "${field}"; it cannot be verified on replay`)
    }
    block[field] = value
  }
  block.attachmentId = ref.attachmentId
  if (ref.originalDimensions !== undefined) block.originalDimensions = ref.originalDimensions
  if (typeof displayName === 'string' && displayName !== '') block.name = displayName
  return block
}

/**
 * Say whether normalization changed the stored bytes from what was saved to the
 * workspace, phrased for a tool-output line.
 *
 * @param fileMediaType - media type of the bytes written into the workspace.
 * @param fileBytes - byte length of those bytes.
 * @param ref - the store's reference, or `null`.
 * @returns a parenthetical hint, or an empty string when nothing changed.
 */
export function normalizationHint (fileMediaType, fileBytes, ref) {
  if (ref === null || ref === undefined) return ''
  if (ref.mediaType === fileMediaType && ref.bytes === fileBytes) return ''
  return ` (conversation copy re-normalized to ${ref.mediaType}, ${ref.bytes} bytes)`
}
