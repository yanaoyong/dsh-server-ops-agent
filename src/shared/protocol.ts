export const PROTOCOL_VERSION = 1 as const
export const PACKAGE_NAME = 'dsh-server-ops-agent' as const
export const PACKAGE_VERSION = '0.5.0-beta.3' as const

export const MAX_REQUEST_BYTES = 1024 * 1024
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
export const SSH_IDLE_MS = 5 * 60 * 1000
export const DEFAULT_BROWSE_LIMIT = 200
export const MAX_BROWSE_LIMIT = 500
export const MAX_LOG_LINES = 300
export const MAX_LOG_BYTES = 32 * 1024
export const MAX_CONFIG_BYTES = 64 * 1024

export const READ_VERBS = [
  'service-info',
  'overview',
  'resource-history',
  'activity-list',
  'incident-detail',
  'report-detail',
  'agent-observations',
  'agent-record',
  'vault.status',
  'snapshot.list',
  'browse',
  'diff',
  'job.status',
  'job.list',
  'logs.tail',
  'runtime.inspect',
  'config.read',
  'restore.diff',
  'agent.runs',
  'agent.proposals',
  'oncall.config.status',
  'backup.advise'
] as const

export const ADMIN_VERBS = [
  'restore.preview',
  'restore',
  'restore.verify',
  'restore.apply.preview',
  'restore.apply',
  'restore.purge_expired',
  'cache.prune',
  'snapshot.now',
  'vault.retry',
  'vault.unlock',
  'service.control',
  'agent.decide',
  'agent.run.record',
  'agent.proposal.create',
  'agent.cooldown.record',
  'oncall.meta.report'
] as const

export type ReadVerb = (typeof READ_VERBS)[number]
export type AdminVerb = (typeof ADMIN_VERBS)[number]
export type RpcVerb = ReadVerb | AdminVerb
export type SocketChannel = 'read' | 'admin'

export const CAPABILITIES = [
  'samples',
  'reports',
  'events',
  'workspace',
  'containers',
  'probes',
  'tls',
  'backup',
  'backup-restic',
  'backup-duplicity-legacy',
  'admin-jobs',
  'readonly-inspect',
  'restore-apply',
  'oncall-24h'
] as const

export type Capability = (typeof CAPABILITIES)[number]
export type HealthState = 'ok' | 'warn' | 'bad' | 'unknown'
export type BackupEngine = 'restic' | 'duplicity-legacy'
export type VaultProvider = 'local' | 'baidu' | 'google-drive' | 's3' | 'rclone'
export type HistoryRange = '1h' | '6h' | '24h' | '7d'
export type ActivityKind = 'alert' | 'report' | 'archive'
export type EntryKind = 'file' | 'dir' | 'symlink' | 'other'
export type ChangeKind = 'added' | 'modified' | 'deleted'
export type JobState = 'queued' | 'running' | 'done' | 'failed'
export type JobKind =
  | 'restore'
  | 'restore-apply'
  | 'snapshot'
  | 'vault-retry'
  | 'vault-unlock'
  | 'service-control'
  | 'purge-restores'
  | 'cache-prune'
  | 'browse'
  | 'verify'
export type RestoreVerifyType = 'auto' | 'json' | 'yaml' | 'nginx' | 'caddy' | 'sha256' | 'text'
export type ServiceControlTargetType = 'systemd' | 'container'
export type ServiceControlOperation = 'restart' | 'reload'

const readVerbSet: ReadonlySet<string> = new Set(READ_VERBS)
const adminVerbSet: ReadonlySet<string> = new Set(ADMIN_VERBS)

const SERVER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$/
const JOB_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,63}$/
const REQUEST_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const POINT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,95}$/
const CONFIRM_TOKEN_RE = /^[a-zA-Z0-9_-]{16,128}$/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

// ---------------------------------------------------------------------------
// RPC Envelope
// ---------------------------------------------------------------------------

export interface RpcRequest<T extends Record<string, unknown> = Record<string, unknown>> {
  protocolVersion: typeof PROTOCOL_VERSION
  requestId?: string
  action: RpcVerb
  data: T
}

export interface RpcResponse<T = unknown> {
  ok: boolean
  protocolVersion: typeof PROTOCOL_VERSION
  requestId?: string
  data?: T
  error?: string
  errorCode?: string
}

// ---------------------------------------------------------------------------
// Service Info
// ---------------------------------------------------------------------------

export interface ServiceInfo {
  service: typeof PACKAGE_NAME
  version: string
  protocolVersion: typeof PROTOCOL_VERSION
  node: string
  ok: true
  serverId?: string
  hostname?: string
  platform?: string
  arch?: string
  uptimeSec?: number
  capabilities?: Capability[]
  profileHash?: string
  daemonStartedAt?: number
}

// ---------------------------------------------------------------------------
// Tab 1: Overview & Resource History
// ---------------------------------------------------------------------------

export interface BackupFollowup {
  point: string
  verifiedAt: number
  label: string
}

export interface DailyReportSummary {
  backupFollowup?: BackupFollowup
  id: string
  date: string
  generatedAt: number
  status: HealthState
  summaryLines: string[]
}

