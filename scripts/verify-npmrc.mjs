import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { execFile as execFileCallback } from 'node:child_process'

const execFile = promisify(execFileCallback)

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const projectRoot = path.resolve(__dirname, '..')
const sourceNpmrc = path.join(projectRoot, '.npmrc')

const verifications = [
  ['ignore-scripts', verifyIgnoreScripts],
  ['allow-git', verifyAllowGit],
  ['min-release-age', verifyMinReleaseAge],
  ['save-exact', verifySaveExact],
  ['engine-strict', verifyEngineStrict],
  ['strict-ssl', verifyStrictSsl],
  ['always-auth', verifyAlwaysAuth],
]

const defaultManualFixturesDir = path.join(projectRoot, 'tmp', 'verify-npmrc-manual')

async function main() {
  const { createManualFixtures, manualFixturesDir, names } = parseArgs(process.argv.slice(2))
  const selected = selectVerifications(names)

  if (createManualFixtures) {
    await createManualVerificationFixtures(selected, manualFixturesDir)
    process.stdout.write(`Created ${selected.length} manual verification director${selected.length === 1 ? 'y' : 'ies'} in ${manualFixturesDir}.\n`)
    return
  }

  for (const [, verify] of selected) {
    process.stdout.write(`• ${verify.title}... `)
    await verify()
    process.stdout.write('ok\n')
  }

  process.stdout.write(`Verified ${selected.length} .npmrc option${selected.length === 1 ? '' : 's'}.\n`)
}

function parseArgs(args) {
  let createManualFixtures = false
  let manualFixturesDir = defaultManualFixturesDir
  const names = []

  for (const arg of args) {
    if (arg === '--manual-fixtures') {
      createManualFixtures = true
      continue
    }

    if (arg.startsWith('--manual-fixtures=')) {
      createManualFixtures = true
      manualFixturesDir = path.resolve(projectRoot, arg.slice('--manual-fixtures='.length))
      continue
    }

    names.push(arg)
  }

  return { createManualFixtures, manualFixturesDir, names }
}

function selectVerifications(names) {
  if (names.length === 0) {
    return verifications
  }

  const selected = names.map((name) => {
    const verification = verifications.find(([key]) => key === name)

    if (!verification) {
      const available = verifications.map(([key]) => key).join(', ')
      throw new Error(`Unknown verification "${name}". Available verifications: ${available}`)
    }

    return verification
  })

  return [...new Map(selected)]
}

async function withTempDir(callback) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'secure-npmrc-'))
  try {
    return await callback(dir)
  } finally {
    await rm(dir, { force: true, recursive: true })
  }
}

async function setupProject(dir, packageJson = {}) {
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'fixture', version: '1.0.0', private: true, ...packageJson }, null, 2) + '\n',
  )
  await copyNpmrc(dir)
}

async function copyNpmrc(dir, extra = '') {
  const base = await readFile(sourceNpmrc, 'utf8')
  await writeFile(path.join(dir, '.npmrc'), `${base}${extra}`)
}

async function runNpm(args, options = {}) {
  const { cwd, expectFailure = false, env = {} } = options
  const command = process.env.npm_execpath ? process.execPath : 'npm'
  const commandArgs = process.env.npm_execpath ? [process.env.npm_execpath, ...args] : args
  const childEnv = { ...process.env, ...env }
  delete childEnv.npm_config_always_auth
  delete childEnv.npm_package_json

  try {
    const result = await execFile(command, commandArgs, {
      cwd,
      env: childEnv,
      maxBuffer: 1024 * 1024 * 20,
    })

    if (expectFailure) {
      throw new Error(`Expected npm ${args.join(' ')} to fail, but it succeeded.`)
    }

    return { code: 0, stdout: result.stdout, stderr: result.stderr }
  } catch (error) {
    if (!expectFailure) {
      throw error
    }

    return {
      code: error.code ?? 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? '',
    }
  }
}

async function makePackageDir(baseDir, name, packageJson, files = {}) {
  const packageDir = path.join(baseDir, name)
  await mkdir(packageDir, { recursive: true })
  await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...packageJson }, null, 2) + '\n')

  for (const [relativePath, content] of Object.entries(files)) {
    const destination = path.join(packageDir, relativePath)
    await mkdir(path.dirname(destination), { recursive: true })
    await writeFile(destination, content)
  }

  return packageDir
}

async function writeFiles(baseDir, files) {
  for (const [relativePath, content] of Object.entries(files)) {
    const destination = path.join(baseDir, relativePath)
    await mkdir(path.dirname(destination), { recursive: true })
    await writeFile(destination, content)
  }
}

