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
  JobKind,
  JobListRequest,
  JobListResponse,
  JobStatus,
  RestorePreviewRequest,
  RestorePreviewResponse,
  RestoreRequest,
  SnapshotNowRequest,
  VaultRetryRequest
} from '../shared/protocol.js'
import {
  validateConfirmToken,
  validateJobId,
  validatePointId,
  validateRelativePath,
  validateServerId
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

export interface QueuedJobPayload {
  schemaVersion: 1
  jobId: string
  action: 'restore' | 'snapshot.now' | 'vault.retry'
  kind: JobKind
  createdAt: number
  requestId?: string
  vaultId?: string
  point?: string
  paths?: string[]
  label?: string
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
          kind === 'restore' || kind === 'snapshot' || kind === 'vault-retry' || kind === 'browse' || kind === 'verify'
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
