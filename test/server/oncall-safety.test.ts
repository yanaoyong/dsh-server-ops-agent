import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type JobStatus, validateCachePruneRequest } from '../../src/shared/protocol.js'
import { evaluateActionPolicy, validateRules, type ActionOutcome, type PolicyContext } from '../../src/shared/rules.js'
import { ServerLedger } from '../../src/server/ledger.js'
import { OncallEngine, type OncallEvent, type OncallRpcAdapter } from '../../src/server/oncall/engine.js'
import type { OncallProposedAction } from '../../src/server/oncall/llm-client.js'
import { loadRulesFromDisk, OncallServiceRunner } from '../../src/server/oncall/runner.js'

const dirs: string[] = []
function tempDir() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dsh-oncall-'))
  dirs.push(tmp)
  return tmp
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const rules = validateRules({ l1: {
  serviceRestartAllowlisted: { enabled: true, allowUnits: ['codeg2.service'], allowContainers: ['codeg2'] },
  restorePurgeExpired: true,
  backupSnapshotNow: { enabled: true, allowVaults: ['workspace'] },
  cachePrune: { aptCache: 'observe', dockerBuildCache: 'enforce' }
} })
const service: OncallProposedAction = {
  action: 'service.control', target: 'codeg2', targetType: 'container', operation: 'restart', rationale: 'health'
}
const policy = (action: string, target: string, ctx?: PolicyContext) =>
  evaluateActionPolicy(rules, action, target, null, 100, ctx)

