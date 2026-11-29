import { existsSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  isRpcVerb,
  PROTOCOL_VERSION,
  validateServerId,
  type Capability,
  type OverviewResponse,
  type RpcVerb,
  type ServiceInfo
} from '../shared/protocol.js'
import {
  buildManualInstallInstructions,
  deployProbe,
  type DeployDependencies
} from './deployment.js'
import type {
  DeployProbeExtendedResult,
  HostFingerprintResult,
  SshEndpointConfig,
  WorkspaceTarget
} from './runtime-bridge.js'
import {
  probeHostFingerprint,
  ServiceUnavailableError,
  SshConnection,
  validateEndpoint,
  type SshConnectionOptions
} from './ssh-client.js'

export interface StoredServerRecord {
  serverId: string
  host: string
  config: SshEndpointConfig
  capabilities?: Capability[]
  lastConnectedAt: number | null
  lastSyncedAt: number | null
}

export interface CachedOverviewEntry {
  schemaVersion?: 1
  overview: OverviewResponse
  cachedAt: number
}

export interface ModelSelection {
  provider: string
  model: string
}

export interface ConnectionStoreState {
  schemaVersion?: 1
  active: string | null
  servers: Record<string, StoredServerRecord>
  model: ModelSelection | null
  cachedOverview: Record<string, CachedOverviewEntry>
}

export interface KvUnitLike<T = ConnectionStoreState> {
  loadAll(): Promise<{ global?: T }>
  setGlobal(value: T): Promise<void>
  close(): Promise<void>
}

export interface StorageBackendLike {
  kv: {
    open<T = ConnectionStoreState>(options: {
      name: string
      version: number
      tables: unknown[]
      hasGlobal: boolean
    }): Promise<KvUnitLike<T>>
  }
}

export interface ConnectionsTestHooks {
  connectionFactory?: (config: SshEndpointConfig) => SshConnection
  connectionOptions?: SshConnectionOptions
  fingerprintProber?: (host: string, port?: number) => Promise<HostFingerprintResult>
}

interface StoreInstance {
  state: ConnectionStoreState
  unit: KvUnitLike<ConnectionStoreState>
  clients: Map<string, SshConnection>
  updates: Promise<unknown>
  hooks: ConnectionsTestHooks
}

let store: StoreInstance | undefined

export function getWorkspaceRoot(): string {
  const home = os.homedir()
  const dshHome = process.env.DSH_HOME?.trim() || path.join(home, '.dsh')
  const expanded =
    dshHome === '~'
      ? home
      : /^[~][/\\]/.test(dshHome)
        ? path.join(home, dshHome.slice(2))
        : path.resolve(dshHome)
  const resolved = existsSync(expanded) ? realpathSync(expanded) : expanded
  return path.join(resolved, 'workspaces', 'server-ops')
}

export function workspacePath(serverId: string): string {
  validateServerId(serverId)
  return path.join(getWorkspaceRoot(), serverId)
}

export function workspaceTarget(cwd: string | undefined): WorkspaceTarget | null {
  if (!cwd || typeof cwd !== 'string') return null
  const normalizedCwd = path.resolve(cwd)
  const key = path.basename(normalizedCwd)
  try {
    validateServerId(key)
  } catch {
    return null
  }
  if (normalizedCwd !== workspacePath(key)) return null
  const record = store?.state.servers[key]
  if (!record) return null
  return {
    host: record.host,
    serverId: key,
    ...(record.capabilities ? { capabilities: record.capabilities } : {})
  }
}

function normalizeState(raw: Partial<ConnectionStoreState> | undefined): ConnectionStoreState {
  return {
    schemaVersion: 1,
    active: typeof raw?.active === 'string' ? raw.active : null,
    servers: raw?.servers && typeof raw.servers === 'object' ? { ...raw.servers } : {},
    model:
      raw?.model &&
      typeof raw.model.provider === 'string' &&
      typeof raw.model.model === 'string'
        ? { provider: raw.model.provider, model: raw.model.model }
        : null,
    cachedOverview:
      raw?.cachedOverview && typeof raw.cachedOverview === 'object'
        ? { ...raw.cachedOverview }
        : {}
  }
}

