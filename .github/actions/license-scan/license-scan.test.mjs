import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { coversProject, parseComposer, parseCsproj, parseGoMod, parseNugetLock, parsePackageLock, parsePnpm, parseRequirements, parseUv, parseYarn, publicNpmFilter, publicNpmName } from './lockfiles.mjs'
import { aliasOf, createPolicy, evaluateExpression, validate } from './policy.mjs'
import { createLookup, pypiLicense } from './registries.mjs'

const read = (file) => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'))
const catalog = read('catalog.json')
const small = { 'annual-revenue-usd': 500_000, employees: 9, developers: 4, 'outside-funding-usd': 3_000_000, 'public-sector': false }
const unknown = { 'annual-revenue-usd': null, employees: null, developers: null, 'outside-funding-usd': null, 'public-sector': null }
const status = (pkg, { delivery = 'distributed', company = small, project = {}, ...rest } = {}) =>
  createPolicy({ company, project: { commercial: true, developers: null, ...project }, ...rest }, catalog, '2026-12-29')(
    { name: 'a/b', version: '1.0.0', license: 'MIT', dev: false, ...pkg },
    delivery,
  ).status
const prime = { name: 'primevue', license: 'SEE LICENSE IN LICENSE.md' }

test('copyleft depends on the delivery', () => {
  const expected = {
    'MIT': ['allowed', 'allowed', 'allowed'],
    'MPL-2.0': ['allowed', 'allowed', 'allowed'],
    'GPL-3.0-or-later': ['denied', 'allowed', 'allowed'],
    'AGPL-3.0-only': ['denied', 'denied', 'allowed'],
  }
  for (const [license, results] of Object.entries(expected))
    assert.deepEqual(['distributed', 'hosted', 'internal'].map((delivery) => status({ license }, { delivery })), results, license)
  assert.equal(status({ license: 'GPL-3.0-only', dev: true }), 'allowed')
})

test('expressions: OR takes the best, AND the worst, AND binds stronger', () => {
  assert.equal(status({ license: '(BSD-3-Clause) OR (GPL-2.0-only)' }), 'allowed')
  assert.equal(status({ license: 'MIT AND GPL-2.0-only' }), 'denied')
  assert.equal(status({ license: 'MIT OR MIT AND GPL-2.0-only' }), 'allowed')
  assert.equal(status({ license: '(MIT OR MIT) AND GPL-2.0-only' }), 'denied')
  assert.equal(status({ license: 'GPL-2.0-only WITH Classpath-exception-2.0' }), 'allowed')
  assert.equal(status({ license: 'Apache-2.0 WITH LLVM-exception' }), 'allowed')
  assert.equal(status({ license: 'MIT WITH typo' }), 'unresolved')
  for (const bad of ['MIT WITH AND', 'MIT WITH', 'SEE LICENSE IN x', '(MIT', 'MIT OR', '']) assert.equal(evaluateExpression(bad, () => ({ status: 'allowed' })), null)
})

test('unknown, missing, non-commercial and source-available licenses', () => {
  for (const license of [null, 'Foo-1.0', 'proprietary', 'BUSL-1.1']) assert.equal(status({ license }), 'unresolved')
  assert.equal(status({ license: 'CC-BY-NC-4.0' }), 'denied')
  assert.equal(status({ license: 'CC-BY-NC-4.0' }, { project: { commercial: false } }), 'allowed')
  assert.equal(status({ license: 'CC-BY-NC-4.0', dev: true }), 'denied')
})

test('company thresholds decide the PrimeUI community license', () => {
  assert.equal(status(prime), 'allowed')
  assert.equal(status(prime, { company: unknown }), 'unresolved')
  const over = { 'annual-revenue-usd': 1_000_000, employees: 10, developers: 5, 'outside-funding-usd': 3_000_001, 'public-sector': true }
  for (const [fact, value] of Object.entries(over)) {
    assert.equal(status(prime, { company: { ...small, [fact]: value } }), 'denied', fact)
    assert.equal(status(prime, { company: { ...unknown, [fact]: value } }), 'denied', `${fact} alone`)
    assert.equal(status(prime, { company: { ...small, [fact]: null } }), 'unresolved', `${fact} missing`)
  }
  assert.equal(status({ name: 'primevue', license: 'MIT' }, { company: unknown }), 'allowed') // PrimeVue 4
  assert.equal(status({ name: 'primevue', license: 'Foo-1.0' }), 'unresolved') // new terms, not the known ones
  assert.equal(status({ name: 'primevue', license: 'MIT OR' }), 'unresolved')
})

