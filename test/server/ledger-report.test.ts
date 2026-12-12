import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { BackupCatalogManager } from '../../src/server/backup/index.js'
import { COLLECTOR_SIGNAL, ServerLedger } from '../../src/server/ledger.js'
import { loadProfile } from '../../src/server/profile-loader.js'
import {
  computeLatestReportWindow,
  generateDueDailyReport,
  renderDailyReport,
  repairStaleDailyReports
} from '../../src/server/report.js'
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
      // Continuous 24h steady growth: 42 GiB -> 38 GiB available => +4 GiB/24h => 9.5 days left
      for (let h = 24; h >= 0; h--) {
        const ts = baseTs - h * 3600
        const availBytes = Math.round((38 + (4 * h) / 24) * GiB)
        ledger.observe(id.hostId, 'disk:/data', 'ok', { usedPct: 62 - h * 0.1, availBytes }, ts, {
          source: h > 0 ? 'mac-import' : 'local'
        })
      }

      const delta = ledger.computeMountDelta24h(id.hostId, '/data', baseTs)
      expect(delta.delta24hBytes).toBe(4 * GiB)
      expect(delta.estimatedDaysLeft).toBe(9.5)

      // Sparse 2-point series on /var checks honest gap detection & refuses blind extrapolation
      ledger.observe(id.hostId, 'disk:/var', 'ok', { usedPct: 60, availBytes: 40 * GiB }, baseTs - 12 * 3600, {
        source: 'mac-import'
      })
      ledger.observe(id.hostId, 'disk:/var', 'ok', { usedPct: 62, availBytes: 38 * GiB }, baseTs, {
        source: 'local'
      })
      const sparseDelta = ledger.computeMountDelta24h(id.hostId, '/var', baseTs)
      expect(sparseDelta.estimatedDaysLeft).toBeNull()

      const hist = ledger.queryResourceHistory(
        id.hostId,
        { resource: 'mount:/var', range: '24h' },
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

      const receipt = { ...rep1!, backupReceipt: { ...rep1!.backupReceipt!, point: 'S1', status: 'warn' as const },
        backupFollowup: { point: 'S2', verifiedAt: nowTs + 300, label: 'Google Drive 已验证' } }
      ledger.recordVerification(identity.hostId, receipt)
      expect(ledger.queryReportDetail(identity.hostId)?.backupFollowup).toBeUndefined()
      receipt.backupFollowup.point = 'S1'
      ledger.recordVerification(identity.hostId, receipt)
      ledger.recordVerification(identity.hostId, receipt)
      const amended = ledger.queryReportDetail(identity.hostId)
      expect(amended?.backupFollowup).toEqual(receipt.backupFollowup)
      expect(amended?.summaryLines).toEqual(rep1!.summaryLines)
      expect(amended?.generatedAt).toBe(rep1!.generatedAt)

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

  it('N4: prunes samples older than 30 days automatically while keeping recent samples and open-incident evidence', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'server-ops-retain-'))
    dirs.push(tmp)

    const loaded = loadProfile({ profilePath: path.join(tmp, 'missing.yaml') })
    const ledger = new ServerLedger(tmp)
    try {
      const identity = ledger.ensureHostIdentity({
        machineId: 'abcdef0123456789abcdef0123456789',
        configuredHost: 'app-node-retain'
      })
      const nowTs = 1764374400
      const oldTs = nowTs - 35 * 86400
      const recentTs = nowTs - 5 * 86400

      // Seed aged non-incident sample (should be pruned)
      ledger.observe(identity.hostId, 'cpu', 'ok', { load15: 0.2, cores: 4 }, oldTs, { openCase: false })
      // Seed aged sample attached to an OPEN incident (must be preserved)
      ledger.observe(identity.hostId, 'disk:/data', 'bad', { usedPct: 95 }, oldTs, { openCase: true })
      // Seed recent sample (must be preserved)
      ledger.observe(identity.hostId, 'cpu', 'ok', { load15: 0.3, cores: 4 }, recentTs, { openCase: false })
      // Seed aged journal_minutes, directory_sizes, idempotency_keys
      ledger.recordSshMinute(identity.hostId, oldTs, 5, oldTs)
      ledger.recordSshMinute(identity.hostId, recentTs, 1, recentTs)
      ledger.recordDirectorySize(identity.hostId, '/var/log', 1024, oldTs)
      ledger.recordDirectorySize(identity.hostId, '/var/log', 2048, recentTs)
      ledger.recordIdempotentJobId('req-old', 'restore', 'job-old-1', oldTs)
      ledger.recordIdempotentJobId('req-new', 'restore', 'job-new-1', recentTs)

      const backupManager = new BackupCatalogManager([], path.join(tmp, 'catalog'))
      const sampler = new OpsSampler({
        ledger,
        identity,
        profile: loaded.profile,
        backupManager,
        retentionDays: 30,
        nowFn: () => nowTs
      })

      // Ingesting a fresh probe automatically runs the daily 30-day retention cleanup
      await sampler.ingestProbeResult(
        {
          hostname: 'app-node-retain',
          collectedAt: nowTs,
          cpu: { load1: 0.1, load5: 0.1, load15: 0.1, cores: 4 },
          memory: { totalBytes: 8e9, availableBytes: 4e9, usedPct: 50, availPct: 50 },
          mounts: [{ mount: '/', totalBytes: 50e9, usedBytes: 20e9, availBytes: 30e9, usedPct: 40 }],
          failedUnits: [],
          ssh: { failures5m: 0, windowComplete: true }
        },
        nowTs
      )

      const oldCpuCount = (
        ledger.db.prepare('SELECT COUNT(*) AS cnt FROM samples WHERE host=? AND signal=? AND ts=?').get(identity.hostId, 'cpu', oldTs) as { cnt: number }
      ).cnt
      const openIncCount = (
        ledger.db.prepare('SELECT COUNT(*) AS cnt FROM samples WHERE host=? AND signal=? AND ts=?').get(identity.hostId, 'disk:/data', oldTs) as { cnt: number }
      ).cnt
      const recentCpuCount = (
        ledger.db.prepare('SELECT COUNT(*) AS cnt FROM samples WHERE host=? AND signal=? AND ts=?').get(identity.hostId, 'cpu', recentTs) as { cnt: number }
      ).cnt
      const jmCount = (ledger.db.prepare('SELECT COUNT(*) AS cnt FROM journal_minutes').get() as { cnt: number }).cnt
      const dsCount = (ledger.db.prepare('SELECT COUNT(*) AS cnt FROM directory_sizes').get() as { cnt: number }).cnt
      const ikCount = (ledger.db.prepare('SELECT COUNT(*) AS cnt FROM idempotency_keys').get() as { cnt: number }).cnt

      expect(oldCpuCount).toBe(0)
      expect(openIncCount).toBe(1)
      expect(recentCpuCount).toBe(1)
      expect(jmCount).toBe(1)
      expect(dsCount).toBe(1)
      expect(ikCount).toBe(1)
    } finally {
      ledger.close()
    }
  })

  it('orders daily reports by date DESC even with identical generatedAt and refreshes stale 1/1 backup receipt to 3/3', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'server-ops-rep-order-'))
    dirs.push(tmp)

    const loaded = loadProfile({ profilePath: path.join(tmp, 'missing.yaml') })
    const ledger = new ServerLedger(tmp)
    try {
      const identity = ledger.ensureHostIdentity({
        machineId: 'abcdef0123456789abcdef0123456789',
        configuredHost: 'app-node-order'
      })

      const ts29 = Math.floor(Date.parse('2026-11-29T11:37:00+08:00') / 1000)
      const win28 = computeLatestReportWindow(ts29 - 86400, 'Asia/Shanghai', 7)
      const win29 = computeLatestReportWindow(ts29, 'Asia/Shanghai', 7)

      // Seed samples in both windows
      for (const win of [win28, win29]) {
        for (let t = win.windowStart; t < win.windowEnd; t += 3600) {
          ledger.observe(identity.hostId, COLLECTOR_SIGNAL, 'ok', { source: 'linux' }, t, { openCase: false })
          ledger.observe(identity.hostId, 'cpu', 'ok', { load15: 0.4, cores: 4, loadPerCpu: 0.1 }, t, { openCase: false })
        }
      }

      // Persist both reports with identical generatedAt (simulating simultaneous recompute)
      // and stale 1/1 backup copy receipt on 11-29
      const rep28 = renderDailyReport({
        date: win28.date,
        timezone: win28.timezone,
        windowStart: win28.windowStart,
        windowEnd: win28.windowEnd,
        generatedAt: ts29,
        sampleIntervalSec: 60,
        samples: ledger.getWindowSamples(identity.hostId, win28.windowStart, win28.windowEnd),
        incidents: [],
        backupReceipt: {
          status: 'ok',
          snapshotsInWindow: 0,
          lastSnapshotAt: null,
          detail: '1/1 个备份副本状态正常（窗口内 0 次快照）'
        }
      })
      const rep29Stale = renderDailyReport({
        date: win29.date,
        timezone: win29.timezone,
        windowStart: win29.windowStart,
        windowEnd: win29.windowEnd,
        generatedAt: ts29,
        sampleIntervalSec: 60,
        samples: ledger.getWindowSamples(identity.hostId, win29.windowStart, win29.windowEnd),
        incidents: [],
        backupReceipt: {
          status: 'ok',
          snapshotsInWindow: 4,
          lastSnapshotAt: ts29 - 3600,
          detail: '1/1 个备份副本状态正常（窗口内 4 次快照）'
        }
      })
      ledger.saveDailyReport(identity.hostId, rep28)
      ledger.saveDailyReport(identity.hostId, rep29Stale)

      // Activity list must return rep-2026-11-29 BEFORE rep-2026-11-28 (both kind='report' and kind='all')
      const reportList = ledger.queryActivityList(identity.hostId, { kind: 'report' })
      expect(reportList.items.map((i) => i.id)).toEqual(['rep-2026-11-29', 'rep-2026-11-28'])
      const allList = ledger.queryActivityList(identity.hostId, { kind: 'all' })
      expect(allList.items.map((i) => i.id)).toEqual(['rep-2026-11-29', 'rep-2026-11-28'])

      // repairStaleDailyReports refreshes stale 1/1 backup receipt to 3/3
      const repairedCount = repairStaleDailyReports(
        ledger,
        identity.hostId,
        loaded.profile,
        ts29 + 60,
        (_ws, we) => ({
          status: 'ok',
          snapshotsInWindow: we === win29.windowEnd ? 4 : 0,
          lastSnapshotAt: ts29 - 3600,
          detail: `3/3 个备份副本状态正常（窗口内 ${we === win29.windowEnd ? 4 : 0} 次快照）`
        })
      )
      expect(repairedCount).toBe(2)
      const updated29 = ledger.queryReportDetail(identity.hostId, { id: 'rep-2026-11-29' })
      expect(updated29?.backupReceipt?.detail).toContain('3/3 个备份副本状态正常')
      expect(updated29?.summaryLines[2]).toContain('3/3 个备份副本状态正常')

      // Re-running repair with matching 3/3 is a no-op
      const repairedAgain = repairStaleDailyReports(
        ledger,
        identity.hostId,
        loaded.profile,
        ts29 + 120,
        () => ({
          status: 'ok',
          snapshotsInWindow: 4,
          lastSnapshotAt: ts29 - 3600,
          detail: '3/3 个备份副本状态正常（窗口内 4 次快照）'
        })
      )
      expect(repairedAgain).toBe(0)
    } finally {
      ledger.close()
    }
  })

  it('closes disk bad incident when dropping below hysteresis into warn band and drops redundant samples_dedup_idx', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'server-ops-ledger-'))
    dirs.push(dir)
    const ledger = new ServerLedger(dir)
    try {
      ledger.ensureHostIdentity({
        machineId: '1234567890abcdef1234567890abcdef',
        configuredHost: 'disk-hysteresis-node'
      })

      // Simulate legacy migration leaving behind samples_dedup_idx, then re-open ledger
      ledger.db.exec('CREATE INDEX IF NOT EXISTS samples_dedup_idx ON samples(host, signal, ts, source)')
      ledger.close()
    } catch {
      ledger.close()
      throw new Error('setup failed')
    }

    const ledger2 = new ServerLedger(dir)
    try {
      const idx = ledger2.db
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='samples_dedup_idx'")
        .get()
      expect(idx).toBeUndefined()
      const autoVacuum = ledger2.db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }
      expect(autoVacuum.auto_vacuum).toBe(2)

      const host = 'disk-hysteresis-node'
      const t0 = 1796504100
      const openCount = () => ledger2.queryActivityList(host, { kind: 'alert', state: 'open' }).items.length
      // Two consecutive bad samples open the case
      ledger2.observe(host, 'disk:/', 'bad', { usedPct: 90.4, thresholdPct: 90 }, t0, {
        minConsecutiveBad: 2,
        closeOnWarn: false,
        title: '/ 磁盘使用率超过 90%',
        summary: '当前 90.4%（阈值 90%）'
      })
      ledger2.observe(host, 'disk:/', 'bad', { usedPct: 91.3, thresholdPct: 90 }, t0 + 60, {
        minConsecutiveBad: 2,
        closeOnWarn: false,
        title: '/ 磁盘使用率超过 90%',
        summary: '当前 91.3%（阈值 90%）'
      })
      expect(openCount()).toBe(1)

      // Still inside hysteresis band (89.0% >= 88%): closeOnWarn=false -> stays open
      ledger2.observe(host, 'disk:/', 'warn', { usedPct: 89.0, thresholdPct: 90 }, t0 + 120, {
        minConsecutiveBad: 2,
        closeOnWarn: false,
        title: '/ 磁盘使用率超过 90%',
        summary: '当前 89.0%（阈值 90%）'
      })
      expect(openCount()).toBe(1)

      // Drops below hysteresis band (86.4% < 88%, still >= 85% warn): closeOnWarn=true -> auto-closes case
      ledger2.observe(host, 'disk:/', 'warn', { usedPct: 86.4, thresholdPct: 90 }, t0 + 180, {
        minConsecutiveBad: 2,
        closeOnWarn: true,
        title: '/ 磁盘使用率超过 90%',
        summary: '当前 86.4%（阈值 90%）'
      })
      expect(openCount()).toBe(0)
    } finally {
      ledger2.close()
    }
  })

  it('migrates legacy auto_vacuum=0 DB, rolls up cold normal samples (>7d) to 15m buckets, and skips healthy precursor spam', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'server-ops-compact-'))
    dirs.push(dir)

    // Create a legacy DB explicitly with auto_vacuum = NONE (0)
    const legacyPath = path.join(dir, 'ledger.sqlite')
    const legacy = new DatabaseSync(legacyPath)
    legacy.exec('PRAGMA auto_vacuum=NONE; CREATE TABLE legacy_marker(id INT);')
    expect((legacy.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum).toBe(0)
    legacy.close()

    const ledger = new ServerLedger(dir)
    try {
      // Must have migrated auto_vacuum=0 -> INCREMENTAL (2) via one-time VACUUM
      expect((ledger.db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum).toBe(2)

      const identity = ledger.ensureHostIdentity({
        machineId: 'fedcba9876543210fedcba9876543210',
        configuredHost: 'compact-host'
      })
      const nowTs = 1796900000
      // Seed 10 cold ok samples in the same 15-minute bucket (10 days ago) + 1 warn sample
      const coldBucketBase = Math.floor((nowTs - 10 * 86400) / 900) * 900
      for (let i = 0; i < 10; i++) {
        ledger.observe(identity.hostId, 'cpu', 'ok', { load15: 0.2 + i * 0.01 }, coldBucketBase + i * 60, {
          openCase: false
        })
      }
      ledger.observe(identity.hostId, 'cpu', 'warn', { load15: 1.7 }, coldBucketBase + 300, { openCase: false })
      // Seed 5 hot ok samples in the same 15-minute bucket (2 days ago) — must all stay intact
      const hotBucketBase = Math.floor((nowTs - 2 * 86400) / 900) * 900
      for (let i = 0; i < 5; i++) {
        ledger.observe(identity.hostId, 'cpu', 'ok', { load15: 0.3 }, hotBucketBase + i * 60, { openCase: false })
      }

      const pruned = ledger.pruneOldSamples(30, nowTs)
      expect(pruned.samplesRolledUp).toBe(9) // 10 cold ok rows -> 1 kept per 15m bucket

      const coldOkLeft = (
        ledger.db
          .prepare("SELECT COUNT(*) AS cnt FROM samples WHERE host=? AND signal='cpu' AND ts>=? AND ts<? AND state='ok'")
          .get(identity.hostId, coldBucketBase, coldBucketBase + 900) as { cnt: number }
      ).cnt
      const coldWarnLeft = (
        ledger.db
          .prepare("SELECT COUNT(*) AS cnt FROM samples WHERE host=? AND signal='cpu' AND ts>=? AND ts<? AND state='warn'")
          .get(identity.hostId, coldBucketBase, coldBucketBase + 900) as { cnt: number }
      ).cnt
      const hotOkLeft = (
        ledger.db
          .prepare("SELECT COUNT(*) AS cnt FROM samples WHERE host=? AND signal='cpu' AND ts>=? AND ts<? AND state='ok'")
          .get(identity.hostId, hotBucketBase, hotBucketBase + 900) as { cnt: number }
      ).cnt
      expect(coldOkLeft).toBe(1)
      expect(coldWarnLeft).toBe(1)
      expect(hotOkLeft).toBe(5)

      // Healthy sampler ingestion should not spam precursor:* rows when there is no active precursor case/streak
      const loaded = loadProfile({ profilePath: path.join(dir, 'missing.yaml') })
      const sampler = new OpsSampler({
        ledger,
        identity,
        profile: loaded.profile,
        backupManager: new BackupCatalogManager([], path.join(dir, 'catalog')),
        nowFn: () => nowTs
      })
      await sampler.ingestProbeResult(
        {
          hostname: 'compact-host',
          collectedAt: nowTs,
          cpu: { load1: 0.2, load5: 0.2, load15: 0.2, cores: 4 },
          memory: { totalBytes: 8e9, availableBytes: 4e9, usedPct: 50, availPct: 50 },
          mounts: [{ mount: '/', totalBytes: 50e9, usedBytes: 20e9, availBytes: 30e9, usedPct: 40 }],
          certs: [{ host: 'ok.example.com', expiresAt: nowTs + 60 * 86400, daysLeft: 60 }],
          failedUnits: [],
          ssh: { failures5m: 0, windowComplete: true }
        },
        nowTs
      )
      const precursorCount = (
        ledger.db
          .prepare("SELECT COUNT(*) AS cnt FROM samples WHERE host=? AND signal LIKE 'precursor:%'")
          .get(identity.hostId) as { cnt: number }
      ).cnt
      expect(precursorCount).toBe(0)
    } finally {
      ledger.close()
    }
  })
})
