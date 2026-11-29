import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  validateJobId,
  validatePointId,
  validateRelativePath,
  validateServerId,
  type DiffResponse,
  type JobStatus,
  type RestorePreviewResponse
} from '../../shared/protocol.js'
import type { PluginRuntimeBridge } from '../runtime-bridge.js'
import {
  askUserConfirmation,
  formatBeijingTimestamp,
  jsonToolOutput,
  objectSchema,
  parseBeijingTimeRange,
  resolveWorkspaceTarget,
  sanitizeDisplayPath,
  type WorkspaceToolContext
} from './shared.js'

export const RECOVERY_TOOL_NAMES = [
  'find_missing_workspace_items',
  'recover_workspace_items',
  'read_workspace_recovery'
] as const

export const RECOVERY_INSTRUCTIONS =
  '用户怀疑误删文件时，先调用 find_missing_workspace_items 按北京时间区间比较快照差异，将候选路径与快照时间点清晰列给用户核对。仅在用户确认需要恢复的项目后调用 recover_workspace_items：该工具会先预览隔离目标目录，再弹出真人确认卡并声明绝不覆盖原文件，只有在用户明确点击确认后才会提交恢复任务。恢复状态为 queued/running 时调用 read_workspace_recovery 跟进，只有 state 为 done 才能告知恢复完成。'

export interface RecoveryToolOptions {
  pollAttempts?: number
  pollDelayMs?: number
}

export function formatPreviewWarnings(warnings: string[]): string {
  const cleaned = warnings
    .map((w) => w.trim().replace(/[。；;.]+$/u, ''))
    .filter((w) => w.length > 0)
  return cleaned.length > 0 ? `${cleaned.join('；')}。` : ''
}

function formatBytesBrief(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return '未知'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes
  let idx = 0
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024
    idx += 1
  }
  return `${value.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`
}