export async function loadConnections(
  backend: StorageBackendLike,
  hooks: ConnectionsTestHooks = {}
): Promise<() => Promise<void>> {
  const unit = await backend.kv.open<ConnectionStoreState>({
    name: 'server_ops_connections',
    version: 1,
    tables: [],
    hasGlobal: true
  })

  let snapshot: { global?: ConnectionStoreState }
  try {
    snapshot = await unit.loadAll()
  } catch (error) {
    await unit.close()
    throw error
  }

  const instance: StoreInstance = {
    state: normalizeState(snapshot.global),
    unit,
    clients: new Map(),
    updates: Promise.resolve(),
    hooks
  }
  store = instance

  return async () => {
    if (store === instance) store = undefined
    for (const client of instance.clients.values()) {
      client.close()
    }
    instance.clients.clear()
    await instance.updates
    await unit.close()
  }
}

function storage(): StoreInstance {
  if (!store) throw new Error('DSH 连接存储尚未就绪')
  return store
}

function makeConnection(instance: StoreInstance, config: SshEndpointConfig): SshConnection {
  if (instance.hooks.connectionFactory) {
    return instance.hooks.connectionFactory(config)
  }
  return new SshConnection(config, instance.hooks.connectionOptions)
}

function edit(
  change: (instance: StoreInstance) => ConnectionStoreState | Promise<ConnectionStoreState>,
  instance: StoreInstance = storage()
): Promise<ConnectionStoreState> {
  const updated = instance.updates.then(async () => {
    const next = await change(instance)
    if (store !== instance) throw new Error('DSH 连接存储已关闭')
    if (next !== instance.state) {
      await instance.unit.setGlobal(next)
      instance.state = next
    }
    return instance.state
  })
  instance.updates = updated.catch(() => {})
  return updated
}

export interface ServerConnectionSummary {
  serverId: string
  host: string
  endpoint: string
  port: number
  user: string
  fingerprint: string
  capabilities: Capability[]
  lastConnectedAt: number | null
  lastSyncedAt: number | null
  hasCachedOverview: boolean
}

export interface ConnectionStatusResponse {
  active: string | null
  servers: ServerConnectionSummary[]
}

export function getConnectionStatus(): ConnectionStatusResponse {
  const { state } = storage()
  return {
    active: state.active,
    servers: Object.values(state.servers).map((record) => ({
      serverId: record.serverId,
      host: record.host,
      endpoint: record.config.host,
      port: record.config.port,
      user: record.config.user,
      fingerprint: record.config.fingerprint,
      capabilities: record.capabilities ?? [],
      lastConnectedAt: record.lastConnectedAt ?? null,
      lastSyncedAt: record.lastSyncedAt ?? null,
      hasCachedOverview: Object.hasOwn(state.cachedOverview, record.serverId)
    }))
  }
}

export function getServerRecord(serverId?: string): StoredServerRecord {
  const { state } = storage()
  const resolvedId = serverId ?? state.active ?? ''
  if (!resolvedId || !Object.hasOwn(state.servers, resolvedId)) {
    throw new Error('请先连接服务器')
  }
  validateServerId(resolvedId)
  return state.servers[resolvedId]
}

export function getServerConfig(serverId: string): SshEndpointConfig | null {
  if (!store) return null
  const record = store.state.servers[serverId]
  return record ? { ...record.config } : null
}

function validateServiceReply(reply: unknown, fallbackHost: string): ServiceInfo & {
  serverId: string
  hostname: string
  capabilities: Capability[]
} {
  if (!reply || typeof reply !== 'object') {
    throw new Error('Linux 运维服务协议版本不兼容')
  }
  const obj = reply as ServiceInfo & { host?: string }
  if (obj.protocolVersion !== PROTOCOL_VERSION || typeof obj.version !== 'string') {
    throw new Error('Linux 运维服务协议版本不兼容')
  }
  const serverId = validateServerId(obj.serverId)
  const rawHost =
    typeof obj.hostname === 'string' && obj.hostname.trim()
      ? obj.hostname.trim()
      : typeof obj.host === 'string' && obj.host.trim()
        ? obj.host.trim()
        : fallbackHost
  const capabilities = Array.isArray(obj.capabilities) ? obj.capabilities : []
  return {
    ...obj,
    serverId,
    hostname: rawHost,
    capabilities
  }
}

