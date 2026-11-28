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
import { SidebarIcon } from '../../src/client/index.js'
import { formatDelta24h, splitSeriesByGaps } from '../../src/client/format.js'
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
      /\bvps-01\b/i,
      /\bcodeg2\b/i,
      /\bweb-deck-static\b/i,
      /\bp04\b/i,
      /\bmac-pilot\b/i,
      /\bMyCloudServer\b/i,
      /\bbase-backup\b/i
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