export interface CpuMetricSummary {
  load1: number
  load5: number
  load15: number
  cores: number
  loadPerCpu: number
  status: HealthState
  sparkline?: number[]
}

export interface MemoryMetricSummary {
  totalBytes: number
  availableBytes: number
  usedPct: number
  availPct: number
  swapUsedPct?: number
  status: HealthState
  sparkline?: number[]
}

export interface MountMetricSummary {
  mount: string
  device?: string
  stDev?: number | null
  totalBytes: number
  usedBytes: number
  availBytes: number
  usedPct: number
  inodePct?: number
  thresholdPct: number
  delta24hBytes: number | null
  estimatedDaysLeft: number | null
  lowConfidence?: boolean
  status: HealthState
  sparkline?: number[]
}

export interface FailedUnitSummary {
  unit: string
  loadState: string
  activeState: string
  subState: string
  description?: string
  sinceTs?: number
}

export interface TlsCertSummary {
  host: string
  port?: number
  expiresAt: number
  daysLeft: number
  issuer?: string
  status: HealthState
}

export interface SecurityMetricSummary {
  sshFailures24h: number
  sshFailures5m: number
  sshHourly24h: number[]
  failedUnits: FailedUnitSummary[]
  certs: TlsCertSummary[]
  status: HealthState
}

export interface ContainerStatus {
  name: string
  label?: string
  image?: string
  state: 'running' | 'restarting' | 'exited' | 'paused' | 'dead' | 'missing' | 'unknown'
  health?: 'healthy' | 'unhealthy' | 'starting' | 'none'
  uptimeSec?: number
  restartCount?: number
  restartDelta24h?: number
  status: HealthState
}

export interface HttpProbeStatus {
  id: string
  label?: string
  url: string
  statusCode: number | null
  latencyMs: number | null
  checkedAt: number
  status: HealthState
  error?: string
}

export interface SupervisorCheckStatus {
  id: string
  label: string
  runningPrograms: string[]
  stoppedPrograms: string[]
  lastTaskAgeSec?: number | null
  checkedAt: number
  status: HealthState
  detail?: string
}

export interface ExternalProbeStatus {
  id: string
  label: string
  signal: string
  observedAt: number | null
  stale: boolean
  status: HealthState
  summary?: string
  facts?: Record<string, unknown>
}

export type CopyPhase = '已验证' | '同步中' | '等待确认' | '同步延迟' | '验证失败' | '未知'
export interface BackupCopySummary {
  phase?: CopyPhase
  vaultId: string
  code: 'L' | 'B' | 'G' | 'R'
  label: string
  provider: VaultProvider
  status: HealthState
  lastSuccessAt: number | null
}

export interface BackupOverviewSummary {
  enabled: boolean
  status: HealthState
  engine: BackupEngine | 'none'
  lastSnapshotAt: number | null
  lastSnapshotId?: string
  copyStates: BackupCopySummary[]
  headline: string
}

export interface OverviewResponse {
  serverId: string
  hostname: string
  collectedAt: number
  stale: boolean
  offlineCache?: boolean
  cachedAt?: number
  health: {
    status: HealthState
    headline: string
    activeIncidents: number
    unreadAlerts: number
  }
  todayReport?: DailyReportSummary
  metrics: {
    cpu: CpuMetricSummary
    memory: MemoryMetricSummary
    mounts: MountMetricSummary[]
    security: SecurityMetricSummary
  }
  services: {
    containers: ContainerStatus[]
    httpProbes: HttpProbeStatus[]
    supervisors: SupervisorCheckStatus[]
    externalProbes: ExternalProbeStatus[]
  }
  backupSummary: BackupOverviewSummary
  oncallSummary?: OncallOverviewSummary
  capabilities: Capability[]
}

export interface ResourceHistoryRequest {
  resource: string
  range: HistoryRange
  includeTopDirs?: boolean
}

export interface ResourceSamplePoint {
  ts: number
  usedPct?: number
  availBytes?: number
  memAvailPct?: number
  load15?: number
  loadPerCpu?: number
  inodePct?: number
  sshFailures?: number
}

export interface DirectoryUsageItem {
  path: string
  bytes: number
  delta24hBytes?: number | null
  stDev?: number | null
  observedAt?: number | null
}

export interface ResourceHistoryResponse {
  resource: string
  range: HistoryRange
  intervalSec: number
  fromTs: number
  toTs: number
  points: ResourceSamplePoint[]
  gaps: [number, number][]
  topDirs?: DirectoryUsageItem[]
}

// ---------------------------------------------------------------------------
// Tab 3: Activity, Incidents, Daily Reports, Agent Evidence
// ---------------------------------------------------------------------------

export interface ActivityListRequest {
  kind?: ActivityKind | 'all'
  state?: 'open' | 'closed' | 'all'
  cursor?: string
  limit?: number
}

export interface ActivityFeedItem {
  id: string
  kind: ActivityKind
  title: string
  summary: string
  status: HealthState
  ts: number
  closedAt?: number | null
  signal?: string
  unread?: boolean
}

