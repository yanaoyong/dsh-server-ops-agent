import { useState, type FormEvent } from 'react'
import { useApi } from '../hooks.js'
import type { ConnectionAddResponse } from '../api.js'

export interface OnboardingViewProps {
  onConnected: (res: ConnectionAddResponse) => void
  onOpenDeployAgent: (hint?: { host: string; serverId?: string }) => void
}

const DEFAULT_INSTALL_CMD =
  'curl -fsSL https://github.com/yanaoyong/dsh-server-ops-agent/releases/latest/download/install-linux.sh | sudo bash'

export function OnboardingView({ onConnected, onOpenDeployAgent }: OnboardingViewProps) {
  const api = useApi()
  const [host, setHost] = useState('')
  const [port, setPort] = useState('22')
  const [username, setUsername] = useState('root')
  const [fingerprint, setFingerprint] = useState('')
  const [keyPath, setKeyPath] = useState('')

  const [probing, setProbing] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [installPrompt, setInstallPrompt] = useState<{
    host: string
    serverId?: string
    command: string
  } | null>(null)
  const [copied, setCopied] = useState(false)

  async function handleProbeFingerprint() {
    const trimmedHost = host.trim()
    if (!trimmedHost) {
      setError('请先填写主机地址（IP 或域名），再探测 SSH 指纹。')
      return
    }
    const parsedPort = Number(port) || 22
    setProbing(true)
    setError(null)
    try {
      const res = await api.probeFingerprint(trimmedHost, parsedPort)
      setFingerprint(res.fingerprint)
    } catch (err) {
      setError(err instanceof Error ? err.message : '探测 SSH 指纹失败，请核对网络或端口。')
    } finally {
      setProbing(false)
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    const trimmedHost = host.trim()
    const trimmedUser = username.trim()
    const trimmedFp = fingerprint.trim()
    if (!trimmedHost || !trimmedUser || !trimmedFp) {
      setError('请完整填写主机地址、SSH 用户名与已核对的 SHA-256 指纹。')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const res = await api.addConnection({
        host: trimmedHost,
        port: Number(port) || 22,
        username: trimmedUser,
        fingerprint: trimmedFp,
        keyPath: keyPath.trim() || undefined
      })
      if (res.needsInstall) {
        setInstallPrompt({
          host: trimmedHost,
          serverId: res.serverId,
          command: res.installCommand || DEFAULT_INSTALL_CMD
        })
      } else {
        onConnected(res)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '连接服务器失败，请检查 SSH 认证与网络状态。')
    } finally {
      setSubmitting(false)
    }
  }

  async function handleCopyInstall() {
    if (!installPrompt) return
    try {
      await navigator.clipboard.writeText(installPrompt.command)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      setError('未能写入剪贴板，请手动复制上方命令。')
    }
  }

  return (
    <div className="ops-onboarding-wrap">
      <div className="ops-onboarding-card">
        <div className="ops-onboarding-header">
          <span className="ops-onboarding-badge">零公网端口 · SSH 原生通道</span>
          <h1>连接你的第一台 Linux 服务器</h1>
          <p>
            所有监控采集与备份索引均在服务器本机只读运行，通过固定 SHA-256 指纹的 SSH 连接安全同步至工作台。
          </p>
        </div>

        {error && (
          <div className="ops-inline-alert is-bad" role="alert">
            {error}
          </div>
        )}

        {installPrompt ? (
          <div className="ops-install-guide">
            <div className="ops-install-title">SSH 已验证，目标主机尚未安装服务端组件</div>
            <p className="ops-muted">
              请选择以下任一方式完成部署（支持自动校验安装 Node 22 LTS，且服务端以低权限只读用户运行）：
            </p>
            <div className="ops-code-block">
              <code>{installPrompt.command}</code>
            </div>
            <div className="ops-install-actions">
              <button type="button" className="ops-btn ops-btn-secondary" onClick={handleCopyInstall}>
                {copied ? '已复制安装命令' : '复制安装命令'}
              </button>
              <button
                type="button"
                className="ops-btn ops-btn-info"
                onClick={() =>
                  onOpenDeployAgent({ host: installPrompt.host, serverId: installPrompt.serverId })
                }
              >
                由运维 Agent 引导部署
              </button>
              <button
                type="button"
                className="ops-btn ops-btn-ghost"
                onClick={() => setInstallPrompt(null)}
              >
                返回修改连接
              </button>
            </div>
          </div>
        ) : (
          <form className="ops-form" onSubmit={handleSubmit}>
            <div className="ops-form-row ops-form-row-host">
              <label className="ops-field">
                <span>主机地址</span>
                <input
                  type="text"
                  value={host}
                  onChange={(e) => setHost(e.target.value)}
                  placeholder="例如 198.51.100.10 或 srv.example.com"
                  autoComplete="off"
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
                <span>SSH 用户名</span>
                <input
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="root 或 ops"
                  autoComplete="off"
                  required
                />
              </label>
              <label className="ops-field">
                <span>私钥路径（可选，默认使用 SSH Agent）</span>
                <input
                  type="text"
                  value={keyPath}
                  onChange={(e) => setKeyPath(e.target.value)}
                  placeholder="~/.ssh/id_ed25519"
                  autoComplete="off"
                />
              </label>
            </div>

            <label className="ops-field">
              <span>主机 SSH SHA-256 指纹</span>
              <div className="ops-input-action">
                <input
                  type="text"
                  value={fingerprint}
                  onChange={(e) => setFingerprint(e.target.value)}
                  placeholder="SHA256:..."
                  autoComplete="off"
                  required
                />
                <button
                  type="button"
                  className="ops-btn ops-btn-secondary"
                  disabled={probing}
                  onClick={handleProbeFingerprint}
                >
                  {probing ? '探测中…' : '一键探测指纹'}
                </button>
              </div>
              <small className="ops-field-hint">
                探测后请与你的云服务商控制台或本机核对一致，以防中间人劫持。
              </small>
            </label>

            <div className="ops-form-footer">
              <button type="submit" className="ops-btn ops-btn-primary" disabled={submitting}>
                {submitting ? '正在验证并连接…' : '验证指纹并连接服务器'}
              </button>
              <button
                type="button"
                className="ops-btn ops-btn-ghost"
                onClick={() => onOpenDeployAgent(host.trim() ? { host: host.trim() } : undefined)}
              >
                由运维 Agent 引导部署
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  )
}
