import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OpsProfile } from '../shared/profile.js'
import type {
  Capability,
  ContainerStatus,
  CpuMetricSummary,
  ExternalProbeStatus,
  FailedUnitSummary,
  HealthState,
  HttpProbeStatus,
  MemoryMetricSummary,
  MountMetricSummary,
  OverviewResponse,
  SecurityMetricSummary,
  SupervisorCheckStatus,
  TlsCertSummary
} from '../shared/protocol.js'
import type { BackupCatalogManager } from './backup/index.js'
import {
  COLLECTOR_SIGNAL,
  type HostIdentity,
  mountSignalName,
  nowSec,
  type ServerLedger
} from './ledger.js'
import {
  computeLatestReportWindow,
  generateDueDailyReport,
  repairStaleDailyReports,
  toDailyReportSummary
} from './report.js'

export interface ProbeMountRaw {
  mount: string
  device?: string
  stDev?: number
  totalBytes: number
  usedBytes: number
  availBytes: number
  usedPct: number
  inodePct?: number
}

export function hostUptimeSec(): number | undefined {
  try {
    return Math.floor(os.uptime())
  } catch {
    return undefined
  }
}

export interface ProbeResultRaw {
  identity?: string
  hostname?: string
  uptimeSec?: number
  collectedAt?: number
  cpu: {
    load1: number
    load5: number
    load15: number
    cores: number
  }
  memory: {
    totalBytes: number
    availableBytes: number
    usedPct: number
    availPct: number
    swapUsedPct?: number
  }
  oom?: {
    observations: number
    windowSeconds?: number
    visible?: boolean
  }
  mounts: ProbeMountRaw[]
  failedUnits: FailedUnitSummary[]
  ssh: {
    failures5m: number
    windowComplete?: boolean
    minuteFailures?: Array<[number, number]>
    fail2banBanned?: number | null
  }
  certs?: Array<{
    host: string
    port?: number
    expiresAt: number
    daysLeft: number
    issuer?: string
  }>
  containers?: Array<{
    name: string
    label?: string
    image?: string
    state: ContainerStatus['state']
    health?: ContainerStatus['health']
    uptimeSec?: number
    restartCount?: number
    stale?: boolean
  }>
  httpProbes?: Array<{
    id: string
    label?: string
    url: string
    statusCode: number | null
    latencyMs: number | null
    checkedAt: number
    error?: string
  }>
  supervisors?: Array<{
    id: string
    label: string
    runningPrograms: string[]
    stoppedPrograms: string[]
    lastTaskAgeSec?: number | null
    checkedAt: number
    stale?: boolean
    detail?: string
  }>
  externalProbes?: Array<{
    id: string
    label: string
    signal: string
    observedAt: number | null
    stale: boolean
    state: HealthState
    summary?: string
    facts?: Record<string, unknown>
  }>
  directorySizes?: Array<{
    path: string
    bytes: number
    stDev?: number
  }>
  sectionDurationsMs?: Record<string, number>
}

export type ProbeRunner = (profile: OpsProfile, signal: AbortSignal) => Promise<ProbeResultRaw>

export interface SamplerOptions {
  ledger: ServerLedger
  identity: HostIdentity
  profile: OpsProfile
  backupManager: BackupCatalogManager
  probeScriptPath?: string
  probesDir?: string
  probeRunner?: ProbeRunner
  retentionDays?: number
  nowFn?: () => number
}

const DEFAULT_HYSTERESIS_PCT = 2
const DEFAULT_RETENTION_DAYS = 30
const PRUNE_INTERVAL_SEC = 86400
const DIR_SIZES_INTERVAL_SEC = 900

