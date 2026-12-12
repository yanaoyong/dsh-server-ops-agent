import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { VaultProfileConfig } from '../../shared/profile.js'
import type {
  BackupCopySummary,
  BackupEngine,
  BrowseChangedChildSummary,
  BrowseEntry,
  BrowseRequest,
  BrowseResponse,
  ChangeKind,
  DiffEntry,
  DiffRequest,
  DiffResponse,
  EntryKind,
  HealthState,
  SnapshotChangeSummary,
  SnapshotListRequest,
  SnapshotListResponse,
  SnapshotSummary,
  SubtreeChangeSummary,
  VaultDescriptor,
  VaultProvider
} from '../../shared/protocol.js'
import {
  DEFAULT_BROWSE_LIMIT,
  MAX_BROWSE_LIMIT,
  validatePointId,
  validateRelativePath
} from '../../shared/protocol.js'

export interface ExportedRemoteCopyStatus {
  vaultId: string
  code: 'L' | 'B' | 'G' | 'R'
  label?: string
  provider: VaultProvider
  status: HealthState
  lastSuccessAt: number | null
  lastAttemptAt?: number | null
  snapshotCount?: number
}

export interface ExportedVaultStatus {
  schemaVersion?: number
  vaultId: string
  engine: BackupEngine
  status?: HealthState
  lastSuccessAt?: number | null
  lastAttemptAt?: number | null
  lastError?: string
  snapshotCount?: number
  repoSizeBytes?: number | null
  remoteCopies?: ExportedRemoteCopyStatus[]
  locatorHint?: string
  encrypted?: boolean
  resticVersion?: string
  repoFormatVersion?: number
  exportedAt?: number
}

export interface ExportedSnapshotsFile {
  schemaVersion?: number
  vaultId?: string
  engine?: BackupEngine
  exportedAt?: number
  approximate?: boolean
  snapshots: SnapshotSummary[]
}

export interface RestoreTargetVerification {
  vaultId: string
  engine: BackupEngine
  provider: VaultProvider
  point: string
  sourceLabel: string
  estimatedBytes: number | null
  approximate: boolean
}

export interface BackupReadAdapter {
  readonly engine: BackupEngine
  readonly vault: VaultProfileConfig
  readonly catalogDir: string
  getDescriptor(nowTs: number): VaultDescriptor
  getDerivedRemoteVaults?(nowTs: number): VaultDescriptor[]
  getLocatorHint(): string
  listSnapshots(req?: SnapshotListRequest): SnapshotListResponse
  browse(req: BrowseRequest): BrowseResponse
  diff(req: DiffRequest): DiffResponse
  verifyRestoreTarget(point: string, paths: string[]): RestoreTargetVerification
}

export function vaultCodeForProvider(provider: VaultProvider, role: 'local' | 'remote'): 'L' | 'B' | 'G' | 'R' {
  if (role === 'local' || provider === 'local') return 'L'
  if (provider === 'baidu') return 'B'
  if (provider === 'google-drive') return 'G'
  return 'R'
}

export function resolveVaultCatalogDir(vault: VaultProfileConfig, defaultCatalogRoot: string): string {
  if (vault.catalogDbDir) return vault.catalogDbDir
  return path.join(defaultCatalogRoot, vault.id)
}

export function readJsonIfExists<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T
  } catch {
    return null
  }
}

function isNonNegativeInt(val: unknown): val is number {
  return typeof val === 'number' && Number.isInteger(val) && val >= 0
}

/**
 * Normalizes a snapshot's changeSummary honestly against on-disk catalog availability
 * and metadata completeness. Preserves `null` and `reason` verbatim — never coerces `null` into `0`.
 */
export function normalizeSnapshotChangeSummary(
  raw: SnapshotChangeSummary | undefined,
  ctx: {
    hasDb: boolean
    prevHasDb: boolean
    isOldest: boolean
    metadataComplete?: boolean
    prevMetadataComplete?: boolean
  }
): SnapshotChangeSummary {
  const existingReason =
    typeof raw?.reason === 'string' && raw.reason.trim().length > 0 ? raw.reason.trim() : undefined

  if (!ctx.hasDb) {
    return {
      added: null,
      modified: null,
      deleted: null,
      totalFiles: null,
      reason: existingReason ?? 'unindexed'
    }
  }

  const totalFiles = isNonNegativeInt(raw?.totalFiles) ? raw.totalFiles : null

  if (ctx.isOldest || !ctx.prevHasDb) {
    return {
      added: null,
      modified: null,
      deleted: null,
      totalFiles,
      reason: existingReason ?? (ctx.isOldest ? 'oldest_snapshot' : 'prev_unindexed')
    }
  }

  const pairMetadataIncomplete =
    ctx.metadataComplete === false ||
    ctx.prevMetadataComplete === false ||
    existingReason === 'metadata_incomplete' ||
    raw?.modified === null

  const anomalyFields: Pick<SnapshotChangeSummary, 'anomaly' | 'deletedRatio'> = {}
  if (raw?.anomaly === 'mass_deletion') {
    anomalyFields.anomaly = 'mass_deletion'
  }
  if (typeof raw?.deletedRatio === 'number' && Number.isFinite(raw.deletedRatio)) {
    anomalyFields.deletedRatio = raw.deletedRatio
  }

  if (isNonNegativeInt(raw?.added) && isNonNegativeInt(raw?.deleted)) {
    if (pairMetadataIncomplete) {
      return {
        added: raw.added,
        modified: null,
        deleted: raw.deleted,
        totalFiles,
        reason: 'metadata_incomplete',
        ...anomalyFields
      }
    }
    if (isNonNegativeInt(raw?.modified)) {
      return {
        added: raw.added,
        modified: raw.modified,
        deleted: raw.deleted,
        totalFiles,
        ...anomalyFields
      }
    }
  }

  return {
    added: null,
    modified: null,
    deleted: null,
    totalFiles,
    ...(existingReason ? { reason: existingReason } : {})
  }
}

export function normalizeEntryKind(raw: string): EntryKind {
  switch (raw) {
    case 'file':
    case 'reg':
      return 'file'
    case 'dir':
    case 'directory':
      return 'dir'
    case 'symlink':
    case 'sym':
      return 'symlink'
    default:
      return 'other'
  }
}

export type CatalogSchemaKind = 'dict' | 'normalized' | 'legacy-blob'