export interface ActivityListResponse {
  items: ActivityFeedItem[]
  nextCursor: string | null
  unreadAlerts: number
}

export interface IncidentSampleEvidence {
  id: number
  ts: number
  signal: string
  state: HealthState
  facts: Record<string, unknown>
}

export interface IncidentDetailRequest {
  id: string
}

export interface IncidentDetailResponse {
  id: string
  signal: string
  title: string
  status: HealthState
  state: 'open' | 'closed'
  openedAt: number
  closedAt: number | null
  summary: string
  pendingChecks: string[]
  samples: IncidentSampleEvidence[]
  logSummary?: {
    unit?: string
    matchedCount: number
    windowSec: number
    categories: Array<{ code: string; count: number }>
  }
}

export interface ReportCoverageEntry {
  signal: string
  sampleCount: number
  expectedCount: number
  gaps: [number, number][]
  lastObservedAt: number | null
  lastState: HealthState
}

export interface ReportDetailRequest {
  id?: string
  date?: string
}

export interface ReportDetailResponse {
  backupFollowup?: BackupFollowup
  id: string
  date: string
  timezone: string
  windowStart: number
  windowEnd: number
  generatedAt: number
  status: HealthState
  summaryLines: string[]
  highlights: Array<{ label: string; value: string; status: HealthState }>
  incidents: Array<{ id: string; signal: string; status: HealthState; openedAt: number; closedAt: number | null }>
  coverage: ReportCoverageEntry[]
  backupReceipt?: {
    point?: string
    status: HealthState
    snapshotsInWindow: number
    lastSnapshotAt: number | null
    detail: string
  }
}

export interface AgentObservationsResponse {
  serverId: string
  hostname: string
  collectedAt: number
  overview: OverviewResponse
  recentIncidents: ActivityFeedItem[]
  latestReport?: DailyReportSummary
}

export interface AgentRecordResponse {
  found: boolean
  recordId: string
  kind?: 'incident' | 'report'
  incident?: IncidentDetailResponse
  report?: ReportDetailResponse
}

// ---------------------------------------------------------------------------
// Tab 2: Time Machine (Backup Vaults, Snapshots, Browse, Diff, Restore, Jobs)
// ---------------------------------------------------------------------------

export interface VaultDescriptor {
  phase?: CopyPhase
  id: string
  label: string
  code: 'L' | 'B' | 'G' | 'R'
  engine: BackupEngine
  role: 'local' | 'remote'
  provider: VaultProvider
  status: HealthState
  lastSuccessAt: number | null
  lastAttemptAt: number | null
  lastError?: string
  snapshotCount: number
  repoSizeBytes?: number | null
  remoteCopies?: BackupCopySummary[]
  canRetry: boolean
  canCaptureNow: boolean
  readOnly?: boolean
}

export interface EmergencyRecoveryGuide {
  manifestVersion: number
  instructionsMarkdown: string
  repoLocations: Array<{
    id: string
    provider: VaultProvider
    locatorHint: string
    encrypted: boolean
  }>
  notes: string[]
}

export interface VaultStatusResponse {
  enabled: boolean
  primaryEngine: BackupEngine | 'none'
  vaults: VaultDescriptor[]
  cloudCopies?: BackupCopySummary[]
  emergencyRecovery: EmergencyRecoveryGuide
}

export interface SnapshotCopyPresence {
  vaultId: string
  code: 'L' | 'B' | 'G' | 'R'
  provider: VaultProvider
  state: 'ok' | 'pending' | 'missing' | 'failed'
  verifiedAt?: number | null
}

export type SnapshotChangeSummaryReason =
  | 'unindexed'
  | 'prev_unindexed'
  | 'oldest_snapshot'
  | 'metadata_incomplete'
  | (string & {})

export interface SnapshotChangeSummary {
  added: number | null
  modified: number | null
  deleted: number | null
  totalFiles?: number | null
  reason?: SnapshotChangeSummaryReason
  anomaly?: 'mass_deletion' | (string & {})
  deletedRatio?: number
}

export interface SnapshotSummary {
  point: string
  version: string
  ts: number
  labels: string[]
  copies: SnapshotCopyPresence[]
  changeSummary?: SnapshotChangeSummary
  metadataComplete: boolean
  indexed?: boolean
  state?: 'indexed' | 'unindexed' | 'unavailable'
}

export interface SnapshotListRequest {
  vaultId?: string
  limit?: number
  cursor?: string
}

export interface SnapshotListResponse {
  snapshots: SnapshotSummary[]
  nextCursor: string | null
}

export interface BrowseRequest {
  point: string
  path?: string
  query?: string
  cursor?: string
  limit?: number
  onlyChanged?: boolean
  compareToPoint?: string
  vaultId?: string
}

export interface SubtreeChangeSummary {
  added: number
  modified: number | null
  deleted: number
}

export interface BrowseEntry {
  name: string
  path: string
  kind: EntryKind
  size?: number
  mtime?: number
  change?: ChangeKind | 'unchanged'
  subtreeChanges?: SubtreeChangeSummary
}