export function createDefaultProbeRunner(probeScriptPath?: string, probesDir?: string): ProbeRunner {
  const candidates = [
    probeScriptPath,
    process.env.SERVER_OPS_PROBE_SCRIPT,
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'probes/linux-probe.py'),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../linux/probes/linux-probe.py'),
    '/opt/server-ops-agent/current/probes/linux-probe.py'
  ].filter((p): p is string => Boolean(p))

  return async (profile: OpsProfile, abortSignal: AbortSignal): Promise<ProbeResultRaw> => {
    const script = candidates.find((p) => existsSync(p))
    if (!script) {
      return collectFallbackNodeProbe(profile)
    }

    return new Promise<ProbeResultRaw>((resolve, reject) => {
      const childEnv = {
        ...process.env,
        ...(probesDir ? { SERVER_OPS_PROBES_DIR: probesDir } : {})
      }
      const child = spawn('/usr/bin/python3', ['-I', script], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: childEnv
      })

      const chunks: Buffer[] = []
      const errChunks: Buffer[] = []
      let settled = false
      const startedMs = Date.now()
      const envTimeout = Number(process.env.SERVER_OPS_PROBE_TIMEOUT_MS)
      const timeoutMs =
        Number.isFinite(envTimeout) && envTimeout >= 5_000 && envTimeout <= 120_000
          ? Math.trunc(envTimeout)
          : 45_000

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          child.kill('SIGKILL')
          const stderrPreview = Buffer.concat(errChunks).toString('utf8').trim().slice(0, 240)
          const elapsedMs = Date.now() - startedMs
          console.error(
            `[server-ops-sampler] linux-probe.py timed out after ${elapsedMs}ms (limit ${timeoutMs}ms)${stderrPreview ? ` stderr=${stderrPreview}` : ''}`
          )
          reject(new Error(`linux-probe.py timed out after ${Math.round(timeoutMs / 1000)}s`))
        }
      }, timeoutMs)

      const onAbort = () => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          child.kill('SIGKILL')
          reject(new Error('Probe aborted'))
        }
      }
      abortSignal.addEventListener('abort', onAbort, { once: true })

      child.stdout.on('data', (d: Buffer) => chunks.push(d))
      child.stderr.on('data', (d: Buffer) => errChunks.push(d))
      child.on('error', (err) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          abortSignal.removeEventListener('abort', onAbort)
          reject(err)
        }
      })
      child.on('close', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        abortSignal.removeEventListener('abort', onAbort)
        if (code !== 0) {
          const stderr = Buffer.concat(errChunks).toString('utf8').trim()
          const elapsedMs = Date.now() - startedMs
          console.error(
            `[server-ops-sampler] linux-probe.py exited with code ${code} after ${elapsedMs}ms${stderr ? `: ${stderr.slice(0, 240)}` : ''}`
          )
          reject(new Error(`linux-probe.py exited with code ${code}: ${stderr}`))
          return
        }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ProbeResultRaw
          resolve(parsed)
        } catch (err) {
          reject(new Error(`Invalid JSON from linux-probe.py: ${String(err)}`))
        }
      })

      child.stdin.end(JSON.stringify(profile))
    })
  }
}

function collectFallbackNodeProbe(profile: OpsProfile): ProbeResultRaw {
  const [load1, load5, load15] = os.loadavg()
  const cores = Math.max(1, os.cpus().length)
  const totalMem = os.totalmem()
  const freeMem = os.freemem()
  const usedPct = Number((((totalMem - freeMem) / Math.max(1, totalMem)) * 100).toFixed(1))
  const availPct = Number(((freeMem / Math.max(1, totalMem)) * 100).toFixed(1))
  return {
    hostname: os.hostname(),
    uptimeSec: hostUptimeSec(),
    collectedAt: nowSec(),
    cpu: {
      load1: Number(load1.toFixed(2)),
      load5: Number(load5.toFixed(2)),
      load15: Number(load15.toFixed(2)),
      cores
    },
    memory: {
      totalBytes: totalMem,
      availableBytes: freeMem,
      usedPct,
      availPct
    },
    mounts: Object.keys(profile.thresholds.mounts).length
      ? Object.keys(profile.thresholds.mounts).map((m) => ({
          mount: m,
          totalBytes: 0,
          usedBytes: 0,
          availBytes: 0,
          usedPct: 0
        }))
      : [{ mount: '/', totalBytes: 0, usedBytes: 0, availBytes: 0, usedPct: 0 }],
    failedUnits: [],
    ssh: { failures5m: 0, windowComplete: false }
  }
}

export class OpsSampler {
  private readonly ledger: ServerLedger
  private readonly identity: HostIdentity
  private readonly profile: OpsProfile
  private readonly backupManager: BackupCatalogManager
  private readonly probeRunner: ProbeRunner
  private readonly retentionDays: number
  private readonly nowFn: () => number

  private timer: NodeJS.Timeout | null = null
  private abortController = new AbortController()
  private running = false
  private latestOverview: OverviewResponse
  private lastSampleTs = 0
  private lastPruneTs = 0
  private lastDirSizesTs = 0
  private repairedReports = false
  private lastReceiptKey = ''
  private readonly mountAlarmState = new Map<string, boolean>()
  private memoryAlarmActive = false

  constructor(options: SamplerOptions) {
    this.ledger = options.ledger
    this.identity = options.identity
    this.profile = options.profile
    this.backupManager = options.backupManager
    this.probeRunner =
      options.probeRunner ?? createDefaultProbeRunner(options.probeScriptPath, options.probesDir)
    this.retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS
    this.nowFn = options.nowFn ?? nowSec
    this.latestOverview = this.buildEmptyOverview(this.nowFn())
  }

