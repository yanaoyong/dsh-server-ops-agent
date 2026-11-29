import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { parseAndValidateProfile } from '../../src/shared/profile.js'
import type { SnapshotSummary } from '../../src/shared/protocol.js'
import { browseCatalogSqlite, diffCatalogSnapshots } from '../../src/server/backup/index.js'
import { assertDiffMatchesOracle, type DiffOracleResult } from '../invariants/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '../..')

const FULL_SCALE = process.env.FULL_SCALE === '1'
const SCALE_ROWS = FULL_SCALE ? 1_140_000 : 250_000
const EXPORT_BENCH_ROWS = FULL_SCALE ? 1_140_000 : 50_000

const MAX_MB_PER_MILLION_ROWS = 120
const MAX_BROWSE_P95_MS = 150
const MAX_SEARCH_MS = 800
const MAX_DIFF_MS = 2000
const MAX_RSS_DELTA_MB = 120

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * Generates a realistic production-shape catalog SQLite in Python (fast bulk insert)
 * matching deep `node_modules/@scope/pkg/...` + Chinese/space paths.
 */
function buildLargeNormalizedCatalogPair(
  catalogDir: string,
  snapAPoint: string,
  snapBPoint: string,
  totalRows: number
): DiffOracleResult {
  const snapsDir = path.join(catalogDir, 'snapshots')
  mkdirSync(snapsDir, { recursive: true })
  const dbA = path.join(snapsDir, `${snapAPoint}.sqlite`)
  const dbB = path.join(snapsDir, `${snapBPoint}.sqlite`)

  const pyScript = `
import json, sqlite3, sys

db_a, db_b, total_rows = sys.argv[1], sys.argv[2], int(sys.argv[3])

def init_db(path):
    conn = sqlite3.connect(path)
    conn.execute("PRAGMA journal_mode=OFF")
    conn.execute("PRAGMA synchronous=OFF")
    conn.execute(
        "CREATE TABLE files("
        "parent TEXT NOT NULL, name TEXT NOT NULL, path TEXT NOT NULL, "
        "kind TEXT NOT NULL, size INTEGER, mtime INTEGER, "
        "PRIMARY KEY(parent, name)) WITHOUT ROWID"
    )
    return conn

conn_a = init_db(db_a)
conn_b = init_db(db_b)

# Top-level and Chinese/space directories for browse/search testing
base_rows = [
    ("", "projects", "projects", "dir", None, 1764300000),
    ("", "文档", "文档", "dir", None, 1764300000),
    ("文档", "架构设计方案 2026.md", "文档/架构设计方案 2026.md", "file", 4096, 1764300000),
    ("projects", "app-web", "projects/app-web", "dir", None, 1764300000),
    ("projects/app-web", "node_modules", "projects/app-web/node_modules", "dir", None, 1764300000),
]

# Populate 500 direct children under projects/app-web for browse pagination testing
for i in range(500):
    name = f"module-{i:04d}.ts"
    p = f"projects/app-web/{name}"
    base_rows.append(("projects/app-web", name, p, "file", 2048 + i, 1764300000))

conn_a.executemany("INSERT INTO files VALUES(?,?,?,?,?,?)", base_rows)
conn_b.executemany("INSERT INTO files VALUES(?,?,?,?,?,?)", base_rows)

# Generate deep node_modules rows up to total_rows
remaining = max(0, total_rows - len(base_rows))
batch = []
pkgs = 200
for i in range(remaining):
    pkg = i % pkgs
    sub = (i // pkgs) % 25
    parent = f"projects/app-web/node_modules/@scope/pkg-{pkg:03d}/dist/chunks-{sub:02d}"
    name = f"chunk-{i:07d}.js"
    full_path = f"{parent}/{name}"
    batch.append((parent, name, full_path, "file", 1024 + (i % 8192), 1764300000))
    if len(batch) >= 20000:
        conn_a.executemany("INSERT OR IGNORE INTO files VALUES(?,?,?,?,?,?)", batch)
        conn_b.executemany("INSERT OR IGNORE INTO files VALUES(?,?,?,?,?,?)", batch)
        batch.clear()
if batch:
    conn_a.executemany("INSERT OR IGNORE INTO files VALUES(?,?,?,?,?,?)", batch)
    conn_b.executemany("INSERT OR IGNORE INTO files VALUES(?,?,?,?,?,?)", batch)
    batch.clear()

# Inject exact known diff oracle: 25 added, 15 modified, 10 deleted
added, modified, deleted = [], [], []
for i in range(25):
    name = f"新增文档 {i:02d}.md"
    p = f"文档/{name}"
    conn_b.execute("INSERT INTO files VALUES(?,?,?,?,?,?)", ("文档", name, p, "file", 1500 + i, 1764330000))
    added.append(p)

for i in range(15):
    name = f"module-{i:04d}.ts"
    p = f"projects/app-web/{name}"
    conn_b.execute("UPDATE files SET size = size + 512, mtime = 1764330000 WHERE parent=? AND name=?", ("projects/app-web", name))
    modified.append(p)

for i in range(15, 25):
    name = f"module-{i:04d}.ts"
    p = f"projects/app-web/{name}"
    conn_b.execute("DELETE FROM files WHERE parent=? AND name=?", ("projects/app-web", name))
    deleted.append(p)

conn_a.commit()
conn_b.commit()
conn_a.close()
conn_b.close()
print(json.dumps({"added": sorted(added), "modified": sorted(modified), "deleted": sorted(deleted)}))
`

  const out = execFileSync('/usr/bin/python3', ['-c', pyScript, dbA, dbB, String(totalRows)], {
    encoding: 'utf8',
    timeout: 60_000
  })
  return JSON.parse(out) as DiffOracleResult
}

