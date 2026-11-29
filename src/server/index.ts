import { hostUptimeSec } from './sampler.js'
import { cachePruneMode, parseAndValidateRules, rulePermitsL1 } from '../shared/rules.js'
import { readFileSync, realpathSync } from 'node:fs'
import os from 'node:os'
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
import { ServerOpsDaemon } from './daemon.js'
import { OncallServiceRunner } from './oncall/index.js'

export * from './backup/index.js'
export * from './daemon.js'
export * from './jobs.js'
export * from './ledger.js'
export * from './oncall/index.js'
export * from './profile-loader.js'
export * from './report.js'
export * from './sampler.js'

export function getServiceInfo(): ServiceInfo {
  return {
    service: PACKAGE_NAME,
    version: PACKAGE_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    node: process.version,
    ok: true,
    hostname: os.hostname(),
    platform: process.platform,
    arch: process.arch,
    uptimeSec: hostUptimeSec()
  }
}

export function handleRpcLine(line: string): RpcResponse {
  try {
    const req = validateRpcRequest(JSON.parse(line))
    if (req.action === 'service-info') {
      return {
        ok: true,
        protocolVersion: PROTOCOL_VERSION,
        ...(req.requestId ? { requestId: req.requestId } : {}),
        data: getServiceInfo()
      }
    }
    return {
      ok: false,
      protocolVersion: PROTOCOL_VERSION,
      ...(req.requestId ? { requestId: req.requestId } : {}),
      error: `Action "${req.action}" requires running daemon sockets`
    }
  } catch (error) {
    return {
      ok: false,
      protocolVersion: PROTOCOL_VERSION,
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

export async function runDaemon(): Promise<void> {
  const daemon = new ServerOpsDaemon({ autoStartSampler: true })
  await daemon.start()

  let shuttingDown = false
  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    try {
      await daemon.close()
    } finally {
      process.exit(0)
    }
  }

  process.once('SIGINT', () => {
    void shutdown()
  })
  process.once('SIGTERM', () => {
    void shutdown()
  })
}

export async function runOncall(): Promise<void> {
  const runner = new OncallServiceRunner()
  runner.start()

  const shutdown = () => {
    runner.stop()
    process.exit(0)
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

export async function runOncallTest(): Promise<number> {
  const runner = new OncallServiceRunner()
  const record = await runner.runManualSelfTest()
  process.stdout.write(`${JSON.stringify(record)}\n`)
  return record.mode === 'llm' && record.status === 'completed' ? 0 : 2
}

export function main(argv: string[] = process.argv.slice(2)): number {
  if (argv[0] === '--check-l1-job') {
    try {
      const { rulesText, job } = JSON.parse(readFileSync(0, 'utf8'))
      const rules = parseAndValidateRules(rulesText)
      const target = job.action === 'cache.prune' ? job.preset :
        job.action === 'restore.purge_expired' ? 'host' :
        job.action === 'service.control' ? job.target : job.vaultId
      if (typeof target !== 'string' || !rulePermitsL1(rules, job.action, target, job)) return 1
      if (job.action === 'cache.prune' && job.mode !== 'observe' &&
          !(job.mode === 'enforce' && cachePruneMode(rules, target) === 'enforce')) return 1
      process.stdout.write('permitted\n')
      return 0
    } catch {
      return 1
    }
  }
  if (argv.includes('--version') || argv.includes('--check')) {
    process.stdout.write(`${JSON.stringify(getServiceInfo())}\n`)
    return 0
  }
  if (argv.includes('--oncall-test')) {
    void runOncallTest()
      .then((code) => {
        process.exit(code)
      })
      .catch((error) => {
        process.stderr.write(`server-ops-oncall self-test failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
        process.exit(1)
      })
    return 0
  }
  if (argv.includes('--oncall') || process.env.SERVER_OPS_RUN_ONCALL === '1') {
    void runOncall().catch((error) => {
      process.stderr.write(`server-ops-oncall failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
      process.exit(1)
    })
    return 0
  }
  if (argv.includes('--serve') || argv.includes('--daemon') || process.env.SERVER_OPS_RUN_DAEMON === '1') {
    void runDaemon().catch((error) => {
      process.stderr.write(`server-ops-agent daemon failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
      process.exit(1)
    })
    return 0
  }
  process.stdout.write(`${JSON.stringify(getServiceInfo())}\n`)
  return 0
}

const isEntry = (() => {
  if (typeof process.argv[1] !== 'string') return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href
  }
})()

if (isEntry) {
  process.exitCode = main()
}
