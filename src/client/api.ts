import type {
  ActivityListRequest,
  ActivityListResponse,
  AgentDecideRequest,
  AgentDecideResponse,
  AgentProposalsRequest,
  AgentProposalsResponse,
  AgentRunsRequest,
  AgentRunsResponse,
  BrowseRequest,
  BrowseResponse,
  ConfigReadRequest,
  ConfigReadResponse,
  DeployProbeResult,
  DiffRequest,
  DiffResponse,
  IncidentDetailResponse,
  JobListRequest,
  JobListResponse,
  JobStatus,
  LogsTailRequest,
  LogsTailResponse,
  OncallConfigStatusResponse,
  OverviewResponse,
  ReportDetailResponse,
  ResourceHistoryRequest,
  ResourceHistoryResponse,
  RestoreApplyPreviewRequest,
  RestoreApplyPreviewResponse,
  RestoreApplyRequest,
  RestoreDiffRequest,
  RestoreDiffResponse,
  RestorePreviewRequest,
  RestorePreviewResponse,
  RestoreRequest,
  RestoreVerifyRequest,
  RuntimeInspectRequest,
  RuntimeInspectResponse,
  ServiceControlRequest,
  ServiceInfo,
  SnapshotListRequest,
  SnapshotListResponse,
  SnapshotNowRequest,
  VaultRetryRequest,
  VaultStatusResponse,
  VaultUnlockRequest
} from '../shared/protocol.js'
import type { UiScenarioFixture } from '../shared/fixtures.js'

export interface ServerConnectionRecord {
  serverId: string
  host: string
  port: number
  username: string
  fingerprint?: string
  keyPath?: string
  lastConnectedAt?: number | null
  lastSyncedAt?: number | null
}

export interface ConnectionStatusResponse {
  active: string | null
  servers: ServerConnectionRecord[]
}

export interface ConnectionAddRequest {
  host: string
  port?: number
  username: string
  fingerprint: string
  keyPath?: string
}

export interface ConnectionAddResponse {
  status: ConnectionStatusResponse
  serverId?: string
  needsInstall?: boolean
  installCommand?: string
  probe?: DeployProbeResult
}

export interface FingerprintProbeResponse {
  host: string
  port: number
  fingerprint: string
  algorithm?: string
  keyType?: string
}

export interface ModelProviderItem {
  id: string
  name: string
  models: Array<{ id: string; name?: string }>
}

export interface ModelSelection {
  provider: string
  model: string
}

export interface AgentModelsResponse {
  providers: ModelProviderItem[]
  default?: ModelSelection | null
  selection: ModelSelection | null
}

export interface AgentWorkspaceResponse {
  workspaceId: string
  cwd: string
  host: string
  serverId: string
  pendingImport?: boolean
}

export interface DshClientServices {
  sessions?: {
    refresh?: () => Promise<void>
    create?: (options: { workspaceId: string; agentPreset?: string }) => Promise<string>
  }
  workspaces?: unknown
  uiWorkspace?: {
    openSession?: (sessionId: string) => void | Promise<void>
    openWorkspace?: (workspaceId: string) => void | Promise<void>
  }
  layout?: unknown
}