export async function registerDeployedServer(params: {
  config: SshEndpointConfig
  serviceInfo: ServiceInfo
  overview?: OverviewResponse | null
  client?: SshConnection
}): Promise<ConnectionStatusResponse> {
  const instance = storage()
  const remote = validateServiceReply(params.serviceInfo, params.config.host)
  const nowSec = Math.floor(Date.now() / 1000)

  await edit(({ state }) => {
    const prior = state.servers[remote.serverId]
    if (
      prior &&
      (prior.config.host.toLowerCase() !== params.config.host.toLowerCase() ||
        prior.config.port !== params.config.port ||
        prior.config.fingerprint !== params.config.fingerprint)
    ) {
      throw new Error('此服务器标识已绑定其他 SSH 地址或指纹，请核对服务器身份')
    }
    const record: StoredServerRecord = {
      serverId: remote.serverId,
      host: remote.hostname,
      config: params.config,
      capabilities: remote.capabilities,
      lastConnectedAt: params.client?.lastConnectedAt ?? nowSec,
      lastSyncedAt: params.overview ? nowSec : prior?.lastSyncedAt ?? null
    }
    const nextCached = params.overview
      ? {
          ...state.cachedOverview,
          [remote.serverId]: { schemaVersion: 1 as const, overview: params.overview, cachedAt: nowSec }
        }
      : state.cachedOverview
    return {
      ...state,
      active: remote.serverId,
      servers: { ...state.servers, [remote.serverId]: record },
      cachedOverview: nextCached
    }
  }, instance)

  if (params.client) {
    const previous = instance.clients.get(remote.serverId)
    if (previous && previous !== params.client) {
      previous.close()
    }
    instance.clients.set(remote.serverId, params.client)
  }

  return getConnectionStatus()
}

export interface CachedOverviewResult {
  cached: boolean
  serverId: string | null
  cachedAt: number | null
  overview: OverviewResponse | null
}

export function getCachedOverview(serverId?: string): CachedOverviewResult {
  const { state } = storage()
  const targetId = serverId ?? state.active
  if (!targetId || !Object.hasOwn(state.servers, targetId)) {
    return { cached: false, serverId: targetId ?? null, cachedAt: null, overview: null }
  }
  const entry = state.cachedOverview[targetId]
  if (!entry) {
    return { cached: false, serverId: targetId, cachedAt: null, overview: null }
  }
  return {
    cached: true,
    serverId: targetId,
    cachedAt: entry.cachedAt,
    overview: {
      ...entry.overview,
      stale: true,
      offlineCache: true,
      cachedAt: entry.cachedAt
    }
  }
}

export async function reconnect(serverId?: string): Promise<{
  ok: true
  serverId: string
  service: ServiceInfo
}> {
  const instance = storage()
  const record = getServerRecord(serverId)
  const existing = instance.clients.get(record.serverId)
  if (existing) {
    existing.close()
    instance.clients.delete(record.serverId)
  }

  const freshClient = makeConnection(instance, record.config)
  let verified = false
  try {
    const rawInfo = await freshClient.request<ServiceInfo>('service-info', {})
    const remote = validateServiceReply(rawInfo, record.host)
    if (remote.serverId !== record.serverId) {
      throw new Error('服务器身份与登记信息不符')
    }
    freshClient.verified = Promise.resolve(remote)
    instance.clients.set(record.serverId, freshClient)
    verified = true

    await saveActivity(instance, record.serverId, freshClient, null, remote.capabilities)
    return { ok: true, serverId: record.serverId, service: remote }
  } finally {
    if (!verified) {
      freshClient.close()
    }
  }
}

