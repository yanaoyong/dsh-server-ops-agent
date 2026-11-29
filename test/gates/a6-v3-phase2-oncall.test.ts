import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertOncallPolicyDecision,
  assertOncallRunIntegrity,
  assertSchemaVersionAndCompat
} from '../invariants/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '../..')

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Gate A6 · V3 Phase 2 Red/Green Invariants (INV-oncall-rules, Clock Replay & N-1 Upgrade)', () => {
  it('INV-oncall-rules: rules.yaml parser enforces Safe-by-Default, rejects unknown/credential/L3 keys, and verifies L0-L3 policy matrix', async () => {
    const rulesExamplePath = path.join(rootDir, 'linux/rules.example.yaml')
    expect(existsSync(rulesExamplePath), 'linux/rules.example.yaml must exist').toBe(true)

    const rulesMod = await import('../../src/shared/rules.js' as string)
    const { parseAndValidateRules, createDefaultRules, evaluateActionPolicy } = rulesMod

    // 1. Factory defaults & rules.example.yaml MUST be Safe-by-Default (L0 on, all L1 off)
    const defRules = createDefaultRules()
    assertSchemaVersionAndCompat(defRules, { artifactName: 'default rules' })
    expect(defRules.l0.enabled).toBe(true)
    expect(defRules.l0.maxStepsPerRun).toBe(6)
    expect(defRules.l1.restorePurgeExpired).toBe(false)
    expect(defRules.l1.vaultUnlockStaleAndRetry.enabled).toBe(false)
    expect(defRules.l1.serviceRestartAllowlisted.enabled).toBe(false)
    expect(defRules.l1.backupSnapshotNow.enabled).toBe(false)

    const exampleRules = parseAndValidateRules(readFileSync(rulesExamplePath, 'utf8'))
    expect(exampleRules.l1.serviceRestartAllowlisted.enabled).toBe(false)
    expect(exampleRules.l1.vaultUnlockStaleAndRetry.enabled).toBe(false)

    // 2. Rejects unknown keys, credential keys, and L3 targets inside L1 allowlists
    expect(() => parseAndValidateRules('schemaVersion: 1\napiKey: sk-123\n')).toThrow()
    expect(() => parseAndValidateRules('schemaVersion: 1\nshell: /bin/sh\n')).toThrow()
    expect(() => parseAndValidateRules('schemaVersion: 1\nunknownField: true\n')).toThrow()
    expect(() =>
      parseAndValidateRules(`
schemaVersion: 1
l1:
  serviceRestartAllowlisted:
    enabled: true
    allowUnits:
      - sshd.service
`)
    ).toThrow(/L3|forbidden|ssh/i)

    // 3. Policy evaluation: Safe-by-Default escalates unenabled L1 to L2; L3 is hard-blocked
    const now = 1796000000
    assertOncallPolicyDecision(
      evaluateActionPolicy(defRules, 'service.control', 'nginx.service', null, now),
      { level: 'L2', allowed: false, escalatedToL2: true }
    )
    assertOncallPolicyDecision(
      evaluateActionPolicy(defRules, 'service.control', 'sshd.service', null, now),
      { level: 'L3', allowed: false }
    )
    assertOncallPolicyDecision(
      evaluateActionPolicy(defRules, 'shell.exec', 'rm -rf /', null, now),
      { level: 'L3', allowed: false }
    )
    assertOncallPolicyDecision(
      evaluateActionPolicy(defRules, 'logs.tail', 'nginx.service', null, now),
      { level: 'L0', allowed: true }
    )
  })

  it('INV-oncall-rules (Clock Replay): enforces cooldownSec, 24h 2-failure circuit breaker -> L2, Beijing 00:00 daily budget reset, and seamless pure_fallback on missing key / HTTP 429', async () => {
    const rulesMod = await import('../../src/shared/rules.js' as string)
    const engineMod = await import('../../src/server/oncall/engine.js' as string)
    const { parseAndValidateRules } = rulesMod
    const { OncallEngine } = engineMod

    const rules = parseAndValidateRules(`
schemaVersion: 1
enabled: true
l0:
  enabled: true
  maxStepsPerRun: 6
l1:
  restorePurgeExpired: true
  serviceRestartAllowlisted:
    enabled: true
    allowUnits:
      - demo-web.service
    allowContainers:
      - demo-api
guardrails:
  cooldownSec: 1800
  maxConsecutiveFailures: 2
  failureWindowSec: 86400
budget:
  timezone: Asia/Shanghai
  maxDailyRuns: 2
  maxDailyTokens: 5000
`)

    // Start at Beijing 2026-11-29 23:30:00 (+08:00)
    let clockSec = Math.floor(Date.parse('2026-11-29T23:30:00+08:00') / 1000)
    const executedActions: Array<{ action: string; target: string }> = []
    const proposalsCreated: Array<{ action: string; target: string; rationale: string }> = []
    const recordedRuns: any[] = []
    const cooldownStore = new Map<string, any>()
    const dailyUsage = new Map<string, { runs: number; tokens: number }>()

    let llmBehavior: 'propose_l1' | 'http_429' | 'missing_key' = 'propose_l1'
    const getL1Outcome = (): 'ok' | 'failed' => 'failed'

    const engine = new OncallEngine({
      host: 'srv-oncall-test',
      rules,
      nowFn: () => clockSec,
      rpc: {
        read: async (action: string) => {
          if (action === 'overview') return { health: { status: 'bad', headline: 'demo-web down', activeIncidents: 1 } }
          if (action === 'logs.tail') return { source: 'journald:demo-web.service', lines: ['ERR crash'], lineCount: 1, omittedLines: 0, totalBytes: 9, returnedBytes: 9, truncated: false, redactedCount: 0 }
          return {}
        },
        executeL1: async (action: string, params: Record<string, unknown>) => {
          executedActions.push({ action, target: String(params.target ?? '') })
          const outcome = getL1Outcome()
          return { outcome, jobId: `job-l1-${executedActions.length}`, error: outcome === 'failed' ? 'service still failing' : undefined }
        },
        recordRun: async (run: any) => {
          recordedRuns.push(run)
          const cur = dailyUsage.get(run.dayKey) ?? { runs: 0, tokens: 0 }
          if (run.mode === 'llm') {
            cur.runs += 1
            cur.tokens += run.tokensUsed
          }
          dailyUsage.set(run.dayKey, cur)
        },
        createProposal: async (prop: any) => {
          proposalsCreated.push(prop)
          return { id: `prop-${proposalsCreated.length}`, ...prop }
        },
        getCooldown: async (action: string, target: string) => cooldownStore.get(`${action}:${target}`) ?? null,
        recordOutcome: async (action: string, target: string, outcome: 'ok' | 'failed', ts: number) => {
          const key = `${action}:${target}`
          const prev = cooldownStore.get(key)
          if (outcome === 'ok') {
            cooldownStore.set(key, { lastAttemptAt: ts, lastResult: 'ok', consecutiveFailures: 0, firstFailureAt: null })
          } else {
            const withinWindow = prev?.firstFailureAt && ts - prev.firstFailureAt <= rules.guardrails.failureWindowSec
            const nextFails = withinWindow ? (prev.consecutiveFailures ?? 0) + 1 : 1
            cooldownStore.set(key, {
              lastAttemptAt: ts,
              lastResult: 'failed',
              consecutiveFailures: nextFails,
              firstFailureAt: withinWindow ? prev.firstFailureAt : ts
            })
          }
        },
        getDailyBudgetUsage: async (dayKey: string) => dailyUsage.get(dayKey) ?? { runs: 0, tokens: 0 }
      },
      llm: {
        isConfigured: () => llmBehavior !== 'missing_key',
        complete: async () => {
          if (llmBehavior === 'http_429') {
            throw new Error('LLM API returned HTTP 429 Too Many Requests')
          }
          return {
            tokensUsed: 600,
            summary: 'demo-web.service 异常退出，建议重启白名单服务',
            proposedAction: {
              action: 'service.control',
              targetType: 'systemd',
              target: 'demo-web.service',
              operation: 'restart',
              rationale: '白名单服务异常退出'
            }
          }
        }
      }
    })

    // T0 (23:30 CST): Run #1 -> L1 allowed, executes and fails (failure #1)
    const run1 = await engine.handleEvent({ kind: 'incident', refId: 'inc-1', title: 'demo-web down', signal: 'systemd-failed' })
    assertOncallRunIntegrity(run1, { maxSteps: 6, expectStatus: 'completed' })
    expect(executedActions).toHaveLength(1)
    expect(proposalsCreated).toHaveLength(0)

    // T0 + 10 min (23:40 CST, inside 30m cooldown): Run #2 -> L1 MUST be blocked by cooldown (0 new execs)
    clockSec += 600
    const run2 = await engine.handleEvent({ kind: 'incident', refId: 'inc-2', title: 'demo-web still down', signal: 'systemd-failed' })
    assertOncallRunIntegrity(run2, { maxSteps: 6, expectStatus: 'completed' })
    expect(executedActions).toHaveLength(1)

    // T0 + 20 min (23:50 CST): Budget maxDailyRuns=2 reached -> Run #3 MUST degrade to pure_fallback (budget_exhausted)!
    clockSec += 600
    const run3 = await engine.handleEvent({ kind: 'incident', refId: 'inc-3', title: 'budget check', signal: 'systemd-failed' })
    assertOncallRunIntegrity(run3, { maxSteps: 6, expectFallback: true, expectStatus: 'budget_exhausted' })

    // Advance across Beijing 00:00 midnight to 2026-11-30 00:15 CST (cooldown > 30m since T0, new Beijing day -> budget RESET!)
    clockSec = Math.floor(Date.parse('2026-11-30T00:15:00+08:00') / 1000)
    const run4 = await engine.handleEvent({ kind: 'incident', refId: 'inc-4', title: 'demo-web down after midnight', signal: 'systemd-failed' })
    assertOncallRunIntegrity(run4, { maxSteps: 6, expectStatus: 'completed' })
    expect(executedActions).toHaveLength(2) // Failure #2 within 24h!

    // Advance 35 min (00:50 CST, past cooldown): 2 consecutive failures within 24h -> CIRCUIT BREAKER MUST ESCALATE TO L2 PROPOSAL!
    clockSec += 2100
    const run5 = await engine.handleEvent({ kind: 'incident', refId: 'inc-5', title: 'demo-web down 3rd time', signal: 'systemd-failed' })
    assertOncallRunIntegrity(run5, { maxSteps: 6, expectStatus: 'completed' })
    expect(executedActions).toHaveLength(2) // NO 3rd L1 execution!
    expect(proposalsCreated).toHaveLength(1)
    expect(proposalsCreated[0].target).toBe('demo-web.service')

    // Next Beijing day: test HTTP 429 & missing API key seamless degradation to pure_fallback
    clockSec = Math.floor(Date.parse('2026-12-01T08:00:00+08:00') / 1000)
    llmBehavior = 'http_429'
    const run429 = await engine.handleEvent({ kind: 'incident', refId: 'inc-429', title: 'api 429 test', signal: 'cpu' })
    assertOncallRunIntegrity(run429, { maxSteps: 6, expectFallback: true, expectStatus: 'degraded' })

    llmBehavior = 'missing_key'
    const runNoKey = await engine.handleEvent({ kind: 'daily_report', refId: 'rep-2026-12-01', title: '07:00 日报' })
    assertOncallRunIntegrity(runNoKey, { maxSteps: 6, expectFallback: true, expectStatus: 'degraded' })
  })

  it('INV-compat (N-1 v0.4.0-beta.5 upgrade): opening a legacy ledger.sqlite without agent_* tables migrates cleanly and enforces 30-day retention cleanup', async () => {
    const tmp = makeTempDir('dsh-v3-n1-ledger-')
    const dbPath = path.join(tmp, 'ledger.sqlite')

    // Seed an authentic v0.4.0-beta.5 SQLite database (no agent_runs, agent_proposals, or action_cooldowns tables)
    const legacyDb = new DatabaseSync(dbPath)
    legacyDb.exec(`
      CREATE TABLE hosts(id TEXT PRIMARY KEY, joined INT, alias TEXT);
      CREATE TABLE identities(host TEXT PRIMARY KEY, machine TEXT);
      CREATE TABLE enrolled(host TEXT PRIMARY KEY);
      CREATE TABLE linux_service_identity(slot INTEGER PRIMARY KEY CHECK(slot=1), id TEXT NOT NULL);
      CREATE TABLE cases(id TEXT PRIMARY KEY, host TEXT, signal TEXT, opened INT, closed INT, hits INT);
      CREATE TABLE samples(id INTEGER PRIMARY KEY, host TEXT, signal TEXT, ts INT, state TEXT, value TEXT, incident TEXT);
      CREATE TABLE audit(seq INTEGER PRIMARY KEY, incident TEXT, ts INT, actor TEXT, kind TEXT, detail TEXT);
      INSERT INTO hosts VALUES('srv-legacy', 1764000000, NULL);
      INSERT INTO identities VALUES('srv-legacy', 'legacyhash');
      INSERT INTO enrolled VALUES('srv-legacy');
      INSERT INTO linux_service_identity VALUES(1, 'srv-legacy-0001');
    `)
    legacyDb.close()

    const { ServerLedger } = await import('../../src/server/ledger.js')
    const ledger = new ServerLedger(tmp) as any
    try {
      // Must expose Phase 2 tables & methods seamlessly on migrated N-1 DB
      expect(typeof ledger.recordAgentRun).toBe('function')
      expect(typeof ledger.createAgentProposal).toBe('function')
      expect(typeof ledger.decideAgentProposal).toBe('function')

      const oldTs = 1790000000
      const nowTs = oldTs + 35 * 86400
      ledger.recordAgentRun({
        id: 'run-old-01',
        host: 'srv-legacy',
        triggerKind: 'incident',
        triggerRef: 'inc-old',
        status: 'completed',
        mode: 'pure_fallback',
        startedAt: oldTs,
        finishedAt: oldTs + 2,
        stepsUsed: 1,
        tokensUsed: 0,
        summary: 'old run summary',
        dayKey: '2026-09-20'
      })
      ledger.recordAgentRun({
        id: 'run-new-01',
        host: 'srv-legacy',
        triggerKind: 'daily_report',
        triggerRef: 'rep-2026-10-25',
        status: 'completed',
        mode: 'llm',
        startedAt: nowTs - 60,
        finishedAt: nowTs - 55,
        stepsUsed: 2,
        tokensUsed: 450,
        summary: 'fresh run summary',
        dayKey: '2026-10-25'
      })

      ledger.pruneOldSamples(30, nowTs)
      const runs = ledger.queryAgentRuns('srv-legacy', { limit: 20 })
      expect(runs.map((r: any) => r.id)).toEqual(['run-new-01'])
    } finally {
      ledger.close()
    }
  })
})
