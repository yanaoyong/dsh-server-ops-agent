import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClientChannel, ConnectConfig } from 'ssh2'
import { fixtureHealthy } from '../../src/shared/fixtures.js'
import { PROTOCOL_VERSION, type ServiceInfo } from '../../src/shared/protocol.js'
import {
  connectionAction,
  loadConnections,
  registerDeployedServer,
  type ConnectionStoreState,
  type StorageBackendLike
} from '../../src/plugin/connections.js'
import {
  buildManualInstallInstructions,
  deployInstall,
  deployProbe,
  deployStatus,
  LINUX_RELEASE_ASSET_NAME
} from '../../src/plugin/deployment.js'
import {
  createApiHandler,
  type ApiRequestLike,
  type ApiResponseLike
} from '../../src/plugin/index.js'
import type { PluginRuntimeBridge } from '../../src/plugin/runtime-bridge.js'
import {
  computeHostKeyFingerprint,
  SshConnection,
  type SshClientLike
} from '../../src/plugin/ssh-client.js'

const TEST_HOST_KEY = Buffer.concat([
  Buffer.from([0, 0, 0, 11]),
  Buffer.from('ssh-ed25519', 'ascii'),
  Buffer.from('deploy-mock-host-key-0123456789abcdef', 'ascii')
])
const TEST_FINGERPRINT = computeHostKeyFingerprint(TEST_HOST_KEY)

class FakeChannel extends EventEmitter {
  stderr = new EventEmitter()
  private readonly onEnd: (input: Buffer) => void

  constructor(onEnd: (input: Buffer) => void) {
    super()
    this.onEnd = onEnd
  }

  end(input: string | Buffer): void {
    const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input
    queueMicrotask(() => this.onEnd(buf))
  }

  destroy(): void {
    this.emit('close', null)
  }
}

class ScriptedSshClient extends EventEmitter implements SshClientLike {
  destroyed = false
  execCommands: Array<{ command: string; input: Buffer }> = []
  private readonly handler: (
    command: string,
    input: Buffer
  ) => { code: number; stdout: string }

  constructor(handler: (command: string, input: Buffer) => { code: number; stdout: string }) {
    super()
    this.handler = handler
  }

  connect(config: ConnectConfig): void {
    queueMicrotask(() => {
      const verifier = config.hostVerifier as ((key: Buffer) => boolean) | undefined
      if (verifier && !verifier(TEST_HOST_KEY)) {
        this.emit('close')
        return
      }
      this.emit('ready')
    })
  }

  exec(
    command: string,
    callback: (err: Error | undefined, channel: ClientChannel) => void
  ): void {
    const channel = new FakeChannel((input) => {
      this.execCommands.push({ command, input })
      const res = this.handler(command, input)
      if (res.stdout) channel.emit('data', Buffer.from(res.stdout, 'utf8'))
      channel.emit('close', res.code)
    })
    callback(undefined, channel as unknown as ClientChannel)
  }

  end(): void {
    this.emit('close')
  }

  destroy(): void {
    this.destroyed = true
    this.emit('close')
  }
}

function createMockRequest(options: {
  method?: string
  remoteAddress?: string
  headers?: Record<string, string>
  body?: string
}): ApiRequestLike {
  const body = options.body ?? '{}'
  return {
    method: options.method ?? 'POST',
    headers: {
      host: '127.0.0.1:41234',
      origin: 'http://127.0.0.1:41234',
      'content-type': 'application/json',
      'x-server-ops': '1',
      ...options.headers
    },
    socket: {
      remoteAddress: options.remoteAddress ?? '127.0.0.1',
      encrypted: false
    },
    async *[Symbol.asyncIterator]() {
      yield body
    }
  }
}

function createMockResponse(): ApiResponseLike & { status: number; json: unknown } {
  const res = {
    headersSent: false,
    status: 0,
    json: null as unknown,
    writeHead(status: number) {
      res.status = status
      res.headersSent = true
      return res
    },
    end(body?: string) {
      res.json = body ? JSON.parse(body) : null
    }
  }
  return res
}

function createMockKvBackend(): StorageBackendLike {
  let state: ConnectionStoreState | undefined
  return {
    kv: {
      async open<T = ConnectionStoreState>() {
        return {
          async loadAll() {
            return { global: state as T | undefined }
          },
          async setGlobal(next: T) {
            state = structuredClone(next) as unknown as ConnectionStoreState
          },
          async close() {}
        }
      }
    }
  }
}