export async function connectionAction(
  action: string,
  data: Record<string, unknown> = {}
): Promise<unknown> {
  if (action === 'connection-status') {
    return getConnectionStatus()
  }

  if (action === 'connection-fingerprint') {
    const instance = storage()
    const prober = instance.hooks.fingerprintProber ?? probeHostFingerprint
    const host = typeof data.host === 'string' ? data.host : ''
    const port = data.port !== undefined ? Number(data.port) : 22
    return prober(host, port)
  }

  if (action === 'connection-select') {
    const targetId = validateServerId(data.serverId)
    await edit(({ state }) => {
      if (!Object.hasOwn(state.servers, targetId)) {
        throw new Error('请选择已登记服务器')
      }
      return { ...state, active: targetId }
    })
    return getConnectionStatus()
  }

  if (action === 'connection-remove') {
    const targetId = validateServerId(data.serverId)
    const instance = storage()
    await edit(({ state }) => {
      if (!Object.hasOwn(state.servers, targetId)) {
        throw new Error('指定的服务器不存在')
      }
      const nextServers = { ...state.servers }
      delete nextServers[targetId]
      const nextCached = { ...state.cachedOverview }
      delete nextCached[targetId]
      const remainingIds = Object.keys(nextServers)
      const nextActive =
        state.active === targetId ? (remainingIds[0] ?? null) : state.active
      return {
        ...state,
        active: nextActive,
        servers: nextServers,
        cachedOverview: nextCached
      }
    }, instance)
    const client = instance.clients.get(targetId)
    if (client) {
      client.close()
      instance.clients.delete(targetId)
    }
    return getConnectionStatus()
  }

  if (action === 'connection-reconnect') {
    const targetId =
      typeof data.serverId === 'string' && data.serverId.trim()
        ? validateServerId(data.serverId)
        : undefined
    return reconnect(targetId)
  }

  if (action === 'connection-add') {
    const instance = storage()
    const config = validateEndpoint(data)
    const client = makeConnection(instance, config)
    let registered = false
    try {
      let rawReply: ServiceInfo
      try {
        rawReply = await client.request<ServiceInfo>('service-info', {})
      } catch (error) {
        if (!(error instanceof ServiceUnavailableError)) throw error
        const deployDeps: DeployDependencies = {
          connectionFactory: instance.hooks.connectionFactory,
          connectionOptions: instance.hooks.connectionOptions
        }
        let probe: DeployProbeExtendedResult | null = null
        try {
          probe = await deployProbe(client, deployDeps)
        } catch {
          probe = null
        }
        const manual = await buildManualInstallInstructions(config, {
          grantOnly: error.grantOnly,
          grantAdmin: true
        })
        return {
          status: getConnectionStatus(),
          needsDeploy: true,
          grantOnly: error.grantOnly,
          reason: error.message,
          probe,
          installCommand: manual.instructions,
          ...manual
        }
      }

      const remote = validateServiceReply(rawReply, config.host)
      await edit(({ state }) => {
        const prior = state.servers[remote.serverId]
        if (
          prior &&
          (prior.config.host.toLowerCase() !== config.host.toLowerCase() ||
            prior.config.port !== config.port ||
            prior.config.fingerprint !== config.fingerprint)
        ) {
          throw new Error('此服务器标识已绑定其他 SSH 地址或指纹，请核对服务器身份')
        }
        const record: StoredServerRecord = {
          serverId: remote.serverId,
          host: remote.hostname,
          config,
          capabilities: remote.capabilities,
          lastConnectedAt: client.lastConnectedAt ?? Math.floor(Date.now() / 1000),
          lastSyncedAt: prior?.lastSyncedAt ?? null
        }
        return {
          ...state,
          active: remote.serverId,
          servers: { ...state.servers, [remote.serverId]: record }
        }
      }, instance)

      client.verified = Promise.resolve(remote)
      instance.clients.get(remote.serverId)?.close()
      instance.clients.set(remote.serverId, client)
      registered = true
      return {
        ...getConnectionStatus(),
        added: remote.serverId
      }
    } finally {
      if (!registered) client.close()
    }
  }

  throw new Error('连接操作无效')
}

async function verifyService(
  client: SshConnection,
  record: StoredServerRecord
): Promise<ServiceInfo> {
  if (!client.verified) {
    client.verified = client
      .request<ServiceInfo>('service-info', {})
      .then((reported) => {
        const remote = validateServiceReply(reported, record.host)
        if (remote.serverId !== record.serverId) {
          throw new Error('服务器身份与登记信息不符')
        }
        return remote
      })
      .catch((error) => {
        client.verified = null
        throw error
      })
  }
  return (await client.verified) as ServiceInfo
}

