// License scan: every Composer and npm lock file of the repository against its .github/licensing.yaml.
// In CI an action (action.yml); locally `node <devops-cli>/.github/actions/license-scan/main.mjs` in the repository root.
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { UnsupportedLockfile, normalizeLicense, parseComposer, parsePackageLock, parseYarn, publicNpmName } from './lockfiles.mjs'
import { createPolicy, validate } from './policy.mjs'
import { CORE_SCHEMA, load } from './third_party/js-yaml/js-yaml.mjs'

const UNSUPPORTED = ['bun.lock', 'bun.lockb', 'Cargo.lock', 'Gemfile.lock', 'go.sum', 'npm-shrinkwrap.json', 'Pipfile.lock', 'pnpm-lock.yaml', 'poetry.lock', 'requirements.txt', 'uv.lock']
const DOCS = 'https://github.com/convidera/devops-cli/blob/main/docs/license-scan.md'
const SUPPORTED = ['composer.lock', 'package-lock.json', 'yarn.lock']
const own = (file) => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'))

const NPM_LOCKFILES = ['package-lock.json', 'yarn.lock', 'npm-shrinkwrap.json', 'bun.lock', 'bun.lockb', 'pnpm-lock.yaml']
const LOCKFILES_OF = { 'composer.json': ['composer.lock'], 'package.json': NPM_LOCKFILES }

function findFiles(ignore, dir = '.') {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name)
    if (e.isDirectory()) return ['node_modules', 'vendor', '.git'].includes(e.name) || ignore.includes(path) ? [] : findFiles(ignore, path)
    return e.isFile() ? [path] : []
  })
}

/** Manifests with dependencies but no lock file next to them or above them (the root of a workspace). */
function findUnlocked(files) {
  const known = new Set(files)
  return files.filter((path) => {
    const names = LOCKFILES_OF[basename(path)]
    if (!names) return false
    for (let dir = dirname(path); ; dir = dirname(dir)) {
      if (names.some((name) => known.has(join(dir, name)))) return false
      if (dir === '.') break
    }
    const m = JSON.parse(readFileSync(path, 'utf8'))
    const required = Object.keys({ ...m.dependencies, ...m.devDependencies, ...m.optionalDependencies, ...m.require, ...m['require-dev'] })
    // php and ext-* are platform requirements, not packages.
    return required.some((name) => basename(path) === 'package.json' || name.includes('/'))
  })
}

function parse(path) {
  const text = readFileSync(path, 'utf8')
  if (path.endsWith('composer.lock')) return parseComposer(text)
  if (path.endsWith('package-lock.json')) return parsePackageLock(text)
  return parseYarn(text, readFileSync(join(dirname(path), 'package.json'), 'utf8'))
}

async function fetchLicense(name, version) {
  const url = `https://registry.npmjs.org/${name.replace('/', '%2f')}/${version}`
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(15_000) })
      if (response.status === 404) return null
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data = await response.json()
      return normalizeLicense(data.license ?? data.licenses)
    } catch (e) {
      // A scan without the data must not look like a clean one.
      if (attempt === 4) throw new Error(`cannot read ${url}: ${e.message}`)
      await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt))
    }
  }
}

async function addNpmLicenses(packages) {
  const wanted = new Map()
  for (const p of packages) {
    if (p.license || !('resolved' in p)) continue
    const name = publicNpmName(p.resolved)
    if (!name) p.note = 'not from the public npm registry, no license in the lock file'
    else wanted.set(`${name}@${p.version}`, [...(wanted.get(`${name}@${p.version}`) ?? []), { p, name }])
  }
  const queue = [...wanted.values()]
  const worker = async () => {
    for (let group = queue.pop(); group; group = queue.pop()) {
      const license = await fetchLicense(group[0].name, group[0].p.version)
      for (const { p } of group) p.license = license
    }
  }
  await Promise.all(Array.from({ length: 12 }, worker))
}

