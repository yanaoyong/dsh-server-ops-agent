import process from 'node:process'
import { pathToFileURL } from 'node:url'
import {
  PACKAGE_NAME,
  PACKAGE_VERSION,
  PROTOCOL_VERSION,
  type RpcResponse,
  type ServiceInfo,
  validateRpcRequest
} from '../shared/protocol.js'

export function getServiceInfo(): ServiceInfo {
  return {
    service: PACKAGE_NAME,
    version: PACKAGE_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    node: process.version,
    ok: true
  }
}

export function handleRpcLine(line: string): RpcResponse {
  try {
    const req = validateRpcRequest(JSON.parse(line))
    if (req.action === 'service-info') {
      return {
        ok: true,
        protocolVersion: PROTOCOL_VERSION,
        data: getServiceInfo()
      }
    }
    return {
      ok: false,
      protocolVersion: PROTOCOL_VERSION,
      error: `Action not implemented in bootstrap stub: ${req.action}`
    }
  } catch (error) {
    return {
      ok: false,
      protocolVersion: PROTOCOL_VERSION,
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

export function main(argv: string[] = process.argv.slice(2)): number {
  if (argv.includes('--version') || argv.includes('--check')) {
    process.stdout.write(`${JSON.stringify(getServiceInfo())}\n`)
    return 0
  }
  process.stdout.write(`${JSON.stringify(getServiceInfo())}\n`)
  return 0
}

const isEntry =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href

if (isEntry) {
  process.exitCode = main()
}
