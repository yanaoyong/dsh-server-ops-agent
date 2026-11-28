export const PROTOCOL_VERSION = 1 as const
export const PACKAGE_NAME = 'dsh-server-ops-agent' as const
export const PACKAGE_VERSION = '0.4.0-beta.1' as const
export const MAX_REQUEST_BYTES = 1024 * 1024

export const READ_VERBS = [
  'service-info',
  'overview',
  'event',
  'agent-observations',
  'agent-record',
  'backup-status',
  'backup-points',
  'backup-browse'
] as const

export const ADMIN_VERBS = [
  'backup-capture',
  'backup-retry',
  'backup-restore',
  'job-status'
] as const

export type ReadVerb = (typeof READ_VERBS)[number]
export type AdminVerb = (typeof ADMIN_VERBS)[number]
export type RpcVerb = ReadVerb | AdminVerb

const readVerbSet: ReadonlySet<string> = new Set(READ_VERBS)
const adminVerbSet: ReadonlySet<string> = new Set(ADMIN_VERBS)

export interface RpcRequest {
  protocolVersion?: number
  action: RpcVerb
  data?: Record<string, unknown>
}

export interface RpcResponse<T = unknown> {
  ok: boolean
  protocolVersion: typeof PROTOCOL_VERSION
  data?: T
  error?: string
}

export interface ServiceInfo {
  service: typeof PACKAGE_NAME
  version: string
  protocolVersion: typeof PROTOCOL_VERSION
  node: string
  ok: true
}

export function isReadVerb(action: string): action is ReadVerb {
  return readVerbSet.has(action)
}

export function isAdminVerb(action: string): action is AdminVerb {
  return adminVerbSet.has(action)
}

export function isRpcVerb(action: string): action is RpcVerb {
  return isReadVerb(action) || isAdminVerb(action)
}

export function validateRpcRequest(input: unknown): RpcRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('RPC request must be a JSON object')
  }
  const record = input as Record<string, unknown>
  if (typeof record.action !== 'string' || !isRpcVerb(record.action)) {
    throw new Error(`Unsupported RPC action: ${String(record.action)}`)
  }
  if (
    record.protocolVersion !== undefined &&
    record.protocolVersion !== PROTOCOL_VERSION
  ) {
    throw new Error(`Unsupported protocolVersion: ${String(record.protocolVersion)}`)
  }
  if (
    record.data !== undefined &&
    (typeof record.data !== 'object' || record.data === null || Array.isArray(record.data))
  ) {
    throw new Error('RPC data payload must be a plain object')
  }
  return {
    protocolVersion: PROTOCOL_VERSION,
    action: record.action,
    data: (record.data as Record<string, unknown> | undefined) ?? {}
  }
}
