// Reads the packages of a lock file or manifest. Nothing is installed and no package code runs.
//
// Every reader returns { name, version, license, dev, lookup?, note? }: `license` if the file has it, else `lookup`
// ({ system, name, version }, see registries.mjs) or a `note` that says why the license is not known.
import { CORE_SCHEMA, load } from './third_party/js-yaml/js-yaml.mjs'
import toml from './third_party/smol-toml/index.cjs'

/** A file format the scan cannot read. */
export class UnsupportedLockfile extends Error {}

const yaml = (text) => load(text, { schema: CORE_SCHEMA })
const notPublic = (what) => `not from the public ${what}, the license is not known`

/** npm and Composer allow a string, an object and a list; a list means a choice. */
export function normalizeLicense(value) {
  if (Array.isArray(value)) {
    const all = value.map(normalizeLicense).filter(Boolean)
    return all.length > 1 ? all.map((l) => `(${l})`).join(' OR ') : (all[0] ?? null)
  }
  if (value && typeof value === 'object') return normalizeLicense(value.type ?? value.name)
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/** Everything reachable from `roots`; `next(node)` lists the nodes a node needs. */
function reach(roots, next) {
  const seen = new Set()
  const queue = [...roots]
  while (queue.length) {
    const node = queue.pop()
    if (node === undefined || seen.has(node)) continue
    seen.add(node)
    for (const n of next(node)) queue.push(n)
  }
  return seen
}

// ---- Composer --------------------------------------------------------------------------------------------------------

export function parseComposer(text) {
  const lock = JSON.parse(text)
  const read = (list, dev) => (list ?? []).map((p) => ({ name: p.name, version: p.version, license: normalizeLicense(p.license), dev }))
  return [...read(lock.packages, false), ...read(lock['packages-dev'], true)]
}

// ---- npm, Yarn, pnpm -------------------------------------------------------------------------------------------------

/** The real package name on the public npm registry, or null for a private registry, a git or a file dependency. */
export function publicNpmName(resolved) {
  if (!resolved) return null
  let url
  try {
    url = new URL(resolved)
  } catch {
    return null
  }
  if (!['registry.npmjs.org', 'registry.yarnpkg.com'].includes(url.host)) return null
  const [name, file] = decodeURIComponent(url.pathname).slice(1).split('/-/')
  return file ? name : null
}

const npmPackage = (name, version, dev, publicName, license = null) => ({
  name,
  version,
  license,
  dev,
  ...(publicName ? { lookup: { system: 'npm', name: publicName, version } } : { note: notPublic('npm registry') }),
})

export function parsePackageLock(text, isPublic = () => true) {
  const lock = JSON.parse(text)
  if (!lock.packages) throw new UnsupportedLockfile('package-lock.json of lockfileVersion 1 is not supported; run npm install with a current npm')
  return Object.entries(lock.packages)
    .filter(([path, p]) => path.includes('node_modules/') && !p.link)
    .map(([path, p]) => {
      const name = publicNpmName(p.resolved)
      // Not devOptional: such a package is also an optional dependency of a delivered one.
      return npmPackage(p.name ?? path.split('node_modules/').pop(), p.version, Boolean(p.dev), name && isPublic(name) ? name : null, normalizeLicense(p.license))
    })
}

const unquote = (s) => s.replace(/^"|"$/g, '')
const nameOf = (descriptor) => descriptor.slice(0, descriptor.indexOf('@', 1))

/**
 * yarn.lock and pnpm-lock.yaml do not contain which registry a package comes from. `.npmrc` and `.yarnrc.yml` do: the name of
 * a package from another registry must not be sent to the public one. Both are inherited from parent directories: pass the
 * contents from the root down, the nearest one wins.
 */
export function publicNpmFilter(npmrcs = [], yarnrcs = []) {
  const isPublic = (url) => /^https:\/\/registry\.(npmjs\.org|yarnpkg\.com)\/?$/.test(url)
  const scopes = new Map()
  let fallback = true
  for (const line of npmrcs.join('\n').split(/\r?\n/)) {
    const [, scope, url] = line.match(/^\s*(?:(@[^:\s]+):)?registry\s*=\s*"?([^"\s]+)/) ?? []
    if (scope) scopes.set(scope, isPublic(url))
    else if (url) fallback = isPublic(url)
  }
  for (const config of yarnrcs.map((text) => yaml(text || '{}') ?? {})) {
    if (config.npmRegistryServer) fallback = isPublic(config.npmRegistryServer)
    for (const [scope, c] of Object.entries(config.npmScopes ?? {})) if (c?.npmRegistryServer) scopes.set(`@${scope}`, isPublic(c.npmRegistryServer))
  }
  return (name) => scopes.get(name.split('/')[0]) ?? fallback
}