export interface OpsApiClient {
  request<T = unknown>(action: string, data?: Record<string, unknown>, serverId?: string): Promise<T>
  getConnectionStatus(): Promise<ConnectionStatusResponse>
  probeFingerprint(host: string, port: number): Promise<FingerprintProbeResponse>
  addConnection(input: ConnectionAddRequest): Promise<ConnectionAddResponse>
  selectConnection(serverId: string): Promise<ConnectionStatusResponse>
  removeConnection(serverId: string): Promise<ConnectionStatusResponse>
  reconnect(serverId?: string): Promise<{ ok: boolean }>
  getOverviewCached(serverId?: string): Promise<OverviewResponse | null>
  getOverview(serverId?: string): Promise<OverviewResponse>
  getServiceInfo(serverId?: string): Promise<ServiceInfo>
  getResourceHistory(req: ResourceHistoryRequest, serverId?: string): Promise<ResourceHistoryResponse>
  getActivityList(req?: ActivityListRequest, serverId?: string): Promise<ActivityListResponse>
  getIncidentDetail(id: string, serverId?: string): Promise<IncidentDetailResponse>
  getReportDetail(req: { id?: string; date?: string }, serverId?: string): Promise<ReportDetailResponse>
  getVaultStatus(serverId?: string): Promise<VaultStatusResponse>
  getSnapshotList(req?: SnapshotListRequest, serverId?: string): Promise<SnapshotListResponse>
  browseSnapshots(req: BrowseRequest, serverId?: string): Promise<BrowseResponse>
  diffSnapshots(req: DiffRequest, serverId?: string): Promise<DiffResponse>
  previewRestore(req: RestorePreviewRequest, serverId?: string): Promise<RestorePreviewResponse>
  executeRestore(req: RestoreRequest, serverId?: string): Promise<JobStatus>
  diffRestore(req: RestoreDiffRequest, serverId?: string): Promise<RestoreDiffResponse>
  verifyRestore(req: RestoreVerifyRequest, serverId?: string): Promise<JobStatus>
  previewRestoreApply(req: RestoreApplyPreviewRequest, serverId?: string): Promise<RestoreApplyPreviewResponse>
  executeRestoreApply(req: RestoreApplyRequest, serverId?: string): Promise<JobStatus>
  tailLogs(req: LogsTailRequest, serverId?: string): Promise<LogsTailResponse>
  inspectRuntime(req?: RuntimeInspectRequest, serverId?: string): Promise<RuntimeInspectResponse>
  readSanitizedConfig(req: ConfigReadRequest, serverId?: string): Promise<ConfigReadResponse>
  controlService(req: ServiceControlRequest, serverId?: string): Promise<JobStatus>
  unlockVault(req: VaultUnlockRequest, serverId?: string): Promise<JobStatus>
  getAgentRuns(req?: AgentRunsRequest, serverId?: string): Promise<AgentRunsResponse>
  getAgentProposals(req?: AgentProposalsRequest, serverId?: string): Promise<AgentProposalsResponse>
  decideAgentProposal(req: AgentDecideRequest, serverId?: string): Promise<AgentDecideResponse>
  getOncallConfigStatus(serverId?: string): Promise<OncallConfigStatusResponse>
  triggerSnapshotNow(req?: SnapshotNowRequest, serverId?: string): Promise<JobStatus>
  retryVault(req: VaultRetryRequest, serverId?: string): Promise<JobStatus>
  getJobStatus(jobId: string, serverId?: string): Promise<JobStatus>
  getJobList(req?: JobListRequest, serverId?: string): Promise<JobListResponse>
  getAgentModels(): Promise<AgentModelsResponse>
  setAgentModel(selection: ModelSelection | null): Promise<{ selection: ModelSelection | null }>
  prepareAgentWorkspace(serverId: string, host?: string): Promise<AgentWorkspaceResponse>
}

function getClientHeader(): string {
  if (
    typeof window !== 'undefined' &&
    window.location?.protocol === 'dsh-app:' &&
    window.location?.hostname === 'app'
  ) {
    return 'desktop'
  }
  return '1'
}

function unwrapPayload<T>(raw: unknown): T {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>
    if (rec.ok === false && typeof rec.error === 'string') {
      throw new Error(rec.error)
    }
    if (rec.ok === true && 'data' in rec && rec.data !== undefined && 'protocolVersion' in rec) {
      return rec.data as T
    }
  }
  return raw as T
}

