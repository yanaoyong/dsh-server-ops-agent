import { PACKAGE_VERSION, PROTOCOL_VERSION } from '../shared/protocol.js'
import { createSshClient, SSH_IDLE_TIMEOUT_MS } from './ssh.js'

export interface PluginContext {
  inject?: (services: string[], callback: (app: unknown) => void) => void
}

export const name = 'server-operations'
export const version = PACKAGE_VERSION
export const protocolVersion = PROTOCOL_VERSION

export { createSshClient, SSH_IDLE_TIMEOUT_MS }

export function apply(ctx: PluginContext): void {
  if (!ctx || typeof ctx.inject !== 'function') return
  ctx.inject(['webServer', 'connection'], () => {
    // P1/P2 will wire full SSH RPC routing, KV cache, and workspace sync here.
  })
}
