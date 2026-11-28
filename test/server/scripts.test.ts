import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
      thresholds: { mounts: { '/': { badPct: 90 } } },
      containers: [],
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
      supervisorChecks: []
    }

    const probePath = path.join(rootDir, 'linux/probes/linux-probe.py')
    const out = execFileSync('/usr/bin/python3', ['-I', probePath], {
      input: JSON.stringify(profile),
      encoding: 'utf8'
    })
    const parsed = JSON.parse(out.trim()) as {
      cpu: { cores: number }
      mounts: Array<{ mount: string }>
      externalProbes: Array<{ id: string; state: string; stale: boolean; facts: { depth: number } }>
    }
    expect(parsed.cpu.cores).toBeGreaterThan(0)
    expect(parsed.mounts.some((m) => m.mount === '/')).toBe(true)
    expect(parsed.externalProbes).toHaveLength(1)
    expect(parsed.externalProbes[0]).toMatchObject({
      id: 'ext-queue',
      state: 'ok',
      stale: false,
      facts: { depth: 3 }
    })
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
})
