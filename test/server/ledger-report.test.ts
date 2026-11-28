import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { BackupCatalogManager } from '../../src/server/backup/index.js'
import { COLLECTOR_SIGNAL, ServerLedger } from '../../src/server/ledger.js'
import { loadProfile } from '../../src/server/profile-loader.js'
import { computeLatestReportWindow, generateDueDailyReport, renderDailyReport } from '../../src/server/report.js'
import { OpsSampler, type ProbeResultRaw } from '../../src/server/sampler.js'

describe('ServerLedger WAL, 24h delta, hysteresis, and pure-function daily reports', () => {
  const dirs: string[] = []

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true })
    }
  })

  it('migrates legacy schema cleanly, records WAL samples with source=mac-import, and computes 24h mount delta', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'server-ops-ledger-'))
    dirs.push(tmp)

    // Pre-create a legacy v0.3 ledger without `source` column
    const legacyDb = new DatabaseSync(path.join(tmp, 'ledger.sqlite'))
    legacyDb.exec(`
      CREATE TABLE hosts(id TEXT PRIMARY KEY, joined INT, alias TEXT);
      CREATE TABLE cases(id TEXT PRIMARY KEY, host TEXT, signal TEXT, opened INT, closed INT, hits INT);
      CREATE TABLE samples(id INTEGER PRIMARY KEY, host TEXT, signal TEXT, ts INT, state TEXT, value TEXT, incident TEXT);
    `)
    legacyDb.close()

    const ledger = new ServerLedger(tmp)
    try {
      const modeRow = ledger.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
      expect(modeRow.journal_mode.toLowerCase()).toBe('wal')

      const id = ledger.ensureHostIdentity({
        machineId: '0123456789abcdef0123456789abcdef',
        configuredHost: 'app-node-01'
      })

      const GiB = 1024 ** 3
      const baseTs = 1764374400
      // 12h ago: 40 GiB available; now: 38 GiB available => +4 GiB/24h growth => 9.5 days left
      ledger.observe(id.hostId, 'disk:/data', 'ok', { usedPct: 60, availBytes: 40 * GiB }, baseTs - 12 * 3600, {
        source: 'mac-import'
      })
      ledger.observe(id.hostId, 'disk:/data', 'ok', { usedPct: 62, availBytes: 38 * GiB }, baseTs, {
        source: 'local'
      })

      const delta = ledger.computeMountDelta24h(id.hostId, '/data', baseTs)
      expect(delta.delta24hBytes).toBe(4 * GiB)
      expect(delta.estimatedDaysLeft).toBe(9.5)

      // Check honest gap detection in resource-history
      const hist = ledger.queryResourceHistory(
        id.hostId,
        { resource: 'mount:/data', range: '24h' },
        60,
        baseTs
      )
      expect(hist.points.length).toBe(2)
      expect(hist.gaps.length).toBeGreaterThanOrEqual(2)
    } finally {
      ledger.close()
    }
  })

  it('applies consecutive abnormal checks and hysteresis before opening/closing alerts', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'server-ops-hyst-'))
    dirs.push(tmp)

    const loaded = loadProfile({ profilePath: path.join(tmp, 'nonexistent.yaml'), discoveredMounts: ['/', '/data'] })
    expect(loaded.isDefaultFallback).toBe(true)

    const ledger = new ServerLedger(tmp)
    try {
      const identity = ledger.ensureHostIdentity({
        machineId: 'fedcba9876543210fedcba9876543210',
        configuredHost: 'app-node-02'
      })
      const backupManager = new BackupCatalogManager([], path.join(tmp, 'catalog'))
      let clock = 1764374400

      const makeProbe = (dataPct: number): ProbeResultRaw => ({
        hostname: 'app-node-02',
        collectedAt: clock,
        cpu: { load1: 0.2, load5: 0.2, load15: 0.2, cores: 4 },
        memory: { totalBytes: 8e9, availableBytes: 4e9, usedPct: 50, availPct: 50 },
        mounts: [
          { mount: '/', totalBytes: 50e9, usedBytes: 20e9, availBytes: 30e9, usedPct: 40 },
          { mount: '/data', totalBytes: 100e9, usedBytes: dataPct * 1e9, availBytes: (100 - dataPct) * 1e9, usedPct: dataPct }
        ],
        failedUnits: [],
        ssh: { failures5m: 0, windowComplete: true }
      })

      const sampler = new OpsSampler({
        ledger,
        identity,
        profile: loaded.profile,
        backupManager,
        nowFn: () => clock
      })

      // Spike 1 (87% >= 85%): minConsecutiveBad=2 -> does NOT open incident yet
      await sampler.ingestProbeResult(makeProbe(87), clock)
      expect(ledger.getActiveIncidents(identity.hostId)).toHaveLength(0)

      // Spike 2 (88% >= 85%): opens incident
      clock += 60
      await sampler.ingestProbeResult(makeProbe(88), clock)
      const active = ledger.getActiveIncidents(identity.hostId)
      expect(active).toHaveLength(1)
      expect(active[0].signal).toBe('disk:/data')

      // Drop to 84% (within 2% hysteresis band of 85%): stays warn, incident NOT closed yet
      clock += 60
      const ovWarn = await sampler.ingestProbeResult(makeProbe(84), clock)
      expect(ovWarn.metrics.mounts.find((m) => m.mount === '/data')?.status).toBe('warn')
      expect(ledger.getActiveIncidents(identity.hostId)).toHaveLength(1)

      // Drop to 75% (well below warn/hysteresis): recovers and closes incident
      clock += 60
      const ovOk = await sampler.ingestProbeResult(makeProbe(75), clock)
      expect(ovOk.metrics.mounts.find((m) => m.mount === '/data')?.status).toBe('ok')
      expect(ledger.getActiveIncidents(identity.hostId)).toHaveLength(0)
    } finally {
      ledger.close()
    }
  })

  it('generates deterministic pure-function 07:00 daily reports deduplicated by host+date', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'server-ops-report-'))
    dirs.push(tmp)

    const loaded = loadProfile({ profilePath: path.join(tmp, 'missing.yaml') })
    const ledger = new ServerLedger(tmp)
    try {
      const identity = ledger.ensureHostIdentity({
        machineId: '11223344556677889900aabbccddeeff',
        configuredHost: 'app-node-03'
      })

      // 2025-11-29 08:00 Asia/Shanghai = 2025-11-29 00:00 UTC = 1764374400
      const nowTs = 1764374400
      const win = computeLatestReportWindow(nowTs, 'Asia/Shanghai', 7)
      expect(win.date).toBe('2025-11-29')
      expect(win.windowEnd - win.windowStart).toBe(86400)

      // Seed samples in window
      for (let t = win.windowStart; t < win.windowEnd; t += 3600) {
        ledger.observe(identity.hostId, COLLECTOR_SIGNAL, 'ok', { source: 'linux' }, t, { openCase: false })
        ledger.observe(identity.hostId, 'cpu', 'ok', { load15: 0.8, cores: 4, loadPerCpu: 0.2 }, t, { openCase: false })
        ledger.observe(identity.hostId, 'memory', 'ok', { availPct: 45 }, t, { openCase: false })
        ledger.observe(
          identity.hostId,
          'disk:/',
          'ok',
          { usedPct: 52, availBytes: 48 * 1024 ** 3 - (t - win.windowStart) * 1024 },
          t,
          { openCase: false }
        )
      }

      const rep1 = generateDueDailyReport(ledger, identity.hostId, loaded.profile, nowTs, {
        status: 'ok',
        snapshotsInWindow: 4,
        lastSnapshotAt: nowTs - 3600,
        detail: '本地与远端均正常'
      })
      expect(rep1).not.toBeNull()
      expect(rep1!.id).toBe('rep-2025-11-29')
      expect(rep1!.summaryLines).toHaveLength(3)
      expect(rep1!.backupReceipt?.snapshotsInWindow).toBe(4)

      // Calling again at 08:05 returns existing report (deduplicated)
      const rep2 = generateDueDailyReport(ledger, identity.hostId, loaded.profile, nowTs + 300)
      expect(rep2!.generatedAt).toBe(rep1!.generatedAt)

      // Pure function determinism check
      const samples = ledger.getWindowSamples(identity.hostId, win.windowStart, win.windowEnd)
      const pureA = renderDailyReport({
        date: win.date,
        timezone: win.timezone,
        windowStart: win.windowStart,
        windowEnd: win.windowEnd,
        generatedAt: nowTs,
        sampleIntervalSec: 60,
        samples,
        incidents: []
      })
      const pureB = renderDailyReport({
        date: win.date,
        timezone: win.timezone,
        windowStart: win.windowStart,
        windowEnd: win.windowEnd,
        generatedAt: nowTs,
        sampleIntervalSec: 60,
        samples,
        incidents: []
      })
      expect(pureA).toEqual(pureB)
    } finally {
      ledger.close()
    }
  })

  it('rejects malformed or forbidden profile.yaml when present', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'server-ops-prof-'))
    dirs.push(tmp)
    const badPath = path.join(tmp, 'profile.yaml')
    writeFileSync(badPath, 'schemaVersion: 1\nautoFix: true\n')
    expect(() => loadProfile({ profilePath: badPath })).toThrow(/Forbidden/i)
  })
})