describe('Deployment engine (probe, install + reconnect, status)', () => {
  it('probes OS/arch/systemd/Node/Docker/Caddy/mounts/restic and flags missing Node 22', async () => {
    const probeOutput = [
      'KERNEL=Linux',
      'OS_ID=ubuntu',
      'OS_VER=22.04',
      'ARCH=x86_64',
      'SYSTEMD=1',
      'SUDO=1',
      'SYS_NODE=v12.22.9',
      'BUNDLED_NODE=',
      'PY3=3.10.12',
      'NC_UNIX=1',
      'DOCKER=1',
      'CADDY=1',
      'RESTIC=0.12.1',
      'SVC_ACTIVE=0',
      'SVC_VER=',
      'ROOT_AVAIL=15032385536',
      'MOUNTS=/,/data'
    ].join('\n')

    const result = await deployProbe(
      {
        host: '198.51.100.30',
        port: 22,
        user: 'opsadmin',
        fingerprint: TEST_FINGERPRINT
      },
      {
        connectionOptions: {
          authResolver: async () => [{ type: 'publickey', username: 'opsadmin', key: 'fake' }],
          clientFactory: () =>
            new ScriptedSshClient(() => ({ code: 0, stdout: probeOutput }))
        }
      }
    )

    expect(result.osId).toBe('ubuntu')
    expect(result.arch).toBe('x64')
    expect(result.hasSystemd).toBe(true)
    expect(result.sudoNonInteractive).toBe(true)
    expect(result.systemNodeVersion).toBe('v12.22.9')
    expect(result.readyToInstall).toBe(true)
    expect(result.warnings.some((w) => w.includes('Node 22 LTS'))).toBe(true)
    expect(result.detected).toEqual({
      docker: true,
      caddy: true,
      mounts: ['/', '/data']
    })
  })

  it('streams verified archive, grants read+admin groups, disconnects & reconnects SSH to verify service-info', async () => {
    const fakeArchive = Buffer.from('fake-tar-gz-payload-bytes', 'utf8')
    const fakeDigest = createHash('sha256').update(fakeArchive).digest('hex')
    const createdClients: ScriptedSshClient[] = []
    let registeredServerId: string | null = null

    const serviceInfo: ServiceInfo = {
      ...fixtureHealthy.serviceInfo,
      serverId: 'srv-fresh-01',
      hostname: 'fresh-host-01'
    }

    const outcome = await deployInstall(
      {
        host: '198.51.100.31',
        port: 22,
        user: 'opsadmin',
        fingerprint: TEST_FINGERPRINT
      },
      { grantAdmin: true, bootstrapNode22: true },
      {
        releaseLoader: async () => ({
          info: {
            version: serviceInfo.version,
            digest: fakeDigest,
            bytes: fakeArchive.length,
            archivePath: '/virtual/linux-release.tgz'
          },
          archive: fakeArchive
        }),
        connectionFactory: (cfg) =>
          new SshConnection(cfg, {
            authResolver: async () => [{ type: 'publickey', username: cfg.user, key: 'fake' }],
            clientFactory: () => {
              const idx = createdClients.length
              const client = new ScriptedSshClient((cmd, input) => {
                if (idx === 0) {
                  // First connection executes install script with uploaded tarball bytes
                  expect(cmd).toContain(fakeDigest)
                  expect(cmd).toContain('server-ops-admin')
                  expect(input.equals(fakeArchive)).toBe(true)
                  return { code: 0, stdout: '' }
                }
                // Second connection verifies service-info & overview after reconnect!
                const req = JSON.parse(input.toString('utf8')) as { action: string }
                if (req.action === 'service-info') {
                  return {
                    code: 0,
                    stdout:
                      JSON.stringify({
                        ok: true,
                        protocolVersion: PROTOCOL_VERSION,
                        data: serviceInfo
                      }) + '\n'
                  }
                }
                return {
                  code: 0,
                  stdout:
                    JSON.stringify({
                      ok: true,
                      protocolVersion: PROTOCOL_VERSION,
                      data: {
                        ...fixtureHealthy.overview,
                        serverId: 'srv-fresh-01',
                        hostname: 'fresh-host-01'
                      }
                    }) + '\n'
                }
              })
              createdClients.push(client)
              return client
            }
          }),
        onInstalled: async ({ serviceInfo: info }) => {
          registeredServerId = info.serverId ?? null
        }
      }
    )

    // Must have used 2 distinct SSH connections: first closed after install, second verified service-info
    expect(createdClients).toHaveLength(2)
    expect(createdClients[0].destroyed).toBe(true)
    expect(outcome.ok).toBe(true)
    expect(outcome.reconnected).toBe(true)
    expect(outcome.serverId).toBe('srv-fresh-01')
    expect(outcome.grantedGroups).toEqual(['server-ops-read', 'server-ops-admin'])
    expect(outcome.overview?.serverId).toBe('srv-fresh-01')
    expect(registeredServerId).toBe('srv-fresh-01')
  })

  it('reports daemon/socket/job-runner readiness via deployStatus', async () => {
    const status = await deployStatus(
      {
        host: '198.51.100.32',
        port: 22,
        user: 'opsadmin',
        fingerprint: TEST_FINGERPRINT
      },
      {
        connectionOptions: {
          authResolver: async () => [{ type: 'publickey', username: 'opsadmin', key: 'fake' }],
          clientFactory: () =>
            new ScriptedSshClient((cmd) => {
              if (cmd === '/usr/local/bin/dsh-server-ops') {
                return {
                  code: 0,
                  stdout:
                    JSON.stringify({
                      ok: true,
                      protocolVersion: PROTOCOL_VERSION,
                      data: fixtureHealthy.serviceInfo
                    }) + '\n'
                }
              }
              return {
                code: 0,
                stdout: 'INSTALLED=1\nACTIVE=1\nREAD_SOCK=1\nADMIN_SOCK=1\nRUNNER=1\n'
              }
            })
        }
      }
    )

    expect(status).toMatchObject({
      installed: true,
      active: true,
      readSocketReady: true,
      adminSocketReady: true,
      jobRunnerReady: true,
      serverId: fixtureHealthy.serviceInfo.serverId
    })
  })

  it('P2-1: buildManualInstallInstructions references exact pack:linux / Release asset filename', async () => {
    const shaLine = (await fs.readFile(path.resolve('generated/linux-release.sha256'), 'utf8')).trim()
    const packedAssetName = shaLine.split(/\s+/).pop()
    expect(packedAssetName).toBe(LINUX_RELEASE_ASSET_NAME)
    expect(packedAssetName).toBe('linux-release.tgz')

    const manual = await buildManualInstallInstructions({ user: 'opsadmin' })
    expect(manual.instructions).toContain(` ${packedAssetName}`)
    expect(manual.instructions).toContain(`tar -xzf ${packedAssetName}`)
    expect(manual.instructions).not.toContain('server-ops-agent-linux-')
  })
})

