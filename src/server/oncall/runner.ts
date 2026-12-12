import { existsSync, readFileSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import process from 'node:process'
import {
  type ActivityListResponse,
  type AgentRunRecord,
  type JobListResponse,
  type JobStatus,
  type OverviewResponse,
  PROTOCOL_VERSION,
  type RpcResponse,
  type ServiceInfo
} from '../../shared/protocol.js'
import {
  type ActionCooldownState,
  createDefaultRules,
  type OncallRules,
  parseAndValidateRules
} from '../../shared/rules.js'
import { OncallEngine, type OncallNotifierAdapter, type OncallRpcAdapter } from './engine.js'
import { FetchOncallLlmClient } from './llm-client.js'
import { OutboundWebhookNotifier } from './notifier.js'

export function loadRulesFromDisk(rulesPath: string): { rules: OncallRules; exists: boolean; error?: string } {
  if (!existsSync(rulesPath)) {
    return { rules: createDefaultRules(), exists: false }
  }
  try {
    const raw = readFileSync(rulesPath, 'utf8')
    return { rules: parseAndValidateRules(raw), exists: true }
  } catch (err) {
    return { rules: { ...createDefaultRules(), enabled: false }, exists: true,
      error: err instanceof Error ? err.message : 'Invalid rules.yaml' }
  }
}

class RpcRejection extends Error {}

export function callUnixSocketRpc<T = unknown>(
  socketPath: string,
  action: string,
  data: Record<string, unknown> = {},
  timeoutMs = 10_000
): Promise<T> {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(socketPath)
    const chunks: Buffer[] = []
    let settled = false

    const deadline = setTimeout(() => finish(new Error(`RPC ${action} timed out`)), timeoutMs)
    const finish = (err?: Error, value?: T) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      conn.destroy()
      if (err) reject(err)
      else resolve(value as T)
    }

    conn.on('error', (err) => finish(err))
    conn.on('connect', () => {
      conn.write(`${JSON.stringify({ protocolVersion: PROTOCOL_VERSION, action, data })}\n`)
      conn.end()
    })
    conn.on('data', (chunk: Buffer) => chunks.push(chunk))
    conn.on('end', () => {
      try {
        const line = Buffer.concat(chunks).toString('utf8').trim()
        const parsed = JSON.parse(line) as RpcResponse<T>
        if (!parsed.ok) {
          finish(new RpcRejection(parsed.error ?? `RPC ${action} failed`))
          return
        }
        finish(undefined, parsed.data)
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)))
      }
    })
  })
}

export interface OncallServiceOptions {
  runtimeDir?: string
  rulesPath?: string
  llmDir?: string
  rpc?: typeof callUnixSocketRpc
  jobTimeoutMs?: number
  jobPollIntervalMs?: number
  pollIntervalMs?: number
  incidentCooldownSec?: number
  notifier?: OncallNotifierAdapter
  nowFn?: () => number
}

export class OncallServiceRunner {
  private readonly callRpc: typeof callUnixSocketRpc
  private readonly jobTimeoutMs: number
  private readonly jobPollIntervalMs: number
  private readonly readSock: string
  private readonly adminSock: string
  private readonly rulesPath: string
  private readonly llmClient: FetchOncallLlmClient
  private readonly pollIntervalMs: number
  private readonly incidentCooldownSecOverride?: number
  private readonly notifier?: OncallNotifierAdapter
  private readonly nowFn: () => number

  private timer: NodeJS.Timeout | null = null
  private ticking = false
  private readonly seenIncidentIds = new Set<string>()
  private readonly lastIncidentKeyAt = new Map<string, number>()
  private readonly seenFailedJobIds = new Set<string>()
  private readonly seenReportIds = new Set<string>()
  private reportedMeta?: string
  private initialized = false

  constructor(options: OncallServiceOptions = {}) {
    const runtimeDir = options.runtimeDir ?? process.env.SERVER_OPS_RUNTIME ?? '/run/server-ops-agent'
    this.callRpc = options.rpc ?? callUnixSocketRpc
    this.jobTimeoutMs = Math.max(1, options.jobTimeoutMs ?? 25_000)
    this.jobPollIntervalMs = Math.max(1, options.jobPollIntervalMs ?? 1000)
    this.readSock = path.join(runtimeDir, 'read.sock')
    this.adminSock = path.join(runtimeDir, 'admin.sock')
    this.rulesPath = options.rulesPath ?? process.env.SERVER_OPS_RULES ?? '/etc/server-ops-agent/rules.yaml'
    this.llmClient = new FetchOncallLlmClient(options.llmDir)
    this.pollIntervalMs = Math.max(2_000, options.pollIntervalMs ?? 30_000)
    this.incidentCooldownSecOverride = options.incidentCooldownSec
    this.notifier = options.notifier ?? new OutboundWebhookNotifier()
    this.nowFn = options.nowFn ?? (() => Math.floor(Date.now() / 1000))
  }

