import type { OpsProfile } from '../shared/profile.js'
import type {
  DailyReportSummary,
  HealthState,
  ReportCoverageEntry,
  ReportDetailResponse
} from '../shared/protocol.js'
import {
  COLLECTOR_SIGNAL,
  computeGaps,
  evaluateMountDelta24hPoints,
  nowSec,
  type SampleRow,
  type ServerLedger
} from './ledger.js'

const RETIRED_LEGACY_SIGNAL_PATTERNS: readonly RegExp[] = [
  /^主机容量$/,
  /^内核 OOM$/,
  /^可疑 IP$/,
  /^失败单元$/,
  /^挂载容量 \//,
  /^业务探针 /,
  /^容器 /,
  /^TLS 证书 /,
  /^代理入口 /,
  /^鉴权入口 /,
  /^证书域名清单$/,
  /^fail2ban 既有策略$/
]

export function isRetiredLegacySignal(signal: string): boolean {
  return RETIRED_LEGACY_SIGNAL_PATTERNS.some((re) => re.test(signal))
}

export interface DailyReportWindow {
  date: string
  timezone: string
  windowStart: number
  windowEnd: number
}

export interface DailyReportBackupReceipt {
  point?: string
  status: HealthState
  snapshotsInWindow: number
  lastSnapshotAt: number | null
  detail: string
}

export interface PureReportInput {
  date: string
  timezone: string
  windowStart: number
  windowEnd: number
  generatedAt: number
  sampleIntervalSec: number
  samples: SampleRow[]
  incidents: Array<{
    id: string
    signal: string
    status: HealthState
    openedAt: number
    closedAt: number | null
  }>
  backupReceipt?: DailyReportBackupReceipt
}

interface LocalDateParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

function getLocalDateParts(tsSec: number, timezone: string): LocalDateParts {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  })
  const parts = formatter.formatToParts(new Date(tsSec * 1000))
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0)
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second')
  }
}

function resolveTimezoneTimestamp(
  year: number,
  month: number,
  day: number,
  hour: number,
  timezone: string
): number {
  // Iterative convergence (converges in 2 steps even across DST transitions)
  let guess = Math.floor(Date.UTC(year, month - 1, day, hour, 0, 0) / 1000)
  for (let i = 0; i < 3; i++) {
    const local = getLocalDateParts(guess, timezone)
    const localAsUtc = Math.floor(
      Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second) / 1000
    )
    const targetAsUtc = Math.floor(Date.UTC(year, month - 1, day, hour, 0, 0) / 1000)
    const diff = targetAsUtc - localAsUtc
    if (diff === 0) break
    guess += diff
  }
  return guess
}

