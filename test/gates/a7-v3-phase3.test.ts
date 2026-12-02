import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { BackupCatalogManager } from '../../src/server/backup/index.js'
import { ServerLedger } from '../../src/server/ledger.js'
import { OutboundWebhookNotifier, sanitizeOutboundText } from '../../src/server/oncall/notifier.js'
import { OpsSampler, type ProbeResultRaw } from '../../src/server/sampler.js'
import { buildManualInstallInstructions } from '../../src/plugin/deployment.js'
import { validateProfile } from '../../src/shared/profile.js'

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
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Gate A7 · V3 Phase 3 (Backup Advisor, Mass-Deletion, Trend Precursor Honesty, Route A Webhooks)', () => {
  it('backup-advisor.py discovers uncovered configs, custom systemd units, sites, docker mounts, and bloat while skipping secret dirs', () => {
    const tmp = makeTempDir('dsh-a7-advisor-')
    const coveredDir = path.join(tmp, 'data', 'app')
    const bloatDir = path.join(coveredDir, 'node_modules')
    const uncoveredNginx = path.join(tmp, 'etc', 'nginx')
    const uncoveredUnitDir = path.join(tmp, 'etc', 'systemd', 'system')
    const webRoot = path.join(tmp, 'var', 'www')
    const uncoveredSite = path.join(webRoot, 'blog')
    const dockerMount = path.join(tmp, 'srv', 'pgdata')
    const forbiddenMount = path.join(tmp, 'etc', 'server-ops-agent', 'vaults.d')

    mkdirSync(bloatDir, { recursive: true })
    mkdirSync(uncoveredNginx, { recursive: true })
    mkdirSync(uncoveredUnitDir, { recursive: true })
    mkdirSync(uncoveredSite, { recursive: true })
    mkdirSync(dockerMount, { recursive: true })
    mkdirSync(forbiddenMount, { recursive: true })

    writeFileSync(path.join(bloatDir, 'big.bin'), Buffer.alloc(64 * 1024, 1))
    writeFileSync(path.join(uncoveredNginx, 'nginx.conf'), 'events {}\n')
    writeFileSync(path.join(uncoveredUnitDir, 'custom-worker.service'), '[Unit]\nDescription=Worker\n')
    writeFileSync(path.join(uncoveredUnitDir, 'server-ops-agent.service'), '[Unit]\nDescription=Self\n')
    writeFileSync(path.join(uncoveredSite, 'index.html'), '<h1>Blog</h1>\n')
    writeFileSync(path.join(dockerMount, 'PG_VERSION'), '16\n')
    writeFileSync(path.join(forbiddenMount, 'secret.json'), '{"password":"nope"}\n')

    const script = path.join(rootDir, 'linux/probes/backup-advisor.py')
    const stdout = execFileSync('/usr/bin/python3', ['-I', script], {
      input: JSON.stringify({
        configuredSources: [coveredDir],
        scanConfigDirs: [uncoveredNginx],
        scanAppParents: [webRoot],
        systemdDir: uncoveredUnitDir,
        dockerMounts: [dockerMount, forbiddenMount],
        minBloatBytes: 16 * 1024
      }),
      encoding: 'utf8'
    })

    const parsed = JSON.parse(stdout) as {
      ok: boolean
      data: {
        missingCoverage: Array<{ path: string; kind: string }>
        bloatCandidates: Array<{ path: string; category: string; suggestedExclude: string }>
        summary: string
      }
    }
    expect(parsed.ok).toBe(true)
    const missingPaths = parsed.data.missingCoverage.map((m) => m.path)
    expect(missingPaths).toContain(uncoveredNginx)
    expect(missingPaths).toContain(path.join(uncoveredUnitDir, 'custom-worker.service'))
    expect(missingPaths).toContain(uncoveredSite)
    expect(missingPaths).toContain(dockerMount)
    expect(missingPaths).not.toContain(path.join(uncoveredUnitDir, 'server-ops-agent.service'))
    expect(missingPaths).not.toContain(forbiddenMount)

    expect(parsed.data.bloatCandidates.length).toBe(1)
    expect(parsed.data.bloatCandidates[0].path).toBe(bloatDir)
    expect(parsed.data.bloatCandidates[0].suggestedExclude).toBe('**/node_modules')
  })

  it('triggers disk trend precursor ONLY when lowConfidence !== true and detects mass_deletion (>=50%) snapshot anomaly', async () => {
    const tmp = makeTempDir('dsh-a7-precursor-')
    const dbPath = path.join(tmp, 'ledger.sqlite')
    const catalogRoot = path.join(tmp, 'catalog')
    const vaultDir = path.join(catalogRoot, 'local-restic')
    mkdirSync(vaultDir, { recursive: true })

    const nowTs = 1764400000
    // Create placeholder catalog sqlite files so ResticAdapter verifies hasDb && prevHasDb honestly
    writeFileSync(path.join(vaultDir, '20261129T060000Z.sqlite'), '')
    writeFileSync(path.join(vaultDir, '20261128T060000Z.sqlite'), '')
    writeFileSync(
      path.join(vaultDir, 'snapshots.json'),
      JSON.stringify({
        snapshots: [
          {
            point: '20261129T060000Z',
            ts: nowTs - 120,
            totalFiles: 4,
            totalBytes: 4000,
            metadataComplete: true,
            changeSummary: {
              added: 0,
              deleted: 8,
              modified: 0,
              totalFiles: 4,
              anomaly: 'mass_deletion',
              deletedRatio: 0.667
            }
          },
          {
            point: '20261128T060000Z',
            ts: nowTs - 86400,
            totalFiles: 12,
            totalBytes: 12000,
            metadataComplete: true
          }
        ]
      })
    )

    const ledger = new ServerLedger(dbPath)
    const profile = validateProfile({
      schemaVersion: 1,
      sampleIntervalSec: 60,
      thresholds: {
        mounts: {
          '/data': { warnPct: 85, badPct: 92 }
        }
      },
      vaults: [
        {
          id: 'local-restic',
          label: 'Local',
          engine: 'restic',
          role: 'local',
          provider: 'local',
          staleAfterSec: 86400,
          readOnly: false
        }
      ]
    })
    const identity = ledger.ensureHostIdentity({
      machineId: 'a'.repeat(32),
      configuredHost: 'a7-host',
      hostname: 'a7-host',
      serverId: 'srv-a7'
    })
    const backupManager = new BackupCatalogManager(profile.vaults, catalogRoot)
    const sampler = new OpsSampler({
      identity,
      profile,
      ledger,
      backupManager,
      nowFn: () => nowTs
    })

    const makeProbe = (usedGb: number, ts: number): ProbeResultRaw => {
      const total = 100 * 1024 ** 3
      const used = usedGb * 1024 ** 3
      return {
        collectedAt: ts,
        uptimeSec: 7200,
        cpu: { cores: 4, load1: 0.5, load5: 0.4, load15: 0.3 },
        memory: {
          totalBytes: 8 * 1024 ** 3,
          availableBytes: 5 * 1024 ** 3,
          usedPct: 37.5,
          availPct: 62.5
        },
        mounts: [
          {
            mount: '/data',
            totalBytes: total,
            usedBytes: used,
            availBytes: total - used,
            usedPct: (used / total) * 100
          }
        ],
        failedUnits: [],
        ssh: { failures5m: 0, windowComplete: true },
        certs: [
          {
            host: 'app.example.com',
            expiresAt: ts + 5 * 86400,
            daysLeft: 5
          }
        ]
      }
    }

    // Step 1: Only 1 hour of steep growth (lowConfidence === true because span < 6h)
    // MUST NOT open precursor:disk:/data!
    await sampler.ingestProbeResult(makeProbe(50, nowTs - 3600), nowTs - 3600)
    await sampler.ingestProbeResult(makeProbe(60, nowTs - 1800), nowTs - 1800)
    const ovLowConf = await sampler.ingestProbeResult(makeProbe(70, nowTs - 600), nowTs - 600)
    expect(ovLowConf.metrics.mounts[0].lowConfidence).toBe(true)

    const actAfterLowConf = ledger.queryActivityList('a7-host', { kind: 'all', limit: 30 })
    const diskPrecursorLow = actAfterLowConf.items.find((i) => i.title.includes('趋势前兆：/data'))
    expect(diskPrecursorLow).toBeUndefined()

    // Mass deletion and TLS precursor SHOULD be opened
    expect(actAfterLowConf.items.some((i) => i.title.includes('大面积删除'))).toBe(true)
    expect(actAfterLowConf.items.some((i) => i.title.includes('趋势前兆：证书 app.example.com'))).toBe(true)

    // Step 2: Advance 48h to a clean 24h window with continuous steady growth (+0.2 GiB every 30 min = +9.6 GiB/day,
    // no step jumps, high coverageRatio => lowConfidence is false, ~2.6 days left <= 7)
    const nowTs2 = nowTs + 48 * 3600
    for (let i = 48; i >= 1; i--) {
      const sampleTs = nowTs2 - i * 1800
      const usedGb = 65 + (48 - i) * 0.2
      await sampler.ingestProbeResult(makeProbe(usedGb, sampleTs), sampleTs)
    }
    const ovConfident = await sampler.ingestProbeResult(makeProbe(74.8, nowTs2), nowTs2)
    expect(ovConfident.metrics.mounts[0].lowConfidence).not.toBe(true)
    expect(ovConfident.metrics.mounts[0].estimatedDaysLeft).not.toBeNull()
    expect(ovConfident.metrics.mounts[0].estimatedDaysLeft!).toBeLessThanOrEqual(7)

    const actConfident = ledger.queryActivityList('a7-host', { kind: 'all', limit: 30 })
    expect(actConfident.items.some((i) => i.title.includes('趋势前兆：/data'))).toBe(true)

    const renewed = makeProbe(74.8, nowTs2 + 60)
    renewed.certs![0].daysLeft = 90
    const snapshotsFile = path.join(vaultDir, 'snapshots.json')
    const catalog = JSON.parse(readFileSync(snapshotsFile, 'utf8'))
    catalog.snapshots[0].changeSummary = { added: 1, deleted: 0, modified: 0, totalFiles: 5 }
    writeFileSync(snapshotsFile, JSON.stringify(catalog))
    await sampler.ingestProbeResult(renewed, nowTs2 + 60)
    const openSignals = ledger.getActiveIncidents('a7-host').map(inc => inc.signal)
    expect(openSignals).not.toContain('precursor:tls:app.example.com')
    expect(openSignals).not.toContain('backup:mass-deletion')

    ledger.close()
  })

  it('Route A OutboundWebhookNotifier sanitizes all credentials/webhook URLs before POST and degrades gracefully on HTTP errors', async () => {
    const tmp = makeTempDir('dsh-a7-webhook-')
    const fakeKey = ['sk', '-', 'liveSecretToken998877665544'].join('')
    const fakeFeishu = ['https://open.feishu.cn/open-apis/bot/v2/hook/', 'abc123XYZ987'].join('')
    const fakeBearer = ['Bearer', ' ', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig'].join('')

    writeFileSync(
      path.join(tmp, 'channels.json'),
      JSON.stringify({
        channels: [
          { id: 'c-feishu', kind: 'feishu', url: 'http://127.0.0.1:19991/feishu' },
          { id: 'c-ding', kind: 'dingtalk', url: 'http://127.0.0.1:19991/ding' },
          { id: 'c-wecom', kind: 'wecom', url: 'http://127.0.0.1:19991/wecom' },
          { id: 'c-tg', kind: 'telegram', url: 'http://127.0.0.1:19991/tg', chatId: '12345' },
          { id: 'c-gen', kind: 'generic', url: 'http://127.0.0.1:19991/generic' },
          { id: 'c-bad-http', kind: 'generic', url: 'http://example.com/insecure-non-https' },
          { id: 'c-disabled', kind: 'generic', url: 'http://127.0.0.1:19991/disabled', enabled: false }
        ]
      })
    )

    const calls: Array<{ url: string; body: string }> = []
    const notifier = new OutboundWebhookNotifier({
      notifiersDir: tmp,
      fetchImpl: async (url, init) => {
        calls.push({ url, body: String(init.body ?? '') })
        if (url.endsWith('/ding')) {
          throw new Error('simulated network timeout')
        }
        return { ok: !url.endsWith('/wecom'), status: url.endsWith('/wecom') ? 500 : 200 }
      }
    })

    expect(notifier.hasChannels()).toBe(true)

    await expect(
      notifier.notify({
        severity: 'bad',
        host: 'srv-prod-01',
        title: 'nginx 异常',
        summary: `泄漏测试 key=${fakeKey} auth=${fakeBearer} hook=${fakeFeishu}`,
        proposalId: 'prop-999'
      })
    ).resolves.toBeUndefined()

    expect(calls).toHaveLength(5)
    for (const c of calls) {
      expect(c.body).not.toContain(fakeKey)
      expect(c.body).not.toContain(fakeFeishu)
      expect(c.body).not.toContain('eyJhbGciOiJIUzI1Ni')
      expect(c.body).toContain('prop-999')
      expect(c.body).toContain('DSH')
    }

    const sanitized = sanitizeOutboundText(`password=supersecret123 ${fakeKey} ${fakeFeishu}`)
    expect(sanitized).not.toContain('supersecret123')
    expect(sanitized).not.toContain(fakeKey)
    expect(sanitized).not.toContain(fakeFeishu)
  })

  it('keeps manual install instructions consistent with linux-release.tgz and verifies C10-oncall-safety in verify-live.mjs', async () => {
    const manual = await buildManualInstallInstructions(
      { user: 'opsadmin' },
      { grantAdmin: true }
    )
    expect(manual.instructions).toContain('linux-release.tgz')
    expect(manual.instructions).toContain('install-linux.sh')

    const verifyLiveSrc = readFileSync(path.join(rootDir, 'scripts/verify-live.mjs'), 'utf8')
    expect(verifyLiveSrc).toContain('C10-oncall-safety')

    const publishBetaSrc = readFileSync(path.join(rootDir, 'scripts/publish-beta.mjs'), 'utf8')
    expect(publishBetaSrc).toContain('feishu')
    expect(publishBetaSrc).toContain('dingtalk')
  })
})
