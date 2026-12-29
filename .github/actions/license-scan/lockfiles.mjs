// Reads the packages of a lock file. Nothing is installed and no package code runs.

/** A lock file format the scan cannot read. */
export class UnsupportedLockfile extends Error {}

/** npm and Composer allow a string, an object and a list; a list means a choice. */
export function normalizeLicense(value) {
  if (Array.isArray(value)) {
    const all = value.map(normalizeLicense).filter(Boolean)
    return all.length > 1 ? all.map((l) => `(${l})`).join(' OR ') : (all[0] ?? null)
  }
  if (value && typeof value === 'object') return normalizeLicense(value.type ?? value.name)
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export function parseComposer(text) {
  const lock = JSON.parse(text)
  const read = (list, dev) => (list ?? []).map((p) => ({ name: p.name, version: p.version, license: normalizeLicense(p.license), dev }))
  return [...read(lock.packages, false), ...read(lock['packages-dev'], true)]
}

export function parsePackageLock(text) {
  const lock = JSON.parse(text)
  if (!lock.packages) throw new UnsupportedLockfile('package-lock.json of lockfileVersion 1 is not supported; run npm install with a current npm')
  return Object.entries(lock.packages)
    .filter(([path, p]) => path.includes('node_modules/') && !p.link)
    .map(([path, p]) => ({
      name: p.name ?? path.split('node_modules/').pop(),
      version: p.version,
      license: normalizeLicense(p.license),
      // Not devOptional: such a package is also an optional dependency of a delivered one.
      dev: Boolean(p.dev),
      resolved: p.resolved,
    }))
}

const unquote = (s) => s.replace(/^"|"$/g, '')
const nameOf = (descriptor) => descriptor.slice(0, descriptor.indexOf('@', 1))

/** Yarn 1. The lock file does not say what is a dev dependency, so the graph is walked from package.json. */
export function parseYarn(text, manifestText) {
  if (!text.includes('# yarn lockfile v1')) throw new UnsupportedLockfile('only yarn.lock of Yarn 1 is supported')
  const manifest = JSON.parse(manifestText)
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
  const reach = (...groups) => {
    const seen = new Set()
    const queue = groups.flatMap((g) => Object.entries(g ?? {}))
    while (queue.length) {
      const [name, range] = queue.pop()
      const exact = byDescriptor.get(`${name}@${range}`)
      // `resolutions` can replace the range: then every version of the package counts.
      for (const e of exact ? [exact] : entries.filter((x) => x.name === name)) {
        if (seen.has(e)) continue
        seen.add(e)
        queue.push(...e.dependencies)
      }
    }
    return seen
  }
  const production = reach(manifest.dependencies, manifest.optionalDependencies)
  const development = reach(manifest.devDependencies)
  return entries.map((e) => ({
    name: e.name,
    version: e.version,
    license: null,
    // A package neither group reaches (a workspace) counts as delivered.
    dev: development.has(e) && !production.has(e),
    resolved: e.resolved,
  }))
}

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
