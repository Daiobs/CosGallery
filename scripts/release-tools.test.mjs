import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { collectMigrationsManifest } from './build-info.mjs'
import { createManifest, installRelease, probeRuntime, verifyManifest } from './release-tools.mjs'

const executable = fileURLToPath(new URL('./release-tools.mjs', import.meta.url))
const commit = 'a'.repeat(40), tree = 'b'.repeat(40), declaredSourceSha = 'c'.repeat(40)
const info = { product: 'CosGallery', version: '1.2.3', commit, tree, dirty: false, builtAt: 'synthetic', node: 'synthetic' }

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'cosgallery-release-fixture-'))
  t.after(() => {
    assert.match(path.relative(tmpdir(), root), /^cosgallery-release-fixture-[^\\/]+$/)
    rmSync(root, { recursive: true, force: true })
  })
  const serverDist = path.join(root, 'source', 'server dist')
  const clientDist = path.join(root, 'source', '客户端')
  const allowParent = path.join(root, 'installation area')
  mkdirSync(serverDist, { recursive: true }); mkdirSync(clientDist, { recursive: true }); mkdirSync(allowParent)
  for (const dir of [serverDist, clientDist]) writeFileSync(path.join(dir, 'build-info.json'), JSON.stringify(info))
  mkdirSync(path.join(clientDist, 'assets'))
  writeFileSync(path.join(serverDist, 'index.js'), 'synthetic server')
  writeFileSync(path.join(clientDist, 'assets', 'app.js'), 'synthetic client')
  const args = { serverDist, clientDist, declaredSourceSha }
  return { root, allowParent, ...args, manifest: createManifest(args) }
}

test('manifest separates source, paired build and explicit runtime identities', t => {
  const f = fixture(t)
  const result = verifyManifest({ ...f, runtimeInfo: info })
  assert.equal(result.ok, true)
  assert.equal(result.declaredSourceSha, declaredSourceSha)
  assert.equal(result.installedBuild.commit, commit)
  assert.equal(result.declaredSourceMatchesBuild, false)
  assert.equal(result.runtimeMatchesInstalled, true)
  assert.equal(verifyManifest({ ...f }).runtime, null)
  assert.equal(verifyManifest({ ...f, runtimeInfo: { ...info, commit: 'd'.repeat(40) } }).ok, false)
})

test('detects changed, missing and extra files and rejects mismatched build identities', t => {
  const f = fixture(t)
  writeFileSync(path.join(f.serverDist, 'index.js'), 'changed')
  rmSync(path.join(f.clientDist, 'assets', 'app.js'))
  writeFileSync(path.join(f.clientDist, 'extra.js'), 'extra')
  const result = verifyManifest(f)
  assert.equal(result.ok, false)
  assert.deepEqual(result.differences.map(item => item.issue).sort(), ['changed', 'extra', 'missing'])
  writeFileSync(path.join(f.clientDist, 'build-info.json'), JSON.stringify({ ...info, commit: 'd'.repeat(40) }))
  assert.throws(() => verifyManifest(f), /identities differ/)
})

test('rejects malicious manifest paths, collisions and invalid identities', t => {
  const f = fixture(t)
  for (const value of ['../outside', '/outside', 'assets\\outside', 'assets/CON.txt', 'assets/trailing.']) {
    const bad = structuredClone(f.manifest); bad.artifacts.client[0].path = value
    assert.throws(() => verifyManifest({ ...f, manifest: bad }), /Invalid manifest path/)
  }
  const duplicate = structuredClone(f.manifest)
  duplicate.artifacts.server.push({ ...duplicate.artifacts.server[0] })
  assert.throws(() => verifyManifest({ ...f, manifest: duplicate }), /Duplicate manifest path/)
  const collision = structuredClone(f.manifest)
  collision.artifacts.client.push({ ...collision.artifacts.client[0], path: 'ASSETS/other.js' })
  assert.throws(() => verifyManifest({ ...f, manifest: collision }), /Case-colliding/)
  assert.throws(() => createManifest({ ...f, declaredSourceSha: 'not-a-sha' }), /declared source SHA/)
  // Windows returns an absolute path for different drives, so derive the
  // rejected relative input from the fixture's own root instead of cwd.
  const crossDrive = path.win32.relative('D:\\workspace', 'C:\\fixture\\source')
  assert.equal(path.win32.isAbsolute(crossDrive), true)
  assert.equal(crossDrive, 'C:\\fixture\\source')
  const relativeInput = path.relative(f.root, f.serverDist)
  assert.equal(path.isAbsolute(relativeInput), false)
  assert.throws(() => createManifest({ ...f, serverDist: relativeInput }), /absolute path/)
})

