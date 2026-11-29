import { setTimeout as delay } from 'node:timers/promises'
import {
  DEFAULT_BROWSE_LIMIT,
  MAX_BROWSE_LIMIT,
  validateJobId,
  validatePointId,
  validateRelativePath,
  validateServerId,
  type BackupAdviseResponse,
  type BrowseResponse,
  type JobStatus,
  type SnapshotListResponse,
  type VaultStatusResponse
} from '../../shared/protocol.js'
import type { PluginRuntimeBridge } from '../runtime-bridge.js'
import {
  jsonToolOutput,
  objectSchema,
  resolveWorkspaceTarget,
  type WorkspaceToolContext
} from './shared.js'

export const BACKUP_TOOL_NAMES = [
  'read_backup_status',
  'list_backup_snapshots',
  'browse_backup_files',
  'advise_backup_coverage',
  'trigger_backup_snapshot',
  'retry_backup_destination',
  'read_backup_job'
] as const

export const BACKUP_INSTRUCTIONS =
  '询问备份状态、历史快照或查看快照目录时，调用 read_backup_status、list_backup_snapshots、browse_backup_files，并按北京时间引用各备份库（本地/远端）的实际成功时间。仅在用户明确要求时才调用 trigger_backup_snapshot 或 retry_backup_destination 提交后台任务，随后用 read_backup_job 跟踪任务状态，只有 job.state 为 done 才能说明已完成。'

export interface BackupToolOptions {
  pollIntervalMs?: number
}