export function registerRecoveryTools(
  ctx: WorkspaceToolContext,
  getBridge: () => PluginRuntimeBridge,
  options: RecoveryToolOptions = {}
): void {
  const pollAttempts = options.pollAttempts ?? 3
  const pollDelayMs = options.pollDelayMs ?? 1000

  ctx.tools?.register?.<{
    day?: string
    fromTime?: string
    untilTime?: string
    endDay?: string
    fromPoint?: string
    toPoint?: string
    directory?: string
    keyword?: string
    limit?: number
    cursor?: string
  }>({
    name: 'find_missing_workspace_items',
    description:
      '按北京时间区间或指定相邻快照点，查找当前主机工作区中消失/删除的文件路径及可恢复版本。',
    parameters: objectSchema({
      day: { type: 'string', description: '北京时间日期 YYYY-MM-DD，或 今天、昨天、前天。' },
      fromTime: { type: 'string', description: '可选：开始时间 HH:mm（默认 00:00）。' },
      untilTime: { type: 'string', description: '可选：结束时间 HH:mm（全天可传 24:00）。' },
      endDay: { type: 'string', description: '可选：跨天时的结束日期，默认与 day 相同。' },
      fromPoint: { type: 'string', description: '可选：直接指定起始快照点。' },
      toPoint: { type: 'string', description: '可选：直接指定结束快照点。' },
      directory: { type: 'string', description: '可选：工作区内相对目录前缀。' },
      keyword: { type: 'string', description: '可选：路径包含的关键词。' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: '可选：每页条数。' },
      cursor: { type: 'string', description: '可选：翻页游标。' }
    }),
    output: jsonToolOutput,
    async execute(args, exec) {
      const bridge = getBridge()
      const { host, serverId } = resolveWorkspaceTarget(exec, bridge)

      const payload: Record<string, unknown> = {
        timezone: 'Asia/Shanghai',
        kinds: ['deleted']
      }
      let windowSummary: { startLabel: string; endLabel: string; fromTs: number; toTs: number } | undefined

      if (args.fromPoint !== undefined) payload.fromPoint = validatePointId(args.fromPoint)
      if (args.toPoint !== undefined) payload.toPoint = validatePointId(args.toPoint)

      if (args.day !== undefined) {
        const range = parseBeijingTimeRange({
          day: args.day,
          fromTime: args.fromTime,
          untilTime: args.untilTime,
          endDay: args.endDay
        })
        payload.fromTs = range.fromTs
        payload.toTs = range.toTs
        windowSummary = range
      } else if (args.fromPoint === undefined && args.toPoint === undefined) {
        throw new Error('请提供北京时间日期 day，或提供 fromPoint / toPoint 快照点')
      }

      if (args.directory !== undefined) {
        payload.pathPrefix = validateRelativePath(args.directory, { allowRoot: true })
      }
      if (args.keyword !== undefined) payload.query = args.keyword
      if (args.limit !== undefined) payload.limit = args.limit
      if (args.cursor !== undefined) payload.cursor = args.cursor

      const diff = await bridge.daemon<DiffResponse>('diff', payload, serverId)
      return {
        host,
        serverId,
        timezone: 'Asia/Shanghai',
        ...(windowSummary ? { queryWindow: windowSummary } : {}),
        fromTimeBeijing: formatBeijingTimestamp(diff.fromTs),
        toTimeBeijing: formatBeijingTimestamp(diff.toTs),
        ...diff
      }
    }
  })

  ctx.tools?.register?.<{
    point: string
    paths: string[]
    vaultId?: string
  }>({
    name: 'recover_workspace_items',
    description:
      '预览恢复清单与隔离目标目录，经真人确认卡片确认后提交恢复任务（绝不覆盖原工作区文件）。',
    parameters: objectSchema(
      {
        point: { type: 'string', description: '要恢复的快照点标识。' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 200,
          description: '用户确认要恢复的精确相对路径列表。'
        },
        vaultId: {
          type: 'string',
          description: '可选：指定来源备份库 ID（默认由服务端优先选择可用本地副本）。'
        }
      },
      ['point', 'paths']
    ),
    output: jsonToolOutput,
    async execute({ point, paths, vaultId }, exec) {
      const bridge = getBridge()
      const { host, serverId } = resolveWorkspaceTarget(exec, bridge)

      const validPoint = validatePointId(point)
      if (!Array.isArray(paths) || paths.length === 0 || paths.length > 200) {
        throw new Error('恢复路径必须为 1 至 200 条相对路径')
      }
      const uniqueSortedPaths = [
        ...new Set(paths.map((item) => validateRelativePath(item, { allowRoot: false })))
      ].sort()
      const validVaultId = vaultId !== undefined ? validateServerId(vaultId) : undefined

      // Step 1: Preview restore target & obtain one-time confirmToken
      const previewPayload: Record<string, unknown> = {
        point: validPoint,
        paths: uniqueSortedPaths,
        ...(validVaultId ? { vaultId: validVaultId } : {})
      }
      const preview = await bridge.daemon<RestorePreviewResponse>(
        'restore.preview',
        previewPayload,
        serverId
      )

      if (!preview.spaceCheckPassed) {
        return {
          status: 'space_check_failed',
          host,
          serverId,
          preview
        }
      }

      // Step 2: Ask real human for explicit confirmation via DSH userQuestions
      const confirmId =
        'restore_' +
        createHash('sha256')
          .update(JSON.stringify([serverId, preview.point, preview.paths, preview.vaultId]))
          .digest('hex')
          .slice(0, 24)

      const displayLines = preview.paths.slice(0, 20).map((p) => `• ${sanitizeDisplayPath(p)}`)
      if (preview.paths.length > 20) {
        displayLines.push(`… 共 ${preview.paths.length} 个项目`)
      }

      const questionParts = [
        `从主机 ${host} 的快照 ${preview.point}（来源：${preview.sourceLabel}）恢复以下项目？`,
        ...displayLines,
        `隔离目标目录：${preview.directory}`,
        `预计大小：${formatBytesBrief(preview.estimatedBytes)}（可用空间：${formatBytesBrief(preview.availableSpaceBytes)}）`,
        '安全承诺：原工作区中的任何文件都不会被覆盖，恢复内容仅写入上述独立隔离目录。'
      ]
      const formattedWarnings = formatPreviewWarnings(preview.warnings)
      if (formattedWarnings) {
        questionParts.push(`提示：${formattedWarnings}`)
      }

      const { approved, feedback } = await askUserConfirmation(ctx, exec, {
        id: confirmId,
        header: '确认恢复到隔离目录',
        question: questionParts.join('\n'),
        acceptLabel: '确认恢复',
        acceptDescription: '按上述清单恢复到独立隔离目录（不覆盖原文件）',
        rejectLabel: '暂不恢复',
        rejectDescription: '取消本次恢复，继续讨论或调整清单',
        acceptedCustomTexts: ['确认恢复', '同意恢复']
      })

      if (!approved) {
        return {
          status: 'not_submitted',
          host,
          serverId,
          feedback,
          preview: {
            point: preview.point,
            vaultId: preview.vaultId,
            paths: preview.paths,
            directory: preview.directory
          }
        }
      }

      // Step 3: Submit restore job with confirmToken
      let submitted: JobStatus
      try {
        submitted = await bridge.daemon<JobStatus>(
          'restore',
          {
            confirmToken: preview.confirmToken,
            point: preview.point,
            paths: preview.paths,
            vaultId: preview.vaultId
          },
          serverId
        )
      } catch {
        return {
          status: 'submission_unknown',
          host,
          serverId,
          next: '提交恢复请求时通信异常，请调用 read_workspace_recovery 或查看恢复任务列表核实。'
        }
      }

      // Step 4: Short poll for fast restores; return durable jobId receipt otherwise.
      let latest = submitted
      for (let attempt = 0; attempt < pollAttempts; attempt++) {
        if (latest.state === 'done' || latest.state === 'failed') {
          break
        }
        if (attempt > 0) {
          try {
            await delay(pollDelayMs, undefined, { signal: exec?.signal })
          } catch {
            break
          }
        }
        try {
          latest = await bridge.daemon<JobStatus>(
            'job.status',
            { jobId: submitted.jobId },
            serverId
          )
        } catch {
          return {
            status: 'submitted',
            host,
            serverId,
            jobId: submitted.jobId,
            directory: preview.directory,
            next: '任务已提交，请稍后使用 read_workspace_recovery 查询最新进度。'
          }
        }
      }

      const actualDirectory =
        typeof latest.result?.directory === 'string' && latest.result.directory
          ? latest.result.directory
          : preview.directory

      return {
        status: latest.state,
        host,
        serverId,
        jobId: latest.jobId,
        directory: actualDirectory,
        job: latest
      }
    }
  })

  ctx.tools?.register?.<{ jobId: string }>({
    name: 'read_workspace_recovery',
    description: '查询已提交恢复任务的最新回执与隔离目录路径。',
    parameters: objectSchema(
      {
        jobId: { type: 'string', description: '恢复提交返回的 jobId。' }
      },
      ['jobId']
    ),
    output: jsonToolOutput,
    async execute({ jobId }, exec) {
      const bridge = getBridge()
      const { host, serverId } = resolveWorkspaceTarget(exec, bridge)
      const validJobId = validateJobId(jobId)
      const job = await bridge.daemon<JobStatus>('job.status', { jobId: validJobId }, serverId)
      return { host, serverId, ...job }
    }
  })
}