export interface BrowseChangedChildSummary {
  name: string
  path: string
  kind: EntryKind
  change?: ChangeKind | 'unchanged'
  subtreeChanges?: SubtreeChangeSummary
}

export interface BrowseResponse {
  point: string
  path: string
  entries: BrowseEntry[]
  changedChildren?: BrowseChangedChildSummary[]
  totalCount?: number
  nextCursor: string | null
  metadataComplete: boolean
  approximate?: boolean
  indexed?: boolean
  state?: 'indexed' | 'unindexed' | 'unavailable'
  reason?: string
  errorCode?: string
  jobId?: string
}

export interface DiffRequest {
  fromPoint?: string
  toPoint?: string
  fromTs?: number
  toTs?: number
  timezone?: string
  pathPrefix?: string
  query?: string
  kinds?: ChangeKind[]
  limit?: number
  cursor?: string
  vaultId?: string
}

export interface DiffEntry {
  path: string
  name: string
  kind: EntryKind
  change: ChangeKind
  beforePoint?: string
  afterPoint?: string
  beforeTs?: number
  afterTs?: number
  beforeSize?: number
  afterSize?: number
  beforeMtime?: number
  afterMtime?: number
}

export interface DiffResponse {
  fromPoint: string
  toPoint: string
  fromTs: number
  toTs: number
  entries: DiffEntry[]
  summary: {
    added: number
    modified: number | null
    deleted: number
    reason?: string
  }
  nextCursor: string | null
  metadataComplete: boolean
  indexed?: boolean
  state?: 'indexed' | 'unindexed' | 'unavailable'
  reason?: string
  errorCode?: string
}

export interface RestorePreviewRequest {
  point: string
  paths: string[]
  vaultId?: string
}

export interface RestorePreviewResponse {
  confirmToken: string
  expiresAt: number
  point: string
  vaultId: string
  sourceLabel: string
  paths: string[]
  directory: string
  overwriteOriginal: false
  estimatedBytes: number | null
  availableSpaceBytes: number | null
  spaceCheckPassed: boolean
  warnings: string[]
}

export interface RestoreRequest {
  confirmToken: string
  point: string
  paths: string[]
  vaultId?: string
}

export interface SnapshotNowRequest extends OncallJobOrigin {
  vaultId?: string
  label?: string
}

export interface VaultRetryRequest {
  vaultId: string
}

export interface JobProgress {
  phase: string
  percent?: number
  message?: string
  bytesDone?: number
  bytesTotal?: number
}

export interface JobStatus {
  jobId: string
  kind: JobKind
  state: JobState
  createdAt: number
  startedAt?: number | null
  finishedAt?: number | null
  progress?: JobProgress
  result?: Record<string, unknown>
  error?: string
}

export interface JobStatusRequest {
  jobId: string
}

export interface JobListRequest {
  limit?: number
  kind?: JobKind
}

export interface JobListResponse {
  jobs: JobStatus[]
}

// ---------------------------------------------------------------------------
// V3 Phase 1: Sanitized Read-Only Inspection & Four-Lock Atomic Apply
// ---------------------------------------------------------------------------

export interface LogsTailRequest {
  unit?: string
  container?: string
  logPath?: string
  lines?: number
  sinceSec?: number
  keyword?: string
}

export interface LogsTailResponse {
  source: string
  lines: string[]
  lineCount: number
  totalLines?: number | null
  omittedLines: number
  totalBytes: number
  returnedBytes: number
  truncated: boolean
  redactedCount: number
  unavailable?: boolean
  reason?: string
}

export interface RuntimeProcessInfo {
  pid: number
  user: string
  cpuPct: number
  memPct: number
  rssKb: number
  comm: string
  args: string
}

export interface RuntimePortInfo {
  proto: string
  localAddr: string
  port: number
  process?: string
  pid?: number | null
}

export interface RuntimeUnitInfo {
  result?: string | null
  execMainStatus?: number | null
  execMainCode?: string | null
  unit: string
  loadState: string
  activeState: string
  subState: string
  mainPid?: number | null
  unavailable?: boolean
  reason?: string
}

export interface RuntimeInspectRequest {
  includeProcesses?: boolean
  includePorts?: boolean
  units?: string[]
  limit?: number
}

export interface RuntimeInspectResponse {
  collectedAt: number
  processes: RuntimeProcessInfo[]
  ports: RuntimePortInfo[]
  units: RuntimeUnitInfo[]
  redactedCount: number
  truncated: boolean
}

export interface ConfigReadRequest {
  path: string
  maxBytes?: number
}

export interface ConfigReadResponse {
  path: string
  content: string | null
  sha256: string | null
  totalBytes: number | null
  returnedBytes: number
  omittedLines: number
  truncated: boolean
  redactedCount: number
  unavailable?: boolean
  reason?: string
}

export interface RestoreDiffRequest {
  jobId: string
  relPath: string
  targetPath: string
}