interface CatalogRow {
  parent: string
  name: string
  path: string
  kind: EntryKind
  size: number | null
  mtime: number | null
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

function decodeText(val: unknown): string {
  if (typeof val === 'string') return val
  if (val instanceof Uint8Array) return Buffer.from(val).toString('utf8')
  return String(val ?? '')
}

function joinRelPath(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name
}

function splitParentName(relPath: string): { parent: string; name: string } {
  const idx = relPath.lastIndexOf('/')
  if (idx === -1) return { parent: '', name: relPath }
  return { parent: relPath.slice(0, idx), name: relPath.slice(idx + 1) }
}

/**
 * Returns [lowerBound, upperBound] for exact UTF-8 byte-range index seeks matching
 * `col LIKE prefix || '/%'` (since '/' is 0x2F and '0' is 0x30).
 */
function slashPrefixRange(prefix: string): [string, string] {
  return [`${prefix}/`, `${prefix}0`]
}

export function detectCatalogSchema(db: DatabaseSync, alias = 'main'): CatalogSchemaKind {
  const safeAlias = alias === 'main' || alias === 'before_db' || alias === 'after_db' ? alias : 'main'
  const tables = db
    .prepare(`SELECT name FROM ${safeAlias}.sqlite_master WHERE type='table'`)
    .all() as Array<{ name: string }>
  const tableSet = new Set(tables.map((t) => t.name))
  if (!tableSet.has('files')) {
    return 'legacy-blob'
  }
  const cols = db
    .prepare(`SELECT name FROM ${safeAlias}.pragma_table_info('files')`)
    .all() as Array<{ name: string }>
  const colSet = new Set(cols.map((c) => c.name))
  if (tableSet.has('parents') && colSet.has('parent_id')) {
    return 'dict'
  }
  if (colSet.has('path') && colSet.has('size') && colSet.has('mtime')) {
    return 'normalized'
  }
  return 'legacy-blob'
}

function hasParentDirHash(db: DatabaseSync, alias: 'before_db' | 'after_db'): boolean {
  const cols = db
    .prepare(`SELECT name FROM ${alias}.pragma_table_info('parents')`)
    .all() as Array<{ name: string }>
  return cols.some((c) => c.name === 'dir_hash')
}

function openReadOnlyCatalog(dbPath: string): { db: DatabaseSync; schema: CatalogSchemaKind } {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const schema = detectCatalogSchema(db, 'main')
  return { db, schema }
}

function sqlNormKind(colExpr: string): string {
  return `(CASE lower(${colExpr}) WHEN 'reg' THEN 'file' WHEN 'file' THEN 'file' WHEN 'dir' THEN 'dir' WHEN 'directory' THEN 'dir' WHEN 'sym' THEN 'symlink' WHEN 'symlink' THEN 'symlink' ELSE 'other' END)`
}

function loadDirectChildrenMap(dbPath: string, dirPath: string): Map<string, CatalogRow> {
  const map = new Map<string, CatalogRow>()
  if (!existsSync(dbPath)) return map
  const { db, schema } = openReadOnlyCatalog(dbPath)
  try {
    if (schema === 'dict') {
      const parentRow = db
        .prepare('SELECT id FROM parents WHERE path = ? LIMIT 1')
        .get(dirPath) as { id: number } | undefined
      if (!parentRow) return map
      const rows = db
        .prepare('SELECT name, kind, size, mtime FROM files WHERE parent_id = ?')
        .all(parentRow.id) as Array<{
        name: unknown
        kind: unknown
        size: unknown
        mtime: unknown
      }>
      for (const r of rows) {
        const name = decodeText(r.name)
        const p = joinRelPath(dirPath, name)
        map.set(p, {
          parent: dirPath,
          name,
          path: p,
          kind: normalizeEntryKind(decodeText(r.kind)),
          size: typeof r.size === 'number' ? r.size : null,
          mtime: typeof r.mtime === 'number' ? r.mtime : null
        })
      }
    } else if (schema === 'normalized') {
      const rows = db
        .prepare('SELECT parent, name, path, kind, size, mtime FROM files WHERE parent = ?')
        .all(dirPath) as Array<{
        parent: unknown
        name: unknown
        path: unknown
        kind: unknown
        size: unknown
        mtime: unknown
      }>
      for (const r of rows) {
        const p = decodeText(r.path)
        map.set(p, {
          parent: decodeText(r.parent),
          name: decodeText(r.name),
          path: p,
          kind: normalizeEntryKind(decodeText(r.kind)),
          size: typeof r.size === 'number' ? r.size : null,
          mtime: typeof r.mtime === 'number' ? r.mtime : null
        })
      }
    } else {
      const rows = db
        .prepare('SELECT parent, name, kind FROM files WHERE parent = ? OR parent = CAST(? AS BLOB)')
        .all(dirPath, Buffer.from(dirPath, 'utf8')) as Array<{
        parent: unknown
        name: unknown
        kind: unknown
      }>
      for (const r of rows) {
        const parent = decodeText(r.parent)
        const name = decodeText(r.name)
        const fullPath = joinRelPath(parent, name)
        map.set(fullPath, {
          parent,
          name,
          path: fullPath,
          kind: normalizeEntryKind(decodeText(r.kind)),
          size: null,
          mtime: null
        })
      }
    }
  } finally {
    db.close()
  }
  return map
}

function loadMatchingRowsMap(dbPath: string, dirPath: string, query: string): Map<string, CatalogRow> {
  const map = new Map<string, CatalogRow>()
  if (!existsSync(dbPath)) return map
  const { db, schema } = openReadOnlyCatalog(dbPath)
  try {
    const pattern = `%${escapeLike(query.toLowerCase())}%`
    if (schema === 'dict') {
      const fullExpr = "CASE WHEN p.path = '' THEN f.name ELSE p.path || '/' || f.name END"
      let rows: Array<{
        parent: unknown
        name: unknown
        kind: unknown
        size: unknown
        mtime: unknown
      }>
      if (dirPath) {
        const [lo, hi] = slashPrefixRange(dirPath)
        rows = db
          .prepare(
            `SELECT p.path AS parent, f.name, f.kind, f.size, f.mtime
             FROM files f
             JOIN parents p ON p.id = f.parent_id
             WHERE (p.path = ? OR (p.path >= ? AND p.path < ?))
               AND lower(${fullExpr}) LIKE ? ESCAPE '\\'`
          )
          .all(dirPath, lo, hi, pattern) as typeof rows
      } else {
        rows = db
          .prepare(
            `SELECT p.path AS parent, f.name, f.kind, f.size, f.mtime
             FROM files f
             JOIN parents p ON p.id = f.parent_id
             WHERE lower(${fullExpr}) LIKE ? ESCAPE '\\'`
          )
          .all(pattern) as typeof rows
      }
      for (const r of rows) {
        const parent = decodeText(r.parent)
        const name = decodeText(r.name)
        const p = joinRelPath(parent, name)
        map.set(p, {
          parent,
          name,
          path: p,
          kind: normalizeEntryKind(decodeText(r.kind)),
          size: typeof r.size === 'number' ? r.size : null,
          mtime: typeof r.mtime === 'number' ? r.mtime : null
        })
      }
    } else if (schema === 'normalized') {
      const rows = (
        dirPath
          ? db
              .prepare(
                `SELECT parent, name, path, kind, size, mtime FROM files
                 WHERE (parent = ? OR path LIKE ? ESCAPE '\\')
                   AND lower(path) LIKE ? ESCAPE '\\'`
              )
              .all(dirPath, `${escapeLike(dirPath)}/%`, pattern)
          : db
              .prepare(
                `SELECT parent, name, path, kind, size, mtime FROM files
                 WHERE lower(path) LIKE ? ESCAPE '\\'`
              )
              .all(pattern)
      ) as Array<{
        parent: unknown
        name: unknown
        path: unknown
        kind: unknown
        size: unknown
        mtime: unknown
      }>
      for (const r of rows) {
        const p = decodeText(r.path)
        map.set(p, {
          parent: decodeText(r.parent),
          name: decodeText(r.name),
          path: p,
          kind: normalizeEntryKind(decodeText(r.kind)),
          size: typeof r.size === 'number' ? r.size : null,
          mtime: typeof r.mtime === 'number' ? r.mtime : null
        })
      }
    } else {
      const qLower = query.toLowerCase()
      const rows = db.prepare('SELECT parent, name, kind FROM files').all() as Array<{
        parent: unknown
        name: unknown
        kind: unknown
      }>
      for (const r of rows) {
        const parent = decodeText(r.parent)
        const name = decodeText(r.name)
        const fullPath = joinRelPath(parent, name)
        if (dirPath && fullPath !== dirPath && !fullPath.startsWith(`${dirPath}/`)) {
          continue
        }
        if (!fullPath.toLowerCase().includes(qLower)) continue
        map.set(fullPath, {
          parent,
          name,
          path: fullPath,
          kind: normalizeEntryKind(decodeText(r.kind)),
          size: null,
          mtime: null
        })
      }
    }
  } finally {
    db.close()
  }
  return map
}

export function findSnapshotDbPath(catalogDir: string, snapshot: SnapshotSummary): string | null {
  const candidates = [
    path.join(catalogDir, 'snapshots', `${snapshot.point}.sqlite`),
    path.join(catalogDir, 'snapshots', `${snapshot.version}.sqlite`),
    path.join(catalogDir, `${snapshot.point}.sqlite`),
    path.join(catalogDir, `${snapshot.version}.sqlite`)
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return null
}

/**
 * Shared SQLite keyless catalog browser supporting dict, N-1 normalized, and legacy-blob schemas,
 * LIKE search, 200-row indexed pagination, explicit unindexed honesty, and `onlyChanged` diffing.
 */
export function browseCatalogSqlite(options: {
  catalogDir: string
  snapshot: SnapshotSummary
  compareSnapshot?: SnapshotSummary | null
  req: BrowseRequest
  approximate?: boolean
}): BrowseResponse {
  const { catalogDir, snapshot, compareSnapshot, req, approximate } = options
  const dirPath = validateRelativePath(req.path ?? '', { allowRoot: true })
  const limit = Math.min(MAX_BROWSE_LIMIT, Math.max(1, req.limit ?? DEFAULT_BROWSE_LIMIT))
  const offset = req.cursor ? Math.max(0, Number.parseInt(req.cursor, 10) || 0) : 0
  const query = typeof req.query === 'string' ? req.query.trim() : ''
  const onlyChanged = Boolean(req.onlyChanged)

  const dbPath = findSnapshotDbPath(catalogDir, snapshot)
  if (!dbPath) {
    return {
      point: snapshot.point,
      path: dirPath,
      entries: [],
      totalCount: 0,
      nextCursor: null,
      metadataComplete: false,
      indexed: false,
      state: 'unindexed',
      errorCode: 'SNAPSHOT_UNINDEXED',
      reason: `Snapshot "${snapshot.point}" is not indexed on disk; materialize its catalog before browsing.`,
      ...(approximate !== undefined ? { approximate } : {})
    }
  }

  let prevMap: Map<string, CatalogRow> | null = null
  let prevPathForRollup: string | null = null
  if (compareSnapshot) {
    const prevPath = findSnapshotDbPath(catalogDir, compareSnapshot)
    if (!prevPath) {
      if (onlyChanged) {
        return {
          point: snapshot.point,
          path: dirPath,
          entries: [],
          totalCount: 0,
          nextCursor: null,
          metadataComplete: false,
          indexed: false,
          state: 'unindexed',
          errorCode: 'COMPARE_SNAPSHOT_UNINDEXED',
          reason: `Comparison snapshot "${compareSnapshot.point}" is not indexed on disk; cannot compute onlyChanged diff.`,
          ...(approximate !== undefined ? { approximate } : {})
        }
      }
    } else {
      prevPathForRollup = prevPath
      prevMap = query
        ? loadMatchingRowsMap(prevPath, dirPath, query)
        : loadDirectChildrenMap(prevPath, dirPath)
    }
  }

  const pairMetadataComplete = Boolean(snapshot.metadataComplete && (compareSnapshot?.metadataComplete ?? true))
  const subtreeRollup =
    !onlyChanged && !query && prevPathForRollup
      ? getSubtreeChangeRollup(prevPathForRollup, dbPath, pairMetadataComplete)
      : null

  const { db, schema } = openReadOnlyCatalog(dbPath)
  try {
    if (query) {
      // Zero-copy read-only mmap eliminates ~50k pread() syscalls on 1M+ row searches;
      // unmapped immediately when `db.close()` runs in `finally`.
      try {
        db.exec('PRAGMA mmap_size = 536870912')
      } catch {
        // Ignore on environments that restrict mmap
      }
    }
    const hasMetadataCols = schema === 'dict' || schema === 'normalized'

    // Fast SQL-paginated path when not filtering by onlyChanged
    if (!onlyChanged && schema === 'dict') {
      if (!query) {
        const parentRow = db
          .prepare('SELECT id FROM parents WHERE path = ? LIMIT 1')
          .get(dirPath) as { id: number } | undefined
        if (!parentRow) {
          return {
            point: snapshot.point,
            path: dirPath,
            entries: [],
            totalCount: 0,
            nextCursor: null,
            metadataComplete: snapshot.metadataComplete,
            indexed: true,
            state: 'indexed',
            ...(approximate !== undefined ? { approximate } : {})
          }
        }
        const countRow = db
          .prepare('SELECT COUNT(*) AS cnt FROM files WHERE parent_id = ?')
          .get(parentRow.id) as { cnt: number }
        const rows = db
          .prepare(
            `SELECT name, kind, size, mtime FROM files
             WHERE parent_id = ?
             ORDER BY (kind = 'dir') DESC, name ASC
             LIMIT ? OFFSET ?`
          )
          .all(parentRow.id, limit, offset) as Array<{
          name: unknown
          kind: unknown
          size: unknown
          mtime: unknown
        }>
        const entries: BrowseEntry[] = rows.map((r) => {
          const name = decodeText(r.name)
          const cur: CatalogRow = {
            parent: dirPath,
            name,
            path: joinRelPath(dirPath, name),
            kind: normalizeEntryKind(decodeText(r.kind)),
            size: typeof r.size === 'number' ? r.size : null,
            mtime: typeof r.mtime === 'number' ? r.mtime : null
          }
          return toBrowseEntry(cur, prevMap, subtreeRollup)
        })
        const allCurrentDirectPaths =
          offset === 0 && entries.length >= countRow.cnt
            ? new Set(entries.map((e) => e.path))
            : new Set(
                (
                  db
                    .prepare('SELECT name FROM files WHERE parent_id = ?')
                    .all(parentRow.id) as Array<{ name: unknown }>
                ).map((r) => joinRelPath(dirPath, decodeText(r.name)))
              )
        const changedChildren = buildChangedChildrenSummary(
          dirPath,
          entries,
          allCurrentDirectPaths,
          prevMap,
          subtreeRollup
        )
        const nextCursor = offset + entries.length < countRow.cnt ? String(offset + entries.length) : null
        return {
          point: snapshot.point,
          path: dirPath,
          entries,
          ...(changedChildren.length > 0 ? { changedChildren } : {}),
          totalCount: countRow.cnt,
          nextCursor,
          metadataComplete: snapshot.metadataComplete,
          indexed: true,
          state: 'indexed',
          ...(approximate !== undefined ? { approximate } : {})
        }
      }

      // Dict schema search with fast single-pass optimization:
      // 1. When `query` has no '/', matching `p.path || '/' || f.name` is mathematically
      //    equivalent to matching `parents.path` (tiny table) OR `files.name` (avoiding
      //    1M+ JOIN lookups and string concatenations on non-matching rows).
      // 2. Fetch `limit + 1` rows first so selective queries (< limit hits) never scan twice for COUNT(*).
      const qLower = query.toLowerCase()
      const pattern = `%${escapeLike(qLower)}%`
      const fullExpr = "CASE WHEN p.path = '' THEN f.name ELSE p.path || '/' || f.name END"
      let totalCount: number
      let rows: Array<{
        parent: unknown
        name: unknown
        kind: unknown
        size: unknown
        mtime: unknown
      }>
      if (dirPath) {
        const [lo, hi] = slashPrefixRange(dirPath)
        const rawRows = db
          .prepare(
            `SELECT p.path AS parent, f.name, f.kind, f.size, f.mtime
             FROM files f
             JOIN parents p ON p.id = f.parent_id
             WHERE (p.path = ? OR (p.path >= ? AND p.path < ?))
               AND lower(${fullExpr}) LIKE ? ESCAPE '\\'
             ORDER BY (f.kind = 'dir') DESC, p.path ASC, f.name ASC
             LIMIT ? OFFSET ?`
          )
          .all(dirPath, lo, hi, pattern, limit + 1, offset) as typeof rows
        if (rawRows.length <= limit) {
          rows = rawRows
          totalCount = offset + rawRows.length
        } else {
          rows = rawRows.slice(0, limit)
          totalCount = (
            db
              .prepare(
                `SELECT COUNT(*) AS cnt FROM files f
                 JOIN parents p ON p.id = f.parent_id
                 WHERE (p.path = ? OR (p.path >= ? AND p.path < ?))
                   AND lower(${fullExpr}) LIKE ? ESCAPE '\\'`
              )
              .get(dirPath, lo, hi, pattern) as { cnt: number }
          ).cnt
        }
      } else if (!qLower.includes('/')) {
        // Check matching parent directories first (small dictionary table)
        const matchingParents = db
          .prepare(`SELECT id FROM parents WHERE lower(path) LIKE ? ESCAPE '\\'`)
          .all(pattern) as Array<{ id: number }>

        const parentMatchSql =
          matchingParents.length > 0
            ? `SELECT f.parent_id, f.name, f.kind, f.size, f.mtime FROM files f
               WHERE lower(f.name) LIKE ? ESCAPE '\\'
               UNION
               SELECT f.parent_id, f.name, f.kind, f.size, f.mtime FROM files f
               WHERE f.parent_id IN (${matchingParents.map(() => '?').join(',')})`
            : `SELECT f.parent_id, f.name, f.kind, f.size, f.mtime FROM files f
               WHERE lower(f.name) LIKE ? ESCAPE '\\'`
        const matchParams: Array<string | number> =
          matchingParents.length > 0
            ? [pattern, ...matchingParents.map((p) => p.id)]
            : [pattern]

        const rawRows = db
          .prepare(
            `WITH matched AS (${parentMatchSql})
             SELECT p.path AS parent, m.name, m.kind, m.size, m.mtime
             FROM matched m
             JOIN parents p ON p.id = m.parent_id
             ORDER BY (m.kind = 'dir') DESC, p.path ASC, m.name ASC
             LIMIT ? OFFSET ?`
          )
          .all(...matchParams, limit + 1, offset) as typeof rows

        if (rawRows.length <= limit) {
          rows = rawRows
          totalCount = offset + rawRows.length
        } else {
          rows = rawRows.slice(0, limit)
          totalCount = (
            db
              .prepare(`WITH matched AS (${parentMatchSql}) SELECT COUNT(*) AS cnt FROM matched`)
              .get(...matchParams) as { cnt: number }
          ).cnt
        }
      } else {
        const rawRows = db
          .prepare(
            `SELECT p.path AS parent, f.name, f.kind, f.size, f.mtime
             FROM files f
             JOIN parents p ON p.id = f.parent_id
             WHERE lower(${fullExpr}) LIKE ? ESCAPE '\\'
             ORDER BY (f.kind = 'dir') DESC, p.path ASC, f.name ASC
             LIMIT ? OFFSET ?`
          )
          .all(pattern, limit + 1, offset) as typeof rows
        if (rawRows.length <= limit) {
          rows = rawRows
          totalCount = offset + rawRows.length
        } else {
          rows = rawRows.slice(0, limit)
          totalCount = (
            db
              .prepare(
                `SELECT COUNT(*) AS cnt FROM files f
                 JOIN parents p ON p.id = f.parent_id
                 WHERE lower(${fullExpr}) LIKE ? ESCAPE '\\'`
              )
              .get(pattern) as { cnt: number }
          ).cnt
        }
      }
      const entries = rows.map((r) => {
        const parent = decodeText(r.parent)
        const name = decodeText(r.name)
        return toBrowseEntry(
          {
            parent,
            name,
            path: joinRelPath(parent, name),
            kind: normalizeEntryKind(decodeText(r.kind)),
            size: typeof r.size === 'number' ? r.size : null,
            mtime: typeof r.mtime === 'number' ? r.mtime : null
          },
          prevMap
        )
      })
      const nextCursor = offset + entries.length < totalCount ? String(offset + entries.length) : null
      return {
        point: snapshot.point,
        path: dirPath,
        entries,
        totalCount,
        nextCursor,
        metadataComplete: snapshot.metadataComplete,
        indexed: true,
        state: 'indexed',
        ...(approximate !== undefined ? { approximate } : {})
      }
    }

    if (!onlyChanged && schema === 'normalized') {
      if (!query) {
        const countRow = db
          .prepare('SELECT COUNT(*) AS cnt FROM files WHERE parent = ?')
          .get(dirPath) as { cnt: number }
        const rows = db
          .prepare(
            `SELECT parent, name, path, kind, size, mtime FROM files
             WHERE parent = ?
             ORDER BY (kind = 'dir') DESC, name ASC
             LIMIT ? OFFSET ?`
          )
          .all(dirPath, limit, offset) as Array<{
          parent: unknown
          name: unknown
          path: unknown
          kind: unknown
          size: unknown
          mtime: unknown
        }>
        const entries: BrowseEntry[] = rows.map((r) => {
          const cur: CatalogRow = {
            parent: decodeText(r.parent),
            name: decodeText(r.name),
            path: decodeText(r.path),
            kind: normalizeEntryKind(decodeText(r.kind)),
            size: typeof r.size === 'number' ? r.size : null,
            mtime: typeof r.mtime === 'number' ? r.mtime : null
          }
          return toBrowseEntry(cur, prevMap, subtreeRollup)
        })
        const allCurrentDirectPaths =
          offset === 0 && entries.length >= countRow.cnt
            ? new Set(entries.map((e) => e.path))
            : new Set(
                (
                  db
                    .prepare('SELECT path FROM files WHERE parent = ?')
                    .all(dirPath) as Array<{ path: unknown }>
                ).map((r) => decodeText(r.path))
              )
        const changedChildren = buildChangedChildrenSummary(
          dirPath,
          entries,
          allCurrentDirectPaths,
          prevMap,
          subtreeRollup
        )
        const nextCursor = offset + entries.length < countRow.cnt ? String(offset + entries.length) : null
        return {
          point: snapshot.point,
          path: dirPath,
          entries,
          ...(changedChildren.length > 0 ? { changedChildren } : {}),
          totalCount: countRow.cnt,
          nextCursor,
          metadataComplete: snapshot.metadataComplete,
          indexed: true,
          state: 'indexed',
          ...(approximate !== undefined ? { approximate } : {})
        }
      }

      const hasAsciiLetter = /[A-Za-z]/.test(query)
      const pattern = `%${escapeLike(query.toLowerCase())}%`
      const matchClause = hasAsciiLetter ? "path LIKE ? ESCAPE '\\'" : 'instr(path, ?) > 0'
      const matchArg = hasAsciiLetter ? pattern : query
      let totalCount: number
      let rows: Array<{
        parent: unknown
        name: unknown
        path: unknown
        kind: unknown
        size: unknown
        mtime: unknown
      }>
      if (dirPath) {
        const prefixPattern = `${escapeLike(dirPath)}/%`
        const rawRows = db
          .prepare(
            `SELECT parent, name, path, kind, size, mtime FROM files
             WHERE (parent = ? OR path LIKE ? ESCAPE '\\')
               AND ${matchClause}
             ORDER BY (kind = 'dir') DESC, path ASC
             LIMIT ? OFFSET ?`
          )
          .all(dirPath, prefixPattern, matchArg, limit + 1, offset) as typeof rows
        if (rawRows.length <= limit) {
          rows = rawRows
          totalCount = offset + rawRows.length
        } else {
          rows = rawRows.slice(0, limit)
          totalCount = (
            db
              .prepare(
                `SELECT COUNT(*) AS cnt FROM files
                 WHERE (parent = ? OR path LIKE ? ESCAPE '\\')
                   AND ${matchClause}`
              )
              .get(dirPath, prefixPattern, matchArg) as { cnt: number }
          ).cnt
        }
      } else {
        const rawRows = db
          .prepare(
            `SELECT parent, name, path, kind, size, mtime FROM files
             WHERE ${matchClause}
             ORDER BY (kind = 'dir') DESC, path ASC
             LIMIT ? OFFSET ?`
          )
          .all(matchArg, limit + 1, offset) as typeof rows
        if (rawRows.length <= limit) {
          rows = rawRows
          totalCount = offset + rawRows.length
        } else {
          rows = rawRows.slice(0, limit)
          totalCount = (
            db
              .prepare(
                `SELECT COUNT(*) AS cnt FROM files
                 WHERE ${matchClause}`
              )
              .get(matchArg) as { cnt: number }
          ).cnt
        }
      }
      const entries = rows.map((r) =>
        toBrowseEntry(
          {
            parent: decodeText(r.parent),
            name: decodeText(r.name),
            path: decodeText(r.path),
            kind: normalizeEntryKind(decodeText(r.kind)),
            size: typeof r.size === 'number' ? r.size : null,
            mtime: typeof r.mtime === 'number' ? r.mtime : null
          },
          prevMap
        )
      )
      const nextCursor = offset + entries.length < totalCount ? String(offset + entries.length) : null
      return {
        point: snapshot.point,
        path: dirPath,
        entries,
        totalCount,
        nextCursor,
        metadataComplete: snapshot.metadataComplete,
        indexed: true,
        state: 'indexed',
        ...(approximate !== undefined ? { approximate } : {})
      }
    }

    // Filtered (`onlyChanged`) or legacy-blob browse
    const candidatesMap = query
      ? loadMatchingRowsMap(dbPath, dirPath, query)
      : loadDirectChildrenMap(dbPath, dirPath)
    const candidates = [...candidatesMap.values()].sort((a, b) => {
      const ad = a.kind === 'dir' ? 0 : 1
      const bd = b.kind === 'dir' ? 0 : 1
      if (ad !== bd) return ad - bd
      return query ? a.path.localeCompare(b.path) : a.name.localeCompare(b.name)
    })

    let entries = candidates.map((row) => toBrowseEntry(row, prevMap))
    if (onlyChanged && prevMap) {
      entries = entries.filter((e) => e.change && e.change !== 'unchanged')
    }
    const totalCount = entries.length
    const page = entries.slice(offset, offset + limit)
    const nextCursor = offset + page.length < totalCount ? String(offset + page.length) : null

    return {
      point: snapshot.point,
      path: dirPath,
      entries: page,
      totalCount,
      nextCursor,
      metadataComplete: snapshot.metadataComplete && hasMetadataCols,
      indexed: true,
      state: 'indexed',
      ...(approximate !== undefined ? { approximate } : {})
    }
  } finally {
    db.close()
  }
}

const SUBTREE_ROLLUP_CACHE_MAX = 8
const SUBTREE_ROLLUP_CACHE = new Map<string, Map<string, SubtreeChangeSummary>>()

function addRollupToAncestors(
  rollup: Map<string, SubtreeChangeSummary>,
  parentPath: string,
  added: number,
  modified: number,
  deleted: number,
  metadataComplete: boolean
): void {
  if (!parentPath || (added === 0 && modified === 0 && deleted === 0)) return
  const parts = parentPath.split('/')
  let acc = ''
  for (let i = 0; i < parts.length; i++) {
    acc = i === 0 ? parts[0] : `${acc}/${parts[i]}`
    let cur = rollup.get(acc)
    if (!cur) {
      cur = { added: 0, modified: metadataComplete ? 0 : null, deleted: 0 }
      rollup.set(acc, cur)
    }
    cur.added += added
    if (metadataComplete && cur.modified !== null) {
      cur.modified += modified
    }
    cur.deleted += deleted
  }
}

function getSubtreeChangeRollup(
  fromDbPath: string,
  toDbPath: string,
  metadataComplete: boolean
): Map<string, SubtreeChangeSummary> | null {
  let cacheKey: string
  try {
    const stA = statSync(fromDbPath)
    const stB = statSync(toDbPath)
    cacheKey = `${fromDbPath}:${stA.mtimeMs}:${stA.size}::${toDbPath}:${stB.mtimeMs}:${stB.size}::${metadataComplete ? '1' : '0'}`
  } catch {
    return null
  }

  const cached = SUBTREE_ROLLUP_CACHE.get(cacheKey)
  if (cached) {
    // Refresh LRU order
    SUBTREE_ROLLUP_CACHE.delete(cacheKey)
    SUBTREE_ROLLUP_CACHE.set(cacheKey, cached)
    return cached
  }

  const rollup = new Map<string, SubtreeChangeSummary>()
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA temp_store = MEMORY')
    db.prepare('ATTACH DATABASE ? AS before_db').run(fromDbPath)
    db.prepare('ATTACH DATABASE ? AS after_db').run(toDbPath)
    try {
      db.exec('PRAGMA before_db.mmap_size = 268435456; PRAGMA after_db.mmap_size = 268435456;')
    } catch {
      // Optional optimization
    }

    const beforeSchema = detectCatalogSchema(db, 'before_db')
    const afterSchema = detectCatalogSchema(db, 'after_db')
    const bKindExpr = sqlNormKind('b.kind')
    const aKindExpr = sqlNormKind('a.kind')

    if (beforeSchema === 'dict' && afterSchema === 'dict') {
      const beforeCols = (
        db.prepare('SELECT name FROM before_db.pragma_table_info(\'parents\')').all() as Array<{ name: string }>
      ).map((c) => c.name)
      const afterCols = (
        db.prepare('SELECT name FROM after_db.pragma_table_info(\'parents\')').all() as Array<{ name: string }>
      ).map((c) => c.name)
      const hasDirHash =
        beforeCols.includes('dir_hash') &&
        afterCols.includes('dir_hash') &&
        Boolean(
          (db.prepare('SELECT EXISTS(SELECT 1 FROM before_db.parents WHERE dir_hash != 0 LIMIT 1) AS h').get() as { h: number }).h
        ) &&
        Boolean(
          (db.prepare('SELECT EXISTS(SELECT 1 FROM after_db.parents WHERE dir_hash != 0 LIMIT 1) AS h').get() as { h: number }).h
        )

      if (hasDirHash) {
        db.exec(`
          CREATE TEMP TABLE changed_parents(b_id INTEGER, a_id INTEGER, path TEXT NOT NULL);
          INSERT INTO changed_parents(b_id, a_id, path)
            SELECT bp.id, ap.id, bp.path
            FROM before_db.parents bp
            LEFT JOIN after_db.parents ap ON ap.path = bp.path
            WHERE ap.id IS NULL OR bp.dir_hash != ap.dir_hash;
          INSERT INTO changed_parents(b_id, a_id, path)
            SELECT NULL, ap.id, ap.path
            FROM after_db.parents ap
            LEFT JOIN before_db.parents bp ON bp.path = ap.path
            WHERE bp.id IS NULL;
        `)

        const addedRows = db
          .prepare(
            `SELECT m.path, COUNT(*) AS cnt
             FROM changed_parents m
             JOIN after_db.files a ON a.parent_id = m.a_id
             LEFT JOIN before_db.files b ON m.b_id IS NOT NULL AND b.parent_id = m.b_id AND b.name = a.name
             WHERE m.a_id IS NOT NULL AND b.name IS NULL AND m.path != ''
             GROUP BY m.path`
          )
          .all() as Array<{ path: string; cnt: number }>
        for (const r of addedRows) {
          addRollupToAncestors(rollup, decodeText(r.path), r.cnt, 0, 0, metadataComplete)
        }

        const delModRows = db
          .prepare(
            `SELECT
               m.path,
               SUM(CASE WHEN a.name IS NULL THEN 1 ELSE 0 END) AS del_cnt,
               SUM(CASE WHEN a.name IS NOT NULL THEN 1 ELSE 0 END) AS mod_cnt
             FROM changed_parents m
             JOIN before_db.files b ON b.parent_id = m.b_id
             LEFT JOIN after_db.files a ON m.a_id IS NOT NULL AND a.parent_id = m.a_id AND a.name = b.name
             WHERE m.b_id IS NOT NULL AND m.path != ''
               AND (a.name IS NULL
                 OR ${bKindExpr} != ${aKindExpr}
                 OR (b.size IS NOT NULL AND a.size IS NOT NULL AND b.size != a.size)
                 OR (b.mtime IS NOT NULL AND a.mtime IS NOT NULL AND b.mtime != a.mtime))
             GROUP BY m.path`
          )
          .all() as Array<{ path: string; del_cnt: number; mod_cnt: number }>
        for (const r of delModRows) {
          addRollupToAncestors(
            rollup,
            decodeText(r.path),
            0,
            metadataComplete ? r.mod_cnt : 0,
            r.del_cnt,
            metadataComplete
          )
        }
      } else {
        const isLarge =
          (db.prepare('SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM after_db.files LIMIT 50001)').get() as { cnt: number }).cnt > 50_000
        if (isLarge) return null
        const addedRows = db
          .prepare(
            `SELECT ap.path, COUNT(*) AS cnt
             FROM after_db.files a
             JOIN after_db.parents ap ON ap.id = a.parent_id
             LEFT JOIN before_db.parents bp ON bp.path = ap.path
             LEFT JOIN before_db.files b ON bp.id IS NOT NULL AND b.parent_id = bp.id AND b.name = a.name
             WHERE ap.path != '' AND b.name IS NULL
             GROUP BY ap.path`
          )
          .all() as Array<{ path: string; cnt: number }>
        for (const r of addedRows) {
          addRollupToAncestors(rollup, decodeText(r.path), r.cnt, 0, 0, metadataComplete)
        }
        const delModRows = db
          .prepare(
            `SELECT
               bp.path,
               SUM(CASE WHEN a.name IS NULL THEN 1 ELSE 0 END) AS del_cnt,
               SUM(CASE WHEN a.name IS NOT NULL THEN 1 ELSE 0 END) AS mod_cnt
             FROM before_db.files b
             JOIN before_db.parents bp ON bp.id = b.parent_id
             LEFT JOIN after_db.parents ap ON ap.path = bp.path
             LEFT JOIN after_db.files a ON ap.id IS NOT NULL AND a.parent_id = ap.id AND a.name = b.name
             WHERE bp.path != ''
               AND (a.name IS NULL
                 OR ${bKindExpr} != ${aKindExpr}
                 OR (b.size IS NOT NULL AND a.size IS NOT NULL AND b.size != a.size)
                 OR (b.mtime IS NOT NULL AND a.mtime IS NOT NULL AND b.mtime != a.mtime))
             GROUP BY bp.path`
          )
          .all() as Array<{ path: string; del_cnt: number; mod_cnt: number }>
        for (const r of delModRows) {
          addRollupToAncestors(
            rollup,
            decodeText(r.path),
            0,
            metadataComplete ? r.mod_cnt : 0,
            r.del_cnt,
            metadataComplete
          )
        }
      }
    } else if (beforeSchema === 'normalized' && afterSchema === 'normalized') {
      const isLarge =
        (db.prepare('SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM after_db.files LIMIT 50001)').get() as { cnt: number }).cnt > 50_000
      if (isLarge) return null
      const addedRows = db
        .prepare(
          `SELECT a.parent AS path, COUNT(*) AS cnt
           FROM after_db.files a
           LEFT JOIN before_db.files b ON b.parent = a.parent AND b.name = a.name
           WHERE a.parent != '' AND b.name IS NULL
           GROUP BY a.parent`
        )
        .all() as Array<{ path: string; cnt: number }>
      for (const r of addedRows) {
        addRollupToAncestors(rollup, decodeText(r.path), r.cnt, 0, 0, metadataComplete)
      }
      const delModRows = db
        .prepare(
          `SELECT
             b.parent AS path,
             SUM(CASE WHEN a.name IS NULL THEN 1 ELSE 0 END) AS del_cnt,
             SUM(CASE WHEN a.name IS NOT NULL THEN 1 ELSE 0 END) AS mod_cnt
           FROM before_db.files b
           LEFT JOIN after_db.files a ON a.parent = b.parent AND a.name = b.name
           WHERE b.parent != ''
             AND (a.name IS NULL
               OR (b.kind != a.kind AND ${bKindExpr} != ${aKindExpr})
               OR (b.size IS NOT NULL AND a.size IS NOT NULL AND b.size != a.size)
               OR (b.mtime IS NOT NULL AND a.mtime IS NOT NULL AND b.mtime != a.mtime))
           GROUP BY b.parent`
        )
        .all() as Array<{ path: string; del_cnt: number; mod_cnt: number }>
      for (const r of delModRows) {
        addRollupToAncestors(
          rollup,
          decodeText(r.path),
          0,
          metadataComplete ? r.mod_cnt : 0,
          r.del_cnt,
          metadataComplete
        )
      }
    } else {
      return null
    }
  } catch {
    return null
  } finally {
    db.close()
  }

  if (SUBTREE_ROLLUP_CACHE.size >= SUBTREE_ROLLUP_CACHE_MAX) {
    const oldestKey = SUBTREE_ROLLUP_CACHE.keys().next().value
    if (oldestKey !== undefined) SUBTREE_ROLLUP_CACHE.delete(oldestKey)
  }
  SUBTREE_ROLLUP_CACHE.set(cacheKey, rollup)
  return rollup
}

function buildChangedChildrenSummary(
  dirPath: string,
  entries: BrowseEntry[],
  allCurrentDirectPaths: Set<string>,
  prevMap: Map<string, CatalogRow> | null,
  subtreeRollup: Map<string, SubtreeChangeSummary> | null
): BrowseChangedChildSummary[] {
  const seen = new Set<string>()
  const list: Array<{ item: BrowseChangedChildSummary; weight: number }> = []

  const addItem = (item: BrowseChangedChildSummary) => {
    if (seen.has(item.path)) return
    const sc = item.subtreeChanges
    const subTotal = sc ? sc.added + (sc.modified ?? 0) + sc.deleted : 0
    const directChanged = Boolean(item.change && item.change !== 'unchanged')
    if (!directChanged && subTotal === 0) return
    seen.add(item.path)
    list.push({ item, weight: subTotal + (directChanged ? 1 : 0) })
  }

  for (const e of entries) {
    addItem({
      name: e.name,
      path: e.path,
      kind: e.kind,
      ...(e.change ? { change: e.change } : {}),
      ...(e.subtreeChanges ? { subtreeChanges: e.subtreeChanges } : {})
    })
  }

  // Also include changed direct child directories that may fall outside current pagination page
  if (subtreeRollup) {
    const prefix = dirPath ? `${dirPath}/` : ''
    for (const [p, sc] of subtreeRollup.entries()) {
      if (prefix && !p.startsWith(prefix)) continue
      const rest = prefix ? p.slice(prefix.length) : p
      if (!rest || rest.includes('/')) continue
      addItem({
        name: rest,
        path: p,
        kind: 'dir',
        subtreeChanges: sc
      })
    }
  }

  // Also include direct children genuinely deleted since previous snapshot (compared against full dir listing)
  if (prevMap) {
    for (const [p, row] of prevMap.entries()) {
      if (row.parent !== dirPath || allCurrentDirectPaths.has(p) || seen.has(p)) continue
      const sc = subtreeRollup?.get(p)
      addItem({
        name: row.name,
        path: p,
        kind: row.kind,
        change: 'deleted',
        ...(sc ? { subtreeChanges: sc } : {})
      })
    }
  }

  list.sort((a, b) => b.weight - a.weight || a.item.name.localeCompare(b.item.name))
  return list.slice(0, 12).map((x) => x.item)
}

function toBrowseEntry(
  cur: CatalogRow,
  prevMap: Map<string, CatalogRow> | null,
  subtreeRollup?: Map<string, SubtreeChangeSummary> | null
): BrowseEntry {
  let change: ChangeKind | 'unchanged' | undefined
  if (prevMap) {
    const prev = prevMap.get(cur.path)
    if (!prev) {
      change = 'added'
    } else if (
      prev.kind !== cur.kind ||
      (cur.size !== null && prev.size !== null && cur.size !== prev.size) ||
      (cur.mtime !== null && prev.mtime !== null && cur.mtime !== prev.mtime)
    ) {
      change = 'modified'
    } else {
      change = 'unchanged'
    }
  }
  const rawSubtree = cur.kind === 'dir' ? subtreeRollup?.get(cur.path) : undefined
  const subtreeChanges =
    rawSubtree && (rawSubtree.added > 0 || (rawSubtree.modified ?? 0) > 0 || rawSubtree.deleted > 0)
      ? rawSubtree
      : undefined
  return {
    name: cur.name,
    path: cur.path,
    kind: cur.kind,
    ...(cur.size !== null ? { size: cur.size } : {}),
    ...(cur.mtime !== null ? { mtime: cur.mtime } : {}),
    ...(change !== undefined ? { change } : {}),
    ...(subtreeChanges ? { subtreeChanges } : {})
  }
}

/**
 * Executes snapshot set-difference directly inside SQLite via `ATTACH DATABASE`,
 * avoiding JS-heap full-table Maps so million-row diffs stay < 2s and < 120 MB RSS delta.
 */
function executeSqlAttachedDiff(params: {
  fromDbPath: string
  toDbPath: string
  fromSnap: SnapshotSummary
  toSnap: SnapshotSummary
  pathPrefix: string
  query: string
  kinds: ChangeKind[] | null
  limit: number
  offset: number
}): DiffResponse {
  const { fromDbPath, toDbPath, fromSnap, toSnap, pathPrefix, query, kinds, limit, offset } = params
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA temp_store = MEMORY')
    db.prepare('ATTACH DATABASE ? AS before_db').run(fromDbPath)
    db.prepare('ATTACH DATABASE ? AS after_db').run(toDbPath)
    try {
      db.exec('PRAGMA before_db.mmap_size = 268435456; PRAGMA after_db.mmap_size = 268435456;')
    } catch {
      // mmap_size is an optional read-only optimization
    }

    const beforeSchema = detectCatalogSchema(db, 'before_db')
    const afterSchema = detectCatalogSchema(db, 'after_db')

    db.exec(`
      CREATE TABLE diff_results(
        path TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        change TEXT NOT NULL,
        before_size INTEGER,
        after_size INTEGER,
        before_mtime INTEGER,
        after_mtime INTEGER
      )
    `)

    const queryLike = query ? `%${escapeLike(query.toLowerCase())}%` : null
    let precomputedEitherHasNull: boolean | null = null
    const { parent: prefixParent, name: prefixName } = pathPrefix
      ? splitParentName(pathPrefix)
      : { parent: '', name: '' }
    const [prefixLo, prefixHi] = pathPrefix ? slashPrefixRange(pathPrefix) : ['', '']

    if (beforeSchema === 'dict' && afterSchema === 'dict') {
      const bPathExpr = "CASE WHEN m.path = '' THEN b.name ELSE m.path || '/' || b.name END"
      const aPathExpr = "CASE WHEN m.path = '' THEN a.name ELSE m.path || '/' || a.name END"
      const bKindExpr = sqlNormKind('b.kind')
      const aKindExpr = sqlNormKind('a.kind')

      const p1Conds: string[] = [
        `(a.name IS NULL OR ${bKindExpr} != ${aKindExpr} OR (b.size IS NOT NULL AND a.size IS NOT NULL AND b.size != a.size) OR (b.mtime IS NOT NULL AND a.mtime IS NOT NULL AND b.mtime != a.mtime))`
      ]
      const p1Args: Array<string> = []
      if (pathPrefix) {
        p1Conds.push('((m.path = ? AND b.name = ?) OR m.path = ? OR (m.path >= ? AND m.path < ?))')
        p1Args.push(prefixParent, prefixName, pathPrefix, prefixLo, prefixHi)
      }
      if (queryLike) {
        p1Conds.push(`lower(${bPathExpr}) LIKE ? ESCAPE '\\'`)
        p1Args.push(queryLike)
      }

      const p2Conds: string[] = ['b.name IS NULL']
      const p2Args: Array<string> = []
      if (pathPrefix) {
        p2Conds.push('((m.path = ? AND a.name = ?) OR m.path = ? OR (m.path >= ? AND m.path < ?))')
        p2Args.push(prefixParent, prefixName, pathPrefix, prefixLo, prefixHi)
      }
      if (queryLike) {
        p2Conds.push(`lower(${aPathExpr}) LIKE ? ESCAPE '\\'`)
        p2Args.push(queryLike)
      }

      if (hasParentDirHash(db, 'before_db') && hasParentDirHash(db, 'after_db')) {
        // Merkle directory-hash fast path: skip all unchanged directories at O(parents)
        db.exec('CREATE TABLE changed_parents(b_id INTEGER, a_id INTEGER, path TEXT NOT NULL)')
        if (pathPrefix) {
          db.prepare(
            `INSERT INTO changed_parents(b_id, a_id, path)
             SELECT bp.id, ap.id, bp.path
             FROM before_db.parents bp
             LEFT JOIN after_db.parents ap ON ap.path = bp.path
             WHERE (bp.path = ? OR bp.path = ? OR (bp.path >= ? AND bp.path < ?))
               AND (ap.id IS NULL OR bp.dir_hash != ap.dir_hash)`
          ).run(prefixParent, pathPrefix, prefixLo, prefixHi)
          db.prepare(
            `INSERT INTO changed_parents(b_id, a_id, path)
             SELECT NULL, ap.id, ap.path
             FROM after_db.parents ap
             LEFT JOIN before_db.parents bp ON bp.path = ap.path
             WHERE (ap.path = ? OR ap.path = ? OR (ap.path >= ? AND ap.path < ?))
               AND bp.id IS NULL`
          ).run(prefixParent, pathPrefix, prefixLo, prefixHi)
        } else {
          db.exec(`
            INSERT INTO changed_parents(b_id, a_id, path)
            SELECT bp.id, ap.id, bp.path
            FROM before_db.parents bp
            LEFT JOIN after_db.parents ap ON ap.path = bp.path
            WHERE ap.id IS NULL OR bp.dir_hash != ap.dir_hash;

            INSERT INTO changed_parents(b_id, a_id, path)
            SELECT NULL, ap.id, ap.path
            FROM after_db.parents ap
            LEFT JOIN before_db.parents bp ON bp.path = ap.path
            WHERE bp.id IS NULL;
          `)
        }

        db.prepare(
          `INSERT INTO diff_results(path, name, kind, change, before_size, after_size, before_mtime, after_mtime)
           SELECT
             ${bPathExpr},
             b.name,
             CASE WHEN a.name IS NULL THEN ${bKindExpr} ELSE ${aKindExpr} END,
             CASE WHEN a.name IS NULL THEN 'deleted' ELSE 'modified' END,
             b.size,
             a.size,
             b.mtime,
             a.mtime
           FROM changed_parents m
           JOIN before_db.files b ON b.parent_id = m.b_id
           LEFT JOIN after_db.files a ON m.a_id IS NOT NULL AND a.parent_id = m.a_id AND a.name = b.name
           WHERE m.b_id IS NOT NULL AND ${p1Conds.join(' AND ')}`
        ).run(...p1Args)

        db.prepare(
          `INSERT INTO diff_results(path, name, kind, change, before_size, after_size, before_mtime, after_mtime)
           SELECT
             ${aPathExpr},
             a.name,
             ${aKindExpr},
             'added',
             NULL,
             a.size,
             NULL,
             a.mtime
           FROM changed_parents m
           JOIN after_db.files a ON a.parent_id = m.a_id
           LEFT JOIN before_db.files b ON m.b_id IS NOT NULL AND b.parent_id = m.b_id AND b.name = a.name
           WHERE m.a_id IS NOT NULL AND ${p2Conds.join(' AND ')}`
        ).run(...p2Args)
      } else {
        // Fallback for dict catalogs exported before dir_hash existed
        db.exec(`
          CREATE TABLE b_to_a(b_id INTEGER PRIMARY KEY, a_id INTEGER, path TEXT NOT NULL) WITHOUT ROWID;
          CREATE TABLE a_to_b(a_id INTEGER PRIMARY KEY, b_id INTEGER, path TEXT NOT NULL) WITHOUT ROWID;
        `)

        if (pathPrefix) {
          db.prepare(
            `INSERT INTO b_to_a(b_id, a_id, path)
             SELECT bp.id, ap.id, bp.path
             FROM before_db.parents bp
             LEFT JOIN after_db.parents ap ON ap.path = bp.path
             WHERE bp.path = ? OR bp.path = ? OR (bp.path >= ? AND bp.path < ?)`
          ).run(prefixParent, pathPrefix, prefixLo, prefixHi)
          db.prepare(
            `INSERT INTO a_to_b(a_id, b_id, path)
             SELECT ap.id, bp.id, ap.path
             FROM after_db.parents ap
             LEFT JOIN before_db.parents bp ON bp.path = ap.path
             WHERE ap.path = ? OR ap.path = ? OR (ap.path >= ? AND ap.path < ?)`
          ).run(prefixParent, pathPrefix, prefixLo, prefixHi)
        } else {
          db.exec(`
            INSERT INTO b_to_a(b_id, a_id, path)
            SELECT bp.id, ap.id, bp.path
            FROM before_db.parents bp
            LEFT JOIN after_db.parents ap ON ap.path = bp.path;

            INSERT INTO a_to_b(a_id, b_id, path)
            SELECT ap.id, bp.id, ap.path
            FROM after_db.parents ap
            LEFT JOIN before_db.parents bp ON bp.path = ap.path;
          `)
        }

        db.prepare(
          `INSERT INTO diff_results(path, name, kind, change, before_size, after_size, before_mtime, after_mtime)
           SELECT
             ${bPathExpr},
             b.name,
             CASE WHEN a.name IS NULL THEN ${bKindExpr} ELSE ${aKindExpr} END,
             CASE WHEN a.name IS NULL THEN 'deleted' ELSE 'modified' END,
             b.size,
             a.size,
             b.mtime,
             a.mtime
           FROM before_db.files b
           JOIN b_to_a m ON m.b_id = b.parent_id
           LEFT JOIN after_db.files a ON m.a_id IS NOT NULL AND a.parent_id = m.a_id AND a.name = b.name
           WHERE ${p1Conds.join(' AND ')}`
        ).run(...p1Args)

        db.prepare(
          `INSERT INTO diff_results(path, name, kind, change, before_size, after_size, before_mtime, after_mtime)
           SELECT
             ${aPathExpr},
             a.name,
             ${aKindExpr},
             'added',
             NULL,
             a.size,
             NULL,
             a.mtime
           FROM after_db.files a
           JOIN a_to_b m ON m.a_id = a.parent_id
           LEFT JOIN before_db.files b ON m.b_id IS NOT NULL AND b.parent_id = m.b_id AND b.name = a.name
           WHERE ${p2Conds.join(' AND ')}`
        ).run(...p2Args)
      }
    } else if (beforeSchema === 'normalized' && afterSchema === 'normalized') {
      const bKindExpr = sqlNormKind('b.kind')
      const aKindExpr = sqlNormKind('a.kind')

      const p1Conds: string[] = [
        `(a.name IS NULL OR (b.kind != a.kind AND ${bKindExpr} != ${aKindExpr}) OR (b.size IS NOT NULL AND a.size IS NOT NULL AND b.size != a.size) OR (b.mtime IS NOT NULL AND a.mtime IS NOT NULL AND b.mtime != a.mtime))`
      ]
      const p1Args: Array<string> = []
      if (pathPrefix) {
        p1Conds.push('((b.parent = ? AND b.name = ?) OR b.parent = ? OR (b.parent >= ? AND b.parent < ?))')
        p1Args.push(prefixParent, prefixName, pathPrefix, prefixLo, prefixHi)
      }
      if (queryLike) {
        p1Conds.push("lower(b.path) LIKE ? ESCAPE '\\'")
        p1Args.push(queryLike)
      }

      const p2Conds: string[] = ['b.name IS NULL']
      const p2Args: Array<string> = []
      if (pathPrefix) {
        p2Conds.push('((a.parent = ? AND a.name = ?) OR a.parent = ? OR (a.parent >= ? AND a.parent < ?))')
        p2Args.push(prefixParent, prefixName, pathPrefix, prefixLo, prefixHi)
      }
      if (queryLike) {
        p2Conds.push("lower(a.path) LIKE ? ESCAPE '\\'")
        p2Args.push(queryLike)
      }

      // For large N-1 normalized catalogs (> 50k rows without `parents.dir_hash`),
      // prune unchanged directories in a single sequential SQLite GROUP BY pass before
      // running exact per-file LEFT JOIN inside changed directories.
      const isLargeNormalized =
        !pathPrefix &&
        (db.prepare('SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM before_db.files LIMIT 50001)').get() as {
          cnt: number
        }).cnt > 50_000

      if (isLargeNormalized) {
        db.exec(`
          CREATE TEMP TABLE b_dir(
            parent TEXT PRIMARY KEY,
            cnt INTEGER,
            sc INTEGER,
            mc INTEGER,
            s1 INTEGER,
            m1 INTEGER
          ) WITHOUT ROWID;
          INSERT INTO b_dir
            SELECT parent, COUNT(*), COUNT(size), COUNT(mtime), SUM(size), SUM(mtime)
            FROM before_db.files GROUP BY parent;

          CREATE TEMP TABLE a_dir(
            parent TEXT PRIMARY KEY,
            cnt INTEGER,
            sc INTEGER,
            mc INTEGER,
            s1 INTEGER,
            m1 INTEGER
          ) WITHOUT ROWID;
          INSERT INTO a_dir
            SELECT parent, COUNT(*), COUNT(size), COUNT(mtime), SUM(size), SUM(mtime)
            FROM after_db.files GROUP BY parent;

          CREATE TEMP TABLE changed_p(parent TEXT PRIMARY KEY) WITHOUT ROWID;
          INSERT INTO changed_p
            SELECT b.parent FROM b_dir b
            LEFT JOIN a_dir a ON a.parent = b.parent
            WHERE a.parent IS NULL
               OR a.cnt != b.cnt
               OR a.sc != b.sc
               OR a.mc != b.mc
               OR a.s1 IS NOT b.s1
               OR a.m1 IS NOT b.m1
            UNION
            SELECT a.parent FROM a_dir a
            LEFT JOIN b_dir b ON b.parent = a.parent
            WHERE b.parent IS NULL;
        `)

        // Check null-metadata regular files ONLY inside the tiny subset of parents where sc < cnt or mc < cnt
        const bHasNullFile = Boolean(
          (
            db
              .prepare(
                `SELECT EXISTS(
                   SELECT 1 FROM b_dir d
                   JOIN before_db.files f ON f.parent = d.parent
                   WHERE (d.sc < d.cnt OR d.mc < d.cnt)
                     AND (f.size IS NULL OR f.mtime IS NULL)
                     AND lower(f.kind) IN ('file','reg')
                 ) AS hit`
              )
              .get() as { hit: number }
          ).hit
        )
        const aHasNullFile =
          bHasNullFile ||
          Boolean(
            (
              db
                .prepare(
                  `SELECT EXISTS(
                     SELECT 1 FROM a_dir d
                     JOIN after_db.files f ON f.parent = d.parent
                     WHERE (d.sc < d.cnt OR d.mc < d.cnt)
                       AND (f.size IS NULL OR f.mtime IS NULL)
                       AND lower(f.kind) IN ('file','reg')
                   ) AS hit`
                )
                .get() as { hit: number }
            ).hit
          )
        precomputedEitherHasNull = aHasNullFile

        db.prepare(
          `INSERT INTO diff_results(path, name, kind, change, before_size, after_size, before_mtime, after_mtime)
           SELECT
             b.path,
             b.name,
             CASE WHEN a.name IS NULL THEN ${bKindExpr} ELSE ${aKindExpr} END,
             CASE WHEN a.name IS NULL THEN 'deleted' ELSE 'modified' END,
             b.size,
             a.size,
             b.mtime,
             a.mtime
           FROM changed_p cp
           JOIN before_db.files b ON b.parent = cp.parent
           LEFT JOIN after_db.files a ON a.parent = b.parent AND a.name = b.name
           WHERE ${p1Conds.join(' AND ')}`
        ).run(...p1Args)

        db.prepare(
          `INSERT INTO diff_results(path, name, kind, change, before_size, after_size, before_mtime, after_mtime)
           SELECT
             a.path,
             a.name,
             ${aKindExpr},
             'added',
             NULL,
             a.size,
             NULL,
             a.mtime
           FROM changed_p cp
           JOIN after_db.files a ON a.parent = cp.parent
           LEFT JOIN before_db.files b ON b.parent = a.parent AND b.name = a.name
           WHERE ${p2Conds.join(' AND ')}`
        ).run(...p2Args)
      } else {
        db.prepare(
          `INSERT INTO diff_results(path, name, kind, change, before_size, after_size, before_mtime, after_mtime)
           SELECT
             b.path,
             b.name,
             CASE WHEN a.name IS NULL THEN ${bKindExpr} ELSE ${aKindExpr} END,
             CASE WHEN a.name IS NULL THEN 'deleted' ELSE 'modified' END,
             b.size,
             a.size,
             b.mtime,
             a.mtime
           FROM before_db.files b
           LEFT JOIN after_db.files a ON a.parent = b.parent AND a.name = b.name
           WHERE ${p1Conds.join(' AND ')}`
        ).run(...p1Args)

        db.prepare(
          `INSERT INTO diff_results(path, name, kind, change, before_size, after_size, before_mtime, after_mtime)
           SELECT
             a.path,
             a.name,
             ${aKindExpr},
             'added',
             NULL,
             a.size,
             NULL,
             a.mtime
           FROM after_db.files a
           LEFT JOIN before_db.files b ON b.parent = a.parent AND b.name = a.name
           WHERE ${p2Conds.join(' AND ')}`
        ).run(...p2Args)
      }
    } else {
      // Mixed schema (dict <-> normalized or legacy-blob): materialize minimal views in SQLite and diff in SQL
      const populateTempSide = (tableName: string, alias: 'before_db' | 'after_db', schema: CatalogSchemaKind) => {
        db.exec(`
          CREATE TABLE ${tableName}(
            parent TEXT NOT NULL,
            name TEXT NOT NULL,
            path TEXT NOT NULL,
            kind TEXT NOT NULL,
            size INTEGER,
            mtime INTEGER,
            PRIMARY KEY(parent, name)
          ) WITHOUT ROWID
        `)
        if (schema === 'dict') {
          const fullExpr = "CASE WHEN p.path = '' THEN f.name ELSE p.path || '/' || f.name END"
          if (pathPrefix) {
            db.prepare(
              `INSERT OR IGNORE INTO ${tableName}(parent, name, path, kind, size, mtime)
               SELECT p.path, f.name, ${fullExpr}, ${sqlNormKind('f.kind')}, f.size, f.mtime
               FROM ${alias}.files f
               JOIN ${alias}.parents p ON p.id = f.parent_id
               WHERE (p.path = ? AND f.name = ?) OR p.path = ? OR (p.path >= ? AND p.path < ?)`
            ).run(prefixParent, prefixName, pathPrefix, prefixLo, prefixHi)
          } else {
            db.exec(
              `INSERT OR IGNORE INTO ${tableName}(parent, name, path, kind, size, mtime)
               SELECT p.path, f.name, ${fullExpr}, ${sqlNormKind('f.kind')}, f.size, f.mtime
               FROM ${alias}.files f
               JOIN ${alias}.parents p ON p.id = f.parent_id`
            )
          }
        } else if (schema === 'normalized') {
          if (pathPrefix) {
            db.prepare(
              `INSERT OR IGNORE INTO ${tableName}(parent, name, path, kind, size, mtime)
               SELECT parent, name, path, ${sqlNormKind('kind')}, size, mtime
               FROM ${alias}.files
               WHERE (parent = ? AND name = ?) OR parent = ? OR (parent >= ? AND parent < ?)`
            ).run(prefixParent, prefixName, pathPrefix, prefixLo, prefixHi)
          } else {
            db.exec(
              `INSERT OR IGNORE INTO ${tableName}(parent, name, path, kind, size, mtime)
               SELECT parent, name, path, ${sqlNormKind('kind')}, size, mtime
               FROM ${alias}.files`
            )
          }
        } else {
          // legacy-blob
          const rows = db
            .prepare(`SELECT parent, name, kind FROM ${alias}.files`)
            .all() as Array<{ parent: unknown; name: unknown; kind: unknown }>
          const ins = db.prepare(
            `INSERT OR IGNORE INTO ${tableName}(parent, name, path, kind, size, mtime) VALUES(?, ?, ?, ?, NULL, NULL)`
          )
          for (const r of rows) {
            const p = decodeText(r.parent)
            const n = decodeText(r.name)
            const full = joinRelPath(p, n)
            if (pathPrefix && full !== pathPrefix && !full.startsWith(`${pathPrefix}/`)) continue
            ins.run(p, n, full, normalizeEntryKind(decodeText(r.kind)))
          }
        }
      }

      populateTempSide('norm_before', 'before_db', beforeSchema)
      populateTempSide('norm_after', 'after_db', afterSchema)

      const qCondB = queryLike ? " AND lower(b.path) LIKE ? ESCAPE '\\'" : ''
      const qCondA = queryLike ? " AND lower(a.path) LIKE ? ESCAPE '\\'" : ''

      db.prepare(
        `INSERT INTO diff_results(path, name, kind, change, before_size, after_size, before_mtime, after_mtime)
         SELECT
           b.path,
           b.name,
           COALESCE(a.kind, b.kind),
           CASE WHEN a.name IS NULL THEN 'deleted' ELSE 'modified' END,
           b.size,
           a.size,
           b.mtime,
           a.mtime
         FROM norm_before b
         LEFT JOIN norm_after a ON a.parent = b.parent AND a.name = b.name
         WHERE (a.name IS NULL
            OR b.kind != a.kind
            OR (b.size IS NOT NULL AND a.size IS NOT NULL AND b.size != a.size)
            OR (b.mtime IS NOT NULL AND a.mtime IS NOT NULL AND b.mtime != a.mtime))${qCondB}`
      ).run(...(queryLike ? [queryLike] : []))

      db.prepare(
        `INSERT INTO diff_results(path, name, kind, change, before_size, after_size, before_mtime, after_mtime)
         SELECT
           a.path,
           a.name,
           a.kind,
           'added',
           NULL,
           a.size,
           NULL,
           a.mtime
         FROM norm_after a
         LEFT JOIN norm_before b ON b.parent = a.parent AND b.name = a.name
         WHERE b.name IS NULL${qCondA}`
      ).run(...(queryLike ? [queryLike] : []))
    }

    // Aggregate summary counts across all changes
    const rawSummary = { added: 0, modified: 0, deleted: 0 }
    const countRows = db
      .prepare('SELECT change, COUNT(*) AS cnt FROM diff_results GROUP BY change')
      .all() as Array<{ change: string; cnt: number }>
    for (const r of countRows) {
      if (r.change === 'added') rawSummary.added = r.cnt
      else if (r.change === 'modified') rawSummary.modified = r.cnt
      else if (r.change === 'deleted') rawSummary.deleted = r.cnt
    }

    // P1-H1b: Never fabricate modified: 0 when either side has metadataComplete === false
    // or any same-name regular file pair lacks size or mtime metadata.
    let pairMetadataIncomplete =
      !fromSnap.metadataComplete ||
      !toSnap.metadataComplete ||
      beforeSchema === 'legacy-blob' ||
      afterSchema === 'legacy-blob'

    if (!pairMetadataIncomplete) {
      let eitherHasNull: boolean
      if (precomputedEitherHasNull !== null) {
        eitherHasNull = precomputedEitherHasNull
      } else {
        const beforeHasNull = Boolean(
          (
            db
              .prepare(
                `SELECT EXISTS(SELECT 1 FROM before_db.files WHERE (size IS NULL OR mtime IS NULL) AND lower(kind) IN ('file','reg')) AS hit`
              )
              .get() as { hit: number }
          ).hit
        )
        eitherHasNull =
          beforeHasNull ||
          Boolean(
            (
              db
                .prepare(
                  `SELECT EXISTS(SELECT 1 FROM after_db.files WHERE (size IS NULL OR mtime IS NULL) AND lower(kind) IN ('file','reg')) AS hit`
                )
                .get() as { hit: number }
            ).hit
          )
      }
      if (eitherHasNull) {
        const bKindExpr = sqlNormKind('b.kind')
        const aKindExpr = sqlNormKind('a.kind')
        if (beforeSchema === 'dict' && afterSchema === 'dict') {
          pairMetadataIncomplete = Boolean(
            (
              db
                .prepare(
                  `SELECT EXISTS(
                     SELECT 1
                     FROM before_db.files b
                     JOIN before_db.parents bp ON bp.id = b.parent_id
                     JOIN after_db.parents ap ON ap.path = bp.path
                     JOIN after_db.files a ON a.parent_id = ap.id AND a.name = b.name
                     WHERE ${bKindExpr} = 'file' AND ${aKindExpr} = 'file'
                       AND (b.size IS NULL OR a.size IS NULL OR b.mtime IS NULL OR a.mtime IS NULL)
                   ) AS hit`
                )
                .get() as { hit: number }
            ).hit
          )
        } else if (beforeSchema === 'normalized' && afterSchema === 'normalized') {
          pairMetadataIncomplete = Boolean(
            (
              db
                .prepare(
                  `SELECT EXISTS(
                     SELECT 1
                     FROM before_db.files b
                     JOIN after_db.files a ON a.parent = b.parent AND a.name = b.name
                     WHERE ${bKindExpr} = 'file' AND ${aKindExpr} = 'file'
                       AND (b.size IS NULL OR a.size IS NULL OR b.mtime IS NULL OR a.mtime IS NULL)
                   ) AS hit`
                )
                .get() as { hit: number }
            ).hit
          )
        } else {
          pairMetadataIncomplete = Boolean(
            (
              db
                .prepare(
                  `SELECT EXISTS(
                     SELECT 1
                     FROM norm_before b
                     JOIN norm_after a ON a.parent = b.parent AND a.name = b.name
                     WHERE b.kind = 'file' AND a.kind = 'file'
                       AND (b.size IS NULL OR a.size IS NULL OR b.mtime IS NULL OR a.mtime IS NULL)
                   ) AS hit`
                )
                .get() as { hit: number }
            ).hit
          )
        }
      }
    }

    const summary: DiffResponse['summary'] = pairMetadataIncomplete
      ? {
          added: rawSummary.added,
          modified: null,
          deleted: rawSummary.deleted,
          reason: 'metadata_incomplete'
        }
      : {
          added: rawSummary.added,
          modified: rawSummary.modified,
          deleted: rawSummary.deleted
        }

    const kindFilter = kinds && kinds.length > 0 ? kinds : null
    const whereClause = kindFilter
      ? `WHERE change IN (${kindFilter.map(() => '?').join(', ')})`
      : ''
    const filterArgs: Array<string | number> = kindFilter ? [...kindFilter] : []

    const filteredTotal = (
      db
        .prepare(`SELECT COUNT(*) AS cnt FROM diff_results ${whereClause}`)
        .get(...filterArgs) as { cnt: number }
    ).cnt

    const pageRows = db
      .prepare(
        `SELECT path, name, kind, change, before_size, after_size, before_mtime, after_mtime
         FROM diff_results
         ${whereClause}
         ORDER BY path ASC
         LIMIT ? OFFSET ?`
      )
      .all(...filterArgs, limit, offset) as Array<{
      path: string
      name: string
      kind: string
      change: ChangeKind
      before_size: number | null
      after_size: number | null
      before_mtime: number | null
      after_mtime: number | null
    }>

    const entries: DiffEntry[] = pageRows.map((r) => ({
      path: r.path,
      name: r.name,
      kind: normalizeEntryKind(r.kind),
      change: r.change,
      beforePoint: fromSnap.point,
      afterPoint: toSnap.point,
      beforeTs: fromSnap.ts,
      afterTs: toSnap.ts,
      ...(typeof r.before_size === 'number' ? { beforeSize: r.before_size } : {}),
      ...(typeof r.after_size === 'number' ? { afterSize: r.after_size } : {}),
      ...(typeof r.before_mtime === 'number' ? { beforeMtime: r.before_mtime } : {}),
      ...(typeof r.after_mtime === 'number' ? { afterMtime: r.after_mtime } : {})
    }))

    const nextCursor = offset + entries.length < filteredTotal ? String(offset + entries.length) : null

    return {
      fromPoint: fromSnap.point,
      toPoint: toSnap.point,
      fromTs: fromSnap.ts,
      toTs: toSnap.ts,
      entries,
      summary,
      nextCursor,
      metadataComplete: !pairMetadataIncomplete,
      indexed: true,
      state: 'indexed'
    }
  } finally {
    db.close()
  }
}

