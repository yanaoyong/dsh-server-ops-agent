import { useEffect, useState, type FormEvent } from 'react'
import type { OncallConfigStatusResponse } from '../../shared/protocol.js'
import { useApi } from '../hooks.js'
import type {
  AgentModelsResponse,
  ConnectionStatusResponse,
  ModelSelection,
  ServerConnectionRecord
} from '../api.js'
import { formatRelativeTime, formatShortServerId } from '../format.js'

export interface SettingsDrawerProps {
  open: boolean
  onClose: () => void
  servers: ServerConnectionRecord[]
  activeServerId: string | null
  activeSyncedAt?: number | null
  onConnectionChange: (status: ConnectionStatusResponse) => void
  onReconnect: (serverId: string) => Promise<void>
}

export function SettingsDrawer({
  open,
  onClose,
  servers,
  activeServerId,
  activeSyncedAt,
  onConnectionChange,
  onReconnect
}: SettingsDrawerProps) {
  const api = useApi()

  // Add server form (strictly <= 5 fields)
  const [host, setHost] = useState('')
  const [port, setPort] = useState('22')
  const [username, setUsername] = useState('root')
  const [fingerprint, setFingerprint] = useState('')
  const [keyPath, setKeyPath] = useState('')

  const [busy, setBusy] = useState(false)
  const [probing, setProbing] = useState(false)
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'bad'; text: string } | null>(null)

  // Model selection
  const [models, setModels] = useState<AgentModelsResponse | null>(null)
  const [modelDraft, setModelDraft] = useState<ModelSelection>({ provider: '', model: '' })
  const [modelSaving, setModelSaving] = useState(false)

  // 24h Server Oncall Rules & Budget status (read-only snapshot; keys live strictly in /etc/server-ops-agent/llm.d/)
  const [oncallCfg, setOncallCfg] = useState<OncallConfigStatusResponse | null>(null)
  const [copiedOncallGuide, setCopiedOncallGuide] = useState(false)

  useEffect(() => {
    if (!open) return
    let active = true
    api
      .getAgentModels()
      .then((res) => {
        if (!active) return
        setModels(res)
        setModelDraft(res.selection ?? { provider: '', model: '' })
      })
      .catch(() => {
        // Non-blocking when offline or in static preview
      })
    if (activeServerId) {
      api
        .getOncallConfigStatus(activeServerId)
        .then((res) => {
          if (!active) return
          setOncallCfg(res)
        })
        .catch(() => {
          if (active) setOncallCfg(null)
        })
    } else {
      setOncallCfg(null)
    }
    return () => {
      active = false
    }
  }, [open, api, activeServerId])

  if (!open) return null

  async function handleProbe() {
    if (!host.trim()) {
      setFeedback({ tone: 'bad', text: '请先输入主机地址。' })
      return
    }
    setProbing(true)
    setFeedback(null)
    try {
      const res = await api.probeFingerprint(host.trim(), Number(port) || 22)
      setFingerprint(res.fingerprint)
      setFeedback({ tone: 'ok', text: '已获取主机指纹，请核对无误后添加。' })
    } catch (err) {
      setFeedback({ tone: 'bad', text: err instanceof Error ? err.message : '探测指纹失败' })
    } finally {
      setProbing(false)
    }
  }

  async function handleAddServer(e: FormEvent) {
    e.preventDefault()
    if (!host.trim() || !username.trim() || !fingerprint.trim()) {
      setFeedback({ tone: 'bad', text: '请填写主机地址、用户名和已核对的 SSH 指纹。' })
      return
    }
    setBusy(true)
    setFeedback(null)
    try {
      const res = await api.addConnection({
        host: host.trim(),
        port: Number(port) || 22,
        username: username.trim(),
        fingerprint: fingerprint.trim(),
        keyPath: keyPath.trim() || undefined
      })
      if (res.needsInstall) {
        setFeedback({
          tone: 'bad',
          text: res.installCommand
            ? `目标主机尚未安装服务端组件，请先在目标主机执行安装或由运维 Agent 引导部署：${res.installCommand.split('\n')[0]}`
            : '目标主机尚未安装服务端组件，请先部署 Linux 运维服务后再连接。'
        })
        return
      }
      onConnectionChange(res.status)
      setHost('')
      setFingerprint('')
      setKeyPath('')
      setFeedback({ tone: 'ok', text: '服务器已登记并切换为当前主机。' })
    } catch (err) {
      setFeedback({ tone: 'bad', text: err instanceof Error ? err.message : '添加服务器失败' })
    } finally {
      setBusy(false)
    }
  }

  async function handleSelect(serverId: string) {
    setBusy(true)
    setFeedback(null)
    try {
      const status = await api.selectConnection(serverId)
      onConnectionChange(status)
    } catch (err) {
      setFeedback({ tone: 'bad', text: err instanceof Error ? err.message : '切换服务器失败' })
    } finally {
      setBusy(false)
    }
  }

  async function handleRemove(serverId: string) {
    setBusy(true)
    setFeedback(null)
    try {
      const status = await api.removeConnection(serverId)
      onConnectionChange(status)
      setFeedback({ tone: 'ok', text: `已移除服务器 ${formatShortServerId(serverId)}` })
    } catch (err) {
      setFeedback({ tone: 'bad', text: err instanceof Error ? err.message : '移除服务器失败' })
    } finally {
      setBusy(false)
    }
  }

  async function handleSaveModel() {
    setModelSaving(true)
    setFeedback(null)
    try {
      const selection = modelDraft.provider && modelDraft.model ? modelDraft : null
      const res = await api.setAgentModel(selection)
      setModels((prev) => (prev ? { ...prev, selection: res.selection } : prev))
      setFeedback({ tone: 'ok', text: selection ? '运维 Agent 专用模型已保存。' : '已恢复跟随 DSH 默认模型。' })
    } catch (err) {
      setFeedback({ tone: 'bad', text: err instanceof Error ? err.message : '保存模型配置失败' })
    } finally {
      setModelSaving(false)
    }
  }

  const selectedProvider = models?.providers.find((p) => p.id === modelDraft.provider)

  return (
    <div className="ops-drawer-backdrop" role="presentation" onClick={onClose}>
      <aside
        className="ops-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="服务器与模型设置"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ops-drawer-head">
          <h2>连接与设置</h2>
          <button type="button" className="ops-icon-btn" aria-label="关闭设置" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="ops-drawer-body">
          {feedback && (
            <div className={`ops-inline-alert ${feedback.tone === 'ok' ? 'is-ok' : 'is-bad'}`} role="status">
              {feedback.text}
            </div>
          )}

          <section className="ops-drawer-section">
            <h3>已登记服务器 ({servers.length})</h3>
            {servers.length === 0 ? (
              <p className="ops-muted">尚未添加任何服务器。</p>
            ) : (
              <div className="ops-server-list">
                {servers.map((srv) => {
                  const isCurrent = srv.serverId === activeServerId
                  const syncedAt = isCurrent && activeSyncedAt != null ? activeSyncedAt : srv.lastSyncedAt
                  const shortId = formatShortServerId(srv.serverId)
                  const endpointFull = `${srv.username}@${srv.host}:${srv.port} · ID ${srv.serverId}`
                  return (
                    <div key={srv.serverId} className={`ops-server-item ${isCurrent ? 'is-active' : ''}`}>
                      <div className="ops-server-meta">
                        <div className="ops-server-name">
                          <strong className="ops-truncate" title={srv.host}>
                            {srv.host}
                          </strong>
                          {isCurrent && <span className="ops-pill is-info">当前</span>}
                        </div>
                        <span
                          className="ops-muted ops-mono ops-truncate ops-server-endpoint"
                          title={endpointFull}
                        >
                          {srv.username}@{srv.host}:{srv.port} · ID {shortId}
                        </span>
                        {syncedAt && (
                          <span className="ops-caption">最近同步：{formatRelativeTime(syncedAt)}</span>
                        )}
                      </div>
                      <div className="ops-server-actions">
                        {!isCurrent && (
                          <button
                            type="button"
                            className="ops-btn ops-btn-secondary ops-btn-xs"
                            disabled={busy}
                            onClick={() => handleSelect(srv.serverId)}
                          >
                            切换
                          </button>
                        )}
                        <button
                          type="button"
                          className="ops-btn ops-btn-ghost ops-btn-xs"
                          disabled={busy}
                          onClick={() => void onReconnect(srv.serverId)}
                        >
                          重连
                        </button>
                        <button
                          type="button"
                          className="ops-btn ops-btn-danger-ghost ops-btn-xs"
                          disabled={busy}
                          onClick={() => handleRemove(srv.serverId)}
                        >
                          移除
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </section>

          <section className="ops-drawer-section">
            <h3>新增服务器</h3>
            <form className="ops-form ops-form-compact" onSubmit={handleAddServer}>
              <div className="ops-form-row ops-form-row-host">
                <label className="ops-field">
                  <span>主机地址</span>
                  <input
                    type="text"
                    value={host}
                    onChange={(e) => setHost(e.target.value)}
                    placeholder="IP 或域名"
                    required
                  />
                </label>
                <label className="ops-field">
                  <span>端口</span>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={port}
                    onChange={(e) => setPort(e.target.value)}
                  />
                </label>
              </div>
              <div className="ops-form-row ops-form-row-two">
                <label className="ops-field">
                  <span>用户名</span>
                  <input
                    type="text"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="root"
                    required
                  />
                </label>
                <label className="ops-field">
                  <span>私钥路径（可选）</span>
                  <input
                    type="text"
                    value={keyPath}
                    onChange={(e) => setKeyPath(e.target.value)}
                    placeholder="~/.ssh/id_ed25519"
                  />
                </label>
              </div>
              <label className="ops-field">
                <span>SSH 指纹（SHA-256）</span>
                <div className="ops-input-action">
                  <input
                    type="text"
                    value={fingerprint}
                    onChange={(e) => setFingerprint(e.target.value)}
                    placeholder="SHA256:..."
                    required
                  />
                  <button
                    type="button"
                    className="ops-btn ops-btn-secondary ops-btn-xs"
                    disabled={probing}
                    onClick={handleProbe}
                  >
                    {probing ? '探测中' : '探测指纹'}
                  </button>
                </div>
              </label>
              <button type="submit" className="ops-btn ops-btn-primary" disabled={busy}>
                {busy ? '验证中…' : '核对并添加服务器'}
              </button>
            </form>
          </section>

          <section className="ops-drawer-section">
            <h3>运维 Agent 模型</h3>
            <p className="ops-muted">
              用于侧栏原生运维会话；留空则自动跟随 DSH 桌面端默认模型。
            </p>
            <div className="ops-form ops-form-compact">
              <div className="ops-form-row ops-form-row-two">
                <label className="ops-field">
                  <span>模型提供方</span>
                  <select
                    value={modelDraft.provider}
                    onChange={(e) => {
                      const nextProvider = e.target.value
                      const found = models?.providers.find((p) => p.id === nextProvider)
                      setModelDraft({
                        provider: nextProvider,
                        model: found?.models[0]?.id ?? ''
                      })
                    }}
                  >
                    <option value="">跟随 DSH 默认</option>
                    {models?.providers.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="ops-field">
                  <span>模型</span>
                  <select
                    value={modelDraft.model}
                    disabled={!modelDraft.provider}
                    onChange={(e) => setModelDraft((prev) => ({ ...prev, model: e.target.value }))}
                  >
                    <option value="">{modelDraft.provider ? '选择模型' : '默认'}</option>
                    {selectedProvider?.models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name ?? m.id}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <button
                type="button"
                className="ops-btn ops-btn-secondary"
                disabled={modelSaving}
                onClick={handleSaveModel}
              >
                {modelSaving ? '保存中…' : '保存模型偏好'}
              </button>
            </div>
          </section>

          <section className="ops-drawer-section">
            <h3>24h 服务端值守规则与预算（V3）</h3>
            <p className="ops-muted">
              值守模型 API Key 仅隔离存放于目标服务器 <code className="ops-mono">/etc/server-ops-agent/llm.d/oncall.json</code>（0600），规则文件 <code className="ops-mono">rules.yaml</code>（root:root 0644）出厂默认仅开 L0 只读取证。
            </p>
            {oncallCfg ? (
              <div className="ops-server-list">
                <div className="ops-server-item">
                  <div className="ops-server-meta">
                    <strong className="ops-truncate">运行姿态与预算</strong>
                    {oncallCfg.llmConfigured && (oncallCfg.llmModel || oncallCfg.llmBaseUrl) && (
                      <span className="ops-caption">{[oncallCfg.llmModel, oncallCfg.llmBaseUrl].filter(Boolean).join(' · ')}</span>
                    )}
                    <span className="ops-caption ops-tabular ops-truncate">
                      当日 {oncallCfg.budget.runsToday}/{oncallCfg.budget.maxDailyRuns} 次 · {oncallCfg.budget.tokensToday}/{oncallCfg.budget.maxDailyTokens} tokens
                    </span>
                  </div>
                  <span className={`ops-pill is-${oncallCfg.llmConfigured ? 'ok' : 'idle'}`}>
                    {oncallCfg.llmConfigured ? 'AI 值守已激活' : '纯函数兜底'}
                  </span>
                </div>
                <div className="ops-server-item">
                  <div className="ops-server-meta">
                    <strong className="ops-truncate">L1 自动动作当前规则</strong>
                    <span className="ops-caption">
                      {(() => {
                        const l1 = (oncallCfg.rules?.l1 ?? {}) as Record<string, any>
                        const enabledList = [
                          l1.restorePurgeExpired ? '过期隔离清理' : null,
                          l1.vaultUnlockStaleAndRetry?.enabled ? '陈旧锁解锁重试' : null,
                          l1.serviceRestartAllowlisted?.enabled ? '白名单服务重启' : null,
                          l1.backupSnapshotNow?.enabled ? '前兆补打快照' : null
                        ].filter(Boolean)
                        const modeLabel = (mode: unknown) => mode === 'observe' ? '观察' : mode === 'enforce' ? '执行' : '关闭'
                        return [
                          oncallCfg.rulesError ? `规则解析失败：${oncallCfg.rulesError}` : null,
                          oncallCfg.rules?.enabled === false ? '值守已停用' : null,
                          ...enabledList,
                          `Docker 构建缓存（${modeLabel(l1.cachePrune?.dockerBuildCache)}）`,
                          `APT 缓存（${modeLabel(l1.cachePrune?.aptCache)}）`
                        ].filter(Boolean).join(' · ')
                      })()}
                    </span>
                  </div>
                  <span className="ops-pill is-info">只读</span>
                </div>
              </div>
            ) : (
              <p className="ops-caption">连接支持 V3 的服务器后自动显示当前规则与预算状态。</p>
            )}
            <button
              type="button"
              className="ops-btn ops-btn-ghost ops-btn-xs ops-mt-sm"
              onClick={() => {
                const snippet = [
                  'sudo install -o server-ops-oncall -g server-ops-oncall -m 0600 /dev/stdin /etc/server-ops-agent/llm.d/oncall.json <<\'EOF\'',
                  '{"baseUrl":"https://api.deepseek.com/v1","model":"deepseek-chat","apiKey":"<YOUR_API_KEY>"}',
                  'EOF',
                  'sudo systemctl restart server-ops-oncall.service'
                ].join('\n')
                void navigator.clipboard?.writeText(snippet).then(() => {
                  setCopiedOncallGuide(true)
                  setTimeout(() => setCopiedOncallGuide(false), 2000)
                })
              }}
            >
              {copiedOncallGuide ? '已复制服务端 llm.d 配置命令' : '复制服务端 llm.d 配置命令'}
            </button>
          </section>
        </div>
      </aside>
    </div>
  )
}
