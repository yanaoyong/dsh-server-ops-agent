import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statfsSync,
  writeSync
} from 'node:fs'
import path from 'node:path'
import type {
  CachePruneRequest,
  OncallJobOrigin,
  JobKind,
  JobListRequest,
  JobListResponse,
  JobStatus,
  RestoreApplyPreviewRequest,
  RestoreApplyPreviewResponse,
  RestoreApplyRequest,
  RestoreDiffResponse,
  RestorePreviewRequest,
  RestorePreviewResponse,
  RestoreRequest,
  RestoreVerifyRequest,
  RestoreVerifyType,
  ServiceControlRequest,
  SnapshotNowRequest,
  VaultRetryRequest,
  VaultUnlockRequest
} from '../shared/protocol.js'
import {
  validateAbsPath,
  validateCachePruneRequest,
  validateConfirmToken,
  validateContainerName,
  validateJobId,
  validatePointId,
  validateProbeUrl,
  validateRelativePath,
  validateServerId,
  validateSha256Hex,
  validateUnitName,
  validateVerifyType
} from '../shared/protocol.js'
import type { BackupCatalogManager } from './backup/index.js'
import { nowSec, type ServerLedger } from './ledger.js'

export const CONFIRM_TOKEN_TTL_SEC = 15 * 60
export const MIN_RESTORE_FREE_BYTES = 8 * 1024 * 1024 * 1024 // 8 GiB reserve

interface StoredConfirmToken {
  token: string
  vaultId: string
  point: string
  sortedPaths: string[]
  source: string
  requestId: string
  jobId: string
  targetDirectory: string
  createdAt: number
  expiresAt: number
}

interface StoredApplyConfirmToken {
  token: string
  restoreJobId: string
  relPath: string
  targetPath: string
  expectedSha256: string
  verifyType: RestoreVerifyType
  reloadUnit?: string
  probeUrl?: string
  requestId: string
  jobId: string
  createdAt: number
  expiresAt: number
}

export interface QueuedJobPayload extends OncallJobOrigin {
  preset?: CachePruneRequest['preset']
  mode?: CachePruneRequest['mode']
  schemaVersion: 1
  jobId: string
  action:
    | 'restore'
    | 'restore.verify'
    | 'restore.apply'
    | 'snapshot.now'
    | 'vault.retry'
    | 'vault.unlock'
    | 'service.control'
    | 'restore.purge_expired'
    | 'cache.prune'
  kind: JobKind
  createdAt: number
  requestId?: string
  vaultId?: string
  point?: string
  paths?: string[]
  label?: string
  restoreJobId?: string
  relPath?: string
  targetPath?: string
  expectedSha256?: string
  verifyType?: RestoreVerifyType
  reloadUnit?: string
  probeUrl?: string
  targetType?: 'systemd' | 'container'
  target?: string
  operation?: 'restart' | 'reload'
  reason?: string
  retryAfterUnlock?: boolean
  minLockAgeSec?: number
}

export interface JobManagerOptions {
  jobsDir: string
  resultsDir: string
  restoreRoot: string
  ledger: ServerLedger
  backupManager: BackupCatalogManager
  minFreeBytes?: number
  nowFn?: () => number
}

export class JobManager {
  private readonly jobsDir: string
  private readonly resultsDir: string
  private readonly restoreRoot: string
  private readonly ledger: ServerLedger
  private readonly backupManager: BackupCatalogManager
  private readonly minFreeBytes: number
  private readonly nowFn: () => number
  private readonly confirmTokens = new Map<string, StoredConfirmToken>()
  private readonly applyConfirmTokens = new Map<string, StoredApplyConfirmToken>()

