import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  ActivityFeedItem,
  ActivityKind,
  ActivityListRequest,
  ActivityListResponse,
  AgentProposalRecord,
  AgentProposalStatus,
  AgentRecordResponse,
  AgentRunMode,
  AgentRunRecord,
  AgentRunStatus,
  AgentRunTriggerKind,
  DirectoryUsageItem,
  HealthState,
  HistoryRange,
  IncidentDetailResponse,
  IncidentSampleEvidence,
  OncallMeta,
  OncallBudgetStatus,
  OncallOverviewSummary,
  ReportDetailRequest,
  ReportDetailResponse,
  ResourceHistoryRequest,
  ResourceHistoryResponse,
  ResourceSamplePoint
} from '../shared/protocol.js'
import { validateServerId } from '../shared/protocol.js'
import { type ActionCooldownState, type ActionOutcome, formatCalendarDayKey, type OncallRules } from '../shared/rules.js'

export const COLLECTOR_SIGNAL = '本机采集'
export const LEGACY_SSH_SIGNAL = 'SSH 连接'
export const DEFAULT_SAMPLE_RETENTION_DAYS = 30

export function nowSec(): number {
  return Math.floor(Date.now() / 1000)
}

export function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

export interface HostIdentity {
  hostId: string
  machineHash: string
  serverId: string
  hostname: string
}

export interface ObserveOptions {
  source?: string
  openCase?: boolean
  minConsecutiveBad?: number
  minConsecutiveOk?: number
  closeOnWarn?: boolean
  title?: string
  summary?: string
  severity?: HealthState
}

export interface SampleRow {
  id: number
  host: string
  signal: string
  ts: number
  state: HealthState
  value: string
  incident: string | null
  source: string
}

export interface CaseRow {
  id: string
  host: string
  signal: string
  opened: number
  closed: number | null
  hits: number
  severity: HealthState | null
  title: string | null
  summary: string | null
  read_at: number | null
}

export interface MountDeltaResult {
  delta24hBytes: number | null
  estimatedDaysLeft: number | null
  lowConfidence?: boolean
}

const RANGE_SECONDS: Record<HistoryRange, number> = {
  '1h': 3600,
  '6h': 6 * 3600,
  '24h': 24 * 3600,
  '7d': 7 * 86400
}

