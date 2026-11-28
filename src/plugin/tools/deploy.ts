import { createHash } from 'node:crypto'
import type { DeployConnectionInput, PluginRuntimeBridge } from '../runtime-bridge.js'
import {
  askUserConfirmation,
  jsonToolOutput,
  objectSchema,
  type WorkspaceToolContext
} from './shared.js'

export const DEPLOY_TOOL_NAMES = [
  'deploy_probe',
  'deploy_install',
  'deploy_status'
] as const

export const DEPLOY_INSTRUCTIONS =
  '协助用户将新 Linux 服务器接入运维面板时，先调用 deploy_probe（若未提供主机 SHA256 指纹，先展示探测到的指纹请用户核对），再说明环境探测结果；安装前必须调用 deploy_install 弹出真人确认卡，展示主机指纹、是否需要拉取 Node 22 LTS、授予的用户组与初始只读 profile.yaml 范围，只有在用户明确确认后才会执行安装并重连验证。可随时用 deploy_status 检查服务端就绪态。'

function isNodeCompatible(version: string | null): boolean {
  if (!version) return false
  const cleaned = version.replace(/^v/, '')
  const [majorStr, minorStr] = cleaned.split('.')
  const major = Number(majorStr)
  const minor = Number(minorStr)
  return Number.isInteger(major) && Number.isInteger(minor) && (major > 22 || (major === 22 && minor >= 13))
}