  constructor(options: JobManagerOptions) {
    this.jobsDir = options.jobsDir
    this.resultsDir = options.resultsDir
    this.restoreRoot = options.restoreRoot
    this.ledger = options.ledger
    this.backupManager = options.backupManager
    this.minFreeBytes = options.minFreeBytes ?? MIN_RESTORE_FREE_BYTES
    this.nowFn = options.nowFn ?? nowSec

    // Only jobsDir is writable by the unprivileged daemon; resultsDir and restoreRoot
    // live under root-owned /var/lib/server-ops-agent-root and are strictly read-only here.
    mkdirSync(this.jobsDir, { recursive: true, mode: 0o700 })
  }

  private pruneExpiredTokens(now: number): void {
    for (const [key, entry] of this.confirmTokens) {
      if (entry.expiresAt <= now) {
        this.confirmTokens.delete(key)
      }
    }
    for (const [key, entry] of this.applyConfirmTokens) {
      if (entry.expiresAt <= now) {
        this.applyConfirmTokens.delete(key)
      }
    }
  }

  private checkAvailableSpace(): number | null {
    try {
      const target = existsSync(this.restoreRoot) ? this.restoreRoot : path.dirname(this.restoreRoot)
      const stat = statfsSync(target)
      return Number(stat.bavail) * Number(stat.bsize)
    } catch {
      return null
    }
  }

  createRestorePreview(
    req: RestorePreviewRequest,
    requestId?: string
  ): RestorePreviewResponse {
    const now = this.nowFn()
    this.pruneExpiredTokens(now)

    const point = validatePointId(req.point)
    if (!Array.isArray(req.paths) || req.paths.length === 0 || req.paths.length > 200) {
      throw new Error('restore.preview requires 1 to 200 relative paths')
    }

    const normalizedPaths = req.paths.map((p) => validateRelativePath(p, { allowRoot: false }))
    const uniqueSorted = [...new Set(normalizedPaths)].sort()
    if (uniqueSorted.length !== normalizedPaths.length) {
      throw new Error('restore.preview paths must not contain duplicates')
    }
    for (let i = 0; i < uniqueSorted.length; i++) {
      for (let j = i + 1; j < uniqueSorted.length; j++) {
        if (uniqueSorted[j].startsWith(`${uniqueSorted[i]}/`)) {
          throw new Error('restore.preview paths must not contain overlapping parent/child directories')
        }
      }
    }

    const verified = this.backupManager.verifyRestoreTarget({
      point,
      paths: uniqueSorted,
      vaultId: req.vaultId
    })

    const availableSpaceBytes = this.checkAvailableSpace()
    const estimatedBytes = verified.estimatedBytes
    const requiredBytes = this.minFreeBytes + (estimatedBytes ?? 0)
    const spaceCheckPassed =
      availableSpaceBytes === null ? true : availableSpaceBytes >= requiredBytes

    const warnings: string[] = ['文件将仅恢复到全新隔离目录，不会覆盖当前工作区文件。']
    if (!spaceCheckPassed) {
      warnings.push('目标盘可用空间低于安全预留（8 GiB），恢复任务将被 root runner 拦截。')
    }
    if (verified.approximate) {
      warnings.push('当前目录体积为近似估算，最终以恢复时实际占用为准。')
    }

    const token = `rst_${randomBytes(24).toString('base64url')}`
    const jobId = `job-restore-${formatCompactTs(now)}-${randomBytes(4).toString('hex')}`
    const targetDirectory = path.posix.join(this.restoreRoot, jobId, 'files')
    const expiresAt = now + CONFIRM_TOKEN_TTL_SEC

    this.confirmTokens.set(token, {
      token,
      vaultId: verified.vaultId,
      point: verified.point,
      sortedPaths: uniqueSorted,
      source: verified.provider,
      requestId: requestId ?? jobId,
      jobId,
      targetDirectory,
      createdAt: now,
      expiresAt
    })

    return {
      confirmToken: token,
      expiresAt,
      point: verified.point,
      vaultId: verified.vaultId,
      sourceLabel: verified.sourceLabel,
      paths: uniqueSorted,
      directory: targetDirectory,
      overwriteOriginal: false,
      estimatedBytes,
      availableSpaceBytes,
      spaceCheckPassed,
      warnings
    }
  }

