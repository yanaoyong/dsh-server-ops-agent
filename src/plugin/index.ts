import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  isRpcVerb,
  MAX_REQUEST_BYTES,
  PACKAGE_VERSION,
  PROTOCOL_VERSION
} from '../shared/protocol.js'
import {
  connectionAction,
  daemon,
  dshModels,
  getCachedOverview,
  getConnectionStatus,
  getServerConfig,
  loadConnections,
  registerDeployedServer,
  workspaceTarget,
  type DshLlmContextLike,
  type StorageBackendLike
} from './connections.js'
import {
  deployInstall,
  deployProbe,
  deployStatus,
  type DeployDependencies
} from './deployment.js'
import {
  prepareWorkspace,
  syncWorkspaceSessionModel,
  type WorkspaceServicesLike
} from './native-workspace.js'
import {
  registerRuntimeBridge,
  type DeployConnectionInput,
  type DeployInstallOptions,
  type PluginRuntimeBridge
} from './runtime-bridge.js'
import {
  createSshClient,
  probeHostFingerprint,
  SSH_IDLE_TIMEOUT_MS
} from './ssh-client.js'

export const name = 'server-operations'
export const version = PACKAGE_VERSION
export const protocolVersion = PROTOCOL_VERSION

export { createSshClient, SSH_IDLE_TIMEOUT_MS }

const SAFE_API_ERROR_RE = /^[\u3400-\u9fffA-Za-z0-9 、，。()·:_/.,;"'-]{1,180}$/u
const LOCAL_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

export interface ApiRequestLike {
  method?: string
  headers: Record<string, string | string[] | undefined>
  socket: {
    remoteAddress?: string
    encrypted?: boolean
  }
  setEncoding?: (encoding: BufferEncoding) => void
  [Symbol.asyncIterator](): AsyncIterator<string | Buffer>
}

export interface ApiResponseLike {
  headersSent?: boolean
  writeHead(status: number, headers?: Record<string, string>): this
  end(body?: string): void
}

export interface ConnectionServiceLike {
  browserPeer: unknown
  admit(req: ApiRequestLike): { peer?: unknown } | null | undefined
}

export interface WebServerServiceLike {
  register(route: {
    kind: 'exact'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  }): () => void
}

export interface PluginContext extends DshLlmContextLike {
  inject?: (services: string[], callback: (app: any) => void | (() => void)) => void
}

function headerString(
  headers: Record<string, string | string[] | undefined>,
  key: string
): string | undefined {
  const value = headers[key]
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value[0]
  return undefined
}

export function matchesWorkbench(req: Pick<ApiRequestLike, 'headers' | 'socket'>): boolean {
  const origin = headerString(req.headers, 'origin')
  const host = headerString(req.headers, 'host') ?? ''
  const client = headerString(req.headers, 'x-server-ops')
  if (client === 'desktop') {
    // Electron verifies dsh-app://app and removes Origin before proxying HTTP.
    return (
      Boolean(process.versions.electron) &&
      process.env.ELECTRON_RUN_AS_NODE === '1' &&
      origin === undefined &&
      /^127\.0\.0\.1:\d+$/.test(host)
    )
  }
  const proto = req.socket.encrypted ? 'https://' : 'http://'
  return client === '1' && Boolean(host) && origin === proto + host
}

function sendJson(res: ApiResponseLike, status: number, body: unknown): void {
  res
    .writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff'
    })
    .end(JSON.stringify(body))
}

function isJsonContentType(contentType: string | undefined): boolean {
  if (!contentType) return false
  const mime = contentType.split(';', 1)[0].trim().toLowerCase()
  return mime === 'application/json'
}