/** `readManifest(dir)` returns the package.json of a workspace, relative to the lock file. */
export function parseYarn(text, readManifest, isPublic = () => true) {
  return text.includes('# yarn lockfile v1') ? parseYarn1(text, readManifest('.'), isPublic) : parseYarnBerry(text, readManifest, isPublic)
}

/** Yarn 1. The lock file does not say what is a dev dependency, so the graph is walked from package.json. */
function parseYarn1(text, manifest, isPublic) {
  const entries = []
  const byDescriptor = new Map()
  let entry
  let section
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue
    if (!line.startsWith(' ')) {
      const descriptors = line.replace(/:$/, '').split(', ').map(unquote)
      entry = { name: nameOf(descriptors[0]), dependencies: [] }
      entries.push(entry)
      for (const d of descriptors) byDescriptor.set(d, entry)
    } else if (line.startsWith('    ')) {
      const [, name, range] = line.trim().match(/^("[^"]+"|\S+) (.+)$/)
      if (/^(dependencies|optionalDependencies)$/.test(section)) entry.dependencies.push([unquote(name), unquote(range)])
    } else {
      const [, key, value] = line.trim().match(/^([^\s:]+):?\s*(.*)$/)
      section = value ? undefined : key
      if (value) entry[key] = unquote(value)
    }
  }
  // `resolutions` can replace the range: then every version of the package counts.
  const find = ([name, range]) => {
    const exact = byDescriptor.get(`${name}@${range}`)
    return exact ? [exact] : entries.filter((e) => e.name === name)
  }
  const from = (...groups) => reach(groups.flatMap((g) => Object.entries(g ?? {})).flatMap(find), (e) => e.dependencies.flatMap(find))
  const production = from(manifest.dependencies, manifest.optionalDependencies)
  const development = from(manifest.devDependencies)
  // A package neither group reaches (a workspace) counts as delivered.
  return entries.map((e) => {
    const name = publicNpmName(e.resolved)
    return npmPackage(e.name, e.version, development.has(e) && !production.has(e), name && isPublic(name) ? name : null)
  })
}

function parseYarnBerry(text, readManifest, isPublic) {
  const { __metadata, ...lock } = yaml(text)
  if (!__metadata) throw new UnsupportedLockfile('unknown yarn.lock format')
  const entries = Object.values(lock)
  const byDescriptor = new Map(Object.entries(lock).flatMap(([key, e]) => key.split(', ').map((d) => [d, e])))
  const byName = Map.groupBy(entries, (e) => nameOf(e.resolution))
  const find = ([name, range]) => {
    const exact = byDescriptor.get(`${name}@${range}`) ?? byDescriptor.get(`${name}@npm:${range}`)
    return exact ? [exact] : (byName.get(name) ?? [])
  }
  const isWorkspace = (e) => e.resolution.includes('@workspace:')
  const workspaces = entries.filter(isWorkspace).map((e) => readManifest(e.resolution.split('@workspace:')[1]))
  // A workspace entry lists its dev dependencies too, so the graph starts at the manifests and does not pass through it.
  const next = (e) => (isWorkspace(e) ? [] : Object.entries({ ...e.dependencies, ...e.optionalDependencies }).flatMap(find))
  const from = (...keys) => reach(workspaces.flatMap((m) => keys.flatMap((k) => Object.entries(m[k] ?? {}))).flatMap(find), next)
  const production = from('dependencies', 'optionalDependencies')
  const development = from('devDependencies')
  return entries
    .filter((e) => !/@(workspace|link|portal):/.test(e.resolution))
    .map((e) => {
      const name = nameOf(e.resolution)
      const [protocol] = e.resolution.slice(name.length + 1).split(':')
      const listed = ['npm', 'patch'].includes(protocol) && !e.resolution.includes('::__archiveUrl') && isPublic(name)
      return npmPackage(name, String(e.version), development.has(e) && !production.has(e), listed ? name : null)
    })
}