export class ServerLedger {
  readonly db: DatabaseSync
  readonly dbPath: string
  private checkpointAfterCommit = false
  private incrementalVacuumAfterCommit = false
  private writeChain: Promise<unknown> = Promise.resolve()

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    this.dbPath = path.join(stateDir, 'ledger.sqlite')
    this.db = new DatabaseSync(this.dbPath)
    this.initSchema()
  }

  close(): void {
    this.db.close()
  }

  /**
   * Single-writer queue to serialize concurrent async writes cleanly onto SQLite WAL.
   */
  enqueueWrite<T>(work: () => T): Promise<T> {
    const next = this.writeChain.then(() => this.atomic(work))
    this.writeChain = next.catch(() => undefined)
    return next
  }

  atomic<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = work()
      this.db.exec('COMMIT')
      if (this.incrementalVacuumAfterCommit) {
        this.incrementalVacuumAfterCommit = false
        try {
          this.db.exec('PRAGMA incremental_vacuum(16384)')
        } catch {
          // ignore if auto_vacuum is not enabled on legacy DB yet
        }
      }
      if (this.checkpointAfterCommit) {
        this.checkpointAfterCommit = false
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      }
      return value
    } catch (error) {
      try {
        this.checkpointAfterCommit = false
        this.incrementalVacuumAfterCommit = false
        this.db.exec('ROLLBACK')
      } catch {
        // ignore rollback error when already rolled back
      }
      throw error
    }
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA auto_vacuum=INCREMENTAL;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA busy_timeout=5000;
      PRAGMA foreign_keys=ON;

      CREATE TABLE IF NOT EXISTS oncall_meta(
        host TEXT PRIMARY KEY,
        metadata TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS hosts(
        id TEXT PRIMARY KEY,
        joined INT,
        alias TEXT
      );
      CREATE TABLE IF NOT EXISTS retired_hosts(host TEXT PRIMARY KEY);
      CREATE VIEW IF NOT EXISTS workbench_hosts AS
        SELECT * FROM hosts WHERE id NOT IN (SELECT host FROM retired_hosts);
      CREATE TABLE IF NOT EXISTS identities(
        host TEXT PRIMARY KEY REFERENCES hosts(id),
        machine TEXT
      );
      CREATE TABLE IF NOT EXISTS enrolled(
        host TEXT PRIMARY KEY REFERENCES hosts(id)
      );
      CREATE TABLE IF NOT EXISTS linux_service_identity(
        slot INTEGER PRIMARY KEY CHECK(slot=1),
        id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cases(
        id TEXT PRIMARY KEY,
        host TEXT REFERENCES hosts(id),
        signal TEXT,
        opened INT,
        closed INT,
        hits INT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS active_case ON cases(host, signal) WHERE closed IS NULL;

      CREATE TABLE IF NOT EXISTS samples(
        id INTEGER PRIMARY KEY,
        host TEXT REFERENCES hosts(id),
        signal TEXT,
        ts INT,
        state TEXT,
        value TEXT,
        incident TEXT REFERENCES cases(id)
      );
      CREATE INDEX IF NOT EXISTS series ON samples(host, signal, ts);

      CREATE TABLE IF NOT EXISTS audit(
        seq INTEGER PRIMARY KEY,
        incident TEXT,
        ts INT,
        actor TEXT,
        kind TEXT,
        detail TEXT
      );
      CREATE TRIGGER IF NOT EXISTS audit_update BEFORE UPDATE ON audit
        BEGIN SELECT RAISE(ABORT, 'append only'); END;
      CREATE TRIGGER IF NOT EXISTS audit_delete BEFORE DELETE ON audit
        BEGIN SELECT RAISE(ABORT, 'append only'); END;

      CREATE TABLE IF NOT EXISTS reports(
        host TEXT,
        end INT,
        created INT,
        body TEXT,
        PRIMARY KEY(host, end)
      );
      CREATE TABLE IF NOT EXISTS report_verifications(
        host TEXT NOT NULL,
        report_id TEXT NOT NULL,
        snapshot_at INTEGER NOT NULL,
        point TEXT NOT NULL,
        verified_at INTEGER NOT NULL,
        PRIMARY KEY(host, report_id, snapshot_at, point)
      );
      CREATE TABLE IF NOT EXISTS daily_reports(
        id TEXT PRIMARY KEY,
        host TEXT NOT NULL,
        date TEXT NOT NULL,
        window_start INT NOT NULL,
        window_end INT NOT NULL,
        generated_at INT NOT NULL,
        status TEXT NOT NULL,
        body TEXT NOT NULL,
        UNIQUE(host, date)
      );
      CREATE INDEX IF NOT EXISTS daily_reports_host_ts ON daily_reports(host, generated_at DESC);

      CREATE TABLE IF NOT EXISTS journal_gaps(
        host TEXT,
        start INT,
        end INT,
        cursor INT,
        tries INT DEFAULT 0,
        PRIMARY KEY(host, start, end)
      );
      CREATE TABLE IF NOT EXISTS journal_minutes(
        host TEXT,
        minute INT,
        failures INT,
        checked INT,
        PRIMARY KEY(host, minute)
      );
      CREATE TABLE IF NOT EXISTS directory_sizes(
        host TEXT,
        source TEXT,
        ts INT,
        bytes INT,
        reason TEXT,
        PRIMARY KEY(host, source, ts)
      );
      CREATE TABLE IF NOT EXISTS alert_streaks(
        host TEXT NOT NULL,
        signal TEXT NOT NULL,
        state TEXT NOT NULL,
        count INT NOT NULL,
        updated_at INT NOT NULL,
        PRIMARY KEY(host, signal)
      );
      CREATE TABLE IF NOT EXISTS idempotency_keys(
        request_id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        job_id TEXT NOT NULL,
        created_at INT NOT NULL
      );

      -- V3 Phase 2: 24h Oncall Agent runs, L2 approval proposals & action cooldowns
      CREATE TABLE IF NOT EXISTS agent_runs(
        id TEXT PRIMARY KEY,
        host TEXT NOT NULL,
        trigger_kind TEXT NOT NULL,
        trigger_ref TEXT,
        status TEXT NOT NULL,
        mode TEXT NOT NULL,
        started_at INT NOT NULL,
        finished_at INT,
        steps_used INT NOT NULL DEFAULT 0,
        tokens_used INT NOT NULL DEFAULT 0,
        summary TEXT NOT NULL,
        evidence_json TEXT,
        day_key TEXT NOT NULL,
        schema_version INT NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS agent_runs_host_started ON agent_runs(host, started_at DESC);
      CREATE INDEX IF NOT EXISTS agent_runs_host_day ON agent_runs(host, day_key);

      CREATE TABLE IF NOT EXISTS agent_proposals(
        id TEXT PRIMARY KEY,
        run_id TEXT,
        host TEXT NOT NULL,
        level TEXT NOT NULL DEFAULT 'L2',
        action TEXT NOT NULL,
        target TEXT NOT NULL,
        params_json TEXT NOT NULL,
        title TEXT NOT NULL,
        rationale TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INT NOT NULL,
        decided_at INT,
        decided_by TEXT,
        decision_note TEXT,
        job_id TEXT,
        schema_version INT NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS agent_proposals_host_status ON agent_proposals(host, status, created_at DESC);

      CREATE TABLE IF NOT EXISTS action_cooldowns(
        host TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT NOT NULL,
        last_attempt_at INT NOT NULL,
        last_result TEXT NOT NULL,
        consecutive_failures INT NOT NULL DEFAULT 0,
        first_failure_at INT,
        locked_until INT,
        PRIMARY KEY(host, action, target)
      );
    `)

    // Backward-compatible column migrations for existing v0.2/v0.3 ledgers
    this.ensureColumn('samples', 'source', "TEXT NOT NULL DEFAULT 'local'")
    this.ensureColumn('cases', 'severity', "TEXT DEFAULT 'bad'")
    this.ensureColumn('cases', 'title', 'TEXT')
    this.ensureColumn('cases', 'summary', 'TEXT')
    this.ensureColumn('cases', 'read_at', 'INT')
    this.ensureColumn('directory_sizes', 'dev_id', 'INT')

    this.db.exec(`
      DROP INDEX IF EXISTS samples_host_source_ts;
      DROP INDEX IF EXISTS samples_dedup_idx;
      CREATE INDEX IF NOT EXISTS samples_host_ts ON samples(host, ts);
      CREATE INDEX IF NOT EXISTS cases_host_opened ON cases(host, opened DESC);
    `)

    // Legacy databases created with default auto_vacuum=NONE (0) require a one-time VACUUM
    // for PRAGMA auto_vacuum=INCREMENTAL (2) to take effect and actually reclaim disk pages.
    const avRow = this.db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: number } | undefined
    if (avRow && avRow.auto_vacuum === 0) {
      this.db.exec('PRAGMA auto_vacuum=INCREMENTAL; VACUUM;')
    }
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const existing = this.db
      .prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name=?`)
      .get(column)
    if (!existing) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
    }
  }

  ensureHostIdentity(options: {
    machineId?: string
    configuredHost?: string
    hostname?: string
    serverId?: string
  } = {}): HostIdentity {
    let rawMachineId = options.machineId
    if (!rawMachineId) {
      if (existsSync('/etc/machine-id')) {
        rawMachineId = readFileSync('/etc/machine-id', 'utf8').trim()
      } else {
        // Fallback for non-Linux test runs
        rawMachineId = sha256Hex(`${os.hostname()}:${this.dbPath}`).slice(0, 32)
      }
    }
    if (!/^[a-fA-F0-9]{32}$/.test(rawMachineId) || /^0+$/.test(rawMachineId)) {
      throw new Error('Invalid Linux machine-id')
    }
    const machineHash = sha256Hex(rawMachineId)
    const hostLabel = (options.hostname ?? os.hostname()).toLowerCase().split('.')[0] || 'linux-host'
    const configuredHost = options.configuredHost
    const validHost = (id: string) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$/.test(id)
    if (configuredHost !== undefined && !validHost(configuredHost)) {
      throw new Error(`Invalid configured host id: ${configuredHost}`)
    }

    return this.atomic(() => {
      const hosts = this.db
        .prepare('SELECT h.id, i.machine FROM hosts h LEFT JOIN identities i ON i.host = h.id')
        .all() as Array<{ id: string; machine: string | null }>
      const existing = hosts[0]
      if (existing && existing.machine && existing.machine !== machineHash) {
        throw new Error('Ledger identity does not match local machine-id')
      }
      const savedRow = this.db
        .prepare('SELECT id FROM linux_service_identity WHERE slot=1')
        .get() as { id: string } | undefined

      const serverId = validateServerId(
        options.serverId ??
          savedRow?.id ??
          (existing ? sha256Hex(`server-ops-agent:${machineHash}`) : randomBytes(32).toString('hex'))
      )
      const hostId =
        existing?.id ??
        configuredHost ??
        (validHost(hostLabel) ? hostLabel : `linux-${serverId.slice(0, 12)}`)

      this.db
        .prepare('INSERT OR IGNORE INTO linux_service_identity(slot, id) VALUES(1, ?)')
        .run(serverId)
      this.db
        .prepare('INSERT OR IGNORE INTO hosts(id, joined, alias) VALUES(?, ?, NULL)')
        .run(hostId, nowSec())
      this.db
        .prepare('INSERT OR IGNORE INTO identities(host, machine) VALUES(?, ?)')
        .run(hostId, machineHash)
      this.db.prepare('INSERT OR IGNORE INTO enrolled(host) VALUES(?)').run(hostId)

      return {
        hostId,
        machineHash,
        serverId,
        hostname: options.hostname ?? os.hostname()
      }
    })
  }

  audit(incident: string | null, actor: string, kind: string, detail: unknown, ts = nowSec()): void {
    this.db
      .prepare('INSERT INTO audit(incident, ts, actor, kind, detail) VALUES(?, ?, ?, ?, ?)')
      .run(incident, ts, actor, kind, JSON.stringify(detail))
  }

  observe(
    host: string,
    signal: string,
    state: HealthState,
    facts: Record<string, unknown>,
    ts = nowSec(),
    options: ObserveOptions = {}
  ): string | null {
    const source = options.source ?? 'local'
    const openCase = options.openCase ?? true
    const minConsecutiveBad = Math.max(1, options.minConsecutiveBad ?? 1)
    const minConsecutiveOk = Math.max(1, options.minConsecutiveOk ?? 1)

    const run = (): string | null => {
      // Track streak for hysteresis / consecutive alert criteria
      const prevStreak = this.db
        .prepare('SELECT state, count FROM alert_streaks WHERE host=? AND signal=?')
        .get(host, signal) as { state: string; count: number } | undefined

      const nextCount = prevStreak && prevStreak.state === state ? prevStreak.count + 1 : 1
      this.db
        .prepare(
          `INSERT INTO alert_streaks(host, signal, state, count, updated_at)
           VALUES(?, ?, ?, ?, ?)
           ON CONFLICT(host, signal) DO UPDATE SET state=excluded.state, count=excluded.count, updated_at=excluded.updated_at`
        )
        .run(host, signal, state, nextCount, ts)

      let activeCase = this.db
        .prepare('SELECT * FROM cases WHERE host=? AND signal=? AND closed IS NULL')
        .get(host, signal) as CaseRow | undefined

      const isAbnormal = state === 'bad'
      if (isAbnormal && !activeCase && openCase && nextCount >= minConsecutiveBad) {
        const id = `inc-${randomUUID().replace(/-/g, '').slice(0, 16)}`
        const title = options.title ?? `${signal} 异常`
        const summary = options.summary ?? summarizeFacts(signal, facts)
        const severity = options.severity ?? 'bad'
        this.db
          .prepare(
            'INSERT INTO cases(id, host, signal, opened, closed, hits, severity, title, summary, read_at) VALUES(?, ?, ?, ?, NULL, 0, ?, ?, ?, NULL)'
          )
          .run(id, host, signal, ts, severity, title, summary)
        this.audit(id, 'collector', '告警', { host, signal, facts }, ts)
        activeCase = {
          id,
          host,
          signal,
          opened: ts,
          closed: null,
          hits: 0,
          severity,
          title,
          summary,
          read_at: null
        }
      }

      const result = this.db
        .prepare(
          'INSERT INTO samples(host, signal, ts, state, value, incident, source) VALUES(?, ?, ?, ?, ?, ?, ?)'
        )
        .run(host, signal, ts, state, JSON.stringify(facts), activeCase?.id ?? null, source)

      if (activeCase && isAbnormal) {
        const nextSummary = options.summary ?? summarizeFacts(signal, facts)
        this.db
          .prepare('UPDATE cases SET hits = hits + 1, summary = COALESCE(?, summary) WHERE id=?')
          .run(nextSummary, activeCase.id)
      }

      const canClose = state === 'ok' || (options.closeOnWarn === true && state === 'warn')
      if (activeCase && canClose && nextCount >= minConsecutiveOk) {
        this.db.prepare('UPDATE cases SET closed=? WHERE id=?').run(ts, activeCase.id)
        this.audit(
          activeCase.id,
          'collector',
          '业务恢复',
          { evidence: Number(result.lastInsertRowid), facts },
          ts
        )
      }

      return activeCase?.id ?? null
    }

    return this.db.isTransaction ? run() : this.atomic(run)
  }

  hasActiveCaseOrBadStreak(host: string, signal: string): boolean {
    const active = this.db
      .prepare('SELECT 1 FROM cases WHERE host=? AND signal=? AND closed IS NULL LIMIT 1')
      .get(host, signal)
    if (active) return true
    const streak = this.db
      .prepare("SELECT 1 FROM alert_streaks WHERE host=? AND signal=? AND state != 'ok' LIMIT 1")
      .get(host, signal)
    return Boolean(streak)
  }

  recordDirectorySize(
    host: string,
    dirPath: string,
    bytes: number,
    ts = nowSec(),
    reason = 'probe',
    devId: number | null = null
  ): void {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
      return
    }
    const safeDev = typeof devId === 'number' && Number.isInteger(devId) ? devId : null
    this.db
      .prepare(
        'INSERT OR REPLACE INTO directory_sizes(host, source, ts, bytes, reason, dev_id) VALUES(?, ?, ?, ?, ?, ?)'
      )
      .run(host, dirPath, ts, Math.max(0, Math.round(bytes)), reason, safeDev)
  }

  recordSshMinute(host: string, minuteTs: number, failures: number, checked = nowSec()): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO journal_minutes(host, minute, failures, checked) VALUES(?, ?, ?, ?)'
      )
      .run(host, minuteTs, Math.max(0, Math.trunc(failures)), checked)
  }

  getSshHourly24h(host: string, nowTs = nowSec()): { hourly: number[]; total24h: number } {
    const endHour = Math.floor(nowTs / 3600) * 3600 + 3600
    const startHour = endHour - 24 * 3600
    const rows = this.db
      .prepare(
        'SELECT minute, failures FROM journal_minutes WHERE host=? AND minute>=? AND minute<?'
      )
      .all(host, startHour, endHour) as Array<{ minute: number; failures: number }>

    const buckets = new Array<number>(24).fill(0)
    let total = 0
    for (const row of rows) {
      const idx = Math.floor((row.minute - startHour) / 3600)
      if (idx >= 0 && idx < 24) {
        buckets[idx] += row.failures
        total += row.failures
      }
    }
    return { hourly: buckets, total24h: total }
  }

  getLatestSample(host: string, signal: string): SampleRow | undefined {
    return this.db
      .prepare(
        'SELECT id, host, signal, ts, state, value, incident, source FROM samples WHERE host=? AND signal=? ORDER BY ts DESC, id DESC LIMIT 1'
      )
      .get(host, signal) as SampleRow | undefined
  }

  getSparkline(host: string, signal: string, field: string, limit = 24): number[] {
    const rows = this.db
      .prepare(
        'SELECT value FROM samples WHERE host=? AND signal=? AND state != ? ORDER BY ts DESC, id DESC LIMIT ?'
      )
      .all(host, signal, 'unknown', limit) as Array<{ value: string }>
    const values: number[] = []
    for (let i = rows.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(rows[i].value) as Record<string, unknown>
        const v = parsed[field]
        if (typeof v === 'number' && Number.isFinite(v)) {
          values.push(Number(v.toFixed(2)))
        }
      } catch {
        // skip invalid JSON
      }
    }
    return values
  }

  computeMountDelta24h(
    host: string,
    mount: string,
    nowTs = nowSec(),
    sampleIntervalSec = 60
  ): MountDeltaResult {
    const signal = mountSignalName(mount)
    const fallbackLegacy = mount === '/' ? '主机容量' : `挂载容量 ${mount}`
    const since = nowTs - 24 * 3600

    let rows = this.db
      .prepare(
        `SELECT ts, value FROM samples
         WHERE host=? AND signal=? AND ts>=? AND ts<=? AND state != 'unknown'
         ORDER BY ts ASC, id ASC`
      )
      .all(host, signal, since, nowTs) as Array<{ ts: number; value: string }>

    if (rows.length < 2) {
      rows = this.db
        .prepare(
          `SELECT ts, value FROM samples
           WHERE host=? AND signal IN (?, ?) AND ts>=? AND ts<=? AND state != 'unknown'
           ORDER BY ts ASC, id ASC`
        )
        .all(host, signal, fallbackLegacy, since, nowTs) as Array<{ ts: number; value: string }>
    }

    const points: Array<{ ts: number; availBytes: number }> = []
    for (const r of rows) {
      try {
        const parsed = JSON.parse(r.value) as Record<string, unknown>
        const avail =
          typeof parsed.availBytes === 'number'
            ? parsed.availBytes
            : typeof parsed.available_bytes === 'number'
              ? parsed.available_bytes
              : null
        if (avail !== null && Number.isFinite(avail) && avail >= 0) {
          points.push({ ts: r.ts, availBytes: avail })
        }
      } catch {
        // skip
      }
    }

    return evaluateMountDelta24hPoints(points, since, nowTs, sampleIntervalSec)
  }

  getContainerRestartDelta24h(host: string, containerName: string, currentRestarts: number, nowTs = nowSec()): number {
    const since = nowTs - 24 * 3600
    const row = this.db
      .prepare(
        `SELECT value FROM samples
         WHERE host=? AND signal=? AND ts>=? AND state != 'unknown'
         ORDER BY ts ASC, id ASC LIMIT 1`
      )
      .get(host, `container:${containerName}`, since) as { value: string } | undefined
    if (!row) return 0
    try {
      const parsed = JSON.parse(row.value) as Record<string, unknown>
      const prev = typeof parsed.restartCount === 'number' ? parsed.restartCount : currentRestarts
      return Math.max(0, currentRestarts - prev)
    } catch {
      return 0
    }
  }

  getActiveIncidents(host: string): CaseRow[] {
    return this.db
      .prepare(
        'SELECT id, host, signal, opened, closed, hits, severity, title, summary, read_at FROM cases WHERE host=? AND closed IS NULL ORDER BY opened DESC'
      )
      .all(host) as unknown as CaseRow[]
  }

  getUnreadAlertCount(host: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM cases WHERE host=? AND closed IS NULL AND read_at IS NULL')
      .get(host) as { cnt: number }
    return row.cnt
  }

  queryResourceHistory(
    host: string,
    req: ResourceHistoryRequest,
    sampleIntervalSec = 60,
    nowTs = nowSec()
  ): ResourceHistoryResponse {
    const range: HistoryRange = req.range in RANGE_SECONDS ? req.range : '24h'
    const windowSec = RANGE_SECONDS[range]
    const toTs = nowTs
    const fromTs = toTs - windowSec
    const resource = req.resource || 'mount:/'

    const signals = resolveSignalsForResource(resource)
    const placeholders = signals.map(() => '?').join(', ')
    const rows = this.db
      .prepare(
        `SELECT ts, state, value FROM samples
         WHERE host=? AND signal IN (${placeholders}) AND ts>=? AND ts<=?
         ORDER BY ts ASC, id ASC`
      )
      .all(host, ...signals, fromTs, toTs) as Array<{ ts: number; state: string; value: string }>

    const bucketSec = range === '7d' ? 3600 : range === '24h' ? 300 : sampleIntervalSec
    const points: ResourceSamplePoint[] = []
    const validTimestamps: number[] = []

    // Downsample into buckets while keeping exact timestamps for gap detection
    let lastBucket = -1
    for (const row of rows) {
      if (row.state === 'unknown') continue
      validTimestamps.push(row.ts)
      const bucket = Math.floor(row.ts / bucketSec)
      let parsed: Record<string, unknown>
      try {
        parsed = JSON.parse(row.value) as Record<string, unknown>
      } catch {
        continue
      }
      const pt = extractResourcePoint(row.ts, resource, parsed)
      if (bucket === lastBucket && points.length > 0) {
        points[points.length - 1] = { ...points[points.length - 1], ...pt }
      } else {
        points.push(pt)
        lastBucket = bucket
      }
    }

    const gaps = computeGaps(validTimestamps, fromTs, toTs, Math.max(sampleIntervalSec * 3, 180))

    let topDirs: DirectoryUsageItem[] | undefined
    if (req.includeTopDirs && (resource.startsWith('mount:') || resource.startsWith('/'))) {
      const mountPrefix = resource.startsWith('mount:') ? resource.slice('mount:'.length) : resource
      topDirs = this.queryTopDirs(host, mountPrefix, nowTs)
    }

    return {
      resource,
      range,
      intervalSec: bucketSec,
      fromTs,
      toTs,
      points,
      gaps,
      ...(topDirs !== undefined ? { topDirs } : {})
    }
  }

  private discoverKnownMounts(host: string): Array<{ mount: string; stDev: number | null }> {
    const mountMap = new Map<string, number | null>()
    const sigRows = this.db
      .prepare(
        `SELECT DISTINCT signal FROM samples
         WHERE host=? AND (signal LIKE 'disk:/%' OR signal LIKE '挂载容量 /%')`
      )
      .all(host) as Array<{ signal: string }>

    for (const r of sigRows) {
      const m = r.signal.startsWith('disk:')
        ? normalizeMount(r.signal.slice(5))
        : normalizeMount(r.signal.slice('挂载容量 '.length))
      if (!mountMap.has(m)) {
        mountMap.set(m, null)
      }
    }

    for (const m of mountMap.keys()) {
      const latest = this.getLatestSample(host, mountSignalName(m))
      if (!latest) continue
      try {
        const parsed = JSON.parse(latest.value) as Record<string, unknown>
        if (typeof parsed.stDev === 'number' && Number.isInteger(parsed.stDev)) {
          mountMap.set(m, parsed.stDev)
        }
      } catch {
        // ignore
      }
    }

    return [...mountMap.entries()].map(([mount, stDev]) => ({ mount, stDev }))
  }

  queryTopDirs(
    host: string,
    mountPrefix: string,
    nowTs = nowSec(),
    limit = 8,
    knownMounts?: Array<string | { mount: string; stDev?: number | null }>
  ): DirectoryUsageItem[] {
    const targetMount = normalizeMount(mountPrefix)

    // Strictly exclude NULL bytes rows so `null - null === 0` or `bytes: null` can never leak
    const latestRows = this.db
      .prepare(
        `SELECT d.source, d.bytes, d.ts, d.dev_id
         FROM directory_sizes d
         INNER JOIN (
           SELECT source, MAX(ts) AS max_ts
           FROM directory_sizes
           WHERE host=? AND bytes IS NOT NULL
           GROUP BY source
         ) latest ON latest.source = d.source AND latest.max_ts = d.ts
         WHERE d.host=? AND d.bytes IS NOT NULL
         ORDER BY d.bytes DESC`
      )
      .all(host, host) as Array<{ source: string; bytes: number; ts: number; dev_id: number | null }>

    const discovered = this.discoverKnownMounts(host)
    const mountSpecs = new Map<string, number | null>()
    for (const item of discovered) {
      mountSpecs.set(item.mount, item.stDev)
    }
    if (knownMounts) {
      for (const km of knownMounts) {
        if (typeof km === 'string') {
          const norm = normalizeMount(km)
          if (!mountSpecs.has(norm)) mountSpecs.set(norm, null)
        } else {
          const norm = normalizeMount(km.mount)
          mountSpecs.set(norm, km.stDev ?? mountSpecs.get(norm) ?? null)
        }
      }
    }

    const targetStDev = mountSpecs.get(targetMount) ?? null
    const childMounts = [...mountSpecs.keys()].filter(
      (other) => other !== targetMount && isPathWithinMount(other, targetMount)
    )

    // Fallback non-root volume exclusion ONLY when querying '/' with no mount inventory in ledger
    // and rows lack st_dev (e.g. legacy imported rows before mount samples exist).
    const useFallbackNonRootExclusion =
      targetMount === '/' && mountSpecs.size === 0

    const filtered = latestRows.filter((r) => {
      if (typeof r.bytes !== 'number' || !Number.isFinite(r.bytes)) return false
      if (!isPathWithinMount(r.source, targetMount)) return false
      for (const child of childMounts) {
        if (isPathWithinMount(r.source, child)) return false
      }
      if (
        targetStDev !== null &&
        r.dev_id !== null &&
        r.dev_id !== undefined &&
        r.dev_id !== targetStDev
      ) {
        return false
      }
      if (useFallbackNonRootExclusion && (r.dev_id === null || r.dev_id === undefined)) {
        for (const sep of FALLBACK_SEPARATE_MOUNT_ROOTS) {
          if (isPathWithinMount(r.source, sep)) return false
        }
      }
      return true
    })

    const since = nowTs - 24 * 3600
    return filtered.slice(0, limit).map((row) => {
      // Strictly require non-NULL historical baseline so `bytes - null === bytes` can never occur
      const older = this.db
        .prepare(
          `SELECT bytes FROM directory_sizes
           WHERE host=? AND source=? AND ts>=? AND ts<? AND bytes IS NOT NULL
           ORDER BY ts ASC LIMIT 1`
        )
        .get(host, row.source, since, row.ts) as { bytes: number } | undefined
      const delta24hBytes =
        older && typeof older.bytes === 'number' && Number.isFinite(older.bytes)
          ? row.bytes - older.bytes
          : null
      return {
        path: row.source,
        bytes: row.bytes,
        delta24hBytes,
        ...(typeof row.dev_id === 'number' ? { stDev: row.dev_id } : {}),
        observedAt: row.ts
      }
    })
  }

  queryActivityList(host: string, req: ActivityListRequest = {}): ActivityListResponse {
    const kindFilter = req.kind ?? 'all'
    const stateFilter = req.state ?? 'all'
    const limit = Math.min(100, Math.max(1, req.limit ?? 30))
    const offset = req.cursor ? Math.max(0, Number.parseInt(req.cursor, 10) || 0) : 0

    const items: Array<{ item: ActivityFeedItem; sortTs: number; sortDate: string }> = []

    if (kindFilter === 'all' || kindFilter === 'alert' || kindFilter === 'archive') {
      const cases = this.db
        .prepare(
          'SELECT id, host, signal, opened, closed, hits, severity, title, summary, read_at FROM cases WHERE host=? ORDER BY opened DESC LIMIT 500'
        )
        .all(host) as unknown as CaseRow[]
      for (const c of cases) {
        const isClosed = c.closed !== null
        if (stateFilter === 'open' && isClosed) continue
        if (stateFilter === 'closed' && !isClosed) continue
        const itemKind: ActivityKind = isClosed ? 'archive' : 'alert'
        if (kindFilter !== 'all' && kindFilter !== itemKind) continue
        items.push({
          item: {
            id: c.id,
            kind: itemKind,
            title: c.title || `${c.signal} 异常`,
            summary: c.summary || `${c.signal} 触发 ${c.hits} 次告警`,
            status: (c.severity ?? (isClosed ? 'ok' : 'bad')) as HealthState,
            ts: c.opened,
            closedAt: c.closed,
            signal: c.signal,
            unread: !isClosed && c.read_at === null
          },
          sortTs: c.opened,
          sortDate: ''
        })
      }
    }

    if (kindFilter === 'all' || kindFilter === 'report') {
      const reports = this.db
        .prepare(
          'SELECT id, date, window_end, generated_at, status, body FROM daily_reports WHERE host=? ORDER BY date DESC, generated_at DESC LIMIT 200'
        )
        .all(host) as Array<{
        id: string
        date: string
        window_end: number
        generated_at: number
        status: HealthState
        body: string
      }>
      for (const rep of reports) {
        let summary = `每日运维早报 · ${rep.date}`
        try {
          const parsed = JSON.parse(rep.body) as ReportDetailResponse
          if (Array.isArray(parsed.summaryLines) && parsed.summaryLines.length > 0) {
            summary = parsed.summaryLines[0]
          }
        } catch {
          // keep fallback
        }
        items.push({
          item: {
            id: rep.id,
            kind: 'report',
            title: `每日运维早报 · ${rep.date}`,
            summary,
            status: rep.status,
            ts: rep.generated_at,
            unread: false
          },
          // Use report window_end for chronological ordering so recomputing older reports
          // never puts an earlier date ahead of a newer date.
          sortTs: rep.window_end || rep.generated_at,
          sortDate: rep.date
        })
      }
    }

    items.sort((a, b) => {
      if (kindFilter === 'report') {
        return (
          b.sortDate.localeCompare(a.sortDate) ||
          b.item.ts - a.item.ts ||
          b.item.id.localeCompare(a.item.id)
        )
      }
      return (
        b.sortTs - a.sortTs ||
        b.sortDate.localeCompare(a.sortDate) ||
        b.item.ts - a.item.ts ||
        b.item.id.localeCompare(a.item.id)
      )
    })
    const page = items.slice(offset, offset + limit).map((x) => x.item)
    const nextCursor = offset + page.length < items.length ? String(offset + page.length) : null

    return {
      items: page,
      nextCursor,
      unreadAlerts: this.getUnreadAlertCount(host)
    }
  }

  queryIncidentDetail(host: string, id: string): IncidentDetailResponse | null {
    const row = this.db
      .prepare(
        'SELECT id, host, signal, opened, closed, hits, severity, title, summary, read_at FROM cases WHERE host=? AND id=?'
      )
      .get(host, id) as CaseRow | undefined
    if (!row) return null

    const sampleRows = this.db
      .prepare(
        'SELECT id, ts, signal, state, value FROM samples WHERE host=? AND incident=? ORDER BY ts DESC, id DESC LIMIT 50'
      )
      .all(host, id) as Array<{
      id: number
      ts: number
      signal: string
      state: HealthState
      value: string
    }>

    const samples: IncidentSampleEvidence[] = sampleRows.reverse().map((s) => {
      let facts: Record<string, unknown> = {}
      try {
        facts = JSON.parse(s.value) as Record<string, unknown>
      } catch {
        facts = {}
      }
      return {
        id: s.id,
        ts: s.ts,
        signal: s.signal,
        state: s.state,
        facts
      }
    })

    return {
      id: row.id,
      signal: row.signal,
      title: row.title || `${row.signal} 异常`,
      status: (row.severity ?? (row.closed ? 'ok' : 'bad')) as HealthState,
      state: row.closed === null ? 'open' : 'closed',
      openedAt: row.opened,
      closedAt: row.closed,
      summary: row.summary || `${row.signal} 累计触发 ${row.hits} 次采样异常`,
      pendingChecks: buildPendingChecks(row.signal),
      samples
    }
  }

  saveDailyReport(
    host: string,
    report: ReportDetailResponse,
    options: { overwrite?: boolean } = {}
  ): boolean {
    return this.atomic(() => {
      const existing = this.db
        .prepare('SELECT 1 FROM daily_reports WHERE host=? AND date=?')
        .get(host, report.date)
      if (existing && !options.overwrite) return false

      const body = JSON.stringify(report)
      if (existing && options.overwrite) {
        this.db
          .prepare(
            `UPDATE daily_reports
             SET id=?, window_start=?, window_end=?, generated_at=?, status=?, body=?
             WHERE host=? AND date=?`
          )
          .run(
            report.id,
            report.windowStart,
            report.windowEnd,
            report.generatedAt,
            report.status,
            body,
            host,
            report.date
          )
        this.db
          .prepare('INSERT OR REPLACE INTO reports(host, end, created, body) VALUES(?, ?, ?, ?)')
          .run(host, report.windowEnd, report.generatedAt, body)
        return true
      }

      this.db
        .prepare(
          `INSERT INTO daily_reports(id, host, date, window_start, window_end, generated_at, status, body)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          report.id,
          host,
          report.date,
          report.windowStart,
          report.windowEnd,
          report.generatedAt,
          report.status,
          body
        )

      this.db
        .prepare('INSERT OR IGNORE INTO reports(host, end, created, body) VALUES(?, ?, ?, ?)')
        .run(host, report.windowEnd, report.generatedAt, body)
      return true
    })
  }

  listRecentDailyReports(host: string, limit = 7): ReportDetailResponse[] {
    const rows = this.db
      .prepare('SELECT body FROM daily_reports WHERE host=? ORDER BY date DESC, generated_at DESC LIMIT ?')
      .all(host, limit) as Array<{ body: string }>
    const out: ReportDetailResponse[] = []
    for (const row of rows) {
      try {
        out.push(JSON.parse(row.body) as ReportDetailResponse)
      } catch {
        // skip corrupted row
      }
    }
    return out
  }

  recordVerification(host: string, report: ReportDetailResponse) {
    const v = report.backupFollowup
    const r = report.backupReceipt
    if (!v || !r?.lastSnapshotAt || v.verifiedAt < r.lastSnapshotAt ||
        (r.point && r.point !== v.point) || r.lastSnapshotAt < report.windowStart || r.lastSnapshotAt > report.windowEnd) return
    this.db.prepare('INSERT OR IGNORE INTO report_verifications(host,report_id,snapshot_at,point,verified_at) VALUES(?,?,?,?,?)')
      .run(host, report.id, r.lastSnapshotAt, v.point, v.verifiedAt)
  }

  queryReportDetail(host: string, req: ReportDetailRequest = {}): ReportDetailResponse | null {
    let row: { body: string } | undefined
    if (req.id) {
      row = this.db
        .prepare('SELECT body FROM daily_reports WHERE host=? AND id=?')
        .get(host, req.id) as { body: string } | undefined
    } else if (req.date) {
      row = this.db
        .prepare('SELECT body FROM daily_reports WHERE host=? AND date=?')
        .get(host, req.date) as { body: string } | undefined
    } else {
      row = this.db
        .prepare('SELECT body FROM daily_reports WHERE host=? ORDER BY date DESC, generated_at DESC LIMIT 1')
        .get(host) as { body: string } | undefined
    }
    if (!row) return null
    try {
      const report = JSON.parse(row.body) as ReportDetailResponse
      const r = report.backupReceipt
      if (r?.lastSnapshotAt) {
        const updates = this.db.prepare(`SELECT point,verified_at AS verifiedAt FROM report_verifications
          WHERE host=? AND report_id=? AND snapshot_at=? AND (? IS NULL OR point=?) LIMIT 2`)
          .all(host, report.id, r.lastSnapshotAt, r.point ?? null, r.point ?? null) as {point: string; verifiedAt: number}[]
        if (updates.length === 1) report.backupFollowup = { ...updates[0], label: 'Google Drive 已验证' }
      }
      return report
    } catch {
      return null
    }
  }

  queryAgentRecord(host: string, recordId: string): AgentRecordResponse {
    const incident = this.queryIncidentDetail(host, recordId)
    if (incident) {
      return {
        found: true,
        recordId,
        kind: 'incident',
        incident
      }
    }
    const report = this.queryReportDetail(host, { id: recordId })
    if (report) {
      return {
        found: true,
        recordId,
        kind: 'report',
        report
      }
    }
    return {
      found: false,
      recordId
    }
  }

  getIdempotentJobId(requestId: string, action: string): string | null {
    const row = this.db
      .prepare('SELECT action, job_id FROM idempotency_keys WHERE request_id=?')
      .get(requestId) as { action: string; job_id: string } | undefined
    if (!row) return null
    if (row.action !== action) {
      throw new Error(`requestId "${requestId}" already used by action "${row.action}"`)
    }
    return row.job_id
  }

  recordIdempotentJobId(requestId: string, action: string, jobId: string, ts = nowSec()): void {
    this.db
      .prepare(
        'INSERT OR IGNORE INTO idempotency_keys(request_id, action, job_id, created_at) VALUES(?, ?, ?, ?)'
      )
      .run(requestId, action, jobId, ts)
  }

  getWindowSamples(host: string, windowStart: number, windowEnd: number): SampleRow[] {
    return this.db
      .prepare(
        `SELECT id, host, signal, ts, state, value, incident, source
         FROM samples
         WHERE host=? AND ts>=? AND ts<?
         ORDER BY ts ASC, id ASC`
      )
      .all(host, windowStart, windowEnd) as unknown as SampleRow[]
  }

  getWindowIncidents(
    host: string,
    windowStart: number,
    windowEnd: number
  ): Array<{ id: string; signal: string; status: HealthState; openedAt: number; closedAt: number | null }> {
    const rows = this.db
      .prepare(
        `SELECT id, signal, severity, opened,
                CASE WHEN closed IS NOT NULL AND closed < ? THEN closed ELSE NULL END AS closed_in_win
         FROM cases
         WHERE host=? AND opened < ? AND (closed IS NULL OR closed >= ?)
         ORDER BY opened DESC`
      )
      .all(host === '' ? windowEnd : windowEnd, host, windowEnd, windowStart) as Array<{
      id: string
      signal: string
      severity: HealthState | null
      opened: number
      closed_in_win: number | null
    }>
    return rows.map((r) => ({
      id: r.id,
      signal: r.signal,
      status: (r.severity ?? 'bad') as HealthState,
      openedAt: r.opened,
      closedAt: r.closed_in_win
    }))
  }

  /**
   * Prunes aged telemetry rows older than `retentionDays` (default 30 days) and
   * downsamples normal (`ok`, non-incident) samples older than 7 days to 15-minute buckets,
   * while preserving 1-minute resolution for the recent 7-day window, all abnormal/incident samples,
   * cases, daily reports, and append-only audit logs.
   */
  pruneOldSamples(
    retentionDays = DEFAULT_SAMPLE_RETENTION_DAYS,
    nowTs = nowSec()
  ): {
    samplesDeleted: number
    samplesRolledUp: number
    journalMinutesDeleted: number
    directorySizesDeleted: number
    idempotencyKeysDeleted: number
  } {
    const days = Math.max(1, Math.floor(retentionDays))
    const cutoff = nowTs - days * 86400
    const hotCutoff = nowTs - Math.min(days, 7) * 86400
    const run = () => {
      const changes = () => this.db.prepare('SELECT total_changes() AS n').get()!.n
      const before = changes()
      const s = this.db
        .prepare(
          `DELETE FROM samples
           WHERE ts < ?
             AND (incident IS NULL OR incident NOT IN (SELECT id FROM cases WHERE closed IS NULL))`
        )
        .run(cutoff)
      const rolled =
        hotCutoff > cutoff
          ? this.db
              .prepare(
                `DELETE FROM samples
                 WHERE ts >= ? AND ts < ?
                   AND state = 'ok'
                   AND incident IS NULL
                   AND id NOT IN (
                     SELECT MAX(id)
                     FROM samples
                     WHERE ts >= ? AND ts < ?
                       AND state = 'ok'
                       AND incident IS NULL
                     GROUP BY host, signal, CAST(ts / 900 AS INT)
                   )`
              )
              .run(cutoff, hotCutoff, cutoff, hotCutoff)
          : { changes: 0 }
      const jm = this.db
        .prepare('DELETE FROM journal_minutes WHERE minute < ?')
        .run(hotCutoff)
      const ds = this.db
        .prepare('DELETE FROM directory_sizes WHERE ts < ?')
        .run(hotCutoff)
      const ik = this.db
        .prepare('DELETE FROM idempotency_keys WHERE created_at < ?')
        .run(cutoff)
      this.db.prepare('DELETE FROM agent_runs WHERE started_at < ?').run(cutoff)
      this.db
        .prepare("DELETE FROM agent_proposals WHERE created_at < ? AND status != 'pending'")
        .run(cutoff)
      this.db.prepare('DELETE FROM action_cooldowns WHERE last_attempt_at < ?').run(cutoff)
      this.db.prepare('DELETE FROM alert_streaks WHERE updated_at < ?').run(nowTs - 7 * 86400)
      if (changes() !== before) {
        this.incrementalVacuumAfterCommit = true
        this.checkpointAfterCommit = true
      }
      return {
        samplesDeleted: Number(s.changes),
        samplesRolledUp: Number(rolled.changes),
        journalMinutesDeleted: Number(jm.changes),
        directorySizesDeleted: Number(ds.changes),
        idempotencyKeysDeleted: Number(ik.changes)
      }
    }
    return this.db.isTransaction ? run() : this.atomic(run)
  }

  // -------------------------------------------------------------------------
  // V3 Phase 2: Oncall Agent Runs, L2 Proposals & Cooldowns
  // -------------------------------------------------------------------------

  recordOncallMeta(host: string, meta: OncallMeta): void {
    this.db.prepare('INSERT OR REPLACE INTO oncall_meta(host, metadata) VALUES (?, ?)').run(host, JSON.stringify(meta))
  }

  getOncallMeta(host: string): OncallMeta | null {
    const row = this.db.prepare('SELECT metadata FROM oncall_meta WHERE host=?').get(host)
    return row ? JSON.parse(String(row.metadata)) as OncallMeta : null
  }

  recordAgentRun(input: {
    id: string
    host: string
    triggerKind: AgentRunTriggerKind
    triggerRef?: string | null
    status: AgentRunStatus
    mode: AgentRunMode
    startedAt: number
    finishedAt?: number | null
    stepsUsed: number
    tokensUsed: number
    summary: string
    evidence?: Record<string, unknown> | null
    dayKey: string
  }): AgentRunRecord {
    // Strictly cap summary & structured evidence so raw large logs never bloat SQLite WAL
    const safeSummary = String(input.summary ?? '').slice(0, 2000)
    let safeEvidenceJson: string | null = null
    if (input.evidence && typeof input.evidence === 'object') {
      const encoded = JSON.stringify(input.evidence)
      safeEvidenceJson =
        encoded.length <= 8192 ? encoded : JSON.stringify({ truncated: true, bytes: encoded.length })
    }
    const work = () => {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO agent_runs(
            id, host, trigger_kind, trigger_ref, status, mode, started_at, finished_at,
            steps_used, tokens_used, summary, evidence_json, day_key, schema_version
          ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
        )
        .run(
          input.id,
          input.host,
          input.triggerKind,
          input.triggerRef ?? null,
          input.status,
          input.mode,
          input.startedAt,
          input.finishedAt ?? null,
          Math.max(0, Math.trunc(input.stepsUsed)),
          Math.max(0, Math.trunc(input.tokensUsed)),
          safeSummary,
          safeEvidenceJson,
          input.dayKey
        )
    }
    if (this.db.isTransaction) work()
    else this.atomic(work)

    return {
      id: input.id,
      host: input.host,
      triggerKind: input.triggerKind,
      triggerRef: input.triggerRef ?? null,
      status: input.status,
      mode: input.mode,
      startedAt: input.startedAt,
      finishedAt: input.finishedAt ?? null,
      stepsUsed: Math.max(0, Math.trunc(input.stepsUsed)),
      tokensUsed: Math.max(0, Math.trunc(input.tokensUsed)),
      summary: safeSummary,
      evidence: safeEvidenceJson ? (JSON.parse(safeEvidenceJson) as Record<string, unknown>) : null,
      dayKey: input.dayKey,
      schemaVersion: 1
    }
  }

  queryAgentRuns(
    host: string,
    options: { limit?: number; status?: AgentRunStatus | 'all' } = {}
  ): AgentRunRecord[] {
    const limit = Math.min(100, Math.max(1, options.limit ?? 30))
    const rows =
      options.status && options.status !== 'all'
        ? (this.db
            .prepare(
              `SELECT * FROM agent_runs WHERE host=? AND status=? ORDER BY started_at DESC, id DESC LIMIT ?`
            )
            .all(host, options.status, limit) as Array<Record<string, unknown>>)
        : (this.db
            .prepare(`SELECT * FROM agent_runs WHERE host=? ORDER BY started_at DESC, id DESC LIMIT ?`)
            .all(host, limit) as Array<Record<string, unknown>>)

    return rows.map((r) => ({
      id: String(r.id),
      host: String(r.host),
      triggerKind: String(r.trigger_kind) as AgentRunTriggerKind,
      triggerRef: r.trigger_ref ? String(r.trigger_ref) : null,
      status: String(r.status) as AgentRunStatus,
      mode: String(r.mode) as AgentRunMode,
      startedAt: Number(r.started_at),
      finishedAt: r.finished_at != null ? Number(r.finished_at) : null,
      stepsUsed: Number(r.steps_used ?? 0),
      tokensUsed: Number(r.tokens_used ?? 0),
      summary: String(r.summary ?? ''),
      evidence:
        typeof r.evidence_json === 'string' && r.evidence_json
          ? (JSON.parse(r.evidence_json) as Record<string, unknown>)
          : null,
      dayKey: String(r.day_key),
      schemaVersion: 1
    }))
  }

  getDailyBudgetUsage(host: string, dayKey: string): { runs: number; tokens: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS runs, COALESCE(SUM(tokens_used), 0) AS tokens
         FROM agent_runs
         WHERE host=? AND day_key=? AND mode='llm'`
      )
      .get(host, dayKey) as { runs: number; tokens: number } | undefined
    return {
      runs: Number(row?.runs ?? 0),
      tokens: Number(row?.tokens ?? 0)
    }
  }

  createAgentProposal(input: {
    id?: string
    runId?: string | null
    host: string
    action: string
    target: string
    params: Record<string, unknown>
    title: string
    rationale: string
    createdAt?: number
  }): AgentProposalRecord {
    const id = input.id ?? `prop-${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const createdAt = input.createdAt ?? nowSec()
    const safeTitle = String(input.title ?? '').slice(0, 200)
    const safeRationale = String(input.rationale ?? '').slice(0, 2000)
    const paramsJson = JSON.stringify(input.params ?? {}).slice(0, 8192)

    const work = () => {
      this.db
        .prepare(
          `INSERT INTO agent_proposals(
            id, run_id, host, level, action, target, params_json, title, rationale, status, created_at, schema_version
          ) VALUES(?, ?, ?, 'L2', ?, ?, ?, ?, ?, 'pending', ?, 1)`
        )
        .run(
          id,
          input.runId ?? null,
          input.host,
          input.action,
          input.target,
          paramsJson,
          safeTitle,
          safeRationale,
          createdAt
        )
      this.audit(
        null,
        'oncall',
        'L2提案',
        { proposalId: id, action: input.action, target: input.target },
        createdAt
      )
    }
    if (this.db.isTransaction) work()
    else this.atomic(work)

    return {
      id,
      runId: input.runId ?? null,
      host: input.host,
      level: 'L2',
      action: input.action,
      target: input.target,
      params: JSON.parse(paramsJson) as Record<string, unknown>,
      title: safeTitle,
      rationale: safeRationale,
      status: 'pending',
      createdAt,
      decidedAt: null,
      decidedBy: null,
      decisionNote: null,
      jobId: null,
      schemaVersion: 1
    }
  }

  queryAgentProposals(
    host: string,
    options: { status?: AgentProposalStatus | 'all'; limit?: number } = {}
  ): { proposals: AgentProposalRecord[]; pendingCount: number } {
    const limit = Math.min(100, Math.max(1, options.limit ?? 30))
    const rows =
      options.status && options.status !== 'all'
        ? (this.db
            .prepare(
              `SELECT * FROM agent_proposals WHERE host=? AND status=? ORDER BY created_at DESC, id DESC LIMIT ?`
            )
            .all(host, options.status, limit) as Array<Record<string, unknown>>)
        : (this.db
            .prepare(`SELECT * FROM agent_proposals WHERE host=? ORDER BY created_at DESC, id DESC LIMIT ?`)
            .all(host, limit) as Array<Record<string, unknown>>)

    const pendingRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM agent_proposals WHERE host=? AND status='pending'`)
      .get(host) as { cnt: number } | undefined

    return {
      proposals: rows.map(mapProposalRow),
      pendingCount: Number(pendingRow?.cnt ?? 0)
    }
  }

  getAgentProposal(host: string, id: string): AgentProposalRecord | null {
    const row = this.db
      .prepare('SELECT * FROM agent_proposals WHERE host=? AND id=?')
      .get(host, id) as Record<string, unknown> | undefined
    return row ? mapProposalRow(row) : null
  }

  decideAgentProposal(
    host: string,
    input: {
      id: string
      decision: 'approve' | 'reject'
      actor?: string
      note?: string
      jobId?: string | null
      nowTs?: number
    }
  ): AgentProposalRecord {
    const now = input.nowTs ?? nowSec()
    const actor = (input.actor ?? 'admin').slice(0, 64)
    const note = input.note ? input.note.slice(0, 500) : null
    const nextStatus: AgentProposalStatus = input.decision === 'approve' ? 'approved' : 'rejected'

    const work = (): AgentProposalRecord => {
      const existing = this.getAgentProposal(host, input.id)
      if (!existing) {
        throw new Error(`Proposal not found: ${input.id}`)
      }
      if (existing.status !== 'pending') {
        throw new Error(`Proposal ${input.id} is already ${existing.status}`)
      }
      this.db
        .prepare(
          `UPDATE agent_proposals
           SET status=?, decided_at=?, decided_by=?, decision_note=?, job_id=?
           WHERE host=? AND id=?`
        )
        .run(nextStatus, now, actor, note, input.jobId ?? null, host, input.id)
      this.audit(
        null,
        actor,
        input.decision === 'approve' ? 'L2批准' : 'L2驳回',
        {
          proposalId: input.id,
          action: existing.action,
          target: existing.target,
          jobId: input.jobId ?? null,
          note
        },
        now
      )
      return {
        ...existing,
        status: nextStatus,
        decidedAt: now,
        decidedBy: actor,
        decisionNote: note,
        jobId: input.jobId ?? null
      }
    }

    return this.db.isTransaction ? work() : this.atomic(work)
  }

  getActionCooldown(host: string, action: string, target: string): ActionCooldownState | null {
    const lookup = this.db.prepare('SELECT * FROM action_cooldowns WHERE host=? AND action=? AND target=?')
    let row = lookup.get(host, action, target)
    // Old ledgers used the bare service name. Carry its history into the first typed attempt.
    if (!row && action === 'service.control' && /^(systemd|container):/.test(target)) {
      row = lookup.get(host, action, target.slice(target.indexOf(':') + 1))
    }
    if (!row) return null
    return {
      lastAttemptAt: Number(row.last_attempt_at),
      lastResult: row.last_result === 'unknown' ? 'unknown' : row.last_result === 'ok' ? 'ok' : 'failed',
      consecutiveFailures: Number(row.consecutive_failures ?? 0),
      firstFailureAt: row.first_failure_at != null ? Number(row.first_failure_at) : null,
      lockedUntil: row.locked_until != null ? Number(row.locked_until) : null
    }
  }

  recordActionOutcome(
    host: string,
    action: string,
    target: string,
    result: ActionOutcome | boolean,
    nowTs = nowSec(),
    failureWindowSec = 86400
  ): ActionCooldownState {
    const work = (): ActionCooldownState => {
      const prev = this.getActionCooldown(host, action, target)
      let nextFails = 0
      let firstFail: number | null = null
      const outcome = typeof result === 'boolean' ? (result ? 'ok' : 'failed') : result
      if (outcome === 'unknown') {
        nextFails = prev?.consecutiveFailures ?? 0
        firstFail = prev?.firstFailureAt ?? null
      } else if (outcome === 'failed') {
        const withinWindow =
          prev !== null && prev.firstFailureAt !== null && nowTs - prev.firstFailureAt <= failureWindowSec
        nextFails = withinWindow ? prev.consecutiveFailures + 1 : 1
        firstFail = withinWindow ? prev.firstFailureAt : nowTs
      }
      this.db
        .prepare(
          `INSERT INTO action_cooldowns(host, action, target, last_attempt_at, last_result, consecutive_failures, first_failure_at, locked_until)
           VALUES(?, ?, ?, ?, ?, ?, ?, NULL)
           ON CONFLICT(host, action, target) DO UPDATE SET
             last_attempt_at=excluded.last_attempt_at,
             last_result=excluded.last_result,
             consecutive_failures=excluded.consecutive_failures,
             first_failure_at=excluded.first_failure_at`
        )
        .run(host, action, target, nowTs, outcome, nextFails, firstFail)
      return {
        lastAttemptAt: nowTs,
        lastResult: outcome,
        consecutiveFailures: nextFails,
        firstFailureAt: firstFail,
        lockedUntil: null
      }
    }
    return this.db.isTransaction ? work() : this.atomic(work)
  }

  getOncallOverviewSummary(
    host: string,
    rules: OncallRules,
    llmConfigured: boolean,
    nowTs = nowSec()
  ): OncallOverviewSummary {
    const dayKey = formatCalendarDayKey(nowTs, rules.budget.timezone)
    const usage = this.getDailyBudgetUsage(host, dayKey)
    const budget: OncallBudgetStatus = {
      dayKey,
      runsToday: usage.runs,
      maxDailyRuns: rules.budget.maxDailyRuns,
      tokensToday: usage.tokens,
      maxDailyTokens: rules.budget.maxDailyTokens,
      exhausted: usage.runs >= rules.budget.maxDailyRuns || usage.tokens >= rules.budget.maxDailyTokens
    }

    const since24h = nowTs - 86400
    const cntRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM agent_runs WHERE host=? AND started_at>=?')
      .get(host, since24h) as { cnt: number } | undefined
    const incidentQuality = this.db.prepare(`SELECT COUNT(*) AS total,
      COUNT(CASE WHEN json_array_length(r.evidence_json,'$.trace.reads') > 1 THEN 1 END) AS inspected,
      COUNT(CASE WHEN json_array_length(r.evidence_json,'$.trace.unavailable') > 0 THEN 1 END) AS incomplete,
      COUNT(c.closed) AS recovered FROM agent_runs r LEFT JOIN cases c ON c.id=r.trigger_ref AND c.host=r.host
      WHERE r.host=? AND r.started_at>=? AND r.trigger_kind='incident'`)
      .get(host, since24h) as NonNullable<OncallOverviewSummary['incidentQuality']>
    const latestRun = this.queryAgentRuns(host, { limit: 1 })[0]
    const morningRow = this.db
      .prepare(
        `SELECT summary FROM agent_runs
         WHERE host=? AND trigger_kind='daily_report' AND started_at>=?
         ORDER BY started_at DESC LIMIT 1`
      )
      .get(host, since24h) as { summary: string } | undefined
    const { pendingCount } = this.queryAgentProposals(host, { status: 'pending', limit: 1 })

    const mode: OncallOverviewSummary['mode'] = !rules.enabled
      ? 'disabled'
      : llmConfigured && !budget.exhausted
        ? 'llm'
        : 'pure_fallback'

    return {
      enabled: rules.enabled,
      mode,
      pendingProposals: pendingCount,
      runsLast24h: Number(cntRow?.cnt ?? 0), incidentQuality,
      lastRunAt: latestRun?.startedAt ?? null,
      ...(latestRun?.summary ? { lastRunSummary: latestRun.summary } : {}),
      ...(morningRow?.summary ? { morningAiComment: morningRow.summary } : {}),
      budget
    }
  }
}