async function saveActivity(
  instance: StoreInstance,
  serverId: string,
  client: SshConnection,
  syncedAt: number | null = null,
  capabilities?: Capability[],
  overviewToCache?: OverviewResponse
): Promise<StoredServerRecord | undefined> {
  const current = instance.state.servers[serverId]
  if (!current) return undefined
  if (
    !syncedAt &&
    !capabilities &&
    !overviewToCache &&
    (!client.lastConnectedAt || client.lastConnectedAt <= (current.lastConnectedAt ?? 0))
  ) {
    return current
  }

  const stored = await edit(({ state, clients }) => {
    const prior = state.servers[serverId]
    if (!prior) return state
    if (clients.get(serverId) !== client) return state

    const lastConnectedAt =
      Math.max(client.lastConnectedAt ?? 0, prior.lastConnectedAt ?? 0) || null
    const lastSyncedAt = Math.max(syncedAt ?? 0, prior.lastSyncedAt ?? 0) || null
    const nextCapabilities = capabilities ?? prior.capabilities

    const nextCached = overviewToCache
      ? {
          ...state.cachedOverview,
          [serverId]: {
            schemaVersion: 1 as const,
            overview: overviewToCache,
            cachedAt: syncedAt ?? Math.floor(Date.now() / 1000)
          }
        }
      : state.cachedOverview

    return {
      ...state,
      servers: {
        ...state.servers,
        [serverId]: {
          ...prior,
          lastConnectedAt,
          lastSyncedAt,
          ...(nextCapabilities ? { capabilities: nextCapabilities } : {})
        }
      },
      cachedOverview: nextCached
    }
  }, instance)

  return stored.servers[serverId]
}

export async function daemon<T = unknown>(
  action: RpcVerb,
  data: Record<string, unknown> = {},
  serverId?: string
): Promise<T> {
  if (!isRpcVerb(action)) {
    throw new Error(`不支持的运维操作：${String(action)}`)
  }
  const instance = storage()
  const record = getServerRecord(serverId)
  const targetId = record.serverId

  let client = instance.clients.get(targetId)
  if (!client) {
    client = makeConnection(instance, record.config)
    instance.clients.set(targetId, client)
  }

  try {
    if (action !== 'service-info') {
      await verifyService(client, record)
    }

    const result = await client.request<T>(action, data)

    if (action === 'overview' && result && typeof result === 'object') {
      const overview = result as unknown as OverviewResponse
      const nowSec = Math.floor(Date.now() / 1000)
      const normalizedOverview: OverviewResponse = {
        ...overview,
        serverId: overview.serverId || targetId,
        hostname: overview.hostname || record.host,
        offlineCache: false
      }
      await saveActivity(
        instance,
        targetId,
        client,
        nowSec,
        Array.isArray(overview.capabilities) ? overview.capabilities : undefined,
        normalizedOverview
      )
      return normalizedOverview as T
    }

    await saveActivity(instance, targetId, client)
    return result
  } catch (error) {
    await saveActivity(instance, targetId, client).catch(() => {})
    throw error
  }
}

export interface DshLlmContextLike {
  get?: (serviceName: string) => unknown
}

interface LlmServiceLike {
  listProviders?: () => Array<{ id: string; name: string }>
  listModels?: (providerId: string) => Promise<Array<{ id: string; name: string }>>
}

interface DefaultModelServiceLike {
  currentSelection?: () => ModelSelection | null
}

export async function dshModels(
  ctx: DshLlmContextLike,
  action: 'agent-models' | 'agent-model',
  data: Record<string, unknown> = {}
): Promise<{
  default?: ModelSelection | null
  providers?: Array<{ id: string; name: string; models: Array<{ id: string; name: string }> }>
  selection: ModelSelection | null
}> {
  const llm = ctx.get?.('llm') as LlmServiceLike | undefined
  const defaultModelService = ctx.get?.('agentDefaultModel') as DefaultModelServiceLike | undefined
  const defaultModel = defaultModelService?.currentSelection?.() ?? null
  const project = ({ id, name }: { id: string; name: string }) => ({ id, name })

  const providers = await Promise.all(
    (llm?.listProviders?.() ?? []).map(async (provider) => ({
      ...project(provider),
      models: ((await llm?.listModels?.(provider.id).catch(() => [])) ?? []).map(project)
    }))
  )

  if (action === 'agent-model') {
    const rawSelection = data.selection as ModelSelection | null | undefined
    if (
      rawSelection !== null &&
      (!rawSelection ||
        !providers.some(
          (p) =>
            p.id === rawSelection.provider &&
            p.models.some((m) => m.id === rawSelection.model)
        ))
    ) {
      throw new Error('请选择有效的供应商与模型')
    }
    const nextModel =
      rawSelection === null
        ? null
        : { provider: rawSelection.provider, model: rawSelection.model }
    await edit(({ state }) => ({
      ...state,
      model: nextModel
    }))
    return { selection: storage().state.model }
  }

  return {
    default: defaultModel,
    providers,
    selection: storage().state.model
  }
}