test('purchases: seats and expiry; vendor terms beat the declared license', () => {
  const nova = { name: 'laravel/nova', license: 'MIT' }
  const buy = (extra) => ({ purchases: [{ packages: ['laravel/*'], reference: 'INV-1', ...extra }], project: { developers: 3 } })
  assert.equal(status(nova), 'unresolved')
  assert.equal(status(nova, buy({ expires: '2026-12-29' })), 'allowed')
  assert.equal(status(nova, buy({ expires: '2026-12-28' })), 'unresolved')
  assert.equal(status(nova, buy({ seats: 3 })), 'allowed')
  assert.equal(status(nova, buy({ seats: 2 })), 'denied')
  assert.equal(status(nova, { ...buy({ seats: 9 }), project: { developers: null } }), 'unresolved')
})

test('exceptions and license lists', () => {
  const gpl = { license: 'GPL-3.0-only' }
  const exception = (p) => ({ exceptions: [{ packages: [p], reason: 'r', 'approved-by': 'x' }] })
  assert.equal(status(gpl, exception('a/b@1.0.0')), 'allowed')
  assert.equal(status(gpl, exception('a/b@2.*')), 'denied')
  assert.equal(status(gpl, { 'allow-licenses': ['GPL-3.0'] }), 'allowed')
  assert.equal(status({}, { 'deny-licenses': ['MIT'] }), 'denied')
})

test('the policy schema rejects typos, wrong types and missing keys', () => {
  const schema = read('licensing.schema.json')
  const policy = { version: 1, company: unknown, project: { commercial: true, developers: null, delivery: 'hosted' }, 'fail-on': ['denied'] }
  assert.deepEqual(validate(policy, schema), [])
  assert.equal(validate({ ...policy, exeptions: [] }, schema).length, 1)
  assert.equal(validate({ ...policy, 'fail-on': ['deny'] }, schema).length, 1)
  assert.equal(validate({ ...policy, company: { ...unknown, employees: '12' } }, schema).length, 1)
  assert.equal(validate({ ...policy, company: {} }, schema).length, 5)
  for (const bad of [NaN, Infinity]) assert.equal(validate({ ...policy, company: { ...unknown, 'annual-revenue-usd': bad } }, schema).length, 1)
  assert.equal(validate({ ...policy, purchases: [{ packages: ['x'], reference: ' ', expires: 'soon' }] }, schema).length, 2)
  for (const [expires, errors] of [['2026-99-99', 1], ['2026-02-30', 1], ['2026-02-28', 0]])
    assert.equal(validate({ ...policy, purchases: [{ packages: ['x'], reference: 'r', expires }] }, schema).length, errors, expires)
})

test('lock files', () => {
  const composer = parseComposer(JSON.stringify({ packages: [{ name: 'a/a', version: '1', license: ['MIT', 'GPL-2.0-only'] }], 'packages-dev': [{ name: 'b/b', version: '2' }] }))
  assert.deepEqual(composer.map((p) => [p.license, p.dev]), [['(MIT) OR (GPL-2.0-only)', false], [null, true]])

  const npm = parsePackageLock(JSON.stringify({ packages: { '': {}, 'node_modules/@s/a': { version: '1', license: 'MIT' }, 'node_modules/x/node_modules/b': { version: '2', dev: true }, 'node_modules/w': { link: true }, 'node_modules/o': { devOptional: true } } }))
  assert.deepEqual(npm.map((p) => [p.name, p.dev]), [['@s/a', false], ['b', true], ['o', false]])

  const url = (n) => `  resolved "https://registry.yarnpkg.com/${n}/-/x-1.0.0.tgz#abc"`
  const yarn = ['# yarn lockfile v1', '', '"@s/a@^1.0.0", "@s/a@^1.1.0":', '  version "1.1.0"', url('@s/a'), '  dependencies:', '    shared "^1.0.0"', '',
    'shared@^1.0.0:', '  version "1.0.0"', url('shared'), '', 'tool@^2.0.0:', '  version "2.0.0"', url('tool'), '  dependencies:', '    shared "^1.0.0"', '    only-dev "1 || 2"', '',
    '"only-dev@1 || 2":', '  version "2.0.0"', url('only-dev'), '', 'orphan@1:', '  version "1.0.0"', ''].join('\n')
  const packages = parseYarn(yarn, () => ({ dependencies: { '@s/a': '^1.0.0' }, devDependencies: { tool: '^2.0.0' } }))
  assert.deepEqual(packages.map((p) => [p.name, p.version, p.dev]), [['@s/a', '1.1.0', false], ['shared', '1.0.0', false], ['tool', '2.0.0', true], ['only-dev', '2.0.0', true], ['orphan', '1.0.0', false]])
  const isPublic = publicNpmFilter(['@s:registry=https://npm.example.test'])
  assert.deepEqual(parseYarn(yarn, () => ({}), isPublic).filter((p) => p.lookup).map((p) => p.name), ['shared', 'tool', 'only-dev'])
})

