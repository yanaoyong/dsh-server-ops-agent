import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import React from 'react'
import * as ReactJsxRuntime from 'react/jsx-runtime'
import ReactDOM from 'react-dom'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { fixtureHealthy } from '../../src/shared/fixtures.js'
import {
  ADMIN_VERBS,
  PACKAGE_NAME,
  PACKAGE_VERSION,
  PROTOCOL_VERSION,
  type BrowseResponse,
  type DiffResponse,
  type JobListResponse,
  type JobStatus,
  type OverviewResponse,
  type ResourceHistoryResponse,
  type RestorePreviewResponse,
  type RpcResponse,
  type ServiceInfo,
  type SnapshotListResponse,
  type VaultStatusResponse
} from '../../src/shared/protocol.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '../..')

function runBridge(bridgePath: string, runtimeDir: string, payload: unknown): Promise<RpcResponse> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      '/usr/bin/python3',
      ['-I', '-S', bridgePath],
      {
        env: { ...process.env, SERVER_OPS_RUNTIME: runtimeDir },
        encoding: 'utf8',
        timeout: 15_000
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`dsh-server-ops failed: ${err.message} (${stderr})`))
          return
        }
        try {
          resolve(JSON.parse(stdout.trim()) as RpcResponse)
        } catch (parseErr) {
          reject(new Error(`Invalid JSON from dsh-server-ops: ${stdout} (${String(parseErr)})`))
        }
      }
    )
    child.stdin?.end(`${JSON.stringify(payload)}\n`)
  })
}

function sendRawSocket(socketPath: string, payload: unknown): Promise<RpcResponse> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath)
    const chunks: Buffer[] = []
    client.on('connect', () => {
      client.write(`${JSON.stringify(payload)}\n`)
    })
    client.on('data', (chunk: Buffer) => chunks.push(chunk))
    client.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8').trim()) as RpcResponse)
      } catch (err) {
        reject(err)
      }
    })
    client.on('error', reject)
  })
}

async function waitForSocketReady(socketPath: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(socketPath) && (statSync(socketPath).mode & 0o777) === 0o660) return
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`Timed out waiting for 0660 socket ${socketPath}`)
}

function seedTwoSnapshotCatalog(catalogRoot: string, vaultId: string, nowTs: number): void {
  const vaultDir = path.join(catalogRoot, vaultId)
  const snapsDir = path.join(vaultDir, 'snapshots')
  mkdirSync(snapsDir, { recursive: true })

  const t1 = nowTs - 7200
  const t2 = nowTs - 600

  writeFileSync(
    path.join(vaultDir, 'status.json'),
    JSON.stringify({
      vaultId,
      engine: 'restic',
      status: 'ok',
      lastSuccessAt: t2,
      lastAttemptAt: t2,
      snapshotCount: 2,
      locatorHint: '/var/backups/restic-e2e'
    })
  )

  writeFileSync(
    path.join(vaultDir, 'snapshots.json'),
    JSON.stringify({
      vaultId,
      engine: 'restic',
      snapshots: [
        {
          point: 'snap-002',
          version: '22222222bbbbbbbb',
          ts: t2,
          labels: ['scheduled'],
          copies: [{ vaultId, code: 'L', provider: 'local', state: 'ok', verifiedAt: t2 }],
          metadataComplete: true
        },
        {
          point: 'snap-001',
          version: '11111111aaaaaaaa',
          ts: t1,
          labels: ['scheduled'],
          copies: [{ vaultId, code: 'L', provider: 'local', state: 'ok', verifiedAt: t1 }],
          metadataComplete: true
        }
      ]
    })
  )

  const db1 = new DatabaseSync(path.join(snapsDir, 'snap-001.sqlite'))
  db1.exec(`
    CREATE TABLE files(parent TEXT, name TEXT, path TEXT PRIMARY KEY, kind TEXT, size INTEGER, mtime INTEGER);
    INSERT INTO files VALUES('', 'docs', 'docs', 'dir', 0, ${t1});
    INSERT INTO files VALUES('docs', 'guide.md', 'docs/guide.md', 'file', 1024, ${t1});
    INSERT INTO files VALUES('docs', 'removed.md', 'docs/removed.md', 'file', 2048, ${t1});
  `)
  db1.close()

  const db2 = new DatabaseSync(path.join(snapsDir, 'snap-002.sqlite'))
  db2.exec(`
    CREATE TABLE files(parent TEXT, name TEXT, path TEXT PRIMARY KEY, kind TEXT, size INTEGER, mtime INTEGER);
    INSERT INTO files VALUES('', 'docs', 'docs', 'dir', 0, ${t2});
    INSERT INTO files VALUES('docs', 'guide.md', 'docs/guide.md', 'file', 1536, ${t2});
    INSERT INTO files VALUES('docs', 'new.md', 'docs/new.md', 'file', 512, ${t2});
  `)
  db2.close()
}

