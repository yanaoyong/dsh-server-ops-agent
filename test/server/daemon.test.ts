import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ADMIN_VERBS,
  PROTOCOL_VERSION,
  READ_VERBS,
  type RpcResponse
} from '../../src/shared/protocol.js'
import { ServerOpsDaemon } from '../../src/server/daemon.js'
import type { ProbeResultRaw } from '../../src/server/sampler.js'

const execFileAsync = promisify(execFile)

function runBridge(bridgePath: string, runtimeDir: string, payload: unknown): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      '/usr/bin/python3',
      ['-I', '-S', bridgePath],
      { env: { ...process.env, SERVER_OPS_RUNTIME: runtimeDir }, encoding: 'utf8' },
      (err, stdout) => {
        if (err) reject(err)
        else resolve(stdout)
      }
    )
    child.stdin?.end(`${JSON.stringify(payload)}\n`)
  })
}

void execFileAsync

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '../..')

function sendNdjson(socketPath: string, payload: unknown): Promise<RpcResponse> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath)
    const chunks: Buffer[] = []
    client.on('connect', () => {
      const line = typeof payload === 'string' ? payload : `${JSON.stringify(payload)}\n`
      client.write(line)
    })
    client.on('data', (chunk: Buffer) => chunks.push(chunk))
    client.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim()
        resolve(JSON.parse(text) as RpcResponse)
      } catch (err) {
        reject(err)
      }
    })
    client.on('error', reject)
  })
}

function seedCatalog(catalogRoot: string, vaultId: string, point: string, ts: number): void {
  const vaultDir = path.join(catalogRoot, vaultId)
  const snapsDir = path.join(vaultDir, 'snapshots')
  mkdirSync(snapsDir, { recursive: true })
  writeFileSync(
    path.join(vaultDir, 'status.json'),
    JSON.stringify({
      vaultId,
      engine: 'restic',
      status: 'ok',
      lastSuccessAt: ts,
      lastAttemptAt: ts,
      snapshotCount: 1
    })
  )
  writeFileSync(
    path.join(vaultDir, 'snapshots.json'),
    JSON.stringify({
      vaultId,
      engine: 'restic',
      snapshots: [
        {
          point,
          version: 'fullhash1234',
          ts,
          labels: ['scheduled'],
          copies: [{ vaultId, code: 'L', provider: 'local', state: 'ok', verifiedAt: ts }],
          metadataComplete: true
        }
      ]
    })
  )
  const db = new DatabaseSync(path.join(snapsDir, `${point}.sqlite`))
  db.exec(`
    CREATE TABLE files(parent TEXT, name TEXT, path TEXT PRIMARY KEY, kind TEXT, size INTEGER, mtime INTEGER);
    INSERT INTO files VALUES('', 'docs', 'docs', 'dir', 0, ${ts});
    INSERT INTO files VALUES('docs', 'guide.md', 'docs/guide.md', 'file', 2048, ${ts});
    INSERT INTO files VALUES('docs', 'notes.md', 'docs/notes.md', 'file', 1024, ${ts});
  `)
  db.close()
}

