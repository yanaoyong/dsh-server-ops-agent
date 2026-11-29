import { randomUUID } from 'node:crypto'
import type {
  AgentRunMode,
  AgentRunRecord,
  AgentRunStatus,
  AgentRunTriggerKind
} from '../../shared/protocol.js'
import {
  type ActionCooldownState,
  evaluateActionPolicy,
  formatCalendarDayKey,
  type OncallRules
} from '../../shared/rules.js'
import type { OncallLlmClient, OncallProposedAction } from './llm-client.js'

export interface OncallEvent {
  kind: AgentRunTriggerKind
  refId?: string
  title: string
  signal?: string
  detail?: Record<string, unknown>
}

export interface OncallRpcAdapter {
  read(action: string, data?: Record<string, unknown>): Promise<Record<string, unknown>>
  executeL1(
    action: string,
    params: Record<string, unknown>
  ): Promise<{ ok: boolean; jobId?: string; error?: string }>
  recordRun(run: AgentRunRecord): Promise<void>
  createProposal(proposal: {
    runId: string
    action: string
    target: string
    params: Record<string, unknown>
    title: string
    rationale: string
    createdAt: number
  }): Promise<{ id: string }>
  getCooldown(action: string, target: string): Promise<ActionCooldownState | null>
  recordOutcome(action: string, target: string, ok: boolean, ts: number): Promise<void>
  getDailyBudgetUsage(dayKey: string): Promise<{ runs: number; tokens: number }>
}

export interface OncallNotifierAdapter {
  notify(event: {
    severity: 'info' | 'warn' | 'bad'
    title: string
    summary: string
    proposalId?: string
    host: string
  }): Promise<void>
}

export interface OncallEngineOptions {
  host: string
  rules: OncallRules
  rpc: OncallRpcAdapter
  llm: OncallLlmClient
  notifier?: OncallNotifierAdapter
  nowFn?: () => number
}

const ONCALL_SYSTEM_PROMPT = [
  '你是 Linux 服务端 24 小时值守运维 Agent，仅输出严格 JSON：{"summary":"简短中文脱敏根因结论","proposedAction":null | {"action":"service.control|vault.unlock|snapshot.now|restore.purge_expired","targetType":"systemd|container","target":"目标名","operation":"restart|reload","rationale":"原因"}}。',
  '严禁输出任意 shell 命令，严禁操作 sshd/防火墙/vaults.d/llm.d/rules.yaml 等 L3 禁区；证据不足或高风险改动仅输出清晰摘要与建议。'
].join('\n')

export class OncallEngine {
  private readonly host: string
  private rules: OncallRules
  private readonly rpc: OncallRpcAdapter
  private readonly llm: OncallLlmClient
  private readonly notifier?: OncallNotifierAdapter
  private readonly nowFn: () => number

  constructor(options: OncallEngineOptions) {
    this.host = options.host
    this.rules = options.rules
    this.rpc = options.rpc
    this.llm = options.llm
    this.notifier = options.notifier
    this.nowFn = options.nowFn ?? (() => Math.floor(Date.now() / 1000))
  }

  updateRules(next: OncallRules): void {
    this.rules = next
  }