function formatYmd(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/**
 * Pure computation of the latest completed 24h daily report window ending at
 * `dailyReportHour:00` in `timezone`.
 */
export function computeLatestReportWindow(
  nowTs: number,
  timezone: string,
  dailyReportHour: number
): DailyReportWindow {
  const local = getLocalDateParts(nowTs, timezone)
  let targetYear = local.year
  let targetMonth = local.month
  let targetDay = local.day

  if (local.hour < dailyReportHour) {
    const prevDate = new Date(Date.UTC(local.year, local.month - 1, local.day - 1))
    targetYear = prevDate.getUTCFullYear()
    targetMonth = prevDate.getUTCMonth() + 1
    targetDay = prevDate.getUTCDate()
  }

  const windowEnd = resolveTimezoneTimestamp(targetYear, targetMonth, targetDay, dailyReportHour, timezone)
  const prevDayDate = new Date(Date.UTC(targetYear, targetMonth - 1, targetDay - 1))
  const windowStart = resolveTimezoneTimestamp(
    prevDayDate.getUTCFullYear(),
    prevDayDate.getUTCMonth() + 1,
    prevDayDate.getUTCDate(),
    dailyReportHour,
    timezone
  )

  return {
    date: formatYmd(targetYear, targetMonth, targetDay),
    timezone,
    windowStart,
    windowEnd
  }
}

function formatGiB(bytes: number): string {
  const gib = bytes / (1024 * 1024 * 1024)
  const sign = gib >= 0 ? '+' : ''
  return `${sign}${gib.toFixed(1)} GiB`
}

/**
 * Pure-function daily report renderer (zero LLM dependency, deterministic).
 */
export function renderDailyReport(input: PureReportInput): ReportDetailResponse {
  const {
    date,
    timezone,
    windowStart,
    windowEnd,
    generatedAt,
    sampleIntervalSec,
    samples,
    incidents,
    backupReceipt
  } = input

  const expectedCount = Math.max(1, Math.floor((windowEnd - windowStart) / Math.max(15, sampleIntervalSec)))
  const maxGapSec = Math.max(sampleIntervalSec * 3, 180)

  const bySignal = new Map<string, SampleRow[]>()
  for (const s of samples) {
    const list = bySignal.get(s.signal)
    if (list) list.push(s)
    else bySignal.set(s.signal, [s])
  }
  if (!bySignal.has(COLLECTOR_SIGNAL)) {
    bySignal.set(COLLECTOR_SIGNAL, [])
  }

  const hasLocalSamples = samples.some((s) => s.source === 'local')
  const midpointTs = windowStart + Math.floor((windowEnd - windowStart) / 2)

  const coverage: ReportCoverageEntry[] = []
  for (const [signal, rows] of [...bySignal.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    // Exclude retired v0.2/v0.3 legacy Chinese signals from active coverage denominator
    if (signal !== COLLECTOR_SIGNAL && isRetiredLegacySignal(signal)) {
      continue
    }
    // During cutover windows, also exclude non-local legacy imported signals that ceased before midpoint
    if (
      signal !== COLLECTOR_SIGNAL &&
      hasLocalSamples &&
      rows.length > 0 &&
      rows.every((r) => r.source !== 'local') &&
      rows[rows.length - 1].ts < midpointTs
    ) {
      continue
    }
    const validTs = rows.filter((r) => r.state !== 'unknown').map((r) => r.ts)
    const last = rows.at(-1)
    coverage.push({
      signal,
      sampleCount: validTs.length,
      expectedCount,
      gaps: computeGaps(validTs, windowStart, windowEnd, maxGapSec),
      lastObservedAt: last ? last.ts : null,
      lastState: last ? last.state : 'unknown'
    })
  }

  // Extract CPU / Memory / Disk stats from samples
  let peakLoadPerCpu: number | null = null
  let minMemAvailPct: number | null = null
  let latestMemAvailPct: number | null = null
  const mountStats = new Map<
    string,
    { latestPct: number; availPoints: Array<{ ts: number; availBytes: number }> }
  >()

  for (const row of samples) {
    if (row.state === 'unknown') continue
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(row.value) as Record<string, unknown>
    } catch {
      continue
    }
    if (row.signal === 'cpu' || row.signal === '主机容量') {
      const lpc =
        typeof parsed.loadPerCpu === 'number'
          ? parsed.loadPerCpu
          : typeof parsed.load15 === 'number' && typeof parsed.logical_cpu === 'number' && parsed.logical_cpu > 0
            ? parsed.load15 / parsed.logical_cpu
            : null
      if (lpc !== null) {
        peakLoadPerCpu = peakLoadPerCpu === null ? lpc : Math.max(peakLoadPerCpu, lpc)
      }
    }
    if (row.signal === 'memory' || row.signal === '主机容量') {
      const mem =
        typeof parsed.availPct === 'number'
          ? parsed.availPct
          : typeof parsed.available_memory_pct === 'number'
            ? parsed.available_memory_pct
            : null
      if (mem !== null) {
        latestMemAvailPct = mem
        minMemAvailPct = minMemAvailPct === null ? mem : Math.min(minMemAvailPct, mem)
      }
    }
    if (row.signal.startsWith('disk:') || row.signal === '主机容量' || row.signal.startsWith('挂载容量 /')) {
      const mount =
        row.signal === '主机容量'
          ? '/'
          : row.signal.startsWith('disk:')
            ? row.signal.slice(5)
            : row.signal.slice('挂载容量 '.length)
      const pct =
        typeof parsed.usedPct === 'number'
          ? parsed.usedPct
          : typeof parsed.root_used_pct === 'number'
            ? parsed.root_used_pct
            : null
      const avail =
        typeof parsed.availBytes === 'number'
          ? parsed.availBytes
          : typeof parsed.available_bytes === 'number'
            ? parsed.available_bytes
            : null
      if (pct !== null) {
        const cur = mountStats.get(mount)
        if (!cur) {
          mountStats.set(mount, {
            latestPct: pct,
            availPoints: avail !== null ? [{ ts: row.ts, availBytes: avail }] : []
          })
        } else {
          cur.latestPct = pct
          if (avail !== null) {
            cur.availPoints.push({ ts: row.ts, availBytes: avail })
          }
        }
      }
    }
  }

  const collectorCov = coverage.find((c) => c.signal === COLLECTOR_SIGNAL)
  const coveragePct = collectorCov
    ? Math.min(100, Math.round((collectorCov.sampleCount / expectedCount) * 100))
    : 0

  const openIncidents = incidents.filter((i) => i.closedAt === null)
  const badIncidents = incidents.filter((i) => i.status === 'bad')

  let overallStatus: HealthState = 'ok'
  if (openIncidents.length > 0 || badIncidents.length > 0 || backupReceipt?.status === 'bad') {
    overallStatus = 'bad'
  } else if (
    incidents.length > 0 ||
    backupReceipt?.status === 'warn' ||
    (collectorCov && collectorCov.gaps.length > 0 && coveragePct < 95)
  ) {
    overallStatus = 'warn'
  } else if (samples.length === 0) {
    overallStatus = 'unknown'
  }

  // Build 3 concise deterministic summary lines
  const cpuText =
    peakLoadPerCpu !== null ? `CPU 15m 峰值 ${peakLoadPerCpu.toFixed(2)}/核` : 'CPU 暂无完整样本'
  const memText =
    latestMemAvailPct !== null
      ? `内存当前可用 ${latestMemAvailPct.toFixed(1)}%（24h 最低 ${(minMemAvailPct ?? latestMemAvailPct).toFixed(1)}%）`
      : '内存暂无样本'
  const line1 = `24h 资源概况：${cpuText}，${memText}，采样完整率 ${coveragePct}%。`

  const mountParts: string[] = []
  for (const [mount, st] of [...mountStats.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(0, 3)) {
    let deltaStr = ''
    const deltaEval = evaluateMountDelta24hPoints(st.availPoints, windowStart, windowEnd, sampleIntervalSec)
    if (deltaEval.delta24hBytes !== null) {
      deltaStr = `（${formatGiB(deltaEval.delta24hBytes)}/24h）${deltaEval.lowConfidence ? '（波动较大）' : ''}`
    }
    mountParts.push(`${mount} ${st.latestPct.toFixed(1)}%${deltaStr}`)
  }
  const line2 =
    mountParts.length > 0
      ? `磁盘容量变化：${mountParts.join('，')}。`
      : '磁盘容量变化：本窗口未采集到挂载点样本。'

  const incSummary =
    openIncidents.length > 0
      ? `当前 ${openIncidents.length} 条未关闭告警`
      : incidents.length > 0
        ? `窗口内 ${incidents.length} 条告警均已恢复`
        : '无告警事件'
  const backupSummary = backupReceipt
    ? backupReceipt.detail
    : '未配置备份回执'
  const line3 = `告警与备份：${incSummary}；${backupSummary}。`

  const highlights: ReportDetailResponse['highlights'] = [
    {
      label: '采样完整率',
      value: `${coveragePct}% (${collectorCov?.sampleCount ?? 0}/${expectedCount})`,
      status: coveragePct >= 95 ? 'ok' : coveragePct >= 70 ? 'warn' : 'bad'
    },
    {
      label: '窗口告警',
      value: openIncidents.length > 0 ? `${openIncidents.length} 条活跃 / 共 ${incidents.length} 条` : `${incidents.length} 条`,
      status: openIncidents.length > 0 ? 'bad' : incidents.length > 0 ? 'warn' : 'ok'
    },
    {
      label: '备份保护',
      value: backupReceipt ? `${backupReceipt.snapshotsInWindow} 次快照` : '未启用',
      status: backupReceipt ? backupReceipt.status : 'unknown'
    }
  ]

  return {
    id: `rep-${date}`,
    date,
    timezone,
    windowStart,
    windowEnd,
    generatedAt,
    status: overallStatus,
    summaryLines: [line1, line2, line3],
    highlights,
    incidents,
    coverage,
    ...(backupReceipt ? { backupReceipt } : {})
  }
}

export function toDailyReportSummary(report: ReportDetailResponse): DailyReportSummary {
  return {
    id: report.id,
    date: report.date,
    generatedAt: report.generatedAt,
    status: report.status,
    backupFollowup: report.backupFollowup,
    summaryLines: report.summaryLines
  }
}

const BACKUP_COPY_COUNT_RE = /(\d+)\/(\d+)\s*个备份副本/

function backupReceiptHasStaleVaultCount(
  existing: DailyReportBackupReceipt | undefined,
  fresh: DailyReportBackupReceipt | undefined
): boolean {
  if (!fresh) return false
  if (!existing) return true
  const prevMatch = existing.detail.match(BACKUP_COPY_COUNT_RE)
  const nextMatch = fresh.detail.match(BACKUP_COPY_COUNT_RE)
  if (prevMatch && nextMatch && prevMatch[2] !== nextMatch[2]) {
    return true
  }
  return false
}

function reportNeedsRecompute(
  report: ReportDetailResponse,
  windowSampleCount: number,
  freshBackupReceipt?: DailyReportBackupReceipt
): boolean {
  const reportedSamples = report.coverage.reduce((sum, c) => sum + c.sampleCount, 0)
  if (reportedSamples === 0 && windowSampleCount > 0) {
    return true
  }
  if (report.coverage.some((c) => isRetiredLegacySignal(c.signal))) {
    return true
  }
  if (backupReceiptHasStaleVaultCount(report.backupReceipt, freshBackupReceipt)) {
    return true
  }
  return false
}

/**
 * Repairs recent persisted daily reports that were either locked as 0-sample empty reports
 * prior to historical backfill, polluted with retired legacy Chinese signal names,
 * or recorded with a stale single-copy backup receipt before cloud copies were linked.
 */
export function repairStaleDailyReports(
  ledger: ServerLedger,
  host: string,
  profile: OpsProfile,
  nowTs = nowSec(),
  buildBackupReceipt?: (windowStart: number, windowEnd: number) => DailyReportBackupReceipt | undefined
): number {
  let repaired = 0
  const recent = ledger.listRecentDailyReports(host, 7)
  for (const existing of recent) {
    const samples = ledger.getWindowSamples(host, existing.windowStart, existing.windowEnd)
    const freshReceipt = buildBackupReceipt?.(existing.windowStart, existing.windowEnd)
    if (!reportNeedsRecompute(existing, samples.length, freshReceipt)) {
      continue
    }
    const incidents = ledger.getWindowIncidents(host, existing.windowStart, existing.windowEnd)
    const updated = renderDailyReport({
      date: existing.date,
      timezone: existing.timezone || profile.timezone,
      windowStart: existing.windowStart,
      windowEnd: existing.windowEnd,
      generatedAt: nowTs,
      sampleIntervalSec: profile.sampleIntervalSec,
      samples,
      incidents,
      backupReceipt: freshReceipt ?? existing.backupReceipt
    })
    ledger.saveDailyReport(host, updated, { overwrite: true })
    repaired++
  }
  return repaired
}

/**
 * Generates and persists the latest due daily report (deduplicated by host + date,
 * but automatically recomputes stale 0-sample reports once samples are backfilled
 * or when multi-copy backup receipts expand from local-only to local+cloud).
 */
export function generateDueDailyReport(
  ledger: ServerLedger,
  host: string,
  profile: OpsProfile,
  nowTs = nowSec(),
  backupReceipt?: DailyReportBackupReceipt
): ReportDetailResponse | null {
  const win = computeLatestReportWindow(nowTs, profile.timezone, profile.dailyReportHour)
  if (nowTs < win.windowEnd) {
    return null
  }
  const existing = ledger.queryReportDetail(host, { date: win.date })
  if (existing) {
    const samples = ledger.getWindowSamples(host, win.windowStart, win.windowEnd)
    if (!reportNeedsRecompute(existing, samples.length, backupReceipt)) {
      return existing
    }
    const incidents = ledger.getWindowIncidents(host, win.windowStart, win.windowEnd)
    const refreshed = renderDailyReport({
      date: win.date,
      timezone: win.timezone,
      windowStart: win.windowStart,
      windowEnd: win.windowEnd,
      generatedAt: nowTs,
      sampleIntervalSec: profile.sampleIntervalSec,
      samples,
      incidents,
      backupReceipt: backupReceipt ?? existing.backupReceipt
    })
    ledger.saveDailyReport(host, refreshed, { overwrite: true })
    return refreshed
  }
  const samples = ledger.getWindowSamples(host, win.windowStart, win.windowEnd)
  const incidents = ledger.getWindowIncidents(host, win.windowStart, win.windowEnd)
  const report = renderDailyReport({
    date: win.date,
    timezone: win.timezone,
    windowStart: win.windowStart,
    windowEnd: win.windowEnd,
    generatedAt: nowTs,
    sampleIntervalSec: profile.sampleIntervalSec,
    samples,
    incidents,
    backupReceipt
  })
  ledger.saveDailyReport(host, report)
  return report
}
