/**
 * Pure planning layer behind `generate_image`.
 *
 * The endpoint in use rejects anything but `n: 1`, so a call that asks for
 * several images cannot be one request any more: it has to fan out into several
 * single-image requests, optionally spread across several models for comparison.
 * Deciding *what* to request is kept apart from *doing* it — this module turns
 * tool arguments into an ordered work matrix and never touches the network, the
 * filesystem, or a clock, while `index.js` keeps the fetching, saving, and
 * cancellation. The split exists so the awkward rules (who wins between `model`
 * and `models`, how a cap is applied, what counts as nonsense) are testable
 * without a provider and without stubbing anything.
 *
 * @module primoart-dsh-image-gen/lib/batch
 */

/** Budgets a call gets when it does not ask for its own. */
export const PLAN_DEFAULTS = { maxImages: 8, limitPerModel: 4 }

/** Longest model-derived label, so a label stays usable as a file stem. */
const LABEL_MAX_CHARS = 48

/**
 * @typedef {object} PlannedJob
 * @property {string} model - the model this one request goes to.
 * @property {number} slot - 1-based position of this job within its own model.
 * @property {string} label - short stable name for tool output and file stems.
 * @property {number} requestN - always 1; the provider rejects any other value,
 *   and the field stays explicit so the executor never has to guess it.
 */

/**
 * @typedef {object} WorkPlan
 * @property {PlannedJob[]} jobs - ordered work matrix, never empty.
 * @property {string | null} truncated - why jobs were dropped, or null when the
 *   whole request fit.
 * @property {string[]} modelsUsed - distinct models that got at least one job,
 *   in the order the caller listed them.
 */

/**
 * Render a rejected argument compactly inside an error message.
 * @param value - whatever the caller passed.
 * @returns a short phrase that tells a model what it actually sent.
 */
function show(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'an array'
  if (typeof value === 'string') return `"${value.length > 40 ? `${value.slice(0, 40)}…` : value}"`
  return typeof value
}

/**
 * Pick the model list a plan is built on.
 *
 * Blank entries are dropped instead of rejected: an empty string carries no
 * intent, so it cannot hide the configured default. A non-string entry is a
 * caller bug, not noise, and is reported by index. Entries are compared exactly
 * because providers treat ids such as case and punctuation as meaningful.
 *
 * @param model - optional single model name; may be empty.
 * @param models - optional list of model names; wins over `model` when usable.
 * @returns the distinct model names to spread work over, in caller order.
 */
function selectModels(model, models) {
  if (model !== undefined && model !== null && typeof model !== 'string') {
    throw new RangeError(`primoart-image-gen: \`model\` must be a string or omitted (got ${show(model)})`)
  }
  if (models !== undefined && models !== null) {
    if (!Array.isArray(models)) {
      throw new RangeError(
        `primoart-image-gen: \`models\` must be an array of model names (got ${show(models)}); omit it to use \`model\``,
      )
    }
    const picked = []
    for (const [index, entry] of models.entries()) {
      if (typeof entry !== 'string') {
        throw new RangeError(
          `primoart-image-gen: models[${index}] is ${show(entry)}, not a model name; pass strings like "flux3-image-klein"`,
        )
      }
      const name = entry.trim()
      if (name === '') continue
      if (!picked.includes(name)) picked.push(name)
    }
    if (picked.length > 0) return picked
  }
  const single = typeof model === 'string' ? model.trim() : ''
  if (single !== '') return [single]
  throw new RangeError(
    'primoart-image-gen: no image model to plan with: pass a non-empty `model`, list names in `models`, '
      + 'or set `model` in the primoart-image-gen plugin configuration',
  )
}

/**
 * Validate a budget knob that has to be a positive whole number.
 * @param value - the caller's override, after the signature default.
 * @param option - the option name, for the message.
 * @returns the validated integer.
 */
function positiveCount(value, option) {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(
      `primoart-image-gen: \`${option}\` must be an integer of at least 1 (got ${show(value)}); `
        + 'a budget below 1 can never admit a single image',
    )
  }
  return value
}

/**
 * Turn tool arguments into the requests a single call should make.
 *
 * Ordering is slot-major round-robin — first image of every model, then second
 * image of every model — so a run cut short by `maxImages` still compares all
 * the models the caller asked about instead of finishing one model first. Size
 * problems are answered with truncation and a note; only inputs that cannot be
 * interpreted at all are thrown, because a model reading the result can act on
 * "you got 8 of 12" far better than on an exception.
 *
 * @param options - the planning arguments.
 * @param options.model - single model name; may be empty or omitted.
 * @param options.models - optional list of model names; wins over `model`.
 * @param options.n - slots to ask each model for, 1..`limitPerModel`.
 * @param options.maxImages - hard ceiling on the total number of jobs.
 * @param options.limitPerModel - the largest `n` accepted per model.
 * @returns {WorkPlan} the ordered plan, a truncation note, and the covered models.
 * @throws {RangeError} when no model is available, when `n` is outside
 *   1..`limitPerModel`, when a model entry is not a string, or when a budget
 *   knob is not a positive integer.
 */