test('preflight is read only; explicit install copies to a new child and verifies contents', t => {
  const f = fixture(t), destination = path.join(f.allowParent, 'new installation')
  const options = { ...f, destination }
  assert.equal(installRelease(options).mode, 'preflight')
  assert.throws(() => readFileSync(path.join(destination, 'server', 'index.js')), { code: 'ENOENT' })
  const installed = installRelease({ ...options, apply: true })
  assert.equal(installed.mode, 'installed')
  assert.equal(installed.verification.ok, true)
  assert.equal(readFileSync(path.join(destination, 'client', 'assets', 'app.js'), 'utf8'), 'synthetic client')
  assert.throws(() => installRelease({ ...options, apply: true }), /new, non-overlapping/)
  assert.throws(() => installRelease({ ...options, destination: path.join(f.root, 'outside') }), /new, non-overlapping/)
  assert.throws(() => installRelease({ ...options, destination: f.allowParent + path.sep + '..' + path.sep + 'escape' }), /without traversal/)
  assert.throws(() => installRelease({ ...options, allowParent: f.serverDist, destination: path.join(f.serverDist, 'nested') }), /non-overlapping/)
})

test('rejects links in artifacts and destination parent', t => {
  const f = fixture(t)
  const link = path.join(f.root, 'junction')
  try { symlinkSync(f.allowParent, link, process.platform === 'win32' ? 'junction' : 'dir') }
  catch (error) { if (error.code === 'EPERM' || error.code === 'ENOTSUP') return t.skip(`link creation unavailable: ${error.code}`); throw error }
  assert.throws(() => installRelease({ ...f, allowParent: link, destination: path.join(link, 'target') }), /links or junctions/)
  const inside = path.join(f.serverDist, 'linked')
  symlinkSync(f.clientDist, inside, process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => createManifest(f), /link/)
})

test('CLI requires explicit arguments and reports mismatch with nonzero status', t => {
  const f = fixture(t), file = path.join(f.root, 'manifest.json')
  writeFileSync(file, JSON.stringify(f.manifest))
  const invoke = args => spawnSync(process.execPath, [executable, ...args], { encoding: 'utf8', windowsHide: true })
  assert.notEqual(invoke(['install']).status, 0)
  const generated = invoke(['manifest', '--server-dist', f.serverDist, '--client-dist', f.clientDist, '--declared-source-sha', declaredSourceSha])
  assert.equal(generated.status, 0, generated.stderr)
  assert.equal(JSON.parse(generated.stdout).declaredSourceSha, declaredSourceSha)
  const args = ['verify', '--manifest', file, '--server-dist', f.serverDist, '--client-dist', f.clientDist]
  assert.equal(invoke(args).status, 0)
  const destination = path.join(f.allowParent, 'cli target')
  const install = ['install', '--manifest', file, '--server-dist', f.serverDist, '--client-dist', f.clientDist, '--allow-parent', f.allowParent, '--destination', destination]
  assert.equal(JSON.parse(invoke(install).stdout).mode, 'preflight')
  assert.equal(JSON.parse(invoke([...install, '--apply']).stdout).mode, 'installed')
  writeFileSync(path.join(f.clientDist, 'extra'), 'synthetic')
  const result = invoke(args)
  assert.equal(result.status, 1)
  assert.equal(JSON.parse(result.stdout).ok, false)
  const refused = path.join(f.allowParent, 'refused')
  assert.notEqual(invoke([...install.slice(0, -1), refused, '--apply']).status, 0)
  assert.throws(() => readFileSync(path.join(refused, 'server', 'index.js')), { code: 'ENOENT' })
})