function normalizeConnectionStatus(raw: unknown): ConnectionStatusResponse {
  if (!raw || typeof raw !== 'object') {
    return { active: null, servers: [] }
  }
  const rec = raw as Record<string, unknown>
  const active = typeof rec.active === 'string' ? rec.active : null
  const rawServers = rec.servers
  const servers: ServerConnectionRecord[] = []
  if (Array.isArray(rawServers)) {
    for (const item of rawServers) {
      if (item && typeof item === 'object') {
        const s = item as Record<string, unknown>
        const cfg = (s.config && typeof s.config === 'object' ? s.config : s) as Record<string, unknown>
        const serverId = String(s.serverId ?? s.id ?? '')
        if (!serverId) continue
        servers.push({
          serverId,
          host: String(s.host ?? cfg.host ?? serverId),
          port: Number(cfg.port ?? 22),
          username: String(cfg.username ?? cfg.user ?? 'root'),
          fingerprint: typeof cfg.fingerprint === 'string' ? cfg.fingerprint : undefined,
          keyPath: typeof cfg.keyPath === 'string' ? cfg.keyPath : undefined,
          lastConnectedAt: typeof s.lastConnectedAt === 'number' ? s.lastConnectedAt : null,
          lastSyncedAt: typeof s.lastSyncedAt === 'number' ? s.lastSyncedAt : null
        })
      }
    }
  } else if (rawServers && typeof rawServers === 'object') {
    for (const [key, val] of Object.entries(rawServers as Record<string, unknown>)) {
      if (!val || typeof val !== 'object') continue
      const s = val as Record<string, unknown>
      const cfg = (s.config && typeof s.config === 'object' ? s.config : s) as Record<string, unknown>
      servers.push({
        serverId: String(s.serverId ?? key),
        host: String(s.host ?? cfg.host ?? key),
        port: Number(cfg.port ?? 22),
        username: String(cfg.username ?? cfg.user ?? 'root'),
        fingerprint: typeof cfg.fingerprint === 'string' ? cfg.fingerprint : undefined,
        keyPath: typeof cfg.keyPath === 'string' ? cfg.keyPath : undefined,
        lastConnectedAt: typeof s.lastConnectedAt === 'number' ? s.lastConnectedAt : null,
        lastSyncedAt: typeof s.lastSyncedAt === 'number' ? s.lastSyncedAt : null
      })
    }
  }
  return { active: active ?? servers[0]?.serverId ?? null, servers }
}

