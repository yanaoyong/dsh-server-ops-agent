import fs from 'node:fs/promises'
import { dshModels, getServerRecord, workspacePath, type DshLlmContextLike } from './connections.js'

export const PRESET_ID = 'server-ops-chat' as const

export interface WorkspaceServicesLike {
  workspaceRegistry: {
    create(cwd: string, label: string): Promise<{ id: string }>
  }
  agents?: {
    get(sessionId: string):
      | {
          session: { header: { cwd?: string } }
          model?: { select(selection: { provider: string; model: string }): void }
        }
      | undefined
  }
  agentPresets?: {
    presetForSession(session: { header: { cwd?: string } }): string | undefined
  }
}

export interface PreparedWorkspaceResult {
  workspaceId: string
  cwd: string
  host: string
  serverId: string
  preset: typeof PRESET_ID
}

/**
 * Create or reuse a clean per-server DSH native workspace (`运维 · <host>`).
 * No synthetic/fake user messages are ever seeded into sessions.
 */
export async function prepareWorkspace(
  services: WorkspaceServicesLike,
  params: { serverId?: string; host?: string }
): Promise<PreparedWorkspaceResult> {
  const record = getServerRecord(params.serverId)
  const serverId = record.serverId
  const host =
    typeof params.host === 'string' && params.host.trim()
      ? params.host.trim()
      : record.host
  const cwd = workspacePath(serverId)

  await fs.mkdir(cwd, { recursive: true, mode: 0o700 })
  const ws = await services.workspaceRegistry.create(cwd, `运维 · ${host}`)

  return {
    workspaceId: ws.id,
    cwd,
    host,
    serverId,
    preset: PRESET_ID
  }
}

export async function syncWorkspaceSessionModel(
  services: WorkspaceServicesLike,
  ctx: DshLlmContextLike,
  params: { session?: string; serverId?: string }
): Promise<{ ok: true }> {
  const record = getServerRecord(params.serverId)
  const sessionId = typeof params.session === 'string' ? params.session : ''
  const agent = sessionId ? services.agents?.get(sessionId) : undefined
  if (
    !agent ||
    agent.session.header.cwd !== workspacePath(record.serverId) ||
    services.agentPresets?.presetForSession(agent.session) !== PRESET_ID
  ) {
    throw new Error('请重新打开运维会话')
  }
  const catalog = await dshModels(ctx, 'agent-models')
  if (catalog.selection) {
    agent.model?.select(catalog.selection)
  }
  return { ok: true }
}