async function createManualVerificationFixtures(selected, outputDir) {
  await rm(outputDir, { force: true, recursive: true })
  await mkdir(outputDir, { recursive: true })

  const overviewLines = [
    '# Manual `.npmrc` verification fixtures',
    '',
    'This directory was generated by `scripts/verify-npmrc.mjs`.',
    '',
    'Each subdirectory maps to a verification in the automated suite and contains a `README.md` with step-by-step instructions for reproducing that verification manually.',
    '',
    'Generated fixtures:',
    ...selected.map(([key, verify]) => `- \`${key}\`: ${verify.title}`),
    '',
    'Re-generate everything with:',
    '',
    '```sh',
    'npm run verify:npmrc:manual',
    '```',
  ]

  await writeFile(path.join(outputDir, 'README.md'), overviewLines.join('\n') + '\n')

  for (const [key, verify] of selected) {
    const fixtureDir = path.join(outputDir, key)
    await mkdir(fixtureDir, { recursive: true })

    const manualFixture = await verify.manualFixture({ fixtureDir, outputDir })
    const projectDir = manualFixture.projectDir ? path.join(fixtureDir, manualFixture.projectDir) : fixtureDir
    await mkdir(projectDir, { recursive: true })
    const readmeLines = [
      `# ${key}`,
      '',
      `Automated assertion: ${verify.title}.`,
      '',
      '## Goal',
      '',
      manualFixture.goal,
      '',
      '## Included files',
      '',
      ...manualFixture.files.map((file) => `- \`${file}\``),
      '',
      '## Manual verification steps',
      '',
      ...manualFixture.steps.map((step, index) => `${index + 1}. ${step}`),
      '',
      '## Expected result',
      '',
      manualFixture.expected,
      '',
    ]

    if (!manualFixture.extraFiles['.npmrc'] && !manualFixture.extraFiles['app/.npmrc']) {
      await copyNpmrc(projectDir)
    }

    await writeFiles(fixtureDir, {
      ...manualFixture.extraFiles,
      [manualFixture.projectDir ? `${manualFixture.projectDir}/README.md` : 'README.md']: readmeLines.join('\n'),
    })
  }
}

function toPosixPath(targetPath) {
  return targetPath.split(path.sep).join('/')
}

async function createIgnoreScriptsManualFixture({ fixtureDir, outputDir }) {
  const packageDir = path.join(outputDir, 'shared', 'scripted-package')
  const packagePath = toPosixPath(path.relative(fixtureDir, packageDir))

  return {
    projectDir: 'app',
    goal: 'Confirm that `ignore-scripts=true` prevents lifecycle hooks such as `postinstall` from running.',
    files: ['app/.npmrc', 'app/package.json', 'app/README.md', packagePath],
    steps: [
      `From \`${toPosixPath(fixtureDir)}\`, run \`npm install ./../../shared/scripted-package\` inside the \`app/\` directory.`,
      'After the install completes, check whether `app/postinstall-ran.txt` exists.',
      `If you want extra evidence, inspect \`${packagePath}/postinstall.js\` to see that it would create that marker file when executed.`,
    ],
    expected: 'The install succeeds, but `app/postinstall-ran.txt` is absent because npm ignored the package lifecycle script.',
    extraFiles: {
      'app/package.json': JSON.stringify({ name: 'ignore-scripts-app', version: '1.0.0', private: true }, null, 2) + '\n',
      '../shared/scripted-package/package.json': JSON.stringify({
        name: 'scripted-package',
        version: '1.0.0',
        scripts: { postinstall: 'node postinstall.js' },
      }, null, 2) + '\n',
      '../shared/scripted-package/index.js': 'module.exports = 1\n',
      '../shared/scripted-package/postinstall.js': "require('node:fs').writeFileSync(require('node:path').join(process.env.INIT_CWD, 'postinstall-ran.txt'), 'ran')\n",
    },
  }
}

