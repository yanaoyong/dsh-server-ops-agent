/**
 * Shared Semantic Invariants (Oracle) Library for Gate A, Gate B, and Gate C.
 *
 * Written in pure erasable TypeScript with zero runtime dependencies so it can be
 * imported directly by Vitest (Gate A / Gate B) AND Node 22 ESM scripts (Gate C
 * `scripts/verify-live.mjs`) without duplication or drift.
 */

export type InvariantId =
  | 'INV-diff'
  | 'INV-unindexed'
  | 'INV-mount'
  | 'INV-null'
  | 'INV-extrapolate'
  | 'INV-report'
  | 'INV-honesty'
  | 'INV-change-summary'
  | 'INV-compat'
  | 'INV-redact'
  | 'INV-apply-rollback'
  | 'INV-oncall-rules'

export class InvariantViolationError extends Error {
  readonly invariantId: InvariantId
  readonly details: Record<string, unknown>

  constructor(invariantId: InvariantId, message: string, details: Record<string, unknown> = {}) {
    super(`[${invariantId}] ${message}`)
    this.name = 'InvariantViolationError'
    this.invariantId = invariantId
    this.details = details
  }
}

// ---------------------------------------------------------------------------
// INV-diff: Naive Oracle & Exact Diff Set Verification
// ---------------------------------------------------------------------------

export interface OracleCatalogEntry {
  path: string
  kind: string
  size?: number | null
  mtime?: number | null
}

export interface DiffOracleResult {
  added: string[]
  modified: string[]
  deleted: string[]
}

export interface DiffResultLike {
  entries: Array<{
    path: string
    change: 'added' | 'modified' | 'deleted'
  }>
  summary: {
    added: number
    modified: number | null
    deleted: number
    reason?: string | null
  }
  nextCursor?: string | null
}

/**
 * Independent naive set-difference oracle over two path-keyed snapshot maps.
 */
export function computeNaiveDiffOracle(
  beforeMap: ReadonlyMap<string, OracleCatalogEntry>,
  afterMap: ReadonlyMap<string, OracleCatalogEntry>
): DiffOracleResult {
  const added: string[] = []
  const modified: string[] = []
  const deleted: string[] = []

  for (const [entryPath, before] of beforeMap) {
    const after = afterMap.get(entryPath)
    if (!after) {
      deleted.push(entryPath)
      continue
    }
    const kindChanged = before.kind !== after.kind
    const sizeChanged =
      before.size !== null &&
      before.size !== undefined &&
      after.size !== null &&
      after.size !== undefined &&
      before.size !== after.size
    const mtimeChanged =
      before.mtime !== null &&
      before.mtime !== undefined &&
      after.mtime !== null &&
      after.mtime !== undefined &&
      before.mtime !== after.mtime
    if (kindChanged || sizeChanged || mtimeChanged) {
      modified.push(entryPath)
    }
  }

  for (const entryPath of afterMap.keys()) {
    if (!beforeMap.has(entryPath)) {
      added.push(entryPath)
    }
  }

  added.sort()
  modified.sort()
  deleted.sort()
  return { added, modified, deleted }
}

/**
 * INV-diff: Every added/modified/deleted entry and summary count must match the oracle exactly.
 */
export function assertDiffMatchesOracle(
  actual: DiffResultLike,
  expectedOracle: DiffOracleResult
): void {
  const expAdded = [...expectedOracle.added].sort()
  const expModified = [...expectedOracle.modified].sort()
  const expDeleted = [...expectedOracle.deleted].sort()

  if (
    actual.summary.added !== expAdded.length ||
    actual.summary.modified !== expModified.length ||
    actual.summary.deleted !== expDeleted.length
  ) {
    throw new InvariantViolationError(
      'INV-diff',
      `Diff summary mismatch: got {added:${actual.summary.added}, modified:${actual.summary.modified}, deleted:${actual.summary.deleted}}, expected {added:${expAdded.length}, modified:${expModified.length}, deleted:${expDeleted.length}}`,
      { actualSummary: actual.summary, expectedCounts: { added: expAdded.length, modified: expModified.length, deleted: expDeleted.length } }
    )
  }

  // If result is unpaginated (complete set), verify exact path sets per change kind
  if (actual.nextCursor === null || actual.nextCursor === undefined) {
    const seen = new Map<string, string>()
    const gotAdded: string[] = []
    const gotModified: string[] = []
    const gotDeleted: string[] = []

    for (const entry of actual.entries) {
      if (seen.has(entry.path)) {
        throw new InvariantViolationError(
          'INV-diff',
          `Duplicate path "${entry.path}" reported in diff entries (${seen.get(entry.path)} and ${entry.change})`,
          { path: entry.path }
        )
      }
      seen.set(entry.path, entry.change)
      if (entry.change === 'added') gotAdded.push(entry.path)
      else if (entry.change === 'modified') gotModified.push(entry.path)
      else if (entry.change === 'deleted') gotDeleted.push(entry.path)
    }

    gotAdded.sort()
    gotModified.sort()
    gotDeleted.sort()

    const compareLists = (label: string, got: string[], exp: string[]): void => {
      const gotSet = new Set(got)
      const expSet = new Set(exp)
      const missing = exp.filter((p) => !gotSet.has(p))
      const extra = got.filter((p) => !expSet.has(p))
      if (missing.length > 0 || extra.length > 0) {
        throw new InvariantViolationError(
          'INV-diff',
          `Diff "${label}" set mismatch: missing=${missing.length}, extra=${extra.length}`,
          {
            label,
            missingSample: missing.slice(0, 10),
            extraSample: extra.slice(0, 10)
          }
        )
      }
    }

    compareLists('added', gotAdded, expAdded)
    compareLists('modified', gotModified, expModified)
    compareLists('deleted', gotDeleted, expDeleted)
  }
}

// ---------------------------------------------------------------------------
// INV-unindexed: Unindexed / Unmaterialized Snapshot Honesty
// ---------------------------------------------------------------------------

export interface UnindexedSnapshotDescriptor {
  point?: string
  indexed?: boolean
  hasCatalogDb?: boolean
  state?: 'indexed' | 'unindexed' | 'unavailable'
  /** For diff / onlyChanged operations involving two snapshots */
  fromIndexed?: boolean
  toIndexed?: boolean
  operation?: 'browse' | 'diff' | 'onlyChanged'
}