export interface RestoreDiffResponse {
  jobId: string
  relPath: string
  targetPath: string
  restoredPath: string
  restoredSha256: string | null
  targetSha256: string | null
  targetExists: boolean
  identical: boolean
  unifiedDiff: string | null
  addedLines: number | null
  removedLines: number | null
  totalBytes: number
  returnedBytes: number
  omittedLines: number
  truncated: boolean
  redactedCount: number
  unavailable?: boolean
  reason?: string
}

export interface RestoreVerifyRequest {
  restoreJobId: string
  relPath: string
  verifyType?: RestoreVerifyType
}

export interface RestoreApplyPreviewRequest {
  restoreJobId: string
  relPath: string
  targetPath: string
  verifyType?: RestoreVerifyType
  reloadUnit?: string
  probeUrl?: string
}

export interface RestoreApplyPreviewResponse {
  confirmToken: string
  expiresAt: number
  restoreJobId: string
  relPath: string
  targetPath: string
  restoredPath: string
  rollbackBackupPath: string
  restoredSha256: string
  targetSha256: string | null
  targetExists: boolean
  identical: boolean
  unifiedDiff: string | null
  addedLines: number | null
  removedLines: number | null
  truncated: boolean
  omittedLines: number
  redactedCount: number
  verifyType: RestoreVerifyType
  reloadUnit?: string
  probeUrl?: string
  availableSpaceBytes: number | null
  spaceCheckPassed: boolean
  warnings: string[]
}

export interface RestoreApplyRequest {
  confirmToken: string
  restoreJobId: string
  relPath: string
  targetPath: string
  expectedSha256: string
  verifyType?: RestoreVerifyType
  reloadUnit?: string
  probeUrl?: string
}

export interface OncallJobOrigin {
  origin?: 'oncall-l1'
}

export type CachePrunePreset = 'docker_build_cache' | 'apt_cache'
export type CachePruneMode = 'observe' | 'enforce'

export interface CachePruneRequest extends OncallJobOrigin {
  preset: CachePrunePreset
  mode: CachePruneMode
}

export function validateCachePruneRequest(data: Record<string, unknown>): CachePruneRequest {
  if (Object.keys(data).some(key => !['preset', 'mode', 'origin'].includes(key)) ||
      (data.origin !== undefined && data.origin !== 'oncall-l1')) {
    throw new Error('Invalid cache.prune parameters')
  }
  if (data.preset !== 'docker_build_cache' && data.preset !== 'apt_cache') {
    throw new Error('Invalid cache.prune preset')
  }
  if (data.mode !== 'observe' && data.mode !== 'enforce') {
    throw new Error('Invalid cache.prune mode')
  }
  return { preset: data.preset, mode: data.mode, ...(data.origin ? { origin: data.origin } : {}) }
}

export interface ServiceControlRequest extends OncallJobOrigin {
  targetType: ServiceControlTargetType
  target: string
  operation: ServiceControlOperation
  reason?: string
}

export interface VaultUnlockRequest extends OncallJobOrigin {
  vaultId: string
  retryAfterUnlock?: boolean
  minLockAgeSec?: number
}

// ---------------------------------------------------------------------------
// V3 Phase 2: 24h Server-Side Oncall Agent, Runs, L2 Proposals & Budget
// ---------------------------------------------------------------------------

export type AgentRunTriggerKind = 'incident' | 'job_failed' | 'daily_report' | 'trend_precursor' | 'manual'
export type AgentRunStatus = 'completed' | 'degraded' | 'budget_exhausted' | 'failed'
export type AgentRunMode = 'llm' | 'pure_fallback'
export type AgentProposalStatus = 'pending' | 'approved' | 'rejected' | 'executed' | 'failed' | 'expired'

export interface AgentRunRecord {
  id: string
  host: string
  triggerKind: AgentRunTriggerKind
  triggerRef?: string | null
  status: AgentRunStatus
  mode: AgentRunMode
  startedAt: number
  finishedAt?: number | null
  stepsUsed: number
  tokensUsed: number
  summary: string
  evidence?: Record<string, unknown> | null
  dayKey: string
  schemaVersion: 1
}

export interface AgentProposalRecord {
  id: string
  runId?: string | null
  host: string
  level: 'L2'
  action: string
  target: string
  params: Record<string, unknown>
  title: string
  rationale: string
  status: AgentProposalStatus
  createdAt: number
  decidedAt?: number | null
  decidedBy?: string | null
  decisionNote?: string | null
  jobId?: string | null
  schemaVersion: 1
}

export interface OncallBudgetStatus {
  dayKey: string
  runsToday: number
  maxDailyRuns: number
  tokensToday: number
  maxDailyTokens: number
  exhausted: boolean
}

export interface OncallOverviewSummary {
  enabled: boolean
  mode: 'llm' | 'pure_fallback' | 'disabled'
  pendingProposals: number
  runsLast24h: number
  incidentQuality?: { total: number; inspected: number; incomplete: number; recovered: number }
  lastRunAt: number | null
  lastRunSummary?: string
  morningAiComment?: string
  budget: OncallBudgetStatus
}

export interface AgentRunsRequest {
  limit?: number
  status?: AgentRunStatus | 'all'
}

