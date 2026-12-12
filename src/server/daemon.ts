import { validateOncallMeta, validateCachePruneRequest } from '../shared/protocol.js'
import { execFileSync } from 'node:child_process'
import { chmodSync, chownSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import {
  type ActivityListRequest,
  type AgentDecideRequest,
  type AgentDecideResponse,
  type AgentObservationsResponse,
  type AgentProposalsRequest,
  type AgentProposalsResponse,
  type AgentRunRecord,
  type AgentRunsRequest,
  type AgentRunsResponse,
  type BrowseRequest,
  type ConfigReadRequest,
  type DiffRequest,
  type IncidentDetailRequest,
  type JobListRequest,
  type JobStatus,
  type JobStatusRequest,
  type LogsTailRequest,
  MAX_REQUEST_BYTES,
  MAX_RESPONSE_BYTES,
  type OncallBudgetStatus,
  type OncallConfigStatusResponse,
  PACKAGE_NAME,
  PACKAGE_VERSION,
  PROTOCOL_VERSION,
  type ReportDetailRequest,
  type ResourceHistoryRequest,
  type RestoreApplyPreviewRequest,
  type RestoreApplyRequest,
  type RestoreDiffRequest,
  type RestoreDiffResponse,
  type RestorePreviewRequest,
  type RestoreRequest,
  type RestoreVerifyRequest,
  type RpcRequest,
  type RpcResponse,
  type RuntimeInspectRequest,
  type ServiceControlRequest,
  type ServiceInfo,
  type SnapshotListRequest,
  type SnapshotNowRequest,
  type SocketChannel,
  socketForVerb,
  validateRequest,
  type VaultRetryRequest,
  type VaultUnlockRequest
} from '../shared/protocol.js'
import { formatCalendarDayKey } from '../shared/rules.js'
import { BackupCatalogManager } from './backup/index.js'
import { JobManager } from './jobs.js'
import { type HostIdentity, nowSec, ServerLedger } from './ledger.js'
import { loadRulesFromDisk } from './oncall/runner.js'
import { type LoadedProfile, loadProfile } from './profile-loader.js'
import { hostUptimeSec, OpsSampler, type ProbeRunner } from './sampler.js'

export interface DaemonOptions {
  stateDir?: string
  rootStateDir?: string
  runtimeDir?: string
  profilePath?: string
  rulesPath?: string
  catalogRoot?: string
  jobsDir?: string
  resultsDir?: string
  restoreRoot?: string
  probesDir?: string
  machineId?: string
  configuredHost?: string
  hostname?: string
  serverId?: string
  probeScriptPath?: string
  inspectScriptPath?: string
  probeRunner?: ProbeRunner
  minRestoreFreeBytes?: number
  autoStartSampler?: boolean
  readGroupName?: string
  adminGroupName?: string
  nowFn?: () => number
}

function resolveGroupId(groupName: string): number | null {
  try {
    const out = execFileSync('getent', ['group', groupName], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    const parts = out.trim().split(':')
    const gid = Number.parseInt(parts[2] ?? '', 10)
    return Number.isInteger(gid) && gid >= 0 ? gid : null
  } catch {
    return null
  }
}

export class ServerOpsDaemon {
  readonly stateDir: string
  readonly runtimeDir: string
  readonly readSocketPath: string
  readonly adminSocketPath: string
  readonly loadedProfile: LoadedProfile
  readonly ledger: ServerLedger
  readonly identity: HostIdentity
  readonly backupManager: BackupCatalogManager
  readonly jobManager: JobManager
  readonly sampler: OpsSampler
  readonly startedAt: number

  private readonly nowFn: () => number
  private readonly readGroupName: string
  private readonly adminGroupName: string
  private readonly restoreRoot: string
  private readonly rulesPath: string
  private readonly inspectScriptPath?: string
  private readServer: net.Server | null = null
  private adminServer: net.Server | null = null

  constructor(options: DaemonOptions = {}) {
    this.nowFn = options.nowFn ?? nowSec
    this.startedAt = this.nowFn()
    this.stateDir = options.stateDir ?? process.env.SERVER_OPS_STATE ?? '/var/lib/server-ops-agent'
    this.runtimeDir = options.runtimeDir ?? process.env.SERVER_OPS_RUNTIME ?? '/run/server-ops-agent'
    this.readSocketPath = path.join(this.runtimeDir, 'read.sock')
    this.adminSocketPath = path.join(this.runtimeDir, 'admin.sock')
    this.readGroupName = options.readGroupName ?? process.env.SERVER_OPS_READ_GROUP ?? 'server-ops-read'
    this.adminGroupName = options.adminGroupName ?? process.env.SERVER_OPS_ADMIN_GROUP ?? 'server-ops-admin'

    mkdirSync(this.stateDir, { recursive: true, mode: 0o750 })
    mkdirSync(this.runtimeDir, { recursive: true, mode: 0o750 })

    this.loadedProfile = loadProfile({ profilePath: options.profilePath })
    this.ledger = new ServerLedger(this.stateDir)
    this.identity = this.ledger.ensureHostIdentity({
      machineId: options.machineId,
      configuredHost:
        options.configuredHost ?? this.loadedProfile.profile.hostId ?? process.env.SERVER_OPS_HOST_ID,
      hostname: options.hostname,
      serverId: options.serverId
    })

    const rootStateDir =
      options.rootStateDir ?? process.env.SERVER_OPS_ROOT_STATE ?? '/var/lib/server-ops-agent-root'
    const profileDataDir = this.loadedProfile.profile.storage?.dataDir
    const dataRoot = profileDataDir ?? rootStateDir
    const catalogRoot =
      options.catalogRoot ?? process.env.SERVER_OPS_CATALOG ?? path.join(dataRoot, 'catalog')
    const jobsDir = options.jobsDir ?? process.env.SERVER_OPS_JOBS ?? path.join(this.stateDir, 'jobs')
    const resultsDir =
      options.resultsDir ?? process.env.SERVER_OPS_RESULTS ?? path.join(rootStateDir, 'results')
    const restoreRoot =
      options.restoreRoot ?? process.env.SERVER_OPS_RESTORES ?? path.join(dataRoot, 'restores')
    this.restoreRoot = restoreRoot
    this.rulesPath = options.rulesPath ?? process.env.SERVER_OPS_RULES ?? '/etc/server-ops-agent/rules.yaml'
    this.inspectScriptPath = options.inspectScriptPath
    const probesDir =
      options.probesDir ?? process.env.SERVER_OPS_PROBES_DIR ?? path.join(rootStateDir, 'probes')

    this.backupManager = new BackupCatalogManager(this.loadedProfile.profile.vaults, catalogRoot)
    this.jobManager = new JobManager({
      jobsDir,
      resultsDir,
      restoreRoot,
      ledger: this.ledger,
      backupManager: this.backupManager,
      minFreeBytes: options.minRestoreFreeBytes,
      nowFn: this.nowFn
    })
    this.sampler = new OpsSampler({
      ledger: this.ledger,
      identity: this.identity,
      profile: this.loadedProfile.profile,
      backupManager: this.backupManager,
      probeScriptPath: options.probeScriptPath,
      probesDir,
      probeRunner: options.probeRunner,
      nowFn: this.nowFn
    })

    if (options.autoStartSampler) {
      this.sampler.start()
    }
  }

  getServiceInfo(): ServiceInfo {
    return {
      service: PACKAGE_NAME,
      version: PACKAGE_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      node: process.version,
      ok: true,
      serverId: this.identity.serverId,
      hostname: this.identity.hostname,
      platform: process.platform,
      arch: process.arch,
      uptimeSec: hostUptimeSec(),
      capabilities: this.sampler.getCapabilities(),
      profileHash: this.loadedProfile.profileHash,
      daemonStartedAt: this.startedAt
    }
  }

  async start(): Promise<void> {
    this.readServer = await this.listenSocket(this.readSocketPath, 'read', this.readGroupName)
    this.adminServer = await this.listenSocket(this.adminSocketPath, 'admin', this.adminGroupName)
  }

  async close(): Promise<void> {
    this.sampler.stop()
    await Promise.all([
      this.closeServer(this.readServer),
      this.closeServer(this.adminServer)
    ])
    this.readServer = null
    this.adminServer = null
    rmSync(this.readSocketPath, { force: true })
    rmSync(this.adminSocketPath, { force: true })
    this.ledger.close()
  }

  private closeServer(server: net.Server | null): Promise<void> {
    if (!server) return Promise.resolve()
    return new Promise((resolve) => {
      server.close(() => resolve())
    })
  }

  private async listenSocket(
    socketPath: string,
    channel: SocketChannel,
    groupName: string
  ): Promise<net.Server> {
    rmSync(socketPath, { force: true })
    const server = net.createServer((conn) => {
      this.handleConnection(conn, channel)
    })

    // Prevent any world-accessible window between bind() and chmod(0o660)
    const prevUmask = process.umask(0o077)
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(socketPath, () => {
          server.off('error', reject)
          resolve()
        })
      })
    } finally {
      process.umask(prevUmask)
    }

    try {
      const gid = resolveGroupId(groupName)
      if (gid !== null) {
        chownSync(socketPath, -1, gid)
      }
    } catch {
      // Non-fatal in dev/test environments where system groups are absent
    }
    chmodSync(socketPath, 0o660)
    return server
  }

  private handleConnection(conn: net.Socket, channel: SocketChannel): void {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let handled = false

    const sendResponse = (resp: RpcResponse) => {
      if (handled || conn.destroyed) return
      handled = true
      let encoded = `${JSON.stringify(resp)}\n`
      if (Buffer.byteLength(encoded, 'utf8') > MAX_RESPONSE_BYTES) {
        encoded = `${JSON.stringify({
          ok: false,
          protocolVersion: PROTOCOL_VERSION,
          ...(resp.requestId ? { requestId: resp.requestId } : {}),
          error: `Response exceeds MAX_RESPONSE_BYTES (${MAX_RESPONSE_BYTES})`,
          errorCode: 'RESPONSE_TOO_LARGE'
        } satisfies RpcResponse)}\n`
      }
      conn.end(encoded)
    }

    conn.setTimeout(15_000, () => {
      sendResponse({
        ok: false,
        protocolVersion: PROTOCOL_VERSION,
        error: 'Request read timed out',
        errorCode: 'TIMEOUT'
      })
    })

    conn.on('data', (chunk: Buffer) => {
      if (handled) return
      totalBytes += chunk.length
      if (totalBytes > MAX_REQUEST_BYTES + 1) {
        sendResponse({
          ok: false,
          protocolVersion: PROTOCOL_VERSION,
          error: `Request exceeds MAX_REQUEST_BYTES (${MAX_REQUEST_BYTES})`,
          errorCode: 'REQUEST_TOO_LARGE'
        })
        return
      }
      chunks.push(chunk)
      const nlIdx = chunk.indexOf(0x0a) // '\n'
      if (nlIdx !== -1) {
        const buf = Buffer.concat(chunks)
        const lineEnd = buf.indexOf(0x0a)
        const lineBuf = buf.subarray(0, lineEnd)
        if (lineBuf.length > MAX_REQUEST_BYTES) {
          sendResponse({
            ok: false,
            protocolVersion: PROTOCOL_VERSION,
            error: `Request exceeds MAX_REQUEST_BYTES (${MAX_REQUEST_BYTES})`,
            errorCode: 'REQUEST_TOO_LARGE'
          })
          return
        }
        const resp = this.dispatchLine(lineBuf.toString('utf8'), channel)
        sendResponse(resp)
      }
    })

    conn.on('end', () => {
      if (handled) return
      if (totalBytes === 0) {
        sendResponse({
          ok: false,
          protocolVersion: PROTOCOL_VERSION,
          error: 'Empty RPC request',
          errorCode: 'INVALID_REQUEST'
        })
        return
      }
      const line = Buffer.concat(chunks).toString('utf8').trim()
      sendResponse(this.dispatchLine(line, channel))
    })

    conn.on('error', () => {
      conn.destroy()
    })
  }

  dispatchLine(line: string, channel: SocketChannel): RpcResponse {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return {
        ok: false,
        protocolVersion: PROTOCOL_VERSION,
        error: 'Invalid JSON request',
        errorCode: 'INVALID_JSON'
      }
    }

    // Enforce socket channel isolation BEFORE payload schema validation so unauthorized callers
    // always receive FORBIDDEN_SOCKET rather than payload schema hints.
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>
      if (typeof rec.action === 'string') {
        let expectedEarly: SocketChannel | null = null
        try {
          expectedEarly = socketForVerb(rec.action)
        } catch {
          expectedEarly = null
        }
        if (expectedEarly !== null && expectedEarly !== channel) {
          const requestId = typeof rec.requestId === 'string' ? rec.requestId : undefined
          return {
            ok: false,
            protocolVersion: PROTOCOL_VERSION,
            ...(requestId ? { requestId } : {}),
            error: `Action "${rec.action}" is not allowed on ${channel}.sock (requires ${expectedEarly}.sock)`,
            errorCode: 'FORBIDDEN_SOCKET'
          }
        }
      }
    }

    let req: RpcRequest
    try {
      req = validateRequest(parsed)
    } catch (error) {
      const requestId =
        parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).requestId === 'string'
          ? ((parsed as Record<string, unknown>).requestId as string)
          : undefined
      return {
        ok: false,
        protocolVersion: PROTOCOL_VERSION,
        ...(requestId ? { requestId } : {}),
        error: error instanceof Error ? error.message : String(error),
        errorCode: 'INVALID_REQUEST'
      }
    }

    const expectedChannel = socketForVerb(req.action)
    if (expectedChannel !== channel) {
      return {
        ok: false,
        protocolVersion: PROTOCOL_VERSION,
        ...(req.requestId ? { requestId: req.requestId } : {}),
        error: `Action "${req.action}" is not allowed on ${channel}.sock (requires ${expectedChannel}.sock)`,
        errorCode: 'FORBIDDEN_SOCKET'
      }
    }

    try {
      const data = this.executeVerb(req)
      return {
        ok: true,
        protocolVersion: PROTOCOL_VERSION,
        ...(req.requestId ? { requestId: req.requestId } : {}),
        data
      }
    } catch (error) {
      return {
        ok: false,
        protocolVersion: PROTOCOL_VERSION,
        ...(req.requestId ? { requestId: req.requestId } : {}),
        error: error instanceof Error ? error.message : String(error),
        errorCode: 'EXECUTION_ERROR'
      }
    }
  }

  private executeVerb(req: RpcRequest): unknown {
    const host = this.identity.hostId
    const data = req.data

    if (data.serverId !== undefined && data.serverId !== this.identity.serverId) {
      throw new Error('serverId mismatch with local daemon identity')
    }

    switch (req.action) {
      case 'service-info':
        return this.getServiceInfo()

      case 'overview': {
        const base = this.sampler.getLatestOverview()
        const { rules } = loadRulesFromDisk(this.rulesPath)
        const llmConfigured = this.ledger.getOncallMeta(host)?.llmConfigured ??
          (this.ledger.queryAgentRuns(host, { limit: 1 })[0]?.mode === 'llm')
        const oncallSummary = this.ledger.getOncallOverviewSummary(host, rules, llmConfigured, this.nowFn())
        return {
          ...base,
          oncallSummary
        }
      }

      case 'resource-history':
        return this.ledger.queryResourceHistory(
          host,
          data as unknown as ResourceHistoryRequest,
          this.loadedProfile.profile.sampleIntervalSec,
          this.nowFn()
        )

      case 'activity-list':
        return this.ledger.queryActivityList(host, data as unknown as ActivityListRequest)

      case 'incident-detail': {
        const id = (data as unknown as IncidentDetailRequest).id
        if (typeof id !== 'string' || !id) throw new Error('incident-detail requires id')
        const detail = this.ledger.queryIncidentDetail(host, id)
        if (!detail) throw new Error(`Incident not found: ${id}`)
        return detail
      }

      case 'report-detail': {
        const detail = this.ledger.queryReportDetail(host, data as unknown as ReportDetailRequest)
        if (!detail) throw new Error('Requested daily report not found')
        return this.backupManager.withVerification(detail)
      }

      case 'agent-observations': {
        const overview = this.sampler.getLatestOverview()
        const recent = this.ledger.queryActivityList(host, { kind: 'alert', limit: 10 }).items
        const response: AgentObservationsResponse = {
          serverId: this.identity.serverId,
          hostname: this.identity.hostname,
          collectedAt: overview.collectedAt,
          overview,
          recentIncidents: recent,
          ...(overview.todayReport ? { latestReport: overview.todayReport } : {})
        }
        return response
      }

      case 'agent-record': {
        const id = (data.recordId ?? data.id) as unknown
        if (typeof id !== 'string' || !id) throw new Error('agent-record requires recordId')
        return this.ledger.queryAgentRecord(host, id)
      }

      case 'vault.status':
        return this.backupManager.getVaultStatus(this.nowFn())

      case 'snapshot.list':
        return this.backupManager.listSnapshots(data as unknown as SnapshotListRequest)

      case 'browse':
        return this.backupManager.browse(data as unknown as BrowseRequest)

      case 'diff':
        return this.backupManager.diff(data as unknown as DiffRequest)

      case 'job.status': {
        const jobId = (data as unknown as JobStatusRequest).jobId
        const status = this.jobManager.getJobStatus(jobId)
        if (!status) throw new Error(`Job not found: ${jobId}`)
        return status
      }

      case 'job.list':
        return this.jobManager.listJobs(data as unknown as JobListRequest)

      case 'logs.tail':
        return this.runReadonlyInspect('logs.tail', data as unknown as LogsTailRequest)

      case 'runtime.inspect':
        return this.runReadonlyInspect('runtime.inspect', data as unknown as RuntimeInspectRequest)

      case 'config.read':
        return this.runReadonlyInspect('config.read', data as unknown as ConfigReadRequest)

      case 'restore.diff':
        return this.runReadonlyInspect('restore.diff', data as unknown as RestoreDiffRequest)

      case 'agent.runs': {
        const reqData = data as unknown as AgentRunsRequest
        const { rules } = loadRulesFromDisk(this.rulesPath)
        const nowTs = this.nowFn()
        const dayKey = formatCalendarDayKey(nowTs, rules.budget.timezone)
        const usage = this.ledger.getDailyBudgetUsage(host, dayKey)
        const budget: OncallBudgetStatus = {
          dayKey,
          runsToday: usage.runs,
          maxDailyRuns: rules.budget.maxDailyRuns,
          tokensToday: usage.tokens,
          maxDailyTokens: rules.budget.maxDailyTokens,
          exhausted: usage.runs >= rules.budget.maxDailyRuns || usage.tokens >= rules.budget.maxDailyTokens
        }
        const runs = this.ledger.queryAgentRuns(host, {
          limit: reqData.limit,
          status: reqData.status
        })
        const { pendingCount } = this.ledger.queryAgentProposals(host, { status: 'pending', limit: 1 })
        return {
          runs,
          budget,
          pendingProposals: pendingCount
        } satisfies AgentRunsResponse
      }

      case 'agent.proposals': {
        const reqData = data as unknown as AgentProposalsRequest
        return this.ledger.queryAgentProposals(host, {
          status: reqData.status,
          limit: reqData.limit
        }) satisfies AgentProposalsResponse
      }

      case 'oncall.config.status': {
        const { rules, exists, error } = loadRulesFromDisk(this.rulesPath)
        const nowTs = this.nowFn()
        const dayKey = formatCalendarDayKey(nowTs, rules.budget.timezone)
        const usage = this.ledger.getDailyBudgetUsage(host, dayKey)
        const meta = this.ledger.getOncallMeta(host)
        const llmConfigured = meta?.llmConfigured ?? (this.ledger.queryAgentRuns(host, { limit: 1 })[0]?.mode === 'llm')
        return {
          schemaVersion: 1,
          rulesPath: this.rulesPath,
          rulesExists: exists,
          ...(error ? { rulesError: error } : {}),
          rules: rules as unknown as Record<string, unknown>,
          llmConfigured,
          llmModel: meta?.llmModel ?? null,
          llmBaseUrl: meta?.llmBaseUrl ?? null,
          notifierConfigured: meta?.notifierConfigured ?? false,
          budget: {
            dayKey,
            runsToday: usage.runs,
            maxDailyRuns: rules.budget.maxDailyRuns,
            tokensToday: usage.tokens,
            maxDailyTokens: rules.budget.maxDailyTokens,
            exhausted: usage.runs >= rules.budget.maxDailyRuns || usage.tokens >= rules.budget.maxDailyTokens
          }
        } satisfies OncallConfigStatusResponse
      }

      case 'backup.advise':
        return this.runBackupAdvisor(data)

      // Admin verbs (only reachable via admin.sock)
      case 'restore.preview':
        return this.jobManager.createRestorePreview(
          data as unknown as RestorePreviewRequest,
          req.requestId
        )

      case 'restore':
        return this.jobManager.submitRestore(data as unknown as RestoreRequest, req.requestId)

      case 'restore.verify':
        return this.jobManager.submitRestoreVerify(data as unknown as RestoreVerifyRequest, req.requestId)

      case 'restore.apply.preview': {
        const previewReq = data as unknown as RestoreApplyPreviewRequest
        const diff = this.runReadonlyInspect('restore.diff', {
          jobId: previewReq.restoreJobId,
          relPath: previewReq.relPath,
          targetPath: previewReq.targetPath
        }) as RestoreDiffResponse
        return this.jobManager.createRestoreApplyPreview(previewReq, diff, req.requestId)
      }

      case 'restore.apply':
        return this.jobManager.submitRestoreApply(data as unknown as RestoreApplyRequest, req.requestId)

      case 'cache.prune':
        return this.jobManager.submitCachePrune(validateCachePruneRequest(data), req.requestId)

      case 'restore.purge_expired':
        return this.jobManager.submitPurgeExpiredRestores(req.requestId, data.origin === 'oncall-l1' ? data.origin : undefined)

      case 'snapshot.now':
        return this.jobManager.submitSnapshotNow(data as unknown as SnapshotNowRequest, req.requestId)

      case 'vault.retry':
        return this.jobManager.submitVaultRetry(data as unknown as VaultRetryRequest, req.requestId)

      case 'vault.unlock':
        return this.jobManager.submitVaultUnlock(data as unknown as VaultUnlockRequest, req.requestId)

      case 'service.control':
        return this.jobManager.submitServiceControl(data as unknown as ServiceControlRequest, req.requestId)

      case 'agent.decide': {
        const decideReq = data as unknown as AgentDecideRequest
        const existing = this.ledger.getAgentProposal(host, decideReq.proposalId)
        if (!existing) {
          throw new Error(`Proposal not found: ${decideReq.proposalId}`)
        }
        if (existing.status !== 'pending') {
          throw new Error(`Proposal ${decideReq.proposalId} is already ${existing.status}`)
        }

        let job: JobStatus | undefined
        if (decideReq.decision === 'approve') {
          if (existing.action === 'service.control') {
            const { targetType, operation } = existing.params
            if ((targetType !== 'container' && targetType !== 'systemd') ||
                (operation !== 'restart' && operation !== 'reload')) throw new Error('Incomplete service proposal')
            job = this.jobManager.submitServiceControl(
              {
                targetType,
                target: String(existing.params.target ?? existing.target),
                operation,
                reason: `L2 approved (${existing.id})`
              },
              req.requestId
            )
          } else if (existing.action === 'vault.unlock') {
            job = this.jobManager.submitVaultUnlock(
              {
                vaultId: String(existing.params.vaultId ?? existing.target),
                retryAfterUnlock: Boolean(existing.params.retryAfterUnlock ?? true)
              },
              req.requestId
            )
          } else if (existing.action === 'snapshot.now') {
            job = this.jobManager.submitSnapshotNow(
              {
                vaultId: typeof existing.params.vaultId === 'string' ? existing.params.vaultId : undefined,
                label: 'l2-approved'
              },
              req.requestId
            )
          } else if (existing.action === 'vault.retry') {
            job = this.jobManager.submitVaultRetry(
              { vaultId: String(existing.params.vaultId ?? existing.target) },
              req.requestId
            )
          } else if (existing.action === 'cache.prune') {
            const { preset, mode } = validateCachePruneRequest(existing.params)
            job = this.jobManager.submitCachePrune({ preset, mode }, req.requestId)
          } else if (existing.action === 'restore.purge_expired') {
            job = this.jobManager.submitPurgeExpiredRestores(req.requestId)
          }
        }

        const updated = this.ledger.decideAgentProposal(host, {
          id: decideReq.proposalId,
          decision: decideReq.decision,
          actor: decideReq.actor ?? 'admin',
          note: decideReq.note,
          jobId: job?.jobId ?? null,
          nowTs: this.nowFn()
        })
        return {
          proposal: updated,
          ...(job ? { job } : {})
        } satisfies AgentDecideResponse
      }

      case 'oncall.meta.report':
        this.ledger.recordOncallMeta(host, validateOncallMeta(data))
        return { recorded: true }

      case 'agent.run.record': {
        const rec = data as unknown as AgentRunRecord
        return this.ledger.recordAgentRun({
          id: String(rec.id),
          host,
          triggerKind: rec.triggerKind,
          triggerRef: rec.triggerRef ?? null,
          status: rec.status,
          mode: rec.mode,
          startedAt: Number(rec.startedAt ?? this.nowFn()),
          finishedAt: rec.finishedAt != null ? Number(rec.finishedAt) : this.nowFn(),
          stepsUsed: Number(rec.stepsUsed ?? 0),
          tokensUsed: Number(rec.tokensUsed ?? 0),
          summary: String(rec.summary ?? ''),
          evidence: rec.evidence ?? null,
          dayKey: String(rec.dayKey ?? formatCalendarDayKey(this.nowFn()))
        })
      }

      case 'agent.proposal.create': {
        return this.ledger.createAgentProposal({
          runId: typeof data.runId === 'string' ? data.runId : null,
          host,
          action: String(data.action ?? ''),
          target: String(data.target ?? ''),
          params: (data.params && typeof data.params === 'object' ? (data.params as Record<string, unknown>) : {}),
          title: String(data.title ?? ''),
          rationale: String(data.rationale ?? ''),
          createdAt: typeof data.createdAt === 'number' ? data.createdAt : this.nowFn()
        })
      }

      case 'agent.cooldown.record': {
        const mode = data.mode === 'get' ? 'get' : 'record'
        const act = String(data.action ?? '')
        const tgt = String(data.target ?? '')
        if (mode === 'get') {
          return { cooldown: this.ledger.getActionCooldown(host, act, tgt) }
        }
        const { rules } = loadRulesFromDisk(this.rulesPath)
        const outcome = data.outcome ?? (typeof data.ok === 'boolean' ? (data.ok ? 'ok' : 'failed') : null)
        if (outcome !== 'ok' && outcome !== 'failed' && outcome !== 'unknown') throw new Error('Invalid action outcome')
        const state = this.ledger.recordActionOutcome(
          host,
          act,
          tgt,
          outcome,
          typeof data.ts === 'number' ? data.ts : this.nowFn(),
          rules.guardrails.failureWindowSec
        )
        return { cooldown: state }
      }
    }
  }

  private resolveInspectScript(): string {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const candidates = [
      this.inspectScriptPath,
      process.env.SERVER_OPS_INSPECT_SCRIPT,
      path.resolve(here, 'probes/readonly-inspect.py'),
      path.resolve(here, '../../linux/probes/readonly-inspect.py'),
      '/opt/server-ops-agent/current/probes/readonly-inspect.py'
    ].filter((p): p is string => Boolean(p))
    const found = candidates.find((p) => existsSync(p))
    if (!found) {
      throw new Error('readonly-inspect.py probe script not found')
    }
    return found
  }

  private runReadonlyInspect(action: string, data: unknown): unknown {
    const script = this.resolveInspectScript()
    const allowRoots: string[] = []
    if (this.loadedProfile.profile.caddyfilePath) {
      allowRoots.push(this.loadedProfile.profile.caddyfilePath)
      allowRoots.push(path.dirname(this.loadedProfile.profile.caddyfilePath))
    }
    for (const d of this.loadedProfile.profile.watchDirs ?? []) {
      allowRoots.push(d)
    }
    const stdout = execFileSync('/usr/bin/python3', ['-I', script], {
      input: JSON.stringify({ action, data, allowRoots }),
      env: {
        ...process.env,
        SERVER_OPS_RESTORE_ROOT: this.restoreRoot
      },
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 2 * 1024 * 1024
    })
    const parsed = JSON.parse(stdout.trim()) as { ok?: boolean; data?: unknown; error?: string }
    if (!parsed.ok) {
      throw new Error(parsed.error || `readonly-inspect ${action} failed`)
    }
    return parsed.data
  }

  private runBackupAdvisor(data: Record<string, unknown>): unknown {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const candidates = [
      process.env.SERVER_OPS_ADVISOR_SCRIPT,
      path.resolve(here, 'probes/backup-advisor.py'),
      path.resolve(here, '../../linux/probes/backup-advisor.py'),
      '/opt/server-ops-agent/current/probes/backup-advisor.py'
    ].filter((p): p is string => Boolean(p))
    const script = candidates.find((p) => existsSync(p))
    if (!script) {
      throw new Error('backup-advisor.py probe script not found')
    }
    const configuredSources = Array.isArray(data.configuredSources)
      ? data.configuredSources
      : (this.loadedProfile.profile.watchDirs ?? [])
    const stdout = execFileSync('/usr/bin/python3', ['-I', script], {
      input: JSON.stringify({ ...data, configuredSources }),
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 2 * 1024 * 1024
    })
    const parsed = JSON.parse(stdout.trim()) as { ok?: boolean; data?: unknown; error?: string }
    if (!parsed.ok) {
      throw new Error(parsed.error || 'backup-advisor failed')
    }
    return parsed.data
  }
}
