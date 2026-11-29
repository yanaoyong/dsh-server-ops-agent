import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import React from 'react'
import * as ReactJsxRuntime from 'react/jsx-runtime'
import ReactDOM from 'react-dom'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  fixtureAlertPending,
  fixtureDualCloudTimeMachine,
  fixtureEmptyFreshHost,
  fixtureHealthy,
  fixtureOfflineCached,
  UI_FIXTURES
} from '../../src/shared/fixtures.js'
import { PACKAGE_NAME } from '../../src/shared/protocol.js'
import { OpsApp, type OpsTab } from '../../src/client/App.js'
import { SettingsDrawer } from '../../src/client/components/SettingsDrawer.js'
import { SidebarIcon } from '../../src/client/index.js'
import { ActivityTab } from '../../src/client/tabs/ActivityTab.js'
import { TimeMachineTab } from '../../src/client/tabs/TimeMachineTab.js'
import {
  formatDelta24h,
  formatShortServerId,
  relativeParentPath,
  splitSeriesByGaps
} from '../../src/client/format.js'
import { publishSidebarBadge } from '../../src/client/hooks.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '../..')
const clientDir = path.join(rootDir, 'src/client')

function collectClientFiles(dir: string): string[] {
  const files: string[] = []
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) {
      files.push(...collectClientFiles(full))
    } else if (/\.(ts|tsx|css)$/.test(name)) {
      files.push(full)
    }
  }
  return files
}