  async executeL1(action: string, params: Record<string, unknown>): ReturnType<OncallRpcAdapter['executeL1']> {
    let jobId: string | undefined
    try {
      const job = await this.callRpc<JobStatus>(this.adminSock, action, params)
      jobId = job.jobId
      if (!jobId) return { outcome: 'unknown', error: 'Missing jobId' }
    } catch (err) {
      // The request may already be queued when the connection breaks.
      return { outcome: err instanceof RpcRejection ? 'failed' : 'unknown', error: String(err) }
    }

    const deadline = Date.now() + this.jobTimeoutMs
    while (Date.now() < deadline) {
      try {
        const remaining = () => Math.max(1, deadline - Date.now())
        const job: JobStatus = await this.callRpc<JobStatus>(this.readSock, 'job.status', { jobId }, remaining())
        if (job.jobId === jobId && job.state === 'failed') return { jobId, outcome: 'failed', error: job.error }
        if (job.jobId === jobId && job.state === 'done') {
          if (action === 'service.control') {
            if (typeof job.result?.verifiedActive === 'boolean') {
              return job.result.verifiedActive ? { jobId, outcome: 'ok' } :
                { jobId, outcome: 'failed', error: String(job.result.verifyDetail ?? '未确认目标服务恢复') }
            }
            const overview = await this.callRpc<OverviewResponse>(this.readSock, 'overview', {}, remaining()).catch(() => null)
            if (!overview || overview.stale || overview.offlineCache) return { jobId, outcome: 'failed', error: '服务健康数据已过期' }
            const healthy = params.targetType === 'systemd'
              ? Array.isArray(overview.metrics?.security?.failedUnits) &&
                !overview.metrics.security.failedUnits.some(u => u.unit === params.target ||
                  (typeof params.target === 'string' && !params.target.includes('.') && u.unit === `${params.target}.service`))
              : overview.services?.containers.some(c => c.name === params.target && (c.status === 'ok' || c.status === 'warn'))
            if (!healthy) return { jobId, outcome: 'failed', error: '未确认目标服务恢复' }
          }
          const result = job.result
          const note = result?.quotaExceeded ? `恢复区仍超过配额（${result.totalBytes} 字节）` :
            typeof result?.note === 'string' ? result.note : undefined
          return { jobId, outcome: 'ok', note }
        }
      } catch {
        // Receipt reads can race daemon restarts. Keep the original deadline.
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(this.jobPollIntervalMs, Math.max(0, deadline - Date.now()))))
    }
    return { jobId, outcome: 'unknown' }
  }

  private createRpcAdapter(): OncallRpcAdapter {
    return {
      read: (action, data = {}) => this.callRpc<Record<string, unknown>>(this.readSock, action, data),
      executeL1: (action, params) => this.executeL1(action, params),
      recordRun: async (run: AgentRunRecord) => {
        await this.callRpc(this.adminSock, 'agent.run.record', run as unknown as Record<string, unknown>)
      },
      createProposal: async (proposal) => {
        return this.callRpc<{ id: string }>(
          this.adminSock,
          'agent.proposal.create',
          proposal as unknown as Record<string, unknown>
        )
      },
      getCooldown: async (action, target) => {
        const res = await this.callRpc<{ cooldown: ActionCooldownState | null }>(
          this.adminSock,
          'agent.cooldown.record',
          { mode: 'get', action, target }
        )
        return res?.cooldown ?? null
      },
      recordOutcome: async (action, target, outcome, ts) => {
        await this.callRpc(this.adminSock, 'agent.cooldown.record', {
          mode: 'record',
          action,
          target,
          outcome,
          ts
        })
      },
      getDailyBudgetUsage: async (dayKey) => {
        const res = await this.callRpc<{ budget: { runsToday: number; tokensToday: number } }>(
          this.readSock,
          'agent.runs',
          { limit: 1 }
        )
        return {
          runs: res?.budget?.runsToday ?? 0,
          tokens: res?.budget?.tokensToday ?? 0
        }
      }
    }
  }

  async tickOnce(): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    try {
      const info = await this.callRpc<ServiceInfo>(this.readSock, 'service-info', {})
      const host = info.hostname ?? info.serverId ?? 'linux-host'
      const { rules } = loadRulesFromDisk(this.rulesPath)
      const llmInfo = this.llmClient.getPublicInfo()
      const meta = { llmConfigured: llmInfo.configured, llmModel: llmInfo.model, llmBaseUrl: llmInfo.baseUrl,
        notifierConfigured: this.notifier?.hasChannels?.() ?? false }
      const signature = JSON.stringify(meta)
      if (this.reportedMeta !== signature) {
        try {
          await this.callRpc(this.adminSock, 'oncall.meta.report', { ...meta, updatedAt: this.nowFn() })
          this.reportedMeta = signature
        } catch {
          // Older daemons do not support metadata. Keep processing events and retry next tick.
        }
      }
      const engine = new OncallEngine({
        host,
        rules,
        rpc: this.createRpcAdapter(),
        llm: this.llmClient,
        notifier: this.notifier,
        nowFn: this.nowFn
      })

      const [overview, alerts, jobs] = await Promise.all([
        this.callRpc<OverviewResponse>(this.readSock, 'overview', {}),
        this.callRpc<ActivityListResponse>(this.readSock, 'activity-list', { kind: 'alert', state: 'open', limit: 20 }),
        this.callRpc<JobListResponse>(this.readSock, 'job.list', { limit: 20 })
      ])

      // On first poll after boot, seed existing open reports/jobs so restarts don't spam historical events;
      // still process active open incidents on fresh daemon state if none recorded yet.
      if (!this.initialized) {
        this.initialized = true
        if (overview.todayReport?.id) {
          this.seenReportIds.add(overview.todayReport.id)
        }
        for (const j of jobs.jobs) {
          if (j.state === 'failed') this.seenFailedJobIds.add(j.jobId)
        }
      }

      const units = [...new Set((overview.metrics?.security?.failedUnits ?? []).map(u => u.unit))].sort()
      // Multiple systemd failures share one incident. Re-evaluate when the failed set changes.
      const identity = (inc: ActivityListResponse['items'][number]) =>
        inc.signal === 'systemd-failed' ? inc.id + '/' + units.join(',') : inc.id
      const unseen = alerts.items.filter(inc => !this.seenIncidentIds.has(identity(inc)))
      if (unseen.length) {
        const nowTs = this.nowFn()
        const cooldownSec = this.incidentCooldownSecOverride ?? Math.max(rules.guardrails.cooldownSec, 4 * 3600)
        const keyOf = (inc: ActivityListResponse['items'][number]) =>
          `${inc.signal ?? 'unknown'}::${(inc.summary || inc.title || '').trim()}`
        const actionable = unseen.filter((inc) => {
          this.seenIncidentIds.add(identity(inc))
          if (cooldownSec <= 0) return true
          const prevTs = this.lastIncidentKeyAt.get(keyOf(inc))
          return prevTs === undefined || nowTs - prevTs >= cooldownSec
        })
        if (actionable.length) {
          for (const inc of actionable) {
            this.lastIncidentKeyAt.set(keyOf(inc), nowTs)
          }
          const isPrecursor = (signal?: string) => signal?.startsWith('precursor:') || signal === 'backup:mass-deletion'
          const primary = actionable.find(inc => !isPrecursor(inc.signal)) ?? actionable[0]
          await engine.handleEvent({
            kind: isPrecursor(primary.signal) ? 'trend_precursor' : 'incident',
            refId: primary.id,
            signal: primary.signal,
            title: [...new Set(actionable.map(inc => inc.title))].join('；'),
            detail: {
              relatedIncidents: actionable.map(({ id, title, signal }) => ({ id, title, signal })),
              ...(actionable.some(i => i.signal === 'systemd-failed') && units.length ? { units } : {})
            }
          })
        }
      }

      for (const job of jobs.jobs) {
        if (job.state !== 'failed' || this.seenFailedJobIds.has(job.jobId)) continue
        this.seenFailedJobIds.add(job.jobId)
        await engine.handleEvent({
          kind: 'job_failed',
          refId: job.jobId,
          title: `后台任务失败 (${job.kind}: ${job.jobId})`,
          detail: { kind: job.kind, error: job.error ?? null }
        })
      }

      if (rules.morningReportEnhancement && overview.todayReport?.id && !this.seenReportIds.has(overview.todayReport.id)) {
        this.seenReportIds.add(overview.todayReport.id)
        await engine.handleEvent({
          kind: 'daily_report',
          refId: overview.todayReport.id,
          title: `07:00 每日运维早报 (${overview.todayReport.date})`
        })
      }
    } catch {
      // Resilient loop: transient daemon restart, missing socket, or ENOSPC must NEVER crash service (NRestarts=0)
    } finally {
      this.ticking = false
    }
  }

  async runManualSelfTest(): Promise<AgentRunRecord> {
    const info = await this.callRpc<ServiceInfo>(this.readSock, 'service-info', {})
    const host = info.hostname ?? info.serverId ?? 'linux-host'
    const { rules } = loadRulesFromDisk(this.rulesPath)
    const engine = new OncallEngine({
      host,
      rules,
      rpc: this.createRpcAdapter(),
      llm: this.llmClient,
      notifier: this.notifier,
      nowFn: this.nowFn
    })
    return engine.handleEvent({
      kind: 'manual',
      refId: `self-test-${this.nowFn()}`,
      title: '服务端值守 LLM 连通性与 L0 只读巡检自测',
      signal: 'oncall-self-test'
    })
  }

  start(): void {
    if (this.timer) return
    void this.tickOnce()
    this.timer = setInterval(() => {
      void this.tickOnce()
    }, this.pollIntervalMs)
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}