  submitRestore(req: RestoreRequest, requestId?: string): JobStatus {
    const now = this.nowFn()
    this.pruneExpiredTokens(now)

    if (requestId) {
      const existingJobId = this.ledger.getIdempotentJobId(requestId, 'restore')
      if (existingJobId) {
        const existing = this.getJobStatus(existingJobId)
        if (existing) return existing
      }
    }

    const token = validateConfirmToken(req.confirmToken)
    const point = validatePointId(req.point)
    const sortedPaths = [...new Set(req.paths.map((p) => validateRelativePath(p, { allowRoot: false })))].sort()

    const stored = this.confirmTokens.get(token)
    if (!stored) {
      throw new Error('Invalid, expired, or already-used confirmToken')
    }
    if (stored.expiresAt <= now) {
      this.confirmTokens.delete(token)
      throw new Error('confirmToken has expired; please run restore.preview again')
    }
    if (stored.point !== point) {
      throw new Error('confirmToken point mismatch')
    }
    if (req.vaultId !== undefined && req.vaultId !== stored.vaultId) {
      throw new Error('confirmToken vaultId mismatch')
    }
    if (
      stored.sortedPaths.length !== sortedPaths.length ||
      stored.sortedPaths.some((p, idx) => p !== sortedPaths[idx])
    ) {
      throw new Error('confirmToken paths mismatch')
    }

    // Consume single-use token before writing job file
    this.confirmTokens.delete(token)

    const jobId = stored.jobId
    const payload: QueuedJobPayload = {
      schemaVersion: 1,
      jobId,
      action: 'restore',
      kind: 'restore',
      createdAt: now,
      ...(requestId ? { requestId } : {}),
      vaultId: stored.vaultId,
      point: stored.point,
      paths: stored.sortedPaths
    }

    this.writeJobAtomically(payload)
    if (requestId) {
      this.ledger.recordIdempotentJobId(requestId, 'restore', jobId, now)
    }
    return this.toQueuedStatus(payload)
  }

  submitSnapshotNow(req: SnapshotNowRequest, requestId?: string): JobStatus {
    const now = this.nowFn()
    if (requestId) {
      const existingJobId = this.ledger.getIdempotentJobId(requestId, 'snapshot.now')
      if (existingJobId) {
        const existing = this.getJobStatus(existingJobId)
        if (existing) return existing
      }
    }

    let vaultId: string | undefined
    if (req.vaultId !== undefined) {
      vaultId = validateServerId(req.vaultId)
      this.backupManager.assertVaultExists(vaultId)
    } else {
      vaultId = this.backupManager.getDefaultCaptureVaultId()
    }

    let label: string | undefined
    if (req.label !== undefined) {
      if (typeof req.label !== 'string' || req.label.length > 64 || /[\x00-\x1f\x7f]/.test(req.label)) {
        throw new Error('Invalid snapshot label')
      }
      label = req.label.trim() || undefined
    }

    const jobId = `job-snap-${formatCompactTs(now)}-${randomBytes(4).toString('hex')}`
    const payload: QueuedJobPayload = {
      schemaVersion: 1,
      jobId,
      action: 'snapshot.now',
      ...(req.origin === 'oncall-l1' ? { origin: req.origin } : {}),
      kind: 'snapshot',
      createdAt: now,
      ...(requestId ? { requestId } : {}),
      ...(vaultId ? { vaultId } : {}),
      ...(label ? { label } : {})
    }

    this.writeJobAtomically(payload)
    if (requestId) {
      this.ledger.recordIdempotentJobId(requestId, 'snapshot.now', jobId, now)
    }
    return this.toQueuedStatus(payload)
  }

