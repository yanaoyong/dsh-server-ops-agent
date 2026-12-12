import { useEffect, useMemo, useState } from 'react'
import type {
  BrowseEntry,
  BrowseResponse,
  Capability,
  DiffResponse,
  JobStatus,
  RestoreApplyPreviewResponse,
  RestorePreviewResponse,
  RestoreVerifyType,
  SnapshotListResponse,
  SnapshotSummary,
  VaultDescriptor,
  VaultStatusResponse
} from '../../shared/protocol.js'
import { DEFAULT_BROWSE_LIMIT } from '../../shared/protocol.js'
import { invalidateBridgeQuery, useApi, useBridgeQuery, useDebouncedValue } from '../hooks.js'
import {
  formatBeijingDate,
  formatBeijingDateTime,
  formatBeijingFull,
  formatBeijingTime,
  formatBytes,
  healthLabel,
  relativeParentPath
} from '../format.js'

export interface TimeMachineInitialData {
  vaultStatus?: VaultStatusResponse
  snapshotList?: SnapshotListResponse
  browse?: BrowseResponse
  diff?: DiffResponse
  jobs?: JobStatus[]
  restorePreview?: RestorePreviewResponse
}

export interface TimeMachineTabProps {
  serverId: string
  capabilities: Capability[]
  initialData?: TimeMachineInitialData
  initialQuery?: string
  initialOnlyChanged?: boolean
  onOpenAgent: (topic?: string) => void
}

const PROVIDER_LABELS: Record<string, string> = {
  local: '本地',
  baidu: '百度网盘',
  'google-drive': 'Google Drive',
  s3: '对象存储',
  rclone: '远端存储'
}

function groupSnapshotsByBeijingDate(snapshots: SnapshotSummary[]): Array<{ date: string; items: SnapshotSummary[] }> {
  const map = new Map<string, SnapshotSummary[]>()
  for (const snap of snapshots) {
    const date = formatBeijingDate(snap.ts)
    const list = map.get(date)
    if (list) list.push(snap)
    else map.set(date, [snap])
  }
  return [...map.entries()].map(([date, items]) => ({ date, items }))
}

function changeLabel(change?: string): string {
  switch (change) {
    case 'added':
      return '新增'
    case 'modified':
      return '变更'
    case 'deleted':
      return '已删除'
    default:
      return ''
  }
}

export function formatChangeSummaryReason(reason?: string | null): string {
  switch (reason) {
    case 'unindexed':
      return '该快照尚未建立本地目录索引，暂无法计算变更数量'
    case 'prev_unindexed':
      return '前一个相邻快照未建立索引，暂无法计算相对变更数量'
    case 'oldest_snapshot':
      return '当前为最早快照，无更早基线可对比'
    case 'metadata_incomplete':
      return '此仓库缺少文件大小与修改时间元数据，无法识别修改数量，仅统计新增和删除'
    default:
      return '变更数量暂未计算'
  }
}

export function formatUnindexedNotice(options: {
  isDiff: boolean
  errorCode?: string
  reason?: string
}): string {
  const { isDiff, errorCode, reason } = options
  if (isDiff || errorCode === 'COMPARE_SNAPSHOT_UNINDEXED') {
    return '当前快照或上一相邻快照尚未在本地建立目录索引，暂无法直接对比差异。'
  }
  if (
    errorCode === 'SNAPSHOT_UNINDEXED' ||
    !reason ||
    /not indexed on disk|materialize/i.test(reason)
  ) {
    return '该历史快照尚未在本地建立目录索引，暂无法直接浏览文件列表。请切换至已索引快照，或在服务器端按需建立该快照索引后再查看。'
  }
  return reason
}