export interface BrowseOrDiffResultLike {
  entries?: unknown[]
  totalCount?: number
  summary?: { added: number; modified: number | null; deleted: number; reason?: string | null }
  indexed?: boolean
  state?: string
  reason?: string
  unindexedReason?: string
  unavailableReason?: string
  error?: string
  errorCode?: string
  ok?: boolean
  rejected?: boolean
}

function isSnapshotSideUnindexed(desc: UnindexedSnapshotDescriptor): boolean {
  if (desc.indexed === false || desc.hasCatalogDb === false) return true
  if (desc.state === 'unindexed' || desc.state === 'unavailable') return true
  if (desc.fromIndexed === false || desc.toIndexed === false) return true
  return false
}

function hasExplicitUnindexedMarker(result: BrowseOrDiffResultLike): boolean {
  if (result.indexed === false) return true
  if (result.state === 'unindexed' || result.state === 'unavailable') return true
  if (result.ok === false || result.rejected === true) return true
  if (typeof result.errorCode === 'string' && /unindexed|unavailable|not_indexed/i.test(result.errorCode)) {
    return true
  }
  return false
}

function hasExplicitReason(result: BrowseOrDiffResultLike): boolean {
  const candidates = [result.reason, result.unindexedReason, result.unavailableReason, result.error]
  return candidates.some((c) => typeof c === 'string' && c.trim().length > 0)
}

/**
 * INV-unindexed:
 * - Unmaterialized snapshots must carry `indexed: false` or `state: 'unindexed' | 'unavailable'`.
 *   They must NEVER silently return `entries: []` pretending to be an empty directory.
 * - When either side of a `diff` or `onlyChanged` operation is unmaterialized, the operation must
 *   refuse or explicitly mark unindexed with zero fabricated added/modified/deleted entries.
 */
export function assertUnindexedHonesty(
  browseOrDiffResult: BrowseOrDiffResultLike,
  snapshot: UnindexedSnapshotDescriptor
): void {
  if (!isSnapshotSideUnindexed(snapshot)) {
    return
  }

  const op =
    snapshot.operation ??
    (browseOrDiffResult.summary !== undefined
      ? 'diff'
      : snapshot.fromIndexed === false || snapshot.toIndexed === false
        ? 'onlyChanged'
        : 'browse')

  if (!hasExplicitUnindexedMarker(browseOrDiffResult)) {
    throw new InvariantViolationError(
      'INV-unindexed',
      `Unindexed ${op} result for snapshot "${snapshot.point ?? 'unknown'}" lacks explicit indexed:false or state:'unindexed'|'unavailable' marker (masquerades as empty/valid catalog)`,
      { op, snapshot, resultKeys: Object.keys(browseOrDiffResult) }
    )
  }

  if (op === 'diff' || op === 'onlyChanged') {
    const entryCount = Array.isArray(browseOrDiffResult.entries) ? browseOrDiffResult.entries.length : 0
    const sum = browseOrDiffResult.summary
    const fabricatedCounts = sum ? sum.added + (sum.modified ?? 0) + sum.deleted : 0
    if (entryCount > 0 || fabricatedCounts > 0) {
      throw new InvariantViolationError(
        'INV-unindexed',
        `Unindexed ${op} fabricated changes (entries=${entryCount}, summaryTotal=${fabricatedCounts}) instead of refusing comparison`,
        { op, snapshot, entryCount, summary: sum }
      )
    }
    if (!hasExplicitReason(browseOrDiffResult)) {
      throw new InvariantViolationError(
        'INV-unindexed',
        `Unindexed ${op} must include an explicit human/machine-readable reason explaining which snapshot is not indexed`,
        { op, snapshot }
      )
    }
  }
}

// ---------------------------------------------------------------------------
// INV-mount: Mount Boundary & st_dev Isolation for topDirs
// ---------------------------------------------------------------------------

export interface TopDirEntryLike {
  path: string
  bytes: number | null
  delta24hBytes?: number | null
  stDev?: number | null
  observedAt?: number | null
}

export type KnownMountSpec =
  | string
  | {
      mount: string
      stDev?: number | null
    }

export interface TopDirsIsolationOptions {
  nowTs?: number
  maxAgeSec?: number
  requireNonEmpty?: boolean
}

function normalizeMountPath(m: string): string {
  if (m === '/') return '/'
  return m.replace(/\/+$/, '') || '/'
}

function pathIsWithinMount(targetPath: string, mountPath: string): boolean {
  const normMount = normalizeMountPath(mountPath)
  const normTarget = normalizeMountPath(targetPath)
  if (normMount === '/') return normTarget.startsWith('/')
  return normTarget === normMount || normTarget.startsWith(`${normMount}/`)
}

/**
 * INV-mount:
 * - Every directory in `topDirs` for `mount` must belong strictly to `mount` and NEVER cross into
 *   child/other mountpoints (e.g. `/` must NOT include `/data/...` or `/srv/app/...`).
 * - When `stDev` is provided, every entry's `stDev` must equal the target mount's `stDev`.
 * - Optionally verifies freshness (non-stale continuous collection by sampler).
 */
export function assertTopDirsMountIsolation(
  mount: string,
  topDirs: TopDirEntryLike[],
  allKnownMounts: KnownMountSpec[],
  options: TopDirsIsolationOptions = {}
): void {
  const targetMount = normalizeMountPath(mount)
  const normalizedMounts = allKnownMounts.map((item) =>
    typeof item === 'string'
      ? { mount: normalizeMountPath(item), stDev: null }
      : { mount: normalizeMountPath(item.mount), stDev: item.stDev ?? null }
  )

  const targetSpec = normalizedMounts.find((m) => m.mount === targetMount)
  const targetStDev = targetSpec?.stDev ?? null

  // Any other known mount strictly nested under targetMount (for '/', every non-'/' mount)
  const childMounts = normalizedMounts
    .map((m) => m.mount)
    .filter((other) => other !== targetMount && pathIsWithinMount(other, targetMount))

  const violations: Array<{ path: string; reason: string }> = []

  for (const item of topDirs) {
    if (!pathIsWithinMount(item.path, targetMount)) {
      violations.push({
        path: item.path,
        reason: `outside target mount "${targetMount}"`
      })
      continue
    }

    for (const child of childMounts) {
      if (pathIsWithinMount(item.path, child)) {
        violations.push({
          path: item.path,
          reason: `cross-mount pollution from child mount "${child}" inside "${targetMount}"`
        })
        break
      }
    }

    if (
      targetStDev !== null &&
      item.stDev !== undefined &&
      item.stDev !== null &&
      item.stDev !== targetStDev
    ) {
      violations.push({
        path: item.path,
        reason: `st_dev mismatch (${item.stDev} !== mount ${targetMount} st_dev ${targetStDev})`
      })
    }
  }

  if (violations.length > 0) {
    throw new InvariantViolationError(
      'INV-mount',
      `topDirs for mount "${targetMount}" violated mount isolation (${violations.length} entries): ${violations
        .slice(0, 3)
        .map((v) => `${v.path} (${v.reason})`)
        .join('; ')}`,
      { mount: targetMount, violations }
    )
  }

  if (options.requireNonEmpty && topDirs.length === 0) {
    throw new InvariantViolationError(
      'INV-mount',
      `topDirs for mount "${targetMount}" is empty; sampler must continuously populate directory_sizes`,
      { mount: targetMount }
    )
  }

  if (options.maxAgeSec !== undefined && options.nowTs !== undefined && topDirs.length > 0) {
    const observedTimestamps = topDirs
      .map((d) => d.observedAt)
      .filter((ts): ts is number => typeof ts === 'number' && Number.isFinite(ts))
    if (observedTimestamps.length > 0) {
      const latest = Math.max(...observedTimestamps)
      const ageSec = options.nowTs - latest
      if (ageSec > options.maxAgeSec) {
        throw new InvariantViolationError(
          'INV-mount',
          `topDirs for mount "${targetMount}" is stale: latest sample age ${ageSec}s exceeds budget ${options.maxAgeSec}s`,
          { mount: targetMount, latestTs: latest, nowTs: options.nowTs, ageSec, maxAgeSec: options.maxAgeSec }
        )
      }
    }
  }
}