test('dirty or incomplete build identity refuses CLI install before creating destination', t => {
  const f = fixture(t), file = path.join(f.root, 'manifest.json')
  writeFileSync(file, JSON.stringify(f.manifest))
  for (const [label, badInfo] of [['dirty', { ...info, dirty: true }], ['incomplete', { ...info, commit: undefined }]]) {
    const destination = path.join(f.allowParent, label)
    writeFileSync(path.join(f.serverDist, 'build-info.json'), JSON.stringify(badInfo))
    const result = spawnSync(process.execPath, [executable, 'install', '--manifest', file, '--server-dist', f.serverDist, '--client-dist', f.clientDist, '--allow-parent', f.allowParent, '--destination', destination, '--apply'], { encoding: 'utf8', windowsHide: true })
    assert.notEqual(result.status, 0)
    assert.throws(() => readFileSync(destination), { code: 'ENOENT' })
  }
})

test('unhealthy or mismatched runtime returns nonzero and requests only public endpoints', async t => {
  const f = fixture(t), file = path.join(f.root, 'manifest.json')
  writeFileSync(file, JSON.stringify(f.manifest))
  const normal = { ok: true, storage: { available: true, usingInMemoryDatabase: false }, build: info }
  const normalV1 = {
    contractVersion: 1,
    ok: true,
    timestamp: '2026-11-28T00:00:00.000Z',
    build: info,
    readiness: 'ready',
    authState: 'enabled',
    storage: { available: true, reason: null, usingInMemoryDatabase: false, persistenceMode: 'persistent', libraryIdentityState: 'unverified' },
    capabilities: { databaseWritable: true, libraryReadable: true, libraryMutationsAllowed: true, draining: false }
  }
  const another = { ...info, commit: 'd'.repeat(40) }
  const cases = [
    { health: { ...normal, ok: false }, client: info },
    { health: { ...normal, storage: { ...normal.storage, available: false } }, client: info },
    { health: { ...normal, storage: { ...normal.storage, usingInMemoryDatabase: true } }, client: info },
    { health: { ...normalV1, readiness: 'degraded' }, client: info },
    { health: { ...normalV1, readiness: 'draining' }, client: info },
    { health: { ...normalV1, authState: 'corrupt' }, client: info },
    { health: { ...normalV1, capabilities: { ...normalV1.capabilities, databaseWritable: false } }, client: info },
    { health: { ...normalV1, storage: { ...normalV1.storage, persistenceMode: 'blocked' } }, client: info },
    { health: { ...normalV1, runtime: { nodeVersion: 'v24.21.0', buildNodeVersion: 'v22.16.0', majorAligned: false } }, client: info },
    { health: normal, client: another },
    { health: { ...normal, build: another }, client: another },
  ]
  for (let i = 0; i < cases.length; i += 4) {
    await Promise.all(cases.slice(i, i + 4).map(async (scenario) => {
      const scenarioRequests = []
      const scenarioServer = createServer((req, res) => {
        scenarioRequests.push([req.method, req.url])
        if (req.url === '/api/health') res.end(JSON.stringify(scenario.health))
        else if (req.url === '/build-info.json') res.end(JSON.stringify(scenario.client))
        else { res.writeHead(404); res.end() }
      })
      await new Promise(resolve => scenarioServer.listen(0, '127.0.0.1', resolve))
      try {
        const scenarioPort = scenarioServer.address().port
        assert.notEqual(scenarioPort, 4141)
        const cli = await new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [executable, 'runtime', '--base-url', `http://127.0.0.1:${scenarioPort}`, '--manifest', file], { windowsHide: true })
          let output = ''
          child.stdout.on('data', chunk => { output += chunk })
          child.on('error', reject)
          child.on('close', code => resolve({ code, output }))
        })
        assert.equal(cli.code, 1)
        assert.equal(JSON.parse(cli.output).ok, false)
        assert.deepEqual(scenarioRequests.sort(), [['GET', '/api/health'], ['GET', '/build-info.json']])
      } finally {
        await new Promise(resolve => scenarioServer.close(resolve))
      }
    }))
  }
})