const cell = (s) => String(s).replace(/[|\\`<>[\]]/g, '\\$&').replace(/[\r\n]+/g, ' ')
const annotation = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
const property = (s) => annotation(s).replace(/:/g, '%3A').replace(/,/g, '%2C')

async function main() {
  const policyPath = process.env.INPUT_CONFIG || '.github/licensing.yaml'
  if (!existsSync(policyPath)) throw new Error(`${policyPath} is missing. Every repository needs its own, see ${DOCS}`)
  // CORE_SCHEMA keeps dates as text.
  const policy = load(readFileSync(policyPath, 'utf8'), { schema: CORE_SCHEMA, filename: policyPath })
  const errors = validate(policy, own('licensing.schema.json'))
  if (errors.length) throw new Error(`${policyPath} is not valid:\n${errors.join('\n')}`)

  const evaluate = createPolicy(policy, own('catalog.json'), new Date().toISOString().slice(0, 10))
  const files = findFiles((policy['ignore-paths'] ?? []).map((p) => join(p, '.').replace(/\/$/, ''))).sort()
  const lockfiles = files.filter((path) => [...SUPPORTED, ...UNSUPPORTED].includes(basename(path)))
  const overrides = policy.project['delivery-by-lockfile'] ?? {}
  const stale = Object.keys(overrides).filter((path) => !lockfiles.includes(path))
  if (stale.length) throw new Error(`${policyPath}: delivery-by-lockfile names files that do not exist: ${stale.join(', ')}`)

  const findings = []
  const notices = new Set()
  const scanned = []
  for (const path of findUnlocked(files))
    findings.push({ path, name: '(whole file)', version: '', license: '', status: 'unresolved', reason: 'it has dependencies but no lock file' })
  const rows = []
  for (const path of lockfiles) {
    const skip = (reason) => findings.push({ path, name: '(whole file)', version: '', license: '', status: 'unresolved', reason })
    if (UNSUPPORTED.includes(basename(path))) {
      skip('this lock file format is not scanned')
      continue
    }
    try {
      const packages = parse(path)
      scanned.push(...packages)
      rows.push({ path, packages, delivery: overrides[path] ?? policy.project.delivery })
    } catch (e) {
      if (!(e instanceof UnsupportedLockfile)) throw e
      skip(e.message)
    }
  }
  await addNpmLicenses(scanned)
  for (const { path, packages, delivery } of rows)
    for (const p of packages) {
      const rating = evaluate(p, delivery)
      if (rating.notice) notices.add(rating.notice)
      if (rating.status !== 'allowed') findings.push({ path, ...p, ...rating })
    }

  const count = (status) => findings.filter((f) => f.status === status).length
  const failed = findings.some((f) => policy['fail-on'].includes(f.status))
  const headline = `${scanned.length} packages in ${rows.length} lock files: ${count('denied')} denied, ${count('unresolved')} unresolved`
  findings.sort((a, b) => a.status.localeCompare(b.status) || a.path.localeCompare(b.path) || a.name.localeCompare(b.name))

  // One line per cause: a vendor's packages usually share it.
  const causes = [...Map.groupBy(findings, (f) => [f.status, f.path, f.license, f.reason].join('\0')).values()].map((group) => ({
    ...group[0],
    names: group.map((f) => `${f.name} ${f.version}`.trim()).join(', '),
  }))
  console.log(headline)
  for (const c of causes) {
    const text = `${c.names} [${c.license || 'no license'}]: ${c.reason}`
    const level = policy['fail-on'].includes(c.status) ? 'error' : 'warning'
    console.log(process.env.GITHUB_ACTIONS ? `::${level} file=${property(c.path)},title=License ${c.status}::${annotation(text)}` : `${c.status} ${c.path}: ${text}`)
  }
  for (const notice of notices) console.log(process.env.GITHUB_ACTIONS ? `::notice title=License obligation::${annotation(notice)}` : `notice ${notice}`)
  if (process.env.GITHUB_STEP_SUMMARY) {
    const table = causes.map((c) => `| ${[c.status, c.path, c.names, c.license || 'none', c.reason].map(cell).join(' | ')} |`)
    const lines = ['## License scan', '', headline, '']
    if (table.length) lines.push('| Result | Lock file | Packages | License | Why |', '| --- | --- | --- | --- | --- |', ...table, '', `Fix: replace the package, or complete \`${policyPath}\`.`)
    if (notices.size) lines.push('', 'Obligations:', '', ...[...notices].map((n) => `- ${cell(n)}`))
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`)
  }
  if (failed) process.exitCode = 1
}

main().catch((e) => {
  console.log(process.env.GITHUB_ACTIONS ? `::error title=License scan::${annotation(e.message)}` : `License scan failed: ${e.message}`)
  process.exitCode = 2
})
