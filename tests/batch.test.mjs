/**
 * Unit tests for the pure planner in `lib/batch.js`.
 *
 * Nothing here touches the network or the filesystem, so the whole matrix of
 * arguments is covered directly. Run with `node --test tests/batch.test.mjs`.
 *
 * @module tests/batch
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { PLAN_DEFAULTS, labelJob, planWork, summarizePlan } from '../lib/batch.js'

/** Compact view of a plan for comparison: `model#slot -> label`.
 * @param plan - a plan from planWork().
 * @returns one string per job, in plan order.
 */
function matrix(plan) {
  return plan.jobs.map(job => `${job.model}#${job.slot} ${job.label}`)
}

/** Assert the invariants every plan must hold, whatever produced it.
 * @param plan - a plan from planWork().
 * @returns void.
 */
function assertWellFormed(plan) {
  assert.ok(Array.isArray(plan.jobs))
  assert.ok(Array.isArray(plan.modelsUsed))
  for (const job of plan.jobs) {
    assert.equal(job.requestN, 1, 'every job is one request; the endpoint rejects n > 1')
    assert.equal(typeof job.model, 'string')
    assert.equal(typeof job.slot, 'number')
    assert.equal(typeof job.label, 'string')
    assert.ok(job.label.length > 0)
  }
  assert.equal(new Set(plan.jobs.map(job => `${job.model}#${job.slot}`)).size, plan.jobs.length, 'jobs are unique')
  // Round-robin makes the first appearance of each model in `jobs` its document
  // order, so `modelsUsed` and this derivation have to agree.
  assert.deepEqual(plan.modelsUsed, [...new Set(plan.jobs.map(job => job.model))])
}

const FLUX = 'flux3-image-klein'
const QWEN = 'qwen-image-2.1-turbo'

const shapes = [
  {
    name: 'one model, one slot',
    args: { model: FLUX },
    want: [`${FLUX}#1 ${FLUX}`],
    modelsUsed: [FLUX],
  },
  {
    name: 'one model, three slots numbers every label after the first',
    args: { model: FLUX, n: 3 },
    want: [`${FLUX}#1 ${FLUX}`, `${FLUX}#2 ${FLUX}-2`, `${FLUX}#3 ${FLUX}-3`],
    modelsUsed: [FLUX],
  },
  {
    name: 'two models, two slots interleave by slot',
    args: { model: '', models: [FLUX, QWEN], n: 2 },
    want: [
      `${FLUX}#1 ${FLUX}`,
      `${QWEN}#1 ${QWEN}`,
      `${FLUX}#2 ${FLUX}-2`,
      `${QWEN}#2 ${QWEN}-2`,
    ],
    modelsUsed: [FLUX, QWEN],
  },
]

for (const row of shapes) {
  test(`planWork: ${row.name}`, () => {
    const plan = planWork(row.args)
    assertWellFormed(plan)
    assert.deepEqual(matrix(plan), row.want)
    assert.deepEqual(plan.modelsUsed, row.modelsUsed)
    assert.equal(plan.truncated, null, 'a plan that fits carries no note')
  })
}

const selections = [
  {
    name: 'duplicates and blanks collapse to the first occurrence',
    args: { model: '', models: [FLUX, '', FLUX, '   ', ` ${QWEN} `, QWEN], n: 1 },
    modelsUsed: [FLUX, QWEN],
    jobs: 2,
  },
  {
    name: 'models wins over model',
    args: { model: FLUX, models: [QWEN], n: 1 },
    modelsUsed: [QWEN],
    jobs: 1,
  },
  {
    name: 'an all-blank models list cannot hide model',
    args: { model: FLUX, models: ['', '   '], n: 1 },
    modelsUsed: [FLUX],
    jobs: 1,
  },
  {
    name: 'an empty models list falls back to model',
    args: { model: FLUX, models: [], n: 2 },
    modelsUsed: [FLUX],
    jobs: 2,
  },
]

for (const row of selections) {
  test(`planWork: ${row.name}`, () => {
    const plan = planWork(row.args)
    assertWellFormed(plan)
    assert.deepEqual(plan.modelsUsed, row.modelsUsed)
    assert.equal(plan.jobs.length, row.jobs)
  })
}