test('only public packages are looked up, aliases by their real name', () => {
  assert.equal(publicNpmName('https://registry.yarnpkg.com/@s/real/-/real-1.0.0.tgz#a'), '@s/real')
  assert.equal(publicNpmName('https://npm.example.test/@s/a/-/a-1.0.0.tgz'), null)
  assert.equal(publicNpmName('git+ssh://git@github.com/a/b.git#abc'), null)
  assert.equal(publicNpmName(undefined), null)
})

const example = readFileSync(new URL('licensing.example.yaml', import.meta.url), 'utf8')

/** Runs the scan as the action does, in a repository with the given licensing.yaml and one Composer package. */
function run(config, license, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'license-scan-'))
  try {
    mkdirSync(join(dir, '.github'))
    if (config !== null) writeFileSync(join(dir, '.github/licensing.yaml'), config)
    writeFileSync(join(dir, 'composer.lock'), JSON.stringify({ packages: [{ name: 'x/y', version: '1', license: [license] }] }))
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(dir, path, '..'), { recursive: true })
      writeFileSync(join(dir, path), content)
    }
    const env = { PATH: process.env.PATH, GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: join(dir, 'summary.md') }
    const { status, stdout } = spawnSync(process.execPath, [fileURLToPath(new URL('main.mjs', import.meta.url))], { cwd: dir, env, encoding: 'utf8' })
    return { status, stdout }
  } finally {
    rmSync(dir, { recursive: true })
  }
}

test('the action: exit code and message', () => {
  assert.equal(run(example, 'MIT').status, 0)

  const gpl = run(example, 'GPL-3.0-only')
  assert.equal(gpl.status, 1)
  assert.match(gpl.stdout, /^::error file=composer\.lock,title=License denied::x\/y 1/m)

  const unknownLicense = run(example.replace('fail-on: [denied, unresolved]', 'fail-on: [denied]'), 'Foo-1.0')
  assert.equal(unknownLicense.status, 0)
  assert.match(unknownLicense.stdout, /^::warning /m)

  const bought = `${example.replace('purchases: []', '')}\npurchases:\n  - packages: ["x/*"]\n    reference: INV-1\n    expires: 2999-12-31\n`
  assert.equal(run(bought, 'proprietary').status, 0)

  for (const [config, message] of [
    [null, /licensing\.yaml is missing/],
    [example.replace('fail-on:', 'failon:'), /unknown key/],
    [example.replace('version: 1', 'version: 2'), /policy\.version/],
    [`${example}\nversion: 1\n`, /duplicate/i],
  ]) {
    const broken = run(config, 'MIT')
    assert.equal(broken.status, 2)
    assert.match(broken.stdout, message)
  }
})

test('the action: a manifest without a lock file is unresolved', () => {
  const manifest = JSON.stringify({ dependencies: { a: '1' } })
  const missing = run(example, 'MIT', { 'web/package.json': manifest })
  assert.equal(missing.status, 1)
  assert.match(missing.stdout, /file=web\/package\.json.*no lock file/)
  assert.equal(run(example, 'MIT', { 'web/package.json': manifest, 'package-lock.json': '{"packages":{}}' }).status, 1)
  const workspace = { 'web/package.json': manifest, 'package-lock.json': '{"packages":{"web":{}}}' }
  assert.equal(run(example, 'MIT', workspace).status, 0)
  assert.equal(run(example, 'MIT', { 'web/package.json': '{}', 'lib/composer.json': '{"require":{"php":"^8"}}' }).status, 0)
})