export function planWork({
  model,
  models,
  n: slots = 1,
  maxImages = PLAN_DEFAULTS.maxImages,
  limitPerModel = PLAN_DEFAULTS.limitPerModel,
} = {}) {
  const budget = positiveCount(maxImages, 'maxImages')
  const perModelLimit = positiveCount(limitPerModel, 'limitPerModel')
  const chosen = selectModels(model, models)

  if (!Number.isInteger(slots) || slots < 1 || slots > perModelLimit) {
    throw new RangeError(
      `primoart-image-gen: \`n\` must be an integer between 1 and ${perModelLimit} (got ${show(slots)}); `
        + 'ask for more variety by adding models, or raise `limitPerModel` only if the endpoint really allows it',
    )
  }

  const wanted = chosen.length * slots
  const kept = []
  for (let slot = 1; slot <= slots && kept.length < budget; slot += 1) {
    for (const name of chosen) {
      if (kept.length >= budget) break
      kept.push({ model: name, slot })
    }
  }

  // Labels depend on how many jobs a model actually keeps, so they are computed
  // after the cap: a model truncated down to one image needs no slot suffix.
  const counts = new Map()
  for (const entry of kept) counts.set(entry.model, (counts.get(entry.model) ?? 0) + 1)

  const jobs = kept.map(entry => ({
    model: entry.model,
    slot: entry.slot,
    label: labelJob({ model: entry.model, slot: entry.slot, total: counts.get(entry.model) }),
    requestN: 1,
  }))

  const modelsUsed = chosen.filter(name => counts.has(name))
  const dropped = wanted - kept.length
  let truncated = null
  if (dropped > 0) {
    const skipped = chosen.filter(name => !counts.has(name))
    const covered = skipped.length === 0
      ? '.'
      : `; ${skipped.length === 1 ? '1 model' : `${skipped.length} models`} never got a slot `
        + `(${skipped.join(', ')}), so ask for fewer images per model to keep every model in the run.`
    truncated = `dropped ${dropped} of ${wanted} requested images because \`maxImages\` is ${budget}, `
      + `so the later slots were cut${covered}`
  }
  return { jobs, truncated, modelsUsed }
}

/**
 * Reduce a model id to one safe label fragment.
 * @param raw - the model id as the caller wrote it.
 * @returns a non-empty stem that is safe in a path and short enough to read.
 */
function labelStem(raw) {
  const cleaned = String(raw)
    .normalize('NFKD')
    // Separators become dashes rather than vanishing, so the label still reads
    // like the model id it came from.
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/[^\p{L}\p{N}._+-]+/gu, '')
    .replace(/-{2,}/g, '-')
    .replace(/^[.-]+/, '')
    .slice(0, LABEL_MAX_CHARS)
    // A cut can land on a dot or a dash; a trailing one reads as a slot suffix.
    .replace(/[.-]+$/, '')
  return cleaned === '' ? 'image' : cleaned
}

/**
 * Name one job for tool output and file stems.
 *
 * Only slots after the first are numbered, so the first image of a model keeps
 * the bare model id — `flux3-image-klein` — and its later variants read
 * `flux3-image-klein-2`, `flux3-image-klein-3`. That keeps the plain case, and
 * the image a model would show first, free of noise. A model id that already
 * ends in a number can therefore collide with another model's suffixed label;
 * the executor picks free filenames anyway, and a short label matters more.
 *
 * @param job - the job to name.
 * @param job.model - the model id to base the label on.
 * @param job.slot - the 1-based slot being named.
 * @param job.total - how many slots this model has in the plan.
 * @returns the label, safe to use as a file stem.
 * @throws {RangeError} on a non-string model or a nonsensical slot or total.
 */
export function labelJob({ model, slot, total }) {
  if (typeof model !== 'string') {
    throw new RangeError(`primoart-image-gen: labelJob needs a string \`model\` (got ${show(model)})`)
  }
  if (!Number.isInteger(slot) || slot < 1) {
    throw new RangeError(`primoart-image-gen: labelJob needs a \`slot\` of 1 or more (got ${show(slot)})`)
  }
  if (!Number.isInteger(total) || total < 1) {
    throw new RangeError(`primoart-image-gen: labelJob needs a \`total\` of 1 or more (got ${show(total)})`)
  }
  const base = labelStem(model)
  return total > 1 && slot > 1 ? `${base}-${slot}` : base
}

/**
 * Count one noun the way the sentence reads best.
 * @param count - how many there are.
 * @param noun - the singular noun.
 * @returns `count noun` with the plural added when needed.
 */
function counted(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

/**
 * One line for the model to read before the work starts.
 * @param plan - a plan from {@link planWork}.
 * @returns e.g. `planned 6 images across 2 models (flux3-image-klein, qwen-image-2.1-turbo), 3 each`.
 *   An uneven plan names the counts next to each model instead, and a plan that
 *   lost jobs ends with the truncation note.
 * @throws {RangeError} when handed something that is not a plan.
 */
export function summarizePlan(plan) {
  const jobs = plan?.jobs
  if (!Array.isArray(jobs)) {
    throw new RangeError(`primoart-image-gen: summarizePlan wants a plan from planWork() (got ${show(plan)})`)
  }
  if (jobs.length === 0) return 'planned 0 images: nothing to generate'

  const counts = new Map()
  for (const job of jobs) counts.set(job.model, (counts.get(job.model) ?? 0) + 1)
  const values = [...counts.values()]
  const uniform = values.every(value => value === values[0])
  const listed = uniform || counts.size === 1
    ? [...counts.keys()].join(', ')
    : [...counts].map(([name, value]) => `${name}: ${value}`).join(', ')
  const each = uniform && counts.size > 1 ? `, ${values[0]} each` : ''
  const truncated = typeof plan.truncated === 'string' && plan.truncated !== '' ? `; ${plan.truncated}` : ''
  return `planned ${counted(jobs.length, 'image')} across ${counted(counts.size, 'model')} (${listed})${each}${truncated}`
}
