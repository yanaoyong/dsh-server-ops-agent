import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseBeijingTimeRange } from '../../src/plugin/tools/shared.js'
import { parseAndValidateProfile } from '../../src/shared/profile.js'
import { COLLECTOR_SIGNAL, ServerLedger } from '../../src/server/ledger.js'
import {
  computeLatestReportWindow,
  generateDueDailyReport,
  renderDailyReport
} from '../../src/server/report.js'
import {
  assertNoBlindExtrapolation,
  assertReportIntegrity
} from '../invariants/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

const BASE_PROFILE = parseAndValidateProfile(`
schemaVersion: 1
timezone: Asia/Shanghai
dailyReportHour: 7
sampleIntervalSec: 60
thresholds:
  defaultMountPct: 85
  mounts:
    /:
      warnPct: 80
      badPct: 90
    /data:
      warnPct: 80
      badPct: 90
  memAvailPct: 15
  loadPerCpu: 2.0
  inodePct: 85
  certReportDays: 30
  certAlertDays: 14
  sshFailures5m: 20
`)

describe('Gate A3 · Time-Semantic Replay (Gaps, Step Jumps, Report Backfill & TZ Boundaries)', () => {
  it('Bug #5 / INV-extrapolate: 12h sampling blind spot + 1.5 GiB one-time install step jump must NOT extrapolate delta24h / estimatedDaysLeft', () => {
    const stateDir = makeTempDir('dsh-gate-a3-extrapolate-')
    const ledger = new ServerLedger(stateDir)

    try {
      const id = ledger.ensureHostIdentity({
        machineId: '223344556677889900aabbccddeeff11',
        hostname: 'srv-replay-01'
      })

      const nowTs = 1795920000
      const totalBytes = 80 * 1024 ** 3
      const initialAvail = 15 * 1024 ** 3
      const stepDropBytes = Math.round(1.5 * 1024 ** 3) // 1.5 GiB one-time install step

      // First 12 hours of 24h window: completely absent (sampling blind spot -> 50% coverage < 80%)
      // Hour 12..13: steady at 15.0 GiB avail
      // Hour 13: single one-time 1.5 GiB install drop to 13.5 GiB avail
      // Hour 13..24: completely flat at 13.5 GiB avail (zero ongoing growth)
      const startTs = nowTs - 12 * 3600
      for (let t = startTs; t <= nowTs; t += 300) {
        const afterInstall = t >= startTs + 3600
        const availBytes = afterInstall ? initialAvail - stepDropBytes : initialAvail
        const usedBytes = totalBytes - availBytes
        const usedPct = Number(((usedBytes / totalBytes) * 100).toFixed(1))
        ledger.observe(
          id.hostId,
          'disk:/',
          'ok',
          { mount: '/', totalBytes, usedBytes, availBytes, usedPct, thresholdPct: 90 },
          t,
          { openCase: false }
        )
      }

      const delta = ledger.computeMountDelta24h(id.hostId, '/', nowTs)
      const coverageRatio = 12 / 24 // 0.5 < 0.8

      assertNoBlindExtrapolation(
        {
          ...delta,
          rawDeltaBytes: stepDropBytes,
          spanSec: 12 * 3600
        },
        coverageRatio,
        true
      )
    } finally {
      ledger.close()
    }
  })

  it('Bug #6a / INV-report: empty-DB startup report rep-2026-11-28 (0/1440) must recompute once historical samples are backfilled', () => {
    const stateDir = makeTempDir('dsh-gate-a3-rep-backfill-')
    const ledger = new ServerLedger(stateDir)

    try {
      const id = ledger.ensureHostIdentity({
        machineId: '3344556677889900aabbccddeeff1122',
        hostname: 'srv-replay-02'
      })

      // 2026-11-28 07:05:00 CST (+08:00) -> UTC 2026-11-27 23:05:00Z
      const startupTs = Math.floor(Date.parse('2026-11-28T07:05:00+08:00') / 1000)

      // Step 1: First startup on an empty ledger generates rep-2026-11-28 with 0 samples
      const emptyReport = generateDueDailyReport(ledger, id.hostId, BASE_PROFILE, startupTs)
      expect(emptyReport).not.toBeNull()
      expect(emptyReport!.id).toBe('rep-2026-11-28')

      // Step 2: Historical ledger-import backfills 1,200 real samples into [2026-11-27 07:00 CST, 2026-11-28 07:00 CST)
      const winStart = emptyReport!.windowStart
      const winEnd = emptyReport!.windowEnd
      ledger.atomic(() => {
        for (let ts = winStart; ts < winEnd; ts += 72) {
          ledger.observe(id.hostId, COLLECTOR_SIGNAL, 'ok', { source: 'imported' }, ts, { openCase: false })
          ledger.observe(id.hostId, 'cpu', 'ok', { load15: 0.4, cores: 4, loadPerCpu: 0.1 }, ts, { openCase: false })
          ledger.observe(id.hostId, 'memory', 'ok', { availPct: 71.5, usedPct: 28.5 }, ts, { openCase: false })
          ledger.observe(
            id.hostId,
            'disk:/',
            'ok',
            { mount: '/', usedPct: 62.0, availBytes: 30 * 1024 ** 3 },
            ts,
            { openCase: false }
          )
        }
      })

      const windowSampleCount = ledger.getWindowSamples(id.hostId, winStart, winEnd).length
      expect(windowSampleCount).toBeGreaterThanOrEqual(1200)

      // Step 3: Next daily report check must detect stale all-zero report and recompute it!
      const refreshedReport = generateDueDailyReport(ledger, id.hostId, BASE_PROFILE, startupTs + 120)
      expect(refreshedReport).not.toBeNull()

      assertReportIntegrity(refreshedReport!, {
        windowSampleCount
      })
    } finally {
      ledger.close()
    }
  })

  it('Bug #6b / INV-report: cutover daily report rep-2026-11-29 must exclude retired legacy Chinese signals from active coverage', () => {
    const winStart = Math.floor(Date.parse('2026-11-28T07:00:00+08:00') / 1000)
    const winEnd = Math.floor(Date.parse('2026-11-29T07:00:00+08:00') / 1000)
    const cutoverTs = winStart + 3 * 3600

    const retiredSignals = [
      '主机容量',
      '内核 OOM',
      '可疑 IP',
      '失败单元',
      '挂载容量 /data',
      '业务探针 app-api',
      '容器 app-api'
    ]
    const activeSignals = [
      COLLECTOR_SIGNAL,
      'cpu',
      'memory',
      'disk:/',
      'disk:/data',
      'oom',
      'security:ssh',
      'systemd-failed'
    ]

    const samples: Array<{
      id: number
      host: string
      signal: string
      ts: number
      state: 'ok'
      value: string
      incident: null
      source: string
    }> = []
    let seq = 1

    // First 3h: legacy v0.3 Chinese signals (retired after cutover)
    for (let ts = winStart; ts < cutoverTs; ts += 180) {
      for (const sig of retiredSignals) {
        samples.push({
          id: seq++,
          host: 'srv-replay-03',
          signal: sig,
          ts,
          state: 'ok',
          value: JSON.stringify({ root_used_pct: 64.0, available_memory_pct: 70.0, load15: 0.4, logical_cpu: 4 }),
          incident: null,
          source: 'legacy-import'
        })
      }
    }

    // Remaining 21h: active v0.4 signals
    for (let ts = cutoverTs; ts < winEnd; ts += 60) {
      for (const sig of activeSignals) {
        const val =
          sig === 'cpu'
            ? { loadPerCpu: 0.12 }
            : sig === 'memory'
              ? { availPct: 73.2 }
              : sig.startsWith('disk:')
                ? { usedPct: 65.0, availBytes: 25 * 1024 ** 3 }
                : { ok: true }
        samples.push({
          id: seq++,
          host: 'srv-replay-03',
          signal: sig,
          ts,
          state: 'ok',
          value: JSON.stringify(val),
          incident: null,
          source: 'local'
        })
      }
    }

    const report = renderDailyReport({
      date: '2026-11-29',
      timezone: 'Asia/Shanghai',
      windowStart: winStart,
      windowEnd: winEnd,
      generatedAt: winEnd + 15,
      sampleIntervalSec: 60,
      samples,
      incidents: []
    })

    assertReportIntegrity(report, {
      windowSampleCount: samples.length,
      activeSignals,
      retiredSignals
    })
  })

  it('Timezone boundaries: Beijing 07:00 rollover and UTC 00:00 crossing compute exact windows', () => {
    // 1 second before Beijing 07:00 -> still belongs to 2026-11-28 report window
    const beforeSeven = Math.floor(Date.parse('2026-11-29T06:59:59+08:00') / 1000)
    const winBefore = computeLatestReportWindow(beforeSeven, 'Asia/Shanghai', 7)
    expect(winBefore.date).toBe('2026-11-28')

    // Exactly Beijing 07:00:00 -> rolls over to 2026-11-29 report window (24h duration)
    const atSeven = Math.floor(Date.parse('2026-11-29T07:00:00+08:00') / 1000)
    const winAt = computeLatestReportWindow(atSeven, 'Asia/Shanghai', 7)
    expect(winAt.date).toBe('2026-11-29')
    expect(winAt.windowEnd - winAt.windowStart).toBe(86400)

    // Exactly UTC 00:00:00 on 2026-11-29 (= Beijing 08:00:00) -> 2026-11-29 report window
    const atUtcMidnight = Math.floor(Date.parse('2026-11-29T00:00:00Z') / 1000)
    const winUtc = computeLatestReportWindow(atUtcMidnight, 'Asia/Shanghai', 7)
    expect(winUtc.date).toBe('2026-11-29')

    // Beijing 01:00 on 2026-11-29 (= UTC 2026-11-28 17:00) -> "昨天" must resolve to 2026-11-28 CST, NOT 2026-11-27
    const bjEarlyMorningMs = Date.parse('2026-11-29T01:00:00+08:00')
    const yesterdayRange = parseBeijingTimeRange({ day: '昨天' }, bjEarlyMorningMs)
    expect(yesterdayRange.startLabel).toBe('2026-11-28 00:00')
    expect(yesterdayRange.endLabel).toBe('2026-11-28 24:00')
    expect(yesterdayRange.toTs - yesterdayRange.fromTs).toBe(86400)
  })
})
