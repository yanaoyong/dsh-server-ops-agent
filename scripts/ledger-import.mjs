#!/usr/bin/env node
/**
 * Idempotent 30-day ledger importer (A9).
 *
 * Imports historical samples, cases, reports, journal_minutes, and directory_sizes
 * from a Mac/legacy SQLite ledger (and optional VictoriaMetrics JSONL export) into
 * the Linux daemon's ledger.sqlite after first service startup.
 *
 * - Strictly filters by --host
 * - Marks imported samples with source='mac-import' (or 'vm-import' for VM JSONL)
 * - Maps legacy signal 'SSH 连接' -> '本机采集'
 * - 100% idempotent across repeated runs
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

export const SIGNAL_MAP = new Map([
  ['SSH 连接', '本机采集'],
  ['失败单元', 'systemd-failed'],
  ['内核 OOM', 'oom'],
  ['可疑 IP', 'security:ssh']
])

export function mapSignalName(signal) {
  if (typeof signal !== 'string') return signal
  const mapped = SIGNAL_MAP.get(signal)
  if (mapped) return mapped
  if (signal.startsWith('挂载容量 ')) {
    const mnt = signal.slice('挂载容量 '.length).trim()
    if (mnt.startsWith('/')) return `disk:${mnt}`
  }
  return signal
}

function ensureTargetSchema(db) {
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    PRAGMA foreign_keys=ON;

    CREATE TABLE IF NOT EXISTS hosts(id TEXT PRIMARY KEY, joined INT, alias TEXT);
    CREATE TABLE IF NOT EXISTS cases(
      id TEXT PRIMARY KEY,
      host TEXT REFERENCES hosts(id),
      signal TEXT,
      opened INT,
      closed INT,
      hits INT,
      severity TEXT DEFAULT 'bad',
      title TEXT,
      summary TEXT,
      read_at INT
    );
    CREATE TABLE IF NOT EXISTS samples(
      id INTEGER PRIMARY KEY,
      host TEXT REFERENCES hosts(id),
      signal TEXT,
      ts INT,
      state TEXT,
      value TEXT,
      incident TEXT REFERENCES cases(id),
      source TEXT NOT NULL DEFAULT 'local'
    );
    CREATE TABLE IF NOT EXISTS reports(host TEXT, end INT, created INT, body TEXT, PRIMARY KEY(host, end));
    CREATE TABLE IF NOT EXISTS journal_minutes(host TEXT, minute INT, failures INT, checked INT, PRIMARY KEY(host, minute));
    CREATE TABLE IF NOT EXISTS directory_sizes(host TEXT, source TEXT, ts INT, bytes INT, reason TEXT, PRIMARY KEY(host, source, ts));
  `)
  const hasSource = db
    .prepare("SELECT 1 FROM pragma_table_info('samples') WHERE name='source'")
    .get()
  if (!hasSource) {
    db.exec("ALTER TABLE samples ADD COLUMN source TEXT NOT NULL DEFAULT 'local'")
  }
  db.exec('CREATE INDEX IF NOT EXISTS samples_dedup_idx ON samples(host, signal, ts, source)')
}

function normalizeVmMetric(record) {
  const metric = record.metric ?? {}
  const name = String(metric.__name__ ?? '')
  const mount = metric.mount ?? metric.mountpoint
  if (mount && (name.includes('disk') || name.includes('fs') || name.includes('filesystem'))) {
    return { signal: `disk:${mount}`, field: 'usedPct' }
  }
  if (name.includes('mem')) {
    return { signal: 'memory', field: 'availPct' }
  }
  if (name.includes('load') || name.includes('cpu')) {
    return { signal: 'cpu', field: 'loadPerCpu' }
  }
  return { signal: `vm:${name || 'metric'}`, field: 'value' }
}

/**
 * Programmatic entry point for importing legacy ledger + optional VM JSONL.
 */