  getCapabilities(): Capability[] {
    const caps = new Set<Capability>([
      'samples',
      'reports',
      'events',
      'workspace',
      'admin-jobs',
      'readonly-inspect',
      'restore-apply',
      'oncall-24h'
    ])
    if (this.profile.containers.length > 0) caps.add('containers')
    if (this.profile.httpProbes.length > 0) caps.add('probes')
    if (this.profile.caddyfilePath) caps.add('tls')
    for (const c of this.backupManager.getCapabilities()) {
      caps.add(c)
    }
    return [...caps]
  }

  start(): void {
    if (this.timer) return
    this.abortController = new AbortController()
    const intervalMs = Math.max(15, this.profile.sampleIntervalSec) * 1000
    // Kick off an immediate first sample without blocking startup
    void this.collectOnce().catch(() => undefined)
    this.timer = setInterval(() => {
      void this.collectOnce().catch(() => undefined)
    }, intervalMs)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.abortController.abort()
  }

  /**
   * Returns in-memory overview snapshot (<10ms guaranteed, zero disk/subprocess I/O).
   */
  getLatestOverview(): OverviewResponse {
    const now = this.nowFn()
    const staleThreshold = Math.max(this.profile.sampleIntervalSec * 3, 180)
    const stale = this.lastSampleTs === 0 || now - this.lastSampleTs > staleThreshold
    if (this.latestOverview.stale === stale) {
      return this.latestOverview
    }
    return {
      ...this.latestOverview,
      stale
    }
  }

  async collectOnce(): Promise<OverviewResponse> {
    if (this.running) {
      return this.getLatestOverview()
    }
    this.running = true
    const ts = this.nowFn()
    try {
      const skipDirSizes = this.lastDirSizesTs > 0 && ts - this.lastDirSizesTs < DIR_SIZES_INTERVAL_SEC
      const probeProfile = skipDirSizes
        ? ({ ...this.profile, _skipDirectorySizes: true } as OpsProfile)
        : this.profile
      const raw = await this.probeRunner(probeProfile, this.abortController.signal)
      const overview = await this.ingestProbeResult(raw, raw.collectedAt ?? ts)
      this.latestOverview = overview
      this.lastSampleTs = overview.collectedAt
      return overview
    } catch (error) {
      if (!this.abortController.signal.aborted) {
        await this.ledger.enqueueWrite(() => {
          this.ledger.observe(
            this.identity.hostId,
            COLLECTOR_SIGNAL,
            'bad',
            { reason: error instanceof Error ? error.message : String(error) },
            ts,
            { minConsecutiveBad: 2, title: '本机采样失败' }
          )
        })
      }
      throw error
    } finally {
      this.running = false
    }
  }

