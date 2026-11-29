import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, mkdtempSync, rmSync, openSync, readFileSync, readSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { fixtureDualCloudTimeMachine, fixtureHealthy } from '../../src/shared/fixtures.js'
import type {
  JobStatus,
  RestorePreviewResponse,
  RpcVerb
} from '../../src/shared/protocol.js'
import type {
  DeployInstallOutcome,
  DeployProbeExtendedResult,
  PluginRuntimeBridge
} from '../../src/plugin/runtime-bridge.js'
import type {
  RegisteredToolDefinition,
  ToolExecutionContext,
  UserQuestionAnswer,
  UserQuestionItem
} from '../../src/plugin/tools/shared.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '../..')

// ---------------------------------------------------------------------------
// Real Cordis 4.1.0 Service Stubs (MUST use default non-immediate `super(ctx, name)`)
// ---------------------------------------------------------------------------

class HostToolsService extends Service {
  readonly registered = new Map<string, RegisteredToolDefinition<any>>()
  readonly guards: Array<(exec: { name: string }) => string | undefined> = []

  constructor(ctx: Context) {
    super(ctx, 'tools')
  }

  register(tool: RegisteredToolDefinition<any>): void {
    this.registered.set(tool.name, tool)
  }

  guard(fn: (exec: { name: string }) => string | undefined): void {
    this.guards.push(fn)
  }
}

class HostSystemPromptService extends Service {
  readonly sections: Array<{ name: string; order: number; text: string }> = []

  constructor(ctx: Context) {
    super(ctx, 'systemPrompt')
  }

  section(cfg: { name: string; order: number; text: string }): void {
    this.sections.push(cfg)
  }
}

type AskHandler = (req: {
  agent?: unknown
  signal?: AbortSignal
  questions: UserQuestionItem[]
}) => Promise<{ answers?: UserQuestionAnswer[] } | undefined>

class HostUserQuestionsService extends Service {
  private readonly handler: AskHandler
  readonly asked: UserQuestionItem[] = []

  constructor(ctx: Context, config: { handler: AskHandler }) {
    super(ctx, 'userQuestions')
    this.handler = config.handler
  }

  async ask(req: {
    agent?: unknown
    signal?: AbortSignal
    questions: UserQuestionItem[]
  }): Promise<{ answers?: UserQuestionAnswer[] } | undefined> {
    this.asked.push(...req.questions)
    return this.handler(req)
  }
}

class HostKvBackendService extends Service {
  private globalState: Record<string, unknown> = {}

  constructor(ctx: Context) {
    super(ctx, 'storage.backend.json')
  }

  readonly kv = {
    open: async () => ({
      loadAll: async () => ({ global: this.globalState }),
      setGlobal: async (value: Record<string, unknown>) => {
        this.globalState = value
      },
      close: async () => {}
    })
  }
}

class HostSimpleService extends Service {
  constructor(ctx: Context, serviceName: string, props: Record<string, unknown> = {}) {
    super(ctx, serviceName)
    Object.assign(this, props)
  }
}

// ---------------------------------------------------------------------------
// Complete Tool Manifest (CI fails immediately if any registered tool is unlisted)
// ---------------------------------------------------------------------------

interface ToolManifestEntry {
  writes: boolean
  /** Whether this write tool requires interactive human confirmation via Cordis `userQuestions`. */
  requiresConfirmation: boolean
  acceptLabel?: string
  rejectLabel?: string
  sampleArgs: () => Record<string, unknown>
}

const WORKSPACE_CWD = '/tmp/dsh-gate-a1/workspaces/server-ops/srv-gate-01'