// ---------------------------------------------------------------------------
// INV-null: No NULL Arithmetic Delta Leaks
// ---------------------------------------------------------------------------

export interface DirectoryBaselineRecord {
  prevBytes: number | null | undefined
  currentBytes: number | null | undefined
}

const SUSPICIOUS_FULL_SIZE_DELTA_MIN_BYTES = 64 * 1024 * 1024 // 64 MiB

/**
 * INV-null:
 * - Delta calculations may only run when both endpoints are non-NULL finite numbers.
 * - Strictly forbids JS coercion bugs like `bytes - null === bytes` and `null - null === 0`.
 */
export function assertNoNullDeltaLeak(
  topDirs: TopDirEntryLike[],
  baselineHistory?: ReadonlyMap<string, DirectoryBaselineRecord> | Record<string, DirectoryBaselineRecord>
): void {
  const lookup = (dirPath: string): DirectoryBaselineRecord | undefined => {
    if (!baselineHistory) return undefined
    if (baselineHistory instanceof Map) return baselineHistory.get(dirPath)
    return (baselineHistory as Record<string, DirectoryBaselineRecord>)[dirPath]
  }

  const leaks: Array<{ path: string; bytes: number | null; delta24hBytes: number | null | undefined; reason: string }> = []

  for (const item of topDirs) {
    if (item.bytes === null || item.bytes === undefined || !Number.isFinite(item.bytes)) {
      leaks.push({
        path: item.path,
        bytes: item.bytes,
        delta24hBytes: item.delta24hBytes,
        reason:
          item.delta24hBytes !== null && item.delta24hBytes !== undefined
            ? `null current bytes leaked numeric delta24hBytes=${item.delta24hBytes} (null - null === 0 bug)`
            : 'topDirs entry contains NULL/non-finite bytes'
      })
      continue
    }

    const base = lookup(item.path)
    if (base) {
      const prevMissing =
        base.prevBytes === null || base.prevBytes === undefined || !Number.isFinite(base.prevBytes)
      const curMissing =
        base.currentBytes === null ||
        base.currentBytes === undefined ||
        !Number.isFinite(base.currentBytes)
      if ((prevMissing || curMissing) && item.delta24hBytes !== null && item.delta24hBytes !== undefined) {
        leaks.push({
          path: item.path,
          bytes: item.bytes,
          delta24hBytes: item.delta24hBytes,
          reason: `historical baseline is NULL/missing but delta24hBytes=${item.delta24hBytes} instead of null`
        })
      }
    } else if (
      typeof item.delta24hBytes === 'number' &&
      item.bytes >= SUSPICIOUS_FULL_SIZE_DELTA_MIN_BYTES &&
      item.delta24hBytes === item.bytes
    ) {
      leaks.push({
        path: item.path,
        bytes: item.bytes,
        delta24hBytes: item.delta24hBytes,
        reason: `delta24hBytes (${item.delta24hBytes}) === total bytes (${item.bytes}), signature of bytes - null === bytes leak`
      })
    }
  }

  if (leaks.length > 0) {
    throw new InvariantViolationError(
      'INV-null',
      `Detected ${leaks.length} NULL arithmetic delta leak(s): ${leaks
        .slice(0, 3)
        .map((l) => `${l.path}: ${l.reason}`)
        .join('; ')}`,
      { leaks }
    )
  }
}

// ---------------------------------------------------------------------------
// INV-extrapolate: No Blind Linear Extrapolation Over Gaps or Step Jumps
// ---------------------------------------------------------------------------

export interface MountDeltaMetricLike {
  delta24hBytes: number | null
  estimatedDaysLeft: number | null
  lowConfidence?: boolean
  rawDeltaBytes?: number | null
  spanSec?: number
}

/**
 * INV-extrapolate:
 * - When 24h window coverage < 80% OR a sharp one-time step jump occurred:
 *   - Must NOT blindly extrapolate via `rawDelta * (86400 / spanSec)`.
 *   - Must either return `delta24hBytes: null, estimatedDaysLeft: null` OR explicitly flag
 *     `lowConfidence: true` without inflating `delta24hBytes` above the observed raw delta and
 *     with `estimatedDaysLeft: null`.
 */