  async ingestProbeResult(raw: ProbeResultRaw, ts = this.nowFn()): Promise<OverviewResponse> {
    const host = this.identity.hostId
    const th = this.profile.thresholds

    // Evaluate CPU
    const cores = Math.max(1, raw.cpu.cores || 1)
    const loadPerCpu = Number((raw.cpu.load15 / cores).toFixed(2))
    const cpuStatus: HealthState =
      loadPerCpu >= th.loadPerCpu
        ? 'bad'
        : loadPerCpu >= th.loadPerCpu * 0.8
          ? 'warn'
          : 'ok'

    // Evaluate Memory (with hysteresis band)
    let memStatus: HealthState = 'ok'
    if (raw.memory.availPct < th.memAvailPct) {
      this.memoryAlarmActive = true
      memStatus = 'bad'
    } else if (this.memoryAlarmActive && raw.memory.availPct < th.memAvailPct + DEFAULT_HYSTERESIS_PCT) {
      memStatus = 'warn'
    } else {
      this.memoryAlarmActive = false
      memStatus = raw.memory.availPct < th.memAvailPct + 5 ? 'warn' : 'ok'
    }

    // Evaluate Mounts (with per-mount thresholds and hysteresis)
    const mounts: MountMetricSummary[] = []
    const mountCloseOnWarn = new Map<string, boolean>()
    for (const m of raw.mounts) {
      const rule = th.mounts[m.mount]
      const badPct = rule?.badPct ?? th.defaultMountPct
      const warnPct = rule?.warnPct ?? Math.max(1, badPct - 5)
      const inodeBad = rule?.inodeBadPct ?? th.inodePct
      const inodeWarn = rule?.inodeWarnPct ?? Math.max(1, inodeBad - 5)

      const wasAlarm = this.mountAlarmState.get(m.mount) ?? false
      let status: HealthState = 'ok'
      if (m.usedPct >= badPct || (m.inodePct !== undefined && m.inodePct >= inodeBad)) {
        this.mountAlarmState.set(m.mount, true)
        status = 'bad'
      } else if (wasAlarm && m.usedPct >= badPct - DEFAULT_HYSTERESIS_PCT) {
        status = 'warn'
      } else {
        this.mountAlarmState.set(m.mount, false)
        if (m.usedPct >= warnPct || (m.inodePct !== undefined && m.inodePct >= inodeWarn)) {
          status = 'warn'
        }
      }

      const belowHysteresis =
        !(this.mountAlarmState.get(m.mount) ?? false) &&
        m.usedPct < badPct - DEFAULT_HYSTERESIS_PCT &&
        (m.inodePct === undefined || m.inodePct < inodeBad - DEFAULT_HYSTERESIS_PCT)
      mountCloseOnWarn.set(m.mount, belowHysteresis)

      mounts.push({
        mount: m.mount,
        ...(m.device ? { device: m.device } : {}),
        ...(typeof m.stDev === 'number' ? { stDev: m.stDev } : {}),
        totalBytes: m.totalBytes,
        usedBytes: m.usedBytes,
        availBytes: m.availBytes,
        usedPct: Number(m.usedPct.toFixed(1)),
        ...(m.inodePct !== undefined ? { inodePct: Number(m.inodePct.toFixed(1)) } : {}),
        thresholdPct: badPct,
        delta24hBytes: null,
        estimatedDaysLeft: null,
        status
      })
    }

    // Evaluate TLS Certs
    const certs: TlsCertSummary[] = (raw.certs ?? []).map((c) => {
      let status: HealthState = 'ok'
      if (c.daysLeft <= th.certAlertDays) status = 'bad'
      else if (c.daysLeft <= th.certReportDays) status = 'warn'
      return {
        host: c.host,
        ...(c.port !== undefined ? { port: c.port } : {}),
        expiresAt: c.expiresAt,
        daysLeft: c.daysLeft,
        ...(c.issuer ? { issuer: c.issuer } : {}),
        status
      }
    })

    // Evaluate Security
    const ignoredUnits = new Set(this.profile.ignoreFailedUnits?.map(unit => unit.replace(/\.service$/, '')))
    const failedUnits = (raw.failedUnits ?? []).filter(u => !ignoredUnits.has(u.unit.replace(/\.service$/, '')))
    const sshFailures5m = raw.ssh?.failures5m ?? 0
    const sshStatus: HealthState = sshFailures5m >= th.sshFailures5m ? 'bad' : 'ok'
    const failedUnitStatus: HealthState = failedUnits.length > 0 ? 'bad' : 'ok'
    const worstCertStatus: HealthState = certs.some((c) => c.status === 'bad')
      ? 'bad'
      : certs.some((c) => c.status === 'warn')
        ? 'warn'
        : 'ok'
    const securityStatus: HealthState = worstState([sshStatus, failedUnitStatus, worstCertStatus])

    // Evaluate Containers
    const containerConfigByName = new Map(this.profile.containers.map((c) => [c.name, c]))
    const containers: ContainerStatus[] = (raw.containers ?? []).map((c) => {
      const cfg = containerConfigByName.get(c.name)
      const restartCount = c.restartCount ?? 0
      const restartDelta24h = this.ledger.getContainerRestartDelta24h(host, c.name, restartCount, ts)
      let status: HealthState = 'ok'
      if (c.stale || c.state === 'unknown') {
        status = 'unknown'
      } else if (c.state !== 'running') {
        status = cfg?.required === false ? 'warn' : 'bad'
      } else if (c.health === 'unhealthy') {
        status = 'bad'
      } else if (cfg?.restartWarnDelta !== undefined && restartDelta24h >= cfg.restartWarnDelta) {
        status = 'warn'
      }
      return {
        name: c.name,
        ...(c.label ?? cfg?.label ? { label: c.label ?? cfg?.label } : {}),
        ...(c.image ? { image: c.image } : {}),
        state: c.state,
        ...(c.health ? { health: c.health } : {}),
        ...(c.uptimeSec !== undefined ? { uptimeSec: c.uptimeSec } : {}),
        restartCount,
        restartDelta24h,
        status
      }
    })

    // Evaluate HTTP probes
    const probeCfgById = new Map(this.profile.httpProbes.map((p) => [p.id, p]))
    const httpProbes: HttpProbeStatus[] = (raw.httpProbes ?? []).map((p) => {
      const cfg = probeCfgById.get(p.id)
      const expected = cfg?.expectStatus ?? [200]
      const ok = p.statusCode !== null && expected.includes(p.statusCode) && !p.error
      return {
        id: p.id,
        ...(p.label ?? cfg?.label ? { label: p.label ?? cfg?.label } : {}),
        url: p.url,
        statusCode: p.statusCode,
        latencyMs: p.latencyMs,
        checkedAt: p.checkedAt,
        status: ok ? 'ok' : 'bad',
        ...(p.error ? { error: p.error } : {})
      }
    })

    // Evaluate Supervisors
    const supCfgById = new Map(this.profile.supervisorChecks.map((s) => [s.id, s]))
    const supervisors: SupervisorCheckStatus[] = (raw.supervisors ?? []).map((s) => {
      const cfg = supCfgById.get(s.id)
      let status: HealthState = 'ok'
      if (s.stale) status = 'unknown'
      else if (s.stoppedPrograms.length > 0) status = 'bad'
      else if (
        cfg?.maxTaskAgeSec !== undefined &&
        s.lastTaskAgeSec !== null &&
        s.lastTaskAgeSec !== undefined &&
        s.lastTaskAgeSec > cfg.maxTaskAgeSec
      ) {
        status = 'warn'
      }
      return {
        id: s.id,
        label: s.label,
        runningPrograms: s.runningPrograms,
        stoppedPrograms: s.stoppedPrograms,
        ...(s.lastTaskAgeSec !== undefined ? { lastTaskAgeSec: s.lastTaskAgeSec } : {}),
        checkedAt: s.checkedAt,
        status,
        ...(s.detail ? { detail: s.detail } : {})
      }
    })

    // Evaluate External sample DB probes
    const externalProbes: ExternalProbeStatus[] = (raw.externalProbes ?? []).map((e) => ({
      id: e.id,
      label: e.label,
      signal: e.signal,
      observedAt: e.observedAt,
      stale: e.stale,
      status: e.stale ? 'warn' : e.state,
      ...(e.summary ? { summary: e.summary } : {}),
      ...(e.facts ? { facts: e.facts } : {})
    }))

    // Persist everything in one serialized SQLite WAL transaction
    await this.ledger.enqueueWrite(() => {
      this.ledger.observe(host, COLLECTOR_SIGNAL, 'ok', { source: 'linux' }, ts, { openCase: false })
      this.ledger.observe(
        host,
        'cpu',
        cpuStatus,
        { load1: raw.cpu.load1, load5: raw.cpu.load5, load15: raw.cpu.load15, cores, loadPerCpu },
        ts,
        { minConsecutiveBad: 2, title: 'CPU 负载过高' }
      )
      this.ledger.observe(
        host,
        'memory',
        memStatus,
        {
          totalBytes: raw.memory.totalBytes,
          availableBytes: raw.memory.availableBytes,
          usedPct: raw.memory.usedPct,
          availPct: raw.memory.availPct,
          ...(raw.memory.swapUsedPct !== undefined ? { swapUsedPct: raw.memory.swapUsedPct } : {})
        },
        ts,
        {
          minConsecutiveBad: 2,
          closeOnWarn: !this.memoryAlarmActive && raw.memory.availPct >= th.memAvailPct + DEFAULT_HYSTERESIS_PCT,
          title: '可用内存不足'
        }
      )

      for (const m of mounts) {
        this.ledger.observe(
          host,
          mountSignalName(m.mount),
          m.status,
          {
            mount: m.mount,
            ...(typeof m.stDev === 'number' ? { stDev: m.stDev } : {}),
            totalBytes: m.totalBytes,
            usedBytes: m.usedBytes,
            availBytes: m.availBytes,
            usedPct: m.usedPct,
            ...(m.inodePct !== undefined ? { inodePct: m.inodePct } : {}),
            thresholdPct: m.thresholdPct
          },
          ts,
          {
            minConsecutiveBad: 2,
            closeOnWarn: mountCloseOnWarn.get(m.mount) ?? false,
            title: `${m.mount} 磁盘使用率超过 ${m.thresholdPct}%`,
            summary: `当前 ${m.usedPct}%（阈值 ${m.thresholdPct}%）`
          }
        )
      }

      if (raw.oom && raw.oom.observations > 0) {
        this.ledger.observe(
          host,
          'oom',
          'bad',
          { observations: raw.oom.observations, windowSeconds: raw.oom.windowSeconds ?? 300 },
          ts,
          { minConsecutiveBad: 1, title: '检测到内核 OOM 终止进程' }
        )
      } else if (raw.oom && raw.oom.visible !== false) {
        this.ledger.observe(host, 'oom', 'ok', { observations: 0 }, ts, { openCase: false })
      }

      this.ledger.observe(
        host,
        'systemd-failed',
        failedUnitStatus,
        { count: failedUnits.length, units: failedUnits.map((u) => u.unit) },
        ts,
        {
          minConsecutiveBad: 1,
          title: `systemd 单元失败 (${failedUnits.length})`,
          summary: failedUnits.map((u) => u.unit).slice(0, 5).join(', ')
        }
      )

      if (raw.ssh?.minuteFailures) {
        for (const [minuteTs, count] of raw.ssh.minuteFailures) {
          this.ledger.recordSshMinute(host, minuteTs, count, ts)
        }
      }
      this.ledger.observe(
        host,
        'security:ssh',
        sshStatus,
        {
          sshFailures5m,
          windowComplete: raw.ssh?.windowComplete ?? false,
          fail2banBanned: raw.ssh?.fail2banBanned ?? null
        },
        ts,
        { minConsecutiveBad: 1, title: 'SSH 暴力登录尝试异常升高' }
      )

      for (const c of containers) {
        this.ledger.observe(
          host,
          `container:${c.name}`,
          c.status,
          { state: c.state, health: c.health ?? 'none', restartCount: c.restartCount ?? 0 },
          ts,
          { minConsecutiveBad: 1, title: `容器 ${c.label ?? c.name} 状态异常 (${c.state})` }
        )
      }

      for (const p of httpProbes) {
        this.ledger.observe(
          host,
          `http:${p.id}`,
          p.status,
          { url: p.url, statusCode: p.statusCode, latencyMs: p.latencyMs, error: p.error ?? null },
          ts,
          { minConsecutiveBad: 2, title: `HTTP 探针 ${p.label ?? p.id} 异常` }
        )
      }

      for (const s of supervisors) {
        this.ledger.observe(
          host,
          `supervisor:${s.id}`,
          s.status,
          {
            runningPrograms: s.runningPrograms,
            stoppedPrograms: s.stoppedPrograms,
            lastTaskAgeSec: s.lastTaskAgeSec ?? null
          },
          ts,
          { minConsecutiveBad: 1, title: `Supervisor ${s.label} 进程异常` }
        )
      }

      for (const probe of externalProbes) {
        const missing = probe.stale || probe.status === 'unknown'
        const warning = missing || probe.status === 'warn'
        this.ledger.observe(host, 'external:' + probe.id, warning ? 'bad' : probe.status,
          { observedAt: probe.observedAt, stale: probe.stale, status: probe.status, summary: probe.summary }, ts,
          { minConsecutiveBad: 2, severity: warning ? 'warn' : 'bad', title: probe.label + (missing ? ' 缺少有效观测' : ' 异常'),
            summary: probe.summary })
      }

      for (const d of raw.directorySizes ?? []) {
        this.ledger.recordDirectorySize(host, d.path, d.bytes, ts, 'probe', d.stDev ?? null)
      }
      if ((raw.directorySizes?.length ?? 0) > 0) {
        this.lastDirSizesTs = ts
      }

      if (this.lastPruneTs === 0 || ts - this.lastPruneTs >= PRUNE_INTERVAL_SEC) {
        this.ledger.pruneOldSamples(this.retentionDays, ts)
        this.lastPruneTs = ts
      }
    })

    // Compute 24h deltas & sparklines after persisting
    for (const m of mounts) {
      const delta = this.ledger.computeMountDelta24h(host, m.mount, ts, this.profile.sampleIntervalSec)
      m.delta24hBytes = delta.delta24hBytes
      m.estimatedDaysLeft = delta.estimatedDaysLeft
      if (delta.lowConfidence) {
        m.lowConfidence = true
      }
      m.sparkline = this.ledger.getSparkline(host, mountSignalName(m.mount), 'usedPct', 16)
    }

    // V3 Phase 3: Trend precursors (STRICTLY guarded by lowConfidence !== true) & mass-deletion anomaly
    await this.ledger.enqueueWrite(() => {
      for (const m of mounts) {
        const isDiskPrecursor =
          m.lowConfidence !== true &&
          m.estimatedDaysLeft !== null &&
          Number.isFinite(m.estimatedDaysLeft) &&
          m.estimatedDaysLeft <= 7
        const diskPrecursorSignal = `precursor:disk:${m.mount}`
        if (isDiskPrecursor || this.ledger.hasActiveCaseOrBadStreak(host, diskPrecursorSignal)) {
          this.ledger.observe(
            host,
            diskPrecursorSignal,
            isDiskPrecursor ? 'bad' : 'ok',
            {
              mount: m.mount,
              estimatedDaysLeft: m.estimatedDaysLeft,
              delta24hBytes: m.delta24hBytes,
              lowConfidence: Boolean(m.lowConfidence)
            },
            ts,
            {
              openCase: isDiskPrecursor,
              minConsecutiveBad: 2,
              severity: 'warn',
              title: `趋势前兆：${m.mount} 预计 ${m.estimatedDaysLeft} 天内耗尽`,
              summary: `${m.mount} 连续增长趋势稳定，预计 ${m.estimatedDaysLeft} 天内达到上限`
            }
          )
        }
      }

      for (const c of certs) {
        const tlsPrecursorSignal = `precursor:tls:${c.host}`
        if (c.daysLeft <= th.certAlertDays) {
          this.ledger.observe(
            host,
            tlsPrecursorSignal,
            'bad',
            { host: c.host, daysLeft: c.daysLeft, expiresAt: c.expiresAt },
            ts,
            {
              openCase: true,
              minConsecutiveBad: 1,
              severity: 'warn',
              title: `趋势前兆：证书 ${c.host} 将于 ${c.daysLeft} 天后过期`,
              summary: `TLS 证书临近过期（剩余 ${c.daysLeft} 天）`
            }
          )
        } else if (this.ledger.hasActiveCaseOrBadStreak(host, tlsPrecursorSignal)) {
          this.ledger.observe(host, tlsPrecursorSignal, 'ok', { daysLeft: c.daysLeft }, ts, { openCase: false })
        }
      }

      // Check latest backup snapshot for mass-deletion anomaly (>= 50% files deleted in one snapshot)
      const latestSnap = this.backupManager.listSnapshots({ limit: 1 }).snapshots[0]
      if (latestSnap?.changeSummary?.anomaly === 'mass_deletion') {
        const pct =
          typeof latestSnap.changeSummary.deletedRatio === 'number'
            ? Math.round(latestSnap.changeSummary.deletedRatio * 100)
            : 50
        this.ledger.observe(
          host,
          'backup:mass-deletion',
          'bad',
          {
            point: latestSnap.point,
            deleted: latestSnap.changeSummary.deleted,
            deletedRatio: latestSnap.changeSummary.deletedRatio ?? null
          },
          ts,
          {
            openCase: true,
            minConsecutiveBad: 1,
            severity: 'bad',
            title: `备份异常预警：快照 ${latestSnap.point} 检测到约 ${pct}% 文件大面积删除`,
            summary: `最新快照删除 ${latestSnap.changeSummary.deleted ?? 0} 项文件（占比约 ${pct}%），请立即核查是否误删`
          }
        )
      } else if (
        latestSnap?.changeSummary?.deleted != null &&
        this.ledger.hasActiveCaseOrBadStreak(host, 'backup:mass-deletion')
      ) {
        this.ledger.observe(host, 'backup:mass-deletion', 'ok', { point: latestSnap.point }, ts, { openCase: false })
      }
    })

    const cpuSummary: CpuMetricSummary = {
      load1: Number(raw.cpu.load1.toFixed(2)),
      load5: Number(raw.cpu.load5.toFixed(2)),
      load15: Number(raw.cpu.load15.toFixed(2)),
      cores,
      loadPerCpu,
      status: cpuStatus,
      sparkline: this.ledger.getSparkline(host, 'cpu', 'loadPerCpu', 16)
    }

    const memSummary: MemoryMetricSummary = {
      totalBytes: raw.memory.totalBytes,
      availableBytes: raw.memory.availableBytes,
      usedPct: Number(raw.memory.usedPct.toFixed(1)),
      availPct: Number(raw.memory.availPct.toFixed(1)),
      ...(raw.memory.swapUsedPct !== undefined ? { swapUsedPct: Number(raw.memory.swapUsedPct.toFixed(1)) } : {}),
      status: memStatus,
      sparkline: this.ledger.getSparkline(host, 'memory', 'availPct', 16)
    }

    const ssh24h = this.ledger.getSshHourly24h(host, ts)
    const securitySummary: SecurityMetricSummary = {
      sshFailures24h: ssh24h.total24h,
      sshFailures5m,
      sshHourly24h: ssh24h.hourly,
      failedUnits,
      certs,
      status: securityStatus
    }

    // Self-heal stale all-zero / legacy-polluted / stale-vault-count daily reports once per daemon startup
    if (!this.repairedReports) {
      repairStaleDailyReports(this.ledger, host, this.profile, ts, (windowStart, windowEnd) =>
        this.backupManager.buildReportBackupReceipt(windowStart, windowEnd, ts)
      )
      this.repairedReports = true
    }

    // Generate daily 07:00 report if due (deduplicated by date, recomputes if stale all-zero)
    const win = computeLatestReportWindow(ts, this.profile.timezone, this.profile.dailyReportHour)
    const backupReceipt = this.backupManager.buildReportBackupReceipt(win.windowStart, win.windowEnd, ts)
    const latestReport = generateDueDailyReport(this.ledger, host, this.profile, ts, backupReceipt)

    const backupSummary = this.backupManager.getBackupOverview(ts, externalProbes.find(p => p.id === 'workspace-sync'))
    const cloud = backupSummary.copyStates.find(c => c.provider === 'google-drive' && c.phase)
    if (cloud) {
      const abnormal = cloud.status === 'bad' || cloud.status === 'warn' || cloud.phase === '未知'
      await this.ledger.enqueueWrite(() => {
        this.ledger.observe(host, 'backup:google-drive', abnormal ? 'bad' : cloud.status,
          { phase: cloud.phase, point: backupSummary.lastSnapshotId }, ts, {
            minConsecutiveBad: 2, title: 'Google Drive 副本需核查', summary: backupSummary.headline,
            severity: cloud.status === 'bad' ? 'bad' : 'warn'
          })
      })
    }
    // Keep receipt amendments after the rolling catalog expires, without editing the 07:00 body.
    const receiptKey = JSON.stringify([latestReport?.id, cloud?.lastSuccessAt, backupSummary.lastSnapshotId])
    if (cloud && receiptKey !== this.lastReceiptKey) {
      const snapshots = this.backupManager.verificationSnapshots()
      const updates = this.ledger.listRecentDailyReports(host, 30)
        .map(r => this.backupManager.withVerification(r, snapshots)).filter(r => r.backupFollowup)
      if (updates.length) await this.ledger.enqueueWrite(() => {
        for (const report of updates) this.ledger.recordVerification(host, report)
      })
      this.lastReceiptKey = receiptKey
    }
    const activeIncidents = this.ledger.getActiveIncidents(host)
    const unreadAlerts = this.ledger.getUnreadAlertCount(host)

    const overallStatus = worstState([
      cpuSummary.status,
      memSummary.status,
      ...mounts.map((m) => m.status),
      securitySummary.status,
      ...containers.map((c) => c.status),
      ...httpProbes.map((p) => p.status),
      ...supervisors.map((s) => s.status),
      ...externalProbes.map((e) => e.status === 'unknown' ? 'warn' as const : e.status),
      backupSummary.enabled ? backupSummary.status : 'ok'
    ])

    const headline =
      activeIncidents.length > 0
        ? `${activeIncidents.length} 项异常需关注：${activeIncidents
            .slice(0, 2)
            .map((i) => i.title || i.signal)
            .join('，')}`
        : overallStatus === 'warn'
          ? '存在预警指标，请留意容量或服务趋势'
          : overallStatus === 'bad' ? '检测到瞬时指标异常（确认中）' : '全部核心指标与服务运行正常'

    return {
      serverId: this.identity.serverId,
      hostname: raw.hostname ?? this.identity.hostname,
      collectedAt: ts,
      stale: false,
      health: {
        status: overallStatus,
        headline,
        activeIncidents: activeIncidents.length,
        unreadAlerts
      },
      ...(latestReport ? { todayReport: toDailyReportSummary(this.backupManager.withVerification(latestReport)) } : {}),
      metrics: {
        cpu: cpuSummary,
        memory: memSummary,
        mounts,
        security: securitySummary
      },
      services: {
        containers,
        httpProbes,
        supervisors,
        externalProbes
      },
      backupSummary,
      capabilities: this.getCapabilities()
    }
  }

