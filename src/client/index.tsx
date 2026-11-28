import { useState } from 'react'
import { PACKAGE_VERSION } from '../shared/protocol.js'
import styles from './styles.css'

export type OpsTab = 'overview' | 'timemachine' | 'activity'

const TAB_LABELS: Record<OpsTab, string> = {
  overview: '总览',
  timemachine: '时间机器',
  activity: '动态与日报'
}

export function OpsWorkbenchPage() {
  const [tab, setTab] = useState<OpsTab>('overview')

  return (
    <div className="ops-root">
      <style>{styles}</style>
      <div className="ops-shell">
        <header className="ops-topbar">
          <strong>服务器运维</strong>
          <span>v{PACKAGE_VERSION}</span>
        </header>
        <nav className="ops-tabs" role="tablist" aria-label="服务器运维导航">
          {(Object.keys(TAB_LABELS) as OpsTab[]).map((key) => (
            <button
              key={key}
              type="button"
              role="tab"
              className="ops-tab"
              aria-selected={tab === key}
              onClick={() => setTab(key)}
            >
              {TAB_LABELS[key]}
            </button>
          ))}
        </nav>
        <section className="ops-card">
          <h2>{TAB_LABELS[tab]}</h2>
          <p>v0.4 骨架已就绪，等待 P1/P2 接入实时数据与视图模块。</p>
        </section>
      </div>
    </div>
  )
}

export interface ClientSlotRegistry {
  inject: (slot: string, fn: () => unknown) => void
  register: (meta: Record<string, unknown>, component: () => unknown) => unknown
}

export interface ClientPluginContext {
  slots: ClientSlotRegistry
}

export const name = 'server-operations'
export const inject = ['slots', 'layout', 'sessions', 'workspaces', 'uiWorkspace'] as const

const PANEL_KEY = 'server-operations'

export function apply(ctx: ClientPluginContext): void {
  ctx.slots.inject('main', () =>
    ctx.slots.register({ name: 'main', key: PANEL_KEY }, () => <OpsWorkbenchPage />)
  )
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      {
        name: 'sidebar.panellist',
        id: PANEL_KEY,
        order: 42,
        label: () => '服务器运维'
      },
      () => <span aria-hidden="true">▤</span>
    )
  )
}
