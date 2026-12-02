import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  ADMIN_VERBS,
  MAX_REQUEST_BYTES,
  MAX_RESPONSE_BYTES,
  PROTOCOL_VERSION,
  READ_VERBS,
  SSH_IDLE_MS,
  UI_FIXTURES,
  isAdminVerb,
  isReadVerb,
  parseAndValidateProfile,
  parseProfileYaml,
  socketForVerb,
  validateJobId,
  validateProfile,
  validateRelativePath,
  validateRequest,
  validateRequestId,
  validateServerId
} from '../../src/shared/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '../..')

describe('protocol constants and verb routing', () => {
  it('defines expected protocol limits and disjoint read/admin verb sets', () => {
    expect(PROTOCOL_VERSION).toBe(1)
    expect(MAX_REQUEST_BYTES).toBe(1024 * 1024)
    expect(MAX_RESPONSE_BYTES).toBe(4 * 1024 * 1024)
    expect(SSH_IDLE_MS).toBe(5 * 60 * 1000)

    expect(READ_VERBS).toEqual([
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
    ])
    expect(ADMIN_VERBS).toEqual([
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
    ])

    const readSet = new Set<string>(READ_VERBS)
    for (const v of ADMIN_VERBS) {
      expect(readSet.has(v)).toBe(false)
      expect(isAdminVerb(v)).toBe(true)
      expect(isReadVerb(v)).toBe(false)
      expect(socketForVerb(v)).toBe('admin')
    }
    for (const v of READ_VERBS) {
      expect(isReadVerb(v)).toBe(true)
      expect(isAdminVerb(v)).toBe(false)
      expect(socketForVerb(v)).toBe('read')
    }
    expect(() => socketForVerb('exec-shell')).toThrow(/Unsupported RPC action/)
  })

  it('validates RPC request envelopes and verb-specific payloads', () => {
    expect(
      validateRequest({
        protocolVersion: 1,
        requestId: 'req-001',
        action: 'overview',
        data: {}
      })
    ).toEqual({
      protocolVersion: 1,
      requestId: 'req-001',
      action: 'overview',
      data: {}
    })

    expect(() => validateRequest(null)).toThrow(/JSON object/)
    expect(() => validateRequest([])).toThrow(/JSON object/)
    expect(() => validateRequest({ action: 'unknown-verb' })).toThrow(/Unsupported RPC action/)
    expect(() => validateRequest({ protocolVersion: 2, action: 'overview' })).toThrow(
      /Unsupported protocolVersion/
    )
    expect(() => validateRequest({ action: 'overview', data: ['bad'] })).toThrow(/plain object/)
    expect(() => validateRequest({ action: 'overview', requestId: '../escape' })).toThrow(
      /Invalid requestId/
    )

    // Admin verb payload checks
    expect(
      validateRequest({
        action: 'restore.preview',
        data: {
          point: '20251129T000000Z',
          paths: ['docs/会议纪要.md']
        }
      }).action
    ).toBe('restore.preview')

    expect(() =>
      validateRequest({
        action: 'restore.preview',
        data: {
          point: '20251129T000000Z',
          paths: ['../etc/shadow']
        }
      })
    ).toThrow(/\.\./)

    expect(() =>
      validateRequest({
        action: 'restore',
        data: {
          confirmToken: 'short',
          point: '20251129T000000Z',
          paths: ['a.txt']
        }
      })
    ).toThrow(/confirmToken/)

    expect(() =>
      validateRequest({
        action: 'browse',
        data: {
          point: '20251129T000000Z',
          path: 'docs/../../etc'
        }
      })
    ).toThrow(/\.\./)
  })
})