test('planWork: maxImages cuts later slots but still covers every model', () => {
  const plan = planWork({ models: ['m-a', 'm-b', 'm-c'], n: 4, maxImages: 8 })
  assertWellFormed(plan)
  assert.equal(plan.jobs.length, 8)
  assert.deepEqual(plan.modelsUsed, ['m-a', 'm-b', 'm-c'], 'every model still gets work')
  const counts = plan.jobs.reduce((acc, job) => acc.set(job.model, (acc.get(job.model) ?? 0) + 1), new Map())
  assert.deepEqual([...counts.values()], [3, 3, 2])
  assert.match(plan.truncated, /dropped 4 of 12/)
  assert.match(plan.truncated, /maxImages. is 8/)
  assert.deepEqual(matrix(plan), [
    'm-a#1 m-a', 'm-b#1 m-b', 'm-c#1 m-c',
    'm-a#2 m-a-2', 'm-b#2 m-b-2', 'm-c#2 m-c-2',
    'm-a#3 m-a-3', 'm-b#3 m-b-3',
  ])
})

test('planWork: a cap tighter than the model list names who got nothing', () => {
  const plan = planWork({ models: [FLUX, QWEN], n: 1, maxImages: 1 })
  assertWellFormed(plan)
  assert.deepEqual(plan.modelsUsed, [FLUX])
  assert.match(plan.truncated, /dropped 1 of 2/)
  assert.match(plan.truncated, /1 model never got a slot \(qwen-image-2\.1-turbo\)/)
})

test('planWork: limitPerModel raises the ceiling on n', () => {
  const plan = planWork({ model: FLUX, n: 6, limitPerModel: 6, maxImages: 8 })
  assert.equal(plan.jobs.length, 6)
  assert.equal(plan.truncated, null)
})

test('PLAN_DEFAULTS matches the budgets the tool advertises', () => {
  assert.deepEqual(PLAN_DEFAULTS, { maxImages: 8, limitPerModel: 4 })
})

const rejections = [
  { name: 'no model anywhere', args: {}, want: /no image model to plan with/ },
  { name: 'an empty model and no models', args: { model: '' }, want: /no image model to plan with/ },
  { name: 'empty model and empty models', args: { model: '', models: [] }, want: /no image model to plan with/ },
  { name: 'blanks in both places', args: { model: '  ', models: ['', ' '] }, want: /no image model to plan with/ },
  { name: 'n below 1', args: { model: FLUX, n: 0 }, want: /`n` must be an integer between 1 and 4/ },
  { name: 'n above limitPerModel', args: { model: FLUX, n: 5 }, want: /between 1 and 4/ },
  { name: 'a fractional n', args: { model: FLUX, n: 2.5 }, want: /got 2\.5/ },
  { name: 'a string n', args: { model: FLUX, n: '2' }, want: /got "2"/ },
  { name: 'a non-string model entry', args: { model: FLUX, models: [QWEN, 42] }, want: /models\[1\] is 42, not a model name/ },
  { name: 'a null model entry', args: { model: FLUX, models: [null] }, want: /models\[0\] is null, not a model name/ },
  { name: 'models that is not an array', args: { model: FLUX, models: QWEN }, want: /`models` must be an array/ },
  { name: 'a model that is not a string', args: { model: 7 }, want: /`model` must be a string or omitted \(got 7\)/ },
  { name: 'a zero maxImages', args: { model: FLUX, maxImages: 0 }, want: /`maxImages` must be an integer of at least 1/ },
  { name: 'a zero limitPerModel', args: { model: FLUX, limitPerModel: 0 }, want: /`limitPerModel` must be an integer/ },
]

for (const row of rejections) {
  test(`planWork rejects: ${row.name}`, () => {
    assert.throws(() => planWork(row.args), error => {
      assert.ok(error instanceof RangeError, 'planning failures are RangeError')
      assert.match(error.message, row.want)
      assert.match(error.message, /primoart-image-gen: /, 'the model sees which plugin spoke')
      return true
    })
  })
}