async function createAllowGitManualFixture({ fixtureDir }) {
  return {
    projectDir: 'app',
    goal: 'Confirm that `allow-git=none` rejects git-based dependencies.',
    files: ['app/.npmrc', 'app/package.json', 'app/README.md', 'git-package/package.json', 'git-package/index.js'],
    steps: [
      'In `git-package/`, run `git init`, then configure a throwaway username/email, add the files, and commit them.',
      'In `app/`, run `npm install git+file://$(cd ../git-package && pwd)`.',
      'Capture stderr from npm and confirm that it mentions git dependencies being disabled or `allow-git`.',
    ],
    expected: 'The install fails because git dependency fetching is blocked by the copied `.npmrc`.',
    extraFiles: {
      'app/package.json': JSON.stringify({ name: 'allow-git-app', version: '1.0.0', private: true }, null, 2) + '\n',
      'git-package/package.json': JSON.stringify({ name: 'git-package', version: '1.0.0' }, null, 2) + '\n',
      'git-package/index.js': 'module.exports = 1\n',
    },
  }
}

async function createMinReleaseAgeManualFixture({ fixtureDir }) {
  const candidate = await findRecentRegistryPackage()

  return {
    projectDir: 'app',
    goal: 'Confirm that `min-release-age=3` blocks newly published versions while allowing older ones.',
    files: ['app/.npmrc', 'app/package.json', 'app/README.md'],
    steps: [
      `This fixture already selected \`${candidate.name}\` with recent version \`${candidate.recentVersion}\` and safe version \`${candidate.safeVersion}\`.`,
      `In \`app/\`, run \`npm install ${candidate.name}@${candidate.recentVersion} --package-lock-only\` and confirm that npm rejects it.`,
      `Then run \`npm install ${candidate.name}@${candidate.safeVersion} --package-lock-only\` and inspect \`app/package.json\` to confirm the safe version was written.`,
    ],
    expected: `The recent version is blocked, while the older version is accepted and saved as \`${candidate.safeVersion}\` for \`${candidate.name}\`.`,
    extraFiles: {
      'app/package.json': JSON.stringify({ name: 'min-release-age-app', version: '1.0.0', private: true }, null, 2) + '\n',
    },
  }
}

async function createSaveExactManualFixture() {
  return {
    projectDir: 'app',
    goal: 'Confirm that `save-exact=true` stores exact dependency versions instead of version ranges.',
    files: ['app/.npmrc', 'app/package.json', 'app/README.md'],
    steps: [
      'In `app/`, run `npm install is-number@7.0.0 --package-lock-only`.',
      'Open `app/package.json` after the command completes.',
      'Verify that the dependency value is exactly `7.0.0`, not a range such as `^7.0.0`.',
    ],
    expected: '`app/package.json` contains `"is-number": "7.0.0"`.',
    extraFiles: {
      'app/package.json': JSON.stringify({ name: 'save-exact-app', version: '1.0.0', private: true }, null, 2) + '\n',
    },
  }
}

async function createEngineStrictManualFixture({ fixtureDir, outputDir }) {
  const packageDir = path.join(outputDir, 'shared', 'engine-locked')
  const packagePath = toPosixPath(path.relative(fixtureDir, packageDir))

  return {
    projectDir: 'app',
    goal: 'Confirm that `engine-strict=true` rejects packages whose `engines.node` requirement is incompatible with the current runtime.',
    files: ['app/.npmrc', 'app/package.json', 'app/README.md', packagePath],
    steps: [
      'In `app/`, run `npm install ./../../shared/engine-locked`.',
      'Watch stderr for an engine-related failure such as `EBADENGINE`.',
      `Optionally inspect \`${packagePath}/package.json\` to confirm it requires \`node >=999.0.0\`.`,
    ],
    expected: 'npm refuses to install the package because the declared engine is impossible to satisfy.',
    extraFiles: {
      'app/package.json': JSON.stringify({ name: 'engine-strict-app', version: '1.0.0', private: true }, null, 2) + '\n',
      '../shared/engine-locked/package.json': JSON.stringify({ name: 'engine-locked', version: '1.0.0', engines: { node: '>=999.0.0' } }, null, 2) + '\n',
      '../shared/engine-locked/index.js': 'module.exports = 1\n',
    },
  }
}

async function createStrictSslManualFixture() {
  return {
    projectDir: 'app',
    goal: 'Confirm that `strict-ssl=true` rejects registries with invalid TLS certificates.',
    files: ['app/.npmrc', 'app/package.json', 'app/README.md'],
    steps: [
      'In `app/`, run `npm view anything version --registry https://self-signed.badssl.com/ --fetch-retries=0`.',
      'Capture the error output from npm.',
      'Confirm that the failure mentions SSL, a certificate error, or a self-signed certificate.',
    ],
    expected: 'The request fails immediately because npm refuses the invalid TLS certificate.',
    extraFiles: {
      'app/package.json': JSON.stringify({ name: 'strict-ssl-app', version: '1.0.0', private: true }, null, 2) + '\n',
    },
  }
}

