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

async function main() {
  const selected = selectVerifications(process.argv.slice(2))

  for (const [, verify] of selected) {
    process.stdout.write(`• ${verify.title}... `)
    await verify()
    process.stdout.write('ok\n')
  }

  process.stdout.write(`Verified ${selected.length} .npmrc option${selected.length === 1 ? '' : 's'}.\n`)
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
