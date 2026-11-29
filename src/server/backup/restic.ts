import path from 'node:path'
import type { VaultProfileConfig } from '../../shared/profile.js'
import type {
  BrowseRequest,
  BrowseResponse,
  DiffRequest,
  DiffResponse,
  HealthState,
  SnapshotListRequest,
  SnapshotListResponse,
  SnapshotSummary,
  VaultDescriptor
} from '../../shared/protocol.js'
import {
  type BackupReadAdapter,
  browseCatalogSqlite,
  diffCatalogSnapshots,
  type ExportedSnapshotsFile,
  type ExportedVaultStatus,
  findSnapshotDbPath,
  normalizeSnapshotChangeSummary,
  readJsonIfExists,
  resolveVaultCatalogDir,
  type RestoreTargetVerification,
  vaultCodeForProvider,
  verifyPathsInSnapshotDb
} from './contract.js'

/**
 * First-class restic read adapter compatible with restic 0.12.1 JSON output baseline
 * (`snapshots --json`, `ls --json`, `diff`, `find`, `restore --include`, `check --read-data-subset`).
 * Never runs or schedules `restic migrate upgrade_repo_v2`.
 * Reads strictly from keyless exported catalogs under `/var/lib/server-ops-agent-root/catalog/<vaultId>/`.
 */
export const RESTIC_MIN_COMPAT_VERSION = '0.12.1'
export const RESTIC_NEVER_AUTO_MIGRATE_V2 = true

export class ResticAdapter implements BackupReadAdapter {
  readonly engine = 'restic' as const
  readonly vault: VaultProfileConfig
  readonly catalogDir: string

  constructor(vault: VaultProfileConfig, defaultCatalogRoot: string) {
    this.vault = vault
    this.catalogDir = resolveVaultCatalogDir(vault, defaultCatalogRoot)
  }

  private readStatus(): ExportedVaultStatus | null {
    const file = this.vault.statusFile ?? path.join(this.catalogDir, 'status.json')
    return readJsonIfExists<ExportedVaultStatus>(file)
  }

  private readSnapshotsFile(): ExportedSnapshotsFile {
    const file = this.vault.metadataPath ?? path.join(this.catalogDir, 'snapshots.json')
    const data = readJsonIfExists<ExportedSnapshotsFile>(file)
    if (!data || !Array.isArray(data.snapshots)) {
      return { snapshots: [], approximate: false }
    }
    return data
  }

  getLocatorHint(): string {
    const status = this.readStatus()
    if (status?.locatorHint) return status.locatorHint
    if (this.vault.provider === 'local') return '/var/backups/restic-local'
    return `${this.vault.provider}:/restic-backup`
  }

  getDescriptor(nowTs: number): VaultDescriptor {
    const status = this.readStatus()
    const snaps = this.readSnapshotsFile().snapshots
    const lastSuccessAt = status?.lastSuccessAt ?? snaps[0]?.ts ?? null
    const lastAttemptAt = status?.lastAttemptAt ?? lastSuccessAt

    let health: HealthState = status?.status ?? 'unknown'
    if (!status?.status) {
      if (lastSuccessAt === null) {
        health = 'unknown'
      } else if (nowTs - lastSuccessAt > this.vault.staleAfterSec) {
        health = 'warn'
      } else {
        health = 'ok'
      }
    }
    if (status?.lastError && health === 'ok') {
      health = 'warn'
    }

    return {
      id: this.vault.id,
      label: this.vault.label,
      code: vaultCodeForProvider(this.vault.provider, this.vault.role),
      engine: 'restic',
      role: this.vault.role,
      provider: this.vault.provider,
      status: health,
      lastSuccessAt,
      lastAttemptAt,
      ...(status?.lastError ? { lastError: status.lastError } : {}),
      snapshotCount: status?.snapshotCount ?? snaps.length,
      repoSizeBytes: status?.repoSizeBytes ?? null,
      canRetry: this.vault.role === 'remote' && !this.vault.readOnly,
      canCaptureNow: !this.vault.readOnly,
      readOnly: this.vault.readOnly
    }
  }

  listSnapshots(req: SnapshotListRequest = {}): SnapshotListResponse {
    const limit = Math.min(200, Math.max(1, req.limit ?? 50))
    const offset = req.cursor ? Math.max(0, Number.parseInt(req.cursor, 10) || 0) : 0
    const sorted = [...this.readSnapshotsFile().snapshots].sort(
      (a, b) => b.ts - a.ts || b.point.localeCompare(a.point)
    )
    const hasDbFlags = sorted.map((snap) => Boolean(findSnapshotDbPath(this.catalogDir, snap)))
    const page = sorted.slice(offset, offset + limit).map((snap, relIdx) => {
      const idx = offset + relIdx
      const hasDb = hasDbFlags[idx]
      const isOldest = idx === sorted.length - 1
      const prevHasDb = !isOldest && hasDbFlags[idx + 1]
      const prevSnap = !isOldest ? sorted[idx + 1] : undefined
      return {
        ...snap,
        indexed: hasDb,
        state: hasDb ? ('indexed' as const) : ('unindexed' as const),
        changeSummary: normalizeSnapshotChangeSummary(snap.changeSummary, {
          hasDb,
          prevHasDb,
          isOldest,
          metadataComplete: snap.metadataComplete,
          prevMetadataComplete: prevSnap?.metadataComplete
        })
      }
    })
    const nextCursor = offset + page.length < sorted.length ? String(offset + page.length) : null
    return {
      snapshots: page,
      nextCursor
    }
  }

  browse(req: BrowseRequest): BrowseResponse {
    const file = this.readSnapshotsFile()
    const sorted = [...file.snapshots].sort((a, b) => b.ts - a.ts)
    const targetIdx = sorted.findIndex((s) => s.point === req.point || s.version === req.point)
    const target = targetIdx >= 0 ? sorted[targetIdx] : sorted[0]
    if (!target) {
      return {
        point: req.point ?? '',
        path: req.path ?? '',
        entries: [],
        totalCount: 0,
        nextCursor: null,
        metadataComplete: true
      }
    }

    let compareSnap: SnapshotSummary | null = null
    if (req.compareToPoint) {
      compareSnap = sorted.find((s) => s.point === req.compareToPoint || s.version === req.compareToPoint) ?? null
    } else if (targetIdx >= 0 && targetIdx + 1 < sorted.length) {
      compareSnap = sorted[targetIdx + 1]
    }

    return browseCatalogSqlite({
      catalogDir: this.catalogDir,
      snapshot: target,
      compareSnapshot: compareSnap,
      req
    })
  }

  diff(req: DiffRequest): DiffResponse {
    const snaps = this.readSnapshotsFile().snapshots
    return diffCatalogSnapshots({
      catalogDir: this.catalogDir,
      snapshots: snaps,
      req
    })
  }

  verifyRestoreTarget(point: string, paths: string[]): RestoreTargetVerification {
    const file = this.readSnapshotsFile()
    const snap = file.snapshots.find((s) => s.point === point || s.version === point)
    if (!snap) {
      throw new Error(`Snapshot "${point}" not found in restic vault "${this.vault.id}"`)
    }
    const { estimatedBytes } = verifyPathsInSnapshotDb({
      catalogDir: this.catalogDir,
      snapshot: snap,
      paths
    })

    return {
      vaultId: this.vault.id,
      engine: 'restic',
      provider: this.vault.provider,
      point: snap.point,
      sourceLabel: `${this.vault.label} · ${snap.point}`,
      estimatedBytes,
      approximate: false
    }
  }
}