function mapProposalRow(r: Record<string, unknown>): AgentProposalRecord {
  let params: Record<string, unknown> = {}
  try {
    params = typeof r.params_json === 'string' ? (JSON.parse(r.params_json) as Record<string, unknown>) : {}
  } catch {
    params = {}
  }
  return {
    id: String(r.id),
    runId: r.run_id ? String(r.run_id) : null,
    host: String(r.host),
    level: 'L2',
    action: String(r.action),
    target: String(r.target),
    params,
    title: String(r.title ?? ''),
    rationale: String(r.rationale ?? ''),
    status: String(r.status ?? 'pending') as AgentProposalStatus,
    createdAt: Number(r.created_at),
    decidedAt: r.decided_at != null ? Number(r.decided_at) : null,
    decidedBy: r.decided_by ? String(r.decided_by) : null,
    decisionNote: r.decision_note ? String(r.decision_note) : null,
    jobId: r.job_id ? String(r.job_id) : null,
    schemaVersion: 1
  }
}

const FALLBACK_SEPARATE_MOUNT_ROOTS = [
  '/data',
  '/srv',
  '/mnt',
  '/media',
  '/boot',
  '/proc',
  '/sys',
  '/dev',
  '/run'
] as const

function normalizeMount(m: string): string {
  if (m === '/') return '/'
  return m.replace(/\/+$/, '') || '/'
}