export interface AgentRunsResponse {
  runs: AgentRunRecord[]
  budget: OncallBudgetStatus
  pendingProposals: number
}

export interface AgentProposalsRequest {
  status?: AgentProposalStatus | 'all'
  limit?: number
}

export interface AgentProposalsResponse {
  proposals: AgentProposalRecord[]
  pendingCount: number
}

export interface AgentDecideRequest {
  proposalId: string
  decision: 'approve' | 'reject'
  note?: string
  actor?: string
}

export interface AgentDecideResponse {
  proposal: AgentProposalRecord
  job?: JobStatus
}

export interface OncallMeta {
  llmConfigured: boolean
  llmModel: string | null
  llmBaseUrl: string | null
  notifierConfigured: boolean
  updatedAt: number
}

export function isPublicModelName(model: unknown): model is string {
  return typeof model === 'string' && /^[a-zA-Z0-9_.:/-]{1,256}$/.test(model) && !model.includes('://')
}

export function validateOncallMeta(data: Record<string, unknown>): OncallMeta {
  const { llmConfigured, llmModel, llmBaseUrl, notifierConfigured, updatedAt } = data
  const keys = ['llmConfigured', 'llmModel', 'llmBaseUrl', 'notifierConfigured', 'updatedAt']
  if (Object.keys(data).some(k => !keys.includes(k)) ||
      typeof llmConfigured !== 'boolean' || typeof notifierConfigured !== 'boolean' ||
      (llmModel !== null && !isPublicModelName(llmModel)) ||
      typeof updatedAt !== 'number' || !Number.isSafeInteger(updatedAt) || updatedAt < 0) {
    throw new Error('Invalid oncall runtime metadata')
  }
  if (llmBaseUrl !== null) {
    const url = typeof llmBaseUrl === 'string' && URL.canParse(llmBaseUrl) ? new URL(llmBaseUrl) : null
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.origin !== llmBaseUrl) {
      throw new Error('Invalid oncall provider origin')
    }
  }
  return { llmConfigured, llmModel, llmBaseUrl, notifierConfigured, updatedAt }
}

export interface OncallConfigStatusResponse {
  schemaVersion: 1
  rulesPath: string
  rulesError?: string
  rulesExists: boolean
  rules: Record<string, unknown>
  llmConfigured: boolean
  llmModel?: string | null
  llmBaseUrl?: string | null
  notifierConfigured: boolean
  budget: OncallBudgetStatus
}

export interface BackupAdviseMissingItem {
  path: string
  kind: string
  reason: string
  estimatedBytes: number | null
}

export interface BackupAdviseBloatItem {
  path: string
  category: string
  estimatedBytes: number
  approximate: boolean
  suggestedExclude: string
}

export interface BackupAdviseResponse {
  collectedAt: number
  configuredSources: string[]
  missingCoverage: BackupAdviseMissingItem[]
  bloatCandidates: BackupAdviseBloatItem[]
  summary: string
}

// ---------------------------------------------------------------------------
// Deploy Tools Contract (P1 / P4)
// ---------------------------------------------------------------------------

export interface DeployProbeResult {
  host: string
  osId: string
  osVersion: string
  arch: string
  hasSystemd: boolean
  sudoNonInteractive: boolean
  systemNodeVersion: string | null
  bundledNodeInstalled: boolean
  bundledNodeVersion: string | null
  installedServiceVersion: string | null
  serviceActive: boolean
  python3Version: string | null
  hasNcUnixSocket: boolean
  resticVersion: string | null
  rootAvailBytes: number | null
  readyToInstall: boolean
  warnings: string[]
}

export interface DeployInstallRequest {
  host: string
  port?: number
  username: string
  hostKeySha256: string
  grantAdminGroup: boolean
  bootstrapNode22: boolean
  version?: string
}

export interface DeployStatusResult {
  installed: boolean
  active: boolean
  version: string | null
  protocolVersion: number | null
  serverId: string | null
  readSocketReady: boolean
  adminSocketReady: boolean
  jobRunnerReady: boolean
  capabilities: Capability[]
}

// ---------------------------------------------------------------------------
// Zero-Dependency Hand-Written Validators
// ---------------------------------------------------------------------------

export function isReadVerb(action: string): action is ReadVerb {
  return readVerbSet.has(action)
}

export function isAdminVerb(action: string): action is AdminVerb {
  return adminVerbSet.has(action)
}

export function isRpcVerb(action: string): action is RpcVerb {
  return isReadVerb(action) || isAdminVerb(action)
}

export function socketForVerb(verb: string): SocketChannel {
  if (isReadVerb(verb)) return 'read'
  if (isAdminVerb(verb)) return 'admin'
  throw new Error(`Unsupported RPC action: ${verb}`)
}

export function validateServerId(value: unknown): string {
  if (typeof value !== 'string' || !SERVER_ID_RE.test(value)) {
    throw new Error('Invalid serverId: must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$/')
  }
  return value
}

export function validateJobId(value: unknown): string {
  if (typeof value !== 'string' || !JOB_ID_RE.test(value)) {
    throw new Error('Invalid jobId: must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,63}$/')
  }
  return value
}