export function registerDeployTools(
  ctx: WorkspaceToolContext,
  getBridge: () => PluginRuntimeBridge
): void {
  ctx.tools?.register?.<{
    host: string
    port?: number
    username: string
    hostKeySha256?: string
    keyPath?: string
  }>({
    name: 'deploy_probe',
    description:
      '只读探测目标 Linux 主机的 OS/架构/systemd/Node/Docker/Caddy/挂载点/restic 与 sudo 能力。未传 hostKeySha256 时仅返回主机指纹供用户核对。',
    parameters: objectSchema(
      {
        host: { type: 'string', description: '目标主机 IP 或域名。' },
        port: { type: 'integer', minimum: 1, maximum: 65535, description: 'SSH 端口（默认 22）。' },
        username: { type: 'string', description: 'SSH 登录用户名。' },
        hostKeySha256: {
          type: 'string',
          description: '可选：用户已核对的 SHA256:... 主机指纹。不传时先探测并返回指纹供确认。'
        },
        keyPath: { type: 'string', description: '可选：本机 SSH 私钥绝对路径。' }
      },
      ['host', 'username']
    ),
    output: jsonToolOutput,
    async execute({ host, port = 22, username, hostKeySha256, keyPath }) {
      const bridge = getBridge()
      if (!hostKeySha256 || !hostKeySha256.trim()) {
        const fp = await bridge.probeHostFingerprint(host, port)
        return {
          needsFingerprintConfirmation: true,
          ...fp,
          next: '请向用户核对上述 SSH 主机指纹无误后，再将 hostKeySha256 传入 deploy_probe。'
        }
      }
      const probe = await bridge.deployProbe({
        host,
        port,
        user: username,
        fingerprint: hostKeySha256,
        keyPath
      })
      const needsNode22Bootstrap =
        !isNodeCompatible(probe.systemNodeVersion) && !isNodeCompatible(probe.bundledNodeVersion)
      return {
        ...probe,
        needsNode22Bootstrap
      }
    }
  })

  ctx.tools?.register?.<{
    host: string
    port?: number
    username: string
    hostKeySha256: string
    grantAdminGroup?: boolean
    bootstrapNode22?: boolean
    keyPath?: string
    upgrade?: boolean
  }>({
    name: 'deploy_install',
    description:
      '向目标 Linux 主机部署服务端守护进程：先只读探测，再通过真人确认卡展示指纹、Node 22 LTS 安装需求、用户组与只读 profile.yaml 范围，确认后安装并强制重连验证。',
    parameters: objectSchema(
      {
        host: { type: 'string', description: '目标主机 IP 或域名。' },
        port: { type: 'integer', minimum: 1, maximum: 65535, description: 'SSH 端口（默认 22）。' },
        username: { type: 'string', description: 'SSH 登录用户名。' },
        hostKeySha256: { type: 'string', description: '已核对的 SHA256:... 主机指纹。' },
        grantAdminGroup: {
          type: 'boolean',
          description: '是否同时授予 server-ops-admin 管理组（单人主机默认 true；root 账号无需授组）。'
        },
        bootstrapNode22: {
          type: 'boolean',
          description: '当系统 Node <22.13 时是否由安装器自动拉取校验版 Node 22 LTS（默认自动判断）。'
        },
        keyPath: { type: 'string', description: '可选：本机 SSH 私钥绝对路径。' },
        upgrade: { type: 'boolean', description: '可选：是否执行升级模式。' }
      },
      ['host', 'username', 'hostKeySha256']
    ),
    output: jsonToolOutput,
    async execute(args, exec) {
      const bridge = getBridge()
      const port = args.port ?? 22
      const grantAdmin = args.grantAdminGroup ?? true
      const connInput: DeployConnectionInput = {
        host: args.host,
        port,
        user: args.username,
        fingerprint: args.hostKeySha256,
        keyPath: args.keyPath
      }

      // Step 1: Read-only probe before asking user confirmation
      const probe = await bridge.deployProbe(connInput)
      if (!probe.readyToInstall) {
        return {
          status: 'not_ready',
          probe
        }
      }

      const needsNodeBootstrap =
        args.bootstrapNode22 ??
        (!isNodeCompatible(probe.systemNodeVersion) && !isNodeCompatible(probe.bundledNodeVersion))

      const groupSummary =
        args.username === 'root'
          ? 'root 登录无需额外授组'
          : grantAdmin
            ? `将 ${args.username} 加入 server-ops-read 与 server-ops-admin 组（安装后自动断开并重连 SSH 使新组生效）`
            : `仅将 ${args.username} 加入 server-ops-read 只读组（安装后自动断开并重连 SSH 使新组生效）`

      const mountsSummary =
        probe.detected?.mounts && probe.detected.mounts.length > 0
          ? probe.detected.mounts.join(', ')
          : '/'

      const nodeLine = needsNodeBootstrap
        ? `将由服务端安装器按固定 SHA-256 校验拉取官方 Node 22 LTS 至 /opt/server-ops-agent/node（当前系统 Node：${probe.systemNodeVersion ?? '未安装'}）`
        : `复用现有兼容 Node 运行时（${probe.bundledNodeVersion ?? probe.systemNodeVersion}）`

      const confirmId =
        'deploy_' +
        createHash('sha256')
          .update(JSON.stringify([args.host, port, args.username, args.hostKeySha256, grantAdmin]))
          .digest('hex')
          .slice(0, 24)

      const question = [
        `确认在 ${args.username}@${args.host}:${port} 上部署 Linux 运维服务？`,
        `• SSH 主机指纹：${args.hostKeySha256}`,
        `• 目标系统：${probe.osId} ${probe.osVersion} (${probe.arch})`,
        `• 运行时：${nodeLine}`,
        `• 权限组：${groupSummary}`,
        `• 初始 /etc/server-ops-agent/profile.yaml：仅只读监测挂载点（${mountsSummary}）、CPU/内存/系统服务，不含任何自动修复或外部密钥。`,
        `• 安全边界：服务以低权限 server-ops 运行，零公网端口，仅监听本机 Unix Socket。`
      ].join('\n')

      const { approved, feedback } = await askUserConfirmation(ctx, exec, {
        id: confirmId,
        header: '确认部署 Linux 运维服务',
        question,
        acceptLabel: '确认安装',
        acceptDescription: '上传校验安装包、启动守护服务并重连验证',
        rejectLabel: '暂不安装',
        rejectDescription: '取消安装，改为手动命令或继续检查',
        acceptedCustomTexts: ['确认安装', '同意安装', '确认部署']
      })

      if (!approved) {
        return {
          status: 'not_submitted',
          feedback,
          probe
        }
      }

      const outcome = await bridge.deployInstall(connInput, {
        grantAdmin,
        bootstrapNode22: needsNodeBootstrap,
        upgrade: args.upgrade
      })
      return {
        status: 'installed',
        ...outcome
      }
    }
  })

  ctx.tools?.register?.<{
    host?: string
    port?: number
    username?: string
    hostKeySha256?: string
    keyPath?: string
  }>({
    name: 'deploy_status',
    description: '检查目标主机（或当前工作区主机）的运维守护进程、Unix Socket 与任务执行器就绪态。',
    parameters: objectSchema({
      host: { type: 'string', description: '可选：目标主机地址；不传时检查当前运维工作区绑定的主机。' },
      port: { type: 'integer', minimum: 1, maximum: 65535, description: '可选：SSH 端口（默认 22）。' },
      username: { type: 'string', description: '可选：SSH 用户名（传 host 时必填）。' },
      hostKeySha256: { type: 'string', description: '可选：SSH 主机指纹（传 host 时必填）。' },
      keyPath: { type: 'string', description: '可选：本机 SSH 私钥路径。' }
    }),
    output: jsonToolOutput,
    async execute(args, exec) {
      const bridge = getBridge()
      let connInput: DeployConnectionInput
      if (args.host) {
        if (!args.username || !args.hostKeySha256) {
          throw new Error('指定 host 查询部署状态时，请同时提供 username 和 hostKeySha256')
        }
        connInput = {
          host: args.host,
          port: args.port ?? 22,
          user: args.username,
          fingerprint: args.hostKeySha256,
          keyPath: args.keyPath
        }
      } else {
        const target = bridge.workspaceTarget(exec?.agent?.session?.header?.cwd)
        if (!target) {
          throw new Error('请从已登记主机的运维工作区调用，或显式传入 host / username / hostKeySha256')
        }
        const stored = bridge.getServerConfig(target.serverId)
        if (!stored) {
          throw new Error('找不到当前主机的连接配置')
        }
        connInput = stored
      }

      return bridge.deployStatus(connInput)
    }
  })
}