export function createDefaultRuntimeBridge(deployDeps?: DeployDependencies): PluginRuntimeBridge {
  const mergedDeployDeps: DeployDependencies = {
    ...deployDeps,
    onInstalled: async (result) => {
      await registerDeployedServer(result)
      if (deployDeps?.onInstalled) {
        await deployDeps.onInstalled(result)
      }
    }
  }

  return {
    workspaceTarget,
    getServerConfig,
    daemon,
    probeHostFingerprint,
    deployProbe: (input: DeployConnectionInput) => deployProbe(input, mergedDeployDeps),
    deployInstall: (input: DeployConnectionInput, options?: DeployInstallOptions) =>
      deployInstall(input, options, mergedDeployDeps),
    deployStatus: (input: DeployConnectionInput) => deployStatus(input, mergedDeployDeps)
  }
}

// Register default runtime bridge on module load so dist/workspace-tool.js can resolve it cleanly.
registerRuntimeBridge(createDefaultRuntimeBridge())

export interface ApiHandlerDeps {
  connection: ConnectionServiceLike
  ctx?: DshLlmContextLike
  getWorkspaceServices?: () => WorkspaceServicesLike | undefined
  bridge?: PluginRuntimeBridge
}

export function createApiHandler(deps: ApiHandlerDeps) {
  const resolveBridge = () => deps.bridge ?? createDefaultRuntimeBridge()

  return async function handleApiRequest(
    req: ApiRequestLike,
    res: ApiResponseLike
  ): Promise<void> {
    try {
      const local =
        typeof req.socket.remoteAddress === 'string' &&
        LOCAL_ADDRESSES.has(req.socket.remoteAddress)
      const actor = deps.connection.admit(req)?.peer
      const contentType = headerString(req.headers, 'content-type')
      const secFetchSite = headerString(req.headers, 'sec-fetch-site')

      if (
        !local ||
        !actor ||
        actor !== deps.connection.browserPeer ||
        req.method !== 'POST' ||
        !isJsonContentType(contentType) ||
        secFetchSite === 'cross-site' ||
        !matchesWorkbench(req)
      ) {
        sendJson(res, 403, {
          error: 'DSH 未能验证此工作台连接，请重新打开「服务器运维」。'
        })
        return
      }

      let body = ''
      let bytes = 0
      req.setEncoding?.('utf8')
      for await (const chunk of req) {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        bytes += Buffer.byteLength(text)
        if (bytes > MAX_REQUEST_BYTES) {
          sendJson(res, 413, { error: '单次请求超过 1 MiB，请分段发送' })
          return
        }
        body += text
      }

      let parsed: Record<string, unknown>
      try {
        parsed = JSON.parse(body) as Record<string, unknown>
      } catch {
        throw new Error('请求 JSON 格式无效')
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('请求无效')
      }

      const action = parsed.action
      const data = parsed.data === undefined ? {} : parsed.data
      const serverId =
        typeof parsed.serverId === 'string' && parsed.serverId.trim()
          ? parsed.serverId.trim()
          : undefined

      if (
        typeof action !== 'string' ||
        !data ||
        typeof data !== 'object' ||
        Array.isArray(data)
      ) {
        throw new Error('请求无效')
      }
      const payload = data as Record<string, unknown>

      if (action.startsWith('connection-')) {
        sendJson(res, 200, await connectionAction(action, payload))
        return
      }

      if (action === 'overview-cached') {
        sendJson(res, 200, getCachedOverview(serverId))
        return
      }

      if (action === 'deploy-probe') {
        const bridge = resolveBridge()
        sendJson(res, 200, await bridge.deployProbe(payload as unknown as DeployConnectionInput))
        return
      }

      if (action === 'deploy-install') {
        const bridge = resolveBridge()
        const grantAdmin =
          typeof payload.grantAdmin === 'boolean'
            ? payload.grantAdmin
            : typeof payload.grantAdminGroup === 'boolean'
              ? payload.grantAdminGroup
              : true
        const bootstrapNode22 =
          typeof payload.bootstrapNode22 === 'boolean' ? payload.bootstrapNode22 : undefined
        const upgrade = typeof payload.upgrade === 'boolean' ? payload.upgrade : undefined
        sendJson(
          res,
          200,
          await bridge.deployInstall(payload as unknown as DeployConnectionInput, {
            grantAdmin,
            bootstrapNode22,
            upgrade
          })
        )
        return
      }

      if (action === 'deploy-status') {
        const bridge = resolveBridge()
        let input: DeployConnectionInput
        if (typeof payload.host === 'string' && payload.host.trim()) {
          input = payload as unknown as DeployConnectionInput
        } else {
          let targetId =
            serverId ??
            (typeof payload.serverId === 'string' && payload.serverId.trim()
              ? payload.serverId.trim()
              : '')
          if (!targetId) {
            try {
              targetId = getConnectionStatus().active ?? ''
            } catch {
              targetId = ''
            }
          }
          const stored = targetId ? bridge.getServerConfig(targetId) : null
          if (!stored) {
            throw new Error('请先连接服务器或提供目标 SSH 参数')
          }
          input = stored
        }
        sendJson(res, 200, await bridge.deployStatus(input))
        return
      }

      if (action === 'agent-models' || action === 'agent-model') {
        sendJson(res, 200, await dshModels(deps.ctx ?? {}, action, payload))
        return
      }

      if (action === 'agent-workspace' || action === 'agent-workspace-model') {
        const workspaceServices = deps.getWorkspaceServices?.()
        if (!workspaceServices) {
          sendJson(res, 503, { error: '运维工作区暂未就绪，请重试' })
          return
        }
        const resolvedServerId =
          serverId ??
          (typeof payload.serverId === 'string' && payload.serverId.trim()
            ? payload.serverId.trim()
            : undefined)
        try {
          const result =
            action === 'agent-workspace'
              ? await prepareWorkspace(workspaceServices, {
                  serverId: resolvedServerId,
                  host: typeof payload.host === 'string' ? payload.host : undefined
                })
              : await syncWorkspaceSessionModel(workspaceServices, deps.ctx ?? {}, {
                  session: typeof payload.session === 'string' ? payload.session : undefined,
                  serverId: resolvedServerId
                })
          sendJson(res, 200, result)
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : '运维工作区暂未就绪，请重试'
          sendJson(res, 503, {
            error: SAFE_API_ERROR_RE.test(errMsg) ? errMsg : '运维工作区暂未就绪，请重试'
          })
        }
        return
      }

      if (isRpcVerb(action)) {
        const bridge = resolveBridge()
        sendJson(res, 200, await bridge.daemon(action, payload, serverId))
        return
      }

      sendJson(res, 404, { error: '未找到请求的运维接口' })
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : ''
      const message = SAFE_API_ERROR_RE.test(rawMessage) ? rawMessage : '服务器运维请求失败'
      if (!res.headersSent) {
        sendJson(res, 503, { error: message })
      } else {
        res.end()
      }
    }
  }
}