export function validateRequestId(value: unknown): string {
  if (typeof value !== 'string' || !REQUEST_ID_RE.test(value) || value.includes('..')) {
    throw new Error('Invalid requestId')
  }
  return value
}

export function validatePointId(value: unknown): string {
  if (typeof value !== 'string' || !POINT_ID_RE.test(value) || value.includes('..')) {
    throw new Error('Invalid snapshot point identifier')
  }
  return value
}

const SHA256_RE = /^[a-f0-9]{64}$/
const UNIT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,127}$/
const CONTAINER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const VALID_VERIFY_TYPES = new Set<RestoreVerifyType>(['auto', 'json', 'yaml', 'nginx', 'caddy', 'sha256', 'text'])

export function validateAbsPath(value: unknown, label = 'path'): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.length > 4096) {
    throw new Error(`Invalid ${label}: must be an absolute path`)
  }
  if (CONTROL_CHAR_RE.test(value) || value.includes('\\')) {
    throw new Error(`Invalid ${label}: contains control characters or backslashes`)
  }
  const segments = value.split('/').slice(1)
  if (segments.length === 0 || segments.some((s) => s === '' || s === '.' || s === '..')) {
    throw new Error(`Invalid ${label}: must not contain empty, ".", or ".." segments`)
  }
  return value
}

export function validateUnitName(value: unknown): string {
  if (typeof value !== 'string' || !UNIT_NAME_RE.test(value) || value.includes('..')) {
    throw new Error('Invalid systemd unit name')
  }
  return value
}

export function validateContainerName(value: unknown): string {
  if (typeof value !== 'string' || !CONTAINER_NAME_RE.test(value) || value.includes('..')) {
    throw new Error('Invalid container name')
  }
  return value
}

export function validateSha256Hex(value: unknown): string {
  if (typeof value !== 'string' || !SHA256_RE.test(value)) {
    throw new Error('Invalid SHA-256 hex digest')
  }
  return value
}

export function validateVerifyType(value: unknown): RestoreVerifyType {
  if (typeof value !== 'string' || !VALID_VERIFY_TYPES.has(value as RestoreVerifyType)) {
    throw new Error('Invalid verifyType')
  }
  return value as RestoreVerifyType
}

export function validateProbeUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 512 || CONTROL_CHAR_RE.test(value)) {
    throw new Error('Invalid probeUrl')
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error('Invalid probeUrl: must be a valid http/https URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Invalid probeUrl: only http and https protocols are allowed')
  }
  return value
}

export function validateConfirmToken(value: unknown): string {
  if (typeof value !== 'string' || !CONFIRM_TOKEN_RE.test(value)) {
    throw new Error('Invalid restore confirmToken')
  }
  return value
}

export function validateRelativePath(
  value: unknown,
  options: { allowRoot?: boolean; maxBytes?: number } = {}
): string {
  const { allowRoot = false, maxBytes = 4096 } = options
  if (typeof value !== 'string') {
    throw new Error('Path must be a string')
  }
  if (value === '') {
    if (allowRoot) return ''
    throw new Error('Path must not be empty')
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Error('Path must not contain NUL or control characters')
  }
  if (value.includes('\\')) {
    throw new Error('Path must use forward slashes only')
  }
  if (value.startsWith('/')) {
    throw new Error('Path must be relative, not absolute')
  }
  if (value.endsWith('/')) {
    throw new Error('Path must not have a trailing slash')
  }
  if (utf8ByteLength(value) > maxBytes) {
    throw new Error(`Path exceeds maximum length of ${maxBytes} bytes`)
  }
  const segments = value.split('/')
  for (const seg of segments) {
    if (seg === '') {
      throw new Error('Path must not contain empty segments')
    }
    if (seg === '.' || seg === '..') {
      throw new Error('Path must not contain "." or ".." segments')
    }
  }
  return value
}

export function validateRequest(raw: unknown): RpcRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('RPC request must be a JSON object')
  }
  const record = raw as Record<string, unknown>
  if (typeof record.action !== 'string' || !isRpcVerb(record.action)) {
    throw new Error(`Unsupported RPC action: ${String(record.action)}`)
  }
  if (
    record.protocolVersion !== undefined &&
    record.protocolVersion !== PROTOCOL_VERSION
  ) {
    throw new Error(`Unsupported protocolVersion: ${String(record.protocolVersion)}`)
  }
  let requestId: string | undefined
  if (record.requestId !== undefined) {
    requestId = validateRequestId(record.requestId)
  }
  if (
    record.data !== undefined &&
    (typeof record.data !== 'object' || record.data === null || Array.isArray(record.data))
  ) {
    throw new Error('RPC data payload must be a plain object')
  }
  const data = (record.data as Record<string, unknown> | undefined) ?? {}
  validateVerbPayload(record.action, data)

  const normalized: RpcRequest = {
    protocolVersion: PROTOCOL_VERSION,
    action: record.action,
    data
  }
  if (requestId !== undefined) {
    normalized.requestId = requestId
  }
  return normalized
}

