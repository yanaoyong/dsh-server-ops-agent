import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { OverviewResponse } from '../shared/protocol.js'
import type { UiScenarioFixture } from '../shared/fixtures.js'
import {
  createFixtureOpsApi,
  createHttpOpsApi,
  openNativeOpsAgent,
  type ConnectionAddResponse,
  type ConnectionStatusResponse,
  type DshClientServices,
  type OpsApiClient,
  type ServerConnectionRecord
} from './api.js'
import { invalidateBridgeQuery, OpsRuntimeContext, publishSidebarBadge } from './hooks.js'
import { formatRelativeTime } from './format.js'
import { OnboardingView } from './components/OnboardingView.js'
import { SettingsDrawer } from './components/SettingsDrawer.js'
import { OverviewTab } from './tabs/OverviewTab.js'
import { TimeMachineTab } from './tabs/TimeMachineTab.js'
import { ActivityTab } from './tabs/ActivityTab.js'
import styles from './styles.css'

export type OpsTab = 'overview' | 'timemachine' | 'activity'

export interface OpsAppProps {
  api?: OpsApiClient
  dshClient?: DshClientServices
  initialTab?: OpsTab
  initialFixture?: UiScenarioFixture
  initialServers?: ServerConnectionRecord[]
}

const TAB_ITEMS: Array<{ key: OpsTab; label: string }> = [
  { key: 'overview', label: '总览' },
  { key: 'timemachine', label: '时间机器' },
  { key: 'activity', label: '动态与日报' }
]

