import { createHash } from 'node:crypto'
import type {
  AgentDecideResponse,
  AgentProposalsResponse,
  AgentRunsResponse,
  OncallConfigStatusResponse
} from '../../shared/protocol.js'
import type { PluginRuntimeBridge } from '../runtime-bridge.js'
import {
  askUserConfirmation,
  jsonToolOutput,
  objectSchema,
  resolveWorkspaceTarget,
  type WorkspaceToolContext
} from './shared.js'

export const ONCALL_TOOL_NAMES = ['read_oncall_status', 'decide_oncall_proposal'] as const

export const ONCALL_INSTRUCTIONS =
  '查询服务器 24h 值守 AI 轨迹、每日预算、规则配置或待审批 L2 提案时，调用 read_oncall_status。需要批准或驳回 L2 待审批提案时，必须调用 decide_oncall_proposal 并通过真人确认卡由用户亲自点击批准/驳回。'

export function registerOncallTools(
  ctx: WorkspaceToolContext,
  getBridge: () => PluginRuntimeBridge
): void {
  ctx.tools?.register?.<{ limit?: number; includeConfig?: boolean }>({
    name: 'read_oncall_status',
    description:
      '只读查看当前主机 24h 服务端值守 AI 的运行轨迹（agent_runs）、L2 待审批提案队列（agent_proposals）、当日预算占用与 rules.yaml 规则姿态（绝不包含 API Key）。',
    parameters: objectSchema({
      limit: { type: 'integer', minimum: 1, maximum: 50, description: '可选：返回的轨迹与提案条数（默认 15）。' },
      includeConfig: { type: 'boolean', description: '可选：是否附带 rules.yaml 规则与 llm.d 配置状态（默认 true）。' }
    }),
    output: jsonToolOutput,
    async execute({ limit = 15, includeConfig = true }, exec) {
      const bridge = getBridge()
      const { host, serverId } = resolveWorkspaceTarget(exec, bridge)
      const [runsRes, proposalsRes, configRes] = await Promise.all([
        bridge.daemon<AgentRunsResponse>('agent.runs', { limit }, serverId),
        bridge.daemon<AgentProposalsResponse>('agent.proposals', { status: 'all', limit }, serverId),
        includeConfig
          ? bridge.daemon<OncallConfigStatusResponse>('oncall.config.status', {}, serverId).catch(() => null)
          : Promise.resolve(null)
      ])
      return {
        host,
        serverId,
        runs: runsRes.runs,
        budget: runsRes.budget,
        pendingProposals: proposalsRes.pendingCount,
        proposals: proposalsRes.proposals,
        ...(configRes ? { config: configRes } : {})
      }
    }
  })

  ctx.tools?.register?.<{
    proposalId: string
    decision: 'approve' | 'reject'
    note?: string
  }>({
    name: 'decide_oncall_proposal',
    description:
      '经真人确认卡核实后，批准或驳回服务端 24h 值守 AI 提交的 L2 待审批提案（批准将触发对应的白名单后台任务）。',
    parameters: objectSchema(
      {
        proposalId: { type: 'string', description: 'L2 待审批提案 ID（来自 read_oncall_status）。' },
        decision: {
          type: 'string',
          enum: ['approve', 'reject'],
          description: '审批决定：approve（批准并执行）或 reject（驳回）。'
        },
        note: { type: 'string', description: '可选：审批备注说明（写入不可篡改审计日志）。' }
      },
      ['proposalId', 'decision']
    ),
    output: jsonToolOutput,
    async execute({ proposalId, decision, note }, exec) {
      const bridge = getBridge()
      const { host, serverId } = resolveWorkspaceTarget(exec, bridge)
      const trimmedId = proposalId.trim()
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{3,63}$/.test(trimmedId)) {
        throw new Error('proposalId 格式无效')
      }

      const confirmId =
        'l2_' +
        createHash('sha256')
          .update(JSON.stringify([serverId, trimmedId, decision]))
          .digest('hex')
          .slice(0, 24)

      const isApprove = decision === 'approve'
      const { approved, feedback } = await askUserConfirmation(ctx, exec, {
        id: confirmId,
        header: isApprove ? '确认批准 L2 运维提案' : '确认驳回 L2 运维提案',
        question: [
          `主机：${host}`,
          `提案编号：${trimmedId}`,
          `审批动作：${isApprove ? '批准并提交 root 白名单执行器执行' : '驳回该提案（不执行任何变更）'}`,
          ...(note ? [`备注：${note.trim().slice(0, 200)}`] : [])
        ].join('\n'),
        acceptLabel: isApprove ? '确认批准' : '确认驳回',
        acceptDescription: isApprove ? '批准该 L2 提案并写入审计记录' : '驳回该 L2 提案并写入审计记录',
        rejectLabel: '取消操作',
        rejectDescription: '暂不审批，保持提案待处理状态',
        acceptedCustomTexts: [isApprove ? '确认批准' : '确认驳回']
      })

      if (!approved) {
        return {
          status: 'not_submitted',
          host,
          serverId,
          proposalId: trimmedId,
          decision,
          feedback
        }
      }

      const res = await bridge.daemon<AgentDecideResponse>(
        'agent.decide',
        {
          proposalId: trimmedId,
          decision,
          ...(note ? { note: note.trim().slice(0, 300) } : {})
        },
        serverId
      )
      return {
        status: 'done',
        host,
        serverId,
        ...res
      }
    }
  })
}