describe('P2 Client UI · All 5 Fixtures Rendering', () => {
  it('renders all 5 fixtures across all 3 tabs with zero textarea chat boxes', () => {
    const tabs: OpsTab[] = ['overview', 'timemachine', 'activity']
    for (const [key, fixture] of Object.entries(UI_FIXTURES)) {
      for (const tab of tabs) {
        const html = renderToStaticMarkup(
          React.createElement(OpsApp, { initialFixture: fixture, initialTab: tab })
        )
        expect(html, `${key}:${tab} must render inside .dsh-ops-root`).toContain('dsh-ops-root')
        expect(html, `${key}:${tab} must never render a <textarea> chat box`).not.toMatch(/<textarea\b/i)
        expect(html).toContain('✨ 问运维 Agent')
        expect(html).toContain('总览')
        expect(html).toContain('时间机器')
        expect(html).toContain('动态与日报')
      }
    }
  })

  it('healthy fixture: renders calm reassurance bar, 24h delta badges, service matrix, and 07:00 report', () => {
    const overviewHtml = renderToStaticMarkup(
      React.createElement(OpsApp, { initialFixture: fixtureHealthy, initialTab: 'overview' })
    )
    expect(overviewHtml).toContain('全部核心指标与备份均正常')
    expect(overviewHtml).toContain('今日 07:00 日报')
    expect(overviewHtml).toContain('磁盘容量与 24h 增长')
    expect(overviewHtml).toContain('/data')
    expect(overviewHtml).toContain('服务与业务健康矩阵')
    expect(overviewHtml).toContain('入口网关')
    expect(overviewHtml).toContain('进入时间机器 →')

    const activityHtml = renderToStaticMarkup(
      React.createElement(OpsApp, { initialFixture: fixtureHealthy, initialTab: 'activity' })
    )
    expect(activityHtml).toContain('每日运维早报')
    expect(activityHtml).toContain('采样完整率')
    expect(activityHtml).toContain('在 Agent 会话中深挖')
  })

  it('alert-pending fixture: renders prominent alert banner, unread badge, failed unit, and incident evidence', () => {
    const overviewHtml = renderToStaticMarkup(
      React.createElement(OpsApp, { initialFixture: fixtureAlertPending, initialTab: 'overview' })
    )
    expect(overviewHtml).toContain('ops-banner is-alert')
    expect(overviewHtml).toContain('查看详情')
    expect(overviewHtml).toContain('在 Agent 中排查')
    expect(overviewHtml).toContain('89.2%')
    expect(overviewHtml).toContain('worker-sync.service')
    expect(overviewHtml).toContain('剩 9 天')
    expect(overviewHtml).toContain('ops-tab-badge')

    const activityHtml = renderToStaticMarkup(
      React.createElement(OpsApp, { initialFixture: fixtureAlertPending, initialTab: 'activity' })
    )
    expect(activityHtml).toContain('/data 磁盘使用率超过 85%')
    expect(activityHtml).toContain('建议核查要点')
    expect(activityHtml).toContain('展开原始观测证据')
  })

  it('offline-cached fixture: renders honest offline banner, reconnect button, and missing-data gap band', () => {
    const overviewHtml = renderToStaticMarkup(
      React.createElement(OpsApp, { initialFixture: fixtureOfflineCached, initialTab: 'overview' })
    )
    expect(overviewHtml).toContain('ops-banner is-offline')
    expect(overviewHtml).toContain('重新连接')
    expect(overviewHtml).toContain('最后同步时间')
    expect(overviewHtml).toContain('ops-chart-gap-band')
    expect(overviewHtml).toContain('采样缺测')
  })

  it('dual-cloud-timemachine fixture: renders L/B/G timeline, CSS grid file table, retry button, and running job drawer', () => {
    const tmHtml = renderToStaticMarkup(
      React.createElement(OpsApp, {
        initialFixture: fixtureDualCloudTimeMachine,
        initialTab: 'timemachine'
      })
    )
    expect(tmHtml).toContain('本地封存')
    expect(tmHtml).toContain('百度网盘')
    expect(tmHtml).toContain('Google Drive')
    expect(tmHtml).toContain('重试')
    expect(tmHtml).toContain('立即创建快照')
    expect(tmHtml).toContain('应急恢复指引')
    expect(tmHtml).toContain('仅异地已验真')
    expect(tmHtml).toContain('仅看较上一快照变化')
    expect(tmHtml).toContain('✨ 让 Agent 跨天找误删')
    expect(tmHtml).toContain('role="table"')
    expect(tmHtml).toContain('architecture.md')
    expect(tmHtml).toContain('release-checklist.md')
    expect(tmHtml).toContain('job-restore-20251129-01')
    expect(tmHtml).toContain('65%')
  })

  it('empty-fresh-host fixture: hides service matrix cleanly and shows restic onboarding in Time Machine', () => {
    const overviewHtml = renderToStaticMarkup(
      React.createElement(OpsApp, { initialFixture: fixtureEmptyFreshHost, initialTab: 'overview' })
    )
    expect(overviewHtml).not.toContain('服务与业务健康矩阵')
    expect(overviewHtml).toContain('基础采样已启动，暂无异常')

    const tmHtml = renderToStaticMarkup(
      React.createElement(OpsApp, { initialFixture: fixtureEmptyFreshHost, initialTab: 'timemachine' })
    )
    expect(tmHtml).toContain('该主机尚未启用时间机器备份')
    expect(tmHtml).toContain('由运维 Agent 引导配置 restic 备份')
  })

  it('renders OnboardingView cleanly when no servers are configured', () => {
    const html = renderToStaticMarkup(React.createElement(OpsApp, { initialServers: [] }))
    expect(html).toContain('连接你的第一台 Linux 服务器')
    expect(html).toContain('一键探测指纹')
    expect(html).toContain('由运维 Agent 引导部署')
    expect(html).not.toMatch(/<textarea\b/i)
  })

  it('V3 UI: renders Overview 24h AI oncall summary, Activity AI approval tab, and SettingsDrawer oncall config panel', () => {
    const v3Fixture = {
      ...fixtureHealthy,
      overview: {
        ...fixtureHealthy.overview,
        oncallSummary: {
          enabled: true,
          mode: 'llm' as const,
          runsLast24h: 3,
          pendingProposals: 2,
          lastRunAt: fixtureHealthy.overview.collectedAt - 120,
          lastRunSummary: '夜间 nginx 502 已定位为上游 worker 内存溢出，已生成 L2 审批提案',
          morningAiComment: '过去 24h 核心服务稳定，建议关注 /data 增长速率。',
          budget: {
            dayKey: '2026-11-29',
            runsToday: 3,
            maxDailyRuns: 30,
            tokensToday: 12000,
            maxDailyTokens: 200000,
            exhausted: false
          }
        }
      }
    }

    const overviewHtml = renderToStaticMarkup(
      React.createElement(OpsApp, { initialFixture: v3Fixture, initialTab: 'overview' })
    )
    expect(overviewHtml).toContain('24h 服务端值守')
    expect(overviewHtml).toContain('规则受控 AI 值守')
    expect(overviewHtml).toContain('待审批 L2 提案 (2)')
    expect(overviewHtml).toContain('夜间 nginx 502 已定位为上游 worker 内存溢出')

    const activityHtml = renderToStaticMarkup(
      React.createElement(OpsApp, { initialFixture: v3Fixture, initialTab: 'activity' })
    )
    expect(activityHtml).toContain('AI 值守与审批')
    expect(activityHtml).not.toMatch(/<textarea\b/i)

    const drawerHtml = renderToStaticMarkup(
      React.createElement(SettingsDrawer, {
        open: true,
        onClose: () => {},
        activeServerId: 'srv-v3',
        activeSyncedAt: fixtureHealthy.overview.collectedAt,
        servers: [
          {
            serverId: 'srv-v3',
            host: 'v3-host',
            port: 22,
            username: 'ops',
            lastConnectedAt: fixtureHealthy.overview.collectedAt,
            lastSyncedAt: fixtureHealthy.overview.collectedAt
          }
        ],
        onConnectionChange: () => {},
        onReconnect: async () => {}
      })
    )
    expect(drawerHtml).toContain('24h')
    expect(drawerHtml).toContain('rules.yaml')
  })
})