export function parsePnpm(text, isPublic = () => true) {
  const lock = yaml(text)
  if (!String(lock.lockfileVersion).startsWith('9')) throw new UnsupportedLockfile('only pnpm-lock.yaml of version 9 is supported; run pnpm install with a current pnpm')
  const snapshots = lock.snapshots ?? {}
  // The value is a version, or name@version for an alias.
  const find = ([name, value]) => [`${name}@${value}`, String(value)].find((key) => Object.hasOwn(snapshots, key))
  const next = (key) => Object.entries({ ...snapshots[key].dependencies, ...snapshots[key].optionalDependencies }).map(find)
  const from = (...keys) =>
    reach(
      Object.values(lock.importers ?? {}).flatMap((i) => keys.flatMap((k) => Object.entries(i[k] ?? {}).map(([name, d]) => find([name, d.version])))),
      next,
    )
  const plain = (keys) => new Set([...keys].map((key) => key.split('(')[0]))
  const production = plain(from('dependencies', 'optionalDependencies'))
  const development = plain(from('devDependencies'))
  return Object.entries(lock.packages ?? {}).map(([key, p]) => {
    const name = nameOf(key)
    const listed = !p.resolution?.tarball && !p.resolution?.repo && !p.resolution?.directory && isPublic(name)
    return npmPackage(name, p.version ?? key.slice(name.length + 1), development.has(key) && !production.has(key), listed ? name : null)
  })
}

// ---- Python ----------------------------------------------------------------------------------------------------------

/** PyTorch publishes the packages of PyPI in further builds on its own public index. */
const isPypi = (url) => /^https:\/\/(pypi\.org|download\.pytorch\.org)\//.test(url)
const pypiPackage = (name, version, dev, listed = true) => ({
  name,
  version: version ?? '',
  license: null,
  dev,
  // A local version (2.5.1+cu124) only exists on the other index.
  ...(listed ? { lookup: { system: 'pypi', name, version: version?.split('+')[0] } } : { note: notPublic('PyPI') }),
})

export function parseUv(text) {
  const packages = toml.parse(text).package ?? []
  const byName = Map.groupBy(packages, (p) => p.name)
  const isOwn = (p) => ['virtual', 'editable', 'directory'].some((k) => k in (p.source ?? {}))
  const find = (d) => (byName.get(d.name) ?? []).filter((p) => !d.version || p.version === d.version)
  // An extra pulls in further packages; it can be asked for after the package was visited, so it is a node of its own.
  const from = (dependencies) => {
    const seen = new Set()
    const queue = [...dependencies]
    while (queue.length) {
      const d = queue.pop()
      for (const p of find(d)) {
        const parts = [['', p.dependencies], ...(d.extra ?? []).map((x) => [x, p['optional-dependencies']?.[x]])]
        for (const [part, list] of parts) {
          const key = `${p.name}@${p.version ?? ''}[${part}]`
          if (seen.has(key)) continue
          seen.add(key)
          queue.push(...(list ?? []))
        }
      }
    }
    return { has: (p) => seen.has(`${p.name}@${p.version ?? ''}[]`) }
  }
  const own = packages.filter(isOwn)
  const production = from(own.flatMap((p) => [...(p.dependencies ?? []), ...Object.values(p['optional-dependencies'] ?? {}).flat()]))
  const development = from(own.flatMap((p) => Object.values(p['dev-dependencies'] ?? {}).flat()))
  return packages
    .filter((p) => !isOwn(p))
    .map((p) => pypiPackage(p.name, p.version, development.has(p) && !production.has(p), isPypi(p.source?.registry ?? '')))
}

