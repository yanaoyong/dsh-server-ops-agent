import {
  validateJobId,
  type AgentObservationsResponse,
  type AgentRecordResponse,
  type HistoryRange,
  type JobStatus,
  type ResourceHistoryResponse
} from '../../shared/protocol.js'
import type { PluginRuntimeBridge } from '../runtime-bridge.js'
import {
  jsonToolOutput,
  objectSchema,
  resolveWorkspaceTarget,
  type WorkspaceToolContext
} from './shared.js'

export const OBSERVE_TOOL_NAMES = ['read_host_observations'] as const

export const OBSERVE_INSTRUCTIONS =
  '查询主机运行状态、磁盘挂载点或历史趋势时调用 read_host_observations：不传参数读取当前主机的最新快照、动态挂载点、能力列表与活跃事件；用户给出事件/日报/任务编号时传入 recordId；分析指定资源（如 cpu、memory、security 或从总览动态获取的 mount:<挂载点>）走势时传入 resource 与 hours。区分当前采样、历史记录与未知，绝不猜测原因。'

function hoursToHistoryRange(hours: number | undefined): HistoryRange {
  if (hours === undefined) return '24h'
  if (!Number.isFinite(hours) || hours <= 0 || hours > 168) {
    throw new Error('hours 参数必须为 1 至 168 之间的数字')
  }
  if (hours <= 1) return '1h'
  if (hours <= 6) return '6h'
  if (hours <= 24) return '24h'
  return '7d'
}

interface ObserveArgs {
  recordId?: string
  resource?: string
  hours?: number
  includeTopDirs?: boolean
}

export function registerObserveTools(
  ctx: WorkspaceToolContext,
  getBridge: () => PluginRuntimeBridge
): void {
  ctx.tools?.register?.<ObserveArgs>({
    name: 'read_host_observations',
    description:
      '读取当前运维工作区主机的观测快照、指定编号的事件/日报/任务证据，或动态挂载点与资源的历史趋势曲线。',
    parameters: objectSchema({
      recordId: {
        type: 'string',
        description: '可选：事件、每日早报或后台任务的完整编号。'
      },
      resource: {
        type: 'string',
        description:
          '可选：要查询历史趋势的资源标识（如 cpu、memory、security 或动态挂载点 mount:/、mount:/data 等）。'
      },
      hours: {
        type: 'number',
        minimum: 1,
        maximum: 168,
        description: '可选：配合 resource 使用的回看小时数（1–168，默认 24）。'
      },
      includeTopDirs: {
        type: 'boolean',
        description: '可选：查询磁盘挂载点趋势时是否附带 Top 占用目录。'
      }
    }),
    output: jsonToolOutput,
    async execute({ recordId, resource, hours, includeTopDirs }, exec) {
      const bridge = getBridge()
      const { host, serverId } = resolveWorkspaceTarget(exec, bridge)

      if (recordId !== undefined) {
        const trimmed = recordId.trim()
        if (!trimmed) throw new Error('recordId 不能为空')
        const record = await bridge.daemon<AgentRecordResponse>(
          'agent-record',
          { host, id: trimmed },
          serverId
        )
        if (!record.found && trimmed.startsWith('job')) {
          try {
            const jobId = validateJobId(trimmed)
            const job = await bridge.daemon<JobStatus>('job.status', { jobId }, serverId)
            return {
              host,
              serverId,
              found: true,
              recordId: jobId,
              kind: 'job',
              job
            }
          } catch {
            // Fall through to returning the original not-found agent-record payload.
          }
        }
        return { host, serverId, ...record }
      }

      if (resource !== undefined) {
        const trimmedResource = resource.trim()
        if (!trimmedResource || /[\x00-\x1f\x7f]/.test(trimmedResource)) {
          throw new Error('resource 参数无效')
        }
        const range = hoursToHistoryRange(hours)
        const history = await bridge.daemon<ResourceHistoryResponse>(
          'resource-history',
          {
            resource: trimmedResource,
            range,
            ...(includeTopDirs !== undefined ? { includeTopDirs } : {})
          },
          serverId
        )
        return { host, serverId, ...history }
      }

      const observations = await bridge.daemon<AgentObservationsResponse>(
        'agent-observations',
        { host },
        serverId
      )
      const availableMounts =
        observations?.overview?.metrics?.mounts?.map((m) => m.mount) ?? []
      const capabilities = observations?.overview?.capabilities ?? []
      return {
        ...observations,
        availableMounts,
        capabilities
      }
    }
  })
}
