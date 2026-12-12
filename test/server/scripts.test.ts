import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { importLedger } from '../../scripts/ledger-import.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '../..')

describe('ledger-import.mjs, linux-probe.py, and ops-switch.sh', () => {
  const dirs: string[] = []

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true })
    }
  })

  it('imports 30-day ledger rows idempotently with signal mapping, host filtering, and optional VM JSONL', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'server-ops-import-'))
    dirs.push(tmp)

    const srcPath = path.join(tmp, 'mac-ledger.sqlite')
    const dstPath = path.join(tmp, 'linux-ledger.sqlite')
    const vmPath = path.join(tmp, 'vm-export.jsonl')
    const nowTs = 1764374400

    const src = new DatabaseSync(srcPath)
    src.exec(`
      CREATE TABLE hosts(id TEXT PRIMARY KEY, joined INT, alias TEXT);
      CREATE TABLE cases(id TEXT PRIMARY KEY, host TEXT, signal TEXT, opened INT, closed INT, hits INT);
      CREATE TABLE samples(id INTEGER PRIMARY KEY, host TEXT, signal TEXT, ts INT, state TEXT, value TEXT, incident TEXT);
      CREATE TABLE reports(host TEXT, end INT, created INT, body TEXT, PRIMARY KEY(host, end));
      CREATE TABLE journal_minutes(host TEXT, minute INT, failures INT, checked INT, PRIMARY KEY(host, minute));
      CREATE TABLE directory_sizes(host TEXT, source TEXT, ts INT, bytes INT, reason TEXT, PRIMARY KEY(host, source, ts));
    `)
    src.prepare('INSERT INTO hosts VALUES(?, ?, NULL)').run('target-host', nowTs - 40 * 86400)
    src.prepare('INSERT INTO hosts VALUES(?, ?, NULL)').run('other-host', nowTs - 40 * 86400)

    // In-window samples for target-host (including legacy 'SSH 连接' -> '本机采集')
    src.prepare('INSERT INTO samples(host,signal,ts,state,value,incident) VALUES(?,?,?,?,?,NULL)').run(
      'target-host',
      'SSH 连接',
      nowTs - 3600,
      'ok',
      '{"source":"ssh"}'
    )
    src.prepare('INSERT INTO samples(host,signal,ts,state,value,incident) VALUES(?,?,?,?,?,NULL)').run(
      'target-host',
      '主机容量',
      nowTs - 3600,
      'ok',
      '{"root_used_pct":55,"available_bytes":40000000000}'
    )
    // Out-of-window sample (45 days old -> excluded)
    src.prepare('INSERT INTO samples(host,signal,ts,state,value,incident) VALUES(?,?,?,?,?,NULL)').run(
      'target-host',
      '主机容量',
      nowTs - 45 * 86400,
      'ok',
      '{"root_used_pct":40}'
    )
    // Other host sample -> excluded
    src.prepare('INSERT INTO samples(host,signal,ts,state,value,incident) VALUES(?,?,?,?,?,NULL)').run(
      'other-host',
      'SSH 连接',
      nowTs - 3600,
      'ok',
      '{"source":"ssh"}'
    )
    src.close()

    writeFileSync(
      vmPath,
      `${JSON.stringify({
        metric: { __name__: 'disk_used_pct', mount: '/data' },
        values: [81.2, 81.5],
        timestamps: [(nowTs - 7200) * 1000, (nowTs - 3600) * 1000]
      })}\n`
    )

    const first = importLedger({
      sourceDbPath: srcPath,
      targetDbPath: dstPath,
      host: 'target-host',
      days: 30,
      vmJsonlPath: vmPath,
      nowTs
    })
    expect(first.samplesImported).toBe(2)
    expect(first.vmSamplesImported).toBe(2)

    // Run a second time: 100% idempotent (0 new imports)
    const second = importLedger({
      sourceDbPath: srcPath,
      targetDbPath: dstPath,
      host: 'target-host',
      days: 30,
      vmJsonlPath: vmPath,
      nowTs
    })
    expect(second.samplesImported).toBe(0)
    expect(second.samplesSkipped).toBe(2)
    expect(second.vmSamplesImported).toBe(0)
    expect(second.vmSamplesSkipped).toBe(2)

    const dst = new DatabaseSync(dstPath, { readOnly: true })
    const rows = dst.prepare('SELECT host, signal, source FROM samples ORDER BY id ASC').all() as Array<{
      host: string
      signal: string
      source: string
    }>
    dst.close()

    expect(rows).toEqual([
      { host: 'target-host', signal: '本机采集', source: 'mac-import' },
      { host: 'target-host', signal: '主机容量', source: 'mac-import' },
      { host: 'target-host', signal: 'disk:/data', source: 'vm-import' },
      { host: 'target-host', signal: 'disk:/data', source: 'vm-import' }
    ])
  })

  it('runs profile-driven linux-probe.py with declarative externalSampleDbs', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'server-ops-probe-'))
    dirs.push(tmp)

    const extDbPath = path.join(tmp, 'ext.sqlite')
    const ext = new DatabaseSync(extDbPath)
    const nowTs = Math.floor(Date.now() / 1000)
    ext.exec(`
      CREATE TABLE ext_samples(ts INT, signal TEXT, state TEXT, value TEXT);
      INSERT INTO ext_samples VALUES(${nowTs - 30}, 'queue-depth', 'ok', '{"depth":3}');
    `)
    ext.close()

    const profile = {
      schemaVersion: 1,
      sampleIntervalSec: 60,
      thresholds: { mounts: { '/': { badPct: 90 } } },
      containers: [{ name: 'web-app', label: 'Web App', required: true }],
      httpProbes: [],
      externalSampleDbs: [
        {
          id: 'ext-queue',
          label: 'External Queue',
          dbPath: extDbPath,
          table: 'ext_samples',
          tsColumn: 'ts',
          signalColumn: 'signal',
          stateColumn: 'state',
          valueColumn: 'value',
          staleAfterSec: 300
        }
      ],
      supervisorChecks: [
        {
          id: 'app-sup',
          label: 'App Supervisor',
          container: 'web-app',
          expectedPrograms: ['worker', 'sshd']
        }
      ]
    }

    const probesDir = path.join(tmp, 'probes')
    mkdirSync(probesDir, { recursive: true })
    const snapFile = path.join(probesDir, 'containers.json')
    writeFileSync(
      snapFile,
      JSON.stringify({
        schemaVersion: 1,
        collectedAt: nowTs - 15,
        containers: [
          { name: 'web-app', label: 'Web App', image: 'nginx:alpine', state: 'running', health: 'healthy', uptimeSec: 3600, restartCount: 0 }
        ],
        supervisors: [
          { id: 'app-sup', label: 'App Supervisor', runningPrograms: ['worker', 'sshd'], stoppedPrograms: [], checkedAt: nowTs - 15 }
        ]
      })
    )

    const probePath = path.join(rootDir, 'linux/probes/linux-probe.py')
    const out = execFileSync('/usr/bin/python3', ['-I', probePath], {
      input: JSON.stringify(profile),
      env: { ...process.env, SERVER_OPS_PROBES_DIR: probesDir },
      encoding: 'utf8'
    })
    const parsed = JSON.parse(out.trim()) as {
      cpu: { cores: number }
      mounts: Array<{ mount: string }>
      containers: Array<{ name: string; state: string; health: string; stale?: boolean }>
      supervisors: Array<{ id: string; runningPrograms: string[]; stoppedPrograms: string[]; stale?: boolean }>
      externalProbes: Array<{ id: string; state: string; stale: boolean; facts: { depth: number } }>
    }
    expect(parsed.cpu.cores).toBeGreaterThan(0)
    expect(parsed.mounts.some((m) => m.mount === '/')).toBe(true)
    expect(parsed.containers).toHaveLength(1)
    expect(parsed.containers[0]).toMatchObject({ name: 'web-app', state: 'running', health: 'healthy' })
    expect(parsed.supervisors).toHaveLength(1)
    expect(parsed.supervisors[0]).toMatchObject({ id: 'app-sup', runningPrograms: ['worker', 'sshd'], stoppedPrograms: [] })
    expect(parsed.externalProbes).toHaveLength(1)
    expect(parsed.externalProbes[0]).toMatchObject({
      id: 'ext-queue',
      state: 'ok',
      stale: false,
      facts: { depth: 3 }
    })

    // Stale snapshot (> 180s old) must be marked stale / unknown
    const staleTs = nowTs - 600
    writeFileSync(
      snapFile,
      JSON.stringify({
        schemaVersion: 1,
        collectedAt: staleTs,
        containers: [{ name: 'web-app', state: 'running', health: 'healthy', restartCount: 0 }],
        supervisors: [{ id: 'app-sup', runningPrograms: ['worker', 'sshd'], stoppedPrograms: [], checkedAt: staleTs }]
      })
    )
    utimesSync(snapFile, staleTs, staleTs)
    const staleOut = execFileSync('/usr/bin/python3', ['-I', probePath], {
      input: JSON.stringify(profile),
      env: { ...process.env, SERVER_OPS_PROBES_DIR: probesDir },
      encoding: 'utf8'
    })
    const staleParsed = JSON.parse(staleOut.trim()) as {
      containers: Array<{ name: string; state: string; stale?: boolean }>
      supervisors: Array<{ id: string; stale?: boolean; detail?: string }>
    }
    expect(staleParsed.containers[0]).toMatchObject({ name: 'web-app', state: 'unknown', stale: true })
    expect(staleParsed.supervisors[0]).toMatchObject({ id: 'app-sup', stale: true })
  })

  it('switches DSH profile bundles atomically between old and new via ops-switch.sh', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'server-ops-switch-'))
    dirs.push(tmp)

    const profileCfg = path.join(tmp, 'dsh-profile.json')
    writeFileSync(
      profileCfg,
      JSON.stringify({ bundles: ['@deepseek-ai/core', '@local/server-ops-agent'] }, null, 2)
    )

    const switchScript = path.join(rootDir, 'scripts/cutover/ops-switch.sh')
    execFileSync('bash', [switchScript, 'new', '--profile-config', profileCfg], { encoding: 'utf8' })
    const afterNew = JSON.parse(readFileSync(profileCfg, 'utf8')) as { bundles: string[] }
    expect(afterNew.bundles).toEqual(['@deepseek-ai/core', 'dsh-server-ops-agent'])

    execFileSync('bash', [switchScript, 'old', '--profile-config', profileCfg], { encoding: 'utf8' })
    const afterOld = JSON.parse(readFileSync(profileCfg, 'utf8')) as { bundles: string[] }
    expect(afterOld.bundles).toEqual(['@deepseek-ai/core', '@local/server-ops-agent'])
  })

  it('omits baidu remote copy in catalog-export.py when baiduEnabled is false and keeps google-drive', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'server-ops-nobaidu-'))
    dirs.push(tmp)

    const vaultsDir = path.join(tmp, 'vaults.d')
    const catalogRoot = path.join(tmp, 'catalog')
    const baseDir = path.join(tmp, 'legacy-base')
    const volumesDir = path.join(baseDir, 'volumes-v2')
    const sealedDir = path.join(baseDir, 'sealed')
    const googleReceipts = path.join(baseDir, 'google-receipts')
    for (const d of [vaultsDir, catalogRoot, volumesDir, sealedDir, googleReceipts]) {
      mkdirSync(d, { recursive: true })
    }

    const started = 1796550000
    const ver = '20261206T100000Z'
    writeFileSync(path.join(volumesDir, `duplicity-full.${ver}.manifest.gpg`), 'dummy')
    writeFileSync(path.join(sealedDir, `${started}.json`), JSON.stringify({ started, packed_at: started + 120, version: ver }))
    writeFileSync(path.join(googleReceipts, `${started}.json`), JSON.stringify({ version: ver, verified_at: started + 1500 }))
    writeFileSync(
      path.join(vaultsDir, 'base-workspace.json'),
      JSON.stringify({
        id: 'base-workspace',
        engine: 'duplicity-legacy',
        baseDir,
        volumesDir,
        googleReceiptsDir: googleReceipts,
        baiduEnabled: false
      })
    )

    const exportScript = path.join(rootDir, 'linux/catalog-export.py')
    execFileSync('/usr/bin/python3', ['-I', exportScript, '--vaults-dir', vaultsDir, '--catalog-root', catalogRoot], {
      env: { ...process.env, SERVER_OPS_ROOT_UID: String(process.getuid?.() ?? 0) },
      encoding: 'utf8'
    })

    const status = JSON.parse(readFileSync(path.join(catalogRoot, 'base-workspace', 'status.json'), 'utf8')) as {
      remoteCopies: Array<{ code: string; provider: string; status: string }>
    }
    expect(status.remoteCopies.map((r) => r.provider)).toEqual(['google-drive'])
    expect(status.remoteCopies[0]).toMatchObject({ code: 'G', status: 'ok' })

    const snaps = JSON.parse(readFileSync(path.join(catalogRoot, 'base-workspace', 'snapshots.json'), 'utf8')) as {
      snapshots: Array<{ copies: Array<{ code: string; provider: string }> }>
    }
    expect(snaps.snapshots[0].copies.map((c) => c.code)).toEqual(['L', 'G'])
    expect(snaps.snapshots[0].copies[1]).toMatchObject({ verifiedAt: started + 1500 })
    expect(status.remoteCopies[0]).toMatchObject({ lastSuccessAt: started + 1500 })
  })

  it('prefers fresh root-exported dir-sizes.json in linux-probe.py', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'server-ops-dirprobe-'))
    dirs.push(tmp)
    const probesDir = path.join(tmp, 'probes')
    mkdirSync(probesDir, { recursive: true })
    const nowTs = Math.floor(Date.now() / 1000)
    const rootDev = statSync('/').dev
    writeFileSync(
      path.join(probesDir, 'dir-sizes.json'),
      JSON.stringify({
        schemaVersion: 1,
        collectedAt: nowTs - 10,
        directories: [
          { path: '/var/lib/codeg2', bytes: 32212254720, stDev: rootDev },
          { path: '/var/lib/containerd', bytes: 9663676416, stDev: rootDev }
        ]
      })
    )

    const probePath = path.join(rootDir, 'linux/probes/linux-probe.py')
    const out = execFileSync('/usr/bin/python3', ['-I', probePath], {
      input: JSON.stringify({ sampleIntervalSec: 60 }),
      env: { ...process.env, SERVER_OPS_PROBES_DIR: probesDir },
      encoding: 'utf8'
    })
    const parsed = JSON.parse(out.trim()) as { directorySizes: Array<{ path: string; bytes: number }> }
    expect(parsed.directorySizes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: '/var/lib/codeg2', bytes: 32212254720 }),
        expect.objectContaining({ path: '/var/lib/containerd', bytes: 9663676416 })
      ])
    )
  })
})
