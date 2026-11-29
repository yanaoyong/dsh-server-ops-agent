import { createHash } from 'node:crypto'
import {
  validateAbsPath,
  validateContainerName,
  validateUnitName,
  type ConfigReadResponse,
  type JobStatus,
  type LogsTailResponse,
  type RuntimeInspectResponse,
  type ServiceControlOperation,
  type ServiceControlTargetType
} from '../../shared/protocol.js'
import type { PluginRuntimeBridge } from '../runtime-bridge.js'
import {
  askUserConfirmation,
  jsonToolOutput,
  objectSchema,
  resolveWorkspaceTarget,
  type WorkspaceToolContext
} from './shared.js'

export const INSPECT_TOOL_NAMES = [
  'inspect_service_logs',
  'inspect_runtime_state',
  'read_sanitized_config',
  'control_allowlisted_service'
] as const

export const INSPECT_INSTRUCTIONS =
  '排障定位服务异常时，可调用 inspect_service_logs 查看白名单服务/文件脱敏日志（≤300 行 / 32 KiB，注意检查 truncated 与 omittedLines），调用 inspect_runtime_state 查看 Top 进程、监听端口与 systemd 单元状态，调用 read_sanitized_config 读取白名单脱敏配置（≤64 KiB）。严禁猜测被截断或权限受限（unavailable=true）的内容。重启或重载服务前必须调用 control_allowlisted_service 并经真人确认卡批准（L3 关键系统服务如 sshd/防火墙/本守护进程严禁操作）。'