  submitVaultRetry(req: VaultRetryRequest, requestId?: string): JobStatus {
    const now = this.nowFn()
    if (requestId) {
      const existingJobId = this.ledger.getIdempotentJobId(requestId, 'vault.retry')
      if (existingJobId) {
        const existing = this.getJobStatus(existingJobId)
        if (existing) return existing
      }
    }

    const vaultId = validateServerId(req.vaultId)
    this.backupManager.assertVaultExists(vaultId)

    const jobId = `job-retry-${formatCompactTs(now)}-${randomBytes(4).toString('hex')}`
    const payload: QueuedJobPayload = {
      schemaVersion: 1,
      jobId,
      action: 'vault.retry',
      kind: 'vault-retry',
      createdAt: now,
      ...(requestId ? { requestId } : {}),
      vaultId
    }

    this.writeJobAtomically(payload)
    if (requestId) {
      this.ledger.recordIdempotentJobId(requestId, 'vault.retry', jobId, now)
    }
    return this.toQueuedStatus(payload)
  }

  submitRestoreVerify(req: RestoreVerifyRequest, requestId?: string): JobStatus {
    const now = this.nowFn()
    const restoreJobId = validateJobId(req.restoreJobId)
    const relPath = validateRelativePath(req.relPath, { allowRoot: false })
    const verifyType: RestoreVerifyType =
      req.verifyType !== undefined ? validateVerifyType(req.verifyType) : 'auto'

    const jobId = `job-verify-${formatCompactTs(now)}-${randomBytes(4).toString('hex')}`
    const payload: QueuedJobPayload = {
      schemaVersion: 1,
      jobId,
      action: 'restore.verify',
      kind: 'verify',
      createdAt: now,
      ...(requestId ? { requestId } : {}),
      restoreJobId,
      relPath,
      verifyType
    }
    this.writeJobAtomically(payload)
    return this.toQueuedStatus(payload)
  }

  createRestoreApplyPreview(
    req: RestoreApplyPreviewRequest,
    diff: RestoreDiffResponse,
    requestId?: string
  ): RestoreApplyPreviewResponse {
    const now = this.nowFn()
    this.pruneExpiredTokens(now)

    const restoreJobId = validateJobId(req.restoreJobId)
    const relPath = validateRelativePath(req.relPath, { allowRoot: false })
    const targetPath = validateAbsPath(req.targetPath, 'targetPath')
    const verifyType: RestoreVerifyType =
      req.verifyType !== undefined ? validateVerifyType(req.verifyType) : 'auto'
    const reloadUnit = req.reloadUnit !== undefined ? validateUnitName(req.reloadUnit) : undefined
    const probeUrl = req.probeUrl !== undefined ? validateProbeUrl(req.probeUrl) : undefined

    if (diff.unavailable || !diff.restoredSha256) {
      throw new Error(diff.reason ?? '隔离区恢复文件不存在或不可读取，无法预览回填')
    }

    const availableSpaceBytes = this.checkAvailableSpace()
    const spaceCheckPassed =
      availableSpaceBytes === null ? true : availableSpaceBytes >= this.minFreeBytes
    const rollbackBackupPath = path.posix.join(this.restoreRoot, restoreJobId, 'rollback-orig', relPath)

    const warnings: string[] = [
      `覆盖前原线上文件将自动备份至 ${rollbackBackupPath}（保留原属主与权限）。`
    ]
    if (reloadUnit) {
      warnings.push(`覆盖后将重载服务 ${reloadUnit}，若重载或健康探针失败将自动秒级回滚。`)
    }
    if (probeUrl) {
      warnings.push(`覆盖后将自动探测 ${probeUrl}，未返回 2xx/3xx 将立即回滚原文件。`)
    }
    if (!spaceCheckPassed) {
      warnings.push('数据卷可用空间低于 8 GiB 安全预留，原子回填将被 root runner 拦截。')
    }
    if (diff.truncated) {
      warnings.push(`差异文本已截断展示（省略 ${diff.omittedLines} 行），执行仍按完整 SHA-256 校验。`)
    }

    const token = `app_${randomBytes(24).toString('base64url')}`
    const jobId = `job-apply-${formatCompactTs(now)}-${randomBytes(4).toString('hex')}`
    const expiresAt = now + CONFIRM_TOKEN_TTL_SEC

    this.applyConfirmTokens.set(token, {
      token,
      restoreJobId,
      relPath,
      targetPath,
      expectedSha256: diff.restoredSha256,
      verifyType,
      ...(reloadUnit ? { reloadUnit } : {}),
      ...(probeUrl ? { probeUrl } : {}),
      requestId: requestId ?? jobId,
      jobId,
      createdAt: now,
      expiresAt
    })

    return {
      confirmToken: token,
      expiresAt,
      restoreJobId,
      relPath,
      targetPath,
      restoredPath: diff.restoredPath,
      rollbackBackupPath,
      restoredSha256: diff.restoredSha256,
      targetSha256: diff.targetSha256,
      targetExists: diff.targetExists,
      identical: diff.identical,
      unifiedDiff: diff.unifiedDiff,
      addedLines: diff.addedLines,
      removedLines: diff.removedLines,
      truncated: diff.truncated,
      omittedLines: diff.omittedLines,
      redactedCount: diff.redactedCount,
      verifyType,
      ...(reloadUnit ? { reloadUnit } : {}),
      ...(probeUrl ? { probeUrl } : {}),
      availableSpaceBytes,
      spaceCheckPassed,
      warnings
    }
  }

