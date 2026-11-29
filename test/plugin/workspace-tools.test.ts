import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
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
import {
  ALL_OPS_TOOL_NAMES,
  apply,
  type WorkspaceToolContext
} from '../../src/plugin/workspace-tool.js'
import { formatPreviewWarnings } from '../../src/plugin/tools/recovery.js'
import type {
  RegisteredToolDefinition,
  ToolExecutionContext,
  UserQuestionItem,
  UserQuestionsService
} from '../../src/plugin/tools/shared.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pluginSrcDir = path.resolve(__dirname, '../../src/plugin')

interface Harness {
  tools: Map<string, RegisteredToolDefinition<any>>
  guard: ((exec: { name: string }) => string | undefined) | undefined
  restrictedAllow: string[] | undefined
  promptText: string
  execFor: (cwd: string) => ToolExecutionContext
}

function createToolHarness(
  bridge: PluginRuntimeBridge,
  userQuestions?: UserQuestionsService
): Harness {
  const tools = new Map<string, RegisteredToolDefinition<any>>()
  let guard: ((exec: { name: string }) => string | undefined) | undefined
  let restrictedAllow: string[] | undefined
  let promptText = ''
  const listeners = new Map<string, Array<(payload: any) => void>>()

  const ctx: WorkspaceToolContext = {
    tools: {
      guard(fn) {
        guard = fn
      },
      register(tool) {
        tools.set(tool.name, tool)
      }
    },
    systemPrompt: {
      section({ text }) {
        promptText = text
      }
    },
    userQuestions,
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
    }
  }

  apply(ctx, {
    bridge,
    backup: { pollIntervalMs: 1 },
    recovery: { pollAttempts: 3, pollDelayMs: 1 }
  })

  // Trigger agent/created to verify tool restriction
  for (const fn of listeners.get('agent/created') ?? []) {
    fn({
      agent: {
        ctx: {
          tools: {
            restrict({ allow }: { allow: string[] }) {
              restrictedAllow = allow
            }
          }
        }
      }
    })
  }

  return {
    tools,
    guard,
    restrictedAllow,
    promptText,
    execFor: (cwd: string) => ({
      agent: {
        id: 'agent-session-01',
        session: { header: { cwd } }
      }
    })
  }
}