export function registerInspectTools(
  ctx: WorkspaceToolContext,
  getBridge: () => PluginRuntimeBridge
): void {
  ctx.tools?.register?.<{
    unit?: string
    container?: string
    logPath?: string
    lines?: number
    sinceSec?: number
    keyword?: string
  }>({
    name: 'inspect_service_logs',
    description:
      '读取白名单 systemd 服务、容器或日志文件的脱敏尾部日志（Linux 端自动脱敏并强制 ≤300 行 / 32 KiB，返回 truncated 与 omittedLines）。',
    parameters: objectSchema({
      unit: { type: 'string', description: '可选：systemd 单元名（如 nginx.service、caddy.service）。' },
      container: { type: 'string', description: '可选：容器名（通过 journald 容器日志读取）。' },
      logPath: { type: 'string', description: '可选：白名单绝对日志路径（如 /var/log/nginx/error.log）。' },
      lines: { type: 'integer', minimum: 1, maximum: 300, description: '可选：返回行数（默认 100，最大 300）。' },
      sinceSec: { type: 'integer', minimum: 1, maximum: 604800, description: '可选：回看秒数。' },
      keyword: { type: 'string', description: '可选：大小写不敏感的过滤关键词。' }
    }),
    output: jsonToolOutput,
    async execute(args, exec) {
      const bridge = getBridge()
      const { host, serverId } = resolveWorkspaceTarget(exec, bridge)
      const payload: Record<string, unknown> = {}
      if (args.unit !== undefined) payload.unit = validateUnitName(args.unit)
      if (args.container !== undefined) payload.container = validateContainerName(args.container)
      if (args.logPath !== undefined) payload.logPath = validateAbsPath(args.logPath, 'logPath')
      if (args.lines !== undefined) payload.lines = Math.min(300, Math.max(1, Math.trunc(args.lines)))
      if (args.sinceSec !== undefined) payload.sinceSec = args.sinceSec
      if (args.keyword !== undefined) payload.keyword = args.keyword.slice(0, 128)
      if (!payload.unit && !payload.container && !payload.logPath) {
        throw new Error('inspect_service_logs 需要至少提供 unit、container 或 logPath 之一')
      }
      const res = await bridge.daemon<LogsTailResponse>('logs.tail', payload, serverId)
      return { host, serverId, ...res }
    }
  })

  ctx.tools?.register?.<{
    includeProcesses?: boolean
    includePorts?: boolean
    units?: string[]
    limit?: number
  }>({
    name: 'inspect_runtime_state',
    description:
      '只读查看当前主机的 Top CPU/内存进程（脱敏命令行、绝不读环境变量）、监听端口与指定 systemd 单元运行状态。',
    parameters: objectSchema({
      includeProcesses: { type: 'boolean', description: '可选：是否包含 Top 进程列表（默认 true）。' },
      includePorts: { type: 'boolean', description: '可选：是否包含监听端口列表（默认 true）。' },
      units: {
        type: 'array',
        items: { type: 'string' },
        maxItems: 50,
        description: '可选：需要核查状态的 systemd 单元名列表。'
      },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: '可选：进程与端口返回条数上限（默认 15）。' }
    }),
    output: jsonToolOutput,
    async execute(args, exec) {
      const bridge = getBridge()
      const { host, serverId } = resolveWorkspaceTarget(exec, bridge)
      const payload: Record<string, unknown> = {}
      if (args.includeProcesses !== undefined) payload.includeProcesses = args.includeProcesses
      if (args.includePorts !== undefined) payload.includePorts = args.includePorts
      if (args.units !== undefined) payload.units = args.units.map((u) => validateUnitName(u))
      if (args.limit !== undefined) payload.limit = args.limit
      const res = await bridge.daemon<RuntimeInspectResponse>('runtime.inspect', payload, serverId)
      return { host, serverId, ...res }
    }
  })

  ctx.tools?.register?.<{ path: string; maxBytes?: number }>({
    name: 'read_sanitized_config',
    description:
      '只读查看白名单配置文件（如 /etc/nginx/、/etc/caddy/、/etc/server-ops-agent/profile.yaml 等），Linux 端自动抹除凭据并限制 ≤64 KiB。',
    parameters: objectSchema(
      {
        path: { type: 'string', description: '白名单配置文件绝对路径。' },
        maxBytes: { type: 'integer', minimum: 256, maximum: 65536, description: '可选：最大返回字节数（默认 65536）。' }
      },
      ['path']
    ),
    output: jsonToolOutput,
    async execute({ path: cfgPath, maxBytes }, exec) {
      const bridge = getBridge()
      const { host, serverId } = resolveWorkspaceTarget(exec, bridge)
      const validPath = validateAbsPath(cfgPath, 'path')
      const res = await bridge.daemon<ConfigReadResponse>(
        'config.read',
        { path: validPath, ...(maxBytes !== undefined ? { maxBytes } : {}) },
        serverId
      )
      return { host, serverId, ...res }
    }
  })

  ctx.tools?.register?.<{
    targetType: ServiceControlTargetType
    target: string
    operation: ServiceControlOperation
    reason?: string
  }>({
    name: 'control_allowlisted_service',
    description:
      '经真人确认卡批准后，对允许的 systemd 服务或容器执行 restart / reload（L3 关键系统服务禁止操作）。',
    parameters: objectSchema(
      {
        targetType: {
          type: 'string',
          enum: ['systemd', 'container'],
          description: '目标类型：systemd 或 container。'
        },
        target: { type: 'string', description: '服务单元名或容器名。' },
        operation: {
          type: 'string',
          enum: ['restart', 'reload'],
          description: '操作类型：restart 或 reload。'
        },
        reason: { type: 'string', description: '可选：操作原因说明（写入审计记录）。' }
      },
      ['targetType', 'target', 'operation']
    ),
    output: jsonToolOutput,
    async execute({ targetType, target, operation, reason }, exec) {
      const bridge = getBridge()
      const { host, serverId } = resolveWorkspaceTarget(exec, bridge)
      const validTarget =
        targetType === 'systemd' ? validateUnitName(target) : validateContainerName(target)
      const opLabel = operation === 'reload' ? '重载配置 (reload)' : '重启服务 (restart)'

      const confirmId =
        'svc_' +
        createHash('sha256')
          .update(JSON.stringify([serverId, targetType, validTarget, operation]))
          .digest('hex')
          .slice(0, 24)

      const question = [
        `确认在主机 ${host} 上对 ${targetType === 'systemd' ? 'systemd 服务' : '容器'} ${validTarget} 执行 ${opLabel}？`,
        ...(reason ? [`原因：${reason.trim().slice(0, 160)}`] : []),
        '安全边界：由 root 白名单执行器无 Shell 执行，严禁操作 SSH/防火墙/核心系统服务。'
      ].join('\n')

      const { approved, feedback } = await askUserConfirmation(ctx, exec, {
        id: confirmId,
        header: `确认${operation === 'reload' ? '重载' : '重启'}服务`,
        question,
        acceptLabel: '确认执行',
        acceptDescription: `执行 ${validTarget} 的 ${operation} 任务`,
        rejectLabel: '暂不执行',
        rejectDescription: '取消本次服务控制操作',
        acceptedCustomTexts: ['确认执行', '同意执行']
      })

      if (!approved) {
        return {
          status: 'not_submitted',
          host,
          serverId,
          targetType,
          target: validTarget,
          operation,
          feedback
        }
      }

      const job = await bridge.daemon<JobStatus>(
        'service.control',
        {
          targetType,
          target: validTarget,
          operation,
          ...(reason ? { reason: reason.trim().slice(0, 160) } : {})
        },
        serverId
      )
      return {
        status: job.state === 'done' || job.state === 'failed' ? job.state : 'submitted',
        host,
        serverId,
        jobId: job.jobId,
        job
      }
    }
  })
}