describe('P2 Client UI · Chart Gap Splitting, Formatting & Sidebar Icon', () => {
  it('splits time-series segments across missing-data gaps instead of drawing fake straight lines', () => {
    const points = [
      { ts: 1000, usedPct: 50 },
      { ts: 2000, usedPct: 51 },
      { ts: 6000, usedPct: 55 },
      { ts: 7000, usedPct: 56 }
    ]
    const segments = splitSeriesByGaps(points, (p) => p.usedPct, [[2500, 5500]], 1000)
    expect(segments).toHaveLength(2)
    expect(segments[0].points.map((p) => p.ts)).toEqual([1000, 2000])
    expect(segments[1].points.map((p) => p.ts)).toEqual([6000, 7000])
  })

  it('formats 24h disk deltas accurately', () => {
    expect(formatDelta24h(null)).toEqual({ label: '采样不足', tone: 'unknown' })
    expect(formatDelta24h(10 * 1024 * 1024)).toEqual({ label: '平稳', tone: 'flat' })
    expect(formatDelta24h(1.5 * 1024 * 1024 * 1024).tone).toBe('up')
    expect(formatDelta24h(-512 * 1024 * 1024).tone).toBe('down')
  })

  it('renders native status dot inside SidebarIcon when unread alerts exist', () => {
    publishSidebarBadge({ status: 'bad', unreadAlerts: 3 })
    const html = renderToStaticMarkup(React.createElement(SidebarIcon, { size: 18 }))
    expect(html).toContain('dsh-ops-sidebar-icon')
    expect(html).toContain('3 条未读告警')
    publishSidebarBadge({ status: 'ok', unreadAlerts: 0 })
  })

  it('UI-1 & Sync Time: SettingsDrawer truncates long serverId with full title tooltip and aligns activeSyncedAt', () => {
    const longId = 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef01234'
    expect(formatShortServerId(longId)).toBe('a1b2c3d4e5f6…')
    expect(formatShortServerId('srv-prod-01')).toBe('srv-prod-01')

    const nowSec = Math.floor(Date.now() / 1000)
    const html = renderToStaticMarkup(
      React.createElement(SettingsDrawer, {
        open: true,
        onClose: () => {},
        activeServerId: longId,
        activeSyncedAt: nowSec - 120, // 2 minutes ago (live overview collectedAt)
        servers: [
          {
            serverId: longId,
            host: 'prod-host',
            port: 22,
            username: 'ops',
            lastConnectedAt: nowSec - 7200,
            lastSyncedAt: nowSec - 7200 // stale 2 hours ago record
          }
        ],
        onConnectionChange: () => {},
        onReconnect: async () => {}
      })
    )
    expect(html).toContain('ID a1b2c3d4e5f6…')
    expect(html).not.toContain(`ID ${longId}<`)
    expect(html).toContain(`title="ops@prod-host:22 · ID ${longId}"`)
    expect(html).toContain('ops-server-endpoint')
    expect(html).toContain('ops-truncate')
    expect(html).toContain('最近同步：2 分钟前')
    expect(html).not.toContain('最近同步：2 小时前')

    const css = readFileSync(path.join(clientDir, 'styles.css'), 'utf8')
    expect(css).toMatch(/\.ops-server-meta\s*\{[^}]*flex:\s*1;[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s)
    expect(css).toMatch(/\.ops-server-actions\s*\{[^}]*flex-shrink:\s*0;/s)
    expect(css).toMatch(/\.ops-drawer-body[\s\S]*?overflow-x:\s*hidden;/)
  })

  it('UI-2 & Search Subpath: TimeMachineTab renders repoSizeBytes, handles null gracefully, and shows relative parent path on search', () => {
    expect(relativeParentPath('.web-deck-site/assets/web-deck-publish.py', '')).toBe('.web-deck-site/assets')
    expect(relativeParentPath('projects/handbook/architecture.md', 'projects/handbook')).toBeNull()

    const nullRepoVaultStatus = {
      ...fixtureDualCloudTimeMachine.vaultStatus,
      vaults: [
        { ...fixtureDualCloudTimeMachine.vaultStatus.vaults[0], repoSizeBytes: 8_460_000_000 },
        { ...fixtureDualCloudTimeMachine.vaultStatus.vaults[1], repoSizeBytes: null },
        { ...fixtureDualCloudTimeMachine.vaultStatus.vaults[2], repoSizeBytes: undefined }
      ]
    }
    const searchBrowse = {
      point: '20251129T000000Z',
      path: '',
      entries: [
        {
          name: 'web-deck-publish.py',
          path: '.web-deck-site/assets/web-deck-publish.py',
          kind: 'file' as const,
          size: 4096,
          mtime: 1764370000
        },
        {
          name: 'README.md',
          path: 'README.md',
          kind: 'file' as const,
          size: 1024,
          mtime: 1764370000
        }
      ],
      totalCount: 2,
      nextCursor: null,
      metadataComplete: true
    }

    const html = renderToStaticMarkup(
      React.createElement(TimeMachineTab, {
        serverId: 'srv-prod-01',
        capabilities: ['backup', 'backup-duplicity-legacy'],
        initialQuery: 'web-deck',
        initialData: {
          vaultStatus: nullRepoVaultStatus,
          snapshotList: fixtureDualCloudTimeMachine.snapshotList,
          browse: searchBrowse,
          jobs: []
        },
        onOpenAgent: () => {}
      })
    )
    // 8,460,000,000 bytes -> 7.9 GiB
    expect(html).toContain('ops-vault-size')
    expect(html).toContain('7.9 GiB')
    // Only 1 vault has non-null repoSizeBytes -> exactly 1 size badge rendered, null/undefined skipped cleanly
    expect(html.match(/ops-vault-size/g)).toHaveLength(1)
    // Search hit nested under .web-deck-site/assets renders relative parent path subtext
    expect(html).toContain('ops-file-subpath')
    expect(html).toContain('.web-deck-site/assets')
  })

  it('P1-H1 & P2-7: TimeMachineTab renders "— 未计算" for null changeSummary and localizes English unindexed notices to Chinese', () => {
    const unindexedSnapList = {
      snapshots: [
        {
          point: '20261129T041511Z',
          version: '20261129T041511Z',
          ts: 1795925711,
          labels: ['duplicity-legacy'],
          copies: [{ vaultId: 'workspace-local', code: 'L' as const, provider: 'local' as const, state: 'ok' as const }],
          changeSummary: { added: 12, modified: 3, deleted: 1, totalFiles: 1000 },
          metadataComplete: true,
          indexed: true,
          state: 'indexed' as const
        },
        {
          point: '20261128T221231Z',
          version: '20261128T221231Z',
          ts: 1795903951,
          labels: ['duplicity-legacy'],
          copies: [{ vaultId: 'workspace-local', code: 'L' as const, provider: 'local' as const, state: 'ok' as const }],
          changeSummary: { added: null, modified: null, deleted: null, totalFiles: 989, reason: 'prev_unindexed' },
          metadataComplete: true,
          indexed: true,
          state: 'indexed' as const
        },
        {
          point: '20261128T161341Z',
          version: '20261128T161341Z',
          ts: 1795882421,
          labels: ['duplicity-legacy'],
          copies: [{ vaultId: 'workspace-local', code: 'L' as const, provider: 'local' as const, state: 'ok' as const }],
          changeSummary: { added: null, modified: null, deleted: null, totalFiles: null, reason: 'unindexed' },
          metadataComplete: false,
          indexed: false,
          state: 'unindexed' as const
        }
      ],
      nextCursor: null
    }

    const html = renderToStaticMarkup(
      React.createElement(TimeMachineTab, {
        serverId: 'srv-prod-01',
        capabilities: ['backup', 'backup-duplicity-legacy'],
        initialData: {
          vaultStatus: fixtureDualCloudTimeMachine.vaultStatus,
          snapshotList: unindexedSnapList,
          browse: {
            point: '20261128T161341Z',
            path: '',
            entries: [],
            totalCount: 0,
            nextCursor: null,
            metadataComplete: false,
            indexed: false,
            state: 'unindexed',
            errorCode: 'SNAPSHOT_UNINDEXED',
            reason: 'Snapshot "20261128T161341Z" is not indexed on disk; materialize its catalog before browsing.'
          },
          jobs: []
        },
        onOpenAgent: () => {}
      })
    )

    // Real counts render for indexed pair; null changeSummary renders honest placeholder (never +0 ~0 -0 or +null)
    expect(html).toContain('+12')
    expect(html).toContain('~3')
    expect(html).toContain('-1')
    expect(html).toContain('— 未计算')
    expect(html).not.toContain('+null')
    expect(html).not.toContain('+0</span><span class="is-chg-modified">~0</span><span class="is-chg-deleted">-0</span>')
    // English backend unindexed error is cleanly localized to Chinese
    expect(html).toContain('尚未在本地建立目录索引')
    expect(html).not.toContain('is not indexed on disk')
  })

  it('P1-H1b: TimeMachineTab renders +5512 ~— -0 when modified is null and shows Chinese metadata_incomplete notice in onlyChanged mode', () => {
    const metadataIncompleteSnaps = {
      snapshots: [
        {
          point: '20261129T041511Z',
          version: '20261129T041511Z',
          ts: 1795925711,
          labels: ['duplicity-legacy'],
          copies: [{ vaultId: 'workspace-local', code: 'L' as const, provider: 'local' as const, state: 'ok' as const }],
          changeSummary: {
            added: 5512,
            modified: null,
            deleted: 0,
            totalFiles: 1149556,
            reason: 'metadata_incomplete'
          },
          metadataComplete: false,
          indexed: true,
          state: 'indexed' as const
        },
        {
          point: '20261128T221231Z',
          version: '20261128T221231Z',
          ts: 1795903951,
          labels: ['duplicity-legacy'],
          copies: [{ vaultId: 'workspace-local', code: 'L' as const, provider: 'local' as const, state: 'ok' as const }],
          changeSummary: {
            added: null,
            modified: null,
            deleted: null,
            totalFiles: 1144044,
            reason: 'prev_unindexed'
          },
          metadataComplete: false,
          indexed: true,
          state: 'indexed' as const
        }
      ],
      nextCursor: null
    }

    const html = renderToStaticMarkup(
      React.createElement(TimeMachineTab, {
        serverId: 'srv-prod-01',
        capabilities: ['backup', 'backup-duplicity-legacy'],
        initialOnlyChanged: true,
        initialData: {
          vaultStatus: fixtureDualCloudTimeMachine.vaultStatus,
          snapshotList: metadataIncompleteSnaps,
          diff: {
            fromPoint: '20261128T221231Z',
            toPoint: '20261129T041511Z',
            fromTs: 1795903951,
            toTs: 1795925711,
            entries: [
              {
                path: 'workspace/new.md',
                name: 'new.md',
                kind: 'file',
                change: 'added'
              }
            ],
            summary: {
              added: 5512,
              modified: null,
              deleted: 0,
              reason: 'metadata_incomplete'
            },
            nextCursor: null,
            metadataComplete: false,
            indexed: true,
            state: 'indexed'
          },
          jobs: []
        },
        onOpenAgent: () => {}
      })
    )

    // Snapshot card renders +5512 ~— -0 (never ~0 and never ~null)
    expect(html).toContain('>+' + '5512</span>')
    expect(html).toContain('>~—</span>')
    expect(html).toContain('>-0</span>')
    expect(html).not.toContain('>~0</span>')
    expect(html).not.toContain('~null')
    // onlyChanged mode under metadataComplete === false renders clear Chinese explanation
    expect(html).toContain('此仓库无法识别修改，只显示新增和删除')
  })

  it('UI-3: ActivityTab never flashes stale report detail when detail.id !== expandedId', () => {
    const activityList = {
      items: [
        {
          id: 'rep-2026-11-29',
          kind: 'report' as const,
          title: '每日运维早报 · 2026-11-29',
          summary: '29 日摘要',
          status: 'ok' as const,
          ts: 1795923420,
          unread: false
        },
        {
          id: 'rep-2026-11-28',
          kind: 'report' as const,
          title: '每日运维早报 · 2026-11-28',
          summary: '28 日摘要',
          status: 'warn' as const,
          ts: 1795923420,
          unread: false
        }
      ],
      nextCursor: null,
      unreadAlerts: 0
    }
    const staleDetailFor29 = {
      ...fixtureHealthy.reportDetail!,
      id: 'rep-2026-11-29',
      date: '2026-11-29',
      summaryLines: ['29日专属指标：CPU 15m 峰值 0.15/核，内存可用 74.7%']
    }

    // Expanded item is rep-2026-11-28, while reportDetail in initialData is rep-2026-11-29
    const htmlMismatch = renderToStaticMarkup(
      React.createElement(ActivityTab, {
        serverId: 'srv-prod-01',
        initialExpandedId: 'rep-2026-11-28',
        initialData: {
          activityList,
          reportDetail: staleDetailFor29
        },
        onOpenAgent: () => {}
      })
    )
    expect(htmlMismatch).toContain('正在加载完整日报…')
    expect(htmlMismatch).not.toContain('29日专属指标')
    expect(htmlMismatch).not.toContain('0.15/核')

    // Expanded item matches reportDetail.id -> renders detail cleanly
    const htmlMatch = renderToStaticMarkup(
      React.createElement(ActivityTab, {
        serverId: 'srv-prod-01',
        initialExpandedId: 'rep-2026-11-29',
        initialData: {
          activityList,
          reportDetail: staleDetailFor29
        },
        onOpenAgent: () => {}
      })
    )
    expect(htmlMatch).toContain('29日专属指标')
    expect(htmlMatch).not.toContain('正在加载完整日报…')
  })
})

describe('P2 Client Static Hygiene · CSS Tokens, Redlines & VM Bundle', () => {
  it('contains zero forbidden CSS variables, zero <textarea>, and zero sensitive hardcoded names', () => {
    const forbiddenCssVars = [
      '--dsw-alias-bg-l1',
      '--dsw-alias-bg-l2',
      '--dsw-alias-bg-layer-4',
      '--dsw-alias-fill-l1',
      '--dsw-alias-fill-l2',
      '--dsw-alias-label-error',
      '--dsw-alias-brand-bg-subtle',
      '--dsw-alias-brand-primary',
      '--dsw-font-sans'
    ]
    const forbiddenTerms = [
      new RegExp('\\bbase' + '-backup\\b', 'i'),
      new RegExp('\\/Users\\/[A-Za-z0-9._-]+\\/Library\\/'),
      /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
      /\bsk-[A-Za-z0-9]{20,}\b/,
      new RegExp('b7b1' + '7209cfd4', 'i'),
      new RegExp('MyCloud' + 'Server')
    ]

    const files = collectClientFiles(clientDir)
    expect(files.length).toBeGreaterThanOrEqual(8)

    for (const file of files) {
      const content = readFileSync(file, 'utf8')
      const rel = path.relative(rootDir, file)
      expect(content, `${rel} must not contain <textarea>`).not.toMatch(/<textarea\b/i)
      for (const badVar of forbiddenCssVars) {
        expect(content, `${rel} must not reference nonexistent DSH CSS token ${badVar}`).not.toContain(badVar)
      }
      for (const re of forbiddenTerms) {
        expect(content, `${rel} must not contain private term ${re}`).not.toMatch(re)
      }
    }

    // P2-2: Also scan test/ files for private identifiers / leaked real host IDs
    const testFiles = collectClientFiles(path.join(rootDir, 'test'))
    for (const file of testFiles) {
      const content = readFileSync(file, 'utf8')
      const rel = path.relative(rootDir, file)
      for (const re of forbiddenTerms) {
        expect(content, `${rel} must not contain private term ${re}`).not.toMatch(re)
      }
    }

    const css = readFileSync(path.join(clientDir, 'styles.css'), 'utf8')
    expect(css).toContain('.dsh-ops-root')
    expect(css).toContain('--dsw-alias-bg-base')
    expect(css).toContain('--dsw-alias-link')
    expect(css).toContain('--dsw-font-family')
    expect(css).toContain('--ds-font-family-code')
  })

  it('registers dist/client.js cleanly inside a VM sandbox via window.__ModuleLoader__.load', async () => {
    const clientBundle = path.join(rootDir, 'dist/client.js')
    expect(existsSync(clientBundle)).toBe(true)
    const code = readFileSync(clientBundle, 'utf8')

    expect(code.trimStart().startsWith('window.__ModuleLoader__.load(')).toBe(true)
    expect(code).toContain(`id: '${PACKAGE_NAME}'`)
    expect(code).toContain('.dsh-ops-root')

    let registered: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> } | null = null
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load(entry: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> }) {
            registered = entry
          }
        }
      }
    }
    vm.runInNewContext(code, sandbox, { filename: 'dist/client.js' })

    expect(registered).not.toBeNull()
    expect(registered!.id).toBe(PACKAGE_NAME)

    const hostModules: Record<string, unknown> = {
      react: React,
      'react/jsx-runtime': ReactJsxRuntime,
      'react-dom': ReactDOM
    }
    const exportsObj = registered!.factory((id) => {
      if (!(id in hostModules)) throw new Error(`Unexpected external require: ${id}`)
      return hostModules[id]
    })

    expect(exportsObj.name).toBe('server-operations')
    expect(exportsObj.inject).toEqual(['slots', 'layout', 'sessions', 'workspaces', 'uiWorkspace'])
    expect(typeof exportsObj.apply).toBe('function')

    const syncSlots: string[] = []
    ;(exportsObj.apply as (ctx: unknown) => void)({
      slots: {
        inject(slotName: string, fn: () => unknown) {
          if (slotName === 'sidebar.panellist.trailing') {
            throw new Error('Slot sidebar.panellist.trailing not declared on native host')
          }
          syncSlots.push(slotName)
          fn()
        },
        register(_meta: Record<string, unknown>, render: () => unknown) {
          return render()
        }
      }
    })
    expect(syncSlots).toEqual(['main', 'sidebar.panellist'])

    // Flush microtask to prove optional sidebar.panellist.trailing catches error silently
    await new Promise((r) => setTimeout(r, 0))
  })
})