function createMockBridge(overrides: Partial<PluginRuntimeBridge> = {}): {
  bridge: PluginRuntimeBridge
  daemonCalls: Array<{ action: RpcVerb; data: Record<string, unknown>; serverId?: string }>
} {
  const daemonCalls: Array<{ action: RpcVerb; data: Record<string, unknown>; serverId?: string }> = []
  const targets: Record<string, { host: string; serverId: string }> = {
    '/home/user/.dsh/workspaces/server-ops/srv-node-a': {
      host: 'app-node-a',
      serverId: 'srv-node-a'
    },
    '/home/user/.dsh/workspaces/server-ops/srv-node-b': {
      host: 'db-node-b',
      serverId: 'srv-node-b'
    }
  }

  const bridge: PluginRuntimeBridge = {
    workspaceTarget: (cwd) => (cwd && targets[cwd] ? targets[cwd] : null),
    getServerConfig: (serverId) =>
      serverId === 'srv-node-a'
        ? {
            host: '198.51.100.10',
            port: 22,
            user: 'opsuser',
            fingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
            keyPath: ''
          }
        : null,
    daemon: async <T = unknown>(action: RpcVerb, data: Record<string, unknown> = {}, serverId?: string) => {
      daemonCalls.push({ action, data, serverId })
      if (action === 'agent-observations') {
        return {
          serverId: serverId ?? 'srv-node-a',
          hostname: (data.host as string) ?? 'app-node-a',
          collectedAt: 1764374400,
          overview: fixtureHealthy.overview,
          recentIncidents: [],
          latestReport: fixtureHealthy.overview.todayReport
        } as T
      }
      if (action === 'agent-record') {
        return {
          found: true,
          recordId: String(data.id),
          kind: 'report',
          report: fixtureHealthy.reportDetail
        } as T
      }
      if (action === 'resource-history') {
        return fixtureHealthy.resourceHistory as T
      }
      if (action === 'vault.status') {
        return fixtureDualCloudTimeMachine.vaultStatus as T
      }
      if (action === 'snapshot.list') {
        return fixtureDualCloudTimeMachine.snapshotList as T
      }
      if (action === 'browse') {
        return fixtureDualCloudTimeMachine.browse as T
      }
      if (action === 'diff') {
        return fixtureDualCloudTimeMachine.diff as T
      }
      if (action === 'snapshot.now') {
        return {
          jobId: 'job-snap-0001',
          kind: 'snapshot',
          state: 'queued',
          createdAt: 1764374400
        } as T
      }
      if (action === 'vault.retry') {
        return {
          jobId: 'job-retry-0002',
          kind: 'vault-retry',
          state: 'queued',
          createdAt: 1764374400
        } as T
      }
      if (action === 'restore.preview') {
        const preview: RestorePreviewResponse = {
          confirmToken: 'tok_0123456789abcdef0123456789abcdef',
          expiresAt: 1764375300,
          point: String(data.point),
          vaultId: String(data.vaultId ?? 'local-archive'),
          sourceLabel: '本地封存',
          paths: (data.paths as string[]) ?? [],
          directory: '/data/workspace-backup/restored/20251129-isolated',
          overwriteOriginal: false,
          estimatedBytes: 24576,
          availableSpaceBytes: 20 * 1024 * 1024 * 1024,
          spaceCheckPassed: true,
          warnings: []
        }
        return preview as T
      }
      if (action === 'restore') {
        return {
          jobId: 'job-restore-0003',
          kind: 'restore',
          state: 'running',
          createdAt: 1764374400
        } as T
      }
      if (action === 'job.status') {
        const job: JobStatus = {
          jobId: String(data.jobId),
          kind: 'restore',
          state: 'done',
          createdAt: 1764374400,
          finishedAt: 1764374405,
          result: { directory: '/data/workspace-backup/restored/20251129-isolated' }
        }
        return job as T
      }
      return {} as T
    },
    probeHostFingerprint: async (host, port = 22) => ({
      host,
      port,
      fingerprint: 'SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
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
        systemNodeVersion: 'v12.22.9',
        bundledNodeInstalled: false,
        bundledNodeVersion: null,
        installedServiceVersion: null,
        serviceActive: false,
        python3Version: '3.10.12',
        hasNcUnixSocket: true,
        resticVersion: '0.12.1',
        rootAvailBytes: 15 * 1024 * 1024 * 1024,
        readyToInstall: true,
        warnings: [],
        detected: { docker: true, caddy: false, mounts: ['/', '/data'] }
      }
      return probe
    },
    deployInstall: async (input) => {
      const outcome: DeployInstallOutcome = {
        ok: true,
        serverId: 'srv-new-01',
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
      serverId: 'srv-node-a',
      readSocketReady: true,
      adminSocketReady: true,
      jobRunnerReady: true,
      capabilities: fixtureHealthy.serviceInfo.capabilities ?? []
    }),
    ...overrides
  }

  return { bridge, daemonCalls }
}

