# License scan

The JavaScript action `.github/actions/license-scan` checks the licenses of the dependencies of a repository, transitive ones included. Each repository configures it in its own `.github/licensing.yaml`, like Dependabot: company size and revenue, who receives the code, purchased licenses and exceptions. Without that file the action fails.

It installs nothing and needs no secret. It is a technical check, not legal advice.

## Package managers

| Package manager | File | License from |
|---|---|---|
| Composer | `composer.lock` | the file |
| npm | `package-lock.json` (version 2 and 3) | the file, else the npm registry |
| Yarn | `yarn.lock` (1 and 2+) | npm registry |
| pnpm | `pnpm-lock.yaml` (version 9) | npm registry |
| uv | `uv.lock` | PyPI, else deps.dev |
| pip | `requirements*.txt`, `requirements/*.txt` | PyPI, else deps.dev |
| Go | `go.mod` | deps.dev |
| .NET | `packages.lock.json`, else `*.csproj` with `Directory.Packages.props` | deps.dev |

- A requirements file that is not compiled (`uv pip compile`, `pip-compile`) and a `*.csproj` list only direct dependencies. The job says so in a notice; use a lock file to have everything checked. Without a pinned version, the license of the latest release counts.
- Development dependencies are known for Composer, npm, Yarn, pnpm and uv. For pip the file name decides (`requirements-dev.txt`, `-test`, `-lint`, `-docs`), for .NET a test project or `PrivateAssets="all"`. Go modules all count as delivered.
- Reported as unresolved: Poetry, PDM, Pipenv, Conda, Bun, Cargo and Bundler files, `npm-shrinkwrap.json`, and a manifest with dependencies that no lock file covers. The lock file of a parent directory counts only if it lists the project (workspace or path dependency). Exclude test fixtures with `ignore-paths`.

**Names of private packages.** The names and versions of packages are sent to the public services above. Never sent: packages in `first-party`, packages the file shows to come from another registry, git or a path, npm scopes with another registry in `.npmrc` or `.yarnrc.yml`, and Go modules of the same GitHub owner. List other private packages (Go modules of another owner, NuGet feeds) in `first-party`.

## Use it

1. Copy [`licensing.example.yaml`](../.github/actions/license-scan/licensing.example.yaml) to `.github/licensing.yaml` and fill it in. Record only purchases that cover this project.
2. Add the job to a pull request workflow:

```yaml
  license-scan:
    name: License scan
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: convidera/devops-cli/.github/actions/license-scan@v0.7.0
```

3. Make it part of the required check. With a path filter, run it for every lock file and manifest in the table above, `.github/licensing.yaml` and the workflow.

The result is in the job summary and in annotations. Locally, with Node 22 or newer and a clone of this repository, run this in the root of the project:

```sh
node ../devops-cli/.github/actions/license-scan/main.mjs
```

## Results

| Result | Meaning |
|---|---|
| allowed | The license fits the policy. Not listed. |
| denied | Breaks the policy: GPL in delivered code, a free tier the company is too large for, too few seats. |
| unresolved | Cannot be decided: a company fact is `null`, the license is unknown, no purchase is recorded, a purchase has a seat limit but `project.developers` is `null`, the lock file is missing or its format is not supported. |

`fail-on` says which results fail the check. Use `[denied, unresolved]`. `[denied]` turns unresolved results into warnings, which helps when you introduce the scan in an existing repository.

## `.github/licensing.yaml`

An unknown key, a missing required key or a wrong type fails the job. The first line of the example gives editors completion through the schema.

| Key | Required | Meaning |
|---|---|---|
| `version` | yes | `1` |
| `company.annual-revenue-usd` | yes | Annual gross revenue in USD (non-profits: annual budget), including a controlling company and everything it controls |
| `company.employees`, `company.developers` | yes | All employees; all developers, not only those of this project |
| `company.outside-funding-usd` | yes | Outside capital ever received |
| `company.public-sector` | yes | Public body, government-funded organisation, university or school |
| `project.commercial` | yes | Commercial use, including paid client work |
| `project.developers` | yes | Developers on this project, compared with purchased seats |
| `project.delivery` | yes | Who gets the code, see below |
| `project.delivery-by-lockfile` | no | Another delivery for one lock file, for example `backend/composer.lock: hosted` |
| `fail-on` | yes | Results that fail the check |
| `allow-licenses`, `deny-licenses` | no | SPDX ids that are always allowed or denied |
| `purchases` | no | Bought licenses: `packages`, `reference` (invoice or contract), optional `seats` and `expires` |
| `exceptions` | no | Reviewed packages: `packages`, `reason`, `approved-by`, optional `expires` |
| `first-party` | no | Own packages: not checked, and their names are never sent to a public service |
| `ignore-paths` | no | Directories whose lock files are not scanned |

Company facts and `project.developers` may be `null` (not known). The facts are only compared with limits and never printed, but everyone who can read the repository can read the file: a rounded value on the right side of the limits is enough, and a public repository should not hold them. Never put a license key into the file.

```yaml
purchases:
  - packages: ["acme-ui", "@acme/*"] # quote names that start with @ or contain *
    reference: invoice 2026-123
    seats: 5
    expires: 2027-06-30

exceptions:
  - packages: ["some-package@1.*"]
    reason: The LICENSE file in the package is MIT, only the metadata is missing
    approved-by: Jane Doe
```

### Delivery

| `delivery` | When | Permissive, weak copyleft (MIT, MPL, LGPL) | GPL | AGPL |
|---|---|---|---|---|
| `distributed` | Others receive the code: handover to the client, code in the browser, app, on-premise | allowed | denied | denied |
| `hosted` | Runs only on our servers, for outside users | allowed | allowed | denied |
| `internal` | Used only by our own staff | allowed | allowed | allowed |

Copyleft in development dependencies is allowed, because they are not delivered. Terms that restrict the use itself (non-commercial, vendor terms) apply to them as well. `MIT OR GPL-2.0-only` counts as MIT.

### Vendor terms

`catalog.json` in the action holds the license categories and the terms a license id does not express: the PrimeUI Community License (revenue, employees, developers, funding, public sector), Scramble PRO and Laravel Nova. A new vendor with limits is a new entry there. If a free tier has a duty the scan cannot check, such as a license key to renew, the job shows it as a notice. Check the linked terms when they change and update `verified`.

## Limits

- If a public service is unreachable, the job fails.
- It trusts the license a package declares (or deps.dev detects) and does not read its files. Operating system packages in Docker images, fonts, images and copied code are not covered.
- It does not collect the license texts that MIT, Apache-2.0 and others require you to ship.
- An expired purchase shows up on the next pull request that runs the job.
- `licensing.yaml` is read from the pull request itself, so a dependency and its exception can be reviewed together. Protect the file with CODEOWNERS if only some people may approve exceptions.