test('the action: an unsupported version of a lock file follows fail-on', () => {
  const files = { 'pnpm-lock.yaml': "lockfileVersion: '6.0'\n", 'package.json': '{}', 'old/package-lock.json': '{"lockfileVersion":1}' }
  const strict = run(example, 'MIT', files)
  assert.equal(strict.status, 1)
  assert.equal(strict.stdout.match(/^::error /gm).length, 2)
  assert.equal(run(example.replace('[denied, unresolved]', '[denied]'), 'MIT', files).status, 0)
})

test('the action: paths cannot break out of the annotation', { skip: process.platform === 'win32' }, () => {
  const { stdout } = run(example, 'MIT', { 'a,b:c\n::error::x/Cargo.lock': '' })
  assert.match(stdout, /file=a%2Cb%3Ac%0A%3A%3Aerror%3A%3Ax\/Cargo\.lock,title/)
  assert.doesNotMatch(stdout, /^::error::x/m)
})

test('the action: a free tier shows its obligation', () => {
  const eligible = example
    .replace('annual-revenue-usd: null', 'annual-revenue-usd: 1')
    .replace('employees: null', 'employees: 1')
    .replace('developers: null', 'developers: 1')
    .replace('outside-funding-usd: null', 'outside-funding-usd: 0')
    .replace('public-sector: null', 'public-sector: false')
  const lock = { packages: { 'node_modules/primevue': { version: '5.0.0', license: 'SEE LICENSE IN LICENSE.md' } } }
  const { status, stdout } = run(eligible, 'MIT', { 'package-lock.json': JSON.stringify(lock) })
  assert.equal(status, 0)
  assert.match(stdout, /^::notice .*license key, renewed every 12 months/m)
})

const devOf = (packages) => Object.fromEntries(packages.map((p) => [p.name, p.dev]))

test('Yarn 2+: workspaces, dev dependencies, aliases and private scopes', () => {
  const lock = `__metadata:
  version: 8

"app@workspace:.":
  resolution: "app@workspace:."
  dependencies:
    lib: "workspace:*"
    tool: "npm:^1.0.0"
  linkType: soft

"lib@workspace:*, lib@workspace:packages/lib":
  resolution: "lib@workspace:packages/lib"
  dependencies:
    shared: "npm:^2.0.0"
  linkType: soft

"tool@npm:^1.0.0":
  version: 1.0.0
  resolution: "tool@npm:1.0.0"
  dependencies:
    deep: "npm:1"
    shared: "npm:^2.0.0"

"deep@npm:1":
  version: 1.0.0
  resolution: "deep@npm:1.0.0"

"shared@npm:^2.0.0":
  version: 2.0.0
  resolution: "shared@npm:2.0.0"

"@own/x@npm:1.0.0":
  version: 1.0.0
  resolution: "@own/x@npm:1.0.0"
`
  const manifests = { '.': { dependencies: { lib: 'workspace:*' }, devDependencies: { tool: '^1.0.0' } }, 'packages/lib': { dependencies: { shared: '^2.0.0' } } }
  const isPublic = publicNpmFilter([], ['npmScopes:\n  own:\n    npmRegistryServer: https://npm.example.test\n'])
  const packages = parseYarn(lock, (dir) => manifests[dir], isPublic)
  assert.deepEqual(devOf(packages), { tool: true, deep: true, shared: false, '@own/x': false })
  assert.deepEqual(packages.filter((p) => !p.lookup).map((p) => p.name), ['@own/x'])
})

test('private npm registries are read from .npmrc', () => {
  const isPublic = publicNpmFilter(['@own:registry=https://npm.example.test/\n//npm.example.test/:_authToken=x', ''])
  assert.deepEqual([isPublic('@own/a'), isPublic('vue')], [false, true])
  assert.equal(publicNpmFilter(['registry=https://npm.example.test'])('vue'), false)
  assert.equal(publicNpmFilter(['registry=https://npm.example.test', 'registry=https://registry.npmjs.org/'])('vue'), true)
})