export function createHttpOpsApi(endpoint = '/server-operations/api'): OpsApiClient {
  async function request<T = unknown>(
    action: string,
    data: Record<string, unknown> = {},
    serverId?: string
  ): Promise<T> {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
    const timeoutMs = action === 'overview' ? 32_000 : action === 'overview-cached' ? 5_000 : 25_000
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        cache: 'no-store',
        signal: controller?.signal,
        headers: {
          'content-type': 'application/json',
          'x-server-ops': getClientHeader()
        },
        body: JSON.stringify({ action, data, serverId })
      })
      const parsed = await res.json().catch(() => ({}))
      if (!res.ok) {
        const errMsg =
          parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).error === 'string'
            ? String((parsed as Record<string, unknown>).error)
            : `请求 ${action} 失败（HTTP ${res.status}）`
        throw new Error(errMsg)
      }
      return unwrapPayload<T>(parsed)
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  return {
    request,
    async getConnectionStatus() {
      const raw = await request('connection-status')
      return normalizeConnectionStatus(raw)
    },
    probeFingerprint(host, port) {
      return request<FingerprintProbeResponse>('connection-fingerprint', { host, port })
    },
    async addConnection(input) {
      const raw = await request<Record<string, unknown>>('connection-add', {
        host: input.host,
        port: input.port ?? 22,
        user: input.username,
        username: input.username,
        fingerprint: input.fingerprint,
        ...(input.keyPath ? { keyPath: input.keyPath } : {})
      })
      const status = normalizeConnectionStatus(raw.status ?? raw)
      const installCmd =
        typeof raw.installCommand === 'string'
          ? raw.installCommand
          : typeof raw.instructions === 'string'
            ? raw.instructions
            : typeof raw.command === 'string'
              ? raw.command
              : typeof raw.manualCommand === 'string'
                ? raw.manualCommand
                : undefined
      return {
        status,
        serverId:
          typeof raw.added === 'string'
            ? raw.added
            : typeof raw.serverId === 'string'
              ? raw.serverId
              : status.active ?? undefined,
        needsInstall: Boolean(raw.needsDeploy ?? raw.needsInstall),
        installCommand: installCmd,
        probe: raw.probe as DeployProbeResult | undefined
      }
    },
    async selectConnection(serverId) {
      const raw = await request('connection-select', { serverId })
      return normalizeConnectionStatus(raw)
    },
    async removeConnection(serverId) {
      const raw = await request('connection-remove', { serverId })
      return normalizeConnectionStatus(raw)
    },
    reconnect(serverId) {
      return request<{ ok: boolean }>('connection-reconnect', { serverId }, serverId)
    },
    async getOverviewCached(serverId) {
      try {
        const res = await request<OverviewResponse | { overview?: OverviewResponse | null } | null>(
          'overview-cached',
          {},
          serverId
        )
        if (!res) return null
        if (typeof res === 'object' && 'overview' in res) {
          return res.overview ?? null
        }
        return res as OverviewResponse
      } catch {
        return null
      }
    },
    getOverview(serverId) {
      return request<OverviewResponse>('overview', {}, serverId)
    },
    getServiceInfo(serverId) {
      return request<ServiceInfo>('service-info', {}, serverId)
    },
    getResourceHistory(req, serverId) {
      return request<ResourceHistoryResponse>('resource-history', req as unknown as Record<string, unknown>, serverId)
    },
    getActivityList(req = {}, serverId) {
      return request<ActivityListResponse>('activity-list', req as unknown as Record<string, unknown>, serverId)
    },
    getIncidentDetail(id, serverId) {
      return request<IncidentDetailResponse>('incident-detail', { id }, serverId)
    },
    getReportDetail(req, serverId) {
      return request<ReportDetailResponse>('report-detail', req as Record<string, unknown>, serverId)
    },
    getVaultStatus(serverId) {
      return request<VaultStatusResponse>('vault.status', {}, serverId)
    },
    getSnapshotList(req = {}, serverId) {
      return request<SnapshotListResponse>('snapshot.list', req as unknown as Record<string, unknown>, serverId)
    },
    browseSnapshots(req, serverId) {
      return request<BrowseResponse>('browse', req as unknown as Record<string, unknown>, serverId)
    },
    diffSnapshots(req, serverId) {
      return request<DiffResponse>('diff', req as unknown as Record<string, unknown>, serverId)
    },
    previewRestore(req, serverId) {
      return request<RestorePreviewResponse>('restore.preview', req as unknown as Record<string, unknown>, serverId)
    },
    executeRestore(req, serverId) {
      return request<JobStatus>('restore', req as unknown as Record<string, unknown>, serverId)
    },
    diffRestore(req, serverId) {
      return request<RestoreDiffResponse>('restore.diff', req as unknown as Record<string, unknown>, serverId)
    },
    verifyRestore(req, serverId) {
      return request<JobStatus>('restore.verify', req as unknown as Record<string, unknown>, serverId)
    },
    previewRestoreApply(req, serverId) {
      return request<RestoreApplyPreviewResponse>('restore.apply.preview', req as unknown as Record<string, unknown>, serverId)
    },
    executeRestoreApply(req, serverId) {
      return request<JobStatus>('restore.apply', req as unknown as Record<string, unknown>, serverId)
    },
    tailLogs(req, serverId) {
      return request<LogsTailResponse>('logs.tail', req as unknown as Record<string, unknown>, serverId)
    },
    inspectRuntime(req = {}, serverId) {
      return request<RuntimeInspectResponse>('runtime.inspect', req as unknown as Record<string, unknown>, serverId)
    },
    readSanitizedConfig(req, serverId) {
      return request<ConfigReadResponse>('config.read', req as unknown as Record<string, unknown>, serverId)
    },
    controlService(req, serverId) {
      return request<JobStatus>('service.control', req as unknown as Record<string, unknown>, serverId)
    },
    unlockVault(req, serverId) {
      return request<JobStatus>('vault.unlock', req as unknown as Record<string, unknown>, serverId)
    },
    getAgentRuns(req = {}, serverId) {
      return request<AgentRunsResponse>('agent.runs', req as unknown as Record<string, unknown>, serverId)
    },
    getAgentProposals(req = {}, serverId) {
      return request<AgentProposalsResponse>('agent.proposals', req as unknown as Record<string, unknown>, serverId)
    },
    decideAgentProposal(req, serverId) {
      return request<AgentDecideResponse>('agent.decide', req as unknown as Record<string, unknown>, serverId)
    },
    getOncallConfigStatus(serverId) {
      return request<OncallConfigStatusResponse>('oncall.config.status', {}, serverId)
    },
    triggerSnapshotNow(req = {}, serverId) {
      return request<JobStatus>('snapshot.now', req as unknown as Record<string, unknown>, serverId)
    },
    retryVault(req, serverId) {
      return request<JobStatus>('vault.retry', req as unknown as Record<string, unknown>, serverId)
    },
    getJobStatus(jobId, serverId) {
      return request<JobStatus>('job.status', { jobId }, serverId)
    },
    getJobList(req = {}, serverId) {
      return request<JobListResponse>('job.list', req as unknown as Record<string, unknown>, serverId)
    },
    getAgentModels() {
      return request<AgentModelsResponse>('agent-models')
    },
    setAgentModel(selection) {
      return request<{ selection: ModelSelection | null }>('agent-model', { selection })
    },
    prepareAgentWorkspace(serverId, host) {
      return request<AgentWorkspaceResponse>('agent-workspace', { serverId, host }, serverId)
    }
  }
}

