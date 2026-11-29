import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { OpsApp, type OpsTab } from '../../src/client/App.js'
import { fixtureHealthy } from '../../src/shared/fixtures.js'
import { parseAndValidateProfile } from '../../src/shared/profile.js'
import type { OverviewResponse, SnapshotSummary } from '../../src/shared/protocol.js'
import {
  BackupCatalogManager,
  browseCatalogSqlite,
  diffCatalogSnapshots
} from '../../src/server/backup/index.js'
import { ServerLedger } from '../../src/server/ledger.js'
import {
  assertBackupHonesty,
  assertDiffMatchesOracle,
  assertNoNullDeltaLeak,
  assertSchemaVersionAndCompat,
  assertTopDirsMountIsolation,
  assertUnindexedHonesty,
  computeNaiveDiffOracle,
  type DirectoryBaselineRecord,
  type OracleCatalogEntry
} from '../invariants/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '../..')
const n1FixtureDir = path.join(rootDir, 'test/fixtures/n-1')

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

function createNormalizedSnapshotDb(
  dbPath: string,
  rows: Array<{ parent: string; name: string; kind: string; size: number | null; mtime: number | null }>
): void {
  mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE files(
        parent TEXT NOT NULL,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        kind TEXT NOT NULL,
        size INTEGER,
        mtime INTEGER,
        PRIMARY KEY(parent, name)
      ) WITHOUT ROWID
    `)
    const stmt = db.prepare(
      'INSERT INTO files(parent, name, path, kind, size, mtime) VALUES(?, ?, ?, ?, ?, ?)'
    )
    for (const r of rows) {
      const fullPath = r.parent ? `${r.parent}/${r.name}` : r.name
      stmt.run(r.parent, r.name, fullPath, r.kind, r.size, r.mtime)
    }
  } finally {
    db.close()
  }
}

describe('Gate A2 · Semantic Invariants (Oracle) on Adversarial Dirty Data', () => {
  it('INV-diff: exact set difference matches independent naive oracle on materialized snapshots', () => {
    const catalogDir = makeTempDir('dsh-gate-a2-diff-')
    const snapA: SnapshotSummary = {
      point: '20261128T060000Z',
      version: '20261128T060000Z',
      ts: 1764309600,
      labels: ['duplicity-legacy'],
      copies: [{ vaultId: 'workspace-local', code: 'L', provider: 'local', state: 'ok' }],
      metadataComplete: true
    }
    const snapB: SnapshotSummary = {
      point: '20261128T120000Z',
      version: '20261128T120000Z',
      ts: 1764331200,
      labels: ['duplicity-legacy'],
      copies: [{ vaultId: 'workspace-local', code: 'L', provider: 'local', state: 'ok' }],
      metadataComplete: true
    }

    const beforeRows = [
      { parent: '', name: 'docs', kind: 'dir', size: null, mtime: 1764300000 },
      { parent: 'docs', name: '设计方案 2026.md', kind: 'file', size: 1200, mtime: 1764300000 },
      { parent: 'docs', name: 'obsolete.txt', kind: 'file', size: 512, mtime: 1764300000 },
      { parent: 'docs', name: 'unchanged.md', kind: 'file', size: 800, mtime: 1764300000 }
    ]
    const afterRows = [
      { parent: '', name: 'docs', kind: 'dir', size: null, mtime: 1764300000 },
      { parent: 'docs', name: '设计方案 2026.md', kind: 'file', size: 1450, mtime: 1764325000 },
      { parent: 'docs', name: 'unchanged.md', kind: 'file', size: 800, mtime: 1764300000 },
      { parent: 'docs', name: '新增笔记.md', kind: 'file', size: 2048, mtime: 1764330000 }
    ]

    createNormalizedSnapshotDb(path.join(catalogDir, 'snapshots', `${snapA.point}.sqlite`), beforeRows)
    createNormalizedSnapshotDb(path.join(catalogDir, 'snapshots', `${snapB.point}.sqlite`), afterRows)

    const beforeMap = new Map<string, OracleCatalogEntry>(
      beforeRows.map((r) => {
        const p = r.parent ? `${r.parent}/${r.name}` : r.name
        return [p, { path: p, kind: r.kind, size: r.size, mtime: r.mtime }]
      })
    )
    const afterMap = new Map<string, OracleCatalogEntry>(
      afterRows.map((r) => {
        const p = r.parent ? `${r.parent}/${r.name}` : r.name
        return [p, { path: p, kind: r.kind, size: r.size, mtime: r.mtime }]
      })
    )

    const oracle = computeNaiveDiffOracle(beforeMap, afterMap)
    const actual = diffCatalogSnapshots({
      catalogDir,
      snapshots: [snapA, snapB],
      req: { fromPoint: snapA.point, toPoint: snapB.point, limit: 200 }
    })

    assertDiffMatchesOracle(actual, oracle)
  })

  it('Bug #2 / INV-unindexed: browse on unmaterialized snapshot must explicitly report unindexed instead of empty dir', () => {
    const catalogDir = makeTempDir('dsh-gate-a2-unindexed-browse-')
    const unindexedSnap: SnapshotSummary = {
      point: '20261125T060000Z',
      version: '20261125T060000Z',
      ts: 1764050400,
      labels: ['duplicity-legacy'],
      copies: [{ vaultId: 'workspace-local', code: 'L', provider: 'local', state: 'ok' }],
      metadataComplete: false
    }

    const res = browseCatalogSqlite({
      catalogDir,
      snapshot: unindexedSnap,
      req: { point: unindexedSnap.point, path: '' }
    })

    assertUnindexedHonesty(res as unknown as Record<string, unknown>, {
      point: unindexedSnap.point,
      indexed: false,
      hasCatalogDb: false,
      operation: 'browse'
    })
  })

  it('Bug #2 / INV-unindexed: diff and onlyChanged against unmaterialized snapshot must refuse instead of fabricating added files', () => {
    const catalogDir = makeTempDir('dsh-gate-a2-unindexed-diff-')
    const snapOldUnindexed: SnapshotSummary = {
      point: '20261128T160000Z',
      version: '20261128T160000Z',
      ts: 1764345600,
      labels: ['duplicity-legacy'],
      copies: [{ vaultId: 'workspace-local', code: 'L', provider: 'local', state: 'ok' }],
      metadataComplete: false
    }
    const snapNewIndexed: SnapshotSummary = {
      point: '20261128T220000Z',
      version: '20261128T220000Z',
      ts: 1764367200,
      labels: ['duplicity-legacy'],
      copies: [{ vaultId: 'workspace-local', code: 'L', provider: 'local', state: 'ok' }],
      metadataComplete: true
    }

    createNormalizedSnapshotDb(path.join(catalogDir, 'snapshots', `${snapNewIndexed.point}.sqlite`), [
      { parent: '', name: 'projects', kind: 'dir', size: null, mtime: 1764367000 },
      { parent: 'projects', name: 'app.ts', kind: 'file', size: 1024, mtime: 1764367000 },
      { parent: 'projects', name: 'readme.md', kind: 'file', size: 512, mtime: 1764367000 }
    ])

    let diffResult: Record<string, unknown>
    try {
      diffResult = diffCatalogSnapshots({
        catalogDir,
        snapshots: [snapOldUnindexed, snapNewIndexed],
        req: { fromPoint: snapOldUnindexed.point, toPoint: snapNewIndexed.point }
      }) as unknown as Record<string, unknown>
    } catch (err) {
      // Explicit refusal via error containing unindexed explanation satisfies INV-unindexed
      diffResult = {
        ok: false,
        rejected: true,
        state: 'unindexed',
        indexed: false,
        reason: err instanceof Error ? err.message : String(err),
        entries: [],
        summary: { added: 0, modified: 0, deleted: 0 }
      }
    }

    assertUnindexedHonesty(diffResult, {
      point: snapOldUnindexed.point,
      fromIndexed: false,
      toIndexed: true,
      operation: 'diff'
    })

    let onlyChangedResult: Record<string, unknown>
    try {
      onlyChangedResult = browseCatalogSqlite({
        catalogDir,
        snapshot: snapNewIndexed,
        compareSnapshot: snapOldUnindexed,
        req: { point: snapNewIndexed.point, path: '', onlyChanged: true }
      }) as unknown as Record<string, unknown>
    } catch (err) {
      onlyChangedResult = {
        ok: false,
        rejected: true,
        state: 'unindexed',
        indexed: false,
        reason: err instanceof Error ? err.message : String(err),
        entries: []
      }
    }

    assertUnindexedHonesty(onlyChangedResult, {
      point: snapOldUnindexed.point,
      fromIndexed: false,
      toIndexed: true,
      operation: 'onlyChanged'
    })
  })

  it('Bug #4a / INV-mount: topDirs for mount:/ must exclude child mounts (/data, /srv/app)', () => {
    const stateDir = makeTempDir('dsh-gate-a2-topdirs-mount-')
    const ledger = new ServerLedger(stateDir)
    const nowTs = 1764374400
    const prevTs = nowTs - 12 * 3600

    try {
      const id = ledger.ensureHostIdentity({
        machineId: '11223344556677889900aabbccddeeff',
        hostname: 'srv-demo-01'
      })

      ledger.recordDirectorySize(id.hostId, '/var/log', 500_000_000, prevTs)
      ledger.recordDirectorySize(id.hostId, '/var/log', 520_000_000, nowTs)
      ledger.recordDirectorySize(id.hostId, '/data/workspace', 19_266_191_360, nowTs)
      ledger.recordDirectorySize(id.hostId, '/srv/app/home', 4_629_741_568, prevTs)
      ledger.recordDirectorySize(id.hostId, '/srv/app/home', 4_629_737_472, nowTs)

      const topDirs = ledger.queryTopDirs(id.hostId, '/', nowTs)
      assertTopDirsMountIsolation('/', topDirs, ['/', '/data', '/srv/app'])
    } finally {
      ledger.close()
    }
  })

  it('Bug #4b / INV-null: topDirs must never coerce NULL baseline into 19.27 GB fake delta (bytes - null === bytes)', () => {
    const stateDir = makeTempDir('dsh-gate-a2-topdirs-null-')
    const ledger = new ServerLedger(stateDir)
    const nowTs = 1764374400
    const prevTs = nowTs - 12 * 3600

    try {
      const id = ledger.ensureHostIdentity({
        machineId: '11223344556677889900aabbccddeeff',
        hostname: 'srv-demo-01'
      })

      ledger.recordDirectorySize(id.hostId, '/var/log', 500_000_000, prevTs)
      ledger.recordDirectorySize(id.hostId, '/var/log', 520_000_000, nowTs)
      ledger.recordDirectorySize(id.hostId, '/data/workspace', 19_266_191_360, nowTs)

      // Inject historical NULL bytes rows reproducing exact legacy DB dirty rows where bytes IS NULL
      ledger.db
        .prepare('INSERT INTO directory_sizes(host, source, ts, bytes, reason) VALUES(?, ?, ?, NULL, ?)')
        .run(id.hostId, '/data/workspace', prevTs, 'legacy-timeout')
      ledger.db
        .prepare('INSERT INTO directory_sizes(host, source, ts, bytes, reason) VALUES(?, ?, ?, NULL, ?)')
        .run(id.hostId, '/var/lib/container-vol', prevTs, 'legacy-timeout')
      ledger.db
        .prepare('INSERT INTO directory_sizes(host, source, ts, bytes, reason) VALUES(?, ?, ?, NULL, ?)')
        .run(id.hostId, '/var/lib/container-vol', nowTs, 'legacy-timeout')

      const topDirs = ledger.queryTopDirs(id.hostId, '/data', nowTs)
      const rootTopDirs = ledger.queryTopDirs(id.hostId, '/', nowTs)

      const baseline = new Map<string, DirectoryBaselineRecord>([
        ['/var/log', { prevBytes: 500_000_000, currentBytes: 520_000_000 }],
        ['/data/workspace', { prevBytes: null, currentBytes: 19_266_191_360 }],
        ['/var/lib/container-vol', { prevBytes: null, currentBytes: null }]
      ])

      assertNoNullDeltaLeak(topDirs, baseline)
      assertNoNullDeltaLeak(rootTopDirs, baseline)
    } finally {
      ledger.close()
    }
  })

  it('Bug #4 / INV-mount: linux-probe.py must emit directorySizes so sampler continuously updates directory_sizes', () => {
    const probeScript = path.join(rootDir, 'linux/probes/linux-probe.py')
    const profilePayload = JSON.stringify({
      schemaVersion: 1,
      timezone: 'Asia/Shanghai',
      dailyReportHour: 7,
      sampleIntervalSec: 60,
      thresholds: { defaultMountPct: 85, mounts: { '/': { badPct: 85 } } },
      containers: [],
      httpProbes: [],
      externalSampleDbs: [],
      supervisorChecks: [],
      vaults: []
    })

    const stdout = execFileSync('/usr/bin/python3', ['-I', probeScript], {
      input: profilePayload,
      encoding: 'utf8',
      timeout: 15_000
    })
    const parsed = JSON.parse(stdout) as { directorySizes?: unknown }
    expect(
      Array.isArray(parsed.directorySizes),
      'linux-probe.py must emit directorySizes array so OpsSampler continuously refreshes directory_sizes'
    ).toBe(true)
  })

  it('Bug #7 & #2 / INV-honesty: catalog-export.py + read_backup_status must report repoSizeBytes, B/G cloud copies, and non-zero totalFiles for cached SQLites', () => {
    const tmp = makeTempDir('dsh-gate-a2-backup-')
    const vaultsDir = path.join(tmp, 'vaults.d')
    const catalogRoot = path.join(tmp, 'catalog')
    const dupBase = path.join(tmp, 'dup-base')
    const resticSrc = path.join(tmp, 'restic-src')

    mkdirSync(vaultsDir, { recursive: true })
    mkdirSync(catalogRoot, { recursive: true })
    mkdirSync(path.join(dupBase, 'volumes-v2'), { recursive: true })
    mkdirSync(path.join(dupBase, 'receipts'), { recursive: true })
    mkdirSync(path.join(dupBase, 'google-receipts'), { recursive: true })
    mkdirSync(path.join(dupBase, 'file-history'), { recursive: true })
    mkdirSync(path.join(resticSrc, 'ls'), { recursive: true })

    // Create duplicity-legacy volume + manifest + B/G receipts + file-history SQLite
    const ver = '20261128T220000Z'
    const started = 1795903000
    writeFileSync(path.join(dupBase, 'volumes-v2', `duplicity-full.${ver}.manifest.gpg`), Buffer.alloc(65536, 0x41))
    writeFileSync(path.join(dupBase, 'volumes-v2', `duplicity-full.${ver}.vol1.difftar.gpg`), Buffer.alloc(131072, 0x42))
    writeFileSync(
      path.join(dupBase, 'receipts', `${started}.json`),
      JSON.stringify({ started, packed_at: started + 400, version: ver })
    )
    writeFileSync(
      path.join(dupBase, 'google-receipts', `${started}.json`),
      JSON.stringify({ started, version: ver })
    )

    const histDb = new DatabaseSync(path.join(dupBase, 'file-history', `${ver}.sqlite`))
    histDb.exec('CREATE TABLE files(parent BLOB, name BLOB, kind TEXT)')
    histDb.prepare('INSERT INTO files VALUES(?, ?, ?)').run(Buffer.from(''), Buffer.from('app.ts'), 'reg')
    histDb.prepare('INSERT INTO files VALUES(?, ?, ?)').run(Buffer.from('src'), Buffer.from('main.ts'), 'reg')
    histDb.close()

    writeFileSync(
      path.join(vaultsDir, 'workspace-local.json'),
      JSON.stringify({
        id: 'workspace-local',
        engine: 'duplicity-legacy',
        baseDir: dupBase,
        googleReceiptsDir: path.join(dupBase, 'google-receipts'),
        baiduVaultId: 'baidu-cloud',
        googleVaultId: 'google-drive',
        maxIndexedSnapshots: 3
      })
    )

    // Also create a restic vault fixture to test second-run cached SQLite totalFiles === 0 bug
    writeFileSync(
      path.join(resticSrc, 'snapshots.json'),
      JSON.stringify([
        { id: 'abcdef0123456789', short_id: 'abcdef01', time: '2026-11-28T22:00:00Z', tags: ['daily'] }
      ])
    )
    writeFileSync(
      path.join(resticSrc, 'ls', 'abcdef01.jsonl'),
      [
        JSON.stringify({ struct_type: 'node', path: '/projects', type: 'dir', mtime: '2026-11-28T21:00:00Z' }),
        JSON.stringify({ struct_type: 'node', path: '/projects/app.ts', type: 'file', size: 4096, mtime: '2026-11-28T21:00:00Z' })
      ].join('\n') + '\n'
    )
    writeFileSync(
      path.join(vaultsDir, 'restic-local.json'),
      JSON.stringify({
        id: 'restic-local',
        engine: 'restic',
        role: 'local',
        provider: 'local',
        snapshotsJsonFile: path.join(resticSrc, 'snapshots.json'),
        lsJsonDir: path.join(resticSrc, 'ls')
      })
    )

    const exporter = path.join(rootDir, 'linux/catalog-export.py')
    const env = {
      ...process.env,
      SERVER_OPS_ROOT_UID: String(process.getuid?.() ?? 0)
    }
    // Run exporter twice (2nd run hits cached SQLite path for restic!)
    execFileSync('/usr/bin/python3', ['-I', exporter, '--vaults-dir', vaultsDir, '--catalog-root', catalogRoot], {
      env,
      encoding: 'utf8'
    })
    execFileSync('/usr/bin/python3', ['-I', exporter, '--vaults-dir', vaultsDir, '--catalog-root', catalogRoot], {
      env,
      encoding: 'utf8'
    })

    const manager = new BackupCatalogManager(
      [
        {
          id: 'workspace-local',
          label: 'Local Archive',
          engine: 'duplicity-legacy',
          role: 'local',
          provider: 'local',
          staleAfterSec: 43200,
          readOnly: false
        }
      ],
      catalogRoot
    )

    const vaultStatus = manager.getVaultStatus(started + 500)
    const snapList = manager.listSnapshots({ vaultId: 'workspace-local' })

    // 1. Check duplicity-legacy vaultStatus honesty (repoSizeBytes + B/G cloud copies)
    assertBackupHonesty(vaultStatus, snapList.snapshots, {
      exportedSqlitePoints: [ver]
    })

    // 2. Check cached restic SQLite totalFiles after 2nd exporter run
    const resticSnapshots = JSON.parse(
      readFileSync(path.join(catalogRoot, 'restic-local', 'snapshots.json'), 'utf8')
    ) as { snapshots: SnapshotSummary[] }
    assertBackupHonesty(
      { enabled: false, vaults: [] },
      resticSnapshots.snapshots,
      { exportedSqlitePoints: ['abcdef01'] }
    )
  })

  it('INV-compat: N-1 (v0.4.0-beta.2) sanitized fixtures replay and render cleanly across all 3 UI tabs', () => {
    const profileYaml = readFileSync(path.join(n1FixtureDir, 'profile.v0.4.0-beta.2.yaml'), 'utf8')
    const parsedProfile = parseAndValidateProfile(profileYaml)
    assertSchemaVersionAndCompat(parsedProfile, {
      artifactName: 'n-1 profile.yaml',
      minSchemaVersion: 1,
      requiredKeys: ['schemaVersion', 'timezone', 'thresholds', 'vaults']
    })

    const cachedOverview = JSON.parse(
      readFileSync(path.join(n1FixtureDir, 'overview-cached.v0.4.0-beta.2.json'), 'utf8')
    ) as { overview: OverviewResponse }
    const n1Fixture = {
      ...fixtureHealthy,
      overview: cachedOverview.overview
    }

    const tabs: OpsTab[] = ['overview', 'timemachine', 'activity']
    for (const tab of tabs) {
      const html = renderToStaticMarkup(
        React.createElement(OpsApp, { initialFixture: n1Fixture, initialTab: tab })
      )
      expect(html).toContain('dsh-ops-root')
    }
  })

  it('Bug #10 / INV-compat: newly exported persisted artifacts (status.json, snapshots.json, job receipt) must carry schemaVersion', () => {
    const tmp = makeTempDir('dsh-gate-a2-compat-')
    const vaultsDir = path.join(tmp, 'vaults.d')
    const catalogRoot = path.join(tmp, 'catalog')
    const dupBase = path.join(tmp, 'dup-base')
    mkdirSync(vaultsDir, { recursive: true })
    mkdirSync(catalogRoot, { recursive: true })
    mkdirSync(path.join(dupBase, 'volumes-v2'), { recursive: true })
    mkdirSync(path.join(dupBase, 'receipts'), { recursive: true })
    mkdirSync(path.join(dupBase, 'file-history'), { recursive: true })

    writeFileSync(
      path.join(vaultsDir, 'workspace-local.json'),
      JSON.stringify({
        id: 'workspace-local',
        engine: 'duplicity-legacy',
        baseDir: dupBase
      })
    )

    const exporter = path.join(rootDir, 'linux/catalog-export.py')
    execFileSync('/usr/bin/python3', ['-I', exporter, '--vaults-dir', vaultsDir, '--catalog-root', catalogRoot], {
      env: { ...process.env, SERVER_OPS_ROOT_UID: String(process.getuid?.() ?? 0) },
      encoding: 'utf8'
    })

    const statusJson = JSON.parse(
      readFileSync(path.join(catalogRoot, 'workspace-local', 'status.json'), 'utf8')
    )
    const snapshotsJson = JSON.parse(
      readFileSync(path.join(catalogRoot, 'workspace-local', 'snapshots.json'), 'utf8')
    )

    assertSchemaVersionAndCompat(statusJson, { artifactName: 'exported status.json' })
    assertSchemaVersionAndCompat(snapshotsJson, { artifactName: 'exported snapshots.json' })

    // Execute job-runner.py in dry-run mode to verify newly emitted job receipt JSON carries schemaVersion
    const jobsDir = path.join(tmp, 'jobs')
    const resultsDir = path.join(tmp, 'results')
    const restoresDir = path.join(tmp, 'restores')
    const lockDir = path.join(tmp, 'lock')
    mkdirSync(jobsDir, { recursive: true, mode: 0o700 })
    mkdirSync(resultsDir, { recursive: true, mode: 0o750 })
    mkdirSync(restoresDir, { recursive: true, mode: 0o750 })
    mkdirSync(lockDir, { recursive: true, mode: 0o700 })
    const jobFile = path.join(jobsDir, 'job-snap-compat01.json')
    writeFileSync(
      jobFile,
      JSON.stringify({ schemaVersion: 1, jobId: 'job-snap-compat01', action: 'snapshot.now' })
    )
    chmodSync(jobFile, 0o600)
    const uid = String(process.getuid?.() ?? 0)
    const runner = path.join(rootDir, 'linux/job-runner.py')
    execFileSync('/usr/bin/python3', ['-I', runner], {
      env: {
        ...process.env,
        SERVER_OPS_JOBS_DIR: jobsDir,
        SERVER_OPS_RESULTS_DIR: resultsDir,
        SERVER_OPS_RESTORE_ROOT: restoresDir,
        SERVER_OPS_VAULTS_DIR: vaultsDir,
        SERVER_OPS_LOCK_FILE: path.join(lockDir, 'job-runner.lock'),
        SERVER_OPS_EXPECTED_UID: uid,
        SERVER_OPS_ROOT_UID: uid,
        SERVER_OPS_DRY_RUN: '1'
      },
      encoding: 'utf8'
    })
    const emittedReceipt = JSON.parse(
      readFileSync(path.join(resultsDir, 'job-snap-compat01.json'), 'utf8')
    )
    assertSchemaVersionAndCompat(emittedReceipt, { artifactName: 'emitted job receipt JSON' })
  })
})