function isPathWithinMount(targetPath: string, mountPath: string): boolean {
  const normMount = normalizeMount(mountPath)
  const normTarget = normalizeMount(targetPath)
  if (normMount === '/') return normTarget.startsWith('/')
  return normTarget === normMount || normTarget.startsWith(`${normMount}/`)
}

const STEP_JUMP_MIN_BYTES = 512 * 1024 * 1024 // 512 MiB single-step drop threshold
const MIN_EXTRAPOLATION_COVERAGE_RATIO = 0.8

/**
 * Evaluates 24h mount space delta while guarding against blind linear extrapolation
 * over low-coverage sampling blind spots (< 80%) or sharp one-time step jumps.
 */
export function evaluateMountDelta24hPoints(
  points: Array<{ ts: number; availBytes: number }>,
  windowStart: number,
  windowEnd: number,
  sampleIntervalSec = 60
): MountDeltaResult {
  if (points.length < 2) {
    return { delta24hBytes: null, estimatedDaysLeft: null, lowConfidence: true }
  }

  const first = points[0]
  const last = points[points.length - 1]
  const spanSec = last.ts - first.ts
  const windowSec = Math.max(1, windowEnd - windowStart)

  if (spanSec < 3600) {
    return { delta24hBytes: null, estimatedDaysLeft: null, lowConfidence: true }
  }

  // Estimate effective sampling interval from median positive delta between consecutive samples
  const stepDeltas: number[] = []
  for (let i = 1; i < points.length; i++) {
    const dt = points[i].ts - points[i - 1].ts
    if (dt > 0) stepDeltas.push(dt)
  }
  stepDeltas.sort((a, b) => a - b)
  const medianStep =
    stepDeltas.length > 0 ? stepDeltas[Math.floor(stepDeltas.length / 2)] : sampleIntervalSec
  const gapThreshold = Math.max(
    sampleIntervalSec * 3,
    Math.min(7200, Math.round(medianStep * 2.5)),
    900
  )

  const gaps = computeGaps(
    points.map((p) => p.ts),
    windowStart,
    windowEnd,
    gapThreshold
  )
  const gapSec = gaps.reduce((acc, g) => acc + Math.max(0, g[1] - g[0]), 0)
  const coverageRatio = Math.max(0, Math.min(1, (windowSec - gapSec) / windowSec))

  if (coverageRatio < MIN_EXTRAPOLATION_COVERAGE_RATIO) {
    return { delta24hBytes: null, estimatedDaysLeft: null, lowConfidence: true }
  }

  const rawDelta = first.availBytes - last.availBytes
  const delta24hBytes = Math.round((rawDelta * 86400) / spanSec)
  if (rawDelta > 0) {
    const suffixMaxAvail = new Array<number>(points.length)
    let maxAvail = -Infinity
    for (let i = points.length - 1; i >= 0; i--) {
      maxAvail = Math.max(maxAvail, points[i].availBytes)
      suffixMaxAvail[i] = maxAvail
    }

    // Suffix maxima only decrease, so the latest eligible end has the largest retained drop.
    let right = 1
    for (let left = 0; left < points.length - 1; left++) {
      right = Math.max(right, left + 1) // Always consider an individual step, even across a gap.
      while (right + 1 < points.length && points[right + 1].ts - points[left].ts <= 300) right++
      const retainedDrop = points[left].availBytes - suffixMaxAvail[right]
      if (retainedDrop >= STEP_JUMP_MIN_BYTES ||
          (points.length >= 6 && rawDelta >= 128 * 1024 * 1024 && retainedDrop >= rawDelta * 0.6)) {
        return { delta24hBytes, estimatedDaysLeft: null, lowConfidence: true }
      }
    }
  } else if (rawDelta < 0) {
    const prefixMaxAvail = new Array<number>(points.length)
    let maxAvail = -Infinity
    for (let i = 0; i < points.length; i++) {
      maxAvail = Math.max(maxAvail, points[i].availBytes)
      prefixMaxAvail[i] = maxAvail
    }
    const suffixMinAvail = new Array<number>(points.length)
    let minAvail = Infinity
    for (let i = points.length - 1; i >= 0; i--) {
      minAvail = Math.min(minAvail, points[i].availBytes)
      suffixMinAvail[i] = minAvail
    }

    // Symmetric check for retained sudden cleanup / cache migration jumps (excludes recovered spikes).
    let right = 1
    for (let left = 0; left < points.length - 1; left++) {
      right = Math.max(right, left + 1)
      while (right + 1 < points.length && points[right + 1].ts - points[left].ts <= 300) right++
      const retainedGain = suffixMinAvail[right] - prefixMaxAvail[left]
      if (retainedGain >= STEP_JUMP_MIN_BYTES) {
        return { delta24hBytes, estimatedDaysLeft: null, lowConfidence: true }
      }
    }
  }
  const estimatedDaysLeft =
    delta24hBytes > 0 ? Number((last.availBytes / delta24hBytes).toFixed(1)) : null

  return { delta24hBytes, estimatedDaysLeft, lowConfidence: false }
}

