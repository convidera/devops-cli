// Decides whether a license is allowed: pure functions, no I/O.

const RANK = { allowed: 0, unresolved: 1, denied: 2 }
const result = (status, reason) => ({ status, reason })
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T00:00:00Z`).toJSON()?.startsWith(s) === true
const best = (a, b) => (RANK[b.status] < RANK[a.status] ? b : a)
const worst = (a, b) => (RANK[b.status] > RANK[a.status] ? b : a)

/** Validates against the JSON schema keywords licensing.schema.json uses. Returns the list of errors. */
export function validate(value, schema, path = 'policy') {
  const errors = []
  // YAML allows .nan and .inf, which are no valid numbers here.
  const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'number' && !Number.isFinite(v) ? 'not a number' : typeof v)
  const types = schema.type ? [schema.type].flat() : []
  const matches = (t) => t === typeOf(value) || (t === 'integer' && Number.isInteger(value))
  if (types.length && !types.some(matches)) return [`${path}: must be ${types.join(' or ')}`]
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${path}: must be one of ${schema.enum.join(', ')}`)
  if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${path}: has the wrong format`)
  if (schema.format === 'date' && !isDate(value)) errors.push(`${path}: must be a date (YYYY-MM-DD)`)
  if (typeof value === 'number' && value < schema.minimum) errors.push(`${path}: must be at least ${schema.minimum}`)
  if (typeOf(value) === 'array' && schema.items) value.forEach((v, i) => errors.push(...validate(v, schema.items, `${path}[${i}]`)))
  if (typeOf(value) === 'object') {
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) errors.push(`${path}.${key}: is missing`)
    for (const [key, v] of Object.entries(value)) {
      const known = Object.hasOwn(schema.properties ?? {}, key)
      const sub = known ? schema.properties[key] : schema.additionalProperties
      if (sub === false) errors.push(`${path}.${key}: unknown key`)
      else if (sub) errors.push(...validate(v, sub, `${path}.${key}`))
    }
  }
  return errors
}

export function globMatch(pattern, name) {
  const source = pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')
  return new RegExp(`^${source}$`, 'i').test(name)
}

/** The SPDX id of a common free text such as "Apache License, Version 2.0" or the start of the MIT text, or undefined. */
export function aliasOf(text, aliases) {
  const [title] = text.trim().split(/\s*[\r\n]\s*|\s+(?=copyright\b)/i)
  const key = title.toLowerCase().replace(/^the\s+/, '').replace(/\s+licen[cs]e$/, '').replace(/[\s,]+/g, ' ')
  return Object.hasOwn(aliases, key) ? aliases[key] : undefined
}

/** GPL-2.0-only, GPL-2.0-or-later and GPL-2.0+ have the same obligations here. */
const baseId = (id) => id.replace(/(-only|-or-later|\+)$/i, '').toLowerCase()

/** Evaluates an SPDX expression; `judge(id, exception)` rates one license. Returns null if it is not an expression. */
export function evaluateExpression(expression, judge) {
  const tokens = expression.match(/[()]|[^\s()]+/g) ?? []
  let i = 0
  const operator = (name) => tokens[i]?.toUpperCase() === name && ++i
  const identifier = () => {
    const id = tokens[i++]
    if (!id || !/^[a-z0-9][a-z0-9.+:-]*$/i.test(id) || /^(and|or|with)$/i.test(id)) throw new SyntaxError()
    return id
  }
  const atom = () => {
    if (tokens[i] === '(') {
      i++
      const inner = or()
      if (tokens[i++] !== ')') throw new SyntaxError()
      return inner
    }
    const id = identifier()
    return judge(id, operator('WITH') ? identifier() : undefined)
  }
  const and = () => {
    let r = atom()
    while (operator('AND')) r = worst(r, atom())
    return r
  }
  const or = () => {
    let r = and()
    while (operator('OR')) r = best(r, and())
    return r
  }
  try {
    const r = or()
    return i === tokens.length ? r : null
  } catch (e) {
    if (e instanceof SyntaxError) return null
    throw e
  }
}

export function createPolicy(policy, catalog, today) {
  const { company, project } = policy
  const categoryOf = new Map(Object.entries(catalog.categories).flatMap(([c, ids]) => ids.map((id) => [id.toLowerCase(), c])))
  const listed = (list, id) => (list ?? []).some((l) => l.toLowerCase() === id.toLowerCase() || baseId(l) === id.toLowerCase())
  const inList = (list, id) => listed(list, id) || listed(list, baseId(id))
  const valid = (entry) => !entry.expires || entry.expires >= today

  const judgeId = (delivery, dev) => (id, exception) => {
    if (inList(policy['deny-licenses'], id)) return result('denied', `${id} is on the deny list`)
    if (inList(policy['allow-licenses'], id)) return result('allowed', `${id} is on the allow list`)
    let category = categoryOf.get(baseId(id))
    if (!category) return result('unresolved', `unknown license ${id}`)
    if (exception) {
      const { linking, other } = catalog.spdxExceptions
      if (!listed([...linking, ...other], exception)) return result('unresolved', `unknown license exception ${exception}`)
      // These exceptions allow linking from code under any license.
      if (category === 'strong-copyleft' && listed(linking, exception)) category = 'weak-copyleft'
    }
    if (category === 'source-available') return result('unresolved', `${id} restricts the use: read the terms, then record an exception or a purchase`)
    if (category === 'non-commercial') {
      if (project.commercial === null) return result('unresolved', `${id} forbids commercial use and project.commercial is not set`)
      return project.commercial ? result('denied', `${id} forbids commercial use`) : result('allowed', `${id}, non-commercial project`)
    }
    if (catalog.deliveryAllows[delivery].includes(category)) return result('allowed', `${id} (${category})`)
    if (dev) return result('allowed', `${id} (${category}), development only, not delivered`)
    return result('denied', `${id} (${category}) is not allowed in ${delivery} code`)
  }

  const judgeVendor = (terms) => {
    if (!terms.freeTier) return result('unresolved', `${terms.name} needs a paid license and no purchase is recorded (${terms.url})`)
    const { name, conditions, obligation } = terms.freeTier
    const missing = []
    const broken = []
    for (const { fact, op, value } of conditions) {
      const actual = company[fact]
      if (actual === null) missing.push(fact)
      else if (!(op === '<' ? actual < value : op === '<=' ? actual <= value : actual === value)) broken.push(`${fact} must be ${op} ${value}`)
    }
    if (broken.length) return result('denied', `not eligible for the ${name}: ${broken.join(', ')}; buy a license and record it in purchases (${terms.url})`)
    if (missing.length) return result('unresolved', `${name}: set company.${missing.join(', company.')} or record a purchase (${terms.url})`)
    return { ...result('allowed', `eligible for the ${name}`), notice: `${name}: ${obligation}` }
  }

  /** pkg: { name, version, license: string | null, dev: boolean, note?: string } */
  return function evaluate(pkg, delivery) {
    const covers = (entry) => entry.packages.some((p) => globMatch(p, pkg.name) || globMatch(p, `${pkg.name}@${pkg.version}`))
    const exceptions = (policy.exceptions ?? []).filter(covers)
    const exception = exceptions.find(valid)
    if (exception) return result('allowed', `exception: ${exception.reason} (${exception['approved-by']})`)

    const purchases = (policy.purchases ?? []).filter(covers)
    const purchase = purchases.find(valid)
    if (purchase) {
      if (purchase.seats != null && project.developers === null)
        return result('unresolved', `purchased license (${purchase.reference}) has a seat limit and project.developers is not set`)
      if (purchase.seats != null && purchase.seats < project.developers)
        return result('denied', `purchased license (${purchase.reference}) has fewer seats than the project has developers`)
      return result('allowed', `purchased: ${purchase.reference}`)
    }

    const spdx = pkg.license ? evaluateExpression(aliasOf(pkg.license, catalog.aliases) ?? pkg.license, judgeId(delivery, pkg.dev)) : null
    const terms = catalog.vendorTerms.find((t) => t.packages.some((p) => globMatch(p, pkg.name)) && !(t.onlyForCustomLicense && pkg.license && !/^see licen[cs]e/i.test(pkg.license)))
    const rated = terms
      ? judgeVendor(terms)
      : (spdx ?? result('unresolved', pkg.note ?? (pkg.license ? `license is not an SPDX expression: ${pkg.license}` : 'no license declared')))
    const expired = [...exceptions, ...purchases][0]
    return expired && rated.status !== 'allowed' ? result(rated.status, `${rated.reason}; the recorded entry expired on ${expired.expires}`) : rated
  }
}