test('runtime makes only bounded GETs to explicitly selected loopback fixture', async t => {
  const f = fixture(t), requests = []
  let mode = 'normal'
  const server = createServer((req, res) => {
    requests.push([req.method, req.url])
    if (mode === 'redirect') { res.writeHead(302, { location: 'http://example.invalid/' }); res.end(); return }
    if (mode === 'oversized') { res.end('x'.repeat(65537)); return }
    if (mode === 'hang') return
    if (req.url === '/api/health') res.end(JSON.stringify({ ok: true, storage: { available: true, usingInMemoryDatabase: false }, build: info }))
    else if (req.url === '/build-info.json') res.end(JSON.stringify(info))
    else { res.writeHead(404); res.end() }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const port = server.address().port
  assert.notEqual(port, 4141)
  const baseUrl = `http://127.0.0.1:${port}`
  const result = await probeRuntime({ baseUrl, manifest: f.manifest })
  assert.equal(result.ok, true)
  assert.equal(result.matchesManifest, true)
  assert.deepEqual(requests.sort(), [['GET', '/api/health'], ['GET', '/build-info.json']])
  for (const invalid of [`http://user@127.0.0.1:${port}`, `http://127.0.0.1:${port}/private`, `http://127.0.0.1:${port}/..`, `http://127.0.0.1:${port}/%2e%2e`, `http://127.0.0.1:${port}/?`, `http://127.0.0.2:${port}`, 'http://example.com:80', 'http://localhost', 'http://localhost:0', 'http://localhost:65536', `https://127.0.0.1:${port}`]) {
    await assert.rejects(probeRuntime({ baseUrl: invalid }), /Base URL/)
  }
  assert.equal(requests.length, 2)
  const cli = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [executable, 'runtime', '--base-url', baseUrl], { windowsHide: true })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.on('error', reject)
    child.on('close', code => resolve({ code, output }))
  })
  assert.equal(cli.code, 0)
  assert.equal(JSON.parse(cli.output).paired, true)
  const v1Server = createServer((req, res) => {
    if (req.url === '/api/health') {
      res.end(JSON.stringify({
        contractVersion: 1,
        ok: true,
        timestamp: '2026-11-28T00:00:00.000Z',
        build: info,
        runtime: { nodeVersion: 'v24.21.0', buildNodeVersion: 'v24.21.0', majorAligned: true },
        readiness: 'ready',
        authState: 'enabled',
        storage: { available: true, reason: null, usingInMemoryDatabase: false, persistenceMode: 'persistent', libraryIdentityState: 'unverified' },
        capabilities: { databaseWritable: true, libraryReadable: true, libraryMutationsAllowed: true, draining: false }
      }))
    } else if (req.url === '/build-info.json') {
      res.end(JSON.stringify(info))
    } else {
      res.writeHead(404); res.end()
    }
  })
  await new Promise(resolve => v1Server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => v1Server.close(resolve)))
  const v1Result = await probeRuntime({ baseUrl: `http://127.0.0.1:${v1Server.address().port}`, manifest: f.manifest })
  assert.equal(v1Result.ok, true)
  assert.equal(v1Result.health.readiness, 'ready')
  assert.equal(v1Result.health.authState, 'enabled')
  assert.equal(v1Result.health.persistenceMode, 'persistent')
  assert.equal(v1Result.health.writable, true)
  assert.equal(v1Result.health.databaseWritable, true)
  assert.equal(v1Result.health.runtime.majorAligned, true)
  mode = 'redirect'
  await assert.rejects(probeRuntime({ baseUrl }), /unexpected HTTP status 302/)
  mode = 'oversized'
  await assert.rejects(probeRuntime({ baseUrl }), /exceeds 64 KiB/)
  mode = 'hang'
  await assert.rejects(probeRuntime({ baseUrl }), /abort/i)
})