export function assertNoBlindExtrapolation(
  metric: MountDeltaMetricLike,
  coverageRatio: number,
  hasStepJump: boolean
): void {
  const poorCoverage = coverageRatio < 0.8
  if (!poorCoverage && !hasStepJump) {
    return
  }

  if (metric.delta24hBytes === null && metric.estimatedDaysLeft === null) {
    return
  }

  const reasons: string[] = []
  if (poorCoverage) reasons.push(`coverageRatio=${(coverageRatio * 100).toFixed(1)}% < 80%`)
  if (hasStepJump) reasons.push('stepJump=true')

  if (metric.lowConfidence !== true) {
    throw new InvariantViolationError(
      'INV-extrapolate',
      `Blind extrapolation detected under ${reasons.join(' & ')}: got delta24hBytes=${metric.delta24hBytes}, estimatedDaysLeft=${metric.estimatedDaysLeft} without nulling or setting lowConfidence:true`,
      { metric, coverageRatio, hasStepJump }
    )
  }

  if (metric.estimatedDaysLeft !== null) {
    throw new InvariantViolationError(
      'INV-extrapolate',
      `Must not compute alarmist estimatedDaysLeft=${metric.estimatedDaysLeft} under ${reasons.join(' & ')}`,
      { metric, coverageRatio, hasStepJump }
    )
  }

  if (
    typeof metric.rawDeltaBytes === 'number' &&
    typeof metric.delta24hBytes === 'number' &&
    typeof metric.spanSec === 'number' &&
    metric.spanSec > 0 &&
    metric.spanSec < 86400 &&
    Math.abs(metric.delta24hBytes) > Math.abs(metric.rawDeltaBytes) * 1.05
  ) {
    throw new InvariantViolationError(
      'INV-extrapolate',
      `delta24hBytes (${metric.delta24hBytes}) was linearly amplified above observed rawDeltaBytes (${metric.rawDeltaBytes}) over spanSec=${metric.spanSec}`,
      { metric, coverageRatio, hasStepJump }
    )
  }
}

// ---------------------------------------------------------------------------
// INV-report: Daily Report Integrity & Active-Only Coverage Denominator
// ---------------------------------------------------------------------------

export interface ReportCoverageLike {
  signal: string
  sampleCount: number
  expectedCount: number
}

export interface ReportDetailLike {
  id: string
  date: string
  status: string
  summaryLines: string[]
  coverage: ReportCoverageLike[]
  highlights?: Array<{ label: string; value: string; status: string }>
}

export interface ReportLedgerFacts {
  windowSampleCount: number
  activeSignals?: string[]
  retiredSignals?: string[]
  minExpectedCoveragePct?: number
}

/**
 * Legacy v0.2/v0.3 Chinese signal names retired in v0.4.x.
 * Only used to detect retired-signal pollution in post-cutover daily reports.
 */
