import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { evaluateMountDelta24hPoints, ServerLedger } from '../../src/server/ledger.js'
import { FetchOncallLlmClient } from '../../src/server/oncall/llm-client.js'
import { OncallServiceRunner } from '../../src/server/oncall/runner.js'
import { OncallEngine } from '../../src/server/oncall/engine.js'
import { formatDaysLeft, formatDelta24h } from '../../src/client/format.js'
import { renderDailyReport } from '../../src/server/report.js'
import { validateProfile } from '../../src/shared/profile.js'

const dirs: string[] = []
function tempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-stability-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('keeps the observed net delta and excludes recovered spikes from trend screening', () => {
  const MiB = 1024 ** 2
  function evaluate(drop: (minute: number) => number) {
    const points = Array.from({ length: 1441 }, (_, i) => ({
      ts: i * 60, availBytes: (10000 - drop(i)) * MiB
    }))
    return evaluateMountDelta24hPoints(points, 0, 86400)
  }
  const spike = (i: number) => i % 360 >= 180 && i % 360 < 200 ? 1024 : 0
  expect(evaluate(i => spike(i) + i)).toMatchObject({ lowConfidence: false, delta24hBytes: 1440 * MiB })
  expect(evaluate(i => spike(i) - i)).toMatchObject({ lowConfidence: false, delta24hBytes: -1440 * MiB })
  for (const drop of [(i: number) => i >= 720 ? 768 : 0,
    (i: number) => Math.min(4, Math.max(0, i - 720)) * 40]) {
    expect(evaluate(drop)).toEqual({ lowConfidence: true, delta24hBytes: drop(1440) * MiB, estimatedDaysLeft: null })
  }
})

it('reports the observed step without forecasting exhaustion', () => {
  const samples = Array.from({ length: 25 }, (_, hour) => ({
    id: hour, host: 'host', signal: 'disk:/', ts: hour * 3600, state: 'ok' as const, source: 'local',
    incident: null, value: JSON.stringify({ usedPct: 50, availBytes: (hour < 12 ? 10 : 9) * 1024 ** 3 })
  }))
  const report = renderDailyReport({ date: '2026-01-02', timezone: 'UTC', windowStart: 0, windowEnd: 86400,
    generatedAt: 86400, sampleIntervalSec: 3600, samples, incidents: [] })
  expect(report.summaryLines[1]).toContain('+1.0 GiB/24h')
  expect(report.summaryLines[1]).toContain('波动较大')
  expect(formatDelta24h(1024 ** 3, true).label).toContain('+1.0 GiB')
  expect(formatDaysLeft(null, true)).toBe('波动较大 · 暂无趋势预估')
})

it('prunes stale streaks and checkpoints the WAL after the enclosing transaction commits', async () => {
  const ledger = new ServerLedger(tempDir())
  try {
    const indices = ledger.db.prepare("PRAGMA index_list('samples')").all().map(row => row.name)
    expect(indices).toContain('samples_host_ts')
    expect(indices).not.toContain('samples_host_source_ts')
    ledger.ensureHostIdentity({ machineId: 'a'.repeat(32), configuredHost: 'host' })
    for (const [signal, ts] of [['old', 1], ['recent', 864000]] as const) {
      ledger.observe('host', signal, 'ok', {}, ts)
    }
    await ledger.enqueueWrite(() => ledger.pruneOldSamples(30, 864000))
    expect(ledger.db.prepare('SELECT signal FROM alert_streaks').all()).toEqual([{ signal: 'recent' }])
    expect(statSync(ledger.dbPath + '-wal').size).toBe(0)
  } finally { ledger.close() }
})

it.each([false, true])('takes verifiedActive=%s directly from the matching service receipt', async active => {
  const actions: string[] = []
  const runner = new OncallServiceRunner({ rpc: async <T>(_socket: string, action: string) => {
    actions.push(action)
    return { jobId: 'job-1', state: 'done', result: { verifiedActive: active, verifyDetail: 'inactive' } } as T
  } })
  expect(await runner.executeL1('service.control', {})).toMatchObject(active
    ? { outcome: 'ok' } : { outcome: 'failed', error: 'inactive' })
  expect(actions).toEqual(['service.control', 'job.status'])
})

it.each([429, 503, 'abort', 'network', 403])('limits retries for %s and reports only the provider origin', async failure => {
  const dir = tempDir()
  writeFileSync(path.join(dir, 'oncall.json'), JSON.stringify({
    baseUrl: 'https://user:fixture@example.org/v1?query=private', apiKey: 'fixture', model: 'test-model'
  }))
  const client = new FetchOncallLlmClient(dir, { retryDelayMs: 0 })
  expect(client.getPublicInfo()).toEqual({ configured: true, model: 'test-model', baseUrl: 'https://example.org' })
  const request = vi.fn()
  if (typeof failure === 'number') request.mockResolvedValueOnce(new Response(null, { status: failure }))
  else request.mockRejectedValueOnce(failure === 'abort' ? new DOMException('timeout', 'AbortError') : new TypeError('fetch failed'))
  request.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{"summary":"ok"}' } }] }))
  vi.stubGlobal('fetch', request)
  const response = client.complete({ system: '', user: '', evidence: {} })
  if (failure === 403) await expect(response).rejects.toThrow('403')
  else await expect(response).resolves.toMatchObject({ summary: 'ok' })
  expect(request).toHaveBeenCalledTimes(failure === 403 ? 1 : 2)
})

it('coalesces unseen incidents and reports changed configuration once', async () => {
  const handle = vi.spyOn(OncallEngine.prototype, 'handleEvent').mockResolvedValue({} as never)
  const reports: unknown[] = []
  const dir = tempDir()
  const items = [{ id: 'a', signal: 'precursor:tls:test', title: 'TLS' }, { id: 'b', signal: 'memory', title: 'Memory' }]
  const runner = new OncallServiceRunner({ llmDir: dir, rulesPath: path.join(dir, 'rules.yaml'), nowFn: () => 99,
    notifier: { hasChannels: () => true, notify: async () => {} },
    rpc: async <T>(socket: string, action: string, data?: Record<string, unknown>) => {
      if (action === 'oncall.meta.report') reports.push({ socket: path.basename(socket), data })
      return (action === 'activity-list' ? { items } : action === 'job.list' ? { jobs: [] } : {}) as T
    } })
  await runner.tickOnce()
  writeFileSync(path.join(dir, 'oncall.json'), JSON.stringify({ baseUrl: 'https://example.org/private', apiKey: 'fixture', model: 'model' }))
  await runner.tickOnce()
  await runner.tickOnce()
  expect(handle).toHaveBeenCalledTimes(1)
  expect(handle).toHaveBeenCalledWith({ kind: 'incident', refId: 'b', signal: 'memory', title: 'TLS；Memory', detail: { relatedIncidents: items } })
  expect(reports).toHaveLength(2)
  expect(reports[1]).toEqual({ socket: 'admin.sock', data: { llmConfigured: true, llmModel: 'model',
    llmBaseUrl: 'https://example.org', notifierConfigured: true, updatedAt: 99 } })
})

it('validates ignored unit names', () => {
  for (const invalid of ['', [''], ['*'], [1]]) {
    expect(() => validateProfile({ ignoreFailedUnits: invalid })).toThrow()
  }
})

it('checks service state directly and permits process exit while probe threads are stuck', () => {
  execFileSync('/usr/bin/python3', ['-I', '-B', 'test/server/telemetry-stability.py'], { timeout: 5000 })
})