async function createAlwaysAuthManualFixture() {
  const probeScript = `import http from 'node:http'\n\nconst server = http.createServer((request, response) => {\n  console.log('authorization:', request.headers.authorization ?? '<missing>')\n  response.writeHead(200, { 'content-type': 'application/json' })\n  response.end(JSON.stringify({\n    name: 'auth-probe',\n    'dist-tags': { latest: '1.0.0' },\n    versions: { '1.0.0': { name: 'auth-probe', version: '1.0.0' } },\n  }))\n})\n\nserver.listen(4873, '127.0.0.1', () => {\n  console.log('registry listening on http://127.0.0.1:4873/')\n})\n`

  return {
    projectDir: 'app',
    goal: 'Confirm that `always-auth=true` sends credentials on metadata requests.',
    files: ['app/.npmrc', 'app/package.json', 'app/README.md', 'app/probe-registry.mjs'],
    steps: [
      'In one terminal, run `node probe-registry.mjs` from `app/`.',
      'In another terminal, run `npm view auth-probe version --fetch-retries=0` from the same `app/` directory.',
      'Watch the first terminal and confirm that it logs `authorization: Bearer very-secret-token`.',
    ],
    expected: 'The probe registry receives the request with the bearer token attached to the metadata lookup.',
    extraFiles: {
      'app/package.json': JSON.stringify({ name: 'always-auth-app', version: '1.0.0', private: true }, null, 2) + '\n',
      'app/.npmrc': `registry=http://127.0.0.1:4873/\n//127.0.0.1:4873/:_authToken=very-secret-token\nalways-auth=true\n`,
      'app/probe-registry.mjs': probeScript,
    },
  }
}

async function verifyIgnoreScripts() {
  await withTempDir(async (dir) => {
    const packageDir = await makePackageDir(
      dir,
      'scripted-package',
      {
        scripts: {
          postinstall: 'node postinstall.js',
        },
      },
      {
        'index.js': 'module.exports = 1\n',
        'postinstall.js': "require('node:fs').writeFileSync(require('node:path').join(process.env.INIT_CWD, 'postinstall-ran.txt'), 'ran')\n",
      },
    )

    const appDir = path.join(dir, 'app')
    await mkdir(appDir)
    await setupProject(appDir)

    await runNpm(['install', packageDir], { cwd: appDir })

    const markerPath = path.join(appDir, 'postinstall-ran.txt')
    await assert.rejects(readFile(markerPath, 'utf8'), /ENOENT/)
  })
}
verifyIgnoreScripts.title = 'ignore-scripts=true blocks lifecycle scripts'
verifyIgnoreScripts.manualFixture = createIgnoreScriptsManualFixture

async function verifyAllowGit() {
  await withTempDir(async (dir) => {
    const repoDir = path.join(dir, 'git-package')
    await mkdir(repoDir, { recursive: true })
    await writeFile(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'git-package', version: '1.0.0' }, null, 2) + '\n')
    await writeFile(path.join(repoDir, 'index.js'), 'module.exports = 1\n')

    await execFile('git', ['init'], { cwd: repoDir })
    await execFile('git', ['config', 'user.name', 'Verifier'], { cwd: repoDir })
    await execFile('git', ['config', 'user.email', 'verifier@example.invalid'], { cwd: repoDir })
    await execFile('git', ['add', '.'], { cwd: repoDir })
    await execFile('git', ['commit', '-m', 'init'], { cwd: repoDir })

    const appDir = path.join(dir, 'app')
    await mkdir(appDir)
    await setupProject(appDir)

    const result = await runNpm(['install', `git+file://${repoDir}`], { cwd: appDir, expectFailure: true })
    assert.match(result.stderr, /git dependencies are disabled|fetching packages of type "git" have been disabled|unsupported URL type|allow-git/i)
  })
}
verifyAllowGit.title = 'allow-git=none rejects git dependencies'
verifyAllowGit.manualFixture = createAllowGitManualFixture

async function verifyMinReleaseAge() {
  const candidate = await findRecentRegistryPackage()

  await withTempDir(async (dir) => {
    const appDir = path.join(dir, 'app')
    await mkdir(appDir)
    await setupProject(appDir)

    const blocked = await runNpm(['install', `${candidate.name}@${candidate.recentVersion}`, '--package-lock-only'], {
      cwd: appDir,
      expectFailure: true,
    })
    assert.match(blocked.stderr, /min-release-age|not available yet|age gate|before|no matching version found|ETARGET|notarget/i)

    await runNpm(['install', `${candidate.name}@${candidate.safeVersion}`, '--package-lock-only'], { cwd: appDir })

    const packageJson = JSON.parse(await readFile(path.join(appDir, 'package.json'), 'utf8'))
    assert.equal(packageJson.dependencies[candidate.name], candidate.safeVersion)
  })
}
verifyMinReleaseAge.title = 'min-release-age=3 blocks newly published versions'
verifyMinReleaseAge.manualFixture = createMinReleaseAgeManualFixture