test('pnpm: importers, peers and aliases', () => {
  const lock = `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      a: { specifier: ^1.0.0, version: 1.0.0(peer@3.0.0) }
      renamed: { specifier: npm:real@1, version: real@1.0.0 }
    devDependencies:
      tool: { specifier: ^1.0.0, version: 1.0.0 }
packages:
  a@1.0.0: { resolution: { integrity: x } }
  peer@3.0.0: { resolution: { integrity: x } }
  real@1.0.0: { resolution: { integrity: x } }
  tool@1.0.0: { resolution: { integrity: x } }
  '@s/git@https://codeload.github.com/s/git/tar.gz/abc': { resolution: { tarball: https://codeload.github.com/s/git/tar.gz/abc }, version: 1.0.0 }
snapshots:
  a@1.0.0(peer@3.0.0): { dependencies: { peer: 3.0.0 } }
  peer@3.0.0: {}
  real@1.0.0: {}
  tool@1.0.0: { dependencies: { peer: 3.0.0 } }
`
  const packages = parsePnpm(lock)
  assert.deepEqual(devOf(packages), { a: false, peer: false, real: false, tool: true, '@s/git': false })
  assert.deepEqual(packages.filter((p) => !p.lookup).map((p) => [p.name, p.version]), [['@s/git', '1.0.0']])
})

test('uv: groups, extras, git and the PyTorch index', () => {
  const pypi = 'source = { registry = "https://pypi.org/simple" }'
  const lock = `version = 1
[[package]]
name = "app"
version = "0.1.0"
source = { virtual = "." }
dependencies = [{ name = "web", extra = ["fast"] }, { name = "torch" }]
[package.dev-dependencies]
dev = [{ name = "pytest" }, { name = "web", extra = ["docs"] }]
[[package]]
name = "web"
version = "1.0.0"
${pypi}
[package.optional-dependencies]
fast = [{ name = "speed" }]
docs = [{ name = "sphinx" }]
[[package]]
name = "speed"
version = "1.0.0"
${pypi}
[[package]]
name = "sphinx"
version = "1.0.0"
${pypi}
[[package]]
name = "pytest"
version = "8.0.0"
${pypi}
[[package]]
name = "torch"
version = "2.5.1+cu124"
source = { registry = "https://download.pytorch.org/whl/cu124" }
[[package]]
name = "forked"
version = "1.0.0"
source = { git = "https://github.com/a/forked#abc" }
[[package]]
name = "internal"
version = "1.0.0"
source = { registry = "https://pypi.example.test/simple" }
`
  const packages = parseUv(lock)
  assert.deepEqual(devOf(packages), { web: false, speed: false, sphinx: true, pytest: true, torch: false, forked: false, internal: false })
  assert.deepEqual(packages.find((p) => p.name === 'torch').lookup, { system: 'pypi', name: 'torch', version: '2.5.1' })
  assert.deepEqual(packages.filter((p) => !p.lookup).map((p) => p.name), ['forked', 'internal'])
})

test('requirements files', () => {
  const r = parseRequirements('# comment\n-r base.txt\nDjango==5.1 # why\nuvicorn[standard]>=0.30,<1\nrequests\nx==1.*\npkg @ git+https://github.com/a/b\nh==2.0 \\\n    --hash=sha256:aa\ny==1.0 ; python_version < "3.9"\n')
  assert.deepEqual(r.packages.map((p) => [p.name, p.version, p.lookup?.version]), [['Django', '5.1', '5.1'], ['uvicorn', '', undefined], ['requests', '', undefined], ['x', '', undefined], ['pkg', '', undefined], ['h', '2.0', '2.0'], ['y', '1.0', '1.0']])
  assert.equal(r.packages[4].lookup, undefined)
  assert.deepEqual([r.includes, r.complete], [['base.txt'], true])
  assert.equal(parseRequirements('a==1\n').complete, false)
  const sources = parseRequirements('-e .\n-e ./lib[x]\n../shared\n-e git+https://github.com/a/tool.git@main#egg=tool\nhttps://example.test/dist/pkg-1.0.whl\n./wheels/own-1.0.whl\nname @ https://example.test/x.zip\n')
  assert.deepEqual(sources.packages.map((p) => [p.name, p.lookup]), [['tool', undefined], ['pkg-1.0.whl', undefined], ['own-1.0.whl', undefined], ['name', undefined]])
  for (const option of ['--no-index', '-f ./wheels', '--find-links=https://files.example.test', '-i https://pypi.example.test/simple']) assert.equal(parseRequirements(`${option}\na==1\n`).packages[0].lookup, undefined, option)
  assert.ok(parseRequirements('-f https://download.pytorch.org/whl/torch_stable.html\na==1\n').packages[0].lookup)
  assert.equal(parseRequirements('--extra-index-url https://pypi.example.test/simple\na==1\n').packages[0].lookup, undefined)
})

