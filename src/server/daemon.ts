import { execFileSync } from 'node:child_process'
import { chmodSync, chownSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import {
  type ActivityListRequest,
  type AgentObservationsResponse,
  type BrowseRequest,
  type ConfigReadRequest,
  type DiffRequest,
  type IncidentDetailRequest,
  type JobListRequest,
  type JobStatusRequest,
  type LogsTailRequest,
  MAX_REQUEST_BYTES,
  MAX_RESPONSE_BYTES,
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
import { BackupCatalogManager } from './backup/index.js'
import { JobManager } from './jobs.js'
import { type HostIdentity, nowSec, ServerLedger } from './ledger.js'
import { type LoadedProfile, loadProfile } from './profile-loader.js'
import { OpsSampler, type ProbeRunner } from './sampler.js'

export interface DaemonOptions {
  stateDir?: string
  rootStateDir?: string
  runtimeDir?: string
  profilePath?: string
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
      uptimeSec: Math.floor(os.uptime()),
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

      case 'overview':
        return this.sampler.getLatestOverview()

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
        return detail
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

      case 'snapshot.now':
        return this.jobManager.submitSnapshotNow(data as unknown as SnapshotNowRequest, req.requestId)

      case 'vault.retry':
        return this.jobManager.submitVaultRetry(data as unknown as VaultRetryRequest, req.requestId)

      case 'vault.unlock':
        return this.jobManager.submitVaultUnlock(data as unknown as VaultUnlockRequest, req.requestId)

      case 'service.control':
        return this.jobManager.submitServiceControl(data as unknown as ServiceControlRequest, req.requestId)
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
}
