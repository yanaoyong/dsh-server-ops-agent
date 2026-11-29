import { existsSync, lstatSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { OncallNotifierAdapter } from './engine.js'

export type WebhookChannelKind = 'feishu' | 'dingtalk' | 'wecom' | 'telegram' | 'generic'

export interface WebhookChannelConfig {
  id: string
  kind: WebhookChannelKind
  url: string
  chatId?: string
  enabled?: boolean
}

export interface OutboundNotifyPayload {
  severity: 'info' | 'warn' | 'bad'
  title: string
  summary: string
  proposalId?: string
  host: string
}

const OUTBOUND_REDACTION_RULES: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]+/g, '[REDACTED_WEBHOOK_URL]'],
  [/https:\/\/oapi\.dingtalk\.com\/robot\/send\?access_token=[A-Za-z0-9_-]+/g, '[REDACTED_WEBHOOK_URL]'],
  [/https:\/\/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=[A-Za-z0-9_-]+/g, '[REDACTED_WEBHOOK_URL]'],
  [/https:\/\/api\.telegram\.org\/bot[0-9]+:[A-Za-z0-9_-]+/g, '[REDACTED_WEBHOOK_URL]'],
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]'],
  [/\b(Basic)\s+[A-Za-z0-9+/=]{8,}/gi, '$1 [REDACTED]'],
  [/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@'"]+:)(?!\[REDACTED\])([^@\s'"]+)(@)/g, '$1[REDACTED]$3'],
  [/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|glpat|xoxb|xoxp|AIza)[-_A-Za-z0-9]{12,}\b/g, '[REDACTED_SECRET]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]'],
  [
    /(\b(?:aws_secret_access_key|api[_-]?key|apikey|secret[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|passphrase|secret|token)\s*[:=]\s*['"]?)(?!\[REDACTED)([^\s'",;#\r\n]{4,})(['"]?)/gi,
    '$1[REDACTED]$3'
  ]
]

/**
 * Strictly sanitize any outbound notification text before it leaves the server.
 */
export function sanitizeOutboundText(input: string, maxChars = 800): string {
  let out = String(input ?? '')
  for (const [re, repl] of OUTBOUND_REDACTION_RULES) {
    out = out.replace(re, repl)
  }
  return out.trim().slice(0, maxChars)
}

export function loadNotifierChannels(notifiersDir: string): WebhookChannelConfig[] {
  const filePath = path.join(notifiersDir, 'channels.json')
  if (!existsSync(filePath)) return []
  try {
    const st = lstatSync(filePath)
    if (!st.isFile() || st.isSymbolicLink()) return []
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { channels?: unknown }
    if (!Array.isArray(parsed.channels)) return []
    const validKinds = new Set<WebhookChannelKind>(['feishu', 'dingtalk', 'wecom', 'telegram', 'generic'])
    return parsed.channels.filter((item): item is WebhookChannelConfig => {
      if (!item || typeof item !== 'object') return false
      const c = item as Record<string, unknown>
      if (c.enabled === false) return false
      if (typeof c.id !== 'string' || !c.id) return false
      if (typeof c.kind !== 'string' || !validKinds.has(c.kind as WebhookChannelKind)) return false
      if (typeof c.url !== 'string' || (!c.url.startsWith('https://') && !c.url.startsWith('http://127.0.0.1') && !c.url.startsWith('http://localhost'))) {
        return false
      }
      return true
    })
  } catch {
    return []
  }
}

export function formatChannelRequestBody(
  channel: WebhookChannelConfig,
  event: OutboundNotifyPayload
): Record<string, unknown> {
  const safeHost = sanitizeOutboundText(event.host, 64)
  const safeTitle = sanitizeOutboundText(event.title, 160)
  const safeSummary = sanitizeOutboundText(event.summary, 800)
  const severityTag = event.severity === 'bad' ? '[告警]' : event.severity === 'warn' ? '[预警]' : '[动态]'
  const footer = event.proposalId
    ? `待审批提案：${sanitizeOutboundText(event.proposalId, 64)}。请打开 DSH 桌面端「服务器运维 → 动态与日报」完成审批（单向提醒，无公网入站回调）。`
    : '请打开 DSH 桌面端「服务器运维」查看完整脱敏证据。'
  const text = `${severityTag} ${safeHost} · ${safeTitle}\n${safeSummary}\n${footer}`

  switch (channel.kind) {
    case 'feishu':
      return { msg_type: 'text', content: { text } }
    case 'dingtalk':
      return { msgtype: 'text', text: { content: text } }
    case 'wecom':
      return { msgtype: 'text', text: { content: text } }
    case 'telegram':
      return {
        ...(channel.chatId ? { chat_id: channel.chatId } : {}),
        text,
        disable_web_page_preview: true
      }
    case 'generic':
    default:
      return {
        schemaVersion: 1,
        host: safeHost,
        severity: event.severity,
        title: safeTitle,
        summary: safeSummary,
        ...(event.proposalId ? { proposalId: sanitizeOutboundText(event.proposalId, 64) } : {}),
        actionHint: footer
      }
  }
}

export type FetchLike = (url: string, init: RequestInit) => Promise<{ ok: boolean; status: number }>

/**
 * Route A One-Way Outbound Webhook Notifier:
 * - Zero inbound listening ports
 * - Sends ONLY sanitized root-cause summaries & DSH approval hints
 * - Failures are caught gracefully so oncall daemon stability (NRestarts=0) is never impacted
 */
export class OutboundWebhookNotifier implements OncallNotifierAdapter {
  private readonly notifiersDir: string
  private readonly fetchImpl: FetchLike
  private readonly timeoutMs: number

  constructor(options: {
    notifiersDir?: string
    fetchImpl?: FetchLike
    timeoutMs?: number
  } = {}) {
    this.notifiersDir = options.notifiersDir ?? process.env.SERVER_OPS_NOTIFIERS_DIR ?? '/etc/server-ops-agent/notifiers.d'
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init))
    this.timeoutMs = options.timeoutMs ?? 8_000
  }

  hasChannels(): boolean {
    return loadNotifierChannels(this.notifiersDir).length > 0
  }

  async notify(event: OutboundNotifyPayload): Promise<void> {
    const channels = loadNotifierChannels(this.notifiersDir)
    if (channels.length === 0) return

    await Promise.allSettled(
      channels.map(async (channel) => {
        const body = formatChannelRequestBody(channel, event)
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), this.timeoutMs)
        try {
          await this.fetchImpl(channel.url, {
            method: 'POST',
            signal: controller.signal,
            headers: { 'content-type': 'application/json; charset=utf-8' },
            body: JSON.stringify(body)
          })
        } finally {
          clearTimeout(timer)
        }
      })
    )
  }
}