async function findRecentRegistryPackage() {
  const candidates = ['vite', 'eslint', 'astro', '@types/node', 'typescript', 'prettier', 'npm']
  const cutoffMs = 3 * 24 * 60 * 60 * 1000

  for (const name of candidates) {
    const timesResult = await runNpm(['view', name, 'time', '--json'])
    const times = JSON.parse(timesResult.stdout)
    const versions = Object.entries(times)
      .filter(([version]) => version !== 'created' && version !== 'modified' && !version.includes('-'))
      .sort((a, b) => new Date(b[1]).getTime() - new Date(a[1]).getTime())

    const recent = versions.find(([, publishedAt]) => Date.now() - new Date(publishedAt).getTime() < cutoffMs)
    const safe = versions.find(([, publishedAt]) => Date.now() - new Date(publishedAt).getTime() > cutoffMs)

    if (!recent || !safe) {
      continue
    }

    return { name, recentVersion: recent[0], safeVersion: safe[0] }
  }

  throw new Error('Could not find a package with both a recent and an older version to verify min-release-age.')
}

async function verifySaveExact() {
  await withTempDir(async (dir) => {
    await setupProject(dir)
    await runNpm(['install', 'is-number@7.0.0', '--package-lock-only'], { cwd: dir })

    const packageJson = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
    assert.equal(packageJson.dependencies['is-number'], '7.0.0')
  })
}
verifySaveExact.title = 'save-exact=true stores exact dependency versions'
verifySaveExact.manualFixture = createSaveExactManualFixture

async function verifyEngineStrict() {
  await withTempDir(async (dir) => {
    const packageDir = await makePackageDir(
      dir,
      'engine-locked',
      { engines: { node: '>=999.0.0' } },
      { 'index.js': 'module.exports = 1\n' },
    )

    const appDir = path.join(dir, 'app')
    await mkdir(appDir)
    await setupProject(appDir)

    const result = await runNpm(['install', packageDir], { cwd: appDir, expectFailure: true })
    assert.match(result.stderr, /EBADENGINE|engine/i)
  })
}
verifyEngineStrict.title = 'engine-strict=true blocks incompatible engines'
verifyEngineStrict.manualFixture = createEngineStrictManualFixture

async function verifyStrictSsl() {
  await withTempDir(async (dir) => {
    await setupProject(dir, { name: 'ssl-check' })
    const result = await runNpm(['view', 'anything', 'version', '--registry', 'https://self-signed.badssl.com/', '--fetch-retries=0'], {
      cwd: dir,
      expectFailure: true,
    })

    assert.match(result.stderr, /self-signed|certificate|SSL/i)
  })
}
verifyStrictSsl.title = 'strict-ssl=true rejects invalid TLS certificates'
verifyStrictSsl.manualFixture = createStrictSslManualFixture

async function verifyAlwaysAuth() {
  await withTempDir(async (dir) => {
    let seenAuthHeader = null

    const server = http.createServer((request, response) => {
      seenAuthHeader = request.headers.authorization ?? null
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          name: 'auth-probe',
          'dist-tags': { latest: '1.0.0' },
          versions: { '1.0.0': { name: 'auth-probe', version: '1.0.0' } },
        }),
      )
    })

    await listen(server)
    try {
      const { port } = server.address()
      await setupProject(dir, { name: 'auth-check' })
      await copyNpmrc(
        dir,
        `registry=http://127.0.0.1:${port}/\n//127.0.0.1:${port}/:_authToken=very-secret-token\n`,
      )

      await runNpm(['view', 'auth-probe', 'version', '--fetch-retries=0'], { cwd: dir })
      assert.equal(seenAuthHeader, 'Bearer very-secret-token')
    } finally {
      await closeServer(server)
    }
  })
}
verifyAlwaysAuth.title = 'always-auth=true sends credentials on metadata requests'
verifyAlwaysAuth.manualFixture = createAlwaysAuthManualFixture

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error)
        return
      }

      resolve()
    })
  })
}

await main()