export function apply(ctx: PluginContext): void {
  if (!ctx || typeof ctx.inject !== 'function') return

  registerRuntimeBridge(createDefaultRuntimeBridge())

  ctx.inject(['storage.backend.json'], (services: { get: (name: string) => StorageBackendLike }) => {
    const loading = loadConnections(services.get('storage.backend.json'))
    loading.catch((error: Error & { code?: string }) => {
      console.error('服务器运维连接存储加载失败', error.code ?? error.name)
    })
    return () => {
      void loading.then(
        (dispose) => dispose(),
        () => {}
      )
    }
  })

  let workspaceServices: WorkspaceServicesLike | undefined
  ctx.inject(['workspaceRegistry', 'agents', 'agentPresets'], (services: WorkspaceServicesLike) => {
    workspaceServices = services
    return () => {
      if (workspaceServices === services) {
        workspaceServices = undefined
      }
    }
  })

  ctx.inject(
    ['webServer', 'connection'],
    (app: {
      effect: (fn: () => () => void, label?: string) => void
      webServer: WebServerServiceLike
      connection: ConnectionServiceLike
    }) => {
      const handler = createApiHandler({
        connection: app.connection,
        ctx,
        getWorkspaceServices: () => workspaceServices
      })
      app.effect(
        () =>
          app.webServer.register({
            kind: 'exact',
            path: '/server-operations/api',
            handler: (req, res) => handler(req as unknown as ApiRequestLike, res)
          }),
        '运维工作台'
      )
    }
  )
}