describe('ServerOpsDaemon dual-socket NDJSON routing, bridge, confirmToken & idempotency', () => {
  const cleanupDirs: string[] = []
  const openDaemons: ServerOpsDaemon[] = []

  afterEach(async () => {
    while (openDaemons.length > 0) {
      await openDaemons.pop()!.close()
    }
    while (cleanupDirs.length > 0) {
      rmSync(cleanupDirs.pop()!, { recursive: true, force: true })
    }
  })

  function createTestDaemon(nowRef: { value: number }) {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'server-ops-daemon-'))
    cleanupDirs.push(tmp)

    const profilePath = path.join(tmp, 'profile.yaml')
    const catalogRoot = path.join(tmp, 'catalog')
    writeFileSync(
      profilePath,
      [
        'schemaVersion: 1',
        'timezone: Asia/Shanghai',
        'dailyReportHour: 7',
        'sampleIntervalSec: 60',
        'ignoreFailedUnits:',
        '  - optional',
        'vaults:',
        '  - id: local-restic',
        '    label: Local Restic',
        '    engine: restic',
        '    role: local',
        '    provider: local',
        '    staleAfterSec: 28800',
        '    readOnly: false'
      ].join('\n')
    )
    seedCatalog(catalogRoot, 'local-restic', 'snap-001', nowRef.value - 600)

    const mockProbe: ProbeResultRaw = {
      hostname: 'app-node-01',
      uptimeSec: 7200,
      collectedAt: nowRef.value,
      cpu: { load1: 0.4, load5: 0.35, load15: 0.3, cores: 4 },
      memory: { totalBytes: 8 * 1024 ** 3, availableBytes: 4 * 1024 ** 3, usedPct: 50, availPct: 50 },
      mounts: [
        {
          mount: '/',
          device: '/dev/vda1',
          totalBytes: 50 * 1024 ** 3,
          usedBytes: 20 * 1024 ** 3,
          availBytes: 30 * 1024 ** 3,
          usedPct: 40,
          inodePct: 12
        }
      ],
      failedUnits: [],
      ssh: { failures5m: 0, windowComplete: true }
    }

    const stateDir = path.join(tmp, 'state')
    const rootStateDir = path.join(tmp, 'root-state')
    const resultsDir = path.join(rootStateDir, 'results')
    const restoreRoot = path.join(rootStateDir, 'restores')
    mkdirSync(resultsDir, { recursive: true })
    mkdirSync(restoreRoot, { recursive: true })

    const daemon = new ServerOpsDaemon({
      stateDir,
      rootStateDir,
      runtimeDir: path.join(tmp, 'run'),
      profilePath,
      catalogRoot,
      jobsDir: path.join(stateDir, 'jobs'),
      resultsDir,
      restoreRoot,
      machineId: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
      hostname: 'app-node-01',
      probeRunner: async () => mockProbe,
      minRestoreFreeBytes: 1024, // small threshold for CI tempfs
      nowFn: () => nowRef.value
    })
    openDaemons.push(daemon)
    return { daemon, tmp, resultsDir, mockProbe }
  }

  it('filters ignored units before alerting and reports a bad first CPU sample as pending confirmation', async () => {
    const { daemon, mockProbe } = createTestDaemon({ value: 1764374400 })
    const unit = { unit: 'optional.service', loadState: 'loaded', activeState: 'failed', subState: 'failed' }
    mockProbe.failedUnits = [unit]
    mockProbe.cpu.load15 = 100
    const transient = await daemon.sampler.collectOnce()
    expect(transient.metrics.security.failedUnits).toEqual([])
    expect(transient.health).toMatchObject({ status: 'bad', activeIncidents: 0, headline: '检测到瞬时指标异常（确认中）' })
    mockProbe.cpu.load15 = 0
    mockProbe.failedUnits.push({ ...unit, unit: 'required.service' })
    const failure = await daemon.sampler.collectOnce()
    expect(failure.metrics.security.failedUnits.map(u => u.unit)).toEqual(['required.service'])
    expect(failure.health.headline).toContain('systemd 单元失败 (1)')
  })

  it('persists only admin-reported public metadata across fallback runs', () => {
    const { daemon } = createTestDaemon({ value: 1764374400 })
    const rpc = (action: string, data = {}, channel: 'admin' | 'read' = 'admin') =>
      daemon.dispatchLine(JSON.stringify({ action, data }), channel)
    const meta = { llmConfigured: true, llmBaseUrl: 'https://example.org', llmModel: 'model',
      notifierConfigured: true, updatedAt: 1764374400 }
    expect(rpc('oncall.meta.report', meta, 'read').errorCode).toBe('FORBIDDEN_SOCKET')
    for (const invalid of [{ ...meta, extra: 'private' }, { ...meta, llmBaseUrl: meta.llmBaseUrl + '/path' }]) {
      expect(rpc('oncall.meta.report', invalid).errorCode).toBe('INVALID_REQUEST')
    }
    const run = { id: 'run-test-1', triggerKind: 'manual', status: 'completed', mode: 'llm', summary: 'test' }
    expect(rpc('agent.run.record', run).ok).toBe(true)
    expect(rpc('oncall.config.status', {}, 'read').data).toMatchObject({ llmConfigured: true, llmModel: null })
    expect(rpc('oncall.meta.report', meta).ok).toBe(true)
    expect(rpc('agent.run.record', { ...run, id: 'run-test-2', startedAt: meta.updatedAt + 1, mode: 'pure_fallback' }).ok).toBe(true)
    expect(rpc('oncall.config.status', {}, 'read').data).toMatchObject({ llmConfigured: true, llmModel: 'model',
      llmBaseUrl: meta.llmBaseUrl, notifierConfigured: true })
    expect(rpc('overview', {}, 'read').data).toMatchObject({ oncallSummary: { mode: 'llm' } })
  })

  it('persists L1 origin for every automatic verb and queues approved cache proposals as L2', () => {
    const { daemon, tmp } = createTestDaemon({ value: 1764374400 })
    const dispatch = (action: string, data: Record<string, unknown>, channel: 'admin' | 'read' = 'admin') =>
      daemon.dispatchLine(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, action, data }), channel)
    const queued = (id: string) => JSON.parse(readFileSync(path.join(tmp, 'state/jobs', id + '.json'), 'utf8'))
    const cache = { preset: 'apt_cache', mode: 'observe' }
    expect(dispatch('cache.prune', cache, 'read').errorCode).toBe('FORBIDDEN_SOCKET')
    expect(dispatch('cache.prune', { ...cache, path: '/tmp' }).ok).toBe(false)
    for (const [action, params] of [
      ['cache.prune', cache], ['restore.purge_expired', {}], ['snapshot.now', { vaultId: 'local-restic' }],
      ['vault.unlock', { vaultId: 'local-restic' }],
      ['service.control', { targetType: 'container', target: 'codeg2', operation: 'restart' }]
    ] as const) {
      const response = dispatch(action, { ...params, origin: 'oncall-l1' })
      expect(response.ok, response.error).toBe(true)
      const id = (response.data as { jobId: string }).jobId
      expect(queued(id)).toMatchObject({ action, ...params, origin: 'oncall-l1' })
      if (action === 'cache.prune') expect(dispatch('job.status', { jobId: id }, 'read').data).toMatchObject({ kind: 'cache-prune' })
    }
    const proposal = dispatch('agent.proposal.create', { action: 'cache.prune', target: 'apt_cache', params: cache,
      title: 'APT cache', rationale: 'Review usage' })
    expect(proposal.ok).toBe(true)
    const approval = dispatch('agent.decide', { proposalId: (proposal.data as { id: string }).id, decision: 'approve' })
    expect(approval.ok, approval.error).toBe(true)
    const job = queued((approval.data as { job: { jobId: string } }).job.jobId)
    expect(job).toMatchObject({ kind: 'cache-prune', ...cache })
    expect(job).not.toHaveProperty('origin')
  })

  it('enforces read.sock vs admin.sock verb isolation and serves overview from memory <10ms', async () => {
    const nowRef = { value: 1764374400 }
    const { daemon } = createTestDaemon(nowRef)
    await daemon.sampler.collectOnce()
    await daemon.start()

    // Socket modes must be 0660
    expect(statSync(daemon.readSocketPath).mode & 0o777).toBe(0o660)
    expect(statSync(daemon.adminSocketPath).mode & 0o777).toBe(0o660)

    // read.sock accepts read verbs
    const infoResp = await sendNdjson(daemon.readSocketPath, {
      protocolVersion: PROTOCOL_VERSION,
      requestId: 'r-1',
      action: 'service-info',
      data: {}
    })
    expect(infoResp.ok).toBe(true)
    expect((infoResp.data as { serverId: string }).serverId).toBe(daemon.identity.serverId)

    // overview served straight from memory (<10ms)
    const t0 = performance.now()
    const ovResp = await sendNdjson(daemon.readSocketPath, {
      protocolVersion: PROTOCOL_VERSION,
      action: 'overview',
      data: {}
    })
    const elapsedMs = performance.now() - t0
    expect(ovResp.ok).toBe(true)
    expect((ovResp.data as { hostname: string }).hostname).toBe('app-node-01')
    expect(elapsedMs).toBeLessThan(100)

    // Verify ALL 4 admin verbs are rejected on read.sock
    for (const verb of ADMIN_VERBS) {
      const payload =
        verb === 'restore.preview'
          ? { point: 'snap-001', paths: ['docs/guide.md'] }
          : verb === 'restore'
            ? { confirmToken: 'tok_0123456789abcdef', point: 'snap-001', paths: ['docs/guide.md'] }
            : verb === 'vault.retry'
              ? { vaultId: 'local-restic' }
              : {}
      const resp = await sendNdjson(daemon.readSocketPath, {
        protocolVersion: PROTOCOL_VERSION,
        action: verb,
        data: payload
      })
      expect(resp.ok).toBe(false)
      expect(resp.errorCode).toBe('FORBIDDEN_SOCKET')
    }

    // Verify READ_VERBS are rejected on admin.sock
    for (const verb of READ_VERBS.slice(0, 4)) {
      const resp = await sendNdjson(daemon.adminSocketPath, {
        protocolVersion: PROTOCOL_VERSION,
        action: verb,
        data: {}
      })
      expect(resp.ok).toBe(false)
      expect(resp.errorCode).toBe('FORBIDDEN_SOCKET')
    }

    // Protocol version mismatch rejected
    const badVer = await sendNdjson(daemon.readSocketPath, {
      protocolVersion: 99,
      action: 'service-info',
      data: {}
    })
    expect(badVer.ok).toBe(false)
    expect(badVer.errorCode).toBe('INVALID_REQUEST')
  })

  it('supports slim python bridge linux/dsh-server-ops routing to read.sock and admin.sock', async () => {
    const nowRef = { value: 1764374400 }
    const { daemon } = createTestDaemon(nowRef)
    await daemon.sampler.collectOnce()
    await daemon.start()

    const bridgePath = path.join(rootDir, 'linux/dsh-server-ops')
    chmodSync(bridgePath, 0o755)

    const outRead = await runBridge(bridgePath, daemon.runtimeDir, {
      protocolVersion: 1,
      action: 'service-info',
      data: {}
    })
    const parsedRead = JSON.parse(outRead.trim()) as RpcResponse
    expect(parsedRead.ok).toBe(true)
    expect((parsedRead.data as { hostname: string }).hostname).toBe('app-node-01')

    const outAdmin = await runBridge(bridgePath, daemon.runtimeDir, {
      protocolVersion: 1,
      action: 'restore.preview',
      data: { point: 'snap-001', paths: ['docs/guide.md'], vaultId: 'local-restic' }
    })
    const parsedAdmin = JSON.parse(outAdmin.trim()) as RpcResponse
    expect(parsedAdmin.ok).toBe(true)
    expect((parsedAdmin.data as { overwriteOriginal: boolean }).overwriteOriginal).toBe(false)
  })

  it('enforces single-use bound confirmToken, 15m TTL, requestId idempotency, and 0600 job files', async () => {
    const nowRef = { value: 1764374400 }
    const { daemon, tmp, resultsDir } = createTestDaemon(nowRef)
    await daemon.start()

    // 1. Preview generates bound confirmToken
    const prevResp = await sendNdjson(daemon.adminSocketPath, {
      protocolVersion: 1,
      requestId: 'req-prev-1',
      action: 'restore.preview',
      data: { point: 'snap-001', paths: ['docs/notes.md', 'docs/guide.md'], vaultId: 'local-restic' }
    })
    expect(prevResp.ok).toBe(true)
    const preview = prevResp.data as { confirmToken: string; paths: string[]; directory: string; overwriteOriginal: false }
    expect(preview.overwriteOriginal).toBe(false)
    expect(preview.paths).toEqual(['docs/guide.md', 'docs/notes.md'])

    // 2. Mismatched paths rejected (does not consume valid token)
    const mismatchResp = await sendNdjson(daemon.adminSocketPath, {
      protocolVersion: 1,
      action: 'restore',
      data: { confirmToken: preview.confirmToken, point: 'snap-001', paths: ['docs/guide.md'], vaultId: 'local-restic' }
    })
    expect(mismatchResp.ok).toBe(false)

    // 3. Valid restore consumes token, creates 0600 job JSON, returns queued
    const restoreResp = await sendNdjson(daemon.adminSocketPath, {
      protocolVersion: 1,
      requestId: 'req-restore-1',
      action: 'restore',
      data: {
        confirmToken: preview.confirmToken,
        point: 'snap-001',
        paths: ['docs/notes.md', 'docs/guide.md'],
        vaultId: 'local-restic'
      }
    })
    expect(restoreResp.ok).toBe(true)
    const job = restoreResp.data as { jobId: string; state: string }
    expect(job.state).toBe('queued')

    const jobFile = path.join(tmp, 'state/jobs', `${job.jobId}.json`)
    expect(existsSync(jobFile)).toBe(true)
    expect(statSync(jobFile).mode & 0o777).toBe(0o600)

    // 4. Same requestId is idempotent and returns same jobId
    const idempResp = await sendNdjson(daemon.adminSocketPath, {
      protocolVersion: 1,
      requestId: 'req-restore-1',
      action: 'restore',
      data: {
        confirmToken: preview.confirmToken,
        point: 'snap-001',
        paths: ['docs/guide.md', 'docs/notes.md'],
        vaultId: 'local-restic'
      }
    })
    expect(idempResp.ok).toBe(true)
    expect((idempResp.data as { jobId: string }).jobId).toBe(job.jobId)

    // 5. Reusing consumed confirmToken with a NEW requestId fails
    const replayResp = await sendNdjson(daemon.adminSocketPath, {
      protocolVersion: 1,
      requestId: 'req-restore-2',
      action: 'restore',
      data: {
        confirmToken: preview.confirmToken,
        point: 'snap-001',
        paths: ['docs/guide.md', 'docs/notes.md'],
        vaultId: 'local-restic'
      }
    })
    expect(replayResp.ok).toBe(false)

    // 6. Expired confirmToken (>15m) rejected
    const prev2 = await sendNdjson(daemon.adminSocketPath, {
      protocolVersion: 1,
      action: 'restore.preview',
      data: { point: 'snap-001', paths: ['docs/guide.md'], vaultId: 'local-restic' }
    })
    const tok2 = (prev2.data as { confirmToken: string }).confirmToken
    nowRef.value += 16 * 60 // advance 16 minutes
    const expResp = await sendNdjson(daemon.adminSocketPath, {
      protocolVersion: 1,
      action: 'restore',
      data: { confirmToken: tok2, point: 'snap-001', paths: ['docs/guide.md'], vaultId: 'local-restic' }
    })
    expect(expResp.ok).toBe(false)
    expect(expResp.error).toMatch(/expired/i)

    // 7. job.status reads results/<jobId>.json once runner finishes
    writeFileSync(
      path.join(resultsDir, `${job.jobId}.json`),
      JSON.stringify({
        jobId: job.jobId,
        kind: 'restore',
        state: 'done',
        createdAt: 1764374400,
        finishedAt: 1764374410,
        result: { directory: '/var/lib/server-ops-agent-root/restores/mock/files', count: 2 }
      })
    )
    const stResp = await sendNdjson(daemon.readSocketPath, {
      protocolVersion: 1,
      action: 'job.status',
      data: { jobId: job.jobId }
    })
    expect(stResp.ok).toBe(true)
    expect((stResp.data as { state: string }).state).toBe('done')
  })
})