const TOOL_MANIFEST: Record<string, ToolManifestEntry> = {
  read_host_observations: {
    writes: false,
    requiresConfirmation: false,
    sampleArgs: () => ({})
  },
  inspect_service_logs: {
    writes: false,
    requiresConfirmation: false,
    sampleArgs: () => ({ unit: 'nginx.service', lines: 50 })
  },
  inspect_runtime_state: {
    writes: false,
    requiresConfirmation: false,
    sampleArgs: () => ({ includeProcesses: true, includePorts: true, units: ['nginx.service'] })
  },
  read_sanitized_config: {
    writes: false,
    requiresConfirmation: false,
    sampleArgs: () => ({ path: '/etc/nginx/nginx.conf' })
  },
  control_allowlisted_service: {
    writes: true,
    requiresConfirmation: true,
    acceptLabel: '确认执行',
    rejectLabel: '暂不执行',
    sampleArgs: () => ({
      targetType: 'systemd',
      target: 'nginx.service',
      operation: 'reload',
      reason: 'gate-a1 check'
    })
  },
  read_oncall_status: {
    writes: false,
    requiresConfirmation: false,
    sampleArgs: () => ({ limit: 10 })
  },
  decide_oncall_proposal: {
    writes: true,
    requiresConfirmation: true,
    acceptLabel: '确认批准',
    rejectLabel: '取消操作',
    sampleArgs: () => ({
      proposalId: 'prop-gate-0001',
      decision: 'approve',
      note: 'gate-a1 approval'
    })
  },
  read_backup_status: {
    writes: false,
    requiresConfirmation: false,
    sampleArgs: () => ({})
  },
  list_backup_snapshots: {
    writes: false,
    requiresConfirmation: false,
    sampleArgs: () => ({ limit: 5 })
  },
  browse_backup_files: {
    writes: false,
    requiresConfirmation: false,
    sampleArgs: () => ({ point: '20261128T220000Z', path: '' })
  },
  advise_backup_coverage: {
    writes: false,
    requiresConfirmation: false,
    sampleArgs: () => ({})
  },
  trigger_backup_snapshot: {
    writes: true,
    requiresConfirmation: false,
    sampleArgs: () => ({ vaultId: 'workspace-local', label: 'gate-check' })
  },
  retry_backup_destination: {
    writes: true,
    requiresConfirmation: false,
    sampleArgs: () => ({ vaultId: 'google-drive' })
  },
  read_backup_job: {
    writes: false,
    requiresConfirmation: false,
    sampleArgs: () => ({ jobId: 'job-snap-0001', waitSeconds: 0 })
  },
  find_missing_workspace_items: {
    writes: false,
    requiresConfirmation: false,
    sampleArgs: () => ({ day: '2026-11-28', fromTime: '00:00', untilTime: '24:00' })
  },
  recover_workspace_items: {
    writes: true,
    requiresConfirmation: true,
    acceptLabel: '确认恢复',
    rejectLabel: '暂不恢复',
    sampleArgs: () => ({
      point: '20261128T220000Z',
      paths: ['projects/handbook/design.md']
    })
  },
  read_workspace_recovery: {
    writes: false,
    requiresConfirmation: false,
    sampleArgs: () => ({ jobId: 'job-restore-0003' })
  },
  verify_and_diff_restore: {
    writes: false,
    requiresConfirmation: false,
    sampleArgs: () => ({
      restoreJobId: 'job-restore-0003',
      relPath: 'etc/nginx/nginx.conf',
      targetPath: '/etc/nginx/nginx.conf'
    })
  },
  apply_restored_file: {
    writes: true,
    requiresConfirmation: true,
    acceptLabel: '确认原子回填',
    rejectLabel: '取消回填',
    sampleArgs: () => ({
      restoreJobId: 'job-restore-0003',
      relPath: 'etc/nginx/nginx.conf',
      targetPath: '/etc/nginx/nginx.conf',
      verifyType: 'nginx'
    })
  },
  deploy_probe: {
    writes: false,
    requiresConfirmation: false,
    sampleArgs: () => ({ host: '198.51.100.10', username: 'opsuser' })
  },
  deploy_install: {
    writes: true,
    requiresConfirmation: true,
    acceptLabel: '确认安装',
    rejectLabel: '暂不安装',
    sampleArgs: () => ({
      host: '198.51.100.10',
      username: 'opsuser',
      hostKeySha256: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      grantAdminGroup: true
    })
  },
  deploy_status: {
    writes: false,
    requiresConfirmation: false,
    sampleArgs: () => ({})
  }
}

