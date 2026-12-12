import type { VaultProfileConfig } from '../../shared/profile.js'
import type {
  BackupCopySummary,
  BackupEngine,
  BackupOverviewSummary,
  BrowseRequest,
  BrowseResponse,
  Capability,
  DiffRequest,
  DiffResponse,
  EmergencyRecoveryGuide,
  HealthState,
  SnapshotListRequest,
  SnapshotListResponse,
  VaultDescriptor,
  VaultStatusResponse
} from '../../shared/protocol.js'
import { googleState, verificationUpdate } from './verification.js'
import type { ReportDetailResponse, ExternalProbeStatus } from '../../shared/protocol.js'
import { nowSec } from '../ledger.js'
import type { DailyReportBackupReceipt } from '../report.js'
import type { BackupReadAdapter, RestoreTargetVerification } from './contract.js'
import { DuplicityLegacyAdapter } from './duplicity-legacy.js'
import { ResticAdapter } from './restic.js'

export * from './contract.js'
export * from './duplicity-legacy.js'
export * from './restic.js'

export class BackupCatalogManager {
  private readonly adapters: BackupReadAdapter[]
  private readonly byId = new Map<string, BackupReadAdapter>()

  constructor(vaults: VaultProfileConfig[], catalogRoot: string) {
    this.adapters = vaults.map((vault) =>
      vault.engine === 'restic'
        ? new ResticAdapter(vault, catalogRoot)
        : new DuplicityLegacyAdapter(vault, catalogRoot)
    )
    for (const adapter of this.adapters) {
      this.byId.set(adapter.vault.id, adapter)
    }
  }

  isEnabled(): boolean {
    return this.adapters.length > 0
  }

  getCapabilities(): Capability[] {
    if (this.adapters.length === 0) return []
    const caps = new Set<Capability>(['backup'])
    for (const a of this.adapters) {
      if (a.engine === 'restic') caps.add('backup-restic')
      if (a.engine === 'duplicity-legacy') caps.add('backup-duplicity-legacy')
    }
    return [...caps]
  }

  assertVaultExists(vaultId: string): BackupReadAdapter {
    const adapter = this.byId.get(vaultId)
    if (!adapter) {
      throw new Error(`Unknown backup vault: ${vaultId}`)
    }
    return adapter
  }

  private resolveAdapterForRead(vaultId?: string): { adapter: BackupReadAdapter; derivedRemoteVaultId?: string } | null {
    if (!vaultId) {
      const primary = this.adapters.find((a) => a.vault.role === 'local') ?? this.adapters[0] ?? null
      return primary ? { adapter: primary } : null
    }
    const direct = this.byId.get(vaultId)
    if (direct) return { adapter: direct }
    const nowTs = nowSec()
    for (const adapter of this.adapters) {
      const derived = adapter.getDerivedRemoteVaults?.(nowTs) ?? []
      if (derived.some((rv) => rv.id === vaultId)) {
        return { adapter, derivedRemoteVaultId: vaultId }
      }
    }
    throw new Error(`Unknown backup vault: ${vaultId}`)
  }

  private selectAdapter(vaultId?: string): BackupReadAdapter | null {
    if (vaultId) return this.assertVaultExists(vaultId)
    return this.adapters.find((a) => a.vault.role === 'local') ?? this.adapters[0] ?? null
  }

  getPrimaryEngine(): BackupEngine | 'none' {
    const primary = this.selectAdapter()
    return primary ? primary.engine : 'none'
  }

  getDefaultCaptureVaultId(): string | undefined {
    const writableLocal = this.adapters.find((a) => a.vault.role === 'local' && !a.vault.readOnly)
    if (writableLocal) return writableLocal.vault.id
    const writableAny = this.adapters.find((a) => !a.vault.readOnly)
    return writableAny?.vault.id ?? this.adapters[0]?.vault.id
  }