const labels = [
  { name: 'a single slot keeps the bare id', job: { model: FLUX, slot: 1, total: 1 }, want: FLUX },
  { name: 'a later slot is numbered', job: { model: QWEN, slot: 2, total: 3 }, want: `${QWEN}-2` },
  { name: 'the first slot stays bare inside a longer run', job: { model: FLUX, slot: 1, total: 3 }, want: FLUX },
  { name: 'dots in a version survive', job: { model: 'kandinsky-2.1', slot: 2, total: 2 }, want: 'kandinsky-2.1-2' },
  { name: 'spaces become dashes', job: { model: 'GPT Image 1', slot: 2, total: 2 }, want: 'GPT-Image-1-2' },
  { name: 'separators cannot escape', job: { model: 'vendor/flux klein', slot: 2, total: 2 }, want: 'vendor-flux-klein-2' },
  { name: 'device-hostile characters collapse', job: { model: 'flux:*.exe|"<>?|', slot: 1, total: 1 }, want: 'flux-.exe' },
  { name: 'an unusable id still yields a stem', job: { model: '  ...  ', slot: 1, total: 1 }, want: 'image' },
  {
    name: 'a long id is cut without a trailing separator',
    job: { model: `x${'-y'.repeat(60)}.`, slot: 1, total: 1 },
    want: `x${'-y'.repeat(23)}`,
  },
]

for (const row of labels) {
  test(`labelJob: ${row.name}`, () => {
    const label = labelJob(row.job)
    assert.equal(label, row.want)
    assert.equal(label.includes('/'), false)
    assert.equal(label.includes('\\'), false)
    assert.equal(/[\\/:*?"<>|]/.test(label), false, 'safe as a file stem on Windows and POSIX')
    assert.equal(/^\..*\.$/.test(label), false, 'no dot at either end')
    assert.ok(label.length <= 48 + 3, 'a label plus its slot suffix stays short')
  })
}

test('labelJob: a cut long id ends cleanly before the slot suffix', () => {
  const label = labelJob({ model: 'ab'.repeat(40), slot: 2, total: 2 })
  assert.equal(label, `${'ab'.repeat(24)}-2`)
  assert.equal(label.length, 50)
})

for (const [name, job, want] of [
  ['a non-string model', { model: 1, slot: 1, total: 1 }, /labelJob needs a string `model`/],
  ['a zero slot', { model: FLUX, slot: 0, total: 2 }, /`slot` of 1 or more/],
  ['a zero total', { model: FLUX, slot: 1, total: 0 }, /`total` of 1 or more/],
]) {
  test(`labelJob rejects: ${name}`, () => {
    assert.throws(() => labelJob(job), error => error instanceof RangeError && want.test(error.message))
  })
}

const summaries = [
  {
    name: 'an even plan reads the counts once',
    plan: planWork({ models: [FLUX, QWEN], n: 3 }),
    want: `planned 6 images across 2 models (${FLUX}, ${QWEN}), 3 each`,
  },
  {
    name: 'a single model is not described as a comparison',
    plan: planWork({ model: FLUX, n: 2 }),
    want: `planned 2 images across 1 model (${FLUX})`,
  },
  {
    name: 'one image reads as one image',
    plan: planWork({ model: FLUX }),
    want: `planned 1 image across 1 model (${FLUX})`,
  },
  {
    name: 'an uneven plan puts the counts next to each model',
    plan: planWork({ models: ['m-a', 'm-b', 'm-c'], n: 4, maxImages: 8 }),
    want: 'planned 8 images across 3 models (m-a: 3, m-b: 3, m-c: 2)'
      + '; dropped 4 of 12 requested images because `maxImages` is 8, so the later slots were cut.',
  },
]

for (const row of summaries) {
  test(`summarizePlan: ${row.name}`, () => {
    assert.equal(summarizePlan(row.plan), row.want)
  })
}

test('summarizePlan: a truncated plan carries the note', () => {
  const plan = planWork({ models: [FLUX, QWEN], n: 1, maxImages: 1 })
  const line = summarizePlan(plan)
  assert.match(line, /^planned 1 image across 1 model/)
  assert.ok(line.endsWith(plan.truncated), 'the note is carried verbatim')
  assert.match(plan.truncated, /dropped 1 of 2 requested images because `maxImages` is 1/)
  assert.match(plan.truncated, /1 model never got a slot \(qwen-image-2\.1-turbo\)/)
})

test('summarizePlan: an empty plan and a non-plan are handled', () => {
  assert.equal(summarizePlan({ jobs: [], truncated: null, modelsUsed: [] }), 'planned 0 images: nothing to generate')
  assert.throws(() => summarizePlan(undefined), RangeError)
  assert.throws(() => summarizePlan(undefined), /wants a plan from planWork/)
})