function createGateBridge(): {
  bridge: PluginRuntimeBridge
  writeCalls: Array<{ op: string; payload: unknown }>
} {
  const writeCalls: Array<{ op: string; payload: unknown }> = []

  const bridge: PluginRuntimeBridge = {
    workspaceTarget: (cwd) =>
      cwd === WORKSPACE_CWD ? { host: 'srv-gate-01', serverId: 'srv-gate-01' } : null,
    getServerConfig: (serverId) =>
      serverId === 'srv-gate-01'
        ? {
            host: '198.51.100.10',
            port: 22,
            user: 'opsuser',
            fingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
            keyPath: ''
          }
        : null,
    daemon: async <T = unknown>(action: RpcVerb, data: Record<string, unknown> = {}, serverId?: string) => {
      if (
        action === 'restore' ||
        action === 'restore.apply' ||
        action === 'service.control' ||
        action === 'agent.decide' ||
        action === 'snapshot.now' ||
        action === 'vault.retry' ||
        action === 'vault.unlock'
      ) {
        writeCalls.push({ op: action, payload: data })
      }
      if (action === 'agent.runs') {
        return {
          runs: [],
          budget: { dayKey: '2026-11-29', runsToday: 0, maxDailyRuns: 30, tokensToday: 0, maxDailyTokens: 200000, exhausted: false },
          pendingProposals: 0
        } as T
      }
      if (action === 'agent.proposals') {
        return { proposals: [], pendingCount: 0 } as T
      }
      if (action === 'oncall.config.status') {
        return {
          schemaVersion: 1,
          rulesPath: '/etc/server-ops-agent/rules.yaml',
          rulesExists: true,
          rules: {},
          llmConfigured: false,
          notifierConfigured: false,
          budget: { dayKey: '2026-11-29', runsToday: 0, maxDailyRuns: 30, tokensToday: 0, maxDailyTokens: 200000, exhausted: false }
        } as T
      }
      if (action === 'backup.advise') {
        return {
          generatedAt: 1764374400,
          coveredPaths: ['/etc/nginx'],
          recommendations: [],
          bloatFindings: [],
          summary: '当前备份覆盖良好'
        } as T
      }
      if (action === 'agent.decide') {
        return {
          proposal: {
            id: String(data.proposalId),
            host: 'srv-gate-01',
            level: 'L2',
            action: 'service.control',
            target: 'nginx.service',
            params: {},
            title: 'L2',
            rationale: 'gate',
            status: data.decision === 'approve' ? 'approved' : 'rejected',
            createdAt: 1764374400,
            schemaVersion: 1
          }
        } as T
      }
      if (action === 'logs.tail') {
        return {
          source: 'journald:nginx.service',
          lines: ['2026-11-29T10:00:00Z INFO ready'],
          lineCount: 1,
          totalLines: 1,
          omittedLines: 0,
          totalBytes: 31,
          returnedBytes: 31,
          truncated: false,
          redactedCount: 0
        } as T
      }
      if (action === 'runtime.inspect') {
        return {
          collectedAt: 1764374400,
          processes: [],
          ports: [],
          units: [],
          redactedCount: 0,
          truncated: false
        } as T
      }
      if (action === 'config.read') {
        return {
          path: String(data.path ?? '/etc/nginx/nginx.conf'),
          content: 'events {}\n',
          sha256: 'a'.repeat(64),
          totalBytes: 10,
          returnedBytes: 10,
          omittedLines: 0,
          truncated: false,
          redactedCount: 0
        } as T
      }
      if (action === 'restore.diff') {
        return {
          jobId: String(data.jobId),
          relPath: String(data.relPath),
          targetPath: String(data.targetPath),
          restoredPath: `/var/lib/server-ops-agent-root/restores/${String(data.jobId)}/files/${String(data.relPath)}`,
          restoredSha256: 'a'.repeat(64),
          targetSha256: 'b'.repeat(64),
          targetExists: true,
          identical: false,
          unifiedDiff: '--- live\n+++ restored\n-bad\n+good',
          addedLines: 1,
          removedLines: 1,
          totalBytes: 40,
          returnedBytes: 40,
          omittedLines: 0,
          truncated: false,
          redactedCount: 0
        } as T
      }
      if (action === 'restore.apply.preview') {
        return {
          confirmToken: 'app_0123456789abcdef0123456789abcdef',
          expiresAt: 1764375300,
          restoreJobId: String(data.restoreJobId),
          relPath: String(data.relPath),
          targetPath: String(data.targetPath),
          restoredPath: `/var/lib/server-ops-agent-root/restores/${String(data.restoreJobId)}/files/${String(data.relPath)}`,
          rollbackBackupPath: `/var/lib/server-ops-agent-root/restores/${String(data.restoreJobId)}/rollback-orig/${String(data.relPath)}`,
          restoredSha256: 'a'.repeat(64),
          targetSha256: 'b'.repeat(64),
          targetExists: true,
          identical: false,
          unifiedDiff: '--- live\n+++ restored\n-bad\n+good',
          addedLines: 1,
          removedLines: 1,
          truncated: false,
          omittedLines: 0,
          redactedCount: 0,
          verifyType: 'nginx',
          availableSpaceBytes: 20 * 1024 * 1024 * 1024,
          spaceCheckPassed: true,
          warnings: []
        } as T
      }
      if (action === 'restore.apply') {
        return {
          jobId: 'job-apply-0004',
          kind: 'restore-apply',
          state: 'done',
          createdAt: 1764374400,
          result: { applied: true, rolledBack: false }
        } as T
      }
      if (action === 'service.control') {
        return {
          jobId: 'job-svc-0005',
          kind: 'service-control',
          state: 'done',
          createdAt: 1764374400,
          result: { executed: true }
        } as T
      }
      if (action === 'agent-observations') {
        return {
          serverId: serverId ?? 'srv-gate-01',
          hostname: 'srv-gate-01',
          collectedAt: 1764374400,
          overview: fixtureHealthy.overview,
          recentIncidents: [],
          latestReport: fixtureHealthy.overview.todayReport
        } as T
      }
      if (action === 'vault.status') return fixtureDualCloudTimeMachine.vaultStatus as T
      if (action === 'snapshot.list') return fixtureDualCloudTimeMachine.snapshotList as T
      if (action === 'browse') return fixtureDualCloudTimeMachine.browse as T
      if (action === 'diff') return fixtureDualCloudTimeMachine.diff as T
      if (action === 'snapshot.now') {
        return { jobId: 'job-snap-0001', kind: 'snapshot', state: 'queued', createdAt: 1764374400 } as T
      }
      if (action === 'vault.retry') {
        return { jobId: 'job-retry-0002', kind: 'vault-retry', state: 'queued', createdAt: 1764374400 } as T
      }
      if (action === 'restore.preview') {
        const preview: RestorePreviewResponse = {
          confirmToken: 'tok_0123456789abcdef0123456789abcdef',
          expiresAt: 1764375300,
          point: String(data.point),
          vaultId: String(data.vaultId ?? 'workspace-local'),
          sourceLabel: 'Local Archive',
          paths: (data.paths as string[]) ?? [],
          directory: '/var/lib/server-ops-agent-root/restores/job-restore-0003/files',
          overwriteOriginal: false,
          estimatedBytes: 4096,
          availableSpaceBytes: 20 * 1024 * 1024 * 1024,
          spaceCheckPassed: true,
          warnings: []
        }
        return preview as T
      }
      if (action === 'restore') {
        return { jobId: 'job-restore-0003', kind: 'restore', state: 'done', createdAt: 1764374400 } as T
      }
      if (action === 'job.status') {
        const job: JobStatus = {
          jobId: String(data.jobId),
          kind: 'restore',
          state: 'done',
          createdAt: 1764374400,
          finishedAt: 1764374402,
          result: { directory: '/var/lib/server-ops-agent-root/restores/job-restore-0003/files' }
        }
        return job as T
      }
      return {} as T
    },
    probeHostFingerprint: async (host, port = 22) => ({
      host,
      port,
      fingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      keyType: 'ssh-ed25519'
    }),
    deployProbe: async (input) => {
      const probe: DeployProbeExtendedResult = {
        host: input.host,
        osId: 'ubuntu',
        osVersion: '22.04',
        arch: 'x64',
        hasSystemd: true,
        sudoNonInteractive: true,
        systemNodeVersion: 'v22.22.0',
        bundledNodeInstalled: false,
        bundledNodeVersion: null,
        installedServiceVersion: null,
        serviceActive: false,
        python3Version: '3.10.12',
        hasNcUnixSocket: true,
        resticVersion: '0.12.1',
        rootAvailBytes: 20 * 1024 * 1024 * 1024,
        readyToInstall: true,
        warnings: [],
        detected: { docker: true, caddy: false, mounts: ['/', '/data'] }
      }
      return probe
    },
    deployInstall: async (input) => {
      writeCalls.push({ op: 'deployInstall', payload: input })
      const outcome: DeployInstallOutcome = {
        ok: true,
        serverId: 'srv-gate-new',
        host: input.host,
        version: fixtureHealthy.serviceInfo.version,
        reconnected: true,
        grantedGroups: ['server-ops-read', 'server-ops-admin'],
        serviceInfo: fixtureHealthy.serviceInfo,
        overview: fixtureHealthy.overview
      }
      return outcome
    },
    deployStatus: async () => ({
      installed: true,
      active: true,
      version: fixtureHealthy.serviceInfo.version,
      protocolVersion: 1,
      serverId: 'srv-gate-01',
      readSocketReady: true,
      adminSocketReady: true,
      jobRunnerReady: true,
      capabilities: fixtureHealthy.serviceInfo.capabilities ?? []
    })
  }

  return { bridge, writeCalls }
}