test('Go: indirect modules, replacements and own modules', () => {
  const mod = 'module github.com/acme/app\n\ngo 1.24\n\nrequire github.com/a/one v1.0.0\n\nrequire (\n\tgithub.com/b/two v1.2.0 // indirect\n\tgithub.com/acme/own v0.1.0\n\tgithub.com/c/local v1.0.0\n\tgithub.com/d/old v1.0.0\n)\n\nreplace github.com/c/local => ../local\n\nreplace (\n\tgithub.com/d/old v1.0.0 => github.com/e/new v2.0.0\n)\n'
  assert.deepEqual(parseGoMod(mod).map((p) => [p.name, p.lookup.name, p.lookup.version]), [['github.com/a/one', 'github.com/a/one', 'v1.0.0'], ['github.com/b/two', 'github.com/b/two', 'v1.2.0'], ['github.com/d/old', 'github.com/e/new', 'v2.0.0']])
})

test('.NET: project files, central versions and packages.lock.json', () => {
  const project = '<Project><ItemGroup><!-- <PackageReference Include="No" Version="1" /> --><PackageReference Include="A" Version="1.2.3" /><PackageReference Include="B" /><PackageReference Include="C"><Version>[1.0,2.0)</Version><PrivateAssets>all</PrivateAssets></PackageReference></ItemGroup></Project>'
  const central = '<Project><ItemGroup><PackageVersion Include="b" Version="2.0.0" /></ItemGroup></Project>'
  assert.deepEqual(parseCsproj(project, 'src/App.csproj', central).map((p) => [p.name, p.version, p.dev]), [['A', '1.2.3', false], ['B', '2.0.0', false], ['C', '', true]])
  for (const [name, dev] of Object.entries({ 'App.Tests': true, AppTests: true, Test: true, Contest: false, 'App.Latest': false })) assert.equal(parseCsproj(project, `src/${name}.csproj`)[0].dev, dev, name)
  const net8 = { A: { type: 'Direct', resolved: '1.0.0', dependencies: { deep: '1.0.0' } }, C: { type: 'Direct', resolved: '1.0.0', dependencies: { deep: '1.0.0', Analyzer: '1.0.0' } }, app: { type: 'Project' }, Deep: { type: 'Transitive', resolved: '1.0.0' }, Analyzer: { type: 'Transitive', resolved: '1.0.0' } }
  const lock = JSON.stringify({ dependencies: { 'net8.0': net8, 'net9.0': net8 } })
  assert.deepEqual(devOf(parseNugetLock(lock, [['src/App.csproj', project]])), { A: false, C: true, Deep: false, Analyzer: true })
  assert.deepEqual(devOf(parseNugetLock(lock, [])), { A: false, C: false, Deep: false, Analyzer: false })
  assert.ok(parseNugetLock(lock, [['App.Tests.csproj', project]]).every((p) => p.dev))
})

test('license texts and PyPI metadata', async () => {
  const { aliases } = catalog
  for (const [text, id] of Object.entries({ 'Apache License, Version 2.0': 'Apache-2.0', 'Apache 2.0 License': 'Apache-2.0', 'The MIT License': 'MIT', 'MIT License\n\nCopyright (c) x\n\nPermission': 'MIT', 'BSD 3-Clause License': 'BSD-3-Clause' })) assert.equal(aliasOf(text, aliases), id, text)
  for (const text of ['NVIDIA Proprietary Software', 'MIT with extra terms', 'constructor', '']) assert.equal(aliasOf(text, aliases), undefined, text)

  const ids = new Set(Object.values(catalog.categories).flat())
  const isKnown = (id) => ids.has(id)
  const license = (info) => pypiLicense(info, catalog, isKnown)
  assert.equal(license({ license_expression: 'MIT OR Apache-2.0', license: 'x' }), 'MIT OR Apache-2.0')
  assert.equal(license({ license: 'Dual License', classifiers: ['License :: OSI Approved :: MIT License', 'License :: OSI Approved :: GNU General Public License v3 (GPLv3)'] }), 'MIT AND GPL-3.0')
  assert.equal(license({ classifiers: ['License :: Other/Proprietary License'] }), 'LicenseRef-Other-Proprietary-License')
  assert.equal(license({}), null)

  const answers = {
    'https://pypi.org/pypi/a/1.0/json': { info: { version: '1.0' } },
    'https://api.deps.dev/v3/systems/pypi/packages/a/versions/1.0': { licenses: ['MIT'] },
    'https://api.deps.dev/v3/systems/go/packages/github.com%2Fa%2Fb/versions/v1': { licenses: ['MIT', 'GPL-3.0'] },
    'https://api.deps.dev/v3/systems/nuget/packages/N': { versions: [{ versionKey: { version: '1' } }, { versionKey: { version: '2' }, isDefault: true }] },
    'https://api.deps.dev/v3/systems/nuget/packages/N/versions/2': { licenses: ['Apache-2.0'] },
  }
  const lookup = createLookup(catalog, isKnown, async (url) => answers[url] ?? null)
  assert.equal(await lookup({ system: 'pypi', name: 'a', version: '1.0' }), 'MIT')
  assert.equal(await lookup({ system: 'go', name: 'github.com/a/b', version: 'v1' }), 'MIT AND GPL-3.0')
  assert.equal(await lookup({ system: 'nuget', name: 'N' }), 'Apache-2.0')
  assert.equal(await lookup({ system: 'npm', name: 'gone', version: '1' }), null)
})

