# `secure-npmrc`

This project demonstrates a hardened npm setup via the repository `.npmrc` and includes scripts to verify that each configured protection actually works.

## Available npm scripts

### `npm run build`

Runs the TypeScript compiler (`tsc`) and builds the project from `src/` into the configured output directory.

### `npm run verify:npmrc`

Runs `scripts/verify-npmrc.mjs`, an end-to-end verification suite for the `.npmrc` hardening rules.

### `npm run verify:npmrc:manual`

Generates a set of manual verification fixtures under `tmp/verify-npmrc-manual/`, one directory per verifier. Each fixture contains an `app/` project with the `package.json`, matching `.npmrc`, and `README.md` needed to reproduce the corresponding check by hand.

### `npm run verify:npmrc:<name>`

Runs a single verification from `scripts/verify-npmrc.mjs`.

Available per-check scripts:

- `npm run verify:npmrc:ignore-scripts`
- `npm run verify:npmrc:allow-git`
- `npm run verify:npmrc:min-release-age`
- `npm run verify:npmrc:save-exact`
- `npm run verify:npmrc:engine-strict`
- `npm run verify:npmrc:strict-ssl`
- `npm run verify:npmrc:always-auth`

The verifier creates temporary fixture projects and executes targeted npm commands to prove that each option is enforced:

- `ignore-scripts=true`: confirms lifecycle scripts such as `postinstall` do not run
- `allow-git=none`: confirms git-based dependencies are rejected
- `min-release-age=3`: confirms very recent package versions are blocked
- `save-exact=true`: confirms installed dependencies are written with exact versions
- `engine-strict=true`: confirms packages with incompatible engine requirements are rejected
- `strict-ssl=true`: confirms invalid TLS certificates are refused
- `always-auth=true`: confirms credentials are sent for metadata requests

The same script can also generate persistent manual fixtures for exploratory testing:

```sh
npm run verify:npmrc:manual
```

By default, this writes one directory per verifier into `tmp/verify-npmrc-manual/`, with the runnable npm project living in each fixture's `app/` directory. You can override the output location by running:

```sh
node scripts/verify-npmrc.mjs --manual-fixtures=./some/output/path
```

## Verification script details

The verification script is intentionally self-contained:

- it copies the repository `.npmrc` into temporary test projects
- it uses local fixture packages where possible to avoid unnecessary external dependencies
- it uses live registry/network checks only for options that must be validated against a registry or TLS endpoint
- it cleans up all temporary directories after each check

### How each verification works

All checks are registered in `scripts/verify-npmrc.mjs` and then executed one by one:

```js
const verifications = [
  ['ignore-scripts', verifyIgnoreScripts],
  ['allow-git', verifyAllowGit],
  ['min-release-age', verifyMinReleaseAge],
  ['save-exact', verifySaveExact],
  ['engine-strict', verifyEngineStrict],
  ['strict-ssl', verifyStrictSsl],
  ['always-auth', verifyAlwaysAuth],
]
```

Each verifier runs inside a temporary directory created by `withTempDir()`, and most fixtures are bootstrapped with `setupProject()` so the repository `.npmrc` is copied into the test project before npm is invoked.

#### `verify:npmrc:ignore-scripts`

- What it proves:
  - `ignore-scripts=true` prevents lifecycle hooks such as `postinstall` from running during `npm install`.
- How it works:
  - The verifier creates a local package whose `postinstall` script writes a marker file into the consuming app directory.
  - It installs that package into a temporary app that uses the repository `.npmrc`.
  - It then asserts that the marker file does not exist, which means the script never ran.

```js
scripts: {
  postinstall: 'node postinstall.js',
},

await runNpm(['install', packageDir], { cwd: appDir })

const markerPath = path.join(appDir, 'postinstall-ran.txt')
await assert.rejects(readFile(markerPath, 'utf8'), /ENOENT/)
```

#### `verify:npmrc:allow-git`

- What it proves:
  - `allow-git=none` rejects git-based dependencies.
- How it works:
  - The verifier creates a local git repository containing a minimal npm package.
  - It tries to install that package via a `git+file://...` URL.
  - The install is expected to fail, and the verifier matches the error output against git-blocking messages.