function makeExec(signal?: AbortSignal): ToolExecutionContext {
  return {
    agent: {
      id: 'gate-a1-session',
      session: { header: { cwd: WORKSPACE_CWD } }
    },
    ...(signal ? { signal } : {})
  }
}

async function mountDistWorkspaceTool(options: {
  askHandler?: AskHandler
  includeUserQuestions?: boolean
}): Promise<{
  ctx: Context
  tools: HostToolsService
  writeCalls: Array<{ op: string; payload: unknown }>
  mod: { name?: string; inject?: unknown; apply: (ctx: unknown, cfg?: unknown) => void }
}> {
  const distPath = path.resolve(rootDir, 'dist/workspace-tool.js')
  expect(existsSync(distPath), 'dist/workspace-tool.js must exist before running Gate A1').toBe(true)
  const mod = (await import(pathToFileURL(distPath).href)) as {
    name?: string
    inject?: unknown
    apply: (ctx: unknown, cfg?: unknown) => void
  }

  const ctx = new Context()
  // Mount services as separate Cordis plugins (matching real DSH host fiber isolation)
  ctx.plugin(HostToolsService)
  ctx.plugin(HostSystemPromptService)
  if (options.includeUserQuestions !== false && options.askHandler) {
    ctx.plugin(HostUserQuestionsService, { handler: options.askHandler })
  }

  const { bridge, writeCalls } = createGateBridge()
  ctx.plugin(mod as any, {
    bridge,
    backup: { pollIntervalMs: 1 },
    recovery: { pollAttempts: 1, pollDelayMs: 1 }
  })
  // Allow Cordis microtask injection queue to flush
  await new Promise((r) => setTimeout(r, 15))

  const tools = ctx.get('tools' as any) as HostToolsService
  return { ctx, tools, writeCalls, mod }
}