test('the action: own packages are skipped, includes must be scanned, direct-only files are noted', () => {
  const own = example.replace('first-party: []', 'first-party: ["x/*"]')
  assert.equal(run(own, 'proprietary').status, 0)
  assert.match(run(example, 'MIT', { 'requirements.txt': '-r other.txt\n' }).stdout, /includes other\.txt, which is not scanned/)
  const project = '<Project><ItemGroup><PackageReference Include="x/own" Version="1.0.0" /></ItemGroup></Project>'
  assert.match(run(own, 'MIT', { 'App.csproj': project }).stdout, /^::notice .*App\.csproj lists only direct dependencies/m)
  assert.match(run(example, 'MIT', { 'pyproject.toml': '[project]\nname = "a"\ndependencies = ["b"]\n' }).stdout, /file=pyproject\.toml.*no lock file/)
})

test('the action: a nested lock file inherits the registry of the root', () => {
  const lock = '__metadata:\n  version: 8\n"@own/x@npm:1":\n  version: 1.0.0\n  resolution: "@own/x@npm:1.0.0"\n'
  const files = { '.npmrc': '@own:registry=https://npm.example.test/', 'packages/app/yarn.lock': lock, 'packages/app/package.json': '{}' }
  const npm = JSON.stringify({ packages: { 'node_modules/@own/y': { version: '2.0.0', resolved: 'https://registry.npmjs.org/@own/y/-/y-2.0.0.tgz' } } })
  assert.match(run(example, 'MIT', { ...files, 'web/package-lock.json': npm }).stdout, /@own\/y 2\.0\.0 .*not from the public npm registry/)
  assert.match(run(example, 'MIT', files).stdout, /@own\/x 1\.0\.0 .*not from the public npm registry/)
})

test('a lock file of a parent directory covers only the projects it lists', () => {
  const covers = (file, text, manifest = {}) => ['packages/a', 'other/a'].map((dir) => coversProject(file, text, dir, () => manifest))
  const yes = [true, false]
  assert.deepEqual(covers('package-lock.json', '{"packages":{"packages/a":{}}}'), yes)
  assert.deepEqual(covers('pnpm-lock.yaml', 'importers:\n  packages/a: {}\n'), yes)
  assert.deepEqual(covers('yarn.lock', '__metadata:\n  version: 8\n"a@workspace:packages/a":\n  resolution: "a@workspace:packages/a"\n'), yes)
  assert.deepEqual(covers('yarn.lock', '# yarn lockfile v1\n', { workspaces: ['packages/*'] }), yes)
  assert.deepEqual(covers('yarn.lock', '# yarn lockfile v1\n', { workspaces: { packages: ['./packages/**'] } }), yes)
  assert.deepEqual(covers('yarn.lock', '# yarn lockfile v1\n'), [false, false])
  assert.deepEqual(covers('uv.lock', '[[package]]\nname = "a"\nsource = { editable = "packages/a" }\n'), yes)
  assert.deepEqual(covers('composer.lock', '{"packages":[{"name":"x/a","dist":{"type":"path","url":"./packages/a"}}]}'), yes)
  assert.deepEqual(covers('requirements.txt', 'a==1'), [false, false])
})