export function OpsApp({
  api: providedApi,
  dshClient,
  initialTab = 'overview',
  initialFixture,
  initialServers
}: OpsAppProps) {
  const api = useMemo(
    () => providedApi ?? (initialFixture ? createFixtureOpsApi(initialFixture) : createHttpOpsApi()),
    [providedApi, initialFixture]
  )

  const [tab, setTab] = useState<OpsTab>(initialTab)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [agentNotice, setAgentNotice] = useState<string | null>(null)

  const [servers, setServers] = useState<ServerConnectionRecord[]>(() => {
    if (initialServers) return initialServers
    if (initialFixture) {
      return [
        {
          serverId: initialFixture.overview.serverId,
          host: initialFixture.overview.hostname,
          port: 22,
          username: 'ops',
          lastConnectedAt: initialFixture.overview.collectedAt,
          lastSyncedAt: initialFixture.overview.collectedAt
        }
      ]
    }
    return []
  })
  const [activeServerId, setActiveServerId] = useState<string | null>(() => {
    if (initialServers) return initialServers[0]?.serverId ?? null
    return initialFixture?.overview.serverId ?? null
  })
  const [bootLoading, setBootLoading] = useState<boolean>(() => !initialFixture && !initialServers)

  const [overview, setOverview] = useState<OverviewResponse | null>(() => initialFixture?.overview ?? null)
  const [syncing, setSyncing] = useState<boolean>(false)
  const [offlineError, setOfflineError] = useState<string | null>(null)
  const [connState, setConnState] = useState<'online' | 'syncing' | 'offline'>(() => {
    if (!initialFixture) return 'syncing'
    if (initialFixture.overview.offlineCache || initialFixture.overview.stale) return 'offline'
    return 'online'
  })

  const loadSeq = useRef(0)

  const loadOverviewDualStage = useCallback(
    async (serverId: string, forceReconnect = false) => {
      const seq = ++loadSeq.current
      setSyncing(true)
      setOfflineError(null)
      setConnState('syncing')

      if (forceReconnect) {
        await api.reconnect(serverId).catch(() => {})
      }

      // A2 <500ms first-paint: fire cached snapshot + live overview in parallel
      const cachedPromise = api
        .getOverviewCached(serverId)
        .then((cached) => {
          if (seq !== loadSeq.current || !cached) return
          setOverview((prev) => prev ?? { ...cached, offlineCache: true })
        })
        .catch(() => {})

      const livePromise = api
        .getOverview(serverId)
        .then((fresh) => {
          if (seq !== loadSeq.current) return
          setOverview(fresh)
          setOfflineError(null)
          setConnState(fresh.offlineCache || fresh.stale ? 'offline' : 'online')
          setSyncing(false)
          if (typeof fresh.collectedAt === 'number' && Number.isFinite(fresh.collectedAt)) {
            setServers((prev) =>
              prev.map((s) =>
                s.serverId === serverId ? { ...s, lastSyncedAt: fresh.collectedAt } : s
              )
            )
          }
          publishSidebarBadge({
            status: fresh.health.status,
            unreadAlerts: fresh.health.unreadAlerts
          })
        })
        .catch((err) => {
          if (seq !== loadSeq.current) return
          const msg = err instanceof Error ? err.message : 'SSH 连接暂不可达'
          setOfflineError(msg)
          setConnState('offline')
          setSyncing(false)
        })

      await Promise.allSettled([cachedPromise, livePromise])
    },
    [api]
  )

  // Initial connection bootstrap (skipped when SSR/fixture pre-seeded)
  useEffect(() => {
    if (initialFixture || initialServers) {
      if (initialFixture) {
        publishSidebarBadge({
          status: initialFixture.overview.health.status,
          unreadAlerts: initialFixture.overview.health.unreadAlerts
        })
      }
      return
    }
    let alive = true
    setBootLoading(true)
    api
      .getConnectionStatus()
      .then((status) => {
        if (!alive) return
        setServers(status.servers)
        setActiveServerId(status.active)
        setBootLoading(false)
        if (status.active) {
          void loadOverviewDualStage(status.active)
        }
      })
      .catch((err) => {
        if (!alive) return
        setBootLoading(false)
        setOfflineError(err instanceof Error ? err.message : '读取服务器列表失败')
      })
    return () => {
      alive = false
    }
  }, [api, initialFixture, initialServers, loadOverviewDualStage])

  const activeServer = useMemo(
    () => servers.find((s) => s.serverId === activeServerId) ?? servers[0] ?? null,
    [servers, activeServerId]
  )

  async function handleSelectServer(nextId: string) {
    if (!nextId || nextId === activeServerId) return
    setActiveServerId(nextId)
    setOverview(null)
    try {
      const status = await api.selectConnection(nextId)
      setServers(status.servers)
      setActiveServerId(status.active ?? nextId)
    } catch {
      // Proceed to attempt overview fetch anyway
    }
    void loadOverviewDualStage(nextId)
  }

  function handleConnectionChange(status: ConnectionStatusResponse) {
    setServers(status.servers)
    setActiveServerId(status.active)
    if (status.active) {
      invalidateBridgeQuery('')
      void loadOverviewDualStage(status.active)
    } else {
      setOverview(null)
    }
  }

  function handleConnectedFromOnboarding(res: ConnectionAddResponse) {
    handleConnectionChange(res.status)
  }

  async function handleReconnect(targetServerId?: string) {
    const id = targetServerId ?? activeServerId
    if (!id) return
    invalidateBridgeQuery(`history:${id}`)
    await loadOverviewDualStage(id, true)
  }

  async function handleOpenAgent(_topic?: string) {
    const id = activeServerId ?? activeServer?.serverId
    if (!id) {
      setAgentNotice('请先在左侧 DSH 原生会话区打开「运维 Agent」，或先连接一台服务器。')
      return
    }
    setAgentNotice(null)
    try {
      await openNativeOpsAgent(dshClient, api, id, activeServer?.host)
    } catch (err) {
      setAgentNotice(err instanceof Error ? err.message : '拉起原生运维 Agent 会话失败')
    }
  }

  const unreadAlerts = overview?.health.unreadAlerts ?? 0
  const activeSyncedAt =
    overview && activeServer && overview.serverId === activeServer.serverId
      ? connState === 'online'
        ? overview.collectedAt
        : (overview.cachedAt ?? overview.collectedAt)
      : null
  const connLabel =
    connState === 'online'
      ? `在线 · ${formatRelativeTime(overview?.collectedAt)}同步`
      : connState === 'syncing'
        ? '同步中…'
        : `离线${overview?.cachedAt || overview?.collectedAt ? ` · ${formatRelativeTime(overview.cachedAt ?? overview.collectedAt)}` : ''}`

  return (
    <OpsRuntimeContext.Provider value={{ api, dshClient }}>
      <div className="dsh-ops-root">
        <style>{styles}</style>
        <div className="ops-shell">
          {/* Global Topbar */}
          <header className="ops-topbar">
            <div className="ops-topbar-left">
              <div className="ops-brand">
                <span className="ops-brand-mark" aria-hidden="true">
                  ▣
                </span>
                <strong>服务器运维</strong>
              </div>

              {servers.length > 0 && (
                <div className="ops-host-switcher">
                  <select
                    aria-label="切换主机"
                    className="ops-host-select"
                    value={activeServer?.serverId ?? ''}
                    onChange={(e) => void handleSelectServer(e.target.value)}
                  >
                    {servers.map((s) => (
                      <option key={s.serverId} value={s.serverId}>
                        {s.host}
                      </option>
                    ))}
                  </select>
                  <span className={`ops-conn-pill is-${connState}`}>
                    <span
                      className={`ops-dot is-${connState === 'online' ? 'ok' : connState === 'syncing' ? 'warn' : 'idle'}`}
                    />
                    {connLabel}
                  </span>
                </div>
              )}
            </div>

            <div className="ops-topbar-right">
              <button
                type="button"
                className="ops-btn ops-btn-info ops-btn-sm"
                onClick={() => void handleOpenAgent('general')}
              >
                ✨ 问运维 Agent
              </button>
              <button
                type="button"
                className="ops-btn ops-btn-secondary ops-btn-sm"
                aria-label="打开设置"
                onClick={() => setSettingsOpen(true)}
              >
                ⚙ 设置
              </button>
            </div>
          </header>

          {agentNotice && (
            <div className="ops-inline-alert is-bad ops-mt-sm" role="status">
              <span>{agentNotice}</span>
              <button type="button" className="ops-icon-btn" onClick={() => setAgentNotice(null)}>
                ✕
              </button>
            </div>
          )}

          {/* Main Content: Onboarding vs 3-Tab Workbench */}
          {bootLoading ? (
            <div className="ops-card ops-empty-inline">正在初始化服务器运维工作台…</div>
          ) : servers.length === 0 ? (
            <OnboardingView
              onConnected={handleConnectedFromOnboarding}
              onOpenDeployAgent={() => void handleOpenAgent('deploy-guide')}
            />
          ) : (
            <>
              {/* 3-Tab Navigation */}
              <nav className="ops-tabs" role="tablist" aria-label="服务器运维视图">
                {TAB_ITEMS.map((item) => {
                  const selected = tab === item.key
                  return (
                    <button
                      key={item.key}
                      type="button"
                      role="tab"
                      className={`ops-tab ${selected ? 'is-active' : ''}`}
                      aria-selected={selected}
                      onClick={() => setTab(item.key)}
                    >
                      <span>{item.label}</span>
                      {item.key === 'activity' && unreadAlerts > 0 && (
                        <span className="ops-tab-badge ops-tabular">{unreadAlerts}</span>
                      )}
                    </button>
                  )
                })}
              </nav>

              {/* Tab Views */}
              <main className="ops-main">
                {tab === 'overview' && activeServer && (
                  overview ? (
                    <OverviewTab
                      serverId={activeServer.serverId}
                      overview={overview}
                      syncing={syncing}
                      offlineError={offlineError}
                      initialHistory={initialFixture?.resourceHistory}
                      onReconnect={() => void handleReconnect(activeServer.serverId)}
                      onGoActivity={() => setTab('activity')}
                      onGoTimeMachine={() => setTab('timemachine')}
                      onOpenAgent={(topic) => void handleOpenAgent(topic)}
                    />
                  ) : (
                    <section className="ops-card ops-empty-inline">
                      {offlineError ? (
                        <div>
                          <p className="is-text-bad">{offlineError}</p>
                          <button
                            type="button"
                            className="ops-btn ops-btn-secondary ops-btn-sm ops-mt-sm"
                            onClick={() => void handleReconnect(activeServer.serverId)}
                          >
                            重新连接
                          </button>
                        </div>
                      ) : (
                        '正在同步服务器最新快照…'
                      )}
                    </section>
                  )
                )}

                {tab === 'timemachine' && activeServer && (
                  <TimeMachineTab
                    serverId={activeServer.serverId}
                    capabilities={overview?.capabilities ?? initialFixture?.serviceInfo.capabilities ?? []}
                    initialData={
                      initialFixture
                        ? {
                            vaultStatus: initialFixture.vaultStatus,
                            snapshotList: initialFixture.snapshotList,
                            browse: initialFixture.browse,
                            diff: initialFixture.diff,
                            jobs: initialFixture.jobs,
                            restorePreview: initialFixture.restorePreview
                          }
                        : undefined
                    }
                    onOpenAgent={(topic) => void handleOpenAgent(topic)}
                  />
                )}

                {tab === 'activity' && activeServer && (
                  <ActivityTab
                    serverId={activeServer.serverId}
                    initialData={
                      initialFixture
                        ? {
                            activityList: initialFixture.activityList,
                            incidentDetail: initialFixture.incidentDetail,
                            reportDetail: initialFixture.reportDetail
                          }
                        : undefined
                    }
                    onOpenAgent={(topic) => void handleOpenAgent(topic)}
                    onOncallMutated={() => void loadOverviewDualStage(activeServer.serverId)}
                  />
                )}
              </main>
            </>
          )}
        </div>

        <SettingsDrawer
          open={settingsOpen}
          onClose={() => setSettingsOpen(false)}
          servers={servers}
          activeServerId={activeServer?.serverId ?? null}
          activeSyncedAt={activeSyncedAt}
          onConnectionChange={handleConnectionChange}
          onReconnect={handleReconnect}
        />
      </div>
    </OpsRuntimeContext.Provider>
  )
}