function fixtureWithMigrations(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'cosgallery-release-mig-fixture-'))
  t.after(() => {
    assert.match(path.relative(tmpdir(), root), /^cosgallery-release-mig-fixture-[^\\/]+$/)
    rmSync(root, { recursive: true, force: true })
  })
  const serverDist = path.join(root, 'source', 'server', 'dist')
  const migrationsDir = path.join(root, 'source', 'server', 'db', 'migrations')
  const clientDist = path.join(root, 'source', 'client', 'dist')
  const allowParent = path.join(root, 'installation area')
  mkdirSync(serverDist, { recursive: true })
  mkdirSync(migrationsDir, { recursive: true })
  mkdirSync(clientDist, { recursive: true })
  mkdirSync(allowParent)
  writeFileSync(path.join(migrationsDir, '000001_baseline.sql'), '-- migrate:up\nCREATE TABLE folders(id INTEGER PRIMARY KEY);\n')
  writeFileSync(path.join(migrationsDir, '000039_upstream_update_radar.sql'), '-- migrate:up\nCREATE TABLE radar(id INTEGER PRIMARY KEY);\n')
  writeFileSync(path.join(migrationsDir, '000040_upstream_staging_and_unpack.sql'), '-- migrate:up\nCREATE TABLE staging(id INTEGER PRIMARY KEY);\n')
  const migrations = collectMigrationsManifest(migrationsDir)
  writeFileSync(path.join(serverDist, 'build-info.json'), JSON.stringify({ ...info, migrations }))
  writeFileSync(path.join(clientDist, 'build-info.json'), JSON.stringify(info))
  writeFileSync(path.join(serverDist, 'index.js'), 'synthetic server')
  mkdirSync(path.join(clientDist, 'assets'))
  writeFileSync(path.join(clientDist, 'assets', 'app.js'), 'synthetic client')
  const manifest = createManifest({ serverDist, clientDist, declaredSourceSha })
  return { root, serverDist, clientDist, migrationsDir, allowParent, manifest }
}

test('manifest records ordered SQL migrations and verify catches missing, modified, extra, and absent migrations dir', t => {
  const f = fixtureWithMigrations(t)
  assert.ok(f.manifest.migrations)
  assert.equal(f.manifest.migrations.count, 3)
  assert.equal(f.manifest.migrations.latestVersion, '000040')
  assert.deepEqual(
    f.manifest.migrations.files.map(entry => entry.filename),
    ['000001_baseline.sql', '000039_upstream_update_radar.sql', '000040_upstream_staging_and_unpack.sql']
  )

  // Aligned verification via inferred ../db/migrations succeeds
  const aligned = verifyManifest({ manifest: f.manifest, serverDist: f.serverDist, clientDist: f.clientDist })
  assert.equal(aligned.ok, true)
  assert.equal(aligned.migrations.matches, true)
  assert.equal(aligned.migrations.expectedLatestVersion, '000040')
  assert.equal(aligned.migrations.actualCount, 3)

  // CRLF on target migrations dir matches LF manifest cleanly
  const crlfMigDir = path.join(f.root, 'crlf-migrations')
  mkdirSync(crlfMigDir)
  for (const entry of f.manifest.migrations.files) {
    const content = readFileSync(path.join(f.migrationsDir, entry.filename), 'utf8').replaceAll('\n', '\r\n')
    writeFileSync(path.join(crlfMigDir, entry.filename), content)
  }
  assert.equal(verifyManifest({ manifest: f.manifest, serverDist: f.serverDist, clientDist: f.clientDist, migrationsDir: crlfMigDir }).ok, true)

  // Missing latest migration 000040 (simulating dist swap onto stale server/db/migrations)
  rmSync(path.join(f.migrationsDir, '000040_upstream_staging_and_unpack.sql'))
  const missingResult = verifyManifest({ manifest: f.manifest, serverDist: f.serverDist, clientDist: f.clientDist })
  assert.equal(missingResult.ok, false)
  assert.equal(missingResult.migrations.matches, false)
  assert.equal(missingResult.migrations.actualLatestVersion, '000039')
  assert.deepEqual(missingResult.differences, [
    { side: 'migrations', path: '000040_upstream_staging_and_unpack.sql', issue: 'missing' }
  ])

  // Tampered SQL content + extra SQL file both caught
  writeFileSync(path.join(f.migrationsDir, '000040_upstream_staging_and_unpack.sql'), '-- migrate:up\nCREATE TABLE tampered(id INTEGER);\n')
  writeFileSync(path.join(f.migrationsDir, '000041_untracked.sql'), '-- migrate:up\nSELECT 1;\n')
  const tamperedResult = verifyManifest({ manifest: f.manifest, serverDist: f.serverDist, clientDist: f.clientDist })
  assert.equal(tamperedResult.ok, false)
  assert.deepEqual(tamperedResult.differences, [
    { side: 'migrations', path: '000040_upstream_staging_and_unpack.sql', issue: 'changed' },
    { side: 'migrations', path: '000041_untracked.sql', issue: 'extra' }
  ])

  // createManifest refuses to build a manifest when server/db/migrations disagrees with server build-info.json
  assert.throws(
    () => createManifest({ serverDist: f.serverDist, clientDist: f.clientDist, declaredSourceSha }),
    /does not match server build-info\.json/
  )

  // Entire migrations directory removed -> fails closed reporting all expected files missing
  rmSync(f.migrationsDir, { recursive: true, force: true })
  const absentDirResult = verifyManifest({ manifest: f.manifest, serverDist: f.serverDist, clientDist: f.clientDist })
  assert.equal(absentDirResult.ok, false)
  assert.equal(absentDirResult.migrations.actualCount, 0)
  assert.deepEqual(
    absentDirResult.differences,
    f.manifest.migrations.files.map(entry => ({ side: 'migrations', path: entry.filename, issue: 'missing' }))
  )
})