export function importLedger(options) {
  const {
    sourceDbPath,
    targetDbPath,
    host,
    targetHost = host,
    days = 30,
    vmJsonlPath = null,
    nowTs = Math.floor(Date.now() / 1000)
  } = options

  if (!host || typeof host !== 'string') {
    throw new Error('--host is required')
  }
  if (!targetDbPath) {
    throw new Error('--target is required')
  }
  const cutoffTs = nowTs - Math.max(1, Number(days)) * 86400

  const targetDb = new DatabaseSync(targetDbPath)
  ensureTargetSchema(targetDb)

  const stats = {
    sourceHost: host,
    targetHost,
    cutoffTs,
    samplesImported: 0,
    samplesSkipped: 0,
    casesImported: 0,
    reportsImported: 0,
    journalMinutesImported: 0,
    directorySizesImported: 0,
    vmSamplesImported: 0,
    vmSamplesSkipped: 0,
    staleEmptyReportsCleared: 0
  }

  try {
    targetDb.exec('BEGIN IMMEDIATE')
    targetDb
      .prepare('INSERT OR IGNORE INTO hosts(id, joined, alias) VALUES(?, ?, NULL)')
      .run(targetHost, cutoffTs)

    const existsSampleStmt = targetDb.prepare(
      'SELECT 1 FROM samples WHERE host=? AND signal=? AND ts=? AND source=? LIMIT 1'
    )
    const insertSampleStmt = targetDb.prepare(
      'INSERT INTO samples(host, signal, ts, state, value, incident, source) VALUES(?, ?, ?, ?, ?, ?, ?)'
    )

    if (sourceDbPath) {
      if (!existsSync(sourceDbPath)) {
        throw new Error(`Source ledger not found: ${sourceDbPath}`)
      }
      const srcDb = new DatabaseSync(sourceDbPath, { readOnly: true })
      try {
        const hasTable = (tbl) =>
          Boolean(srcDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tbl))

        if (hasTable('cases')) {
          const srcCases = srcDb
            .prepare(
              'SELECT id, signal, opened, closed, hits FROM cases WHERE host=? AND (opened>=? OR closed IS NULL OR closed>=?)'
            )
            .all(host, cutoffTs, cutoffTs)
          const insCase = targetDb.prepare(
            'INSERT OR IGNORE INTO cases(id, host, signal, opened, closed, hits) VALUES(?, ?, ?, ?, ?, ?)'
          )
          for (const c of srcCases) {
            if (typeof c.signal === 'string' && c.signal.startsWith('nw_')) continue
            // Close imported legacy open cases at import timestamp so live Linux daemon remains source of truth
            const closedTs = c.closed ?? nowTs
            const res = insCase.run(
              c.id,
              targetHost,
              mapSignalName(c.signal),
              c.opened,
              closedTs,
              c.hits ?? 0
            )
            if (res.changes > 0) stats.casesImported++
          }
        }

        if (hasTable('samples')) {
          const validCaseIds = new Set(
            targetDb
              .prepare('SELECT id FROM cases WHERE host=?')
              .all(targetHost)
              .map((r) => r.id)
          )
          const srcSamples = srcDb
            .prepare(
              'SELECT signal, ts, state, value, incident FROM samples WHERE host=? AND ts>=? ORDER BY ts ASC, id ASC'
            )
            .all(host, cutoffTs)

          for (const row of srcSamples) {
            if (typeof row.signal === 'string' && row.signal.startsWith('nw_')) {
              stats.samplesSkipped++
              continue
            }
            const mappedSignal = mapSignalName(row.signal)
            const dup = existsSampleStmt.get(targetHost, mappedSignal, row.ts, 'mac-import')
            if (dup) {
              stats.samplesSkipped++
              continue
            }
            const incidentId = row.incident && validCaseIds.has(row.incident) ? row.incident : null
            insertSampleStmt.run(
              targetHost,
              mappedSignal,
              row.ts,
              row.state,
              row.value,
              incidentId,
              'mac-import'
            )
            stats.samplesImported++
          }
        }

        if (hasTable('reports')) {
          const srcReports = srcDb
            .prepare('SELECT end, created, body FROM reports WHERE host=? AND end>=?')
            .all(host, cutoffTs)
          const insReport = targetDb.prepare(
            'INSERT OR IGNORE INTO reports(host, end, created, body) VALUES(?, ?, ?, ?)'
          )
          for (const r of srcReports) {
            const res = insReport.run(targetHost, r.end, r.created, r.body)
            if (res.changes > 0) stats.reportsImported++
          }
        }

        if (hasTable('journal_minutes')) {
          const srcMins = srcDb
            .prepare('SELECT minute, failures, checked FROM journal_minutes WHERE host=? AND minute>=?')
            .all(host, cutoffTs)
          const insMin = targetDb.prepare(
            'INSERT OR IGNORE INTO journal_minutes(host, minute, failures, checked) VALUES(?, ?, ?, ?)'
          )
          for (const m of srcMins) {
            const res = insMin.run(targetHost, m.minute, m.failures, m.checked)
            if (res.changes > 0) stats.journalMinutesImported++
          }
        }

        if (hasTable('directory_sizes')) {
          const srcDirs = srcDb
            .prepare('SELECT source, ts, bytes, reason FROM directory_sizes WHERE host=? AND ts>=?')
            .all(host, cutoffTs)
          const insDir = targetDb.prepare(
            'INSERT OR IGNORE INTO directory_sizes(host, source, ts, bytes, reason) VALUES(?, ?, ?, ?, ?)'
          )
          for (const d of srcDirs) {
            const res = insDir.run(targetHost, d.source, d.ts, d.bytes, d.reason ?? 'mac-import')
            if (res.changes > 0) stats.directorySizesImported++
          }
        }
      } finally {
        srcDb.close()
      }
    }

    // Optional VictoriaMetrics JSONL import (e.g. /api/v1/export output)
    if (vmJsonlPath) {
      if (!existsSync(vmJsonlPath)) {
        throw new Error(`VictoriaMetrics JSONL file not found: ${vmJsonlPath}`)
      }
      const lines = readFileSync(vmJsonlPath, 'utf8').split('\n')
      for (const rawLine of lines) {
        const trimmed = rawLine.trim()
        if (!trimmed) continue
        const rec = JSON.parse(trimmed)
        const values = Array.isArray(rec.values) ? rec.values : []
        const timestamps = Array.isArray(rec.timestamps) ? rec.timestamps : []
        const { signal, field } = normalizeVmMetric(rec)

        const len = Math.min(values.length, timestamps.length)
        for (let i = 0; i < len; i++) {
          const rawTs = Number(timestamps[i])
          const tsSec = rawTs > 1e12 ? Math.floor(rawTs / 1000) : Math.floor(rawTs)
          if (!Number.isFinite(tsSec) || tsSec < cutoffTs) continue
          const val = Number(values[i])
          if (!Number.isFinite(val)) continue
          const dup = existsSampleStmt.get(targetHost, signal, tsSec, 'vm-import')
          if (dup) {
            stats.vmSamplesSkipped++
            continue
          }
          insertSampleStmt.run(
            targetHost,
            signal,
            tsSec,
            'ok',
            JSON.stringify({ [field]: val, metric: rec.metric ?? {} }),
            null,
            'vm-import'
          )
          stats.vmSamplesImported++
        }
      }
    }

    // Purge stale all-zero daily reports whose windows now contain imported samples
    const hasDailyReports = Boolean(
      targetDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='daily_reports'").get()
    )
    if (hasDailyReports && (stats.samplesImported > 0 || stats.vmSamplesImported > 0)) {
      const existingReports = targetDb
        .prepare('SELECT id, window_start, window_end, body FROM daily_reports WHERE host=?')
        .all(targetHost)
      const countWindowStmt = targetDb.prepare(
        'SELECT COUNT(*) AS cnt FROM samples WHERE host=? AND ts>=? AND ts<?'
      )
      const deleteReportStmt = targetDb.prepare('DELETE FROM daily_reports WHERE host=? AND id=?')
      for (const rep of existingReports) {
        let reportedSamples = 0
        try {
          const parsed = JSON.parse(rep.body)
          if (Array.isArray(parsed.coverage)) {
            for (const c of parsed.coverage) {
              if (typeof c?.sampleCount === 'number') reportedSamples += c.sampleCount
            }
          }
        } catch {
          reportedSamples = 0
        }
        if (reportedSamples === 0) {
          const cnt = countWindowStmt.get(targetHost, rep.window_start, rep.window_end)?.cnt ?? 0
          if (cnt > 0) {
            deleteReportStmt.run(targetHost, rep.id)
            stats.staleEmptyReportsCleared++
          }
        }
      }
    }

    targetDb.exec('COMMIT')
    return stats
  } catch (error) {
    try {
      targetDb.exec('ROLLBACK')
    } catch {
      // ignore
    }
    throw error
  } finally {
    targetDb.close()
  }
}