export const validateRpcRequest = validateRequest

function validateVerbPayload(action: RpcVerb, data: Record<string, unknown>): void {
  switch (action) {
    case 'browse': {
      if (data.point !== undefined) validatePointId(data.point)
      if (data.path !== undefined) validateRelativePath(data.path, { allowRoot: true })
      if (data.limit !== undefined) {
        if (
          typeof data.limit !== 'number' ||
          !Number.isInteger(data.limit) ||
          data.limit < 1 ||
          data.limit > MAX_BROWSE_LIMIT
        ) {
          throw new Error(`browse limit must be an integer between 1 and ${MAX_BROWSE_LIMIT}`)
        }
      }
      break
    }
    case 'diff': {
      if (data.fromPoint !== undefined) validatePointId(data.fromPoint)
      if (data.toPoint !== undefined) validatePointId(data.toPoint)
      if (data.pathPrefix !== undefined) {
        validateRelativePath(data.pathPrefix, { allowRoot: true })
      }
      break
    }
    case 'restore.preview': {
      validatePointId(data.point)
      validateRestorePaths(data.paths)
      break
    }
    case 'restore': {
      validateConfirmToken(data.confirmToken)
      validatePointId(data.point)
      validateRestorePaths(data.paths)
      break
    }
    case 'job.status': {
      validateJobId(data.jobId)
      break
    }
    case 'vault.retry': {
      validateServerId(data.vaultId)
      break
    }
    case 'vault.unlock': {
      validateServerId(data.vaultId)
      break
    }
    case 'logs.tail': {
      if (data.unit !== undefined) validateUnitName(data.unit)
      if (data.container !== undefined) validateContainerName(data.container)
      if (data.logPath !== undefined) validateAbsPath(data.logPath, 'logPath')
      if (data.lines !== undefined) {
        if (typeof data.lines !== 'number' || !Number.isInteger(data.lines) || data.lines < 1 || data.lines > 1000) {
          throw new Error('logs.tail lines must be an integer between 1 and 1000')
        }
      }
      break
    }
    case 'runtime.inspect': {
      if (data.units !== undefined) {
        if (!Array.isArray(data.units) || data.units.length > 50) {
          throw new Error('runtime.inspect units must be an array of at most 50 unit names')
        }
        for (const u of data.units) validateUnitName(u)
      }
      break
    }
    case 'config.read': {
      validateAbsPath(data.path, 'path')
      break
    }
    case 'restore.diff': {
      validateJobId(data.jobId)
      validateRelativePath(data.relPath, { allowRoot: false })
      validateAbsPath(data.targetPath, 'targetPath')
      break
    }
    case 'restore.verify': {
      validateJobId(data.restoreJobId)
      validateRelativePath(data.relPath, { allowRoot: false })
      if (data.verifyType !== undefined) validateVerifyType(data.verifyType)
      break
    }
    case 'restore.apply.preview': {
      validateJobId(data.restoreJobId)
      validateRelativePath(data.relPath, { allowRoot: false })
      validateAbsPath(data.targetPath, 'targetPath')
      if (data.verifyType !== undefined) validateVerifyType(data.verifyType)
      if (data.reloadUnit !== undefined) validateUnitName(data.reloadUnit)
      if (data.probeUrl !== undefined) validateProbeUrl(data.probeUrl)
      break
    }
    case 'restore.apply': {
      validateConfirmToken(data.confirmToken)
      validateJobId(data.restoreJobId)
      validateRelativePath(data.relPath, { allowRoot: false })
      validateAbsPath(data.targetPath, 'targetPath')
      validateSha256Hex(data.expectedSha256)
      if (data.verifyType !== undefined) validateVerifyType(data.verifyType)
      if (data.reloadUnit !== undefined) validateUnitName(data.reloadUnit)
      if (data.probeUrl !== undefined) validateProbeUrl(data.probeUrl)
      break
    }
    case 'cache.prune':
      validateCachePruneRequest(data)
      break
    case 'oncall.meta.report':
      validateOncallMeta(data)
      break
    case 'service.control': {
      if (data.targetType !== 'systemd' && data.targetType !== 'container') {
        throw new Error('service.control targetType must be "systemd" or "container"')
      }
      if (data.targetType === 'systemd') validateUnitName(data.target)
      else validateContainerName(data.target)
      if (data.operation !== 'restart' && data.operation !== 'reload') {
        throw new Error('service.control operation must be "restart" or "reload"')
      }
      break
    }
    case 'agent.decide': {
      if (typeof data.proposalId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{3,63}$/.test(data.proposalId)) {
        throw new Error('agent.decide requires a valid proposalId')
      }
      if (data.decision !== 'approve' && data.decision !== 'reject') {
        throw new Error('agent.decide decision must be "approve" or "reject"')
      }
      break
    }
    default:
      break
  }
}

function validateRestorePaths(paths: unknown): string[] {
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > 200) {
    throw new Error('restore paths must be a non-empty array of at most 200 relative paths')
  }
  return paths.map((p) => validateRelativePath(p, { allowRoot: false }))
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length
}
