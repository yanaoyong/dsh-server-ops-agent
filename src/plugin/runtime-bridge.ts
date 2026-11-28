import type {
  Capability,
  DeployProbeResult,
  DeployStatusResult,
  OverviewResponse,
  RpcVerb,
  ServiceInfo
} from '../shared/protocol.js'

export interface SshEndpointConfig {
  host: string
  port: number
  user: string
  fingerprint: string
  keyPath: string
}

export interface HostFingerprintResult {
  host: string
  port: number
  fingerprint: string
  keyType: string
}

export interface WorkspaceTarget {
  host: string
  serverId: string
  capabilities?: Capability[]
}

export interface DeployConnectionInput {
  host: string
  port?: number
  user?: string
  username?: string
  fingerprint?: string
  hostKeySha256?: string
  keyPath?: string
}

export interface DeployInstallOptions {
  grantAdmin?: boolean
  bootstrapNode22?: boolean
  upgrade?: boolean
}

export interface DeployProbeExtendedResult extends DeployProbeResult {
  detected?: {
    docker: boolean
    caddy: boolean
    mounts: string[]
  }
}

export interface DeployInstallOutcome {
  ok: true
  serverId: string
  host: string
  version: string
  reconnected: true
  grantedGroups: string[]
  serviceInfo: ServiceInfo
  overview: OverviewResponse | null
}

export interface PluginRuntimeBridge {
  workspaceTarget(cwd: string | undefined): WorkspaceTarget | null
  getServerConfig(serverId: string): SshEndpointConfig | null
  daemon<T = unknown>(
    action: RpcVerb,
    data?: Record<string, unknown>,
    serverId?: string
  ): Promise<T>
  probeHostFingerprint(host: string, port?: number): Promise<HostFingerprintResult>
  deployProbe(input: DeployConnectionInput): Promise<DeployProbeExtendedResult>
  deployInstall(
    input: DeployConnectionInput,
    options?: DeployInstallOptions
  ): Promise<DeployInstallOutcome>
  deployStatus(input: DeployConnectionInput): Promise<DeployStatusResult>
}

const RUNTIME_BRIDGE_SYMBOL = Symbol.for('dsh-server-ops-agent.runtime-bridge.v1')

interface GlobalWithBridge {
  [RUNTIME_BRIDGE_SYMBOL]?: PluginRuntimeBridge
}

export function registerRuntimeBridge(bridge: PluginRuntimeBridge | undefined): void {
  const holder = globalThis as GlobalWithBridge
  if (bridge === undefined) {
    delete holder[RUNTIME_BRIDGE_SYMBOL]
  } else {
    holder[RUNTIME_BRIDGE_SYMBOL] = bridge
  }
}

export function getRuntimeBridge(): PluginRuntimeBridge {
  const holder = globalThis as GlobalWithBridge
  const bridge = holder[RUNTIME_BRIDGE_SYMBOL]
  if (!bridge) {
    throw new Error('服务器运维插件后端尚未初始化')
  }
  return bridge
}