function parseCliArgs(argv) {
  const opts = { days: 30 }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (arg === '--source' && next) {
      opts.sourceDbPath = path.resolve(next)
      i++
    } else if (arg === '--target' && next) {
      opts.targetDbPath = path.resolve(next)
      i++
    } else if (arg === '--host' && next) {
      opts.host = next
      i++
    } else if (arg === '--target-host' && next) {
      opts.targetHost = next
      i++
    } else if (arg === '--days' && next) {
      opts.days = Number.parseInt(next, 10)
      i++
    } else if (arg === '--vm-jsonl' && next) {
      opts.vmJsonlPath = path.resolve(next)
      i++
    } else if (arg === '--now' && next) {
      opts.nowTs = Number.parseInt(next, 10)
      i++
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/ledger-import.mjs --source <mac-ledger.sqlite> --target <linux-ledger.sqlite> --host <hostId> [--target-host <id>] [--days 30] [--vm-jsonl <export.jsonl>]'
      )
      process.exit(0)
    }
  }
  return opts
}

const isEntry = (() => {
  if (typeof process.argv[1] !== 'string') return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href
  }
})()

if (isEntry) {
  try {
    const summary = importLedger(parseCliArgs(process.argv.slice(2)))
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
  } catch (error) {
    process.stderr.write(`ledger-import failed: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}