  private buildEmptyOverview(ts: number): OverviewResponse {
    const latestReport = this.ledger.queryReportDetail(this.identity.hostId)
    return {
      serverId: this.identity.serverId,
      hostname: this.identity.hostname,
      collectedAt: ts,
      stale: true,
      health: {
        status: 'unknown',
        headline: '服务刚启动，正在完成首次采样…',
        activeIncidents: this.ledger.getActiveIncidents(this.identity.hostId).length,
        unreadAlerts: this.ledger.getUnreadAlertCount(this.identity.hostId)
      },
      ...(latestReport ? { todayReport: toDailyReportSummary(latestReport) } : {}),
      metrics: {
        cpu: { load1: 0, load5: 0, load15: 0, cores: Math.max(1, os.cpus().length), loadPerCpu: 0, status: 'unknown' },
        memory: { totalBytes: 0, availableBytes: 0, usedPct: 0, availPct: 0, status: 'unknown' },
        mounts: [],
        security: {
          sshFailures24h: 0,
          sshFailures5m: 0,
          sshHourly24h: new Array<number>(24).fill(0),
          failedUnits: [],
          certs: [],
          status: 'unknown'
        }
      },
      services: {
        containers: [],
        httpProbes: [],
        supervisors: [],
        externalProbes: []
      },
      backupSummary: this.backupManager.getBackupOverview(ts),
      capabilities: this.getCapabilities()
    }
  }
}

function worstState(states: HealthState[]): HealthState {
  if (states.includes('bad')) return 'bad'
  if (states.includes('warn')) return 'warn'
  if (states.includes('ok')) return 'ok'
  return 'unknown'
}