export function TimeMachineTab({
  serverId,
  capabilities,
  initialData,
  initialQuery = '',
  initialOnlyChanged = false,
  onOpenAgent
}: TimeMachineTabProps) {
  const api = useApi()
  const hasBackupCap = capabilities.includes('backup')

  const [selectedVaultId, setSelectedVaultId] = useState<string>('')
  const [onlyVerifiedOffsite, setOnlyVerifiedOffsite] = useState(false)
  const [selectedPoint, setSelectedPoint] = useState<string>(() => initialData?.browse?.point ?? initialData?.snapshotList?.snapshots[0]?.point ?? '')
  const [currentPath, setCurrentPath] = useState<string>(() => initialData?.browse?.path ?? '')
  const [searchText, setSearchText] = useState(initialQuery)
  const debouncedQuery = useDebouncedValue(searchText.trim(), 300)
  const [onlyChanged, setOnlyChanged] = useState(initialOnlyChanged)
  const [cursor, setCursor] = useState<string | undefined>(undefined)

  const [selectedPaths, setSelectedPaths] = useState<string[]>([])
  const [restoreSourceVault, setRestoreSourceVault] = useState<string>('')
  const [previewModal, setPreviewModal] = useState<RestorePreviewResponse | null>(null)
  const [applyModalJob, setApplyModalJob] = useState<JobStatus | null>(null)
  const [applyRelPath, setApplyRelPath] = useState<string>('')
  const [applyTargetPath, setApplyTargetPath] = useState<string>('')
  const [applyVerifyType, setApplyVerifyType] = useState<RestoreVerifyType>('auto')
  const [applyReloadUnit, setApplyReloadUnit] = useState<string>('')
  const [applyProbeUrl, setApplyProbeUrl] = useState<string>('')
  const [applyPreview, setApplyPreview] = useState<RestoreApplyPreviewResponse | null>(null)
  const [applyBusy, setApplyBusy] = useState(false)
  const [applyError, setApplyError] = useState<string | null>(null)
  const [emergencyOpen, setEmergencyOpen] = useState(false)

  const [activeJob, setActiveJob] = useState<JobStatus | null>(
    () => initialData?.jobs?.find((j) => j.state === 'running' || j.state === 'queued') ?? null
  )
  const [actionBusy, setActionBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [copiedPath, setCopiedPath] = useState(false)

  const vaultQuery = useBridgeQuery<VaultStatusResponse>(
    hasBackupCap ? `vault:${serverId}` : null,
    () => api.getVaultStatus(serverId),
    { enabled: hasBackupCap, initialData: initialData?.vaultStatus, staleTimeMs: 30_000 }
  )

  const snapQuery = useBridgeQuery<SnapshotListResponse>(
    hasBackupCap ? `snapshots:${serverId}:${selectedVaultId || 'all'}` : null,
    () => api.getSnapshotList({ vaultId: selectedVaultId || undefined, limit: 60 }, serverId),
    { enabled: hasBackupCap, initialData: initialData?.snapshotList, staleTimeMs: 30_000 }
  )

  const jobsQuery = useBridgeQuery<{ jobs: JobStatus[] }>(
    hasBackupCap ? `jobs:${serverId}` : null,
    () => api.getJobList({ limit: 20 }, serverId),
    {
      enabled: hasBackupCap,
      initialData: initialData?.jobs ? { jobs: initialData.jobs } : undefined,
      staleTimeMs: 10_000
    }
  )

  const snapshots = snapQuery.data?.snapshots ?? []
  const filteredSnapshots = useMemo(() => {
    if (!onlyVerifiedOffsite) return snapshots
    return snapshots.filter((s) =>
      s.copies.some((c) => c.provider !== 'local' && c.state === 'ok' && Boolean(c.verifiedAt))
    )
  }, [snapshots, onlyVerifiedOffsite])

  const effectivePoint =
    selectedPoint && filteredSnapshots.some((s) => s.point === selectedPoint)
      ? selectedPoint
      : filteredSnapshots[0]?.point ?? ''

  const currentSnapIndex = filteredSnapshots.findIndex((s) => s.point === effectivePoint)
  const currentSnap = currentSnapIndex >= 0 ? filteredSnapshots[currentSnapIndex] : undefined
  const previousSnap =
    currentSnapIndex >= 0 && currentSnapIndex + 1 < filteredSnapshots.length
      ? filteredSnapshots[currentSnapIndex + 1]
      : undefined
  const previousPoint = previousSnap?.point
  const isSnapUnindexed = (snap?: SnapshotSummary): boolean =>
    Boolean(snap && (snap.indexed === false || snap.state === 'unindexed' || snap.state === 'unavailable'))
  const isCurrentSnapUnindexed = isSnapUnindexed(currentSnap)
  const isPreviousSnapUnindexed = isSnapUnindexed(previousSnap)
  const canDiffPrevious = Boolean(previousPoint) && !isCurrentSnapUnindexed && !isPreviousSnapUnindexed

  const browseKey =
    hasBackupCap && effectivePoint
      ? `browse:${serverId}:${effectivePoint}:${currentPath}:${debouncedQuery}:${onlyChanged ? '1' : '0'}:${cursor ?? ''}:${selectedVaultId}`
      : null

  const browseQuery = useBridgeQuery<BrowseResponse>(
    browseKey,
    () =>
      api.browseSnapshots(
        {
          point: effectivePoint,
          path: currentPath,
          query: debouncedQuery || undefined,
          onlyChanged,
          compareToPoint: onlyChanged ? previousPoint : undefined,
          cursor,
          limit: DEFAULT_BROWSE_LIMIT,
          vaultId: selectedVaultId || undefined
        },
        serverId
      ),
    {
      enabled: Boolean(browseKey),
      initialData:
        initialData?.browse &&
        initialData.browse.point === effectivePoint &&
        initialData.browse.path === currentPath &&
        debouncedQuery === initialQuery.trim() &&
        !onlyChanged &&
        !cursor
          ? initialData.browse
          : undefined,
      staleTimeMs: 20_000
    }
  )

  const diffQuery = useBridgeQuery<DiffResponse>(
    hasBackupCap && onlyChanged && canDiffPrevious && effectivePoint && previousPoint
      ? `diff:${serverId}:${previousPoint}:${effectivePoint}:${currentPath}:${debouncedQuery}`
      : null,
    () =>
      api.diffSnapshots(
        {
          fromPoint: previousPoint,
          toPoint: effectivePoint,
          pathPrefix: currentPath || undefined,
          query: debouncedQuery || undefined,
          limit: DEFAULT_BROWSE_LIMIT
        },
        serverId
      ),
    {
      enabled: Boolean(hasBackupCap && onlyChanged && canDiffPrevious && effectivePoint && previousPoint),
      initialData: initialData?.diff,
      staleTimeMs: 20_000
    }
  )

  // Poll active job status until done/failed
  useEffect(() => {
    if (!activeJob || activeJob.state === 'done' || activeJob.state === 'failed') return
    let live = true
    const timer = setInterval(async () => {
      try {
        const next = await api.getJobStatus(activeJob.jobId, serverId)
        if (!live) return
        setActiveJob(next)
        if (next.state === 'done' || next.state === 'failed') {
          invalidateBridgeQuery(`jobs:${serverId}`)
          invalidateBridgeQuery(`vault:${serverId}`)
          invalidateBridgeQuery(`snapshots:${serverId}`)
          void jobsQuery.refetch()
          void vaultQuery.refetch()
          void snapQuery.refetch()
        }
      } catch {
        // Keep polling gracefully on transient error
      }
    }, 1800)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [activeJob, api, serverId, jobsQuery, vaultQuery, snapQuery])

  const allJobs = useMemo(() => {
    const list = [...(jobsQuery.data?.jobs ?? [])]
    if (activeJob && !list.some((j) => j.jobId === activeJob.jobId)) {
      list.unshift(activeJob)
    }
    return list
  }, [jobsQuery.data?.jobs, activeJob])

  const hasUrgentJobs = allJobs.some((j) => j.state === 'running' || j.state === 'queued' || j.state === 'failed')
  const [jobsDrawerOpen, setJobsDrawerOpen] = useState<boolean>(hasUrgentJobs)

  useEffect(() => {
    if (hasUrgentJobs) setJobsDrawerOpen(true)
  }, [hasUrgentJobs])

  // Empty state when backup capability is absent or disabled
  if (!hasBackupCap || (vaultQuery.data && !vaultQuery.data.enabled)) {
    return (
      <section className="ops-empty-card">
        <div className="ops-empty-icon" aria-hidden="true">⏱</div>
        <h2>该主机尚未启用时间机器备份</h2>
        <p className="ops-muted">
          启用通用 <code className="ops-mono">restic</code> 加密备份后，即可按时间点浏览目录历史、比对跨天文件变更，并一键安全恢复到隔离目录（绝不覆盖原工作区）。
        </p>
        <div className="ops-empty-actions">
          <button
            type="button"
            className="ops-btn ops-btn-info"
            onClick={() => onOpenAgent('setup-restic-backup')}
          >
            由运维 Agent 引导配置 restic 备份
          </button>
        </div>
      </section>
    )
  }

  const vaults = vaultQuery.data?.vaults ?? []
  const emergency = vaultQuery.data?.emergencyRecovery
  const groupedSnapshots = groupSnapshotsByBeijingDate(filteredSnapshots)

  // Merge deleted entries from diff when onlyChanged is active
  const displayEntries: BrowseEntry[] = useMemo(() => {
    if (onlyChanged && diffQuery.data) {
      return diffQuery.data.entries.map((d) => ({
        name: d.name,
        path: d.path,
        kind: d.kind,
        size: d.afterSize ?? d.beforeSize,
        mtime: d.afterMtime ?? d.beforeMtime,
        change: d.change
      }))
    }
    return browseQuery.data?.entries ?? []
  }, [onlyChanged, diffQuery.data, browseQuery.data?.entries])

  const isBrowseUnindexed =
    isCurrentSnapUnindexed ||
    browseQuery.data?.indexed === false ||
    browseQuery.data?.state === 'unindexed' ||
    browseQuery.data?.state === 'unavailable'
  const isDiffUnindexed =
    onlyChanged &&
    (!canDiffPrevious ||
      diffQuery.data?.indexed === false ||
      diffQuery.data?.state === 'unindexed' ||
      diffQuery.data?.state === 'unavailable')
  const unindexedReason = formatUnindexedNotice({
    isDiff: Boolean(isDiffUnindexed),
    errorCode: isDiffUnindexed ? diffQuery.data?.errorCode : browseQuery.data?.errorCode,
    reason: isDiffUnindexed ? diffQuery.data?.reason : browseQuery.data?.reason
  })

  const isDiffMetadataIncomplete =
    currentSnap?.metadataComplete === false ||
    diffQuery.data?.metadataComplete === false ||
    diffQuery.data?.summary.modified === null ||
    diffQuery.data?.summary.reason === 'metadata_incomplete'
  const metadataComplete = onlyChanged
    ? !isDiffMetadataIncomplete
    : currentSnap?.metadataComplete !== false && (browseQuery.data?.metadataComplete ?? true)
  const isApproximate = browseQuery.data?.approximate ?? false

  const breadcrumbs = currentPath ? currentPath.split('/') : []

  function togglePathSelection(path: string) {
    setSelectedPaths((prev) =>
      prev.includes(path) ? prev.filter((p) => p !== path) : [...prev, path]
    )
  }

  async function handleSnapshotNow() {
    setActionBusy(true)
    setActionError(null)
    try {
      const job = await api.triggerSnapshotNow(
        { vaultId: selectedVaultId || vaults.find((v) => v.canCaptureNow)?.id },
        serverId
      )
      setActiveJob(job)
      setJobsDrawerOpen(true)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '触发即时快照失败')
    } finally {
      setActionBusy(false)
    }
  }

  async function handleRetryVault(vault: VaultDescriptor) {
    setActionBusy(true)
    setActionError(null)
    try {
      const job = await api.retryVault({ vaultId: vault.id }, serverId)
      setActiveJob(job)
      setJobsDrawerOpen(true)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : `重试 ${vault.label} 失败`)
    } finally {
      setActionBusy(false)
    }
  }

  async function handlePreviewRestore() {
    if (!effectivePoint || selectedPaths.length === 0) return
    setActionBusy(true)
    setActionError(null)
    try {
      const preview = await api.previewRestore(
        {
          point: effectivePoint,
          paths: selectedPaths,
          vaultId: restoreSourceVault || selectedVaultId || vaults[0]?.id
        },
        serverId
      )
      setPreviewModal(preview)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '生成恢复预览失败')
    } finally {
      setActionBusy(false)
    }
  }

  async function handleConfirmRestore() {
    if (!previewModal) return
    setActionBusy(true)
    setActionError(null)
    try {
      const job = await api.executeRestore(
        {
          confirmToken: previewModal.confirmToken,
          point: previewModal.point,
          paths: previewModal.paths,
          vaultId: previewModal.vaultId
        },
        serverId
      )
      setPreviewModal(null)
      setSelectedPaths([])
      setActiveJob(job)
      setJobsDrawerOpen(true)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '提交恢复任务失败')
    } finally {
      setActionBusy(false)
    }
  }

  function openApplyModal(job: JobStatus) {
    const rawPaths = Array.isArray(job.result?.paths)
      ? (job.result?.paths as unknown[]).filter((p): p is string => typeof p === 'string')
      : []
    const defaultRel = rawPaths[0] ?? ''
    setApplyModalJob(job)
    setApplyRelPath(defaultRel)
    setApplyTargetPath(defaultRel ? `/${defaultRel}` : '')
    setApplyVerifyType('auto')
    setApplyReloadUnit('')
    setApplyProbeUrl('')
    setApplyPreview(null)
    setApplyError(null)
  }

  async function handlePreviewApply() {
    if (!applyModalJob || !applyRelPath.trim() || !applyTargetPath.trim()) {
      setApplyError('请填写隔离区相对路径与目标线上绝对路径。')
      return
    }
    const boundJobId = applyModalJob.jobId
    setApplyBusy(true)
    setApplyError(null)
    setApplyPreview(null)
    try {
      const preview = await api.previewRestoreApply(
        {
          restoreJobId: boundJobId,
          relPath: applyRelPath.trim(),
          targetPath: applyTargetPath.trim(),
          verifyType: applyVerifyType,
          ...(applyReloadUnit.trim() ? { reloadUnit: applyReloadUnit.trim() } : {}),
          ...(applyProbeUrl.trim() ? { probeUrl: applyProbeUrl.trim() } : {})
        },
        serverId
      )
      setApplyPreview((prev) => (preview.restoreJobId === boundJobId ? preview : prev))
    } catch (err) {
      setApplyError(err instanceof Error ? err.message : '生成四重锁差异预览失败')
    } finally {
      setApplyBusy(false)
    }
  }

  async function handleConfirmApply() {
    if (!applyModalJob || !applyPreview || applyPreview.restoreJobId !== applyModalJob.jobId) return
    setApplyBusy(true)
    setApplyError(null)
    try {
      const job = await api.executeRestoreApply(
        {
          confirmToken: applyPreview.confirmToken,
          restoreJobId: applyPreview.restoreJobId,
          relPath: applyPreview.relPath,
          targetPath: applyPreview.targetPath,
          expectedSha256: applyPreview.restoredSha256,
          verifyType: applyPreview.verifyType,
          ...(applyPreview.reloadUnit ? { reloadUnit: applyPreview.reloadUnit } : {}),
          ...(applyPreview.probeUrl ? { probeUrl: applyPreview.probeUrl } : {})
        },
        serverId
      )
      setApplyModalJob(null)
      setApplyPreview(null)
      setActiveJob(job)
      setJobsDrawerOpen(true)
    } catch (err) {
      setApplyError(err instanceof Error ? err.message : '提交四重锁原子回填失败')
    } finally {
      setApplyBusy(false)
    }
  }

  async function copyRestoredDir(dir: string) {
    try {
      await navigator.clipboard.writeText(dir)
      setCopiedPath(true)
      setTimeout(() => setCopiedPath(false), 2000)
    } catch {
      setActionError('复制失败，请手动选中路径复制。')
    }
  }

  const restoredDirectory =
    activeJob?.state === 'done' && typeof activeJob.result?.directory === 'string'
      ? activeJob.result.directory
      : null

  return (
    <div className="ops-tab-stack">
      {/* Top Vault Status Bar */}
      <section className="ops-card ops-vault-bar">
        <div className="ops-vault-bar-top">
          <div className="ops-vault-pills" role="group" aria-label="备份仓库状态">
            <button
              type="button"
              className={`ops-vault-chip ${selectedVaultId === '' ? 'is-selected' : ''}`}
              onClick={() => {
                setSelectedVaultId('')
                setCursor(undefined)
                setSelectedPaths([])
              }}
            >
              全部存储端 ({vaults.length})
            </button>
            {vaults.map((v) => {
              const hasRepoSize =
                typeof v.repoSizeBytes === 'number' &&
                Number.isFinite(v.repoSizeBytes) &&
                v.repoSizeBytes >= 0
              const formattedRepoSize = hasRepoSize ? formatBytes(v.repoSizeBytes) : null
              return (
                <div
                  key={v.id}
                  className={`ops-vault-chip is-${v.status} ${selectedVaultId === v.id ? 'is-selected' : ''}`}
                >
                  <button
                    type="button"
                    className="ops-vault-chip-main"
                    onClick={() => {
                      setSelectedVaultId(v.id === selectedVaultId ? '' : v.id)
                      setCursor(undefined)
                      setSelectedPaths([])
                    }}
                    title={
                      v.lastError ??
                      `${PROVIDER_LABELS[v.provider] ?? v.provider} · ${v.snapshotCount} 个快照${formattedRepoSize ? ` · 仓库大小 ${formattedRepoSize}` : ''}`
                    }
                  >
                    <span className={`ops-dot is-${v.status}`} />
                    <strong>[{v.code}] {v.label}</strong>
                    {formattedRepoSize && (
                      <span className="ops-vault-size ops-tabular" title={`仓库大小 ${formattedRepoSize}`}>
                        {formattedRepoSize}
                      </span>
                    )}
                    <span className="ops-caption">
                      {v.phase && <span>{v.phase} · </span>}
                      {v.lastSuccessAt ? (v.phase ? '上次验证 ' : '') + formatBeijingDateTime(v.lastSuccessAt) : healthLabel(v.status)}
                    </span>
                  </button>
                  {v.canRetry && v.status !== 'ok' && (
                    <button
                      type="button"
                      className="ops-btn ops-btn-secondary ops-btn-xs"
                      disabled={actionBusy}
                      onClick={() => void handleRetryVault(v)}
                    >
                      重试
                    </button>
                  )}
                </div>
              )
            })}
          </div>

          <div className="ops-vault-actions">
            <button
              type="button"
              className="ops-btn ops-btn-primary ops-btn-sm"
              disabled={actionBusy}
              onClick={() => void handleSnapshotNow()}
            >
              立即创建快照
            </button>
            <button
              type="button"
              className="ops-btn ops-btn-secondary ops-btn-sm"
              onClick={() => setEmergencyOpen(true)}
            >
              应急恢复指引
            </button>
          </div>
        </div>

        {/* Display any vault warning inline */}
        {vaults.some((v) => v.lastError) && (
          <div className="ops-vault-warnings">
            {vaults
              .filter((v) => v.lastError)
              .map((v) => (
                <div key={v.id} className="ops-caption is-text-warn">
                  [{v.code}] {v.label}：{v.lastError}
                </div>
              ))}
          </div>
        )}

        {/* Active Job Progress Strip */}
        {activeJob && (
          <div className={`ops-job-progress is-${activeJob.state}`}>
            <div className="ops-job-progress-head">
              <strong>
                {activeJob.kind === 'restore'
                  ? '恢复任务'
                  : activeJob.kind === 'restore-apply'
                    ? '四重锁原子回填'
                    : activeJob.kind === 'snapshot'
                      ? '即时快照'
                      : '备份重试'}{' '}
                · {activeJob.state === 'done' ? '已完成' : activeJob.state === 'failed' ? '失败' : '执行中'}
              </strong>
              <span className="ops-caption ops-mono">{activeJob.jobId}</span>
            </div>
            {activeJob.progress?.message && <div className="ops-caption">{activeJob.progress.message}</div>}
            {activeJob.error && <div className="ops-caption is-text-bad">{activeJob.error}</div>}
            {activeJob.kind === 'restore-apply' && activeJob.result?.rolledBack === true && (
              <div className="ops-caption is-text-warn">
                验收失败已自动秒级回滚原文件（留底：{String(activeJob.result?.rollbackPath ?? 'rollback-orig/')}）
              </div>
            )}
            {activeJob.progress?.percent !== undefined && activeJob.state !== 'done' && (
              <div className="ops-meter-track">
                <div
                  className="ops-meter-fill is-ok"
                  style={{ width: `${Math.min(100, Math.max(0, activeJob.progress.percent))}%` }}
                />
              </div>
            )}
            {restoredDirectory && activeJob.kind === 'restore' && (
              <div className="ops-restored-receipt">
                <span className="ops-mono">{restoredDirectory}</span>
                <button
                  type="button"
                  className="ops-btn ops-btn-secondary ops-btn-xs"
                  onClick={() => void copyRestoredDir(restoredDirectory)}
                >
                  {copiedPath ? '已复制路径' : '复制路径'}
                </button>
                <button
                  type="button"
                  className="ops-btn ops-btn-primary ops-btn-xs"
                  onClick={() => openApplyModal(activeJob)}
                >
                  对比并四重锁回填
                </button>
                <button
                  type="button"
                  className="ops-btn ops-btn-info ops-btn-xs"
                  onClick={() => onOpenAgent(`apply-restore:${activeJob.jobId}`)}
                >
                  ✨ 去工作区对比并安全回填
                </button>
              </div>
            )}
          </div>
        )}

        {actionError && (
          <div className="ops-inline-alert is-bad" role="alert">
            {actionError}
          </div>
        )}
      </section>

      {/* Dual-Pane Time Machine Browser */}
      <section className="ops-tm-grid">
        {/* Left Pane: Beijing Date-Grouped Snapshot Timeline */}
        <aside className="ops-card ops-tm-timeline" aria-label="快照时间轴">
          <div className="ops-tm-pane-head">
            <h3>快照时间轴</h3>
            <div className="ops-segmented" role="group" aria-label="快照筛选">
              <button
                type="button"
                className={`ops-seg-btn ${!onlyVerifiedOffsite ? 'is-active' : ''}`}
                aria-pressed={!onlyVerifiedOffsite}
                onClick={() => setOnlyVerifiedOffsite(false)}
              >
                全部
              </button>
              <button
                type="button"
                className={`ops-seg-btn ${onlyVerifiedOffsite ? 'is-active' : ''}`}
                aria-pressed={onlyVerifiedOffsite}
                onClick={() => setOnlyVerifiedOffsite(true)}
              >
                仅异地已验真
              </button>
            </div>
          </div>

          <div className="ops-timeline-scroll">
            {snapQuery.error ? (
              <div className="ops-empty-inline is-text-bad">
                加载快照列表失败：{snapQuery.error}
              </div>
            ) : groupedSnapshots.length === 0 ? (
              <div className="ops-empty-inline">当前筛选条件下暂无快照</div>
            ) : (
              groupedSnapshots.map((group) => (
                <div key={group.date} className="ops-timeline-group">
                  <div className="ops-timeline-date">{group.date}（北京时间）</div>
                  <div className="ops-timeline-items">
                    {group.items.map((snap) => {
                      const active = snap.point === effectivePoint
                      const snapUnindexed = isSnapUnindexed(snap)
                      return (
                        <button
                          key={snap.point}
                          type="button"
                          className={`ops-snap-item ${active ? 'is-active' : ''} ${snapUnindexed ? 'is-unindexed' : ''}`}
                          onClick={() => {
                            // Preserve currentPath when switching snapshot points
                            setSelectedPoint(snap.point)
                            setCursor(undefined)
                            setSelectedPaths([])
                            if (snapUnindexed) setOnlyChanged(false)
                          }}
                        >
                          <div className="ops-snap-top">
                            <strong className="ops-tabular">{formatBeijingTime(snap.ts)}</strong>
                            <div className="ops-snap-copies">
                              {snapUnindexed && (
                                <span className="ops-pill is-idle" title="该快照尚未物化目录索引">
                                  未索引
                                </span>
                              )}
                              {snap.copies.map((c) => (
                                <span
                                  key={c.vaultId}
                                  className={`ops-copy-badge is-${c.state}`}
                                  title={`${PROVIDER_LABELS[c.provider] ?? c.provider}：${c.state}`}
                                >
                                  {c.code}
                                </span>
                              ))}
                            </div>
                          </div>
                          {snap.changeSummary && (
                            <div className="ops-snap-changes ops-tabular">
                              {typeof snap.changeSummary.added === 'number' &&
                              typeof snap.changeSummary.deleted === 'number' ? (
                                <>
                                  <span className="is-chg-added">+{snap.changeSummary.added}</span>
                                  {typeof snap.changeSummary.modified === 'number' ? (
                                    <span className="is-chg-modified">~{snap.changeSummary.modified}</span>
                                  ) : (
                                    <span
                                      className="is-chg-modified"
                                      title={formatChangeSummaryReason(
                                        snap.changeSummary.reason ?? 'metadata_incomplete'
                                      )}
                                    >
                                      ~—
                                    </span>
                                  )}
                                  <span className="is-chg-deleted">-{snap.changeSummary.deleted}</span>
                                </>
                              ) : (
                                <span
                                  className="ops-caption"
                                  title={formatChangeSummaryReason(snap.changeSummary.reason)}
                                >
                                  — 未计算
                                </span>
                              )}
                            </div>
                          )}
                        </button>
                      )
                    })}
                  </div>
                </div>
              ))
            )}
          </div>
        </aside>

        {/* Right Pane: Structured File Browser */}
        <div className="ops-card ops-tm-browser">
          {/* Breadcrumbs + Search + Toggle + Agent CTA */}
          <div className="ops-tm-toolbar">
            <nav className="ops-breadcrumbs" aria-label="当前目录路径">
              <button
                type="button"
                className={`ops-crumb ${currentPath === '' ? 'is-current' : ''}`}
                onClick={() => {
                  setCurrentPath('')
                  setCursor(undefined)
                }}
              >
                根目录
              </button>
              {breadcrumbs.map((seg, idx) => {
                const segPath = breadcrumbs.slice(0, idx + 1).join('/')
                const isLast = idx === breadcrumbs.length - 1
                return (
                  <span key={segPath} className="ops-crumb-wrap">
                    <span className="ops-crumb-sep">/</span>
                    <button
                      type="button"
                      className={`ops-crumb ${isLast ? 'is-current' : ''}`}
                      onClick={() => {
                        setCurrentPath(segPath)
                        setCursor(undefined)
                      }}
                    >
                      {seg}
                    </button>
                  </span>
                )
              })}
            </nav>

            <div className="ops-tm-controls">
              <input
                type="search"
                className="ops-search-input"
                value={searchText}
                onChange={(e) => {
                  setSearchText(e.target.value)
                  setCursor(undefined)
                }}
                placeholder="按文件名筛选（300ms 防抖）…"
                aria-label="按文件名筛选"
              />
              <label
                className="ops-toggle-label"
                title={canDiffPrevious ? undefined : '当前或上一快照未物化目录索引，无法直接对比'}
              >
                <input
                  type="checkbox"
                  checked={onlyChanged && canDiffPrevious}
                  disabled={!canDiffPrevious}
                  onChange={(e) => {
                    setOnlyChanged(e.target.checked)
                    setCursor(undefined)
                  }}
                />
                <span>仅看较上一快照变化</span>
              </label>
              <button
                type="button"
                className="ops-btn ops-btn-info ops-btn-sm"
                onClick={() => onOpenAgent(`find-deleted:${currentPath}`)}
              >
                ✨ 让 Agent 跨天找误删
              </button>
            </div>
          </div>

          {/* Metadata Notice */}
          {(!metadataComplete || isApproximate) && (
            <div className="ops-tm-meta-note" role="status">
              {onlyChanged && !metadataComplete
                ? '此仓库无法识别修改，只显示新增和删除'
                : !metadataComplete
                  ? '部分历史快照索引未包含完整文件大小与修改时间，已以「—」优雅占位。'
                  : '当前列表来自增量索引目录，大小与修改时间为近似值。'}
            </div>
          )}

          {/* Quick-Jump Changed Children Strip (surfaces subtree additions/deletions immediately) */}
          {!onlyChanged &&
            !debouncedQuery &&
            !isBrowseUnindexed &&
            (browseQuery.data?.changedChildren?.length ?? 0) > 0 && (
              <div className="ops-tm-changes-bar" role="region" aria-label="本层较上一快照变动速览">
                <span className="ops-tm-changes-label">本层变动速览</span>
                <div className="ops-tm-changes-chips">
                  {browseQuery.data!.changedChildren!.map((item) => {
                    const sc = item.subtreeChanges
                    const isDel = item.change === 'deleted'
                    const isDir = item.kind === 'dir' && !isDel
                    const content = (
                      <>
                        <span aria-hidden="true">{item.kind === 'dir' ? '📁' : '📄'}</span>
                        <span className="ops-tm-change-chip-name">{item.name}</span>
                        {item.change && item.change !== 'unchanged' && (
                          <span className={`ops-change-pill is-${item.change}`}>
                            {changeLabel(item.change)}
                          </span>
                        )}
                        {sc && sc.added > 0 && (
                          <span className="ops-delta-num is-chg-added ops-tabular">+{sc.added}</span>
                        )}
                        {sc && typeof sc.modified === 'number' && sc.modified > 0 && (
                          <span className="ops-delta-num is-chg-modified ops-tabular">~{sc.modified}</span>
                        )}
                        {sc && sc.deleted > 0 && (
                          <span className="ops-delta-num is-chg-deleted ops-tabular">-{sc.deleted}</span>
                        )}
                      </>
                    )
                    return isDir ? (
                      <button
                        key={item.path}
                        type="button"
                        className="ops-tm-change-chip is-clickable"
                        title={`点击进入 ${item.path}`}
                        onClick={() => {
                          setCurrentPath(item.path)
                          setCursor(undefined)
                          setSelectedPaths([])
                        }}
                      >
                        {content}
                      </button>
                    ) : (
                      <span
                        key={item.path}
                        className={`ops-tm-change-chip ${isDel ? 'is-deleted' : ''}`}
                        title={item.path}
                      >
                        {content}
                      </span>
                    )
                  })}
                </div>
              </div>
            )}

          {/* Structured CSS Grid File Table (Zero naked <ul><li>) */}
          <div className="ops-file-table" role="table" aria-label="快照文件列表">
            <div className="ops-file-row is-header" role="row">
              <span className="ops-file-col-check" role="columnheader" aria-label="选择" />
              <span className="ops-file-col-name" role="columnheader">名称</span>
              <span className="ops-file-col-change" role="columnheader">变化</span>
              <span className="ops-file-col-size" role="columnheader">大小</span>
              <span className="ops-file-col-mtime" role="columnheader">修改时间</span>
            </div>

            {browseQuery.loading ? (
              <div className="ops-empty-inline">正在读取快照目录…</div>
            ) : isBrowseUnindexed || isDiffUnindexed ? (
              <div className="ops-empty-inline" role="status">
                <strong>未索引快照</strong>：{unindexedReason}
              </div>
            ) : displayEntries.length === 0 ? (
              <div className="ops-empty-inline">
                {onlyChanged
                  ? !metadataComplete
                    ? '较上一快照无新增或删除文件（此仓库无法识别修改）'
                    : '较上一快照无新增、变更或删除文件'
                  : '该目录下暂无匹配文件'}
              </div>
            ) : (
              displayEntries.map((entry) => {
                const checked = selectedPaths.includes(entry.path)
                const isDeleted = entry.change === 'deleted'
                const sc = entry.subtreeChanges
                const hasSubtreeChanges = Boolean(
                  sc && (sc.added > 0 || (typeof sc.modified === 'number' && sc.modified > 0) || sc.deleted > 0)
                )
                const hasDirectChange = Boolean(entry.change && entry.change !== 'unchanged')
                const hasAnyChange = hasDirectChange || hasSubtreeChanges
                const parentPath =
                  Boolean(debouncedQuery || searchText.trim() || onlyChanged)
                    ? relativeParentPath(entry.path, currentPath)
                    : null
                return (
                  <div
                    key={entry.path}
                    role="row"
                    className={`ops-file-row ${checked ? 'is-checked' : ''} ${isDeleted ? 'is-deleted' : ''} ${!isDeleted && hasAnyChange ? 'is-has-changes' : ''}`}
                  >
                    <span className="ops-file-col-check" role="cell">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={isDeleted && onlyChanged}
                        aria-label={`选择 ${entry.name}`}
                        onChange={() => togglePathSelection(entry.path)}
                      />
                    </span>
                    <span className="ops-file-col-name" role="cell">
                      <span className="ops-file-icon" aria-hidden="true">
                        {entry.kind === 'dir' ? '📁' : entry.kind === 'symlink' ? '🔗' : '📄'}
                      </span>
                      <span className="ops-file-name-wrap">
                        {entry.kind === 'dir' && !isDeleted ? (
                          <button
                            type="button"
                            className="ops-file-dir-btn ops-truncate"
                            title={entry.path}
                            onClick={() => {
                              setCurrentPath(entry.path)
                              setCursor(undefined)
                              setSelectedPaths([])
                            }}
                          >
                            {entry.name}
                          </button>
                        ) : (
                          <span className="ops-file-name-text ops-truncate" title={entry.path}>
                            {entry.name}
                          </span>
                        )}
                        {parentPath && (
                          <span className="ops-file-subpath ops-mono ops-truncate" title={entry.path}>
                            {parentPath}
                          </span>
                        )}
                      </span>
                    </span>
                    <span className="ops-file-col-change ops-tabular" role="cell">
                      {hasAnyChange ? (
                        <span className="ops-change-group">
                          {hasDirectChange && (
                            <span className={`ops-change-pill is-${entry.change}`}>
                              {changeLabel(entry.change)}
                            </span>
                          )}
                          {hasSubtreeChanges && sc && (
                            <>
                              {sc.added > 0 && (
                                <span
                                  className="ops-change-pill is-added"
                                  title={`该目录内较上一快照新增 ${sc.added} 项`}
                                >
                                  +{sc.added}
                                </span>
                              )}
                              {typeof sc.modified === 'number' && sc.modified > 0 && (
                                <span
                                  className="ops-change-pill is-modified"
                                  title={`该目录内较上一快照变更 ${sc.modified} 项`}
                                >
                                  ~{sc.modified}
                                </span>
                              )}
                              {sc.deleted > 0 && (
                                <span
                                  className="ops-change-pill is-deleted"
                                  title={`该目录内较上一快照删除 ${sc.deleted} 项`}
                                >
                                  -{sc.deleted}
                                </span>
                              )}
                            </>
                          )}
                        </span>
                      ) : (
                        <span className="ops-caption">—</span>
                      )}
                    </span>
                    <span
                      className="ops-file-col-size ops-tabular"
                      role="cell"
                      title={metadataComplete ? undefined : '索引元数据未完整'}
                    >
                      {entry.kind === 'dir'
                        ? '—'
                        : metadataComplete && entry.size !== undefined
                          ? formatBytes(entry.size)
                          : '—'}
                    </span>
                    <span
                      className="ops-file-col-mtime ops-tabular"
                      role="cell"
                      title={metadataComplete ? undefined : '索引元数据未完整'}
                    >
                      {metadataComplete && entry.mtime ? formatBeijingDateTime(entry.mtime) : '—'}
                    </span>
                  </div>
                )
              })
            )}
          </div>

          {/* Pagination Footer */}
          {browseQuery.data && (browseQuery.data.nextCursor || browseQuery.data.totalCount !== undefined) && (
            <div className="ops-table-footer">
              <span className="ops-caption ops-tabular">
                当前显示 {displayEntries.length} 项
                {browseQuery.data.totalCount !== undefined ? ` / 共 ${browseQuery.data.totalCount} 项` : ''}
                （每页上限 {DEFAULT_BROWSE_LIMIT} 条）
              </span>
              {browseQuery.data.nextCursor && (
                <button
                  type="button"
                  className="ops-btn ops-btn-secondary ops-btn-xs"
                  onClick={() => setCursor(browseQuery.data?.nextCursor ?? undefined)}
                >
                  加载下一页
                </button>
              )}
            </div>
          )}

          {/* Floating Safe Restore Bar */}
          {selectedPaths.length > 0 && (
            <div className="ops-restore-bar" role="region" aria-label="安全恢复操作条">
              <div className="ops-restore-bar-left">
                <strong>已勾选 {selectedPaths.length} 项</strong>
                <select
                  aria-label="选择恢复来源"
                  value={restoreSourceVault}
                  onChange={(e) => setRestoreSourceVault(e.target.value)}
                >
                  <option value="">自动优先（本地优先）</option>
                  {vaults.map((v) => (
                    <option key={v.id} value={v.id}>
                      [{v.code}] {v.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="ops-restore-bar-right">
                <button
                  type="button"
                  className="ops-btn ops-btn-ghost ops-btn-sm"
                  onClick={() => setSelectedPaths([])}
                >
                  取消选择
                </button>
                <button
                  type="button"
                  className="ops-btn ops-btn-primary ops-btn-sm"
                  disabled={actionBusy || isBrowseUnindexed}
                  onClick={() => void handlePreviewRestore()}
                >
                  确认恢复到新目录
                </button>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Bottom Collapsible Restore & Job History Drawer */}
      <section className="ops-card ops-jobs-drawer">
        <button
          type="button"
          className="ops-jobs-toggle"
          aria-expanded={jobsDrawerOpen}
          onClick={() => setJobsDrawerOpen((v) => !v)}
        >
          <span>
            <strong>恢复与备份任务记录</strong>
            <span className="ops-caption ops-sep">
              共 {allJobs.length} 条{hasUrgentJobs ? ' · 有进行中或异常任务' : ''}
            </span>
          </span>
          <span className="ops-caption">{jobsDrawerOpen ? '收起 ▲' : '展开 ▾'}</span>
        </button>

        {jobsDrawerOpen && (
          <div className="ops-jobs-list">
            {allJobs.length === 0 ? (
              <div className="ops-caption">暂无近期备份或恢复任务记录。</div>
            ) : (
              allJobs.map((job) => (
                <div key={job.jobId} className="ops-job-row">
                  <div className="ops-job-row-main">
                    <span
                      className={`ops-dot is-${job.state === 'done' ? 'ok' : job.state === 'failed' ? 'bad' : 'warn'}`}
                    />
                    <span className="ops-mono">{job.jobId}</span>
                    <span className="ops-pill is-idle">{job.kind}</span>
                    {job.progress?.message && <span className="ops-caption">{job.progress.message}</span>}
                    {job.error && <span className="ops-caption is-text-bad">{job.error}</span>}
                  </div>
                  <div className="ops-job-row-right ops-tabular">
                    {job.kind === 'restore' && job.state === 'done' && (
                      <button
                        type="button"
                        className="ops-btn ops-btn-secondary ops-btn-xs"
                        onClick={() => openApplyModal(job)}
                      >
                        四重锁回填
                      </button>
                    )}
                    <span className="ops-caption">{formatBeijingFull(job.createdAt)}</span>
                    <span
                      className={`ops-pill is-${job.state === 'done' ? 'ok' : job.state === 'failed' ? 'bad' : 'warn'}`}
                    >
                      {job.state === 'running' && job.progress?.percent !== undefined
                        ? `${job.progress.percent}%`
                        : job.state}
                    </span>
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </section>

      {/* Restore Secondary Confirmation Modal */}
      {previewModal && (
        <div className="ops-modal-backdrop" role="presentation" onClick={() => setPreviewModal(null)}>
          <div
            className="ops-modal"
            role="dialog"
            aria-modal="true"
            aria-label="确认安全恢复到隔离目录"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="ops-modal-head">
              <h3>确认恢复到全新隔离目录</h3>
              <button type="button" className="ops-icon-btn" onClick={() => setPreviewModal(null)}>
                ✕
              </button>
            </div>
            <div className="ops-modal-body">
              <div className="ops-inline-alert is-ok">
                安全承诺：仅恢复到全新隔离目录，绝不覆盖当前工作区中的任何原文件。
              </div>
              <dl className="ops-preview-dl">
                <dt>恢复来源</dt>
                <dd>{previewModal.sourceLabel}</dd>
                <dt>隔离目标目录</dt>
                <dd className="ops-mono">{previewModal.directory}</dd>
                <dt>空间预检</dt>
                <dd className="ops-tabular">
                  {previewModal.spaceCheckPassed ? '通过' : '空间不足'}
                  {previewModal.availableSpaceBytes !== null && `（剩余 ${formatBytes(previewModal.availableSpaceBytes)}）`}
                </dd>
              </dl>
              <div className="ops-preview-paths">
                <div className="ops-caption">待恢复路径（共 {previewModal.paths.length} 项）：</div>
                <ul>
                  {previewModal.paths.map((p) => (
                    <li key={p} className="ops-mono">
                      {p}
                    </li>
                  ))}
                </ul>
              </div>
              {previewModal.warnings.map((w, i) => (
                <p key={i} className="ops-caption is-text-warn">
                  {w}
                </p>
              ))}
            </div>
            <div className="ops-modal-foot">
              <button type="button" className="ops-btn ops-btn-ghost" onClick={() => setPreviewModal(null)}>
                取消
              </button>
              <button
                type="button"
                className="ops-btn ops-btn-primary"
                disabled={actionBusy || !previewModal.spaceCheckPassed}
                onClick={() => void handleConfirmRestore()}
              >
                {actionBusy ? '提交恢复任务…' : '确认提交恢复'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Four-Lock Atomic Apply Modal (Strictly ID-Bound to applyModalJob.jobId) */}
      {applyModalJob && (
        <div
          className="ops-modal-backdrop"
          role="presentation"
          onClick={() => {
            setApplyModalJob(null)
            setApplyPreview(null)
          }}
        >
          <div
            className="ops-modal"
            role="dialog"
            aria-modal="true"
            aria-label="四重锁原子回填确认"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="ops-modal-head">
              <h3>四重锁原子回填（{applyModalJob.jobId}）</h3>
              <button
                type="button"
                className="ops-icon-btn"
                onClick={() => {
                  setApplyModalJob(null)
                  setApplyPreview(null)
                }}
              >
                ✕
              </button>
            </div>
            <div className="ops-modal-body">
              <div className="ops-inline-alert is-ok">
                四重锁保护：① 隔离区体检校验 → ② 原件留底至 rollback-orig/ → ③ 脱敏 Exact Diff 强确认 → ④ 原子替换与探针失败秒级回滚。
              </div>
              <div className="ops-form ops-form-compact">
                <label className="ops-field">
                  <span>隔离区相对路径（files/ 内）</span>
                  <input
                    type="text"
                    value={applyRelPath}
                    onChange={(e) => {
                      setApplyRelPath(e.target.value)
                      setApplyPreview(null)
                    }}
                    placeholder="etc/nginx/sites-enabled/default"
                  />
                </label>
                <label className="ops-field">
                  <span>目标线上绝对路径</span>
                  <input
                    type="text"
                    value={applyTargetPath}
                    onChange={(e) => {
                      setApplyTargetPath(e.target.value)
                      setApplyPreview(null)
                    }}
                    placeholder="/etc/nginx/sites-enabled/default"
                  />
                </label>
                <div className="ops-form-row ops-form-row-two">
                  <label className="ops-field">
                    <span>校验类型</span>
                    <select
                      value={applyVerifyType}
                      onChange={(e) => {
                        setApplyVerifyType(e.target.value as RestoreVerifyType)
                        setApplyPreview(null)
                      }}
                    >
                      <option value="auto">自动识别 (auto)</option>
                      <option value="nginx">Nginx 配置 (nginx -t)</option>
                      <option value="caddy">Caddyfile (caddy validate)</option>
                      <option value="json">JSON 语法</option>
                      <option value="yaml">YAML 语法</option>
                      <option value="text">UTF-8 文本</option>
                      <option value="sha256">仅 SHA-256</option>
                    </select>
                  </label>
                  <label className="ops-field">
                    <span>关联重载服务（可选）</span>
                    <input
                      type="text"
                      value={applyReloadUnit}
                      onChange={(e) => {
                        setApplyReloadUnit(e.target.value)
                        setApplyPreview(null)
                      }}
                      placeholder="nginx.service"
                    />
                  </label>
                </div>
                <label className="ops-field">
                  <span>验收探针 URL（可选，失败自动回滚）</span>
                  <input
                    type="text"
                    value={applyProbeUrl}
                    onChange={(e) => {
                      setApplyProbeUrl(e.target.value)
                      setApplyPreview(null)
                    }}
                    placeholder="http://127.0.0.1/healthz"
                  />
                </label>
              </div>

              {applyError && (
                <div className="ops-inline-alert is-bad" role="alert">
                  {applyError}
                </div>
              )}

              {applyPreview && applyPreview.restoreJobId === applyModalJob.jobId && (
                <div className="ops-preview-paths">
                  <dl className="ops-preview-dl">
                    <dt>原件留底路径</dt>
                    <dd className="ops-mono">{applyPreview.rollbackBackupPath}</dd>
                    <dt>SHA-256 校验</dt>
                    <dd className="ops-mono">{applyPreview.restoredSha256.slice(0, 24)}…</dd>
                    <dt>差异统计</dt>
                    <dd className="ops-tabular">
                      +{applyPreview.addedLines ?? 0} / -{applyPreview.removedLines ?? 0}
                      {applyPreview.redactedCount > 0 ? ` · 已脱敏 ${applyPreview.redactedCount} 处` : ''}
                      {applyPreview.truncated ? ` · 已截断（省略 ${applyPreview.omittedLines} 行）` : ''}
                    </dd>
                  </dl>
                  <pre className="ops-pre-block">
                    {applyPreview.unifiedDiff || '（与当前线上文件内容完全一致）'}
                  </pre>
                  {applyPreview.warnings.map((w, idx) => (
                    <p key={idx} className="ops-caption is-text-warn">
                      {w}
                    </p>
                  ))}
                </div>
              )}
            </div>
            <div className="ops-modal-foot">
              <button
                type="button"
                className="ops-btn ops-btn-ghost"
                onClick={() => {
                  setApplyModalJob(null)
                  setApplyPreview(null)
                }}
              >
                取消
              </button>
              <button
                type="button"
                className="ops-btn ops-btn-secondary"
                disabled={applyBusy}
                onClick={() => void handlePreviewApply()}
              >
                {applyBusy ? '计算差异中…' : '1. 预览 Exact Diff'}
              </button>
              <button
                type="button"
                className="ops-btn ops-btn-primary"
                disabled={
                  applyBusy ||
                  !applyPreview ||
                  applyPreview.restoreJobId !== applyModalJob.jobId ||
                  !applyPreview.spaceCheckPassed
                }
                onClick={() => void handleConfirmApply()}
              >
                {applyBusy ? '提交中…' : '2. 确认四重锁原子回填'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Emergency Offline Recovery Drawer */}
      {emergencyOpen && emergency && (
        <div className="ops-drawer-backdrop" role="presentation" onClick={() => setEmergencyOpen(false)}>
          <aside
            className="ops-drawer"
            role="dialog"
            aria-modal="true"
            aria-label="脱机应急恢复指引"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="ops-drawer-head">
              <h2>脱机应急恢复指引</h2>
              <button type="button" className="ops-icon-btn" onClick={() => setEmergencyOpen(false)}>
                ✕
              </button>
            </div>
            <div className="ops-drawer-body">
              <div className="ops-inline-alert is-ok">
                零密钥明文承诺：本指引仅展示仓库位置与脱机步骤，绝不包含或存储任何解密口令。
              </div>
              <section className="ops-drawer-section">
                <h3>仓库位置核对清单</h3>
                <div className="ops-server-list">
                  {emergency.repoLocations.map((loc) => (
                    <div key={loc.id} className="ops-server-item">
                      <div className="ops-server-meta">
                        <strong>{PROVIDER_LABELS[loc.provider] ?? loc.provider}</strong>
                        <span className="ops-mono ops-caption">{loc.locatorHint}</span>
                      </div>
                      <span className="ops-pill is-ok">{loc.encrypted ? '已加密' : '未加密'}</span>
                    </div>
                  ))}
                </div>
              </section>
              <section className="ops-drawer-section">
                <h3>脱机恢复步骤</h3>
                <pre className="ops-pre-block">{emergency.instructionsMarkdown}</pre>
              </section>
              {emergency.notes.length > 0 && (
                <section className="ops-drawer-section">
                  <h3>注意事项</h3>
                  <ul className="ops-bullet-list">
                    {emergency.notes.map((n, i) => (
                      <li key={i}>{n}</li>
                    ))}
                  </ul>
                </section>
              )}
            </div>
          </aside>
        </div>
      )}
    </div>
  )
}
