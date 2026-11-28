import { PROTOCOL_VERSION } from '../shared/protocol.js'

export interface WorkspaceToolContext {
  tools?: {
    guard?: (fn: (exec: { name: string }) => string | undefined) => void
    register?: (tool: {
      name: string
      description: string
      parameters: Record<string, unknown>
      output?: Record<string, unknown>
      execute: (args: { recordId?: string }, exec: unknown) => Promise<unknown>
    }) => void
  }
  systemPrompt?: {
    section?: (config: { name: string; order: number; text: string }) => void
  }
}

export const name = 'server-ops-readonly'
export const inject = ['tools', 'systemPrompt'] as const

export function apply(ctx: WorkspaceToolContext): void {
  ctx.systemPrompt?.section?.({
    name: 'server-ops-conversation',
    order: 100,
    text: '你是服务器运维只读 Agent。优先调用结构化工具读取主机观测与备份状态，不猜测原因。'
  })

  ctx.tools?.register?.({
    name: 'read_host_observations',
    description: '读取当前运维工作区主机的观测摘要或指定 recordId 的事件证据。',
    parameters: {
      type: 'object',
      properties: {
        recordId: {
          type: 'string',
          description: '可选的事件或调查记录编号。'
        }
      },
      additionalProperties: false
    },
    async execute({ recordId }) {
      return {
        ok: true,
        protocolVersion: PROTOCOL_VERSION,
        recordId: recordId ?? null,
        status: 'bootstrap-stub'
      }
    }
  })
}
