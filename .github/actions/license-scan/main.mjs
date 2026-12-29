// License scan: the dependencies of the repository against its .github/licensing.yaml.
// In CI an action (action.yml); locally `node <devops-cli>/.github/actions/license-scan/main.mjs` in the repository root.
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import {
  UnsupportedLockfile,
  coversProject,
  manifestDependencies,
  parseComposer,
  parseCsproj,
  parseGoMod,
  parseNugetLock,
  parsePackageLock,
  parsePnpm,
  parseRequirements,
  parseUv,
  parseYarn,
  publicNpmFilter,
} from './lockfiles.mjs'
import { createPolicy, globMatch, validate } from './policy.mjs'
import { createLookup } from './registries.mjs'
import { CORE_SCHEMA, load } from './third_party/js-yaml/js-yaml.mjs'

const DOCS = 'https://github.com/convidera/devops-cli/blob/main/docs/license-scan.md'
const UNSUPPORTED = ['bun.lock', 'bun.lockb', 'Cargo.lock', 'environment.yaml', 'environment.yml', 'Gemfile.lock', 'npm-shrinkwrap.json', 'pdm.lock', 'Pipfile.lock', 'poetry.lock']
const isRequirements = (path) => /^requirements.*\.txt$/.test(basename(path)) || /(^|\/)requirements\/[^/]+\.txt$/.test(path)
const NPM_LOCKFILES = ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'npm-shrinkwrap.json', 'bun.lock', 'bun.lockb']
const LOCKFILES_OF = {
  'composer.json': ['composer.lock'],
  'package.json': NPM_LOCKFILES,
  'pyproject.toml': ['uv.lock', 'poetry.lock', 'pdm.lock', 'requirements.txt'],
}

const own = (file) => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'))
const read = (path) => readFileSync(path, 'utf8')
const readIfExists = (path) => (existsSync(path) ? read(path) : '')

function findFiles(ignore, dir = '.') {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name)
    if (e.isDirectory()) return ['node_modules', 'vendor', '.git', '.venv'].includes(e.name) || ignore.includes(path) ? [] : findFiles(ignore, path)
    return e.isFile() ? [path] : []
  })
}

/** The nearest of the named files next to `path` or above it, or undefined. */
function findUp(known, path, names) {
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    const found = names.map((name) => join(dir, name)).find((p) => known.has(p))
    if (found || dir === '.') return found
  }
}

/** Manifests with dependencies that no lock file covers: neither one next to them nor one of a parent that lists them. */
function findUnlocked(files) {
  const known = new Set(files)
  const covers = (path, names) => {
    const own = dirname(path)
    if (names.some((name) => known.has(join(own, name)))) return true
    for (let dir = own; dir !== '.'; ) {
      dir = dirname(dir)
      const readManifest = () => JSON.parse(readIfExists(join(dir, 'package.json')) || '{}')
      if (names.some((name) => known.has(join(dir, name)) && coversProject(name, read(join(dir, name)), relative(dir, own), readManifest))) return true
    }
    return false
  }
  return files.filter((path) => {
    const names = LOCKFILES_OF[basename(path)]
    return names && manifestDependencies(basename(path), read(path)).length > 0 && !covers(path, names)
  })
}

/** Reads one file: { packages, partial } or null if it is not a dependency file. `partial`: transitive packages are missing. */
function parse(path, known) {
  const dir = dirname(path)
  const file = basename(path)
  const readManifest = (workspace) => JSON.parse(readIfExists(join(dir, workspace, 'package.json')) || '{}')
  const inherited = (name) => ['.', ...dir.split('/').map((_, i, parts) => join(...parts.slice(0, i + 1)))].map((d) => readIfExists(join(d, name)))
  const isPublic = () => publicNpmFilter(inherited('.npmrc'), inherited('.yarnrc.yml'))
  if (UNSUPPORTED.includes(file)) throw new UnsupportedLockfile('this file format is not scanned')
  if (file === 'composer.lock') return { packages: parseComposer(read(path)) }
  if (file === 'package-lock.json') return { packages: parsePackageLock(read(path), isPublic()) }
  if (file === 'yarn.lock') return { packages: parseYarn(read(path), readManifest, isPublic()) }
  if (file === 'pnpm-lock.yaml') return { packages: parsePnpm(read(path), isPublic()) }
  if (file === 'uv.lock') return { packages: parseUv(read(path)) }
  if (file === 'go.mod') return { packages: parseGoMod(read(path)) }
  if (file === 'packages.lock.json') {
    const projects = [...known].filter((p) => p.endsWith('.csproj') && dirname(p) === dir)
    return { packages: parseNugetLock(read(path), projects.map((p) => [p, read(p)])) }
  }
  if (file.endsWith('.csproj') && !known.has(join(dir, 'packages.lock.json'))) {
    const central = findUp(known, path, ['Directory.Packages.props'])
    const packages = parseCsproj(read(path), path, central ? read(central) : '')
    return { packages, partial: packages.length > 0 }
  }
  if (isRequirements(path)) {
    const { packages, includes, complete } = parseRequirements(read(path), /(^|[-_./])(dev|tests?|lint|docs?)([-_.]|$)/.test(file))
    const missing = includes.filter((i) => !known.has(join(dir, i)) || !isRequirements(join(dir, i)))
    if (missing.length) throw new UnsupportedLockfile(`it includes ${missing.join(', ')}, which is not scanned: rename it to requirements-*.txt`)
    return { packages, partial: !complete }
  }
  return null
}