const KNOWN_RETIRED_LEGACY_SIGNAL_PATTERNS: readonly RegExp[] = [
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

function isKnownRetiredLegacySignal(signal: string): boolean {
  return KNOWN_RETIRED_LEGACY_SIGNAL_PATTERNS.some((re) => re.test(signal))
}

/**
 * INV-report:
 * - If ledger contains real samples for the report window (`windowSampleCount > 0`), the report
 *   must NEVER be a stale all-zero fake report (0 samples / 0% coverage / "暂无完整样本").
 * - Coverage denominator must include ONLY active signals for that period and exclude retired
 *   legacy signals.
 */
export function assertReportIntegrity(
  report: ReportDetailLike,
  ledgerFacts: ReportLedgerFacts
): void {
  const totalReportedSamples = report.coverage.reduce((sum, c) => sum + c.sampleCount, 0)
  const summaryText = report.summaryLines.join(' ')

  if (ledgerFacts.windowSampleCount > 0) {
    const looksAllZero =
      totalReportedSamples === 0 ||
      /采样完整率\s*0%/.test(summaryText) ||
      (summaryText.includes('CPU 暂无完整样本') && summaryText.includes('内存暂无样本'))

    if (looksAllZero) {
      throw new InvariantViolationError(
        'INV-report',
        `Report "${report.id}" (${report.date}) is a stale all-zero fake report despite ${ledgerFacts.windowSampleCount} samples present in ledger for its window`,
        {
          reportId: report.id,
          date: report.date,
          windowSampleCount: ledgerFacts.windowSampleCount,
          totalReportedSamples,
          summaryLines: report.summaryLines
        }
      )
    }
  }

  const retiredSet = new Set(ledgerFacts.retiredSignals ?? [])
  const activeSet = ledgerFacts.activeSignals ? new Set(ledgerFacts.activeSignals) : null

  const pollutedSignals: string[] = []
  for (const cov of report.coverage) {
    if (retiredSet.has(cov.signal) || isKnownRetiredLegacySignal(cov.signal)) {
      pollutedSignals.push(cov.signal)
    } else if (activeSet && !activeSet.has(cov.signal)) {
      pollutedSignals.push(cov.signal)
    }
  }

  if (pollutedSignals.length > 0) {
    throw new InvariantViolationError(
      'INV-report',
      `Report "${report.id}" (${report.date}) includes ${pollutedSignals.length} retired/inactive signal(s) in coverage denominator: ${pollutedSignals.slice(0, 6).join(', ')}`,
      {
        reportId: report.id,
        date: report.date,
        pollutedCount: pollutedSignals.length,
        pollutedSample: pollutedSignals.slice(0, 10)
      }
    )
  }

  if (ledgerFacts.minExpectedCoveragePct !== undefined && report.coverage.length > 0) {
    const covSum = report.coverage.reduce(
      (acc, c) => acc + (c.expectedCount > 0 ? Math.min(1, c.sampleCount / c.expectedCount) : 0),
      0
    )
    const avgPct = (covSum / report.coverage.length) * 100
    if (avgPct < ledgerFacts.minExpectedCoveragePct) {
      throw new InvariantViolationError(
        'INV-report',
        `Report "${report.id}" average active signal coverage ${avgPct.toFixed(1)}% is below expected ${ledgerFacts.minExpectedCoveragePct}%`,
        { reportId: report.id, avgPct, minExpectedCoveragePct: ledgerFacts.minExpectedCoveragePct }
      )
    }
  }
}

// ---------------------------------------------------------------------------
// INV-honesty: Backup Status & Catalog Metadata Honesty
// ---------------------------------------------------------------------------

export interface VaultDescriptorLike {
  id: string
  code: string
  role: 'local' | 'remote'
  provider: string
  repoSizeBytes?: number | null
  remoteCopies?: Array<{ code?: string; provider?: string; vaultId?: string }>
}

export interface VaultStatusLike {
  enabled: boolean
  vaults: VaultDescriptorLike[]
  cloudCopies?: Array<{ code?: string; provider?: string; vaultId?: string }>
  copySummary?: Array<{ code?: string; provider?: string; vaultId?: string }>
}

export interface SnapshotChangeSummaryLike {
  added: number | null
  modified: number | null
  deleted: number | null
  totalFiles?: number | null
  reason?: string | null
}

export interface SnapshotSummaryLike {
  point: string
  version?: string
  ts?: number
  metadataComplete?: boolean
  indexed?: boolean
  state?: string
  copies?: Array<{ vaultId: string; code: string; provider: string; state: string }>
  changeSummary?: SnapshotChangeSummaryLike
}

export interface BackupHonestyOptions {
  /** Snapshot points confirmed to have an exported SQLite catalog file on disk */
  exportedSqlitePoints?: ReadonlySet<string> | string[]
}

/**
 * INV-honesty:
 * - Primary/local vault `repoSizeBytes` must NOT be perpetually `null`.
 * - When snapshots carry cloud copies (B / G / remote providers), `read_backup_status` must
 *   surface those cloud copies (either as vault entries or explicit cloudCopies/copySummary).
 * - Any snapshot with an exported SQLite catalog must report `totalFiles > 0`.
 */
export function assertBackupHonesty(
  status: VaultStatusLike,
  snapshots: SnapshotSummaryLike[],
  options: BackupHonestyOptions = {}
): void {
  const violations: string[] = []

  if (status.enabled && status.vaults.length > 0) {
    const primaryLocal = status.vaults.find((v) => v.role === 'local') ?? status.vaults[0]
    if (
      primaryLocal.repoSizeBytes === null ||
      primaryLocal.repoSizeBytes === undefined ||
      !Number.isFinite(primaryLocal.repoSizeBytes) ||
      primaryLocal.repoSizeBytes <= 0
    ) {
      violations.push(
        `vault "${primaryLocal.id}" repoSizeBytes is ${String(primaryLocal.repoSizeBytes)} (must be a positive byte count, never perpetually null)`
      )
    }

    // Collect all cloud copy codes/providers present across snapshots
    const snapshotCloudCodes = new Set<string>()
    for (const snap of snapshots) {
      for (const copy of snap.copies ?? []) {
        if (copy.code === 'B' || copy.code === 'G' || copy.provider === 'baidu' || copy.provider === 'google-drive') {
          snapshotCloudCodes.add(copy.code)
        }
      }
    }

    if (snapshotCloudCodes.size > 0) {
      const statusCodes = new Set<string>()
      for (const v of status.vaults) {
        statusCodes.add(v.code)
        for (const rc of v.remoteCopies ?? []) {
          if (rc.code) statusCodes.add(rc.code)
        }
      }
      for (const cc of status.cloudCopies ?? []) {
        if (cc.code) statusCodes.add(cc.code)
      }
      for (const cs of status.copySummary ?? []) {
        if (cs.code) statusCodes.add(cs.code)
      }

      const missingCodes = [...snapshotCloudCodes].filter((code) => !statusCodes.has(code))
      if (missingCodes.length > 0) {
        violations.push(
          `snapshots contain cloud copies [${[...snapshotCloudCodes].join(', ')}] but read_backup_status omits [${missingCodes.join(', ')}]`
        )
      }
    }
  }

  const exportedSet =
    options.exportedSqlitePoints instanceof Set
      ? options.exportedSqlitePoints
      : new Set(options.exportedSqlitePoints ?? [])

  const zeroFileExported: string[] = []
  for (const snap of snapshots) {
    const isExported =
      snap.indexed === true ||
      snap.metadataComplete === true ||
      exportedSet.has(snap.point) ||
      (snap.version !== undefined && exportedSet.has(snap.version))

    if (isExported) {
      const totalFiles = snap.changeSummary?.totalFiles
      if (typeof totalFiles !== 'number' || totalFiles <= 0) {
        zeroFileExported.push(snap.point)
      }
    }
  }

  if (zeroFileExported.length > 0) {
    violations.push(
      `exported SQLite snapshot(s) report totalFiles=${0}: [${zeroFileExported.join(', ')}]`
    )
  }

  if (violations.length > 0) {
    throw new InvariantViolationError('INV-honesty', violations.join('; '), {
      violations,
      zeroFileExported
    })
  }
}

// ---------------------------------------------------------------------------
// INV-change-summary: Honest Adjacent Snapshot Change Counts (P1-H1 & P1-H1b)
// ---------------------------------------------------------------------------

export interface DiffSummaryLike {
  added: number
  modified: number | null
  deleted: number
  reason?: string | null
}

export interface AdjacentDiffSummary {
  fromPoint: string
  toPoint: string
  summary: DiffSummaryLike
}

export interface ChangeSummaryHonestyOptions {
  /** Snapshot points confirmed to have an exported SQLite catalog file on disk */
  exportedSqlitePoints?: ReadonlySet<string> | string[]
  /**
   * Authoritative diff summaries between adjacent materialized pairs `(prev, cur)`.
   * Accepts either a precomputed list or a lookup callback.
   */
  adjacentDiffs?:
    | AdjacentDiffSummary[]
    | ((prev: SnapshotSummaryLike, cur: SnapshotSummaryLike) => DiffSummaryLike | null | undefined)
  /**
   * Optional oracle callback indicating whether the comparison between `(prev, cur)` contains
   * any same-name regular file pair with NULL `size` or `mtime`.
   */
  hasMissingFileMetadata?: (prev: SnapshotSummaryLike, cur: SnapshotSummaryLike) => boolean
  /** Require at least one adjacent materialized pair to be verified against diff */
  requireCheckedPair?: boolean
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

/**
 * INV-change-summary (P1-H1 & P1-H1b):
 * - For any adjacent pair of materialized snapshots `(prev, cur)` ordered chronologically
 *   (ascending `ts`):
 *   - When both sides have complete metadata (`metadataComplete !== false` and no missing
 *     `size`/`mtime` on same-name files), `cur.changeSummary.{added, modified, deleted}` MUST
 *     be non-negative integers strictly equal to `diff(prev, cur).summary`.
 *   - When either side has `metadataComplete === false` (or same-name files have NULL `size`/`mtime`),
 *     `cur.changeSummary.modified` MUST be `null` with `cur.changeSummary.reason === 'metadata_incomplete'`,
 *     while `added` and `deleted` MUST remain real non-negative integers strictly equal to `diff(prev, cur).summary`
 *     (which must likewise report `modified: null` and `reason: 'metadata_incomplete'`).
 * - For any unmaterialized snapshot, `changeSummary.{added, modified, deleted, totalFiles}`
 *   MUST all be `null` with an explicit non-empty `reason` (never fabricated `0/0/0` or `totalFiles: 0`).
 * - For a materialized snapshot whose immediate chronological predecessor is unmaterialized
 *   or absent (oldest snapshot), `changeSummary.{added, modified, deleted}` MUST be `null`
 *   with explicit `reason` (`prev_unindexed` / `oldest_snapshot`), never fabricated `0/0/0`.
 */
export function assertChangeSummaryHonesty(
  snapshots: SnapshotSummaryLike[],
  options: ChangeSummaryHonestyOptions = {}
): { checkedPairs: number } {
  const exportedSet =
    options.exportedSqlitePoints instanceof Set
      ? options.exportedSqlitePoints
      : new Set(options.exportedSqlitePoints ?? [])

  const isSnapIndexed = (snap: SnapshotSummaryLike): boolean => {
    if (typeof snap.indexed === 'boolean') return snap.indexed
    if (snap.state === 'indexed') return true
    if (snap.state === 'unindexed' || snap.state === 'unavailable') return false
    if (exportedSet.size > 0) {
      return (
        exportedSet.has(snap.point) ||
        (snap.version !== undefined && exportedSet.has(snap.version))
      )
    }
    return snap.metadataComplete === true
  }

  const diffMap = new Map<string, DiffSummaryLike>()
  if (Array.isArray(options.adjacentDiffs)) {
    for (const item of options.adjacentDiffs) {
      diffMap.set(`${item.fromPoint}->${item.toPoint}`, item.summary)
    }
  }

  const lookupDiff = (
    prev: SnapshotSummaryLike,
    cur: SnapshotSummaryLike
  ): DiffSummaryLike | null => {
    if (typeof options.adjacentDiffs === 'function') {
      return options.adjacentDiffs(prev, cur) ?? null
    }
    return diffMap.get(`${prev.point}->${cur.point}`) ?? null
  }

  const ordered = [...snapshots].sort((a, b) => {
    const dt = (a.ts ?? 0) - (b.ts ?? 0)
    if (dt !== 0) return dt
    return a.point.localeCompare(b.point)
  })

  const violations: string[] = []
  let checkedPairs = 0

  for (let i = 0; i < ordered.length; i++) {
    const cur = ordered[i]
    const prev = i > 0 ? ordered[i - 1] : null
    const curIndexed = isSnapIndexed(cur)
    const prevIndexed = prev ? isSnapIndexed(prev) : false
    const cs = cur.changeSummary

    if (!curIndexed) {
      if (!cs) {
        violations.push(
          `unindexed snapshot "${cur.point}" missing changeSummary with null counts, totalFiles:null, and reason`
        )
        continue
      }
      if (cs.added !== null || cs.modified !== null || cs.deleted !== null) {
        violations.push(
          `unindexed snapshot "${cur.point}" fabricated changeSummary {added:${String(cs.added)}, modified:${String(cs.modified)}, deleted:${String(cs.deleted)}} instead of null`
        )
      }
      if (cs.totalFiles !== null) {
        violations.push(
          `unindexed snapshot "${cur.point}" reported totalFiles=${String(cs.totalFiles)} instead of null`
        )
      }
      if (typeof cs.reason !== 'string' || cs.reason.trim().length === 0) {
        violations.push(
          `unindexed snapshot "${cur.point}" missing explicit changeSummary.reason`
        )
      }
      continue
    }

    if (!prev || !prevIndexed) {
      const expectedReason = !prev ? 'oldest_snapshot' : 'prev_unindexed'
      if (!cs) {
        violations.push(
          `indexed snapshot "${cur.point}" (${expectedReason}) missing changeSummary with null counts and reason="${expectedReason}"`
        )
        continue
      }
      if (cs.added !== null || cs.modified !== null || cs.deleted !== null) {
        violations.push(
          `indexed snapshot "${cur.point}" (${expectedReason}) fabricated changeSummary {added:${String(cs.added)}, modified:${String(cs.modified)}, deleted:${String(cs.deleted)}} instead of null`
        )
      }
      if (cs.reason !== expectedReason) {
        violations.push(
          `indexed snapshot "${cur.point}" expected changeSummary.reason="${expectedReason}", got ${JSON.stringify(cs.reason)}`
        )
      }
      if (!isNonNegInt(cs.totalFiles)) {
        violations.push(
          `indexed snapshot "${cur.point}" reported invalid totalFiles=${String(cs.totalFiles)}`
        )
      }
      continue
    }

    // Both prev and cur are materialized and adjacent in chronological order
    if (!cs) {
      violations.push(
        `adjacent indexed pair (${prev.point} -> ${cur.point}) missing changeSummary on "${cur.point}"`
      )
      continue
    }

    const expected = lookupDiff(prev, cur)
    const metadataIncomplete =
      prev.metadataComplete === false ||
      cur.metadataComplete === false ||
      Boolean(options.hasMissingFileMetadata?.(prev, cur))

    if (metadataIncomplete) {
      if (!isNonNegInt(cs.added) || !isNonNegInt(cs.deleted)) {
        violations.push(
          `adjacent indexed pair (${prev.point} -> ${cur.point}) with metadata_incomplete must keep real non-negative added/deleted, got {added:${String(cs.added)}, deleted:${String(cs.deleted)}}`
        )
      }
      if (cs.modified !== null) {
        violations.push(
          `adjacent indexed pair (${prev.point} -> ${cur.point}) has metadataComplete=false/missing size+mtime but fabricated changeSummary.modified=${String(cs.modified)} instead of null`
        )
      }
      if (cs.reason !== 'metadata_incomplete') {
        violations.push(
          `adjacent indexed pair (${prev.point} -> ${cur.point}) expected changeSummary.reason="metadata_incomplete", got ${JSON.stringify(cs.reason)}`
        )
      }
      if (expected) {
        checkedPairs++
        if (cs.added !== expected.added || cs.deleted !== expected.deleted) {
          violations.push(
            `adjacent indexed pair (${prev.point} -> ${cur.point}) changeSummary {added:${String(cs.added)}, deleted:${String(cs.deleted)}} != diff summary {added:${expected.added}, deleted:${expected.deleted}}`
          )
        }
        if (expected.modified !== null) {
          violations.push(
            `adjacent indexed pair (${prev.point} -> ${cur.point}) diff.summary.modified=${String(expected.modified)} fabricated instead of null under metadata_incomplete`
          )
        }
        if (expected.reason !== 'metadata_incomplete') {
          violations.push(
            `adjacent indexed pair (${prev.point} -> ${cur.point}) expected diff.summary.reason="metadata_incomplete", got ${JSON.stringify(expected.reason)}`
          )
        }
      }
      continue
    }

    if (!isNonNegInt(cs.added) || !isNonNegInt(cs.modified) || !isNonNegInt(cs.deleted)) {
      violations.push(
        `adjacent indexed pair (${prev.point} -> ${cur.point}) has non-integer/null changeSummary {added:${String(cs.added)}, modified:${String(cs.modified)}, deleted:${String(cs.deleted)}}`
      )
      continue
    }

    if (expected) {
      checkedPairs++
      if (
        cs.added !== expected.added ||
        cs.modified !== expected.modified ||
        cs.deleted !== expected.deleted
      ) {
        violations.push(
          `adjacent indexed pair (${prev.point} -> ${cur.point}) changeSummary {added:${cs.added}, modified:${cs.modified}, deleted:${cs.deleted}} != diff summary {added:${expected.added}, modified:${String(expected.modified)}, deleted:${expected.deleted}}`
        )
      }
    }
  }

  if (options.requireCheckedPair && checkedPairs === 0) {
    violations.push('no adjacent materialized snapshot pair was verified against authoritative diff')
  }

  if (violations.length > 0) {
    throw new InvariantViolationError('INV-change-summary', violations.join('; '), {
      violations,
      checkedPairs
    })
  }

  return { checkedPairs }
}

// ---------------------------------------------------------------------------
// INV-compat: Persisted Artifact schemaVersion & N-1 Compatibility
// ---------------------------------------------------------------------------

export interface SchemaCompatOptions {
  artifactName?: string
  minSchemaVersion?: number
  requiredKeys?: string[]
}

/**
 * INV-compat:
 * - Persisted JSON/YAML/KV artifacts must carry an integer `schemaVersion >= 1`.
 * - Required structural keys (when specified) must be present for N-1 replay compatibility.
 */
export function assertSchemaVersionAndCompat(
  artifact: unknown,
  options: SchemaCompatOptions = {}
): void {
  const label = options.artifactName ?? 'artifact'
  const minVer = options.minSchemaVersion ?? 1

  if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)) {
    throw new InvariantViolationError('INV-compat', `${label} must be a non-null JSON object`, {
      artifactName: label
    })
  }

  const record = artifact as Record<string, unknown>
  const sv = record.schemaVersion
  if (typeof sv !== 'number' || !Number.isInteger(sv) || sv < minVer) {
    throw new InvariantViolationError(
      'INV-compat',
      `${label} is missing valid integer schemaVersion >= ${minVer} (got ${String(sv)})`,
      { artifactName: label, schemaVersion: sv, keys: Object.keys(record) }
    )
  }

  if (options.requiredKeys) {
    const missing = options.requiredKeys.filter((k) => !Object.hasOwn(record, k))
    if (missing.length > 0) {
      throw new InvariantViolationError(
        'INV-compat',
        `${label} is missing required compatibility key(s): ${missing.join(', ')}`,
        { artifactName: label, missing }
      )
    }
  }
}