/**
 * Computes diff between two snapshots or across a time range `[fromTs, toTs]` (supporting
 * both adjacent UI diff and Beijing-time misdeletion discovery).
 */
export function diffCatalogSnapshots(options: {
  catalogDir: string
  snapshots: SnapshotSummary[]
  req: DiffRequest
}): DiffResponse {
  const { catalogDir, snapshots, req } = options
  if (snapshots.length === 0) {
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

  // Sort oldest -> newest for pair selection
  const ordered = [...snapshots].sort((a, b) => a.ts - b.ts)

  let fromSnap: SnapshotSummary | undefined
  let toSnap: SnapshotSummary | undefined

  if (req.fromPoint && req.toPoint) {
    const fp = validatePointId(req.fromPoint)
    const tp = validatePointId(req.toPoint)
    fromSnap = ordered.find((s) => s.point === fp || s.version === fp)
    toSnap = ordered.find((s) => s.point === tp || s.version === tp)
    if (!fromSnap || !toSnap) {
      throw new Error('Requested diff snapshot point not found in catalog')
    }
  } else if (req.fromPoint) {
    const fp = validatePointId(req.fromPoint)
    fromSnap = ordered.find((s) => s.point === fp || s.version === fp)
    toSnap = ordered.at(-1)
    if (!fromSnap || !toSnap) {
      throw new Error('Requested diff snapshot point not found in catalog')
    }
  } else if (req.toPoint) {
    const tp = validatePointId(req.toPoint)
    const toIdx = ordered.findIndex((s) => s.point === tp || s.version === tp)
    if (toIdx < 0) {
      throw new Error('Requested diff snapshot point not found in catalog')
    }
    toSnap = ordered[toIdx]
    fromSnap = toIdx > 0 ? ordered[toIdx - 1] : ordered[0]
  } else if (req.fromTs !== undefined && req.toTs !== undefined) {
    if (req.fromTs >= req.toTs) {
      throw new Error('diff fromTs must be earlier than toTs')
    }
    const beforeCandidates = ordered.filter((s) => s.ts <= req.fromTs!)
    fromSnap = beforeCandidates.at(-1) ?? ordered.find((s) => s.ts < req.toTs!)
    const afterCandidates = ordered.filter((s) => s.ts >= req.toTs!)
    toSnap = afterCandidates[0] ?? [...ordered].reverse().find((s) => s.ts > req.fromTs!)

    if (!fromSnap || !toSnap || fromSnap.point === toSnap.point) {
      return {
        fromPoint: fromSnap?.point ?? '',
        toPoint: toSnap?.point ?? '',
        fromTs: fromSnap?.ts ?? req.fromTs,
        toTs: toSnap?.ts ?? req.toTs,
        entries: [],
        summary: { added: 0, modified: 0, deleted: 0 },
        nextCursor: null,
        metadataComplete: true
      }
    }
  } else {
    if (ordered.length < 2) {
      const only = ordered[0]
      return {
        fromPoint: only.point,
        toPoint: only.point,
        fromTs: only.ts,
        toTs: only.ts,
        entries: [],
        summary: { added: 0, modified: 0, deleted: 0 },
        nextCursor: null,
        metadataComplete: only.metadataComplete
      }
    }
    fromSnap = ordered[ordered.length - 2]
    toSnap = ordered[ordered.length - 1]
  }

  const fromDbPath = findSnapshotDbPath(catalogDir, fromSnap)
  const toDbPath = findSnapshotDbPath(catalogDir, toSnap)

  // INV-unindexed: Refuse comparison cleanly if either side is unmaterialized (never fabricate changes!)
  if (!fromDbPath || !toDbPath) {
    const missing: string[] = []
    if (!fromDbPath) missing.push(fromSnap.point)
    if (!toDbPath && toSnap.point !== fromSnap.point) missing.push(toSnap.point)
    return {
      fromPoint: fromSnap.point,
      toPoint: toSnap.point,
      fromTs: fromSnap.ts,
      toTs: toSnap.ts,
      entries: [],
      summary: { added: 0, modified: 0, deleted: 0 },
      nextCursor: null,
      metadataComplete: false,
      indexed: false,
      state: 'unindexed',
      errorCode: 'SNAPSHOT_UNINDEXED',
      reason: `Snapshot(s) not indexed on disk: ${missing.join(', ')}. Materialize snapshot catalog before diffing.`
    }
  }

  if (fromSnap.point === toSnap.point) {
    return {
      fromPoint: fromSnap.point,
      toPoint: toSnap.point,
      fromTs: fromSnap.ts,
      toTs: toSnap.ts,
      entries: [],
      summary: { added: 0, modified: 0, deleted: 0 },
      nextCursor: null,
      metadataComplete: Boolean(fromSnap.metadataComplete),
      indexed: true,
      state: 'indexed'
    }
  }

  const pathPrefix = req.pathPrefix ? validateRelativePath(req.pathPrefix, { allowRoot: true }) : ''
  const query = typeof req.query === 'string' ? req.query.trim() : ''
  const kinds = req.kinds && req.kinds.length > 0 ? req.kinds : null
  const limit = Math.min(MAX_BROWSE_LIMIT, Math.max(1, req.limit ?? DEFAULT_BROWSE_LIMIT))
  const offset = req.cursor ? Math.max(0, Number.parseInt(req.cursor, 10) || 0) : 0

  return executeSqlAttachedDiff({
    fromDbPath,
    toDbPath,
    fromSnap,
    toSnap,
    pathPrefix,
    query,
    kinds,
    limit,
    offset
  })
}

export function verifyPathsInSnapshotDb(options: {
  catalogDir: string
  snapshot: SnapshotSummary
  paths: string[]
}): { estimatedBytes: number | null } {
  const dbPath = findSnapshotDbPath(options.catalogDir, options.snapshot)
  if (!dbPath) {
    throw new Error(`Catalog index for snapshot "${options.snapshot.point}" is not exported yet`)
  }
  const { db, schema } = openReadOnlyCatalog(dbPath)
  let totalBytes = 0
  let hasAnySize = false

  try {
    if (schema === 'dict') {
      const parentIdStmt = db.prepare('SELECT id FROM parents WHERE path = ? LIMIT 1')
      const lookupFileStmt = db.prepare(
        'SELECT kind, size FROM files WHERE parent_id = ? AND name = ? LIMIT 1'
      )
      const descChildrenStmt = db.prepare(
        `SELECT p.path AS parent, f.name, f.kind, f.size
         FROM files f
         JOIN parents p ON p.id = f.parent_id
         WHERE p.path = ? OR (p.path >= ? AND p.path < ?)`
      )

      for (const relPath of options.paths) {
        const { parent: parentPart, name: namePart } = splitParentName(relPath)
        const pRow = parentIdStmt.get(parentPart) as { id: number } | undefined
        const row = pRow
          ? (lookupFileStmt.get(pRow.id, namePart) as { kind: unknown; size: unknown } | undefined)
          : undefined
        if (!row) {
          throw new Error(`Path "${relPath}" not found in snapshot "${options.snapshot.point}"`)
        }
        const kind = normalizeEntryKind(decodeText(row.kind))
        if (kind !== 'file' && kind !== 'dir') {
          throw new Error(`Path "${relPath}" is a ${kind}; only regular files and directories can be restored`)
        }
        if (kind === 'file') {
          if (typeof row.size === 'number') {
            totalBytes += row.size
            hasAnySize = true
          }
        } else {
          const [lo, hi] = slashPrefixRange(relPath)
          const children = descChildrenStmt.all(relPath, lo, hi) as Array<{
            parent: unknown
            name: unknown
            kind: unknown
            size: unknown
          }>
          for (const child of children) {
            const cKind = normalizeEntryKind(decodeText(child.kind))
            const cPath = joinRelPath(decodeText(child.parent), decodeText(child.name))
            if (cKind !== 'file' && cKind !== 'dir') {
              throw new Error(
                `Directory "${relPath}" contains symlink or special file "${cPath}"; select regular files instead`
              )
            }
            if (typeof child.size === 'number') {
              totalBytes += child.size
              hasAnySize = true
            }
          }
        }
      }
    } else if (schema === 'normalized') {
      const lookupByParentStmt = db.prepare(
        'SELECT kind, size FROM files WHERE parent = ? AND name = ? LIMIT 1'
      )
      const lookupByPathStmt = db.prepare('SELECT kind, size FROM files WHERE path = ? LIMIT 1')
      const childrenStmt = db.prepare("SELECT path, kind, size FROM files WHERE path LIKE ? ESCAPE '\\'")

      for (const relPath of options.paths) {
        const { parent: parentPart, name: namePart } = splitParentName(relPath)
        const row = (lookupByParentStmt.get(parentPart, namePart) ?? lookupByPathStmt.get(relPath)) as
          | { kind: unknown; size: unknown }
          | undefined
        if (!row) {
          throw new Error(`Path "${relPath}" not found in snapshot "${options.snapshot.point}"`)
        }
        const kind = normalizeEntryKind(decodeText(row.kind))
        if (kind !== 'file' && kind !== 'dir') {
          throw new Error(`Path "${relPath}" is a ${kind}; only regular files and directories can be restored`)
        }
        if (kind === 'file') {
          if (typeof row.size === 'number') {
            totalBytes += row.size
            hasAnySize = true
          }
        } else {
          const children = childrenStmt.all(`${escapeLike(relPath)}/%`) as Array<{
            path: unknown
            kind: unknown
            size: unknown
          }>
          for (const child of children) {
            const cKind = normalizeEntryKind(decodeText(child.kind))
            const cPath = decodeText(child.path)
            if (cKind !== 'file' && cKind !== 'dir') {
              throw new Error(
                `Directory "${relPath}" contains symlink or special file "${cPath}"; select regular files instead`
              )
            }
            if (typeof child.size === 'number') {
              totalBytes += child.size
              hasAnySize = true
            }
          }
        }
      }
    } else {
      const rows = db.prepare('SELECT parent, name, kind FROM files').all() as Array<{
        parent: unknown
        name: unknown
        kind: unknown
      }>
      const all = new Map<string, CatalogRow>()
      for (const r of rows) {
        const parent = decodeText(r.parent)
        const name = decodeText(r.name)
        const fullPath = joinRelPath(parent, name)
        all.set(fullPath, {
          parent,
          name,
          path: fullPath,
          kind: normalizeEntryKind(decodeText(r.kind)),
          size: null,
          mtime: null
        })
      }
      for (const relPath of options.paths) {
        const entry = all.get(relPath)
        if (!entry) {
          throw new Error(`Path "${relPath}" not found in snapshot "${options.snapshot.point}"`)
        }
        if (entry.kind !== 'file' && entry.kind !== 'dir') {
          throw new Error(`Path "${relPath}" is a ${entry.kind}; only regular files and directories can be restored`)
        }
        if (entry.kind === 'dir') {
          for (const [candidatePath, candidate] of all) {
            if (
              candidatePath.startsWith(`${relPath}/`) &&
              candidate.kind !== 'file' &&
              candidate.kind !== 'dir'
            ) {
              throw new Error(
                `Directory "${relPath}" contains symlink or special file "${candidatePath}"; select regular files instead`
              )
            }
          }
        }
      }
    }
  } finally {
    db.close()
  }

  return { estimatedBytes: hasAnySize ? totalBytes : null }
}

/**
 * Helper to derive remote cloud copy summaries (B/G/R) from exported status or snapshots.
 */
export function deriveRemoteCopiesSummary(
  status: ExportedVaultStatus | null,
  snapshots: SnapshotSummary[]
): BackupCopySummary[] {
  if (Array.isArray(status?.remoteCopies) && status.remoteCopies.length > 0) {
    return status.remoteCopies.map((rc) => ({
      vaultId: rc.vaultId,
      code: rc.code,
      label: rc.label ?? defaultLabelForProvider(rc.provider, rc.vaultId),
      provider: rc.provider,
      status: rc.status,
      lastSuccessAt: rc.lastSuccessAt ?? null
    }))
  }

  const byId = new Map<
    string,
    {
      vaultId: string
      code: 'L' | 'B' | 'G' | 'R'
      provider: VaultProvider
      lastSuccessAt: number | null
      latestState: string | null
      verifiedCount: number
    }
  >()
  for (const snap of snapshots) {
    for (const copy of snap.copies ?? []) {
      if (copy.code === 'L' || copy.provider === 'local') continue
      let cur = byId.get(copy.vaultId)
      if (!cur) {
        cur = {
          vaultId: copy.vaultId,
          code: copy.code,
          provider: copy.provider,
          lastSuccessAt: null,
          latestState: copy.state,
          verifiedCount: 0
        }
        byId.set(copy.vaultId, cur)
      }
      if (copy.state === 'ok') {
        cur.verifiedCount++
        if (copy.provider === 'google-drive' && typeof copy.verifiedAt !== 'number') continue
        const ts = typeof copy.verifiedAt === 'number' ? copy.verifiedAt : snap.ts
        if (cur.lastSuccessAt === null || ts > cur.lastSuccessAt) {
          cur.lastSuccessAt = ts
        }
      }
    }
  }

  return [...byId.values()].map((c) => ({
    vaultId: c.vaultId,
    code: c.code,
    label: defaultLabelForProvider(c.provider, c.vaultId),
    provider: c.provider,
    status: c.verifiedCount === 0 ? (c.latestState === 'missing' ? 'unknown' : 'warn') : c.latestState === 'ok' ? 'ok' : 'warn',
    lastSuccessAt: c.lastSuccessAt
  }))
}

function defaultLabelForProvider(provider: VaultProvider, fallback: string): string {
  switch (provider) {
    case 'baidu':
      return '百度网盘'
    case 'google-drive':
      return 'Google Drive'
    case 's3':
      return '对象存储'
    case 'rclone':
      return '远端存储'
    default:
      return fallback
  }
}