describe('End-to-End Integration: dist/server.js <-> linux/dsh-server-ops <-> job-runner.py <-> dist/plugin.js & dist/client.js', () => {
  const tempDirs: string[] = []
  const spawned: ChildProcess[] = []

  afterEach(async () => {
    while (spawned.length > 0) {
      const proc = spawned.pop()!
      if (proc.exitCode === null && !proc.killed) {
        proc.kill('SIGTERM')
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            try {
              proc.kill('SIGKILL')
            } catch {
              // ignore
            }
            resolve()
          }, 3000)
          proc.once('exit', () => {
            clearTimeout(timer)
            resolve()
          })
        })
      }
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('runs real dist/server.js daemon, traverses linux/dsh-server-ops for all core verbs, executes 0600 restore job via job-runner.py, and rejects cross-socket privilege escalation', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'dsh-ops-e2e-'))
    tempDirs.push(tmp)

    const stateDir = path.join(tmp, 'state')
    const rootStateDir = path.join(tmp, 'root-state')
    const runtimeDir = path.join(tmp, 'run')
    const jobsRuntimeDir = path.join(tmp, 'run-jobs')
    const catalogRoot = path.join(rootStateDir, 'catalog')
    const jobsDir = path.join(stateDir, 'jobs')
    const resultsDir = path.join(rootStateDir, 'results')
    const restoreRoot = path.join(rootStateDir, 'restores')
    const probesDir = path.join(rootStateDir, 'probes')
    const profilePath = path.join(tmp, 'profile.yaml')
    const lockFile = path.join(jobsRuntimeDir, 'job-runner.lock')

    mkdirSync(stateDir, { recursive: true })
    mkdirSync(runtimeDir, { recursive: true })
    mkdirSync(jobsRuntimeDir, { recursive: true, mode: 0o700 })
    mkdirSync(resultsDir, { recursive: true })
    mkdirSync(restoreRoot, { recursive: true })
    mkdirSync(probesDir, { recursive: true })

    const nowTs = Math.floor(Date.now() / 1000)
    seedTwoSnapshotCatalog(catalogRoot, 'local-restic', nowTs)

    writeFileSync(
      profilePath,
      [
        'schemaVersion: 1',
        'timezone: Asia/Shanghai',
        'dailyReportHour: 7',
        'sampleIntervalSec: 60',
        'thresholds:',
        '  defaultMountPct: 95',
        '  mounts:',
        '    /:',
        '      warnPct: 90',
        '      badPct: 95',
        'vaults:',
        '  - id: local-restic',
        '    label: Local Restic',
        '    engine: restic',
        '    role: local',
        '    provider: local',
        '    staleAfterSec: 86400',
        '    readOnly: false'
      ].join('\n'),
      'utf8'
    )

    const serverEntry = path.join(rootDir, 'dist/server.js')
    const bridgePath = path.join(rootDir, 'linux/dsh-server-ops')
    const runnerPath = path.join(rootDir, 'linux/job-runner.py')
    expect(existsSync(serverEntry)).toBe(true)
    chmodSync(bridgePath, 0o755)

    // Spawn real compiled dist/server.js process
    const daemonProc = spawn(process.execPath, [serverEntry, '--serve'], {
      env: {
        ...process.env,
        SERVER_OPS_STATE: stateDir,
        SERVER_OPS_ROOT_STATE: rootStateDir,
        SERVER_OPS_RUNTIME: runtimeDir,
        SERVER_OPS_PROFILE: profilePath,
        SERVER_OPS_CATALOG: catalogRoot,
        SERVER_OPS_JOBS: jobsDir,
        SERVER_OPS_RESULTS: resultsDir,
        SERVER_OPS_RESTORES: restoreRoot,
        SERVER_OPS_PROBES_DIR: probesDir,
        SERVER_OPS_HOST_ID: 'e2e-node-01'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    spawned.push(daemonProc)

    const readSock = path.join(runtimeDir, 'read.sock')
    const adminSock = path.join(runtimeDir, 'admin.sock')
    await waitForSocketReady(readSock)
    await waitForSocketReady(adminSock)

    // Verify 0660 permissions on both sockets
    expect(statSync(readSock).mode & 0o777).toBe(0o660)
    expect(statSync(adminSock).mode & 0o777).toBe(0o660)

    // 1. service-info via real linux/dsh-server-ops
    const infoResp = await runBridge(bridgePath, runtimeDir, {
      protocolVersion: PROTOCOL_VERSION,
      requestId: 'e2e-info-1',
      action: 'service-info',
      data: {}
    })
    expect(infoResp.ok).toBe(true)
    const info = infoResp.data as ServiceInfo
    expect(info.service).toBe(PACKAGE_NAME)
    expect(info.version).toBe(PACKAGE_VERSION)
    expect(info.protocolVersion).toBe(PROTOCOL_VERSION)
    expect(info.serverId).toBeTruthy()
    expect(info.capabilities).toContain('backup')
    expect(info.capabilities).toContain('backup-restic')

    // Wait briefly for initial sampler cycle to populate overview & ledger
    let overview: OverviewResponse | null = null
    for (let i = 0; i < 30; i++) {
      const ovResp = await runBridge(bridgePath, runtimeDir, {
        protocolVersion: PROTOCOL_VERSION,
        action: 'overview',
        data: {}
      })
      expect(ovResp.ok).toBe(true)
      overview = ovResp.data as OverviewResponse
      if (!overview.stale) break
      await new Promise((r) => setTimeout(r, 100))
    }
    expect(overview).not.toBeNull()
    expect(overview!.serverId).toBe(info.serverId)
    expect(overview!.backupSummary.enabled).toBe(true)
    expect(overview!.backupSummary.engine).toBe('restic')

    // 2. resource-history with resource:'system' (Seam A fix verification)
    const sysHistResp = await runBridge(bridgePath, runtimeDir, {
      protocolVersion: PROTOCOL_VERSION,
      action: 'resource-history',
      data: { resource: 'system', range: '24h' }
    })
    expect(sysHistResp.ok).toBe(true)
    const sysHist = sysHistResp.data as ResourceHistoryResponse
    expect(sysHist.resource).toBe('system')
    if (!overview!.stale) {
      expect(sysHist.points.length).toBeGreaterThanOrEqual(1)
      expect(sysHist.points[0].loadPerCpu).toBeTypeOf('number')
      expect(sysHist.points[0].memAvailPct).toBeTypeOf('number')
    }

    // 3. activity-list
    const actResp = await runBridge(bridgePath, runtimeDir, {
      protocolVersion: PROTOCOL_VERSION,
      action: 'activity-list',
      data: { kind: 'all', limit: 20 }
    })
    expect(actResp.ok).toBe(true)
    expect(Array.isArray((actResp.data as { items: unknown[] }).items)).toBe(true)

    // 4. vault.status
    const vaultResp = await runBridge(bridgePath, runtimeDir, {
      protocolVersion: PROTOCOL_VERSION,
      action: 'vault.status',
      data: {}
    })
    expect(vaultResp.ok).toBe(true)
    const vaultStatus = vaultResp.data as VaultStatusResponse
    expect(vaultStatus.enabled).toBe(true)
    expect(vaultStatus.primaryEngine).toBe('restic')
    expect(vaultStatus.vaults[0].id).toBe('local-restic')

    // 5. snapshot.list
    const snapResp = await runBridge(bridgePath, runtimeDir, {
      protocolVersion: PROTOCOL_VERSION,
      action: 'snapshot.list',
      data: { limit: 10 }
    })
    expect(snapResp.ok).toBe(true)
    const snapList = snapResp.data as SnapshotListResponse
    expect(snapList.snapshots.map((s) => s.point)).toEqual(['snap-002', 'snap-001'])

    // 6. browse
    const browseResp = await runBridge(bridgePath, runtimeDir, {
      protocolVersion: PROTOCOL_VERSION,
      action: 'browse',
      data: { point: 'snap-002', path: 'docs' }
    })
    expect(browseResp.ok).toBe(true)
    const browseData = browseResp.data as BrowseResponse
    expect(browseData.entries.map((e) => `${e.name}:${e.change}`)).toEqual([
      'guide.md:modified',
      'new.md:added'
    ])

    // 7. diff
    const diffResp = await runBridge(bridgePath, runtimeDir, {
      protocolVersion: PROTOCOL_VERSION,
      action: 'diff',
      data: { fromPoint: 'snap-001', toPoint: 'snap-002', kinds: ['deleted'] }
    })
    expect(diffResp.ok).toBe(true)
    const diffData = diffResp.data as DiffResponse
    expect(diffData.entries.map((e) => e.path)).toEqual(['docs/removed.md'])

    // 8. restore.preview (routed to admin.sock by dsh-server-ops)
    const prevResp = await runBridge(bridgePath, runtimeDir, {
      protocolVersion: PROTOCOL_VERSION,
      requestId: 'e2e-prev-1',
      action: 'restore.preview',
      data: { point: 'snap-001', paths: ['docs/removed.md'], vaultId: 'local-restic' }
    })
    expect(prevResp.ok).toBe(true)
    const preview = prevResp.data as RestorePreviewResponse
    expect(preview.overwriteOriginal).toBe(false)
    expect(preview.confirmToken).toBeTruthy()
    expect(preview.paths).toEqual(['docs/removed.md'])

    // 9. restore -> writes 0600 job file matching preview.directory
    const restoreResp = await runBridge(bridgePath, runtimeDir, {
      protocolVersion: PROTOCOL_VERSION,
      requestId: 'e2e-restore-1',
      action: 'restore',
      data: {
        confirmToken: preview.confirmToken,
        point: preview.point,
        paths: preview.paths,
        vaultId: preview.vaultId
      }
    })
    expect(restoreResp.ok).toBe(true)
    const queuedJob = restoreResp.data as JobStatus
    expect(queuedJob.state).toBe('queued')
    expect(queuedJob.kind).toBe('restore')

    const jobFilePath = path.join(jobsDir, `${queuedJob.jobId}.json`)
    expect(existsSync(jobFilePath)).toBe(true)
    expect(statSync(jobFilePath).mode & 0o777).toBe(0o600)

    // Preview directory must match the exact isolated dir that job-runner.py will create!
    expect(preview.directory).toBe(path.posix.join(restoreRoot, queuedJob.jobId, 'files'))

    // 10. snapshot.now without vaultId resolves default vaultId for job-runner.py (Seam D fix)
    const snapNowResp = await runBridge(bridgePath, runtimeDir, {
      protocolVersion: PROTOCOL_VERSION,
      requestId: 'e2e-snap-1',
      action: 'snapshot.now',
      data: {}
    })
    expect(snapNowResp.ok).toBe(true)
    const snapNowJob = snapNowResp.data as JobStatus
    const snapJobJson = JSON.parse(
      readFileSync(path.join(jobsDir, `${snapNowJob.jobId}.json`), 'utf8')
    ) as { vaultId?: string }
    expect(snapJobJson.vaultId).toBe('local-restic')

    // 11. Run REAL linux/job-runner.py in dry-run mode against queued 0600 jobs
    const myUid = process.getuid ? process.getuid() : 0
    const runnerOut = execFileSync('/usr/bin/python3', ['-I', runnerPath], {
      env: {
        ...process.env,
        SERVER_OPS_JOBS_DIR: jobsDir,
        SERVER_OPS_RESULTS_DIR: resultsDir,
        SERVER_OPS_RESTORE_ROOT: restoreRoot,
        SERVER_OPS_LOCK_FILE: lockFile,
        SERVER_OPS_EXPECTED_UID: String(myUid),
        SERVER_OPS_MIN_FREE_BYTES: '1024',
        SERVER_OPS_DRY_RUN: '1'
      },
      encoding: 'utf8'
    })
    const runnerSummary = JSON.parse(runnerOut.trim()) as {
      processed: Array<{ jobId: string; state: string }>
    }
    expect(runnerSummary.processed.find((p) => p.jobId === queuedJob.jobId)?.state).toBe('done')

    // 12. Verify job.status & job.list reflect runner receipt via dsh-server-ops
    const statusResp = await runBridge(bridgePath, runtimeDir, {
      protocolVersion: PROTOCOL_VERSION,
      action: 'job.status',
      data: { jobId: queuedJob.jobId }
    })
    expect(statusResp.ok).toBe(true)
    const doneJob = statusResp.data as JobStatus
    expect(doneJob.state).toBe('done')
    expect(doneJob.result?.overwriteOriginal).toBe(false)
    expect(doneJob.result?.directory).toBe(preview.directory)
    expect(existsSync(String(doneJob.result?.directory))).toBe(true)

    const listResp = await runBridge(bridgePath, runtimeDir, {
      protocolVersion: PROTOCOL_VERSION,
      action: 'job.list',
      data: { limit: 10 }
    })
    expect(listResp.ok).toBe(true)
    expect((listResp.data as JobListResponse).jobs.some((j) => j.jobId === queuedJob.jobId)).toBe(true)

    // 13. Cross-socket privilege boundary enforcement:
    //     read.sock MUST reject all ADMIN_VERBS (including restore), and admin.sock MUST reject READ_VERBS
    for (const adminVerb of ADMIN_VERBS) {
      const payload =
        adminVerb === 'restore'
          ? { confirmToken: 'rst_0123456789abcdef', point: 'snap-001', paths: ['docs/removed.md'] }
          : adminVerb === 'restore.preview'
            ? { point: 'snap-001', paths: ['docs/removed.md'] }
            : adminVerb === 'vault.retry'
              ? { vaultId: 'local-restic' }
              : {}
      const forbidden = await sendRawSocket(readSock, {
        protocolVersion: PROTOCOL_VERSION,
        action: adminVerb,
        data: payload
      })
      expect(forbidden.ok).toBe(false)
      expect(forbidden.errorCode).toBe('FORBIDDEN_SOCKET')
    }

    const readOnAdmin = await sendRawSocket(adminSock, {
      protocolVersion: PROTOCOL_VERSION,
      action: 'service-info',
      data: {}
    })
    expect(readOnAdmin.ok).toBe(false)
    expect(readOnAdmin.errorCode).toBe('FORBIDDEN_SOCKET')
  }, 25_000)

  it('loads and executes real compiled dist/plugin.js, dist/workspace-tool.js, dist/client.js, and verifies generated release tarball checksum & size', async () => {
    // 1. Real dist/plugin.js & dist/workspace-tool.js dynamic import
    const pluginMod = await import(pathToFileURL(path.join(rootDir, 'dist/plugin.js')).href)
    expect(pluginMod.name).toBe('server-operations')
    expect(pluginMod.version).toBe(PACKAGE_VERSION)
    expect(typeof pluginMod.apply).toBe('function')
    expect(typeof pluginMod.createApiHandler).toBe('function')

    const toolMod = await import(pathToFileURL(path.join(rootDir, 'dist/workspace-tool.js')).href)
    expect(toolMod.name).toBe('server-ops-readonly')
    expect(toolMod.ALL_OPS_TOOL_NAMES).toHaveLength(21)
    expect(typeof toolMod.apply).toBe('function')

    // 2. Real dist/client.js loaded in VM sandbox and rendered via ReactDOMServer
    const clientCode = readFileSync(path.join(rootDir, 'dist/client.js'), 'utf8')
    let registered: {
      id: string
      factory: (req: (id: string) => unknown) => Record<string, unknown>
    } | null = null
    vm.runInNewContext(
      clientCode,
      {
        window: {
          __ModuleLoader__: {
            load(entry: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> }) {
              registered = entry
            }
          }
        }
      },
      { filename: 'dist/client.js' }
    )
    expect(registered).not.toBeNull()
    expect(registered!.id).toBe(PACKAGE_NAME)

    const hostModules: Record<string, unknown> = {
      react: React,
      'react/jsx-runtime': ReactJsxRuntime,
      'react-dom': ReactDOM
    }
    const clientExports = registered!.factory((id) => hostModules[id])
    const OpsWorkbenchPage = clientExports.OpsWorkbenchPage as React.ComponentType<{
      initialFixture?: unknown
      initialTab?: string
    }>
    expect(typeof OpsWorkbenchPage).toBe('function')

    const renderedHtml = renderToStaticMarkup(
      React.createElement(OpsWorkbenchPage, {
        initialFixture: fixtureHealthy,
        initialTab: 'overview'
      })
    )
    expect(renderedHtml).toContain('dsh-ops-root')
    expect(renderedHtml).toContain('服务器运维')
    expect(renderedHtml).toContain('总览')
    expect(renderedHtml).toContain('时间机器')
    expect(renderedHtml).toContain('动态与日报')
    expect(renderedHtml).not.toMatch(/<textarea\b/i)

    // 3. Verify generated/linux-release.tgz (< 1 MiB) matches generated/linux-release.sha256 & linux-release.json
    const tgzPath = path.join(rootDir, 'generated/linux-release.tgz')
    const shaPath = path.join(rootDir, 'generated/linux-release.sha256')
    const jsonPath = path.join(rootDir, 'generated/linux-release.json')
    expect(existsSync(tgzPath)).toBe(true)
    expect(existsSync(shaPath)).toBe(true)
    expect(existsSync(jsonPath)).toBe(true)

    const tgzBuf = readFileSync(tgzPath)
    expect(tgzBuf.length).toBeGreaterThan(1024)
    expect(tgzBuf.length).toBeLessThan(1024 * 1024)

    const actualSha = createHash('sha256').update(tgzBuf).digest('hex')
    const shaLine = readFileSync(shaPath, 'utf8').trim()
    expect(shaLine).toBe(`${actualSha}  linux-release.tgz`)

    const releaseMeta = JSON.parse(readFileSync(jsonPath, 'utf8')) as {
      version: string
      bytes: number
      digest: string
    }
    expect(releaseMeta.version).toBe(PACKAGE_VERSION)
    expect(releaseMeta.bytes).toBe(tgzBuf.length)
    expect(releaseMeta.digest).toBe(actualSha)
  })
})