describe('Web API auth guard, routing, and clean native workspace', () => {
  let dispose: (() => Promise<void>) | undefined
  let tempDshHome: string
  const origDshHome = process.env.DSH_HOME

  beforeEach(async () => {
    tempDshHome = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-plugin-test-'))
    process.env.DSH_HOME = tempDshHome
    dispose = await loadConnections(createMockKvBackend())
    await registerDeployedServer({
      config: {
        host: '198.51.100.40',
        port: 22,
        user: 'opsuser',
        fingerprint: TEST_FINGERPRINT,
        keyPath: ''
      },
      serviceInfo: {
        ...fixtureHealthy.serviceInfo,
        serverId: 'srv-api-01',
        hostname: 'api-node-01'
      },
      overview: {
        ...fixtureHealthy.overview,
        serverId: 'srv-api-01',
        hostname: 'api-node-01'
      }
    })
  })

  afterEach(async () => {
    if (dispose) {
      await dispose()
      dispose = undefined
    }
    if (origDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = origDshHome
    await fs.rm(tempDshHome, { recursive: true, force: true })
  })

  it('rejects non-local, non-browserPeer, cross-site, wrong-origin, and unknown-action requests', async () => {
    const browserPeer = Symbol('browser')
    const handler = createApiHandler({
      connection: {
        browserPeer,
        admit: (req) =>
          req.headers['x-test-peer'] === 'other'
            ? { peer: Symbol('other') }
            : { peer: browserPeer }
      }
    })

    // Non-local IP -> 403
    const r1 = createMockResponse()
    await handler(createMockRequest({ remoteAddress: '203.0.113.5' }), r1)
    expect(r1.status).toBe(403)

    // Wrong peer -> 403
    const r2 = createMockResponse()
    await handler(createMockRequest({ headers: { 'x-test-peer': 'other' } }), r2)
    expect(r2.status).toBe(403)

    // Cross-site -> 403
    const r3 = createMockResponse()
    await handler(createMockRequest({ headers: { 'sec-fetch-site': 'cross-site' } }), r3)
    expect(r3.status).toBe(403)

    // Mismatched Origin -> 403
    const r4 = createMockResponse()
    await handler(createMockRequest({ headers: { origin: 'https://evil.example' } }), r4)
    expect(r4.status).toBe(403)

    // Unknown action -> 404
    const r5 = createMockResponse()
    await handler(
      createMockRequest({ body: JSON.stringify({ action: 'exec-shell', data: {} }) }),
      r5
    )
    expect(r5.status).toBe(404)
  })

  it('routes overview-cached, READ_VERBS/ADMIN_VERBS, deploy-*, and clean agent-workspace (zero fake user messages)', async () => {
    const browserPeer = Symbol('browser')
    const daemonSpy = vi.fn(async (action: string, data?: Record<string, unknown>, serverId?: string) => ({
      forwarded: action,
      data,
      serverId
    }))
    const deployProbeSpy = vi.fn(async () => ({ host: '198.51.100.55', readyToInstall: true }))
    const createWorkspaceSpy = vi.fn(async (cwd: string, label: string) => ({
      id: 'ws-clean-01',
      cwd,
      label
    }))
    const createAgentSpy = vi.fn()

    const mockBridge = {
      daemon: daemonSpy,
      deployProbe: deployProbeSpy,
      deployInstall: vi.fn(),
      deployStatus: vi.fn(),
      getServerConfig: vi.fn(),
      probeHostFingerprint: vi.fn(),
      workspaceTarget: vi.fn()
    } as unknown as PluginRuntimeBridge

    const handler = createApiHandler({
      connection: { browserPeer, admit: () => ({ peer: browserPeer }) },
      getWorkspaceServices: () => ({
        workspaceRegistry: { create: createWorkspaceSpy },
        agents: { get: createAgentSpy }
      }),
      bridge: mockBridge
    })

    // overview-cached
    const resCached = createMockResponse()
    await handler(
      createMockRequest({
        body: JSON.stringify({ action: 'overview-cached', serverId: 'srv-api-01', data: {} })
      }),
      resCached
    )
    expect(resCached.status).toBe(200)
    expect(resCached.json).toMatchObject({ cached: true, serverId: 'srv-api-01' })

    // READ_VERB & ADMIN_VERB forwarding
    const resRead = createMockResponse()
    await handler(
      createMockRequest({
        body: JSON.stringify({ action: 'vault.status', serverId: 'srv-api-01', data: {} })
      }),
      resRead
    )
    expect(resRead.status).toBe(200)
    expect(daemonSpy).toHaveBeenCalledWith('vault.status', {}, 'srv-api-01')

    const resAdmin = createMockResponse()
    await handler(
      createMockRequest({
        body: JSON.stringify({
          action: 'snapshot.now',
          serverId: 'srv-api-01',
          data: { vaultId: 'local-restic' }
        })
      }),
      resAdmin
    )
    expect(resAdmin.status).toBe(200)
    expect(daemonSpy).toHaveBeenCalledWith(
      'snapshot.now',
      { vaultId: 'local-restic' },
      'srv-api-01'
    )

    // deploy-probe
    const resProbe = createMockResponse()
    await handler(
      createMockRequest({
        body: JSON.stringify({
          action: 'deploy-probe',
          data: { host: '198.51.100.55', user: 'root', fingerprint: TEST_FINGERPRINT }
        })
      }),
      resProbe
    )
    expect(resProbe.status).toBe(200)
    expect(deployProbeSpy).toHaveBeenCalledTimes(1)

    // agent-workspace creates clean workspace directory without seeding any fake user messages
    const resWs = createMockResponse()
    await handler(
      createMockRequest({
        body: JSON.stringify({ action: 'agent-workspace', serverId: 'srv-api-01', data: {} })
      }),
      resWs
    )
    expect(resWs.status).toBe(200)
    expect(resWs.json).toMatchObject({
      workspaceId: 'ws-clean-01',
      host: 'api-node-01',
      serverId: 'srv-api-01',
      preset: 'server-ops-chat'
    })
    expect(createWorkspaceSpy).toHaveBeenCalledWith(
      expect.stringContaining(path.join('workspaces', 'server-ops', 'srv-api-01')),
      '运维 · api-node-01'
    )
    expect(createAgentSpy).not.toHaveBeenCalled()

    // Ensure connection-status works through Web API too
    const statusRes = await connectionAction('connection-status')
    expect(statusRes).toMatchObject({ active: 'srv-api-01' })
  })
})