  getVaultStatus(nowTs = nowSec()): VaultStatusResponse {
    if (this.adapters.length === 0) {
      return {
        enabled: false,
        primaryEngine: 'none',
        vaults: [],
        emergencyRecovery: {
          manifestVersion: 1,
          instructionsMarkdown: '当前主机尚未初始化备份仓库。',
          repoLocations: [],
          notes: ['启用 restic 备份时，请离线妥善保存生成的仓库口令。']
        }
      }
    }

    const vaults: VaultDescriptor[] = this.adapters.map((a) => a.getDescriptor(nowTs))
    const seenIds = new Set(vaults.map((v) => v.id))
    const seenRemoteCodes = new Set(vaults.filter((v) => v.role === 'remote').map((v) => v.code))
    const cloudCopies: BackupCopySummary[] = []

    for (const adapter of this.adapters) {
      const derived = adapter.getDerivedRemoteVaults?.(nowTs) ?? []
      for (const rv of derived) {
        if (!cloudCopies.some((c) => c.vaultId === rv.id || c.code === rv.code)) {
          cloudCopies.push({
            vaultId: rv.id,
            code: rv.code,
            label: rv.label,
            provider: rv.provider,
            status: rv.status,
            lastSuccessAt: rv.lastSuccessAt
          })
        }
        if (!seenIds.has(rv.id) && !seenRemoteCodes.has(rv.code)) {
          seenIds.add(rv.id)
          seenRemoteCodes.add(rv.code)
          vaults.push(rv)
        }
      }
    }

    const primaryEngine = this.getPrimaryEngine()
    const emergencyRecovery = this.buildEmergencyGuide(primaryEngine)

    return {
      enabled: true,
      primaryEngine,
      vaults,
      ...(cloudCopies.length > 0 ? { cloudCopies } : {}),
      emergencyRecovery
    }
  }

  getBackupOverview(nowTs = nowSec(), transfer?: ExternalProbeStatus): BackupOverviewSummary {
    const vs = this.getVaultStatus(nowTs)
    if (!vs.enabled) {
      return {
        enabled: false,
        status: 'unknown',
        engine: 'none',
        lastSnapshotAt: null,
        copyStates: [],
        headline: '尚未启用备份保护，可在时间机器页按引导配置备份仓库'
      }
    }

    const copyStates: BackupCopySummary[] = vs.vaults.map((v) => ({
      vaultId: v.id,
      code: v.code,
      label: v.label,
      provider: v.provider,
      status: v.status, phase: v.phase,
      lastSuccessAt: v.lastSuccessAt
    }))

    const primary = this.selectAdapter()
    const latestSnap = primary?.listSnapshots({ limit: 1 }).snapshots[0]
    const lastSnapshotAt =
      latestSnap?.ts ??
      vs.vaults.reduce<number | null>(
        (best, v) => (v.lastSuccessAt !== null && (best === null || v.lastSuccessAt > best) ? v.lastSuccessAt : best),
        null
      )

    const cloud = copyStates.find(c => c.provider === 'google-drive' && c.phase)
    if (cloud && latestSnap && transfer && !transfer.stale && transfer.facts?.started === latestSnap.ts && cloud.phase !== '已验证') {
      Object.assign(cloud, googleState(latestSnap, nowTs, String(transfer.facts.transfer)))
    }
    let status: HealthState = 'ok'
    if (copyStates.some((v) => v.status === 'bad')) status = 'bad'
    else if (copyStates.some((v) => v.status === 'warn' || v.phase === '未知')) status = 'warn'
    else if (copyStates.some((v) => v.status === 'unknown')) status = 'unknown'

    const okCount = copyStates.filter((v) => v.status === 'ok').length
    const headline =
      status === 'ok'
        ? `${okCount}/${vs.vaults.length} 个备份副本状态正常`
        : status === 'unknown'
          ? '备份目录索引尚未导出或暂无快照'
          : `${okCount}/${vs.vaults.length} 个备份副本正常，部分副本需关注`

    return {
      enabled: true,
      status,
      engine: vs.primaryEngine,
      lastSnapshotAt,
      ...(latestSnap ? { lastSnapshotId: latestSnap.point } : {}),
      copyStates,
      headline: cloud && cloud.phase !== '已验证'
        ? [okCount + '/' + copyStates.length + ' 个备份副本正常', 'Google Drive ' + cloud.phase].join('，')
        : headline
    }
  }

  verificationSnapshots() {
    return this.selectAdapter()?.listSnapshots({ limit: 200 }).snapshots ?? []
  }

  withVerification(report: ReportDetailResponse, snaps?: ReturnType<BackupCatalogManager['verificationSnapshots']>): ReportDetailResponse {
    if (report.backupFollowup || !report.backupReceipt || report.backupReceipt.status === 'ok') return report
    const snapshots = snaps ?? this.verificationSnapshots()
    const backupFollowup = verificationUpdate(report, snapshots)
    return backupFollowup ? { ...report, backupFollowup } : report
  }

