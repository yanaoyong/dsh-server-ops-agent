import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { VaultProfileConfig } from '../../shared/profile.js'
import type {
  BackupEngine,
  BrowseEntry,
  BrowseRequest,
  BrowseResponse,
  ChangeKind,
  DiffEntry,
  DiffRequest,
  DiffResponse,
  EntryKind,
  HealthState,
  SnapshotListRequest,
  SnapshotListResponse,
  SnapshotSummary,
  VaultDescriptor,
  VaultProvider
} from '../../shared/protocol.js'
import {
  DEFAULT_BROWSE_LIMIT,
  MAX_BROWSE_LIMIT,
  validatePointId,
  validateRelativePath
} from '../../shared/protocol.js'

export interface ExportedVaultStatus {
  vaultId: string
  engine: BackupEngine
  status?: HealthState
  lastSuccessAt?: number | null
  lastAttemptAt?: number | null
  lastError?: string
  snapshotCount?: number
  repoSizeBytes?: number | null
  locatorHint?: string
  encrypted?: boolean
  resticVersion?: string
  repoFormatVersion?: number
  exportedAt?: number
}

export interface ExportedSnapshotsFile {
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

function openReadOnlyCatalog(dbPath: string): { db: DatabaseSync; hasNormalizedColumns: boolean } {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const cols = db.prepare("SELECT name FROM pragma_table_info('files')").all() as Array<{ name: string }>
  const colSet = new Set(cols.map((c) => c.name))
  const hasNormalizedColumns = colSet.has('path') && colSet.has('size') && colSet.has('mtime')
  return { db, hasNormalizedColumns }
}

function loadAllRowsMap(dbPath: string, pathPrefix = ''): Map<string, CatalogRow> {
  const map = new Map<string, CatalogRow>()
  if (!existsSync(dbPath)) return map
  const { db, hasNormalizedColumns } = openReadOnlyCatalog(dbPath)
  try {
    if (hasNormalizedColumns) {
      let rows: Array<{
        parent: unknown
        name: unknown
        path: unknown
        kind: unknown
        size: unknown
        mtime: unknown
      }>
      if (pathPrefix) {
        const escaped = escapeLike(pathPrefix)
        rows = db
          .prepare(
            "SELECT parent, name, path, kind, size, mtime FROM files WHERE path = ? OR path LIKE ? ESCAPE '\\' ORDER BY path ASC"
          )
          .all(pathPrefix, `${escaped}/%`) as typeof rows
      } else {
        rows = db
          .prepare('SELECT parent, name, path, kind, size, mtime FROM files ORDER BY path ASC')
          .all() as typeof rows
      }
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
      const rows = db.prepare('SELECT parent, name, kind FROM files').all() as Array<{
        parent: unknown
        name: unknown
        kind: unknown
      }>
      for (const r of rows) {
        const parent = decodeText(r.parent)
        const name = decodeText(r.name)
        const fullPath = parent ? `${parent}/${name}` : name
        if (pathPrefix && fullPath !== pathPrefix && !fullPath.startsWith(`${pathPrefix}/`)) {
          continue
        }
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

function loadDirectChildrenMap(dbPath: string, dirPath: string): Map<string, CatalogRow> {
  const map = new Map<string, CatalogRow>()
  if (!existsSync(dbPath)) return map
  const { db, hasNormalizedColumns } = openReadOnlyCatalog(dbPath)
  try {
    if (hasNormalizedColumns) {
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
      const parentParam = dirPath
      const rows = db
        .prepare('SELECT parent, name, kind FROM files WHERE parent = ? OR parent = CAST(? AS BLOB)')
        .all(parentParam, Buffer.from(parentParam, 'utf8')) as Array<{
        parent: unknown
        name: unknown
        kind: unknown
      }>
      for (const r of rows) {
        const parent = decodeText(r.parent)
        const name = decodeText(r.name)
        const fullPath = parent ? `${parent}/${name}` : name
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
  const { db, hasNormalizedColumns } = openReadOnlyCatalog(dbPath)
  try {
    if (hasNormalizedColumns) {
      const pattern = `%${escapeLike(query.toLowerCase())}%`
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
      return loadAllRowsMap(dbPath, dirPath)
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
 * Shared SQLite keyless catalog browser supporting LIKE search, 200-row pagination,
 * and `onlyChanged` comparison against a prior snapshot.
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
      ...(approximate !== undefined ? { approximate } : {})
    }
  }

  let prevMap: Map<string, CatalogRow> | null = null
  if (compareSnapshot) {
    const prevPath = findSnapshotDbPath(catalogDir, compareSnapshot)
    if (prevPath) {
      prevMap = query
        ? loadMatchingRowsMap(prevPath, dirPath, query)
        : loadDirectChildrenMap(prevPath, dirPath)
    }
  }

  const { db, hasNormalizedColumns } = openReadOnlyCatalog(dbPath)
  try {
    let candidates: CatalogRow[] = []
    if (hasNormalizedColumns) {
      if (query) {
        const pattern = `%${escapeLike(query.toLowerCase())}%`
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
          rows = db
            .prepare(
              `SELECT parent, name, path, kind, size, mtime FROM files
               WHERE (parent = ? OR path LIKE ? ESCAPE '\\')
                 AND lower(path) LIKE ? ESCAPE '\\'
               ORDER BY (kind = 'dir') DESC, path ASC`
            )
            .all(dirPath, prefixPattern, pattern) as typeof rows
        } else {
          rows = db
            .prepare(
              `SELECT parent, name, path, kind, size, mtime FROM files
               WHERE lower(path) LIKE ? ESCAPE '\\'
               ORDER BY (kind = 'dir') DESC, path ASC`
            )
            .all(pattern) as typeof rows
        }
        candidates = rows.map((r) => ({
          parent: decodeText(r.parent),
          name: decodeText(r.name),
          path: decodeText(r.path),
          kind: normalizeEntryKind(decodeText(r.kind)),
          size: typeof r.size === 'number' ? r.size : null,
          mtime: typeof r.mtime === 'number' ? r.mtime : null
        }))
      } else {
        // Fast indexed directory listing when not filtering by onlyChanged
        if (!onlyChanged) {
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
            const p = decodeText(r.path)
            const cur: CatalogRow = {
              parent: decodeText(r.parent),
              name: decodeText(r.name),
              path: p,
              kind: normalizeEntryKind(decodeText(r.kind)),
              size: typeof r.size === 'number' ? r.size : null,
              mtime: typeof r.mtime === 'number' ? r.mtime : null
            }
            return toBrowseEntry(cur, prevMap)
          })
          const nextCursor = offset + entries.length < countRow.cnt ? String(offset + entries.length) : null
          return {
            point: snapshot.point,
            path: dirPath,
            entries,
            totalCount: countRow.cnt,
            nextCursor,
            metadataComplete: snapshot.metadataComplete,
            ...(approximate !== undefined ? { approximate } : {})
          }
        }

        const rows = db
          .prepare(
            `SELECT parent, name, path, kind, size, mtime FROM files
             WHERE parent = ?
             ORDER BY (kind = 'dir') DESC, name ASC`
          )
          .all(dirPath) as Array<{
          parent: unknown
          name: unknown
          path: unknown
          kind: unknown
          size: unknown
          mtime: unknown
        }>
        candidates = rows.map((r) => ({
          parent: decodeText(r.parent),
          name: decodeText(r.name),
          path: decodeText(r.path),
          kind: normalizeEntryKind(decodeText(r.kind)),
          size: typeof r.size === 'number' ? r.size : null,
          mtime: typeof r.mtime === 'number' ? r.mtime : null
        }))
      }
    } else {
      // Legacy BLOB schema fallback
      const all = loadAllRowsMap(dbPath, dirPath)
      const qLower = query.toLowerCase()
      for (const row of all.values()) {
        if (query) {
          if (!row.path.toLowerCase().includes(qLower)) continue
        } else if (row.parent !== dirPath) {
          continue
        }
        candidates.push(row)
      }
      candidates.sort((a, b) => {
        const ad = a.kind === 'dir' ? 0 : 1
        const bd = b.kind === 'dir' ? 0 : 1
        if (ad !== bd) return ad - bd
        return a.name.localeCompare(b.name)
      })
    }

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
      metadataComplete: snapshot.metadataComplete && hasNormalizedColumns,
      ...(approximate !== undefined ? { approximate } : {})
    }
  } finally {
    db.close()
  }
}

function toBrowseEntry(cur: CatalogRow, prevMap: Map<string, CatalogRow> | null): BrowseEntry {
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
  return {
    name: cur.name,
    path: cur.path,
    kind: cur.kind,
    ...(cur.size !== null ? { size: cur.size } : {}),
    ...(cur.mtime !== null ? { mtime: cur.mtime } : {}),
    ...(change !== undefined ? { change } : {})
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
    // Find latest snapshot <= fromTs (or earliest snapshot < toTs) as `before`,
    // and earliest snapshot >= toTs (or latest snapshot > fromTs) as `after`.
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
    // Default to latest adjacent pair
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

  const pathPrefix = req.pathPrefix ? validateRelativePath(req.pathPrefix, { allowRoot: true }) : ''
  const query = typeof req.query === 'string' ? req.query.trim().toLowerCase() : ''
  const kindFilter = req.kinds && req.kinds.length > 0 ? new Set<ChangeKind>(req.kinds) : null
  const limit = Math.min(MAX_BROWSE_LIMIT, Math.max(1, req.limit ?? DEFAULT_BROWSE_LIMIT))
  const offset = req.cursor ? Math.max(0, Number.parseInt(req.cursor, 10) || 0) : 0

  const fromDbPath = findSnapshotDbPath(catalogDir, fromSnap)
  const toDbPath = findSnapshotDbPath(catalogDir, toSnap)
  const fromMap = fromDbPath ? loadAllRowsMap(fromDbPath, pathPrefix) : new Map<string, CatalogRow>()
  const toMap = toDbPath ? loadAllRowsMap(toDbPath, pathPrefix) : new Map<string, CatalogRow>()

  const allEntries: DiffEntry[] = []
  let added = 0
  let modified = 0
  let deleted = 0

  for (const [p, before] of fromMap) {
    if (query && !p.toLowerCase().includes(query)) continue
    const after = toMap.get(p)
    if (!after) {
      deleted++
      if (!kindFilter || kindFilter.has('deleted')) {
        allEntries.push({
          path: p,
          name: before.name,
          kind: before.kind,
          change: 'deleted',
          beforePoint: fromSnap.point,
          afterPoint: toSnap.point,
          beforeTs: fromSnap.ts,
          afterTs: toSnap.ts,
          ...(before.size !== null ? { beforeSize: before.size } : {}),
          ...(before.mtime !== null ? { beforeMtime: before.mtime } : {})
        })
      }
    } else if (
      before.kind !== after.kind ||
      (before.size !== null && after.size !== null && before.size !== after.size) ||
      (before.mtime !== null && after.mtime !== null && before.mtime !== after.mtime)
    ) {
      modified++
      if (!kindFilter || kindFilter.has('modified')) {
        allEntries.push({
          path: p,
          name: after.name,
          kind: after.kind,
          change: 'modified',
          beforePoint: fromSnap.point,
          afterPoint: toSnap.point,
          beforeTs: fromSnap.ts,
          afterTs: toSnap.ts,
          ...(before.size !== null ? { beforeSize: before.size } : {}),
          ...(after.size !== null ? { afterSize: after.size } : {}),
          ...(before.mtime !== null ? { beforeMtime: before.mtime } : {}),
          ...(after.mtime !== null ? { afterMtime: after.mtime } : {})
        })
      }
    }
  }

  for (const [p, after] of toMap) {
    if (fromMap.has(p)) continue
    if (query && !p.toLowerCase().includes(query)) continue
    added++
    if (!kindFilter || kindFilter.has('added')) {
      allEntries.push({
        path: p,
        name: after.name,
        kind: after.kind,
        change: 'added',
        beforePoint: fromSnap.point,
        afterPoint: toSnap.point,
        beforeTs: fromSnap.ts,
        afterTs: toSnap.ts,
        ...(after.size !== null ? { afterSize: after.size } : {}),
        ...(after.mtime !== null ? { afterMtime: after.mtime } : {})
      })
    }
  }

  allEntries.sort((a, b) => a.path.localeCompare(b.path))
  const page = allEntries.slice(offset, offset + limit)
  const nextCursor = offset + page.length < allEntries.length ? String(offset + page.length) : null

  return {
    fromPoint: fromSnap.point,
    toPoint: toSnap.point,
    fromTs: fromSnap.ts,
    toTs: toSnap.ts,
    entries: page,
    summary: { added, modified, deleted },
    nextCursor,
    metadataComplete: Boolean(fromSnap.metadataComplete && toSnap.metadataComplete && fromDbPath && toDbPath)
  }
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
  const { db, hasNormalizedColumns } = openReadOnlyCatalog(dbPath)
  let totalBytes = 0
  let hasAnySize = false

  try {
    if (hasNormalizedColumns) {
      const lookupByParentStmt = db.prepare(
        'SELECT kind, size FROM files WHERE parent = ? AND name = ? LIMIT 1'
      )
      const lookupByPathStmt = db.prepare('SELECT kind, size FROM files WHERE path = ? LIMIT 1')
      const childrenStmt = db.prepare("SELECT path, kind, size FROM files WHERE path LIKE ? ESCAPE '\\'")

      for (const relPath of options.paths) {
        const slashIdx = relPath.lastIndexOf('/')
        const parentPart = slashIdx === -1 ? '' : relPath.slice(0, slashIdx)
        const namePart = slashIdx === -1 ? relPath : relPath.slice(slashIdx + 1)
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
      const all = loadAllRowsMap(dbPath)
      for (const relPath of options.paths) {
        const entry = all.get(relPath)
        if (!entry) {
          throw new Error(`Path "${relPath}" not found in snapshot "${options.snapshot.point}"`)
        }
        if (entry.kind !== 'file' && entry.kind !== 'dir') {
          throw new Error(`Path "${relPath}" is a ${entry.kind}; only regular files and directories can be restored`)
        }
        if (entry.kind === 'file') {
          if (entry.size !== null) {
            totalBytes += entry.size
            hasAnySize = true
          }
        } else {
          const prefix = `${relPath}/`
          for (const [childPath, child] of all) {
            if (!childPath.startsWith(prefix)) continue
            if (child.kind !== 'file' && child.kind !== 'dir') {
              throw new Error(
                `Directory "${relPath}" contains symlink or special file "${childPath}"; select regular files instead`
              )
            }
            if (child.size !== null) {
              totalBytes += child.size
              hasAnySize = true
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