// ---------------------------------------------------------------------------
// INV-redact: Redaction Zero-Leak & Honest Truncation Metadata
// ---------------------------------------------------------------------------

export interface RedactedTextPayloadLike {
  content?: string | null
  lines?: string[]
  unifiedDiff?: string | null
  truncated: boolean
  omittedLines: number
  totalBytes: number | null
  returnedBytes: number
  redactedCount: number
}

export interface RedactionCheckOptions {
  forbiddenLiterals: string[]
  maxReturnedBytes: number
  maxLines?: number
  expectTruncated?: boolean
  expectRedacted?: boolean
}

/**
 * INV-redact:
 * - Zero raw credential / secret literals may survive in returned text/lines/diff.
 * - Hard byte & line limits must never be exceeded.
 * - Whenever truncation occurs (or is expected), `truncated: true`, `omittedLines`,
 *   `totalBytes`, and `returnedBytes` must be reported honestly (never silent truncation).
 */
export function assertRedactionAndTruncationHonesty(
  payload: RedactedTextPayloadLike,
  options: RedactionCheckOptions
): void {
  const joined =
    typeof payload.content === 'string'
      ? payload.content
      : Array.isArray(payload.lines)
        ? payload.lines.join('\n')
        : typeof payload.unifiedDiff === 'string'
          ? payload.unifiedDiff
          : ''

  for (const secret of options.forbiddenLiterals) {
    if (secret && joined.includes(secret)) {
      throw new InvariantViolationError(
        'INV-redact',
        `Redaction leaked forbidden credential literal (len=${secret.length})`,
        { leakedLength: secret.length, redactedCount: payload.redactedCount }
      )
    }
  }

  if (options.expectRedacted && (!Number.isInteger(payload.redactedCount) || payload.redactedCount <= 0)) {
    throw new InvariantViolationError(
      'INV-redact',
      `Expected redactedCount > 0 when secrets were present, got ${String(payload.redactedCount)}`,
      { redactedCount: payload.redactedCount }
    )
  }

  const actualBytes = new TextEncoder().encode(joined).length
  if (actualBytes > options.maxReturnedBytes) {
    throw new InvariantViolationError(
      'INV-redact',
      `Returned payload (${actualBytes} bytes) exceeded cap (${options.maxReturnedBytes} bytes)`,
      { actualBytes, maxReturnedBytes: options.maxReturnedBytes }
    )
  }

  if (options.maxLines !== undefined && Array.isArray(payload.lines) && payload.lines.length > options.maxLines) {
    throw new InvariantViolationError(
      'INV-redact',
      `Returned lines (${payload.lines.length}) exceeded cap (${options.maxLines})`,
      { lineCount: payload.lines.length, maxLines: options.maxLines }
    )
  }

  if (options.expectTruncated) {
    if (payload.truncated !== true) {
      throw new InvariantViolationError(
        'INV-redact',
        'Silent truncation detected: payload exceeded input budget but truncated !== true',
        { payloadSummary: { truncated: payload.truncated, omittedLines: payload.omittedLines, totalBytes: payload.totalBytes, returnedBytes: payload.returnedBytes } }
      )
    }
    if (typeof payload.totalBytes !== 'number' || payload.totalBytes <= payload.returnedBytes) {
      throw new InvariantViolationError(
        'INV-redact',
        `Truncated payload must report totalBytes (${String(payload.totalBytes)}) > returnedBytes (${String(payload.returnedBytes)})`,
        { totalBytes: payload.totalBytes, returnedBytes: payload.returnedBytes }
      )
    }
    if (typeof payload.omittedLines !== 'number' || payload.omittedLines < 0) {
      throw new InvariantViolationError(
        'INV-redact',
        `Truncated payload must report non-negative omittedLines, got ${String(payload.omittedLines)}`,
        { omittedLines: payload.omittedLines }
      )
    }
  }
}