/** A requirements file. `complete` is false when it does not look compiled: then it lacks the transitive packages. */
export function parseRequirements(text, dev = false) {
  const lines = text.replace(/\\\r?\n/g, ' ').split(/\r?\n/)
  const options = lines.map((l) => l.trim()).filter((l) => l.startsWith('-'))
  const otherIndex = options.some((l) => {
    const [, option, value] = l.match(/^(--?[a-z-]+)[\s=]*(.*)$/) ?? []
    return option === '--no-index' || (['-i', '--index-url', '--extra-index-url', '-f', '--find-links'].includes(option) && !isPypi(value))
  })
  const includes = options.map((l) => l.match(/^(?:-r|--requirement)[\s=]*(\S+)/)?.[1]).filter(Boolean)
  const packages = []
  for (const line of lines) {
    const spec = line.replace(/(^|\s)#.*$/, '').trim().replace(/^(-e|--editable)[\s=]+/, '')
    if (!spec || spec.startsWith('-')) continue
    // A directory is own code. An archive or a URL is not from PyPI, whatever its name.
    const isFile = /\.(whl|zip|tar\.\w+|tgz)([#?;\s]|$)/.test(spec)
    if (/^(file:|\.{0,2}\/|\.{1,2}(\[|$))/.test(spec) && !isFile) continue
    if (/^[a-z+]+:|^[^\s@;=<>~!]*\//i.test(spec)) {
      packages.push(pypiPackage(spec.match(/#(?:.*&)?egg=([\w.-]+)/)?.[1] ?? spec.split(/[\s;#?]/)[0].split('/').pop(), '', dev, false))
      continue
    }
    const [, name, rest] = spec.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*(.*)$/) ?? [null, spec, '@']
    const version = rest.match(/^===?\s*([^\s;,*]+)(?=\s|;|$)/)?.[1]
    packages.push(pypiPackage(name, version, dev, !rest.startsWith('@') && !otherIndex))
  }
  // With one hash pip demands the hash of every package, transitive ones included.
  return { packages, includes, complete: /^\s*# via\b/m.test(text) || /--hash=/.test(text) || !packages.length }
}

// ---- Go --------------------------------------------------------------------------------------------------------------

/** go.mod lists the transitive modules too. Modules of the owner of this one are own code. */
export function parseGoMod(text) {
  const clean = text.replace(/\/\/.*$/gm, '')
  const statements = (keyword) =>
    [...clean.matchAll(new RegExp(`^${keyword}\\s*\\(([^)]*)\\)|^${keyword}\\s+([^(\\n]+)$`, 'gm'))].flatMap((m) => (m[1] ?? m[2]).split('\n').map((l) => l.trim()).filter(Boolean))
  const replaced = new Map(
    statements('replace').map((l) => {
      const [from, to] = l.split('=>').map((s) => s.trim().split(/\s+/))
      return [from.join('@'), to]
    }),
  )
  const owner = clean.match(/^module\s+(github\.com\/[^/\s]+\/)/m)?.[1]
  return statements('require').flatMap((l) => {
    const [name, version] = l.split(/\s+/)
    const [realName, realVersion] = replaced.get(`${name}@${version}`) ?? replaced.get(name) ?? [name, version]
    if (/^\.{0,2}\//.test(realName) || (owner && realName.startsWith(owner))) return []
    return [{ name, version, license: null, dev: false, lookup: { system: 'go', name: realName, version: realVersion } }]
  })
}

// ---- .NET ------------------------------------------------------------------------------------------------------------

const nugetPackage = (name, version, dev) => ({ name, version: version ?? '', license: null, dev, lookup: { system: 'nuget', name, version } })
/** App.Tests, test_app and AppTests, but not Contest or Latest. */
const isTestProject = (path) => /(^|[._-])tests?([._-]|$)/i.test(path.split('/').pop()) || /[a-z0-9]Tests?\.csproj$/.test(path)

/** `projects` are the project files next to the lock file: [path, content]. They say what is only used in development. */
export function parseNugetLock(text, projects) {
  const direct = projects.flatMap(([path, content]) => parseCsproj(content, path))
  const isDev = (name) => {
    const found = direct.filter((p) => p.name.toLowerCase() === name.toLowerCase())
    return found.length > 0 && found.every((p) => p.dev)
  }
  const onlyTests = projects.length > 0 && projects.every(([path]) => isTestProject(path))
  const byKey = new Map()
  for (const framework of Object.values(JSON.parse(text).dependencies ?? {})) {
    const entries = new Map(Object.entries(framework).map(([name, p]) => [name.toLowerCase(), { ...p, name }]))
    const from = (roots) => reach(roots, (p) => Object.keys(p.dependencies ?? {}).map((name) => entries.get(name.toLowerCase())))
    const roots = [...entries.values()].filter((p) => p.type !== 'Transitive' && p.type !== 'CentralTransitive')
    const production = from(roots.filter((p) => !onlyTests && !isDev(p.name)))
    const development = from(roots.filter((p) => onlyTests || isDev(p.name)))
    for (const p of entries.values()) {
      if (p.type === 'Project') continue
      const key = `${p.name}@${p.resolved}`
      const dev = development.has(p) && !production.has(p) && (byKey.get(key)?.dev ?? true)
      byKey.set(key, nugetPackage(p.name, p.resolved, dev))
    }
  }
  return [...byKey.values()]
}

const xmlItems = (xml, element) =>
  [...xml.replace(/<!--[\s\S]*?-->/g, '').matchAll(new RegExp(`<${element}\\s([^>]*?)(?:/>|>([\\s\\S]*?)</${element}>)`, 'g'))].map(([, attributes, body = '']) => ({
    ...Object.fromEntries([...body.matchAll(/<(\w+)>([^<]*)</g)].map((m) => [m[1], m[2].trim()])),
    ...Object.fromEntries([...attributes.matchAll(/(\w+)\s*=\s*"([^"]*)"/g)].map((m) => [m[1], m[2]])),
  }))

/** A project file lists only its direct packages. `central` is the Directory.Packages.props with the versions, if there is one. */
export function parseCsproj(text, path, central = '') {
  const versions = new Map(xmlItems(central, 'PackageVersion').map((p) => [p.Include?.toLowerCase(), p.Version]))
  return xmlItems(text, 'PackageReference')
    .filter((p) => p.Include)
    .map((p) => {
      const version = p.VersionOverride ?? p.Version ?? versions.get(p.Include.toLowerCase())
      return nugetPackage(p.Include, /^\d[\w.+-]*$/.test(version ?? '') && !version.includes('*') ? version : undefined, isTestProject(path) || /^all$/i.test(p.PrivateAssets ?? ''))
    })
}

// ---- manifests without a lock file -----------------------------------------------------------------------------------

/** The dependencies a manifest declares; empty for a manifest that needs no lock file. */
export function manifestDependencies(file, text) {
  if (file === 'pyproject.toml') {
    const m = toml.parse(text)
    const poetry = Object.keys(m.tool?.poetry?.dependencies ?? {}).filter((name) => name !== 'python')
    return [...(m.project?.dependencies ?? []), ...Object.values(m.project?.['optional-dependencies'] ?? {}).flat(), ...Object.values(m['dependency-groups'] ?? {}).flat(), ...poetry]
  }
  const m = JSON.parse(text)
  // php and ext-* are platform requirements, not packages.
  if (file === 'composer.json') return Object.keys({ ...m.require, ...m['require-dev'] }).filter((name) => name.includes('/'))
  return Object.keys({ ...m.dependencies, ...m.devDependencies, ...m.optionalDependencies })
}

/**
 * Whether a lock file of a parent directory includes the project in `dir` (relative to the lock file), as a workspace or a path
 * dependency. `readManifest()` returns the package.json next to the lock file.
 */
export function coversProject(file, text, dir, readManifest) {
  const same = (path) => typeof path === 'string' && path.replace(/^\.\//, '').replace(/\/$/, '') === dir
  switch (file) {
    case 'package-lock.json':
      return Object.hasOwn(JSON.parse(text).packages ?? {}, dir)
    case 'pnpm-lock.yaml':
      return Object.hasOwn(yaml(text).importers ?? {}, dir)
    case 'yarn.lock': {
      if (!text.includes('# yarn lockfile v1')) return text.includes(`@workspace:${dir}"`)
      const { workspaces } = readManifest()
      const globs = Array.isArray(workspaces) ? workspaces : (workspaces?.packages ?? [])
      const toRegExp = (glob) => new RegExp(`^${glob.replace(/^\.\//, '').replace(/\/$/, '').split(/(\*\*|\*)/).map((s) => ({ '**': '.*', '*': '[^/]*' })[s] ?? s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('')}$`)
      return globs.some((glob) => toRegExp(glob).test(dir))
    }
    case 'uv.lock':
      return (toml.parse(text).package ?? []).some((p) => Object.values(p.source ?? {}).some(same))
    case 'composer.lock': {
      const lock = JSON.parse(text)
      return [...(lock.packages ?? []), ...(lock['packages-dev'] ?? [])].some((p) => p.dist?.type === 'path' && same(p.dist.url))
    }
    default:
      return false
  }
}
