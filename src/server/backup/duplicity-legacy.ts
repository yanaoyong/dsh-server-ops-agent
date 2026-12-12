import path from 'node:path'
import { googleState } from './verification.js'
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
  deriveRemoteCopiesSummary,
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
 * Read-only adapter for legacy duplicity archives.
 * Strictly reads keyless exported catalogs under `/var/lib/server-ops-agent-root/catalog/<vaultId>/`;
 * never reads passphrases, GPG keys, or cloud credentials.
 */
export class DuplicityLegacyAdapter implements BackupReadAdapter {
  readonly engine = 'duplicity-legacy' as const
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
      return { snapshots: [], approximate: true }
    }
    return data
  }

  getLocatorHint(): string {
    const status = this.readStatus()
    if (status?.locatorHint) return status.locatorHint
    if (this.vault.provider === 'local') return '/data/workspace-backup/volumes'
    if (this.vault.provider === 'baidu') return 'baidu:/apps/workspace-backup'
    if (this.vault.provider === 'google-drive') return 'gdrive:/workspace-backup'
    return `${this.vault.provider}:/workspace-backup`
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
    if ((status?.lastError || (lastSuccessAt && nowTs - lastSuccessAt > this.vault.staleAfterSec)) && health === 'ok') {
      health = 'warn'
    }

    const remoteCopies = deriveRemoteCopiesSummary(status, snaps)

    return {
      id: this.vault.id,
      label: this.vault.label,
      code: vaultCodeForProvider(this.vault.provider, this.vault.role),
      engine: 'duplicity-legacy',
      role: this.vault.role,
      provider: this.vault.provider,
      status: health,
      lastSuccessAt,
      lastAttemptAt,
      ...(status?.lastError ? { lastError: status.lastError } : {}),
      snapshotCount: status?.snapshotCount ?? snaps.length,
      repoSizeBytes: status?.repoSizeBytes ?? null,
      ...(remoteCopies.length > 0 ? { remoteCopies } : {}),
      canRetry: this.vault.role === 'remote' && !this.vault.readOnly,
      canCaptureNow: this.vault.role === 'local' && !this.vault.readOnly,
      readOnly: this.vault.readOnly
    }
  }

  getDerivedRemoteVaults(nowTs: number): VaultDescriptor[] {
    const status = this.readStatus()
    const snaps = this.readSnapshotsFile().snapshots
    const remoteCopies = deriveRemoteCopiesSummary(status, snaps)
    const statusById = new Map((status?.remoteCopies ?? []).map((rc) => [rc.vaultId, rc]))

    return remoteCopies.map((rc) => {
      const raw = statusById.get(rc.vaultId)
      const verifiedCount =
        raw?.snapshotCount ??
        snaps.filter((s) => s.copies.some((c) => c.vaultId === rc.vaultId && c.state === 'ok')).length
      const google = rc.provider === 'google-drive' && snaps[0]?.copies?.some(c => c.provider === rc.provider)
        ? googleState(snaps[0], nowTs) : undefined
      let health: HealthState = google?.status ?? rc.status
      if (health === 'ok' && rc.lastSuccessAt !== null && nowTs - rc.lastSuccessAt > this.vault.staleAfterSec) {
        health = 'warn'
      }
      return {
        id: rc.vaultId,
        label: rc.label,
        code: rc.code,
        engine: 'duplicity-legacy',
        role: 'remote',
        provider: rc.provider,
        status: health,
        ...(google && { phase: google.phase }),
        lastSuccessAt: rc.lastSuccessAt,
        lastAttemptAt: raw?.lastAttemptAt ?? rc.lastSuccessAt,
        snapshotCount: verifiedCount,
        repoSizeBytes: null,
        canRetry: false,
        canCaptureNow: false,
        readOnly: true
      }
    })
  }

  listSnapshots(req: SnapshotListRequest = {}): SnapshotListResponse {
    const limit = Math.min(200, Math.max(1, req.limit ?? 50))
    const offset = req.cursor ? Math.max(0, Number.parseInt(req.cursor, 10) || 0) : 0
    const sorted = [...this.readSnapshotsFile().snapshots].sort(
      (a, b) => b.ts - a.ts || b.point.localeCompare(a.point)
    )
    const hasDbFlags = sorted.map((snap) => Boolean(findSnapshotDbPath(this.catalogDir, snap)))
    const enriched = sorted.map((snap, idx) => {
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
    const filterCopyVaultId = req.vaultId && req.vaultId !== this.vault.id ? req.vaultId : null
    const filtered = filterCopyVaultId
      ? enriched.filter((snap) =>
          snap.copies.some((c) => c.vaultId === filterCopyVaultId && c.state === 'ok')
        )
      : enriched
    const page = filtered.slice(offset, offset + limit)
    const nextCursor = offset + page.length < filtered.length ? String(offset + page.length) : null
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
        metadataComplete: false,
        approximate: true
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
      req,
      approximate: file.approximate ?? !target.metadataComplete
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
      throw new Error(`Snapshot "${point}" not found in vault "${this.vault.id}"`)
    }
    const copy = snap.copies.find((c) => c.vaultId === this.vault.id)
    if (copy && copy.state !== 'ok') {
      throw new Error(`Snapshot "${point}" is not verified on vault "${this.vault.id}" (state=${copy.state})`)
    }

    const { estimatedBytes } = verifyPathsInSnapshotDb({
      catalogDir: this.catalogDir,
      snapshot: snap,
      paths
    })

    return {
      vaultId: this.vault.id,
      engine: 'duplicity-legacy',
      provider: this.vault.provider,
      point: snap.point,
      sourceLabel: `${this.vault.label} · ${snap.point}`,
      estimatedBytes,
      approximate: file.approximate ?? !snap.metadataComplete
    }
  }
}