function readCordisVersionFromAsar(asarPath: string): string | null {
  const fd = openSync(asarPath, 'r')
  try {
    const hdr = Buffer.alloc(16)
    readSync(fd, hdr, 0, 16, 0)
    const headerSize = hdr.readUInt32LE(4)
    const jsonLen = hdr.readUInt32LE(12)
    const jsonBuf = Buffer.alloc(jsonLen)
    readSync(fd, jsonBuf, 0, jsonLen, 16)
    const tree = JSON.parse(jsonBuf.toString('utf8')) as {
      files?: Record<string, any>
    }
    const entry =
      tree.files?.node_modules?.files?.['@deepseek-ai']?.files?.cordis?.files?.['package.json']
    if (!entry || typeof entry.size !== 'number') return null
    const dataStart = 8 + headerSize + Number(entry.offset)
    const buf = Buffer.alloc(entry.size)
    readSync(fd, buf, 0, entry.size, dataStart)
    const pkg = JSON.parse(buf.toString('utf8')) as { version?: string }
    return typeof pkg.version === 'string' ? pkg.version : null
  } finally {
    closeSync(fd)
  }
}

describe('Gate A1 · Real Cordis 4.1.0 Host Contract', () => {
  it('A1a: loads dist/plugin.js inside real Cordis 4.1.0 Context and registers /server-operations/api route', async () => {
    const distPluginPath = path.resolve(rootDir, 'dist/plugin.js')
    expect(existsSync(distPluginPath), 'dist/plugin.js must exist').toBe(true)
    const pluginMod = (await import(pathToFileURL(distPluginPath).href)) as Record<string, unknown>

    const ctx = new Context()
    const registeredRoutes: Array<{ kind: string; path: string }> = []
    new HostKvBackendService(ctx)
    new HostSimpleService(ctx, 'workspaceRegistry', {})
    new HostSimpleService(ctx, 'agents', {})
    new HostSimpleService(ctx, 'agentPresets', {})
    new HostSimpleService(ctx, 'connection', {
      browserPeer: { id: 'browser' },
      admit: () => ({ peer: { id: 'browser' } })
    })
    new HostSimpleService(ctx, 'webServer', {
      register(route: { kind: string; path: string }) {
        registeredRoutes.push({ kind: route.kind, path: route.path })
        return () => {}
      }
    })

    ctx.plugin(pluginMod as any, {})
    await new Promise((r) => setTimeout(r, 15))

    expect(registeredRoutes.some((r) => r.path === '/server-operations/api')).toBe(true)
  })

  it('A1a: dist/workspace-tool.js declares userQuestions in Cordis inject metadata', async () => {
    const distPath = path.resolve(rootDir, 'dist/workspace-tool.js')
    const mod = (await import(pathToFileURL(distPath).href)) as { inject?: unknown }
    const inj = mod.inject
    const hasUserQuestions =
      (Array.isArray(inj) && inj.includes('userQuestions')) ||
      (typeof inj === 'object' &&
        inj !== null &&
        !Array.isArray(inj) &&
        ((Array.isArray((inj as { required?: unknown[] }).required) &&
          (inj as { required: unknown[] }).required.includes('userQuestions')) ||
          (Array.isArray((inj as { optional?: unknown[] }).optional) &&
            (inj as { optional: unknown[] }).optional.includes('userQuestions'))))

    expect(
      hasUserQuestions,
      `dist/workspace-tool.js inject=${JSON.stringify(inj)} must declare "userQuestions" (required or optional) so real Cordis 4.1.0 does not throw "cannot get property \\"userQuestions\\" without inject"`
    ).toBe(true)
  })

  it('A1a: auto-enumerates all registered tools against TOOL_MANIFEST (zero unlisted tools)', async () => {
    const { tools } = await mountDistWorkspaceTool({
      askHandler: async () => ({ answers: [] })
    })

    const registeredNames = [...tools.registered.keys()].sort()
    const manifestNames = Object.keys(TOOL_MANIFEST).sort()

    expect(registeredNames.length).toBe(manifestNames.length)
    expect(registeredNames.length).toBeGreaterThanOrEqual(19)
    const unlisted = registeredNames.filter((n) => !Object.hasOwn(TOOL_MANIFEST, n))
    const missing = manifestNames.filter((n) => !tools.registered.has(n))
    expect(unlisted, `Unlisted tools found in registry: ${unlisted.join(', ')}`).toEqual([])
    expect(missing, `Expected tools missing from registry: ${missing.join(', ')}`).toEqual([])
  })

  it('A1a: executes golden path for every read-only & direct-job tool inside real Cordis 4.1.0', async () => {
    const { tools } = await mountDistWorkspaceTool({
      askHandler: async () => ({ answers: [] })
    })

    for (const [toolName, spec] of Object.entries(TOOL_MANIFEST)) {
      if (spec.requiresConfirmation) continue
      const def = tools.registered.get(toolName)
      expect(def, `Missing tool definition for ${toolName}`).toBeDefined()
      const output = await def!.execute(spec.sampleArgs(), makeExec())
      expect(output, `${toolName} golden execution must return an object`).toBeTypeOf('object')
    }
  })

  const interactiveWriteTools = Object.entries(TOOL_MANIFEST).filter(
    ([, spec]) => spec.writes && spec.requiresConfirmation
  )

  for (const [toolName, spec] of interactiveWriteTools) {
    describe(`A1a write-tool 4-path Cordis contract: ${toolName}`, () => {
      it('path 1/4: approve via real Cordis userQuestions submits write', async () => {
        const { tools, writeCalls } = await mountDistWorkspaceTool({
          askHandler: async ({ questions }) => ({
            answers: [{ id: questions[0].id, selected: [spec.acceptLabel!] }]
          })
        })
        const def = tools.registered.get(toolName)!
        const result = (await def.execute(spec.sampleArgs(), makeExec())) as { status?: string }
        expect(['done', 'installed', 'submitted', 'queued', 'running']).toContain(result.status)
        expect(writeCalls.length).toBeGreaterThanOrEqual(1)
      })

      it('path 2/4: reject via real Cordis userQuestions performs 0 writes', async () => {
        const { tools, writeCalls } = await mountDistWorkspaceTool({
          askHandler: async ({ questions }) => ({
            answers: [{ id: questions[0].id, selected: [spec.rejectLabel!] }]
          })
        })
        const def = tools.registered.get(toolName)!
        const result = (await def.execute(spec.sampleArgs(), makeExec())) as { status?: string }
        expect(result.status).toBe('not_submitted')
        expect(writeCalls).toHaveLength(0)
      })

      it('path 3/4: AbortSignal abort cancels confirmation with 0 writes', async () => {
        const controller = new AbortController()
        controller.abort(new Error('user aborted confirmation'))
        const { tools, writeCalls } = await mountDistWorkspaceTool({
          askHandler: async ({ questions, signal }) => {
            if (signal?.aborted) {
              return { answers: [{ id: questions[0].id, selected: [spec.acceptLabel!] }] }
            }
            return { answers: [{ id: questions[0].id, selected: [spec.acceptLabel!] }] }
          }
        })
        const def = tools.registered.get(toolName)!
        let outcome: { status?: string } | undefined
        try {
          outcome = (await def.execute(spec.sampleArgs(), makeExec(controller.signal))) as {
            status?: string
          }
        } catch (err) {
          // Throwing an abort error is acceptable ONLY if it is NOT a Cordis missing-inject crash
          expect(String(err)).not.toContain('without inject')
        }
        if (outcome) {
          expect(outcome.status).toBe('not_submitted')
        }
        expect(writeCalls).toHaveLength(0)
      })

      it('path 4/4: unavailable userQuestions fails closed cleanly without Cordis inject crash (0 writes)', async () => {
        // 4a. In real Cordis 4.1.0, `inject` entries are strictly required: omitting `userQuestions`
        // keeps the workspace-tool fiber inactive so write tools cannot be invoked (0 writes).
        const unmounted = await mountDistWorkspaceTool({
          includeUserQuestions: false
        })
        expect(unmounted.tools.registered.get(toolName)).toBeUndefined()
        expect(unmounted.writeCalls).toHaveLength(0)

        // 4b. When `userQuestions` is provided in a non-interactive host (missing `ask`),
        // invoking the write tool must fail closed with a user-facing error and 0 writes.
        const distPath = path.resolve(rootDir, 'dist/workspace-tool.js')
        const mod = (await import(pathToFileURL(distPath).href)) as {
          apply: (ctx: unknown, cfg?: unknown) => void
        }
        const ctx = new Context()
        ctx.plugin(HostToolsService)
        ctx.plugin(HostSystemPromptService)
        new HostSimpleService(ctx, 'userQuestions', {})
        const { bridge, writeCalls } = createGateBridge()
        ctx.plugin(mod as any, {
          bridge,
          backup: { pollIntervalMs: 1 },
          recovery: { pollAttempts: 1, pollDelayMs: 1 }
        })
        await new Promise((r) => setTimeout(r, 15))

        const tools = ctx.get('tools' as any) as HostToolsService
        const def = tools.registered.get(toolName)!
        expect(def).toBeDefined()
        let caught: unknown
        try {
          await def.execute(spec.sampleArgs(), makeExec())
        } catch (err) {
          caught = err
        }
        expect(caught, `${toolName} must fail closed when userQuestions is unavailable`).toBeInstanceOf(
          Error
        )
        const msg = (caught as Error).message
        expect(msg, 'Must fail with user-facing fail-closed message, not Cordis proxy error').not.toContain(
          'without inject'
        )
        expect(msg).toContain('真人确认')
        expect(writeCalls).toHaveLength(0)
      })
    })
  }

  it('A1b: aligns pinned @deepseek-ai/cordis version and CLI config dump with installed DSH app (macOS host)', () => {
    const appPath = '/Applications/DeepSeek Harness.app'
    if (!existsSync(appPath)) {
      return
    }

    const pkg = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8')) as {
      devDependencies?: Record<string, string>
    }
    const pinnedVersion = pkg.devDependencies?.['@deepseek-ai/cordis']
    expect(pinnedVersion, 'devDependencies["@deepseek-ai/cordis"] must be explicitly pinned').toBeTruthy()

    const asarPath = path.join(appPath, 'Contents/Resources/app.asar')
    if (existsSync(asarPath)) {
      const hostVersion = readCordisVersionFromAsar(asarPath)
      expect(hostVersion).toBe(pinnedVersion)
    }

    const dshCli = path.join(appPath, 'Contents/Resources/runtime/cli/bin/dsh')
    if (existsSync(dshCli)) {
      const profileHome = mkdtempSync(path.join(rootDir, '.test-cordis-'))
      try {
        const yamlOut = execFileSync(dshCli, ['--profile', 'headless', '--dump-default-config'], {
          encoding: 'utf8', timeout: 15_000, env: { ...process.env, DSH_HOME: profileHome }
        })
        expect(yamlOut).toContain('@deepseek-ai/dsh-user-questions')
      } finally {
        rmSync(profileHome, { recursive: true, force: true })
      }
    }
  })
})