```js
await execFile('git', ['init'], { cwd: repoDir })
// ... create commit ...

const result = await runNpm(['install', `git+file://${repoDir}`], {
  cwd: appDir,
  expectFailure: true,
})
assert.match(result.stderr, /git dependencies are disabled|fetching packages of type "git" have been disabled|unsupported URL type|allow-git/i)
```

#### `verify:npmrc:min-release-age`

- What it proves:
  - `min-release-age=3` blocks versions published too recently while still allowing older versions.
- How it works:
  - `findRecentRegistryPackage()` queries npm metadata for several popular packages and looks for one package that has both:
    - a version newer than 3 days, and
    - a version older than 3 days.
  - The verifier then tries to install the recent version and expects failure.
  - After that it installs the older version and confirms that `package.json` contains that allowed version.

```js
const candidate = await findRecentRegistryPackage()

const blocked = await runNpm([
  'install',
  `${candidate.name}@${candidate.recentVersion}`,
  '--package-lock-only',
], {
  cwd: appDir,
  expectFailure: true,
})

await runNpm(['install', `${candidate.name}@${candidate.safeVersion}`, '--package-lock-only'], { cwd: appDir })
assert.equal(packageJson.dependencies[candidate.name], candidate.safeVersion)
```

#### `verify:npmrc:save-exact`

- What it proves:
  - `save-exact=true` stores an exact dependency version instead of a range such as `^7.0.0`.
- How it works:
  - The verifier installs `is-number@7.0.0` into a temporary project.
  - It reads `package.json` afterward and checks that the dependency value is exactly `7.0.0`.

```js
await runNpm(['install', 'is-number@7.0.0', '--package-lock-only'], { cwd: dir })

const packageJson = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
assert.equal(packageJson.dependencies['is-number'], '7.0.0')
```

#### `verify:npmrc:engine-strict`

- What it proves:
  - `engine-strict=true` blocks packages whose declared Node engine is incompatible with the current runtime.
- How it works:
  - The verifier creates a local package with an impossible engine requirement: `>=999.0.0`.
  - It tries to install that package into a temporary app.
  - The install must fail, and stderr must contain an engine-related error.

```js
const packageDir = await makePackageDir(
  dir,
  'engine-locked',
  { engines: { node: '>=999.0.0' } },
  { 'index.js': 'module.exports = 1\n' },
)

const result = await runNpm(['install', packageDir], { cwd: appDir, expectFailure: true })
assert.match(result.stderr, /EBADENGINE|engine/i)
```

#### `verify:npmrc:strict-ssl`

- What it proves:
  - `strict-ssl=true` refuses registries with invalid TLS certificates.
- How it works:
  - The verifier points npm at `https://self-signed.badssl.com/` using `npm view`.
  - It disables retries to make the failure immediate and deterministic.
  - The request must fail with an SSL or certificate-related error.

```js
const result = await runNpm([
  'view',
  'anything',
  'version',
  '--registry',
  'https://self-signed.badssl.com/',
  '--fetch-retries=0',
], {
  cwd: dir,
  expectFailure: true,
})

assert.match(result.stderr, /self-signed|certificate|SSL/i)
```

#### `verify:npmrc:always-auth`

- What it proves:
  - `always-auth=true` sends credentials even for metadata requests.
- How it works:
  - The verifier starts a local HTTP server that behaves like a tiny npm registry and captures the incoming `Authorization` header.
  - It writes a temporary `.npmrc` pointing `registry=` to that server and adds an `_authToken` entry.
  - It performs `npm view auth-probe version` and then checks that the server saw `Bearer very-secret-token`.

```js
const server = http.createServer((request, response) => {
  seenAuthHeader = request.headers.authorization ?? null
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify({
    name: 'auth-probe',
    'dist-tags': { latest: '1.0.0' },
    versions: { '1.0.0': { name: 'auth-probe', version: '1.0.0' } },
  }))
})

await copyNpmrc(
  dir,
  `registry=http://127.0.0.1:${port}/\n//127.0.0.1:${port}/:_authToken=very-secret-token\n`,
)

await runNpm(['view', 'auth-probe', 'version', '--fetch-retries=0'], { cwd: dir })
assert.equal(seenAuthHeader, 'Bearer very-secret-token')
```

## Typical usage

```bash
npm run verify:npmrc
npm run verify:npmrc:save-exact
```

Use this after changing `.npmrc`, upgrading npm, or adjusting the verification logic.