  async handleEvent(event: OncallEvent): Promise<AgentRunRecord> {
    const startedAt = this.nowFn()
    const runId = `run-${startedAt}-${randomUUID().replace(/-/g, '').slice(0, 8)}`
    const dayKey = formatCalendarDayKey(startedAt, this.rules.budget.timezone)
    const maxSteps = Math.max(1, this.rules.l0.maxStepsPerRun)

    // Step 1 (L0): Gather bounded read-only evidence strictly within maxSteps
    let stepsUsed = 0
    const evidence: Record<string, unknown> = {
      event: { kind: event.kind, refId: event.refId ?? null, title: event.title, signal: event.signal ?? null }
    }

    const safeL0Read = async (key: string, action: string, data: Record<string, unknown> = {}) => {
      if (stepsUsed >= maxSteps) return
      const pol = evaluateActionPolicy(this.rules, action, String(data.unit ?? data.path ?? 'host'), null, this.nowFn())
      if (!pol.allowed) return
      stepsUsed += 1
      try {
        evidence[key] = await this.rpc.read(action, data)
      } catch (err) {
        evidence[key] = { unavailable: true, reason: err instanceof Error ? err.message : String(err) }
      }
    }

    await safeL0Read('overview', 'overview', {})
    if (event.kind === 'incident' && event.signal === 'systemd-failed' && typeof event.detail?.unit === 'string') {
      await safeL0Read('logs', 'logs.tail', { unit: event.detail.unit, lines: 80 })
    } else if (event.kind === 'job_failed') {
      await safeL0Read('vaultStatus', 'vault.status', {})
    } else if (event.kind === 'daily_report' && event.refId) {
      await safeL0Read('report', 'report-detail', { id: event.refId })
    }

    // Check rules enabled, LLM configuration, and daily Beijing calendar-day budget
    const usage = await this.rpc.getDailyBudgetUsage(dayKey)
    const budgetExhausted =
      usage.runs >= this.rules.budget.maxDailyRuns ||
      usage.tokens >= this.rules.budget.maxDailyTokens

    if (!this.rules.enabled || !this.llm.isConfigured() || budgetExhausted) {
      const status: AgentRunStatus = budgetExhausted ? 'budget_exhausted' : 'degraded'
      const fallbackSummary = this.buildPureFallbackSummary(
        event,
        budgetExhausted
          ? `已达当日预算上限（${usage.runs}/${this.rules.budget.maxDailyRuns} 次，${usage.tokens}/${this.rules.budget.maxDailyTokens} tokens），自动退化至纯函数兜底。`
          : '未配置服务端值守 LLM API Key，保持 V2 纯函数确定性兜底运行。'
      )
      return this.finishAndPersist({
        id: runId,
        host: this.host,
        triggerKind: event.kind,
        triggerRef: event.refId ?? null,
        status,
        mode: 'pure_fallback',
        startedAt,
        finishedAt: this.nowFn(),
        stepsUsed,
        tokensUsed: 0,
        summary: fallbackSummary,
        evidence: { fallbackReason: status, event: evidence.event },
        dayKey,
        schemaVersion: 1
      })
    }

    // Invoke LLM with graceful fallback on HTTP 429 / 5xx / timeout / network error
    let llmSummary = ''
    let tokensUsed = 0
    let proposed: OncallProposedAction | null = null
    let mode: AgentRunMode = 'llm'
    let status: AgentRunStatus = 'completed'

    try {
      const reply = await this.llm.complete({
        system: ONCALL_SYSTEM_PROMPT,
        user: `触发事件：${event.kind} / ${event.title}${event.signal ? `（信号：${event.signal}）` : ''}`,
        evidence
      })
      llmSummary = reply.summary
      tokensUsed = reply.tokensUsed
      proposed = reply.proposedAction ?? null
    } catch (err) {
      mode = 'pure_fallback'
      status = 'degraded'
      const errBrief = err instanceof Error ? err.message.slice(0, 120) : 'LLM call failed'
      llmSummary = this.buildPureFallbackSummary(event, `值守模型调用异常（${errBrief}），已无缝退化至纯函数兜底。`)
    }

    // Evaluate proposed action strictly through rules.yaml L0-L3 policy engine + cooldown + 24h circuit breaker
    let actionNote = ''
    let createdProposalId: string | undefined
    if (mode === 'llm' && proposed) {
      const nowAction = this.nowFn()
      const cooldown = await this.rpc.getCooldown(proposed.action, proposed.target)
      const decision = evaluateActionPolicy(this.rules, proposed.action, proposed.target, cooldown, nowAction)

      if (decision.level === 'L3') {
        actionNote = ` [已拦截 L3 禁区动作：${decision.reason}]`
      } else if (decision.level === 'L1' && decision.allowed && stepsUsed < maxSteps) {
        stepsUsed += 1
        const params = buildActionParams(proposed)
        const execRes = await this.rpc.executeL1(proposed.action, params)
        await this.rpc.recordOutcome(proposed.action, proposed.target, execRes.ok, this.nowFn())
        actionNote = execRes.ok
          ? ` [已按 L1 规则自动执行 ${proposed.action} -> ${proposed.target}，任务 ${execRes.jobId ?? 'ok'}]`
          : ` [L1 自动执行 ${proposed.action} -> ${proposed.target} 未恢复：${execRes.error ?? 'failed'}]`
      } else if (decision.level === 'L1' && !decision.allowed) {
        actionNote = ` [L1 冷却期拦截：${decision.reason}]`
      } else if (decision.level === 'L2' || decision.escalatedToL2) {
        const created = await this.rpc.createProposal({
          runId,
          action: proposed.action,
          target: proposed.target,
          params: buildActionParams(proposed),
          title: `建议执行 ${proposed.action}（${proposed.target}）`,
          rationale: `${proposed.rationale}（策略判定：${decision.reason}）`,
          createdAt: nowAction
        })
        createdProposalId = created.id
        actionNote = ` [已生成 L2 待审批提案 ${created.id}，请在 DSH 动态与日报页审批]`
      }
    }

    const finalSummary = `${llmSummary}${actionNote}`.slice(0, 2000)
    const runRecord = await this.finishAndPersist({
      id: runId,
      host: this.host,
      triggerKind: event.kind,
      triggerRef: event.refId ?? null,
      status,
      mode,
      startedAt,
      finishedAt: this.nowFn(),
      stepsUsed,
      tokensUsed,
      summary: finalSummary,
      evidence: {
        event: evidence.event,
        ...(createdProposalId ? { proposalId: createdProposalId } : {}),
        ...(proposed ? { proposedAction: { action: proposed.action, target: proposed.target } } : {})
      },
      dayKey,
      schemaVersion: 1
    })

    // Outbound one-way sanitized webhook notification on incidents, precursors, or new L2 proposals
    if (
      this.notifier &&
      (event.kind === 'incident' || event.kind === 'trend_precursor' || Boolean(createdProposalId))
    ) {
      await this.notifier
        .notify({
          severity: event.kind === 'incident' ? 'bad' : 'warn',
          title: createdProposalId ? `[需 DSH 审批] ${event.title}` : event.title,
          summary: finalSummary,
          ...(createdProposalId ? { proposalId: createdProposalId } : {}),
          host: this.host
        })
        .catch(() => {
          // Notification failure must never crash oncall daemon
        })
    }

    return runRecord
  }

  private buildPureFallbackSummary(event: OncallEvent, reason: string): string {
    return `[纯函数兜底] ${event.title}（${event.kind}）：${reason}`
  }

  private async finishAndPersist(record: AgentRunRecord): Promise<AgentRunRecord> {
    await this.rpc.recordRun(record)
    return record
  }
}

function buildActionParams(proposed: OncallProposedAction): Record<string, unknown> {
  if (proposed.action === 'service.control') {
    return {
      targetType: proposed.targetType ?? 'systemd',
      target: proposed.target,
      operation: proposed.operation ?? 'restart',
      reason: proposed.rationale
    }
  }
  if (proposed.action === 'vault.unlock') {
    return {
      vaultId: proposed.vaultId ?? proposed.target,
      retryAfterUnlock: true
    }
  }
  if (proposed.action === 'snapshot.now') {
    return {
      vaultId: proposed.vaultId ?? proposed.target,
      label: 'oncall-precursor'
    }
  }
  return { target: proposed.target }
}
