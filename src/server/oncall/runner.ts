import { existsSync, readFileSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import process from 'node:process'
import {
  type ActivityListResponse,
  type AgentRunRecord,
  type JobListResponse,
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

export function loadRulesFromDisk(rulesPath: string): { rules: OncallRules; exists: boolean } {
  if (!existsSync(rulesPath)) {
    return { rules: createDefaultRules(), exists: false }
  }
  try {
    const raw = readFileSync(rulesPath, 'utf8')
    return { rules: parseAndValidateRules(raw), exists: true }
  } catch {
    return { rules: createDefaultRules(), exists: true }
  }
}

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

    const finish = (err?: Error, value?: T) => {
      if (settled) return
      settled = true
      conn.destroy()
      if (err) reject(err)
      else resolve(value as T)
    }

    conn.setTimeout(timeoutMs, () => finish(new Error(`RPC ${action} timed out`)))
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
          finish(new Error(parsed.error ?? `RPC ${action} failed`))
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
  pollIntervalMs?: number
  notifier?: OncallNotifierAdapter
  nowFn?: () => number
}

export class OncallServiceRunner {
  private readonly readSock: string
  private readonly adminSock: string
  private readonly rulesPath: string
  private readonly llmClient: FetchOncallLlmClient
  private readonly pollIntervalMs: number
  private readonly notifier?: OncallNotifierAdapter
  private readonly nowFn: () => number

  private timer: NodeJS.Timeout | null = null
  private ticking = false
  private readonly seenIncidentIds = new Set<string>()
  private readonly seenFailedJobIds = new Set<string>()
  private readonly seenReportIds = new Set<string>()
  private initialized = false

  constructor(options: OncallServiceOptions = {}) {
    const runtimeDir = options.runtimeDir ?? process.env.SERVER_OPS_RUNTIME ?? '/run/server-ops-agent'
    this.readSock = path.join(runtimeDir, 'read.sock')
    this.adminSock = path.join(runtimeDir, 'admin.sock')
    this.rulesPath = options.rulesPath ?? process.env.SERVER_OPS_RULES ?? '/etc/server-ops-agent/rules.yaml'
    this.llmClient = new FetchOncallLlmClient(options.llmDir)
    this.pollIntervalMs = Math.max(2_000, options.pollIntervalMs ?? 30_000)
    this.notifier = options.notifier ?? new OutboundWebhookNotifier()
    this.nowFn = options.nowFn ?? (() => Math.floor(Date.now() / 1000))
  }

  private createRpcAdapter(): OncallRpcAdapter {
    return {
      read: (action, data = {}) => callUnixSocketRpc<Record<string, unknown>>(this.readSock, action, data),
      executeL1: async (action, params) => {
        try {
          const job = await callUnixSocketRpc<{ jobId?: string }>(this.adminSock, action, params)
          return { ok: true, jobId: job?.jobId }
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      },
      recordRun: async (run: AgentRunRecord) => {
        await callUnixSocketRpc(this.adminSock, 'agent.run.record', run as unknown as Record<string, unknown>)
      },
      createProposal: async (proposal) => {
        return callUnixSocketRpc<{ id: string }>(
          this.adminSock,
          'agent.proposal.create',
          proposal as unknown as Record<string, unknown>
        )
      },
      getCooldown: async (action, target) => {
        const res = await callUnixSocketRpc<{ cooldown: ActionCooldownState | null }>(
          this.adminSock,
          'agent.cooldown.record',
          { mode: 'get', action, target }
        )
        return res?.cooldown ?? null
      },
      recordOutcome: async (action, target, ok, ts) => {
        await callUnixSocketRpc(this.adminSock, 'agent.cooldown.record', {
          mode: 'record',
          action,
          target,
          ok,
          ts
        })
      },
      getDailyBudgetUsage: async (dayKey) => {
        const res = await callUnixSocketRpc<{ budget: { runsToday: number; tokensToday: number } }>(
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
      const info = await callUnixSocketRpc<ServiceInfo>(this.readSock, 'service-info', {})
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

      const [overview, alerts, jobs] = await Promise.all([
        callUnixSocketRpc<OverviewResponse>(this.readSock, 'overview', {}),
        callUnixSocketRpc<ActivityListResponse>(this.readSock, 'activity-list', { kind: 'alert', state: 'open', limit: 20 }),
        callUnixSocketRpc<JobListResponse>(this.readSock, 'job.list', { limit: 20 })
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

      for (const inc of alerts.items) {
        if (this.seenIncidentIds.has(inc.id)) continue
        this.seenIncidentIds.add(inc.id)
        const isPrecursor =
          typeof inc.signal === 'string' &&
          (inc.signal.startsWith('precursor:') || inc.signal === 'backup:mass-deletion')
        await engine.handleEvent({
          kind: isPrecursor ? 'trend_precursor' : 'incident',
          refId: inc.id,
          title: inc.title,
          signal: inc.signal
        })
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