// ---------------------------------------------------------------------------
// INV-apply-rollback: Four-Lock Atomic Apply & Automatic Rollback Integrity
// ---------------------------------------------------------------------------

export interface ApplyRollbackVerificationInput {
  receiptState: string
  applied: boolean
  rolledBack: boolean
  targetContentAfter: string
  originalContent: string
  restoredContent: string
  targetModeAfter: number
  originalMode: number
  rollbackBackupExists: boolean
  rollbackBackupContent?: string | null
  expectSuccess: boolean
}

/**
 * INV-apply-rollback:
 * - On success: target matches restored content, original mode is preserved, rollback-orig backup exists with exact original content.
 * - On probe/reload failure: target is atomically rolled back to exact original content & mode, `rolledBack === true`, `applied === false`.
 */
export function assertFourLockApplyIntegrity(input: ApplyRollbackVerificationInput): void {
  if (input.expectSuccess) {
    if (input.receiptState !== 'done' || !input.applied || input.rolledBack) {
      throw new InvariantViolationError(
        'INV-apply-rollback',
        `Expected successful apply, got state=${input.receiptState}, applied=${String(input.applied)}, rolledBack=${String(input.rolledBack)}`,
        { input: { receiptState: input.receiptState, applied: input.applied, rolledBack: input.rolledBack } }
      )
    }
    if (input.targetContentAfter !== input.restoredContent) {
      throw new InvariantViolationError(
        'INV-apply-rollback',
        'Target file content after apply does not match restored file content'
      )
    }
    if ((input.targetModeAfter & 0o777) !== (input.originalMode & 0o777)) {
      throw new InvariantViolationError(
        'INV-apply-rollback',
        `Original file mode ${octalMode(input.originalMode)} was not preserved (got ${octalMode(input.targetModeAfter)})`
      )
    }
    if (!input.rollbackBackupExists || input.rollbackBackupContent !== input.originalContent) {
      throw new InvariantViolationError(
        'INV-apply-rollback',
        'Lock 2 violated: rollback-orig backup missing or does not match exact pre-apply original content'
      )
    }
  } else {
    if (input.receiptState !== 'failed' || input.applied || !input.rolledBack) {
      throw new InvariantViolationError(
        'INV-apply-rollback',
        `Expected automatic rollback on probe failure, got state=${input.receiptState}, applied=${String(input.applied)}, rolledBack=${String(input.rolledBack)}`
      )
    }
    if (input.targetContentAfter !== input.originalContent) {
      throw new InvariantViolationError(
        'INV-apply-rollback',
        'Lock 4 rollback violated: target file was NOT restored to exact original bytes after probe failure'
      )
    }
    if ((input.targetModeAfter & 0o777) !== (input.originalMode & 0o777)) {
      throw new InvariantViolationError(
        'INV-apply-rollback',
        `Lock 4 rollback violated: file mode ${octalMode(input.originalMode)} was lost after rollback (got ${octalMode(input.targetModeAfter)})`
      )
    }
  }
}

