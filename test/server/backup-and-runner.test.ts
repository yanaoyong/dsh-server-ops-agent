import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { BackupCatalogManager } from '../../src/server/backup/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '../..')

describe('catalog-export.py, backup read adapters (duplicity-legacy & restic), and job-runner.py security', () => {
  const dirs: string[] = []

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true })
    }
  })

  it('exports keyless catalogs for duplicity-legacy and restic 0.12.1, supporting browse, LIKE search, and time-range diff', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'server-ops-backup-'))
    dirs.push(tmp)

    const vaultsDir = path.join(tmp, 'vaults.d')
    const catalogRoot = path.join(tmp, 'catalog')
    mkdirSync(vaultsDir, { recursive: true })
    mkdirSync(catalogRoot, { recursive: true })

    // 1. Seed a legacy duplicity backup directory (BLOB schema)
    const dupBase = path.join(tmp, 'dup-base')
    mkdirSync(path.join(dupBase, 'file-history'), { recursive: true })
    mkdirSync(path.join(dupBase, 'volumes-v2'), { recursive: true })
    mkdirSync(path.join(dupBase, 'receipts'), { recursive: true })
    mkdirSync(path.join(dupBase, 'sealed'), { recursive: true })

    const t1 = 1764352800 // 2025-11-28 18:00 UTC (2025-11-29 02:00 CST)
    const t2 = 1764374400 // 2025-11-29 00:00 UTC (2025-11-29 08:00 CST)
    const v1 = '20251128T180000Z'
    const v2 = '20251129T000000Z'

    writeFileSync(path.join(dupBase, 'volumes-v2', `duplicity-full.${v1}.manifest.gpg`), 'dummy')
    writeFileSync(path.join(dupBase, 'volumes-v2', `duplicity-inc.${v1}.to.${v2}.manifest.gpg`), 'dummy')
    writeFileSync(path.join(dupBase, 'receipts', `${t1}.json`), JSON.stringify({ started: t1, packed_at: t1 + 60 }))
    writeFileSync(path.join(dupBase, 'receipts', `${t2}.json`), JSON.stringify({ started: t2, packed_at: t2 + 60 }))

    const db1 = new DatabaseSync(path.join(dupBase, 'file-history', `${v1}.sqlite`))
    db1.exec('CREATE TABLE files(parent BLOB, name BLOB, kind TEXT, PRIMARY KEY(parent, name)) WITHOUT ROWID')
    db1.prepare('INSERT INTO files VALUES(?, ?, ?)').run(Buffer.from(''), Buffer.from('docs'), 'dir')
    db1.prepare('INSERT INTO files VALUES(?, ?, ?)').run(Buffer.from('docs'), Buffer.from('会议纪要.md'), 'reg')
    db1.prepare('INSERT INTO files VALUES(?, ?, ?)').run(Buffer.from('docs'), Buffer.from('deleted-note.md'), 'reg')
    db1.close()

    const db2 = new DatabaseSync(path.join(dupBase, 'file-history', `${v2}.sqlite`))
    db2.exec('CREATE TABLE files(parent BLOB, name BLOB, kind TEXT, PRIMARY KEY(parent, name)) WITHOUT ROWID')
    db2.prepare('INSERT INTO files VALUES(?, ?, ?)').run(Buffer.from(''), Buffer.from('docs'), 'dir')
    db2.prepare('INSERT INTO files VALUES(?, ?, ?)').run(Buffer.from('docs'), Buffer.from('会议纪要.md'), 'reg')
    db2.prepare('INSERT INTO files VALUES(?, ?, ?)').run(Buffer.from('docs'), Buffer.from('new-spec.md'), 'reg')
    db2.close()

    writeFileSync(
      path.join(dupBase, 'approx-meta.json'),
      JSON.stringify({
        'docs/会议纪要.md': { size: 4096, mtime: t2 - 100 },
        'docs/deleted-note.md': { size: 2048, mtime: t1 - 50 },
        'docs/new-spec.md': { size: 1024, mtime: t2 - 10 }
      })
    )

    writeFileSync(
      path.join(vaultsDir, 'legacy-local.json'),
      JSON.stringify({
        id: 'legacy-local',
        engine: 'duplicity-legacy',
        baseDir: dupBase,
        approxMetadataManifest: path.join(dupBase, 'approx-meta.json'),
        locatorHint: '/data/workspace-backup/volumes'
      })
    )

    // 2. Seed a restic 0.12.1 JSON fixture
    const resticFix = path.join(tmp, 'restic-fix')
    mkdirSync(path.join(resticFix, 'ls'), { recursive: true })
    writeFileSync(
      path.join(resticFix, 'snapshots.json'),
      JSON.stringify([
        { id: '11111111aaaaaaaa', short_id: '11111111', time: '2025-11-28T18:00:00Z', tags: ['scheduled'] },
        { id: '22222222bbbbbbbb', short_id: '22222222', time: '2025-11-29T00:00:00Z', tags: ['scheduled'] }
      ])
    )
    writeFileSync(
      path.join(resticFix, 'ls', '11111111.jsonl'),
      [
        JSON.stringify({ struct_type: 'snapshot', id: '11111111aaaaaaaa' }),
        JSON.stringify({ struct_type: 'node', path: '/app', type: 'dir', mtime: '2025-11-28T17:00:00Z' }),
        JSON.stringify({ struct_type: 'node', path: '/app/config.yaml', type: 'file', size: 512, mtime: '2025-11-28T17:00:00Z' })
      ].join('\n')
    )
    writeFileSync(
      path.join(resticFix, 'ls', '22222222.jsonl'),
      [
        JSON.stringify({ struct_type: 'snapshot', id: '22222222bbbbbbbb' }),
        JSON.stringify({ struct_type: 'node', path: '/app', type: 'dir', mtime: '2025-11-28T17:00:00Z' }),
        JSON.stringify({ struct_type: 'node', path: '/app/config.yaml', type: 'file', size: 768, mtime: '2025-11-28T23:30:00Z' }),
        JSON.stringify({ struct_type: 'node', path: '/app/new.txt', type: 'file', size: 128, mtime: '2025-11-28T23:45:00Z' })
      ].join('\n')
    )
    writeFileSync(
      path.join(vaultsDir, 'local-restic.json'),
      JSON.stringify({
        id: 'local-restic',
        engine: 'restic',
        role: 'local',
        provider: 'local',
        snapshotsJsonFile: path.join(resticFix, 'snapshots.json'),
        lsJsonDir: path.join(resticFix, 'ls'),
        resticVersion: '0.12.1'
      })
    )

    // Run catalog-export.py
    const exportScript = path.join(rootDir, 'linux/catalog-export.py')
    const out = execFileSync(
      '/usr/bin/python3',
      ['-I', exportScript, '--vaults-dir', vaultsDir, '--catalog-root', catalogRoot],
      { encoding: 'utf8' }
    )
    const exported = JSON.parse(out.trim()) as { exported: Array<{ vaultId: string; snapshots: number }> }
    expect(exported.exported).toHaveLength(2)

    // Query via BackupCatalogManager
    const manager = new BackupCatalogManager(
      [
        {
          id: 'legacy-local',
          label: 'Legacy Local',
          engine: 'duplicity-legacy',
          role: 'local',
          provider: 'local',
          staleAfterSec: 86400,
          readOnly: false
        },
        {
          id: 'local-restic',
          label: 'Local Restic',
          engine: 'restic',
          role: 'local',
          provider: 'local',
          staleAfterSec: 86400,
          readOnly: false
        }
      ],
      catalogRoot
    )

    // Duplicity browse with Chinese LIKE search & onlyChanged
    const browseSearch = manager.browse({
      vaultId: 'legacy-local',
      point: v2,
      query: '会议纪要'
    })
    expect(browseSearch.entries.map((e) => e.path)).toEqual(['docs/会议纪要.md'])
    expect(browseSearch.approximate).toBe(true)

    const browseChanged = manager.browse({
      vaultId: 'legacy-local',
      point: v2,
      path: 'docs',
      onlyChanged: true
    })
    expect(browseChanged.entries.map((e) => `${e.path}:${e.change}`)).toEqual(['docs/new-spec.md:added'])

    // Time-range misdeletion search across [t1+60, t2-60]
    const timeDiff = manager.diff({
      fromTs: t1 + 60,
      toTs: t2 - 60,
      kinds: ['deleted']
    })
    expect(timeDiff.fromPoint).toBe(v1)
    expect(timeDiff.toPoint).toBe(v2)
    expect(timeDiff.entries.map((e) => e.path)).toEqual(['docs/deleted-note.md'])

    // Restic adapter browse & diff
    const resticSnaps = manager.listSnapshots({ vaultId: 'local-restic' })
    expect(resticSnaps.snapshots.map((s) => s.point)).toEqual(['22222222', '11111111'])
    const resticBrowse = manager.browse({ vaultId: 'local-restic', point: '22222222', path: 'app' })
    expect(resticBrowse.entries.map((e) => `${e.name}:${e.change}`)).toEqual([
      'config.yaml:modified',
      'new.txt:added'
    ])
  })

  it('job-runner.py strictly rejects symlinks, non-0600 modes, wrong uid, traversal paths, and low disk space', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'server-ops-runner-'))
    dirs.push(tmp)

    const jobsDir = path.join(tmp, 'jobs')
    const resultsDir = path.join(tmp, 'results')
    const restoreRoot = path.join(tmp, 'restores')
    const lockFile = path.join(tmp, 'runner.lock')
    mkdirSync(jobsDir, { recursive: true })
    mkdirSync(resultsDir, { recursive: true })
    mkdirSync(restoreRoot, { recursive: true })

    const runnerScript = path.join(rootDir, 'linux/job-runner.py')
    const myUid = process.getuid ? process.getuid() : 0

    const runRunner = (extraEnv: Record<string, string> = {}) => {
      const stdout = execFileSync('/usr/bin/python3', ['-I', runnerScript], {
        env: {
          ...process.env,
          SERVER_OPS_JOBS_DIR: jobsDir,
          SERVER_OPS_RESULTS_DIR: resultsDir,
          SERVER_OPS_RESTORE_ROOT: restoreRoot,
          SERVER_OPS_LOCK_FILE: lockFile,
          SERVER_OPS_EXPECTED_UID: String(myUid),
          SERVER_OPS_MIN_FREE_BYTES: '1024',
          SERVER_OPS_DRY_RUN: '1',
          ...extraEnv
        },
        encoding: 'utf8'
      })
      return JSON.parse(stdout.trim()) as { processed: Array<{ jobId: string; state: string; error?: string }> }
    }

    // 1. Symlink attack rejected via O_NOFOLLOW
    const externalFile = path.join(tmp, 'outside.json')
    writeFileSync(externalFile, JSON.stringify({ jobId: 'job-symlink-01', action: 'snapshot.now' }))
    chmodSync(externalFile, 0o600)
    symlinkSync(externalFile, path.join(jobsDir, 'job-symlink-01.json'))

    // 2. Non-0600 file mode rejected
    const badModeFile = path.join(jobsDir, 'job-badmode-01.json')
    writeFileSync(badModeFile, JSON.stringify({ jobId: 'job-badmode-01', action: 'snapshot.now' }))
    chmodSync(badModeFile, 0o644)

    // 3. Path traversal in restore paths rejected
    const traversalFile = path.join(jobsDir, 'job-travers-01.json')
    writeFileSync(
      traversalFile,
      JSON.stringify({
        jobId: 'job-travers-01',
        action: 'restore',
        vaultId: 'local-restic',
        point: 'snap-001',
        paths: ['../etc/shadow']
      })
    )
    chmodSync(traversalFile, 0o600)

    // 4. Disallowed verb rejected
    const badVerbFile = path.join(jobsDir, 'job-badverb-01.json')
    writeFileSync(badVerbFile, JSON.stringify({ jobId: 'job-badverb-01', action: 'exec-shell' }))
    chmodSync(badVerbFile, 0o600)

    // 5. Valid 0600 restore job succeeds into isolated directory
    const validFile = path.join(jobsDir, 'job-restore-ok1.json')
    writeFileSync(
      validFile,
      JSON.stringify({
        jobId: 'job-restore-ok1',
        action: 'restore',
        vaultId: 'local-restic',
        point: 'snap-001',
        paths: ['docs/guide.md']
      })
    )
    chmodSync(validFile, 0o600)

    const res = runRunner()
    const byId = new Map(res.processed.map((p) => [p.jobId, p]))

    expect(byId.get('job-symlink-01')?.state).toBe('failed')
    expect(byId.get('job-symlink-01')?.error).toMatch(/symlink|open/i)

    expect(byId.get('job-badmode-01')?.state).toBe('failed')
    expect(byId.get('job-badmode-01')?.error).toMatch(/0o600/i)

    expect(byId.get('job-travers-01')?.state).toBe('failed')
    expect(byId.get('job-travers-01')?.error).toMatch(/\.\./)

    expect(byId.get('job-badverb-01')?.state).toBe('failed')
    expect(byId.get('job-badverb-01')?.error).toMatch(/Disallowed/i)

    expect(byId.get('job-restore-ok1')?.state).toBe('done')
    const receipt = JSON.parse(readFileSync(path.join(resultsDir, 'job-restore-ok1.json'), 'utf8'))
    expect(receipt.state).toBe('done')
    expect(receipt.result.overwriteOriginal).toBe(false)
    expect(existsSync(receipt.result.directory)).toBe(true)

    // 6. Wrong UID rejected
    const uidFile = path.join(jobsDir, 'job-baduid-01.json')
    writeFileSync(uidFile, JSON.stringify({ jobId: 'job-baduid-01', action: 'snapshot.now' }))
    chmodSync(uidFile, 0o600)
    const uidRes = runRunner({ SERVER_OPS_EXPECTED_UID: String(myUid + 9999) })
    expect(uidRes.processed[0].state).toBe('failed')
    expect(uidRes.processed[0].error).toMatch(/uid/i)

    // 7. Space check failure rejected (impossibly high min free bytes)
    const spaceFile = path.join(jobsDir, 'job-nospace-01.json')
    writeFileSync(
      spaceFile,
      JSON.stringify({
        jobId: 'job-nospace-01',
        action: 'restore',
        vaultId: 'local-restic',
        point: 'snap-001',
        paths: ['docs/guide.md']
      })
    )
    chmodSync(spaceFile, 0o600)
    const spaceRes = runRunner({ SERVER_OPS_MIN_FREE_BYTES: String(1024 ** 6) })
    expect(spaceRes.processed[0].state).toBe('failed')
    expect(spaceRes.processed[0].error).toMatch(/space/i)
  })
})