describe('path and identifier validators', () => {
  it('blocks traversal, absolute paths, NUL, control characters, backslashes, and empty segments', () => {
    const invalidPaths = [
      '',
      '/',
      '/etc/passwd',
      '..',
      '.',
      '../secret',
      'a/../b',
      'a/./b',
      'a/b/..',
      'a//b',
      'a/b/',
      'a\\b',
      'foo\0bar',
      'foo\nbar',
      'foo\rbar',
      'foo\x1fbar',
      'foo\x7fbar'
    ]
    for (const bad of invalidPaths) {
      expect(() => validateRelativePath(bad), `expected reject: ${JSON.stringify(bad)}`).toThrow()
    }

    expect(validateRelativePath('', { allowRoot: true })).toBe('')
    expect(validateRelativePath('docs/会议纪要 2026.md')).toBe('docs/会议纪要 2026.md')
    expect(validateRelativePath('projects/a.b-c_1/file..v2.txt')).toBe(
      'projects/a.b-c_1/file..v2.txt'
    )
  })

  it('validates serverId, jobId, and requestId strictly', () => {
    expect(validateServerId('srv-prod-01')).toBe('srv-prod-01')
    expect(validateJobId('job_restore_20251129')).toBe('job_restore_20251129')
    expect(validateRequestId('req.123-abc')).toBe('req.123-abc')

    expect(() => validateServerId('../srv')).toThrow()
    expect(() => validateServerId('a')).toThrow()
    expect(() => validateJobId('ab')).toThrow()
    expect(() => validateJobId('job/1234')).toThrow()
    expect(() => validateRequestId('req..1')).toThrow()
    expect(() => validateRequestId('req 1')).toThrow()
  })
})

describe('profile.yaml zero-dep parser and strict security schema', () => {
  it('parses and validates linux/profile.example.yaml cleanly', () => {
    const yamlText = readFileSync(path.join(rootDir, 'linux/profile.example.yaml'), 'utf8')
    const profile = parseAndValidateProfile(yamlText)

    expect(profile.schemaVersion).toBe(1)
    expect(profile.timezone).toBe('Asia/Shanghai')
    expect(profile.dailyReportHour).toBe(7)
    expect(profile.thresholds.defaultMountPct).toBe(85)
    expect(profile.thresholds.mounts['/srv/workspace']).toEqual({ warnPct: 78, badPct: 85 })
    expect(profile.containers).toHaveLength(2)
    expect(profile.httpProbes[0].expectStatus).toEqual([200, 204])
    expect(profile.externalSampleDbs[0].id).toBe('workspace-monitor')
    expect(profile.supervisorChecks[0].expectedPrograms).toEqual(['scheduler', 'indexer'])
    expect(profile.vaults.map((v) => v.engine)).toEqual(['restic', 'restic'])
  })

  it('supports YAML round-trip features and JSON subset input', () => {
    const jsonProfile = parseAndValidateProfile(
      JSON.stringify({
        schemaVersion: 1,
        thresholds: {
          defaultMountPct: 80,
          mounts: {
            '/data': 88
          }
        },
        vaults: [
          {
            id: 'legacy-local',
            label: 'Legacy Archive',
            engine: 'duplicity-legacy',
            role: 'local',
            provider: 'local',
            catalogDbDir: '/var/lib/example/catalog',
            readOnly: true
          }
        ]
      })
    )
    expect(jsonProfile.thresholds.mounts['/data']).toEqual({ badPct: 88 })
    expect(jsonProfile.vaults[0].engine).toBe('duplicity-legacy')
    expect(jsonProfile.vaults[0].readOnly).toBe(true)

    const parsed = parseProfileYaml(`
# comment line
schemaVersion: 1 # inline comment
timezone: "Asia/Shanghai"
containers:
  - name: 'api-01'
    label: "API: Primary #1"
    required: true
`) as Record<string, unknown>
    expect(parsed.timezone).toBe('Asia/Shanghai')
    expect((parsed.containers as Array<Record<string, unknown>>)[0].label).toBe('API: Primary #1')
  })

  it('rejects YAML anchors, aliases, tags, tabs, and duplicate keys', () => {
    expect(() => parseProfileYaml('a: &anchor\n  x: 1')).toThrow(/forbidden/)
    expect(() => parseProfileYaml('a: *alias')).toThrow(/forbidden/)
    expect(() => parseProfileYaml('a: !!js/function foo')).toThrow(/forbidden/)
    expect(() => parseProfileYaml('a:\n\tb: 1')).toThrow(/tab indentation/)
    expect(() => parseProfileYaml('schemaVersion: 1\nschemaVersion: 1\n')).toThrow(/duplicate key/)
  })

  it('strictly rejects unknown keys and forbidden automation/credential keys', () => {
    const forbiddenCases = [
      { schemaVersion: 1, actions: [] },
      { schemaVersion: 1, autoFix: true },
      { schemaVersion: 1, remediation: { enabled: true } },
      { schemaVersion: 1, exec: '/bin/sh' },
      { schemaVersion: 1, llm: { provider: 'deepseek' } },
      { schemaVersion: 1, apiKey: 'placeholder' },
      { schemaVersion: 1, thresholds: { unknownLimit: 10 } },
      {
        schemaVersion: 1,
        vaults: [
          {
            id: 'local',
            label: 'Local',
            engine: 'restic',
            role: 'local',
            provider: 'local',
            password: 'never-allowed-in-profile'
          }
        ]
      }
    ]

    for (const bad of forbiddenCases) {
      expect(() => validateProfile(bad)).toThrow(/Forbidden|Unknown key/)
    }

    // Reject invalid threshold ordering and SQL-unsafe identifiers
    expect(() =>
      validateProfile({
        schemaVersion: 1,
        thresholds: { certReportDays: 10, certAlertDays: 20 }
      })
    ).toThrow(/certAlertDays/)

    expect(() =>
      validateProfile({
        schemaVersion: 1,
        thresholds: { mounts: { '/data': { warnPct: 90, badPct: 85 } } }
      })
    ).toThrow(/warnPct/)

    expect(() =>
      validateProfile({
        schemaVersion: 1,
        externalSampleDbs: [
          {
            id: 'bad-sql',
            label: 'Bad SQL',
            dbPath: '/var/lib/probe/db.sqlite',
            table: 'samples; DROP TABLE samples',
            tsColumn: 'ts',
            signalColumn: 'signal',
            stateColumn: 'state'
          }
        ]
      })
    ).toThrow(/SQL identifier/)
  })
})