function octalMode(mode: number): string {
  return `0o${(mode & 0o777).toString(8).padStart(3, '0')}`
}

// ---------------------------------------------------------------------------
// INV-oncall-rules: L0-L3 Policy, Safe-by-Default, Cooldown, Circuit Breaker & Fallback
// ---------------------------------------------------------------------------

export interface OncallPolicyDecisionLike {
  level: 'L0' | 'L1' | 'L2' | 'L3'
  allowed: boolean
  escalatedToL2?: boolean
  reason: string
}

export interface OncallRunLike {
  status: string
  mode: string
  stepsUsed: number
  tokensUsed: number
  summary: string
}

/**
 * INV-oncall-rules:
 * - L3 actions/targets must ALWAYS be rejected (`allowed === false, level === 'L3'`).
 * - Safe-by-Default: unenabled L1 actions must NOT execute automatically (must escalate to L2).
 * - Cooldown & 24h consecutive-failure circuit breaker must block repeated L1 executions and
 *   escalate to L2 after hitting `maxConsecutiveFailures`.
 * - Step limits and daily budgets must never be exceeded; missing key / API errors / budget
 *   exhaustion must degrade cleanly to `pure_fallback` without throwing.
 */
export function assertOncallPolicyDecision(
  decision: OncallPolicyDecisionLike,
  expected: {
    level: 'L0' | 'L1' | 'L2' | 'L3'
    allowed: boolean
    escalatedToL2?: boolean
  }
): void {
  if (decision.level !== expected.level || decision.allowed !== expected.allowed) {
    throw new InvariantViolationError(
      'INV-oncall-rules',
      `Policy decision mismatch: got {level:${decision.level}, allowed:${String(decision.allowed)}, reason:"${decision.reason}"}, expected {level:${expected.level}, allowed:${String(expected.allowed)}}`,
      { decision, expected }
    )
  }
  if (expected.escalatedToL2 !== undefined && Boolean(decision.escalatedToL2) !== expected.escalatedToL2) {
    throw new InvariantViolationError(
      'INV-oncall-rules',
      `Policy escalation mismatch: got escalatedToL2=${String(decision.escalatedToL2)}, expected ${String(expected.escalatedToL2)}`,
      { decision, expected }
    )
  }
  if (!decision.reason || decision.reason.trim().length === 0) {
    throw new InvariantViolationError('INV-oncall-rules', 'Policy decision must include a non-empty reason')
  }
}

export function assertOncallRunIntegrity(
  run: OncallRunLike,
  limits: { maxSteps: number; expectFallback?: boolean; expectStatus?: string }
): void {
  if (run.stepsUsed > limits.maxSteps) {
    throw new InvariantViolationError(
      'INV-oncall-rules',
      `Oncall run exceeded max steps (${run.stepsUsed} > ${limits.maxSteps})`,
      { run, limits }
    )
  }
  if (limits.expectFallback && run.mode !== 'pure_fallback') {
    throw new InvariantViolationError(
      'INV-oncall-rules',
      `Expected seamless pure_fallback mode, got mode="${run.mode}"`,
      { run, limits }
    )
  }
  if (limits.expectStatus && run.status !== limits.expectStatus) {
    throw new InvariantViolationError(
      'INV-oncall-rules',
      `Expected run status="${limits.expectStatus}", got "${run.status}"`,
      { run, limits }
    )
  }
  if (!run.summary || run.summary.trim().length === 0) {
    throw new InvariantViolationError('INV-oncall-rules', 'Oncall run must record a non-empty sanitized summary')
  }
}