test('installRelease copies and verifies db/migrations and CLI enforces --migrations-dir and legacy manifest boundaries', t => {
  const f = fixtureWithMigrations(t)
  const destination = path.join(f.allowParent, 'release-with-migrations')
  const installed = installRelease({ ...f, destination, apply: true })
  assert.equal(installed.mode, 'installed')
  assert.equal(installed.verification.ok, true)
  assert.equal(installed.verification.migrations.matches, true)
  assert.equal(
    readFileSync(path.join(destination, 'db', 'migrations', '000040_upstream_staging_and_unpack.sql'), 'utf8'),
    '-- migrate:up\nCREATE TABLE staging(id INTEGER PRIMARY KEY);\n'
  )

  const manifestFile = path.join(f.root, 'manifest-mig.json')
  writeFileSync(manifestFile, JSON.stringify(f.manifest))
  const invoke = args => spawnSync(process.execPath, [executable, ...args], { encoding: 'utf8', windowsHide: true })
  assert.equal(
    invoke(['verify', '--manifest', manifestFile, '--server-dist', path.join(destination, 'server'), '--client-dist', path.join(destination, 'client')]).status,
    0
  )

  // Remove 000040 from installed target -> CLI verify exits 1
  rmSync(path.join(destination, 'db', 'migrations', '000040_upstream_staging_and_unpack.sql'))
  const failedVerify = invoke([
    'verify', '--manifest', manifestFile,
    '--server-dist', path.join(destination, 'server'),
    '--client-dist', path.join(destination, 'client'),
    '--migrations-dir', path.join(destination, 'db', 'migrations')
  ])
  assert.equal(failedVerify.status, 1)
  assert.equal(JSON.parse(failedVerify.stdout).ok, false)
  assert.equal(JSON.parse(failedVerify.stdout).differences[0].path, '000040_upstream_staging_and_unpack.sql')

  // Legacy manifest without migrations field works without --migrations-dir, but refuses silent no-op if --migrations-dir is passed
  const legacy = fixture(t)
  assert.equal(legacy.manifest.migrations, undefined)
  assert.equal(verifyManifest(legacy).ok, true)
  assert.throws(
    () => verifyManifest({ ...legacy, migrationsDir: f.migrationsDir }),
    /does not include migration metadata/
  )
})