describe('Gate A4 · Production Scale Latency, Memory & Disk Budgets', () => {
  it(
    'Bug #3 / Catalog size & schema budget: catalog-export.py must use path dictionary (parents + parent_id) and stay <= 120 MB per 1M rows',
    { timeout: 120_000 },
    () => {
      const tmp = makeTempDir('dsh-gate-a4-export-')
      const vaultsDir = path.join(tmp, 'vaults.d')
      const catalogRoot = path.join(tmp, 'catalog')
      const dupBase = path.join(tmp, 'dup-base')
      mkdirSync(vaultsDir, { recursive: true })
      mkdirSync(catalogRoot, { recursive: true })
      mkdirSync(path.join(dupBase, 'volumes-v2'), { recursive: true })
      mkdirSync(path.join(dupBase, 'receipts'), { recursive: true })
      mkdirSync(path.join(dupBase, 'file-history'), { recursive: true })

      const ver = '20261128T220000Z'
      const started = 1795903000
      writeFileSync(path.join(dupBase, 'volumes-v2', `duplicity-full.${ver}.manifest.gpg`), 'm')
      writeFileSync(
        path.join(dupBase, 'receipts', `${started}.json`),
        JSON.stringify({ started, packed_at: started + 300, version: ver })
      )

      const srcDbPath = path.join(dupBase, 'file-history', `${ver}.sqlite`)
      const seedPy = `
import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
n = int(sys.argv[2])
conn.execute("PRAGMA journal_mode=OFF")
conn.execute("PRAGMA synchronous=OFF")
conn.execute("CREATE TABLE files(parent BLOB, name BLOB, kind TEXT)")
batch = []
for i in range(n):
    pkg = i % 200
    sub = (i // 200) % 20
    parent = f"projects/app-web/node_modules/@scope/pkg-{pkg:03d}/dist/chunks-{sub:02d}".encode("utf-8")
    name = f"component-chunk-{i:07d}.js".encode("utf-8")
    batch.append((parent, name, "reg"))
    if len(batch) >= 20000:
        conn.executemany("INSERT INTO files VALUES(?,?,?)", batch)
        batch.clear()
if batch:
    conn.executemany("INSERT INTO files VALUES(?,?,?)", batch)
conn.commit()
conn.close()
`
      execFileSync('/usr/bin/python3', ['-c', seedPy, srcDbPath, String(EXPORT_BENCH_ROWS)], {
        timeout: 60_000
      })

      writeFileSync(
        path.join(vaultsDir, 'workspace-local.json'),
        JSON.stringify({
          id: 'workspace-local',
          engine: 'duplicity-legacy',
          baseDir: dupBase,
          maxIndexedSnapshots: 3
        })
      )

      const exporter = path.join(rootDir, 'linux/catalog-export.py')
      execFileSync(
        '/usr/bin/python3',
        ['-I', exporter, '--vaults-dir', vaultsDir, '--catalog-root', catalogRoot],
        {
          env: { ...process.env, SERVER_OPS_ROOT_UID: String(process.getuid?.() ?? 0) },
          encoding: 'utf8',
          timeout: 120_000
        }
      )

      const exportedDbPath = path.join(catalogRoot, 'workspace-local', 'snapshots', `${ver}.sqlite`)
      expect(existsSync(exportedDbPath)).toBe(true)

      const sizeBytes = statSync(exportedDbPath).size
      const projectedMbPerMillion = ((sizeBytes / EXPORT_BENCH_ROWS) * 1_000_000) / (1024 * 1024)

      const db = new DatabaseSync(exportedDbPath, { readOnly: true })
      try {
        const tables = (
          db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
            name: string
          }>
        ).map((t) => t.name)
        const fileCols = (
          db.prepare("SELECT name FROM pragma_table_info('files')").all() as Array<{ name: string }>
        ).map((c) => c.name)

        expect(
          tables,
          `catalog-export.py must normalize parent paths into a "parents" dictionary table (found tables: ${tables.join(', ')})`
        ).toContain('parents')
        expect(
          fileCols,
          `files table must use integer parent_id instead of duplicating full path strings (found columns: ${fileCols.join(', ')})`
        ).toContain('parent_id')
        expect(
          fileCols,
          'files table must NOT store redundant full "path" column'
        ).not.toContain('path')
      } finally {
        db.close()
      }

      expect(
        projectedMbPerMillion,
        `Catalog size projected to ${projectedMbPerMillion.toFixed(1)} MB per 1M rows (budget <= ${MAX_MB_PER_MILLION_ROWS} MB)`
      ).toBeLessThanOrEqual(MAX_MB_PER_MILLION_ROWS)
    }
  )

  it(
    `Bug #2 / Scale latency & RSS budget (${SCALE_ROWS.toLocaleString()} rows): browse p95 < 150ms, search < 800ms, diff < 2s & RSS delta < 120 MB via ATTACH DATABASE`,
    { timeout: 120_000 },
    () => {
      const catalogDir = makeTempDir('dsh-gate-a4-scale-')
      const snapAPoint = '20261128T160000Z'
      const snapBPoint = '20261128T220000Z'
      const oracle = buildLargeNormalizedCatalogPair(catalogDir, snapAPoint, snapBPoint, SCALE_ROWS)

      const snapA: SnapshotSummary = {
        point: snapAPoint,
        version: snapAPoint,
        ts: 1764345600,
        labels: ['duplicity-legacy'],
        copies: [{ vaultId: 'workspace-local', code: 'L', provider: 'local', state: 'ok' }],
        metadataComplete: true
      }
      const snapB: SnapshotSummary = {
        point: snapBPoint,
        version: snapBPoint,
        ts: 1764367200,
        labels: ['duplicity-legacy'],
        copies: [{ vaultId: 'workspace-local', code: 'L', provider: 'local', state: 'ok' }],
        metadataComplete: true
      }

      // 1. Browse single page (200 rows) p95 < 150ms
      const browseLatencies: number[] = []
      for (let i = 0; i < 10; i++) {
        const t0 = performance.now()
        const page = browseCatalogSqlite({
          catalogDir,
          snapshot: snapB,
          req: { point: snapB.point, path: 'projects/app-web', limit: 200 }
        })
        browseLatencies.push(performance.now() - t0)
        expect(page.entries.length).toBe(200)
      }
      browseLatencies.sort((a, b) => a - b)
      const browseP95 = browseLatencies[Math.min(browseLatencies.length - 1, Math.ceil(browseLatencies.length * 0.95) - 1)]
      expect(
        browseP95,
        `browse p95=${browseP95.toFixed(1)}ms exceeded budget ${MAX_BROWSE_P95_MS}ms`
      ).toBeLessThan(MAX_BROWSE_P95_MS)

      // 2. Search latency < 800ms
      const tSearch0 = performance.now()
      const searchRes = browseCatalogSqlite({
        catalogDir,
        snapshot: snapB,
        req: { point: snapB.point, path: '', query: '架构设计方案', limit: 50 }
      })
      const searchMs = performance.now() - tSearch0
      expect(searchRes.entries.length).toBeGreaterThanOrEqual(1)
      expect(
        searchMs,
        `search took ${searchMs.toFixed(1)}ms (budget < ${MAX_SEARCH_MS}ms)`
      ).toBeLessThan(MAX_SEARCH_MS)

      // 3. Diff latency < 2s + RSS delta < 120 MB + Oracle accuracy + SQLite ATTACH DATABASE architecture
      const rssBefore = process.memoryUsage().rss
      const tDiff0 = performance.now()
      const diffRes = diffCatalogSnapshots({
        catalogDir,
        snapshots: [snapA, snapB],
        req: { fromPoint: snapA.point, toPoint: snapB.point, limit: 200 }
      })
      const diffMs = performance.now() - tDiff0
      const rssDeltaMb = (process.memoryUsage().rss - rssBefore) / (1024 * 1024)

      assertDiffMatchesOracle(diffRes, oracle)

      // Architecture check: diff engine must use SQLite ATTACH DATABASE rather than JS-heap full-table Maps
      const contractSource = readFileSync(path.join(rootDir, 'src/server/backup/contract.ts'), 'utf8')
      const usesAttachDatabase = /ATTACH\s+DATABASE/i.test(contractSource)
      expect(
        usesAttachDatabase,
        `src/server/backup/contract.ts must execute snapshot diff in SQLite via ATTACH DATABASE (measured ${SCALE_ROWS} rows: diff=${diffMs.toFixed(1)}ms, rssDelta=${rssDeltaMb.toFixed(1)}MB)`
      ).toBe(true)

      expect(
        diffMs,
        `diff (${SCALE_ROWS} rows) took ${diffMs.toFixed(1)}ms (budget < ${MAX_DIFF_MS}ms)`
      ).toBeLessThan(MAX_DIFF_MS)
      expect(
        rssDeltaMb,
        `diff (${SCALE_ROWS} rows) RSS delta ${rssDeltaMb.toFixed(1)} MB exceeded budget ${MAX_RSS_DELTA_MB} MB`
      ).toBeLessThan(MAX_RSS_DELTA_MB)
    }
  )

  it('Bug #3a / install-linux.sh must strip Node include/ and support non-root dataDir off /', () => {
    const installScript = readFileSync(path.join(rootDir, 'linux/install-linux.sh'), 'utf8')
    const stripsNodeInclude = /rm\s+-rf[\s\S]{0,80}\/include\b/.test(installScript)
    const supportsDataDirOffRoot = /dataDir|SERVER_OPS_DATA_DIR|\/data\b/.test(installScript)

    expect(
      stripsNodeInclude,
      'linux/install-linux.sh must strip Node include/ directory from bundled runtime to keep runtime <= 150 MB'
    ).toBe(true)
    expect(
      supportsDataDirOffRoot,
      'linux/install-linux.sh must detect non-root data volume or configure storage.dataDir off /'
    ).toBe(true)
  })

  it('Bug #3b / profile schema must support storage.dataDir for non-root catalog/restores placement', () => {
    expect(() =>
      parseAndValidateProfile(`
schemaVersion: 1
storage:
  dataDir: /data/server-ops-agent-root
`)
    ).not.toThrow()
  })

  it('Bug #3c / only explicit live purge removes expired, unprotected restores', () => {
    const tmp = makeTempDir('dsh-gate-a4-ttl-')
    const rootState = path.join(tmp, 'root-state')
    const jobsDir = path.join(tmp, 'jobs')
    const lockDir = path.join(tmp, 'lock')
    const resultsDir = path.join(rootState, 'results')
    const restoresDir = path.join(rootState, 'restores')
    const vaultsDir = path.join(tmp, 'vaults')
    mkdirSync(jobsDir, { recursive: true, mode: 0o700 })
    mkdirSync(lockDir, { recursive: true, mode: 0o700 })
    mkdirSync(resultsDir, { recursive: true, mode: 0o750 })
    mkdirSync(restoresDir, { recursive: true, mode: 0o750 })
    mkdirSync(vaultsDir, { recursive: true, mode: 0o700 })

    // Create a 48-hour-old expired restore directory
    const expiredRestore = path.join(restoresDir, 'job-restore-expired01')
    mkdirSync(path.join(expiredRestore, 'files'), { recursive: true })
    writeFileSync(path.join(expiredRestore, 'files', 'old.txt'), 'expired restore payload')
    const fortyEightHoursAgo = new Date(Date.now() - 48 * 3600 * 1000)
    utimesSync(path.join(expiredRestore, 'files', 'old.txt'), fortyEightHoursAgo, fortyEightHoursAgo)
    utimesSync(path.join(expiredRestore, 'files'), fortyEightHoursAgo, fortyEightHoursAgo)
    utimesSync(expiredRestore, fortyEightHoursAgo, fortyEightHoursAgo)

    const uid = String(process.getuid?.() ?? 0)
    const runner = path.join(rootDir, 'linux/job-runner.py')
    const fresh = path.join(restoresDir, 'job-restore-fresh')
    mkdirSync(fresh)
    const big = path.join(fresh, 'unexpired')
    writeFileSync(big, '')
    truncateSync(big, 2 * 1024 * 1024)

    const rollback = path.join(restoresDir, 'job-restore-rollback')
    mkdirSync(path.join(rollback, 'rollback-orig'), { recursive: true })
    writeFileSync(path.join(rollback, 'rollback-orig', 'original'), 'rollback data')
    utimesSync(rollback, fortyEightHoursAgo, fortyEightHoursAgo)
    const env = {
      ...process.env,
      SERVER_OPS_JOBS_DIR: jobsDir, SERVER_OPS_RESULTS_DIR: resultsDir, SERVER_OPS_RESTORE_ROOT: restoresDir,
      SERVER_OPS_VAULTS_DIR: vaultsDir, SERVER_OPS_LOCK_FILE: path.join(lockDir, 'job-runner.lock'),
      SERVER_OPS_EXPECTED_UID: uid, SERVER_OPS_ROOT_UID: uid, SERVER_OPS_RESTORE_MAX_TOTAL_MB: '1'
    }
    const run = (dryRun: string) => execFileSync('/usr/bin/python3', ['-I', runner], {
      env: { ...env, SERVER_OPS_DRY_RUN: dryRun }, timeout: 15_000
    })
    const queue = (jobId: string, action: string, extra = {}) => writeFileSync(
      path.join(jobsDir, jobId + '.json'), JSON.stringify({ jobId, action, ...extra }), { mode: 0o600 })
    const receipt = (id: string) => JSON.parse(readFileSync(path.join(resultsDir, id + '.json'), 'utf8'))
    run('0')
    expect(existsSync(expiredRestore)).toBe(true)
    queue('job-purge-dry', 'restore.purge_expired')
    run('1')
    expect(receipt('job-purge-dry').result).toMatchObject({ candidateCount: 1, removedCount: 0, dryRun: true })
    expect(readFileSync(path.join(expiredRestore, 'files', 'old.txt'), 'utf8')).toBe('expired restore payload')
    for (const action of ['verify', 'apply']) {
      const restoreJobId = 'job-restore-' + action
      const dir = path.join(restoresDir, restoreJobId)
      mkdirSync(dir)
      writeFileSync(path.join(dir, 'saved'), action)
      utimesSync(dir, fortyEightHoursAgo, fortyEightHoursAgo)
      queue('job-z-' + action, 'restore.' + action, { restoreJobId })
    }
    queue('job-purge-real', 'restore.purge_expired')
    run('0')
    const result = receipt('job-purge-real').result
    expect(result).toMatchObject({ candidateCount: 1, removedCount: 1, dryRun: false, quotaExceeded: true })
    expect(result.totalBytes).toBe(2 * 1024 * 1024 + 'rollback dataapplyverify'.length)
    expect(existsSync(expiredRestore)).toBe(false)
    expect(statSync(big).size).toBe(2 * 1024 * 1024)
    expect(readFileSync(path.join(rollback, 'rollback-orig', 'original'), 'utf8')).toBe('rollback data')
    for (const action of ['verify', 'apply']) {
      expect(readFileSync(path.join(restoresDir, 'job-restore-' + action, 'saved'), 'utf8')).toBe(action)
    }
  })
})