export function mountSignalName(mount: string): string {
  return `disk:${mount}`
}

function resolveSignalsForResource(resource: string): string[] {
  if (resource === 'system') return ['cpu', 'memory', '主机容量']
  if (resource === 'cpu') return ['cpu', '主机容量']
  if (resource === 'memory') return ['memory', '主机容量']
  if (resource === 'security') return ['security:ssh', '可疑 IP']
  if (resource.startsWith('mount:')) {
    const m = resource.slice('mount:'.length)
    return m === '/' ? ['disk:/', '主机容量'] : [`disk:${m}`, `挂载容量 ${m}`]
  }
  if (resource.startsWith('/')) {
    return resource === '/' ? ['disk:/', '主机容量'] : [`disk:${resource}`, `挂载容量 ${resource}`]
  }
  return [resource]
}

function extractResourcePoint(
  ts: number,
  resource: string,
  parsed: Record<string, unknown>
): ResourceSamplePoint {
  const pt: ResourceSamplePoint = { ts }
  if (typeof parsed.usedPct === 'number') pt.usedPct = parsed.usedPct
  else if (typeof parsed.root_used_pct === 'number') pt.usedPct = parsed.root_used_pct

  if (typeof parsed.availBytes === 'number') pt.availBytes = parsed.availBytes
  else if (typeof parsed.available_bytes === 'number') pt.availBytes = parsed.available_bytes

  if (typeof parsed.availPct === 'number') pt.memAvailPct = parsed.availPct
  else if (typeof parsed.available_memory_pct === 'number') pt.memAvailPct = parsed.available_memory_pct

  if (typeof parsed.load15 === 'number') pt.load15 = parsed.load15
  if (typeof parsed.loadPerCpu === 'number') pt.loadPerCpu = parsed.loadPerCpu
  else if (typeof parsed.load15 === 'number' && typeof parsed.logical_cpu === 'number' && parsed.logical_cpu > 0) {
    pt.loadPerCpu = Number((parsed.load15 / parsed.logical_cpu).toFixed(2))
  }

  if (typeof parsed.inodePct === 'number') pt.inodePct = parsed.inodePct
  else if (typeof parsed.inode_used_pct === 'number') pt.inodePct = parsed.inode_used_pct

  if (typeof parsed.sshFailures5m === 'number') pt.sshFailures = parsed.sshFailures5m
  else if (typeof parsed.observed_failures === 'number') pt.sshFailures = parsed.observed_failures

  if (resource === 'memory' && pt.memAvailPct === undefined && typeof parsed.usedPct === 'number') {
    pt.memAvailPct = Number((100 - parsed.usedPct).toFixed(1))
  }
  return pt
}