export function registerBackupTools(
  ctx: WorkspaceToolContext,
  getBridge: () => PluginRuntimeBridge,
  options: BackupToolOptions = {}
): void {
  const pollIntervalMs = options.pollIntervalMs ?? 2000

  ctx.tools?.register?.<Record<string, never>>({
    name: 'read_backup_status',
    description:
      '读取当前主机所有已配置备份库（restic 或兼容双云库）的健康态、最近成功时间与应急恢复元数据（不含密钥）。',
    parameters: objectSchema({}),
    output: jsonToolOutput,
    async execute(_args, exec) {
      const bridge = getBridge()
      const { host, serverId } = resolveWorkspaceTarget(exec, bridge)
      const status = await bridge.daemon<VaultStatusResponse>('vault.status', {}, serverId)
      return { host, serverId, ...status }
    }
  })

  ctx.tools?.register?.<{ vaultId?: string; limit?: number; cursor?: string }>({
    name: 'list_backup_snapshots',
    description:
      '按新到旧分页列出当前主机的备份快照点、各端校验状态与变更概览（changeSummary 字段为 null 表示未索引、缺少前序索引基线，或 reason="metadata_incomplete" 缺少文件大小/修改时间无法识别修改，严禁将 null 误读为 0）。',
    parameters: objectSchema({
      vaultId: { type: 'string', description: '可选：按备份库 ID 筛选。' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: '可选：每页条数（默认 20）。' },
      cursor: { type: 'string', description: '可选：翻页游标。' }
    }),
    output: jsonToolOutput,
    async execute({ vaultId, limit, cursor }, exec) {
      const bridge = getBridge()
      const { host, serverId } = resolveWorkspaceTarget(exec, bridge)
      const payload: Record<string, unknown> = {}
      if (vaultId !== undefined) payload.vaultId = validateServerId(vaultId)
      if (limit !== undefined) payload.limit = limit
      if (cursor !== undefined) payload.cursor = cursor
      const result = await bridge.daemon<SnapshotListResponse>('snapshot.list', payload, serverId)
      return { host, serverId, ...result }
    }
  })

  ctx.tools?.register?.<{
    point: string
    path?: string
    query?: string
    cursor?: string
    limit?: number
    onlyChanged?: boolean
    compareToPoint?: string
    vaultId?: string
  }>({
    name: 'browse_backup_files',
    description: '浏览指定快照点中的目录或按关键词搜索文件名。根目录传空字符串。',
    parameters: objectSchema(
      {
        point: { type: 'string', description: '快照点标识（来自 list_backup_snapshots）。' },
        path: { type: 'string', description: '相对路径，根目录传空字符串 ""。' },
        query: { type: 'string', description: '可选：文件名包含的搜索词。' },
        cursor: { type: 'string', description: '可选：分页游标。' },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_BROWSE_LIMIT,
          description: `可选：每页条目数（默认 ${DEFAULT_BROWSE_LIMIT}，最大 ${MAX_BROWSE_LIMIT}）。`
        },
        onlyChanged: { type: 'boolean', description: '可选：仅列出较上一快照有变更的条目。' },
        compareToPoint: { type: 'string', description: '可选：用于变更比较的基线快照点。' },
        vaultId: { type: 'string', description: '可选：指定备份库 ID。' }
      },
      ['point']
    ),
    output: jsonToolOutput,
    async execute(args, exec) {
      const bridge = getBridge()
      const { host, serverId } = resolveWorkspaceTarget(exec, bridge)
      const payload: Record<string, unknown> = {
        point: validatePointId(args.point),
        path: validateRelativePath(args.path ?? '', { allowRoot: true })
      }
      if (args.query !== undefined) payload.query = args.query
      if (args.cursor !== undefined) payload.cursor = args.cursor
      if (args.limit !== undefined) payload.limit = args.limit
      if (args.onlyChanged !== undefined) payload.onlyChanged = args.onlyChanged
      if (args.compareToPoint !== undefined) {
        payload.compareToPoint = validatePointId(args.compareToPoint)
      }
      if (args.vaultId !== undefined) payload.vaultId = validateServerId(args.vaultId)
      const result = await bridge.daemon<BrowseResponse>('browse', payload, serverId)
      return { host, serverId, ...result }
    }
  })

  ctx.tools?.register?.<{ configuredSources?: string[]; recentDays?: number }>({
    name: 'advise_backup_coverage',
    description:
      '只读盘点当前主机 /etc/ 近期变更配置、自定义 systemd 单元、站点目录与挂载卷，对照已配置备份源给出漏备盲区与可排除膨胀目录建议。',
    parameters: objectSchema({
      configuredSources: {
        type: 'array',
        items: { type: 'string' },
        maxItems: 64,
        description: '可选：显式指定当前已纳入备份的源目录列表（省略则使用主机默认监控目录）。'
      },
      recentDays: {
        type: 'integer',
        minimum: 1,
        maximum: 90,
        description: '可选：认定近期变更的天数窗口（默认 14）。'
      }
    }),
    output: jsonToolOutput,
    async execute({ configuredSources, recentDays }, exec) {
      const bridge = getBridge()
      const { host, serverId } = resolveWorkspaceTarget(exec, bridge)
      const payload: Record<string, unknown> = {}
      if (configuredSources !== undefined) payload.configuredSources = configuredSources
      if (recentDays !== undefined) payload.recentDays = recentDays
      const res = await bridge.daemon<BackupAdviseResponse>('backup.advise', payload, serverId)
      return { host, serverId, ...res }
    }
  })

  ctx.tools?.register?.<{ vaultId?: string; label?: string }>({
    name: 'trigger_backup_snapshot',
    description: '按用户明确要求立即提交一次备份快照任务（异步 job），返回 jobId 供后续跟踪。',
    parameters: objectSchema({
      vaultId: { type: 'string', description: '可选：指定要立即快照的备份库 ID。' },
      label: { type: 'string', description: '可选：本次手动快照的简短标签。' }
    }),
    output: jsonToolOutput,
    async execute({ vaultId, label }, exec) {
      const bridge = getBridge()
      const { host, serverId } = resolveWorkspaceTarget(exec, bridge)
      const payload: Record<string, unknown> = {}
      if (vaultId !== undefined) payload.vaultId = validateServerId(vaultId)
      if (label !== undefined) payload.label = label.trim().slice(0, 64)
      const job = await bridge.daemon<JobStatus>('snapshot.now', payload, serverId)
      return {
        host,
        serverId,
        status: 'submitted',
        jobId: job.jobId,
        job
      }
    }
  })

  ctx.tools?.register?.<{ vaultId: string }>({
    name: 'retry_backup_destination',
    description: '按用户明确要求重试指定远端备份目标（vaultId），返回后台任务回执。',
    parameters: objectSchema(
      {
        vaultId: {
          type: 'string',
          description: '目标备份库 ID（从 read_backup_status 的 vaults 列表获取）。'
        }
      },
      ['vaultId']
    ),
    output: jsonToolOutput,
    async execute({ vaultId }, exec) {
      const bridge = getBridge()
      const { host, serverId } = resolveWorkspaceTarget(exec, bridge)
      const validVaultId = validateServerId(vaultId)
      const job = await bridge.daemon<JobStatus>('vault.retry', { vaultId: validVaultId }, serverId)
      return {
        host,
        serverId,
        vaultId: validVaultId,
        status: 'submitted',
        jobId: job.jobId,
        job
      }
    }
  })

  ctx.tools?.register?.<{ jobId: string; waitSeconds?: number }>({
    name: 'read_backup_job',
    description: '查询或短轮询后台备份/重试任务状态，返回当前阶段、进度、回执或错误原因。',
    parameters: objectSchema(
      {
        jobId: { type: 'string', description: '提交任务时返回的 jobId。' },
        waitSeconds: {
          type: 'integer',
          minimum: 0,
          maximum: 30,
          description: '可选：最多等待轮询的秒数（0–30，默认 0 立即返回）。'
        }
      },
      ['jobId']
    ),
    output: jsonToolOutput,
    async execute({ jobId, waitSeconds = 0 }, exec) {
      const bridge = getBridge()
      const { host, serverId } = resolveWorkspaceTarget(exec, bridge)
      const validJobId = validateJobId(jobId)
      if (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 30) {
        throw new Error('waitSeconds 必须为 0 至 30 之间的整数')
      }

      const deadline = Date.now() + waitSeconds * 1000
      for (;;) {
        exec?.signal?.throwIfAborted()
        const job = await bridge.daemon<JobStatus>('job.status', { jobId: validJobId }, serverId)
        if (job.state === 'done' || job.state === 'failed') {
          return { host, serverId, ...job }
        }
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          return { host, serverId, ...job }
        }
        await delay(Math.min(pollIntervalMs, remaining), undefined, { signal: exec?.signal })
      }
    }
  })
}