  submitRestoreApply(req: RestoreApplyRequest, requestId?: string): JobStatus {
    const now = this.nowFn()
    this.pruneExpiredTokens(now)

    if (requestId) {
      const existingJobId = this.ledger.getIdempotentJobId(requestId, 'restore.apply')
      if (existingJobId) {
        const existing = this.getJobStatus(existingJobId)
        if (existing) return existing
      }
    }

    const token = validateConfirmToken(req.confirmToken)
    const restoreJobId = validateJobId(req.restoreJobId)
    const relPath = validateRelativePath(req.relPath, { allowRoot: false })
    const targetPath = validateAbsPath(req.targetPath, 'targetPath')
    const expectedSha256 = validateSha256Hex(req.expectedSha256)

    const stored = this.applyConfirmTokens.get(token)
    if (!stored) {
      throw new Error('Invalid, expired, or already-used apply confirmToken')
    }
    if (stored.expiresAt <= now) {
      this.applyConfirmTokens.delete(token)
      throw new Error('apply confirmToken has expired; please run restore.apply.preview again')
    }
    if (
      stored.restoreJobId !== restoreJobId ||
      stored.relPath !== relPath ||
      stored.targetPath !== targetPath ||
      stored.expectedSha256 !== expectedSha256
    ) {
      throw new Error('apply confirmToken parameters mismatch')
    }

    // Consume single-use token before writing job file
    this.applyConfirmTokens.delete(token)

    const payload: QueuedJobPayload = {
      schemaVersion: 1,
      jobId: stored.jobId,
      action: 'restore.apply',
      kind: 'restore-apply',
      createdAt: now,
      ...(requestId ? { requestId } : {}),
      restoreJobId: stored.restoreJobId,
      relPath: stored.relPath,
      targetPath: stored.targetPath,
      expectedSha256: stored.expectedSha256,
      verifyType: stored.verifyType,
      ...(stored.reloadUnit ? { reloadUnit: stored.reloadUnit } : {}),
      ...(stored.probeUrl ? { probeUrl: stored.probeUrl } : {})
    }
    this.writeJobAtomically(payload)
    if (requestId) {
      this.ledger.recordIdempotentJobId(requestId, 'restore.apply', stored.jobId, now)
    }
    return this.toQueuedStatus(payload)
  }

