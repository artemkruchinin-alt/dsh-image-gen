/**
 * Release gate for this bundle: refuses anything that must never leave a machine.
 *
 * Scans every tracked-shaped file (everything except `node_modules`, `.git`, and
 * this script) for API-key literals, bearer tokens, private local paths, and
 * secret-store values, then checks the release sheet: manifest and patch files
 * exist, every locale describes the tools this version actually ships, the agent
 * skill is present and shaped, and the changelog covers the declared version.
 * Exits non-zero with a `file:line` list on any hit.
 *
 * Run with `npm run check` before committing, packing, or publishing.
 *
 * @module tools/publish-check
 */

import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const skipDirs = new Set(['node_modules', '.git', '.dsh'])
const binary = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico'])

/** Patterns are assembled at runtime so this file cannot match itself. */
const rules = [
  { name: 'api key literal', source: '\\bs' + 'k[-_][A-Za-z0-9_-]{12,}' },
  { name: 'bearer token', source: '[Bb]earer\\s+[A-Za-z0-9._+/-]{20,}' },
  { name: 'private key block', source: '-----BEGIN [A-Z ]*PRIVATE KEY-----' },
  { name: 'windows user path', source: '[A-Za-z]:[\\\\/]+[Uu]sers[\\\\/]+[A-Za-z0-9._-]+' },
  { name: 'unix home path', source: '(?:/Users|/home)/[a-z0-9._-]{3,}' },
  { name: 'credential store value', source: '[Rr]efs:\\s*\\n?\\s+[A-Za-z0-9_]+:\\s*\\S' },
]
const compiled = rules.map(rule => ({ name: rule.name, re: new RegExp(rule.source, 'gm') }))

/** Documentation placeholders, so README examples are not reported as secrets. */
const placeholders = ['<', '>', 'your-', 'your_', 'changeme', 'example', 'placeholder', '...', '****']

/** Whether a match is obviously a placeholder rather than a real value.
 * @param text - the matched text.
 * @returns true when it should be ignored.
 */
function isPlaceholder(text) {
  const lower = text.toLowerCase()
  return placeholders.some(marker => lower.includes(marker))
}

/** Collect candidate text files under the package root.
 * @param directory - absolute directory to walk.
 * @returns absolute paths of files worth scanning.
 */
function walk(directory) {
  const found = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      if (!skipDirs.has(entry.name)) found.push(...walk(target))
      continue
    }
    if (target === fileURLToPath(import.meta.url)) continue
    if (binary.has(path.extname(target).toLowerCase())) continue
    found.push(target)
  }
  return found
}

const problems = []
const scanned = []

for (const file of walk(root)) {
  const text = readFileSync(file, 'utf8')
  if (/\0/.test(text)) continue
  scanned.push(file)
  const lines = text.split(/\r?\n/)
  for (const rule of compiled) {
    rule.re.lastIndex = 0
    let match
    while ((match = rule.re.exec(text)) !== null) {
      if (isPlaceholder(match[0])) continue
      const line = text.slice(0, match.index).split('\n').length
      const preview = lines[line - 1]?.trim().slice(0, 100) ?? ''
      problems.push(`${path.relative(root, file)}:${line}  ${rule.name}: ${preview}`)
    }
  }
}

// Declarations must resolve to real files, or the Plugins page shows a broken detail link.
const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
if (manifest.private) problems.push('package.json  the package is marked private and cannot be published')
if (String(manifest.name).startsWith('@local/')) problems.push('package.json  a "@local/" name cannot be published')

for (const localeDir of existsSync(path.join(root, 'locale')) ? readdirSync(path.join(root, 'locale')) : []) {
  const meta = JSON.parse(readFileSync(path.join(root, 'locale', localeDir), 'utf8')).meta ?? {}
  if (!meta.title || !meta.description) problems.push(`locale/${localeDir}  meta.title/description must both be set`)
  if (meta.detail && !existsSync(path.join(root, meta.detail.replace(/\//g, path.sep)))) {
    problems.push(`locale/${localeDir}  declared detail ${meta.detail} is missing`)
  }
}

for (const declared of manifest.files ?? []) {
  const target = path.join(root, declared.replace(/\*.*$/, '').replace(/\//g, path.sep))
  if (declared.includes('*')) continue
  if (!existsSync(target)) problems.push(`package.json  "files" lists ${declared}, which does not exist`)
}

/**
 * The rest of the release sheet: what the package promises must be in the package.
 *
 * A locale that still describes the previous release makes the Plugins page lie;
 * a declared skill that is not shipped means the agent never gets the
 * conventions the changelog advertises. All of this is cheap to check here and
 * expensive to notice after `npm publish`.
 */
const version = String(manifest.version)
const toolNames = ['generate_image', 'edit_image']

for (const localeFile of existsSync(path.join(root, 'locale')) ? readdirSync(path.join(root, 'locale')) : []) {
  const meta = JSON.parse(readFileSync(path.join(root, 'locale', localeFile), 'utf8')).meta ?? {}
  for (const tool of toolNames) {
    if (!String(meta.description ?? '').includes(tool)) {
      problems.push(`locale/${localeFile}  description still omits ${tool}`)
    }
  }
}

const skill = 'skills/image-gen/SKILL.md'
if (!existsSync(path.join(root, skill))) {
  problems.push(`${skill}  the advertised agent skill is not shipped`)
} else {
  const text = readFileSync(path.join(root, skill), 'utf8')
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!front) problems.push(`${skill}  has no frontmatter block`)
  else {
    for (const field of ['name:', 'description:', 'whenToUse:']) {
      if (!front[1].includes(field)) problems.push(`${skill}  frontmatter lacks ${field}`)
    }
  }
  if (text.split('\n').length > 90) problems.push(`${skill}  is over 90 lines; skills cost every session`)
}

const readme = existsSync(path.join(root, 'README.md')) ? readFileSync(path.join(root, 'README.md'), 'utf8') : ''
if (!readme.includes(skill)) problems.push(`README.md  does not point at ${skill}`)

const changelog = existsSync(path.join(root, 'CHANGELOG.md')) ? readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8') : ''
if (!new RegExp(`^## ${version.replace(/\./g, '\\.')}`, 'm').test(changelog)) {
  problems.push(`CHANGELOG.md  has no section for the declared version ${version}`)
}

const patch = path.join(root, 'cordis.patch.yml')
if (!existsSync(patch)) problems.push('cordis.patch.yml  the bundle patch layer is missing')

console.log(`checked ${scanned.length} files against ${compiled.length} secret rules`)
if (problems.length > 0) {
  console.error(`\n${problems.length} problem(s):`)
  for (const problem of problems) console.error(`  ${problem}`)
  process.exit(1)
}
if (!existsSync(path.join(root, 'LICENSE'))) console.log('note: no LICENSE file yet')
if (statSync(path.join(root, 'icon.svg')).size > 256 * 1024) console.log('note: icon.svg exceeds 256 KiB')
console.log('OK')
