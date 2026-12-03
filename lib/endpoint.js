/**
 * Pure endpoint and profile math for primoart-image-gen.
 *
 * Real providers hang the image routes off wildly different roots: a plain
 * `https://api.openai.com/v1`, a bare host, a gateway behind a path prefix such
 * as `http://gpu.lan:4000/image-api/v1`, or the full generations endpoint. This
 * module turns whatever was configured into the URL to POST to, and merges named
 * provider profiles over the plugin defaults, so `index.js` only deals with a
 * single flat shape.
 *
 * @module lib/endpoint
 */

/** Suffixes appended to a base URL for each operation. */
const OPERATION_PATHS = {
  generate: '/images/generations',
  edit: '/images/edits',
}

/** Named keys accepted in the `providers` config entry. */
const PROFILE_FIELDS = ['baseUrl', 'model', 'apiKeyRef', 'responseFormat', 'defaultSize', 'outputDir']

/**
 * Build the request URL for one operation.
 * @param baseUrl - `.../v1`, a bare host, or a full `.../images/generations` endpoint.
 * @param operation - `generate` or `edit`.
 * @returns the absolute URL to POST to.
 */
export function resolveEndpoint(baseUrl, operation = 'generate') {
  const suffix = OPERATION_PATHS[operation]
  if (suffix === undefined) {
    throw new RangeError(`lib/endpoint: unknown operation "${operation}"`)
  }
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '')
  if (base === '') throw new RangeError('lib/endpoint: baseUrl is empty')
  // A configured generation endpoint is rewritten for edits instead of appending a
  // second path segment, because gateways rarely host both under different roots.
  for (const other of Object.values(OPERATION_PATHS)) {
    if (base.endsWith(other)) {
      return operation === 'generate' ? base : base.slice(0, -other.length) + suffix
    }
  }
  if (/\/v\d+$/.test(base)) return `${base}${suffix}`
  return `${base}/v1${suffix}`
}

/**
 * Derive the `GET /models` URL, which lives at the API root rather than the
 * image path, so a configured `.../image-api/v1` becomes `.../image-api/v1/models`.
 * @param baseUrl - the same value accepted by `resolveEndpoint`.
 * @returns the model-list URL, or an empty string when nothing sensible can be derived.
 */
export function resolveModelsUrl(baseUrl) {
  let base = String(baseUrl ?? '').trim().replace(/\/+$/, '')
  if (base === '') return ''
  for (const path of Object.values(OPERATION_PATHS)) {
    if (base.endsWith(path)) base = base.slice(0, -path.length)
  }
  return `${base}/models`
}

/**
 * Names of the configured provider profiles, in configuration order.
 * @param providers - the `providers` config array.
 * @returns an array of names; entries without a name are skipped.
 */
export function profileNames(providers) {
  if (!Array.isArray(providers)) return []
  return providers.map(entry => String(entry?.name ?? '').trim()).filter(name => name !== '')
}

/**
 * Merge one provider profile over the plugin defaults.
 *
 * An empty `wanted` name selects the first profile when any exist, so a setup
 * with several providers still works when a call does not name one. Unknown
 * names raise a message that lists what is available, because a typo in a tool
 * argument is otherwise indistinguishable from a broken endpoint.
 *
 * @param config - flat plugin configuration (the defaults).
 * @param providers - the `providers` config array.
 * @param wanted - the requested profile name, or empty for the default.
 * @returns a flat shape with `baseUrl`, `model`, `apiKeyRef`, `responseFormat`,
 * `defaultSize`, `outputDir`, plus the resolved profile `name`.
 */
export function resolveProfile(config, providers, wanted = '') {
  const base = {
    name: '',
    baseUrl: String(config?.baseUrl ?? '').trim(),
    model: String(config?.model ?? '').trim(),
    apiKeyRef: String(config?.apiKeyRef ?? '').trim(),
    responseFormat: String(config?.responseFormat ?? 'auto').trim(),
    defaultSize: String(config?.defaultSize ?? '').trim(),
    outputDir: String(config?.outputDir ?? '').trim(),
  }
  const list = Array.isArray(providers) ? providers : []
  const named = profileNames(list)
  const request = String(wanted ?? '').trim()
  if (list.length === 0) {
    if (request !== '') {
      throw new RangeError(`primoart-image-gen: there are no provider profiles to select "${request}" from`)
    }
    return base
  }
  const chosen = request === ''
    ? list.find(entry => String(entry?.name ?? '').trim() !== '')
    : list.find(entry => String(entry?.name ?? '').trim() === request)
  if (chosen === undefined) {
    throw new RangeError(
      `primoart-image-gen: no provider profile named "${request}". `
        + `Configured profiles: ${named.length > 0 ? named.join(', ') : '(none named)'}.`,
    )
  }
  const merged = { ...base, name: String(chosen.name ?? '').trim() }
  for (const field of PROFILE_FIELDS) {
    const value = chosen[field]
    if (value === undefined || value === null) continue
    // An explicitly empty value means "omit this field", so it overrides the
    // default instead of being skipped; only an absent key inherits.
    merged[field] = String(value).trim()
  }
  return merged
}

export { OPERATION_PATHS, PROFILE_FIELDS }