  buildReportBackupReceipt(windowStart: number, windowEnd: number, nowTs = nowSec()): DailyReportBackupReceipt | undefined {
    if (!this.isEnabled()) return undefined
    const primary = this.selectAdapter()
    if (!primary) return undefined
    const snaps = primary.listSnapshots({ limit: 200 }).snapshots
    const inWindow = snaps.filter(s => s.ts >= windowStart && s.ts <= windowEnd)
    const snap = inWindow[0]
    if (!snap) return { status: 'unknown', snapshotsInWindow: 0, lastSnapshotAt: null, detail: '窗口内未找到快照' }
    const cutoff = Math.min(nowTs, windowEnd)
    const states = (snap.copies ?? []).map(c => {
      if (c.provider === 'google-drive') return googleState(snap, cutoff)
      const verified = c.state === 'ok' && (!c.verifiedAt || c.verifiedAt <= cutoff)
      const status: HealthState = verified ? 'ok' : c.state === 'failed' ? 'bad' : 'warn'
      return { status, phase: '' }
    })
    const n = states.filter(s => s.status === 'ok').length
    const status = states.some(s => s.status === 'bad') ? 'bad'
      : states.some(s => s.status === 'warn' || s.phase === '未知') || cutoff - snap.ts > primary.vault.staleAfterSec ? 'warn'
      : n === states.length && n > 0 ? 'ok' : 'unknown'
    const phase = states.find(s => s.phase)?.phase
    return {
      status, point: snap.point, snapshotsInWindow: inWindow.length, lastSnapshotAt: snap.ts,
      detail: n + '/' + states.length + ' 个备份副本正常' + (phase ? '，Google Drive ' + phase : '') +
        '（窗口内 ' + inWindow.length + ' 次快照）'
    }
  }

  listSnapshots(req: SnapshotListRequest = {}): SnapshotListResponse {
    const resolved = this.resolveAdapterForRead(req.vaultId)
    if (!resolved) return { snapshots: [], nextCursor: null }
    return resolved.adapter.listSnapshots(req)
  }

  browse(req: BrowseRequest): BrowseResponse {
    const resolved = this.resolveAdapterForRead(req.vaultId)
    if (!resolved) {
      return {
        point: req.point ?? '',
        path: req.path ?? '',
        entries: [],
        totalCount: 0,
        nextCursor: null,
        metadataComplete: true
      }
    }
    return resolved.adapter.browse(req)
  }

  diff(req: DiffRequest): DiffResponse {
    const resolved = this.resolveAdapterForRead(req.vaultId)
    if (!resolved) {
      return {
        fromPoint: '',
        toPoint: '',
        fromTs: req.fromTs ?? 0,
        toTs: req.toTs ?? 0,
        entries: [],
        summary: { added: 0, modified: 0, deleted: 0 },
        nextCursor: null,
        metadataComplete: true
      }
    }
    return resolved.adapter.diff(req)
  }

  verifyRestoreTarget(req: {
    point: string
    paths: string[]
    vaultId?: string
  }): RestoreTargetVerification {
    const resolved = this.resolveAdapterForRead(req.vaultId)
    if (!resolved) {
      throw new Error('No backup vaults configured on this server')
    }
    if (resolved.derivedRemoteVaultId) {
      const snaps = resolved.adapter.listSnapshots({ vaultId: resolved.derivedRemoteVaultId, limit: 200 }).snapshots
      if (!snaps.some((s) => s.point === req.point || s.version === req.point)) {
        throw new Error(`Snapshot "${req.point}" is not verified on remote copy "${resolved.derivedRemoteVaultId}"`)
      }
    }
    return resolved.adapter.verifyRestoreTarget(req.point, req.paths)
  }

  private buildEmergencyGuide(primaryEngine: BackupEngine | 'none'): EmergencyRecoveryGuide {
    const repoLocations = this.adapters.map((a) => ({
      id: a.vault.id,
      provider: a.vault.provider,
      locatorHint: a.getLocatorHint(),
      encrypted: true
    }))

    const instructionsMarkdown =
      primaryEngine === 'restic'
        ? [
            '1. 在新机安装 `restic`（兼容 0.12+ 仓库格式，切勿自动执行 v2 迁移）。',
            '2. 导入离线保管的仓库口令后执行 `restic snapshots` 确认快照 ID。',
            '3. 执行 `restic restore <id> --target /tmp/recovery-isolated --include <path>` 恢复至全新隔离目录。'
          ].join('\n')
        : [
            '1. 使用离线保存的应急恢复说明与解密口令（服务端 daemon 永不持有密钥）。',
            '2. 优先从本地或可用远端仓库核对目标快照时间点。',
            '3. 永远恢复到全新隔离目录后再人工比对合并，绝不覆盖原工作区。'
          ].join('\n')

    return {
      manifestVersion: 1,
      instructionsMarkdown,
      repoLocations,
      notes: [
        '备份口令与云端凭据仅由 root 侧工具或离线应急包保管，daemon 永不接触任何密钥。',
        '所有恢复任务均执行 8 GiB 空间预检并输出至全新隔离目录。'
      ]
    }
  }
}