  submitServiceControl(req: ServiceControlRequest, requestId?: string): JobStatus {
    const now = this.nowFn()
    if (req.targetType !== 'systemd' && req.targetType !== 'container') {
      throw new Error('Invalid service targetType')
    }
    const target =
      req.targetType === 'systemd'
        ? validateUnitName(req.target)
        : validateContainerName(req.target)
    if (req.operation !== 'restart' && req.operation !== 'reload') {
      throw new Error('Invalid service operation')
    }

    const jobId = `job-svc-${formatCompactTs(now)}-${randomBytes(4).toString('hex')}`
    const payload: QueuedJobPayload = {
      schemaVersion: 1,
      jobId,
      action: 'service.control',
      ...(req.origin === 'oncall-l1' ? { origin: req.origin } : {}),
      kind: 'service-control',
      createdAt: now,
      ...(requestId ? { requestId } : {}),
      targetType: req.targetType,
      target,
      operation: req.operation,
      ...(typeof req.reason === 'string' && req.reason.trim()
        ? { reason: req.reason.trim().slice(0, 160) }
        : {})
    }
    this.writeJobAtomically(payload)
    return this.toQueuedStatus(payload)
  }

  submitVaultUnlock(req: VaultUnlockRequest, requestId?: string): JobStatus {
    const now = this.nowFn()
    const vaultId = validateServerId(req.vaultId)
    this.backupManager.assertVaultExists(vaultId)

    const jobId = `job-unlock-${formatCompactTs(now)}-${randomBytes(4).toString('hex')}`
    const payload: QueuedJobPayload = {
      schemaVersion: 1,
      jobId,
      action: 'vault.unlock',
      ...(req.origin === 'oncall-l1' ? { origin: req.origin } : {}),
      kind: 'vault-unlock',
      createdAt: now,
      ...(requestId ? { requestId } : {}),
      vaultId,
      ...(req.retryAfterUnlock !== undefined ? { retryAfterUnlock: Boolean(req.retryAfterUnlock) } : {}),
      ...(typeof req.minLockAgeSec === 'number' && Number.isFinite(req.minLockAgeSec)
        ? { minLockAgeSec: Math.max(60, Math.trunc(req.minLockAgeSec)) }
        : {})
    }
    this.writeJobAtomically(payload)
    return this.toQueuedStatus(payload)
  }

  submitCachePrune(req: CachePruneRequest, requestId?: string): JobStatus {
    const params = validateCachePruneRequest({ ...req })
    const now = this.nowFn()
    const payload: QueuedJobPayload = {
      schemaVersion: 1,
      jobId: `job-cache-${formatCompactTs(now)}-${randomBytes(4).toString('hex')}`,
      action: 'cache.prune',
      kind: 'cache-prune',
      createdAt: now,
      ...(requestId ? { requestId } : {}),
      ...params
    }
    this.writeJobAtomically(payload)
    return this.toQueuedStatus(payload)
  }

  submitPurgeExpiredRestores(requestId?: string, origin?: OncallJobOrigin['origin']): JobStatus {
    const now = this.nowFn()
    const jobId = `job-purge-${formatCompactTs(now)}-${randomBytes(4).toString('hex')}`
    const payload: QueuedJobPayload = {
      schemaVersion: 1,
      jobId,
      action: 'restore.purge_expired',
      kind: 'purge-restores',
      ...(origin === 'oncall-l1' ? { origin } : {}),
      createdAt: now,
      ...(requestId ? { requestId } : {})
    }
    this.writeJobAtomically(payload)
    return this.toQueuedStatus(payload)
  }

  getJobStatus(jobIdInput: string): JobStatus | null {
    const jobId = validateJobId(jobIdInput)
    const resultPath = path.join(this.resultsDir, `${jobId}.json`)
    if (existsSync(resultPath)) {
      return this.parseJobStatusFile(resultPath, jobId)
    }
    const queuedPath = path.join(this.jobsDir, `${jobId}.json`)
    if (existsSync(queuedPath)) {
      const queued = JSON.parse(readFileSync(queuedPath, 'utf8')) as QueuedJobPayload
      return this.toQueuedStatus(queued)
    }
    return null
  }