export function computeGaps(
  timestamps: number[],
  fromTs: number,
  toTs: number,
  maxGapSec: number
): [number, number][] {
  if (toTs <= fromTs) return []
  if (timestamps.length === 0) return [[fromTs, toTs]]
  const gaps: [number, number][] = []
  let cursor = fromTs
  for (const ts of timestamps) {
    if (ts < fromTs) continue
    if (ts > toTs) break
    if (ts - cursor > maxGapSec) {
      gaps.push([cursor, ts])
    }
    cursor = Math.max(cursor, ts)
  }
  if (toTs - cursor > maxGapSec) {
    gaps.push([cursor, toTs])
  }
  return gaps
}

function summarizeFacts(signal: string, facts: Record<string, unknown>): string {
  if (signal.startsWith('disk:')) {
    const pct = facts.usedPct
    const thresh = facts.thresholdPct
    if (typeof pct === 'number' && typeof thresh === 'number') {
      return `${signal.slice(5)} 使用率 ${pct}%（阈值 ${thresh}%）`
    }
  }
  if (signal === 'memory' && typeof facts.availPct === 'number') {
    return `可用内存降至 ${facts.availPct}%`
  }
  if (signal === 'cpu' && typeof facts.loadPerCpu === 'number') {
    return `15 分钟每核负载 ${facts.loadPerCpu}`
  }
  if (signal === 'systemd-failed' && typeof facts.count === 'number') {
    return `检测到 ${facts.count} 个失败的 systemd 单元`
  }
  return `${signal} 状态异常`
}

function buildPendingChecks(signal: string): string[] {
  if (signal.startsWith('disk:')) {
    const mount = signal.slice(5)
    return [
      `检查 ${mount} 下增长最快的一级目录与日志归档`,
      '确认备份保留策略与临时构建产物是否可清理'
    ]
  }
  if (signal === 'systemd-failed') {
    return ['查看失败单元的 journalctl 摘要', '确认是否需要人工修复并执行 systemctl reset-failed']
  }
  if (signal === 'memory' || signal === 'oom') {
    return ['核查常驻进程内存占用趋势', '核查内核 dmesg OOM 记录']
  }
  return ['在运维会话中结合观测快照做只读排查']
}