describe('Workspace tools: guard, restrict, and 4 tool groups', () => {
  it('registers all 19 tools, guards unauthorized tools, and restricts agent toolset', () => {
    const { bridge } = createMockBridge()
    const harness = createToolHarness(bridge)

    expect([...harness.tools.keys()].sort()).toEqual([...ALL_OPS_TOOL_NAMES].sort())
    expect(harness.tools.size).toBe(19)
    expect(harness.restrictedAllow).toEqual([...ALL_OPS_TOOL_NAMES])
    expect(harness.guard?.({ name: 'read_host_observations' })).toBeUndefined()
    expect(harness.guard?.({ name: 'recover_workspace_items' })).toBeUndefined()
    expect(harness.guard?.({ name: 'deploy_install' })).toBeUndefined()
    expect(harness.guard?.({ name: 'run_shell_command' })).toBeTruthy()
    expect(harness.promptText).toContain('read_host_observations')
    expect(harness.promptText).toContain('recover_workspace_items')
    expect(harness.promptText).toContain('deploy_install')
  })

  it('Group 1 (observe): dynamically resolves any registered serverId and queries observations, records, and mount history', async () => {
    const { bridge, daemonCalls } = createMockBridge()
    const harness = createToolHarness(bridge)
    const observe = harness.tools.get('read_host_observations')!

    // Unregistered workspace is rejected
    await expect(observe.execute({}, harness.execFor('/tmp/unregistered'))).rejects.toThrow(
      '请从已登记主机的运维工作区打开会话'
    )

    // Dynamic server B observations
    const obs = (await observe.execute(
      {},
      harness.execFor('/home/user/.dsh/workspaces/server-ops/srv-node-b')
    )) as { serverId: string; availableMounts: string[]; capabilities: string[] }
    expect(obs.serverId).toBe('srv-node-b')
    expect(obs.availableMounts).toEqual(['/', '/data'])
    expect(obs.capabilities).toContain('backup-restic')

    // Record lookup
    const rec = await observe.execute(
      { recordId: 'rep-2025-11-29' },
      harness.execFor('/home/user/.dsh/workspaces/server-ops/srv-node-a')
    )
    expect(rec).toMatchObject({ found: true, recordId: 'rep-2025-11-29', serverId: 'srv-node-a' })

    // Dynamic mount resource history with hours -> range mapping
    await observe.execute(
      { resource: 'mount:/data', hours: 6, includeTopDirs: true },
      harness.execFor('/home/user/.dsh/workspaces/server-ops/srv-node-a')
    )
    expect(daemonCalls.at(-1)).toEqual({
      action: 'resource-history',
      data: { resource: 'mount:/data', range: '6h', includeTopDirs: true },
      serverId: 'srv-node-a'
    })
  })

  it('Group 2 (backup): reads vaults, lists/browses snapshots, rejects traversal, triggers & polls jobs', async () => {
    const { bridge, daemonCalls } = createMockBridge()
    const harness = createToolHarness(bridge)
    const exec = harness.execFor('/home/user/.dsh/workspaces/server-ops/srv-node-a')

    const status = await harness.tools.get('read_backup_status')!.execute({}, exec)
    expect(status).toMatchObject({ serverId: 'srv-node-a', primaryEngine: 'duplicity-legacy' })

    const snaps = await harness.tools.get('list_backup_snapshots')!.execute({ limit: 10 }, exec)
    expect(snaps).toMatchObject({ serverId: 'srv-node-a' })

    const browse = await harness.tools
      .get('browse_backup_files')!
      .execute({ point: '20251129T000000Z', path: 'projects/handbook', onlyChanged: true }, exec)
    expect(browse).toMatchObject({ point: '20251129T000000Z' })

    // Path traversal blocked before RPC
    await expect(
      harness.tools
        .get('browse_backup_files')!
        .execute({ point: '20251129T000000Z', path: '../etc/shadow' }, exec)
    ).rejects.toThrow()

    const snapJob = await harness.tools
      .get('trigger_backup_snapshot')!
      .execute({ vaultId: 'local-archive', label: 'manual-check' }, exec)
    expect(snapJob).toMatchObject({ status: 'submitted', jobId: 'job-snap-0001' })

    const retryJob = await harness.tools
      .get('retry_backup_destination')!
      .execute({ vaultId: 'google-drive' }, exec)
    expect(retryJob).toMatchObject({ status: 'submitted', jobId: 'job-retry-0002' })

    const polled = await harness.tools
      .get('read_backup_job')!
      .execute({ jobId: 'job-snap-0001', waitSeconds: 1 }, exec)
    expect(polled).toMatchObject({ jobId: 'job-snap-0001', state: 'done' })
    expect(daemonCalls.map((c) => c.action)).toEqual([
      'vault.status',
      'snapshot.list',
      'browse',
      'snapshot.now',
      'vault.retry',
      'job.status'
    ])
  })

  it('Group 3 (recovery): rejection produces 0 writes; approval submits restore with confirmToken and returns done job receipt', async () => {
    const exec = {
      agent: {
        id: 'agent-session-02',
        session: { header: { cwd: '/home/user/.dsh/workspaces/server-ops/srv-node-a' } }
      }
    }

    // 1. Rejection path -> ZERO restore calls
    const { bridge: rejectBridge, daemonCalls: rejectCalls } = createMockBridge()
    const rejectPrompts: UserQuestionItem[] = []
    const rejectHarness = createToolHarness(rejectBridge, {
      async ask({ questions }) {
        rejectPrompts.push(...questions)
        return { answers: [{ id: questions[0].id, selected: ['暂不恢复'] }] }
      }
    })

    const diffRes = await rejectHarness.tools
      .get('find_missing_workspace_items')!
      .execute({ day: '2025-11-29', fromTime: '00:00', untilTime: '24:00', directory: 'projects' }, exec)
    expect(diffRes).toMatchObject({ serverId: 'srv-node-a', timezone: 'Asia/Shanghai' })

    const rejected = await rejectHarness.tools.get('recover_workspace_items')!.execute(
      {
        point: '20251128T180000Z',
        paths: ['projects/handbook/deprecated-notes.md']
      },
      exec
    )
    expect(rejected).toMatchObject({ status: 'not_submitted' })
    expect(rejectPrompts).toHaveLength(1)
    expect(rejectPrompts[0].question).toContain('deprecated-notes.md')
    expect(rejectPrompts[0].question).toContain('/data/workspace-backup/restored/20251129-isolated')
    expect(rejectPrompts[0].question).toContain('不会被覆盖')
    expect(rejectPrompts[0].question).not.toContain('。；')
    expect(
      formatPreviewWarnings([
        '文件将仅恢复到全新隔离目录，不会覆盖当前工作区文件。',
        '当前目录体积为近似估算，最终以恢复时实际占用为准。'
      ])
    ).toBe('文件将仅恢复到全新隔离目录，不会覆盖当前工作区文件；当前目录体积为近似估算，最终以恢复时实际占用为准。')
    expect(rejectCalls.filter((c) => c.action === 'restore')).toHaveLength(0)

    // 2. Approval path -> restore called with confirmToken & short-polled to done
    const { bridge: approveBridge, daemonCalls: approveCalls } = createMockBridge()
    const approveHarness = createToolHarness(approveBridge, {
      async ask({ questions }) {
        return { answers: [{ id: questions[0].id, selected: ['确认恢复'] }] }
      }
    })

    const approved = await approveHarness.tools.get('recover_workspace_items')!.execute(
      {
        point: '20251128T180000Z',
        paths: ['projects/handbook/deprecated-notes.md']
      },
      exec
    )
    expect(approved).toMatchObject({
      status: 'done',
      jobId: 'job-restore-0003',
      directory: '/data/workspace-backup/restored/20251129-isolated'
    })
    const restoreCall = approveCalls.find((c) => c.action === 'restore')
    expect(restoreCall?.data).toMatchObject({
      confirmToken: 'tok_0123456789abcdef0123456789abcdef',
      point: '20251128T180000Z',
      paths: ['projects/handbook/deprecated-notes.md']
    })

    // 3. read_workspace_recovery
    const receipt = await approveHarness.tools
      .get('read_workspace_recovery')!
      .execute({ jobId: 'job-restore-0003' }, exec)
    expect(receipt).toMatchObject({ jobId: 'job-restore-0003', state: 'done' })

    // 4. Fail-closed when userQuestions is unavailable -> 0 writes
    const { bridge: noUqBridge, daemonCalls: noUqCalls } = createMockBridge()
    const noUqHarness = createToolHarness(noUqBridge)
    await expect(
      noUqHarness.tools.get('recover_workspace_items')!.execute(
        {
          point: '20251128T180000Z',
          paths: ['projects/handbook/deprecated-notes.md']
        },
        exec
      )
    ).rejects.toThrow('当前会话不支持真人确认交互')
    expect(noUqCalls.filter((c) => c.action === 'restore')).toHaveLength(0)
  })

  it('Group 4 (deploy): probes fingerprint first, rejection produces 0 installs, approval installs and verifies status', async () => {
    const installSpy = vi.fn(async () => ({
      ok: true as const,
      serverId: 'srv-new-01',
      host: '198.51.100.77',
      version: fixtureHealthy.serviceInfo.version,
      reconnected: true as const,
      grantedGroups: ['server-ops-read', 'server-ops-admin'],
      serviceInfo: fixtureHealthy.serviceInfo,
      overview: fixtureHealthy.overview
    }))

    // Rejection case
    const { bridge: rejectBridge } = createMockBridge({ deployInstall: installSpy })
    const askedQuestions: UserQuestionItem[] = []
    const rejectHarness = createToolHarness(rejectBridge, {
      async ask({ questions }) {
        askedQuestions.push(...questions)
        return { answers: [{ id: questions[0].id, selected: ['暂不安装'] }] }
      }
    })

    const fpStep = await rejectHarness.tools.get('deploy_probe')!.execute(
      { host: '198.51.100.77', username: 'opsuser' },
      {}
    )
    expect(fpStep).toMatchObject({
      needsFingerprintConfirmation: true,
      fingerprint: 'SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'
    })

    const probeStep = await rejectHarness.tools.get('deploy_probe')!.execute(
      {
        host: '198.51.100.77',
        username: 'opsuser',
        hostKeySha256: 'SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'
      },
      {}
    )
    expect(probeStep).toMatchObject({ readyToInstall: true, needsNode22Bootstrap: true })

    const rejectedInstall = await rejectHarness.tools.get('deploy_install')!.execute(
      {
        host: '198.51.100.77',
        username: 'opsuser',
        hostKeySha256: 'SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        grantAdminGroup: true
      },
      {}
    )
    expect(rejectedInstall).toMatchObject({ status: 'not_submitted' })
    expect(installSpy).not.toHaveBeenCalled()
    expect(askedQuestions[0].question).toContain('SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB')
    expect(askedQuestions[0].question).toContain('Node 22 LTS')
    expect(askedQuestions[0].question).toContain('server-ops-read 与 server-ops-admin')
    expect(askedQuestions[0].question).toContain('profile.yaml')

    // Approval case
    const { bridge: approveBridge } = createMockBridge({ deployInstall: installSpy })
    const approveHarness = createToolHarness(approveBridge, {
      async ask({ questions }) {
        return { answers: [{ id: questions[0].id, selected: ['确认安装'] }] }
      }
    })

    const installed = await approveHarness.tools.get('deploy_install')!.execute(
      {
        host: '198.51.100.77',
        username: 'opsuser',
        hostKeySha256: 'SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        grantAdminGroup: true
      },
      {}
    )
    expect(installed).toMatchObject({
      status: 'installed',
      reconnected: true,
      serverId: 'srv-new-01'
    })
    expect(installSpy).toHaveBeenCalledTimes(1)

    // deploy_status via workspace target
    const wsStatus = await approveHarness.tools
      .get('deploy_status')!
      .execute({}, approveHarness.execFor('/home/user/.dsh/workspaces/server-ops/srv-node-a'))
    expect(wsStatus).toMatchObject({ installed: true, active: true, serverId: 'srv-node-a' })
  })

  it('contains zero private hardcoded identifiers or legacy shims across all src/plugin/** files', () => {
    const forbidden = [
      /\blegacyLocal\b/,
      /prepareEventWorkspace/,
      /\/Users\/[A-Za-z0-9._-]+\/Library\//,
      /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
      /\bsk-[A-Za-z0-9]{20,}\b/
    ]

    function walk(dir: string): string[] {
      const files: string[] = []
      for (const entry of readdirSync(dir)) {
        const full = path.join(dir, entry)
        if (statSync(full).isDirectory()) files.push(...walk(full))
        else if (full.endsWith('.ts')) files.push(full)
      }
      return files
    }

    for (const file of walk(pluginSrcDir)) {
      const content = readFileSync(file, 'utf8')
      for (const pattern of forbidden) {
        expect(content, `${path.relative(pluginSrcDir, file)} matched ${pattern}`).not.toMatch(
          pattern
        )
      }
    }
  })
})