describe('UI scenario fixtures integrity', () => {
  it('provides all 5 required UI scenarios with valid paths and zero sensitive leaks', () => {
    const expectedIds = [
      'healthy',
      'alert-pending',
      'offline-cached',
      'dual-cloud-timemachine',
      'empty-fresh-host'
    ]
    expect(Object.keys(UI_FIXTURES)).toEqual(expectedIds)

    const serialized = JSON.stringify(UI_FIXTURES)
    expect(serialized).not.toMatch(/\/Users\/|\/home\/[a-z]+\/\.ssh|PRIVATE KEY|-----BEGIN/i)

    for (const id of expectedIds) {
      const fx = UI_FIXTURES[id]
      expect(fx.serviceInfo.protocolVersion).toBe(PROTOCOL_VERSION)
      expect(fx.serviceInfo.ok).toBe(true)
      expect(validateServerId(fx.overview.serverId)).toBe(fx.overview.serverId)
      expect(fx.overview.metrics.security.sshHourly24h).toHaveLength(24)

      for (const entry of fx.browse.entries) {
        expect(validateRelativePath(entry.path)).toBe(entry.path)
      }
      for (const entry of fx.diff.entries) {
        expect(validateRelativePath(entry.path)).toBe(entry.path)
      }
      if (fx.restorePreview) {
        expect(fx.restorePreview.overwriteOriginal).toBe(false)
        for (const p of fx.restorePreview.paths) {
          expect(validateRelativePath(p)).toBe(p)
        }
      }
      for (const job of fx.jobs) {
        expect(validateJobId(job.jobId)).toBe(job.jobId)
      }
    }

    // Spot-check scenario-specific invariants
    expect(UI_FIXTURES['alert-pending'].overview.health.status).toBe('bad')
    expect(UI_FIXTURES['alert-pending'].overview.health.unreadAlerts).toBeGreaterThan(0)
    expect(UI_FIXTURES['offline-cached'].overview.offlineCache).toBe(true)
    expect(UI_FIXTURES['offline-cached'].resourceHistory.gaps.length).toBeGreaterThan(0)
    expect(UI_FIXTURES['dual-cloud-timemachine'].vaultStatus.vaults.map((v) => v.code)).toEqual([
      'L',
      'B',
      'G'
    ])
    expect(UI_FIXTURES['empty-fresh-host'].overview.backupSummary.enabled).toBe(false)
    expect(UI_FIXTURES['empty-fresh-host'].overview.services.containers).toEqual([])
  })
})
