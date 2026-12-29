// Looks up licenses that lock files do not contain, on public services: the npm registry, PyPI and deps.dev (Go, .NET).
import { normalizeLicense } from './lockfiles.mjs'
import { aliasOf } from './policy.mjs'

/** The license fields of PyPI as an SPDX expression, or the text if it is not one. */
export function pypiLicense(info, { aliases, pypiClassifiers }, isKnownId) {
  if (info.license_expression) return info.license_expression
  const text = (info.license ?? '').trim()
  const alias = aliasOf(text, aliases)
  if (alias) return alias
  if (text && text.split(/\s+(?:AND|OR)\s+/).every(isKnownId)) return text
  const found = (info.classifiers ?? []).filter((c) => c.startsWith('License :: ') && c !== 'License :: OSI Approved')
  // Several classifiers can mean "both" or "either": the strict reading is the safe one.
  if (found.length) return found.map((c) => pypiClassifiers[c] ?? `LicenseRef-${c.split(' :: ').pop().replace(/[^A-Za-z0-9.]+/g, '-').replace(/^-|-$/g, '')}`).join(' AND ')
  return text ? text.split('\n')[0].slice(0, 80) : null
}

const enc = encodeURIComponent

export function createLookup(catalog, isKnownId, get = getJson) {
  const sources = {
    npm: async ({ name, version }) => {
      const data = await get(`https://registry.npmjs.org/${enc(name)}/${enc(version)}`)
      return normalizeLicense(data?.license ?? data?.licenses)
    },
    // Without a pinned version the latest release counts.
    pypi: async ({ name, version }) => {
      const data = await get(`https://pypi.org/pypi/${enc(name)}/${version ? `${enc(version)}/` : ''}json`)
      if (!data) return null
      const declared = pypiLicense(data.info, catalog, isKnownId)
      if (declared?.split(/\s+(?:AND|OR)\s+/).every(isKnownId)) return declared
      // Many packages only ship a license file; deps.dev recognizes its text.
      const detected = await depsDev('pypi')({ name, version: version ?? data.info.version })
      return detected && detected !== 'non-standard' ? detected : declared
    },
    go: depsDev('go'),
    nuget: depsDev('nuget'),
  }
  function depsDev(system) {
    return async ({ name, version }) => {
      const base = `https://api.deps.dev/v3/systems/${system}/packages/${enc(name)}`
      const real = version ?? (await get(base))?.versions?.find((v) => v.isDefault)?.versionKey.version
      const licenses = real ? (await get(`${base}/versions/${enc(real)}`))?.licenses : null
      return licenses?.length ? licenses.join(' AND ') : null
    }
  }
  return (lookup) => sources[lookup.system](lookup)
}

async function getJson(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(15_000) })
      if (response.status === 404) return null
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return await response.json()
    } catch (e) {
      // A scan without the data must not look like a clean one.
      if (attempt === 4) throw new Error(`cannot read ${url}: ${e.message}`)
      await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt))
    }
  }
}