export async function openNativeOpsAgent(
  dshClient: DshClientServices | undefined,
  api: OpsApiClient,
  serverId: string,
  host?: string
): Promise<{ workspaceId?: string; sessionId?: string }> {
  const ws = await api.prepareAgentWorkspace(serverId, host)
  if (dshClient?.sessions?.refresh) {
    await dshClient.sessions.refresh().catch(() => {})
  }
  if (dshClient?.sessions?.create && dshClient?.uiWorkspace?.openSession) {
    const sessionId = await dshClient.sessions.create({
      workspaceId: ws.workspaceId,
      agentPreset: 'server-ops-chat'
    })
    await api.request('agent-workspace-model', { host: ws.host, session: sessionId }, serverId).catch(() => {})
    await dshClient.uiWorkspace.openSession(sessionId)
    return { workspaceId: ws.workspaceId, sessionId }
  }
  if (dshClient?.uiWorkspace?.openWorkspace) {
    await dshClient.uiWorkspace.openWorkspace(ws.workspaceId)
  }
  return { workspaceId: ws.workspaceId }
}

export function createFixtureOpsApi(fixture: UiScenarioFixture): OpsApiClient {
  const serverRecord: ServerConnectionRecord = {
    serverId: fixture.overview.serverId,
    host: fixture.overview.hostname,
    port: 22,
    username: 'ops',
    fingerprint: 'SHA256:exampleFixtureFingerprint0123456789abc',
    lastConnectedAt: fixture.overview.collectedAt,
    lastSyncedAt: fixture.overview.collectedAt
  }

  return {
    async request<T>() {
      return {} as T
    },
    async getConnectionStatus() {
      return { active: serverRecord.serverId, servers: [serverRecord] }
    },
    async probeFingerprint(host, port) {
      return { host, port, fingerprint: 'SHA256:probedExampleFingerprint0123456789' }
    },
    async addConnection() {
      return {
        status: { active: serverRecord.serverId, servers: [serverRecord] },
        serverId: serverRecord.serverId
      }
    },
    async selectConnection() {
      return { active: serverRecord.serverId, servers: [serverRecord] }
    },
    async removeConnection() {
      return { active: null, servers: [] }
    },
    async reconnect() {
      return { ok: true }
    },
    async getOverviewCached() {
      return fixture.overview
    },
    async getOverview() {
      return fixture.overview
    },
    async getServiceInfo() {
      return fixture.serviceInfo
    },
    async getResourceHistory() {
      return fixture.resourceHistory
    },
    async getActivityList() {
      return fixture.activityList
    },
    async getIncidentDetail() {
      if (!fixture.incidentDetail) {
        throw new Error('未找到事件详情')
      }
      return fixture.incidentDetail
    },
    async getReportDetail() {
      if (!fixture.reportDetail) {
        throw new Error('未找到日报详情')
      }
      return fixture.reportDetail
    },
    async getVaultStatus() {
      return fixture.vaultStatus
    },
    async getSnapshotList() {
      return fixture.snapshotList
    },
    async browseSnapshots() {
      return fixture.browse
    },
    async diffSnapshots() {
      return fixture.diff
    },
    async previewRestore() {
      if (!fixture.restorePreview) {
        throw new Error('当前场景无恢复预览')
      }
      return fixture.restorePreview
    },
    async executeRestore() {
      return fixture.jobs[0] ?? {
        jobId: 'job-restore-fixture',
        kind: 'restore',
        state: 'queued',
        createdAt: Math.floor(Date.now() / 1000)
      }
    },
    async diffRestore(req) {
      return {
        jobId: req.jobId,
        relPath: req.relPath,
        targetPath: req.targetPath,
        restoredPath: `/var/lib/server-ops-agent-root/restores/${req.jobId}/files/${req.relPath}`,
        restoredSha256: 'a'.repeat(64),
        targetSha256: 'b'.repeat(64),
        targetExists: true,
        identical: false,
        unifiedDiff: `--- live:${req.targetPath}\n+++ restored:${req.relPath}\n@@ -1 +1 @@\n-old\n+new`,
        addedLines: 1,
        removedLines: 1,
        totalBytes: 80,
        returnedBytes: 80,
        omittedLines: 0,
        truncated: false,
        redactedCount: 0
      }
    },
    async verifyRestore() {
      return {
        jobId: 'job-verify-fixture',
        kind: 'verify',
        state: 'done',
        createdAt: Math.floor(Date.now() / 1000),
        result: { verified: true, verifyType: 'auto', sha256: 'a'.repeat(64) }
      }
    },
    async previewRestoreApply(req) {
      return {
        confirmToken: 'app_fixture_token_0123456789abcdef',
        expiresAt: Math.floor(Date.now() / 1000) + 900,
        restoreJobId: req.restoreJobId,
        relPath: req.relPath,
        targetPath: req.targetPath,
        restoredPath: `/var/lib/server-ops-agent-root/restores/${req.restoreJobId}/files/${req.relPath}`,
        rollbackBackupPath: `/var/lib/server-ops-agent-root/restores/${req.restoreJobId}/rollback-orig/${req.relPath}`,
        restoredSha256: 'a'.repeat(64),
        targetSha256: 'b'.repeat(64),
        targetExists: true,
        identical: false,
        unifiedDiff: `--- live:${req.targetPath}\n+++ restored:${req.relPath}\n@@ -1 +1 @@\n-old\n+new`,
        addedLines: 1,
        removedLines: 1,
        truncated: false,
        omittedLines: 0,
        redactedCount: 0,
        verifyType: req.verifyType ?? 'auto',
        ...(req.reloadUnit ? { reloadUnit: req.reloadUnit } : {}),
        ...(req.probeUrl ? { probeUrl: req.probeUrl } : {}),
        availableSpaceBytes: 20 * 1024 ** 3,
        spaceCheckPassed: true,
        warnings: ['覆盖前原线上文件将自动备份至 rollback-orig/（保留原属主与权限）。']
      }
    },
    async executeRestoreApply() {
      return {
        jobId: 'job-apply-fixture',
        kind: 'restore-apply',
        state: 'done',
        createdAt: Math.floor(Date.now() / 1000),
        result: { applied: true, rolledBack: false }
      }
    },
    async tailLogs(req) {
      return {
        source: req.unit ?? req.container ?? req.logPath ?? 'fixture',
        lines: ['2026-11-29T10:00:00Z INFO service healthy'],
        lineCount: 1,
        totalLines: 1,
        omittedLines: 0,
        totalBytes: 42,
        returnedBytes: 42,
        truncated: false,
        redactedCount: 0
      }
    },
    async inspectRuntime() {
      return {
        collectedAt: Math.floor(Date.now() / 1000),
        processes: [],
        ports: [],
        units: [],
        redactedCount: 0,
        truncated: false
      }
    },
    async readSanitizedConfig(req) {
      return {
        path: req.path,
        content: '# sanitized fixture config\n',
        sha256: 'c'.repeat(64),
        totalBytes: 27,
        returnedBytes: 27,
        omittedLines: 0,
        truncated: false,
        redactedCount: 0
      }
    },
    async controlService() {
      return {
        jobId: 'job-svc-fixture',
        kind: 'service-control',
        state: 'done',
        createdAt: Math.floor(Date.now() / 1000),
        result: { executed: true }
      }
    },
    async unlockVault() {
      return {
        jobId: 'job-unlock-fixture',
        kind: 'vault-unlock',
        state: 'done',
        createdAt: Math.floor(Date.now() / 1000),
        result: { unlocked: true }
      }
    },
    async getAgentRuns() {
      return {
        runs: [],
        budget: {
          dayKey: '2026-11-29',
          runsToday: 0,
          maxDailyRuns: 30,
          tokensToday: 0,
          maxDailyTokens: 200000,
          exhausted: false
        },
        pendingProposals: 0
      }
    },
    async getAgentProposals() {
      return { proposals: [], pendingCount: 0 }
    },
    async decideAgentProposal(req) {
      return {
        proposal: {
          id: req.proposalId,
          host: serverRecord.host,
          level: 'L2',
          action: 'service.control',
          target: 'nginx.service',
          params: {},
          title: 'L2 提案',
          rationale: 'fixture',
          status: req.decision === 'approve' ? 'approved' : 'rejected',
          createdAt: Math.floor(Date.now() / 1000),
          decidedAt: Math.floor(Date.now() / 1000),
          decidedBy: 'admin',
          decisionNote: req.note ?? null,
          schemaVersion: 1
        }
      }
    },
    async getOncallConfigStatus() {
      return {
        schemaVersion: 1,
        rulesPath: '/etc/server-ops-agent/rules.yaml',
        rulesExists: true,
        rules: {
          enabled: true,
          l0: { enabled: true, maxStepsPerRun: 6 },
          l1: {
            restorePurgeExpired: false,
            vaultUnlockStaleAndRetry: { enabled: false, minLockAgeSec: 7200, allowVaults: [] },
            serviceRestartAllowlisted: { enabled: false, allowUnits: [], allowContainers: [] },
            backupSnapshotNow: { enabled: false, allowVaults: [] }
          },
          guardrails: { cooldownSec: 1800, maxConsecutiveFailures: 2, failureWindowSec: 86400 },
          budget: { timezone: 'Asia/Shanghai', maxDailyRuns: 30, maxDailyTokens: 200000 },
          morningReportEnhancement: true
        },
        llmConfigured: false,
        llmModel: null,
        llmBaseUrl: null,
        notifierConfigured: false,
        budget: {
          dayKey: '2026-11-29',
          runsToday: 0,
          maxDailyRuns: 30,
          tokensToday: 0,
          maxDailyTokens: 200000,
          exhausted: false
        }
      }
    },
    async triggerSnapshotNow() {
      return {
        jobId: 'job-snapshot-fixture',
        kind: 'snapshot',
        state: 'queued',
        createdAt: Math.floor(Date.now() / 1000)
      }
    },
    async retryVault() {
      return {
        jobId: 'job-retry-fixture',
        kind: 'vault-retry',
        state: 'queued',
        createdAt: Math.floor(Date.now() / 1000)
      }
    },
    async getJobStatus(jobId) {
      return (
        fixture.jobs.find((j) => j.jobId === jobId) ?? {
          jobId,
          kind: 'restore',
          state: 'done',
          createdAt: Math.floor(Date.now() / 1000)
        }
      )
    },
    async getJobList() {
      return { jobs: fixture.jobs }
    },
    async getAgentModels() {
      return {
        providers: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' }] }],
        default: { provider: 'deepseek', model: 'deepseek-reasoner' },
        selection: null
      }
    },
    async setAgentModel(selection) {
      return { selection }
    },
    async prepareAgentWorkspace(serverId, host) {
      return {
        workspaceId: `ws-${serverId}`,
        cwd: `/tmp/server-ops/${serverId}`,
        host: host ?? serverRecord.host,
        serverId
      }
    }
  }
}