  listJobs(req: JobListRequest = {}): JobListResponse {
    const limit = Math.min(100, Math.max(1, req.limit ?? 20))
    const byId = new Map<string, JobStatus>()

    if (existsSync(this.resultsDir)) {
      for (const name of readdirSync(this.resultsDir)) {
        if (!name.endsWith('.json')) continue
        const jobId = name.slice(0, -5)
        try {
          validateJobId(jobId)
          const st = this.parseJobStatusFile(path.join(this.resultsDir, name), jobId)
          if (st) byId.set(jobId, st)
        } catch {
          // ignore invalid files
        }
      }
    }

    if (existsSync(this.jobsDir)) {
      for (const name of readdirSync(this.jobsDir)) {
        if (!name.endsWith('.json')) continue
        const jobId = name.slice(0, -5)
        if (byId.has(jobId)) continue
        try {
          validateJobId(jobId)
          const queued = JSON.parse(readFileSync(path.join(this.jobsDir, name), 'utf8')) as QueuedJobPayload
          byId.set(jobId, this.toQueuedStatus(queued))
        } catch {
          // ignore
        }
      }
    }

    let jobs = [...byId.values()]
    if (req.kind) {
      jobs = jobs.filter((j) => j.kind === req.kind)
    }
    jobs.sort((a, b) => b.createdAt - a.createdAt || b.jobId.localeCompare(a.jobId))
    return { jobs: jobs.slice(0, limit) }
  }

  private writeJobAtomically(payload: QueuedJobPayload): void {
    const body = `${JSON.stringify(payload, null, 2)}\n`
    if (Buffer.byteLength(body, 'utf8') > 65536) {
      throw new Error('Job payload exceeds 64 KiB limit')
    }
    const tmpName = `.tmp-${payload.jobId}-${randomBytes(4).toString('hex')}`
    const tmpPath = path.join(this.jobsDir, tmpName)
    const finalPath = path.join(this.jobsDir, `${payload.jobId}.json`)

    const fd = openSync(tmpPath, 'wx', 0o600)
    try {
      writeSync(fd, body, null, 'utf8')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    chmodSync(tmpPath, 0o600)
    renameSync(tmpPath, finalPath)
    chmodSync(finalPath, 0o600)
  }

  private parseJobStatusFile(filePath: string, fallbackJobId: string): JobStatus | null {
    try {
      const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
      const state = raw.state
      const kind = raw.kind
      return {
        jobId: typeof raw.jobId === 'string' ? raw.jobId : fallbackJobId,
        kind:
          kind === 'restore' ||
          kind === 'restore-apply' ||
          kind === 'snapshot' ||
          kind === 'vault-retry' ||
          kind === 'vault-unlock' ||
          kind === 'service-control' ||
          kind === 'purge-restores' ||
          kind === 'cache-prune' ||
          kind === 'browse' ||
          kind === 'verify'
            ? kind
            : 'restore',
        state:
          state === 'queued' || state === 'running' || state === 'done' || state === 'failed'
            ? state
            : 'failed',
        createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : this.nowFn(),
        startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : null,
        finishedAt: typeof raw.finishedAt === 'number' ? raw.finishedAt : null,
        ...(raw.progress && typeof raw.progress === 'object'
          ? { progress: raw.progress as JobStatus['progress'] }
          : {}),
        ...(raw.result && typeof raw.result === 'object'
          ? { result: raw.result as Record<string, unknown> }
          : {}),
        ...(typeof raw.error === 'string' ? { error: raw.error } : {})
      }
    } catch {
      return null
    }
  }

  private toQueuedStatus(payload: QueuedJobPayload): JobStatus {
    return {
      jobId: payload.jobId,
      kind: payload.kind,
      state: 'queued',
      createdAt: payload.createdAt,
      startedAt: null,
      finishedAt: null,
      progress: {
        phase: 'queued',
        percent: 0,
        message: '任务已入队，等待 root job-runner 执行'
      }
    }
  }
}

function formatCompactTs(tsSec: number): string {
  const d = new Date(tsSec * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
}