describe('Oncall policy and privileged execution', () => {
  it('binds restart allowlists and disk signals to their exact type and mount', () => {
    expect(policy(service.action, 'codeg2', service).level).toBe('L1')
    expect(policy(service.action, 'codeg2.service', { ...service, targetType: 'systemd' }).level).toBe('L1')
    for (const [target, ctx] of [
      ['codeg2.service', service], ['codeg2', { ...service, targetType: 'systemd' }],
      ['codeg2', { operation: 'restart' }], ['codeg2', { ...service, operation: 'reload' }]
    ] as const) expect(policy(service.action, target, ctx).level).toBe('L2')
    for (const triggerKind of ['manual', 'daily_report'] as const) {
      expect(policy(service.action, 'codeg2', { ...service, triggerKind })).toMatchObject({ level: 'L0', allowed: false })
    }
    for (const [triggerKind, signal] of [['incident', 'disk:/'], ['trend_precursor', 'precursor:disk:/']] as const) {
      expect(policy('cache.prune', 'apt_cache', { triggerKind, signal }).allowed).toBe(true)
      expect(policy('cache.prune', 'apt_cache', { triggerKind, signal, mount: '/data' }).allowed).toBe(false)
      expect(policy('cache.prune', 'apt_cache', { triggerKind, signal: signal + 'data' }).allowed).toBe(false)
      expect(policy('restore.purge_expired', 'host', { triggerKind, signal: signal + 'data' }).allowed).toBe(true)
    }
    for (const action of ['cache.prune', 'restore.purge_expired']) {
      for (const ctx of [{}, { triggerKind: 'job_failed', signal: 'disk:/' },
        { triggerKind: 'incident', signal: 'precursor:disk:/' }, { triggerKind: 'incident', signal: 'cpu' }] as const) {
        expect(policy(action, 'apt_cache', ctx).allowed).toBe(false)
      }
    }
  })

  it('defaults both presets off and exposes parse failures with all L1 disabled', () => {
    expect(validateRules({}).l1.cachePrune).toEqual({ aptCache: 'off', dockerBuildCache: 'off' })
    const file = path.join(tempDir(), 'rules.yaml')
    for (const suffix of ['broken yaml', '    aptCache: "*"','    command: clean','    __proto__: {}']) {
      writeFileSync(file, 'l1:\n  restorePurgeExpired: true\n  cachePrune:\n' + suffix)
      expect(loadRulesFromDisk(file)).toMatchObject({ exists: true, error: expect.any(String),
        rules: { enabled: false, l1: { restorePurgeExpired: false } } })
    }
    for (const extra of [{ preset: 'apt_*' }, { mode: 'off' }, { path: '/' }, { command: 'clean' }, { origin: 'root' }]) {
      expect(() => validateCachePruneRequest({ preset: 'apt_cache', mode: 'observe', ...extra })).toThrow()
    }
  })

  it('keeps manual and daily events read-only, rejects conflicting vaults, and derives job parameters from policy', async () => {
    let proposal = service
    const rpc: OncallRpcAdapter = {
      getDailyBudgetUsage: async () => ({ runs: 0, tokens: 0 }), recordRun: vi.fn(), read: vi.fn(),
      getCooldown: vi.fn(), executeL1: vi.fn(async () => ({ outcome: 'unknown' as const, jobId: 'job-test' })),
      recordOutcome: vi.fn(), createProposal: vi.fn()
    }
    const engine = new OncallEngine({ host: 'test', rules, rpc, llm: { isConfigured: () => true,
      complete: async () => ({ tokensUsed: 5, summary: 'suggestion', proposedAction: proposal }) } })
    const run = (kind: OncallEvent['kind']) => engine.handleEvent({ kind, signal: 'disk:/', title: 'local' })
    for (const kind of ['manual', 'daily_report'] as const) expect((await run(kind)).summary).toContain('仅 L0')
    for (const action of ['vault.unlock', 'snapshot.now']) {
      proposal = { action, target: 'workspace', vaultId: 'other', rationale: 'test' }
      expect((await run('incident')).summary).toContain('不一致')
    }
    expect(rpc.getCooldown).not.toHaveBeenCalled()
    expect(rpc.executeL1).not.toHaveBeenCalled()
    expect(rpc.createProposal).not.toHaveBeenCalled()
    proposal = service
    expect((await run('incident')).summary).toContain('执行中/结果待核实')
    expect(rpc.recordOutcome).toHaveBeenCalledWith(service.action, 'container:codeg2', 'unknown', expect.any(Number))
    for (const [preset, mode] of [['apt_cache', 'observe'], ['docker_build_cache', 'enforce']]) {
      proposal = { action: 'cache.prune', target: preset, rationale: 'disk' }
      await run('incident')
      expect(rpc.executeL1).toHaveBeenLastCalledWith('cache.prune', { preset, mode, origin: 'oncall-l1' })
    }
  })

  it('polls read.sock for terminal receipts, verifies the target and preserves failure history across unknown', async () => {
    let states: JobStatus['state'][] = ['queued', 'running', 'failed']
    let bad = true
    const id = 'job-test'
    const calls: string[] = []
    const runner = new OncallServiceRunner({
      jobTimeoutMs: 80, jobPollIntervalMs: 2,
      rpc: async <T>(sock: string, action: string, data?: Record<string, unknown>) => {
        calls.push(path.basename(sock) + '/' + action)
        if (action === 'job.status') {
          expect(data).toEqual({ jobId: id })
          return { jobId: id, state: states.length > 1 ? states.shift() : states[0] } as T
        }
        if (action === 'overview') return {
          services: { containers: [{ name: 'codeg2', status: bad ? 'bad' : 'ok' }] },
          metrics: { security: { failedUnits: [{ unit: 'codeg2.service' }] } }
        } as T
        return { jobId: id, state: 'queued' } as T
      }
    })
    const ledger = new ServerLedger(tempDir())
    const key = 'container:codeg2'
    const save = (outcome: ActionOutcome, ts: number) => ledger.recordActionOutcome('host', service.action, key, outcome, ts)
    const execute = () => runner.executeL1(service.action, { ...service, origin: 'oncall-l1' })
    try {
      expect(save((await execute()).outcome, 100).consecutiveFailures).toBe(1)
      expect(calls).toEqual(['admin.sock/service.control', ...Array(3).fill('read.sock/job.status')])
      states = ['running']
      const pending = save((await execute()).outcome, 2000)
      expect(pending).toMatchObject({ lastResult: 'unknown', firstFailureAt: 100, consecutiveFailures: 1, lastAttemptAt: 2000 })
      expect(evaluateActionPolicy(rules, service.action, 'codeg2', pending, 2001, service).allowed).toBe(false)
      states = ['done']
      const failed = save((await execute()).outcome, 4000)
      expect(failed).toMatchObject({ lastResult: 'failed', consecutiveFailures: 2 })
      expect(evaluateActionPolicy(rules, service.action, 'codeg2', failed, 6000, service).level).toBe('L2')
      expect((await runner.executeL1(service.action, { targetType: 'systemd', target: 'codeg2.service' })).outcome).toBe('failed')
      bad = false
      expect(save((await execute()).outcome, 7000)).toMatchObject({ lastResult: 'ok', consecutiveFailures: 0 })
    } finally { ledger.close() }
  })

  it('rechecks the installed parser and the current rules for each queued L1 job, even in dry run', () => {
    const tmp = tempDir()
    for (const name of ['jobs', 'results', 'restores', 'lock']) mkdirSync(path.join(tmp, name), { mode: 0o700 })
    const script = path.join(tmp, 'job-runner.py')
    copyFileSync('linux/job-runner.py', script)
    copyFileSync('dist/server.js', path.join(tmp, 'server.js'))
    const rulesPath = path.join(tmp, 'rules.yaml')
    const id = 'job-l1-recheck'
    const env = { ...process.env, SERVER_OPS_RULES: rulesPath, SERVER_OPS_NODE: process.execPath,
      SERVER_OPS_JOBS_DIR: path.join(tmp, 'jobs'), SERVER_OPS_RESULTS_DIR: path.join(tmp, 'results'),
      SERVER_OPS_RESTORE_ROOT: path.join(tmp, 'restores'), SERVER_OPS_LOCK_FILE: path.join(tmp, 'lock/runner.lock'),
      SERVER_OPS_EXPECTED_UID: String(process.getuid!()), SERVER_OPS_DRY_RUN: '1' }
    const run = (payload: Record<string, unknown>, yaml?: string) => {
      writeFileSync(path.join(tmp, 'jobs', id + '.json'), JSON.stringify({ ...payload, jobId: id, origin: 'oncall-l1' }), { mode: 0o600 })
      if (yaml !== undefined) writeFileSync(rulesPath, yaml, { mode: 0o644 })
      execFileSync('/usr/bin/python3', ['-I', script], { env })
      return JSON.parse(readFileSync(path.join(tmp, 'results', id + '.json'), 'utf8'))
    }
    const denied = { state: 'failed', error: 'L1 policy revoked or disallowed before execution' }
    const allow = 'enabled: true\nl1:\n  serviceRestartAllowlisted:\n    enabled: true\n    allowContainers: [codeg2]\n'
    for (const yaml of [undefined, 'invalid', allow + 'bogus: yes', allow.replace('enabled: true', 'enabled: false'), 'l1: {}']) {
      expect(run({ ...service }, yaml)).toMatchObject(denied)
    }
    const expired = path.join(tmp, 'restores/job-expired')
    mkdirSync(expired)
    writeFileSync(path.join(expired, 'keep'), 'protected')
    utimesSync(expired, 1, 1)
    env.SERVER_OPS_DRY_RUN = '0'
    expect(run({ action: 'restore.purge_expired' }, 'enabled: false\nl1:\n  restorePurgeExpired: true')).toMatchObject(denied)
    expect(readFileSync(path.join(expired, 'keep'), 'utf8')).toBe('protected')
    env.SERVER_OPS_DRY_RUN = '1'
    expect(run({ ...service }, allow)).toMatchObject({ state: 'done', result: { dryRun: true } })
    for (const job of [{ ...service, targetType: 'systemd' }, { ...service, operation: 'reload' },
      { action: 'restore.purge_expired' }, { action: 'snapshot.now', vaultId: 'other' },
      { action: 'vault.unlock', vaultId: 'other' }, { action: 'cache.prune', preset: 'apt_cache', mode: 'observe' }]) {
      expect(run(job, allow)).toMatchObject(denied)
    }
    expect(run({ action: 'cache.prune', preset: 'apt_cache', mode: 'enforce' },
      'l1:\n  cachePrune:\n    aptCache: observe')).toMatchObject(denied)
  })

  it('executes both cache presets against isolated files, process fixtures and command transcripts', () => {
    execFileSync('/usr/bin/python3', ['-I', '-B', 'test/server/cache-prune.py'], { stdio: 'pipe' })
  })

  it('suppresses flapping identical signal/summary incidents within incidentCooldownSec while allowing distinct incidents', async () => {
    const tmp = tempDir()
    const rulesPath = path.join(tmp, 'rules.yaml')
    writeFileSync(rulesPath, 'schemaVersion: 1\nenabled: true\nl0:\n  enabled: true\n', 'utf8')

    let nowSec = 1796550000
    let currentAlerts: Array<Record<string, unknown>> = [
      { id: 'inc-flap-1', kind: 'alert', title: 'systemd 单元失败 (1)', summary: 'dsh-base-baidu-upload.service', status: 'bad', ts: nowSec, closedAt: null, signal: 'systemd-failed', unread: true }
    ]
    const recordedRuns: Array<Record<string, unknown>> = []

    const runner = new OncallServiceRunner({
      runtimeDir: tmp,
      rulesPath,
      llmDir: path.join(tmp, 'no-llm'),
      incidentCooldownSec: 3600,
      nowFn: () => nowSec,
      rpc: (async (_sock: string, action: string, data?: Record<string, unknown>) => {
        if (action === 'service-info') return { hostname: 'flap-host', serverId: 'srv-flap', version: '0.5.0-beta.2', protocolVersion: 1 }
        if (action === 'oncall.meta.update') return { ok: true }
        if (action === 'overview') return { hostname: 'flap-host', todayReport: null,
          metrics: { security: { failedUnits: currentAlerts.map(a => ({ unit: a.summary })) } },
          services: {}, health: { status: 'warn' } }
        if (action === 'runtime.inspect') return { units: [{ unit: currentAlerts[0].summary, execMainStatus: 255 }] }
        if (action === 'logs.tail') return { lines: ['status=255'] }
        if (action === 'activity-list') return { items: currentAlerts, nextCursor: null, unreadAlerts: currentAlerts.length }
        if (action === 'job.list') return { jobs: [] }
        if (action === 'agent.runs') return { runs: [], budget: { dayKey: '2026-12-06', runsToday: recordedRuns.length, maxDailyRuns: 30, tokensToday: 0, maxDailyTokens: 200000, exhausted: false }, pendingProposals: 0 }
        if (action === 'agent.run.record') {
          if (data) recordedRuns.push(data)
          return { ok: true }
        }
        return {}
      }) as any
    })

    // 1st occurrence triggers oncall run
    await runner.tickOnce()
    expect(recordedRuns).toHaveLength(1)

    expect(recordedRuns[0]).toMatchObject({
      stepsUsed: 3, evidence: { trace: { units: ['dsh-base-baidu-upload.service'],
        reads: ['overview','unitStatus','logs.dsh-base-baidu-upload.service'], unavailable: [] } }
    })

    // 2nd flapping occurrence with new incident ID 10 min later (same signal + summary) -> suppressed
    nowSec += 600
    currentAlerts = [
      { id: 'inc-flap-2', kind: 'alert', title: 'systemd 单元失败 (1)', summary: 'dsh-base-baidu-upload.service', status: 'bad', ts: nowSec, closedAt: null, signal: 'systemd-failed', unread: true }
    ]
    await runner.tickOnce()
    expect(recordedRuns).toHaveLength(1)

    // Distinct failing unit inside same window -> NOT suppressed
    nowSec += 60
    currentAlerts = [
      { id: 'inc-other-1', kind: 'alert', title: 'systemd 单元失败 (1)', summary: 'codeg2.service', status: 'bad', ts: nowSec, closedAt: null, signal: 'systemd-failed', unread: true }
    ]
    await runner.tickOnce()
    expect(recordedRuns).toHaveLength(2)

    // Same flapping unit AFTER cooldown expires -> triggers again
    nowSec += 3700
    currentAlerts = [
      { id: 'inc-flap-3', kind: 'alert', title: 'systemd 单元失败 (1)', summary: 'dsh-base-baidu-upload.service', status: 'bad', ts: nowSec, closedAt: null, signal: 'systemd-failed', unread: true }
    ]
    await runner.tickOnce()
    expect(recordedRuns).toHaveLength(3)
  })
})
