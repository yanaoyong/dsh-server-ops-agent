import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  validateAbsPath,
  validateJobId,
  validatePointId,
  validateProbeUrl,
  validateRelativePath,
  validateServerId,
  validateUnitName,
  validateVerifyType,
  type ChangeKind,
  type DiffResponse,
  type JobStatus,
  type RestoreApplyPreviewResponse,
  type RestoreDiffResponse,
  type RestorePreviewResponse,
  type RestoreVerifyType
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
  'read_workspace_recovery',
  'verify_and_diff_restore',
  'apply_restored_file'
] as const

export const RECOVERY_INSTRUCTIONS =
  '排查误删或配置变更时，调用 find_missing_workspace_items 按北京时间区间或快照点比较差异（支持 kinds: added/modified/deleted；若 metadataComplete=false 则 modified 诚实为 null）。需要恢复文件时，先调用 recover_workspace_items 经真人确认卡恢复到隔离目录（不覆盖原文件），随后可调用 verify_and_diff_restore 在隔离区做语法/SHA-256 校验并与线上文件输出脱敏 Exact Diff；仅在校验通过且用户明确要求覆盖回填线上时，调用 apply_restored_file 经四重锁确认卡执行原子替换（覆盖前原件自动备份至 rollback-orig/，探针验收失败自动秒级回滚）。'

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
    kinds?: ChangeKind[]
    limit?: number
    cursor?: string
  }>({
    name: 'find_missing_workspace_items',
    description:
      '按北京时间区间或指定相邻快照点，比较当前主机工作区中新增、修改或删除的文件路径（默认仅查 deleted；metadataComplete=false 时 modified 为 null）。',
    parameters: objectSchema({
      day: { type: 'string', description: '北京时间日期 YYYY-MM-DD，或 今天、昨天、前天。' },
      fromTime: { type: 'string', description: '可选：开始时间 HH:mm（默认 00:00）。' },
      untilTime: { type: 'string', description: '可选：结束时间 HH:mm（全天可传 24:00）。' },
      endDay: { type: 'string', description: '可选：跨天时的结束日期，默认与 day 相同。' },
      fromPoint: { type: 'string', description: '可选：直接指定起始快照点。' },
      toPoint: { type: 'string', description: '可选：直接指定结束快照点。' },
      directory: { type: 'string', description: '可选：工作区内相对目录前缀。' },
      keyword: { type: 'string', description: '可选：路径包含的关键词。' },
      kinds: {
        type: 'array',
        items: { type: 'string', enum: ['added', 'modified', 'deleted'] },
        description: '可选：要筛选的变化类型列表（默认 ["deleted"]，支持 added/modified/deleted）。'
      },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: '可选：每页条数。' },
      cursor: { type: 'string', description: '可选：翻页游标。' }
    }),
    output: jsonToolOutput,
    async execute(args, exec) {
      const bridge = getBridge()
      const { host, serverId } = resolveWorkspaceTarget(exec, bridge)

      const validKinds: ChangeKind[] =
        Array.isArray(args.kinds) && args.kinds.length > 0
          ? args.kinds.filter((k): k is ChangeKind => k === 'added' || k === 'modified' || k === 'deleted')
          : ['deleted']
      const payload: Record<string, unknown> = {
        timezone: 'Asia/Shanghai',
        kinds: validKinds.length > 0 ? validKinds : ['deleted']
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

  ctx.tools?.register?.<{
    restoreJobId: string
    relPath: string
    targetPath: string
    verifyType?: RestoreVerifyType
    runVerify?: boolean
  }>({
    name: 'verify_and_diff_restore',
    description:
      '时间机器锁 1：在隔离目录对已恢复文件计算脱敏 Exact Diff（对比目标线上路径），并可选提交隔离区语法/SHA-256 体检校验。',
    parameters: objectSchema(
      {
        restoreJobId: { type: 'string', description: '已完成隔离恢复的 jobId。' },
        relPath: { type: 'string', description: '隔离目录 files/ 下的相对文件路径。' },
        targetPath: { type: 'string', description: '拟对比的线上目标绝对路径。' },
        verifyType: {
          type: 'string',
          enum: ['auto', 'json', 'yaml', 'nginx', 'caddy', 'sha256', 'text'],
          description: '可选：隔离区校验类型（默认 auto）。'
        },
        runVerify: { type: 'boolean', description: '可选：是否同时触发 root 侧语法/SHA-256 校验（默认 false）。' }
      },
      ['restoreJobId', 'relPath', 'targetPath']
    ),
    output: jsonToolOutput,
    async execute({ restoreJobId, relPath, targetPath, verifyType, runVerify }, exec) {
      const bridge = getBridge()
      const { host, serverId } = resolveWorkspaceTarget(exec, bridge)
      const validJobId = validateJobId(restoreJobId)
      const validRel = validateRelativePath(relPath, { allowRoot: false })
      const validTarget = validateAbsPath(targetPath, 'targetPath')
      const validVerifyType = verifyType !== undefined ? validateVerifyType(verifyType) : undefined

      const diff = await bridge.daemon<RestoreDiffResponse>(
        'restore.diff',
        { jobId: validJobId, relPath: validRel, targetPath: validTarget },
        serverId
      )

      let verifyJob: JobStatus | undefined
      if (runVerify) {
        verifyJob = await bridge.daemon<JobStatus>(
          'restore.verify',
          {
            restoreJobId: validJobId,
            relPath: validRel,
            ...(validVerifyType ? { verifyType: validVerifyType } : {})
          },
          serverId
        )
        for (let attempt = 0; attempt < pollAttempts; attempt++) {
          if (verifyJob.state === 'done' || verifyJob.state === 'failed') break
          if (attempt > 0) {
            try {
              await delay(pollDelayMs, undefined, { signal: exec?.signal })
            } catch {
              break
            }
          }
          verifyJob = await bridge.daemon<JobStatus>('job.status', { jobId: verifyJob.jobId }, serverId)
        }
      }

      return {
        host,
        serverId,
        diff,
        ...(verifyJob ? { verifyJob } : {})
      }
    }
  })

  ctx.tools?.register?.<{
    restoreJobId: string
    relPath: string
    targetPath: string
    verifyType?: RestoreVerifyType
    reloadUnit?: string
    probeUrl?: string
  }>({
    name: 'apply_restored_file',
    description:
      '时间机器四重锁原子回填：先预览脱敏 Exact Diff 与原件备份路径，经真人强确认卡签发 confirmToken 后原子替换线上文件，若重载或探针失败自动秒级回滚。',
    parameters: objectSchema(
      {
        restoreJobId: { type: 'string', description: '已完成隔离恢复的 jobId。' },
        relPath: { type: 'string', description: '隔离目录 files/ 下的相对文件路径。' },
        targetPath: { type: 'string', description: '目标线上文件绝对路径。' },
        verifyType: {
          type: 'string',
          enum: ['auto', 'json', 'yaml', 'nginx', 'caddy', 'sha256', 'text'],
          description: '可选：覆盖前校验类型（默认 auto）。'
        },
        reloadUnit: { type: 'string', description: '可选：替换后需要重载的 systemd 服务单元名。' },
        probeUrl: { type: 'string', description: '可选：替换/重载后用于自动验收的 HTTP 健康检查 URL（失败自动秒级回滚）。' }
      },
      ['restoreJobId', 'relPath', 'targetPath']
    ),
    output: jsonToolOutput,
    async execute({ restoreJobId, relPath, targetPath, verifyType, reloadUnit, probeUrl }, exec) {
      const bridge = getBridge()
      const { host, serverId } = resolveWorkspaceTarget(exec, bridge)
      const validJobId = validateJobId(restoreJobId)
      const validRel = validateRelativePath(relPath, { allowRoot: false })
      const validTarget = validateAbsPath(targetPath, 'targetPath')
      const validVerifyType = verifyType !== undefined ? validateVerifyType(verifyType) : undefined
      const validReloadUnit = reloadUnit !== undefined ? validateUnitName(reloadUnit) : undefined
      const validProbeUrl = probeUrl !== undefined ? validateProbeUrl(probeUrl) : undefined

      // Lock 3 Step 1: Obtain exact diff preview & one-time bound confirmToken
      const preview = await bridge.daemon<RestoreApplyPreviewResponse>(
        'restore.apply.preview',
        {
          restoreJobId: validJobId,
          relPath: validRel,
          targetPath: validTarget,
          ...(validVerifyType ? { verifyType: validVerifyType } : {}),
          ...(validReloadUnit ? { reloadUnit: validReloadUnit } : {}),
          ...(validProbeUrl ? { probeUrl: validProbeUrl } : {})
        },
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

      const confirmId =
        'apply_' +
        createHash('sha256')
          .update(JSON.stringify([serverId, preview.restoreJobId, preview.relPath, preview.targetPath, preview.restoredSha256]))
          .digest('hex')
          .slice(0, 24)

      const diffPreviewText = (preview.unifiedDiff ?? '')
        .split('\n')
        .slice(0, 25)
        .join('\n')

      const questionParts = [
        `确认将主机 ${host} 隔离区文件 ${sanitizeDisplayPath(preview.relPath)} 原子回填至线上路径 ${sanitizeDisplayPath(preview.targetPath)}？`,
        `校验方式：${preview.verifyType} · SHA-256：${preview.restoredSha256.slice(0, 16)}…`,
        `差异统计：+${preview.addedLines ?? 0} / -${preview.removedLines ?? 0}${preview.truncated ? `（已截断，省略 ${preview.omittedLines} 行）` : ''}`,
        `覆盖前原件留底路径：${preview.rollbackBackupPath}`,
        ...(preview.reloadUnit ? [`关联重载服务：${preview.reloadUnit}`] : []),
        ...(preview.probeUrl ? [`验收探针：${preview.probeUrl}（失败自动秒级回滚）`] : []),
        ...(diffPreviewText ? ['脱敏 Diff 摘要：', diffPreviewText] : [])
      ]

      const { approved, feedback } = await askUserConfirmation(ctx, exec, {
        id: confirmId,
        header: '四重锁原子回填确认',
        question: questionParts.join('\n'),
        acceptLabel: '确认原子回填',
        acceptDescription: '备份原件至 rollback-orig/ 后原子替换（探针失败自动回滚）',
        rejectLabel: '取消回填',
        rejectDescription: '不修改线上文件，保留隔离区副本',
        acceptedCustomTexts: ['确认原子回填', '确认回填']
      })

      if (!approved) {
        return {
          status: 'not_submitted',
          host,
          serverId,
          feedback,
          preview: {
            restoreJobId: preview.restoreJobId,
            relPath: preview.relPath,
            targetPath: preview.targetPath,
            rollbackBackupPath: preview.rollbackBackupPath
          }
        }
      }

      const submitted = await bridge.daemon<JobStatus>(
        'restore.apply',
        {
          confirmToken: preview.confirmToken,
          restoreJobId: preview.restoreJobId,
          relPath: preview.relPath,
          targetPath: preview.targetPath,
          expectedSha256: preview.restoredSha256,
          verifyType: preview.verifyType,
          ...(preview.reloadUnit ? { reloadUnit: preview.reloadUnit } : {}),
          ...(preview.probeUrl ? { probeUrl: preview.probeUrl } : {})
        },
        serverId
      )

      let latest = submitted
      for (let attempt = 0; attempt < pollAttempts; attempt++) {
        if (latest.state === 'done' || latest.state === 'failed') break
        if (attempt > 0) {
          try {
            await delay(pollDelayMs, undefined, { signal: exec?.signal })
          } catch {
            break
          }
        }
        latest = await bridge.daemon<JobStatus>('job.status', { jobId: submitted.jobId }, serverId)
      }

      return {
        status: latest.state,
        host,
        serverId,
        jobId: latest.jobId,
        applied: Boolean(latest.result?.applied),
        rolledBack: Boolean(latest.result?.rolledBack),
        rollbackPath:
          typeof latest.result?.rollbackPath === 'string'
            ? latest.result.rollbackPath
            : preview.rollbackBackupPath,
        job: latest
      }
    }
  })
}
