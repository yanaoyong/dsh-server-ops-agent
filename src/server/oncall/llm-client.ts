import { existsSync, lstatSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { isPublicModelName } from '../../shared/protocol.js'

export interface OncallLlmConfig {
  baseUrl: string
  apiKey: string
  model: string
  timeoutMs?: number
  maxTokens?: number
}

export interface OncallProposedAction {
  action: string
  targetType?: 'systemd' | 'container'
  target: string
  operation?: 'restart' | 'reload'
  vaultId?: string
  rationale: string
}

export interface OncallLlmResult {
  tokensUsed: number
  summary: string
  proposedAction?: OncallProposedAction | null
}

export interface OncallLlmClient {
  isConfigured(): boolean
  getPublicInfo?(): { configured: boolean; model: string | null; baseUrl: string | null }
  complete(prompt: {
    system: string
    user: string
    evidence: Record<string, unknown>
  }): Promise<OncallLlmResult>
}

export function loadLlmConfigFromDir(llmDir: string): OncallLlmConfig | null {
  const filePath = path.join(llmDir, 'oncall.json')
  if (!existsSync(filePath)) return null
  try {
    const st = lstatSync(filePath)
    if (!st.isFile() || st.isSymbolicLink()) return null
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
    const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : ''
    const apiKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : ''
    const model = typeof raw.model === 'string' ? raw.model.trim() : ''
    if (!URL.canParse(baseUrl) || !apiKey || !model) return null
    if (!baseUrl.startsWith('https://') && !baseUrl.startsWith('http://127.0.0.1') && !baseUrl.startsWith('http://localhost')) {
      return null
    }
    const timeoutMs =
      typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs)
        ? Math.min(60_000, Math.max(2000, Math.trunc(raw.timeoutMs)))
        : 20_000
    const maxTokens =
      typeof raw.maxTokens === 'number' && Number.isFinite(raw.maxTokens)
        ? Math.min(4096, Math.max(128, Math.trunc(raw.maxTokens)))
        : 800
    return { baseUrl: baseUrl.replace(/\/+$/, ''), apiKey, model, timeoutMs, maxTokens }
  } catch {
    return null
  }
}

/**
 * Zero-dependency Node 22 native fetch OpenAI-compatible Chat Completions client.
 * Never logs or returns the API key anywhere.
 */
export class FetchOncallLlmClient implements OncallLlmClient {
  private readonly llmDir: string

  private readonly retryDelayMs: number

  constructor(llmDir = process.env.SERVER_OPS_LLM_DIR ?? '/etc/server-ops-agent/llm.d', options: { retryDelayMs?: number } = {}) {
    this.retryDelayMs = options.retryDelayMs ?? 2000
    this.llmDir = llmDir
  }

  private getConfig(): OncallLlmConfig | null {
    return loadLlmConfigFromDir(this.llmDir)
  }

  isConfigured(): boolean {
    return this.getConfig() !== null
  }

  getPublicInfo(): { configured: boolean; model: string | null; baseUrl: string | null } {
    const cfg = this.getConfig()
    if (!cfg) {
      return { configured: false, model: null, baseUrl: null }
    }
    return {
      configured: true,
      model: isPublicModelName(cfg.model) && cfg.model !== cfg.apiKey ? cfg.model : null,
      baseUrl: new URL(cfg.baseUrl).origin
    }
  }

  async complete(prompt: {
    system: string
    user: string
    evidence: Record<string, unknown>
  }): Promise<OncallLlmResult> {
    const cfg = this.getConfig()
    if (!cfg) {
      throw new Error('Oncall LLM API key is not configured')
    }

    const endpoint = cfg.baseUrl.endsWith('/chat/completions')
      ? cfg.baseUrl
      : `${cfg.baseUrl}/chat/completions`

    const request = async (attempt: number): Promise<{
      choices?: Array<{ message?: { content?: string } }>
      usage?: { total_tokens?: number }
    }> => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), cfg.timeoutMs ?? 20_000)
      let retryable = true
      let failure = 'LLM network request failed'
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${cfg.apiKey}`
          },
          body: JSON.stringify({
            model: cfg.model,
            temperature: 0.1,
            max_tokens: cfg.maxTokens ?? 800,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: prompt.system },
              {
                role: 'user',
                content: `${prompt.user}\n\n结构化脱敏证据 JSON：\n${JSON.stringify(prompt.evidence).slice(0, 12_000)}`
              }
            ]
          })
        })
        if (!res.ok) {
          retryable = res.status === 429 || res.status >= 500
          failure = `LLM API returned HTTP ${res.status}`
          await res.body?.cancel()
          throw new Error(failure)
        }
        return await res.json()
      } catch (err) {
        if (err instanceof SyntaxError) throw new Error('Invalid LLM response JSON')
        // Fetch errors can embed the full endpoint. Only public diagnostics enter run receipts.
        if (attempt > 0 || !retryable) throw new Error(failure)
      } finally {
        clearTimeout(timer)
      }
      await new Promise(resolve => setTimeout(resolve, this.retryDelayMs))
      return request(attempt + 1)
    }

    const body = await request(0)
    const rawContent = body.choices?.[0]?.message?.content ?? ''
    const tokensUsed =
      typeof body.usage?.total_tokens === 'number' && Number.isFinite(body.usage.total_tokens)
        ? Math.max(0, Math.trunc(body.usage.total_tokens))
        : Math.max(1, Math.ceil(rawContent.length / 4))

    let parsed: Record<string, unknown> = {}
    try {
      parsed = JSON.parse(rawContent) as Record<string, unknown>
    } catch {
      const match = rawContent.match(/\{[\s\S]*\}/)
      if (match) {
        try {
          parsed = JSON.parse(match[0]) as Record<string, unknown>
        } catch {
          parsed = {}
        }
      }
    }

    const summary =
      typeof parsed.summary === 'string' && parsed.summary.trim()
        ? parsed.summary.trim().slice(0, 1500)
        : rawContent.trim().slice(0, 1500) || 'AI 值守分析完成'

    let proposedAction: OncallProposedAction | null = null
    if (parsed.proposedAction && typeof parsed.proposedAction === 'object' && !Array.isArray(parsed.proposedAction)) {
      const pa = parsed.proposedAction as Record<string, unknown>
      if (typeof pa.action === 'string' && typeof pa.target === 'string' && pa.action && pa.target) {
        proposedAction = {
          action: pa.action,
          target: pa.target,
          ...(pa.targetType === 'systemd' || pa.targetType === 'container'
            ? { targetType: pa.targetType }
            : {}),
          ...(pa.operation === 'restart' || pa.operation === 'reload'
            ? { operation: pa.operation }
            : {}),
          ...(typeof pa.vaultId === 'string' ? { vaultId: pa.vaultId } : {}),
          rationale:
            typeof pa.rationale === 'string' && pa.rationale.trim()
              ? pa.rationale.trim().slice(0, 500)
              : summary
        }
      }
    }

    return { tokensUsed, summary, proposedAction }
  }
}