async function addLicenses(packages, lookup) {
  const wanted = Map.groupBy(
    packages.filter((p) => !p.license && p.lookup),
    ({ lookup: l }) => [l.system, l.name, l.version].join(' '),
  )
  const queue = [...wanted.values()]
  const worker = async () => {
    for (let group = queue.pop(); group; group = queue.pop()) {
      const license = await lookup(group[0].lookup)
      for (const p of group) p.license = license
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

  const catalog = own('catalog.json')
  const knownIds = new Set(Object.values(catalog.categories).flat().map((id) => id.toLowerCase()))
  const evaluate = createPolicy(policy, catalog, new Date().toISOString().slice(0, 10))
  const files = findFiles((policy['ignore-paths'] ?? []).map((p) => join(p, '.').replace(/\/$/, ''))).sort()
  const known = new Set(files)
  const overrides = policy.project['delivery-by-lockfile'] ?? {}

  const unresolvedFile = (path, reason) => ({ path, name: '(whole file)', version: '', license: '', status: 'unresolved', reason })
  const findings = findUnlocked(files).map((path) => unresolvedFile(path, 'it has dependencies but no lock file covers it'))
  const notices = new Set()
  const rows = []
  for (const path of files) {
    try {
      const parsed = parse(path, known)
      if (!parsed) continue
      // Own packages are not checked, and their names are never sent to a public service.
      const packages = parsed.packages.filter((p) => !(policy['first-party'] ?? []).some((glob) => globMatch(glob, p.name)))
      rows.push({ path, packages, delivery: overrides[path] ?? policy.project.delivery })
      if (parsed.partial) notices.add(`${path} lists only direct dependencies: the packages they pull in are not checked`)
    } catch (e) {
      if (!(e instanceof UnsupportedLockfile)) throw new Error(`cannot read ${path}: ${e.message}`)
      findings.push(unresolvedFile(path, e.message))
    }
  }
  const scannedFiles = new Set([...rows, ...findings].map((r) => r.path))
  const stale = Object.keys(overrides).filter((path) => !scannedFiles.has(path))
  if (stale.length) throw new Error(`${policyPath}: delivery-by-lockfile names files that are not scanned: ${stale.join(', ')}`)

  const scanned = rows.flatMap((r) => r.packages)
  await addLicenses(scanned, createLookup(catalog, (id) => knownIds.has(id.toLowerCase())))
  for (const { path, packages, delivery } of rows)
    for (const p of packages) {
      const rating = evaluate(p, delivery)
      if (rating.notice) notices.add(rating.notice)
      if (rating.status !== 'allowed') findings.push({ path, ...p, ...rating })
    }

  const count = (status) => findings.filter((f) => f.status === status).length
  const failed = findings.some((f) => policy['fail-on'].includes(f.status))
  const headline = `${scanned.length} packages in ${rows.filter((r) => r.packages.length).length} files: ${count('denied')} denied, ${count('unresolved')} unresolved`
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
  for (const notice of notices) console.log(process.env.GITHUB_ACTIONS ? `::notice title=License scan::${annotation(notice)}` : `notice ${notice}`)
  if (process.env.GITHUB_STEP_SUMMARY) {
    const table = causes.map((c) => `| ${[c.status, c.path, c.names, c.license || 'none', c.reason].map(cell).join(' | ')} |`)
    const lines = ['## License scan', '', headline, '']
    if (table.length) lines.push('| Result | File | Packages | License | Why |', '| --- | --- | --- | --- | --- |', ...table, '', `Fix: replace the package, or complete \`${policyPath}\`.`)
    if (notices.size) lines.push('', 'Notes:', '', ...[...notices].map((n) => `- ${cell(n)}`))
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`)
  }
  if (failed) process.exitCode = 1
}

main().catch((e) => {
  console.log(process.env.GITHUB_ACTIONS ? `::error title=License scan::${annotation(e.message)}` : `License scan failed: ${e.message}`)
  process.exitCode = 2
})
