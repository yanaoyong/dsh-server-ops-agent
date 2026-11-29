import { EventEmitter } from 'node:events'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClientChannel, ConnectConfig } from 'ssh2'
import { fixtureHealthy } from '../../src/shared/fixtures.js'
import { PROTOCOL_VERSION, SSH_IDLE_MS, type ServiceInfo } from '../../src/shared/protocol.js'
import {
  connectionAction,
  daemon,
  getCachedOverview,
  loadConnections,
  reconnect,
  workspacePath,
  workspaceTarget,
  type ConnectionStoreState,
  type StorageBackendLike
} from '../../src/plugin/connections.js'
import {
  computeHostKeyFingerprint,
  probeHostFingerprint,
  ServiceUnavailableError,
  SSH_BRIDGE_COMMAND,
  SSH_IDLE_TIMEOUT_MS,
  SSH_KEEPALIVE_INTERVAL_MS,
  SshConnection,
  type SshClientLike
} from '../../src/plugin/ssh-client.js'

const TEST_HOST_KEY = Buffer.concat([
  Buffer.from([0, 0, 0, 11]),
  Buffer.from('ssh-ed25519', 'ascii'),
  Buffer.from('mock-public-key-material-0123456789abcdef', 'ascii')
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

type ExecHandler = (
  command: string,
  input: Buffer
) => { code: number; stdout: string; stderr?: string }

class FakeSshClient extends EventEmitter implements SshClientLike {
  connectConfigs: ConnectConfig[] = []
  execCalls: Array<{ command: string; input: string }> = []
  ended = false
  destroyed = false
  private readonly hostKey: Buffer
  private readonly onExec: ExecHandler

  constructor(hostKey: Buffer, onExec: ExecHandler) {
    super()
    this.hostKey = hostKey
    this.onExec = onExec
  }

  connect(config: ConnectConfig): void {
    this.connectConfigs.push(config)
    queueMicrotask(() => {
      const verifier = config.hostVerifier as ((key: Buffer) => boolean) | undefined
      if (verifier && !verifier(this.hostKey)) {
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
      this.execCalls.push({ command, input: input.toString('utf8') })
      const res = this.onExec(command, input)
      if (res.stderr) channel.stderr.emit('data', Buffer.from(res.stderr, 'utf8'))
      if (res.stdout) channel.emit('data', Buffer.from(res.stdout, 'utf8'))
      channel.emit('close', res.code)
    })
    callback(undefined, channel as unknown as ClientChannel)
  }

  end(): void {
    this.ended = true
    this.emit('close')
  }

  destroy(): void {
    this.destroyed = true
    this.emit('close')
  }
}

function createMockKvBackend(initial?: Partial<ConnectionStoreState>): {
  backend: StorageBackendLike
  saved: ConnectionStoreState[]
} {
  let current = initial as ConnectionStoreState | undefined
  const saved: ConnectionStoreState[] = []
  const backend: StorageBackendLike = {
    kv: {
      async open<T = ConnectionStoreState>() {
        return {
          async loadAll() {
            return { global: current as T | undefined }
          },
          async setGlobal(value: T) {
            current = structuredClone(value) as unknown as ConnectionStoreState
            saved.push(structuredClone(value) as unknown as ConnectionStoreState)
          },
          async close() {}
        }
      }
    }
  }
  return { backend, saved }
}

function makeServiceInfo(serverId: string, hostname: string): ServiceInfo {
  return {
    ...fixtureHealthy.serviceInfo,
    serverId,
    hostname
  }
}

describe('SSH transport & pinning', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('reuses a single SSH connection with 5min idle timeout and 15s keepalive', async () => {
    vi.useFakeTimers()
    const createdClients: FakeSshClient[] = []
    const conn = new SshConnection(
      {
        host: '198.51.100.10',
        port: 22,
        user: 'opsuser',
        fingerprint: TEST_FINGERPRINT,
        keyPath: ''
      },
      {
        authResolver: async () => [{ type: 'publickey', username: 'opsuser', key: 'fake' }],
        clientFactory: () => {
          const client = new FakeSshClient(TEST_HOST_KEY, (_cmd, input) => {
            const req = JSON.parse(input.toString('utf8')) as { action: string }
            return {
              code: 0,
              stdout:
                JSON.stringify({
                  ok: true,
                  protocolVersion: PROTOCOL_VERSION,
                  data: { echo: req.action }
                }) + '\n'
            }
          })
          createdClients.push(client)
          return client
        }
      }
    )

    expect(SSH_IDLE_TIMEOUT_MS).toBe(SSH_IDLE_MS)
    expect(SSH_IDLE_TIMEOUT_MS).toBe(5 * 60 * 1000)

    const r1 = await conn.request<{ echo: string }>('service-info')
    const r2 = await conn.request<{ echo: string }>('overview')
    expect(r1).toEqual({ echo: 'service-info' })
    expect(r2).toEqual({ echo: 'overview' })
    expect(createdClients).toHaveLength(1)
    expect(createdClients[0].execCalls).toHaveLength(2)
    expect(createdClients[0].execCalls[0].command).toBe(SSH_BRIDGE_COMMAND)
    expect(createdClients[0].connectConfigs[0].keepaliveInterval).toBe(SSH_KEEPALIVE_INTERVAL_MS)
    expect(createdClients[0].connectConfigs[0].keepaliveInterval).toBe(15_000)

    // Still connected at 4m59s
    await vi.advanceTimersByTimeAsync(SSH_IDLE_MS - 1000)
    expect(createdClients[0].ended).toBe(false)

    // Disconnected after full 5m idle
    await vi.advanceTimersByTimeAsync(1500)
    expect(createdClients[0].ended).toBe(true)

    // Next request opens a new SSH client cleanly
    const r3 = await conn.request<{ echo: string }>('vault.status')
    expect(r3).toEqual({ echo: 'vault.status' })
    expect(createdClients).toHaveLength(2)

    conn.close()
  })

  it('rejects mismatched host key fingerprint and supports probeHostFingerprint', async () => {
    const probed = await probeHostFingerprint('198.51.100.11', 2222, {
      clientFactory: () => new FakeSshClient(TEST_HOST_KEY, () => ({ code: 0, stdout: '' }))
    })
    expect(probed).toEqual({
      host: '198.51.100.11',
      port: 2222,
      fingerprint: TEST_FINGERPRINT,
      keyType: 'ssh-ed25519'
    })

    const badConn = new SshConnection(
      {
        host: '198.51.100.11',
        port: 22,
        user: 'opsuser',
        fingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        keyPath: ''
      },
      {
        authResolver: async () => [{ type: 'publickey', username: 'opsuser', key: 'fake' }],
        clientFactory: () => new FakeSshClient(TEST_HOST_KEY, () => ({ code: 0, stdout: '' }))
      }
    )

    await expect(badConn.request('service-info')).rejects.toThrow('服务器 SSH 主机指纹不匹配')
    badConn.close()
  })

  it('maps exit code 127 and permission errors to ServiceUnavailableError', async () => {
    const missingConn = new SshConnection(
      {
        host: '198.51.100.12',
        port: 22,
        user: 'opsuser',
        fingerprint: TEST_FINGERPRINT,
        keyPath: ''
      },
      {
        authResolver: async () => [{ type: 'publickey', username: 'opsuser', key: 'fake' }],
        clientFactory: () => new FakeSshClient(TEST_HOST_KEY, () => ({ code: 127, stdout: '' }))
      }
    )
    await expect(missingConn.request('service-info')).rejects.toBeInstanceOf(ServiceUnavailableError)
    missingConn.close()

    const permConn = new SshConnection(
      {
        host: '198.51.100.12',
        port: 22,
        user: 'opsuser',
        fingerprint: TEST_FINGERPRINT,
        keyPath: ''
      },
      {
        authResolver: async () => [{ type: 'publickey', username: 'opsuser', key: 'fake' }],
        clientFactory: () =>
          new FakeSshClient(TEST_HOST_KEY, () => ({
            code: 0,
            stdout: JSON.stringify({
              ok: false,
              protocolVersion: PROTOCOL_VERSION,
              error: '当前 SSH 用户没有运维服务读取权限',
              errorCode: 'PERMISSION_DENIED'
            })
          }))
      }
    )
    try {
      await permConn.request('service-info')
      expect.unreachable('should throw')
    } catch (err) {
      expect(err).toBeInstanceOf(ServiceUnavailableError)
      expect((err as ServiceUnavailableError).grantOnly).toBe(true)
    } finally {
      permConn.close()
    }
  })
})

describe('connections KV store, overview cache, and reconnect', () => {
  let dispose: (() => Promise<void>) | undefined
  let sshClientCount = 0
  let sshExecCount = 0
  const fakeClients: FakeSshClient[] = []

  beforeEach(async () => {
    sshClientCount = 0
    sshExecCount = 0
    fakeClients.length = 0
    const { backend } = createMockKvBackend()
    dispose = await loadConnections(backend, {
      fingerprintProber: async (host, port = 22) => ({
        host,
        port,
        fingerprint: TEST_FINGERPRINT,
        keyType: 'ssh-ed25519'
      }),
      connectionFactory: (config) =>
        new SshConnection(config, {
          authResolver: async () => [{ type: 'publickey', username: config.user, key: 'fake' }],
          clientFactory: () => {
            sshClientCount += 1
            const serverId = config.host === '198.51.100.20' ? 'srv-alpha-01' : 'srv-beta-02'
            const hostname = config.host === '198.51.100.20' ? 'node-alpha' : 'node-beta'
            const client = new FakeSshClient(TEST_HOST_KEY, (_cmd, input) => {
              sshExecCount += 1
              const req = JSON.parse(input.toString('utf8')) as { action: string }
              if (req.action === 'service-info') {
                return {
                  code: 0,
                  stdout:
                    JSON.stringify({
                      ok: true,
                      protocolVersion: PROTOCOL_VERSION,
                      data: makeServiceInfo(serverId, hostname)
                    }) + '\n'
                }
              }
              if (req.action === 'overview') {
                return {
                  code: 0,
                  stdout:
                    JSON.stringify({
                      ok: true,
                      protocolVersion: PROTOCOL_VERSION,
                      data: {
                        ...fixtureHealthy.overview,
                        serverId,
                        hostname
                      }
                    }) + '\n'
                }
              }
              return {
                code: 0,
                stdout:
                  JSON.stringify({
                    ok: true,
                    protocolVersion: PROTOCOL_VERSION,
                    data: { ok: true }
                  }) + '\n'
              }
            })
            fakeClients.push(client)
            return client
          }
        })
    })
  })

  afterEach(async () => {
    if (dispose) {
      await dispose()
      dispose = undefined
    }
  })

  it('adds, selects, caches overview in KV (<1ms without SSH), reconnects, and removes servers', async () => {
    const fp = await connectionAction('connection-fingerprint', {
      host: '198.51.100.20',
      port: 22
    })
    expect(fp).toMatchObject({ fingerprint: TEST_FINGERPRINT })

    await connectionAction('connection-add', {
      host: '198.51.100.20',
      port: 22,
      user: 'opsuser',
      fingerprint: TEST_FINGERPRINT
    })
    await connectionAction('connection-add', {
      host: '198.51.100.21',
      port: 22,
      user: 'opsuser',
      fingerprint: TEST_FINGERPRINT
    })

    const status1 = (await connectionAction('connection-status')) as {
      active: string
      servers: Array<{ serverId: string; host: string; hasCachedOverview: boolean }>
    }
    expect(status1.active).toBe('srv-beta-02')
    expect(status1.servers.map((s) => s.serverId)).toEqual(['srv-alpha-01', 'srv-beta-02'])

    // Select alpha and verify workspaceTarget dynamically maps cwd -> { host, serverId }
    await connectionAction('connection-select', { serverId: 'srv-alpha-01' })
    const cwdAlpha = workspacePath('srv-alpha-01')
    expect(workspaceTarget(cwdAlpha)).toMatchObject({
      serverId: 'srv-alpha-01',
      host: 'node-alpha'
    })
    expect(workspaceTarget(path.join(os.tmpdir(), 'random-dir'))).toBeNull()

    // Before live overview, cached overview is absent
    expect(getCachedOverview('srv-alpha-01').cached).toBe(false)

    // Fetch live overview -> populates KV cachedOverview
    const liveOverview = await daemon('overview', {}, 'srv-alpha-01')
    expect(liveOverview).toMatchObject({ serverId: 'srv-alpha-01', offlineCache: false })

    // Serve cached overview with ZERO SSH traffic
    const execCountBeforeCache = sshExecCount
    const cached = getCachedOverview('srv-alpha-01')
    expect(sshExecCount).toBe(execCountBeforeCache)
    expect(cached.cached).toBe(true)
    expect(cached.overview?.offlineCache).toBe(true)
    expect(cached.overview?.stale).toBe(true)
    expect(cached.overview?.serverId).toBe('srv-alpha-01')

    // Forced reconnect closes old client and creates a brand-new SSH transport
    const clientsBeforeReconnect = sshClientCount
    const reconnected = await reconnect('srv-alpha-01')
    expect(reconnected.ok).toBe(true)
    expect(sshClientCount).toBe(clientsBeforeReconnect + 1)
    expect(fakeClients[0].destroyed).toBe(true)

    // Remove alpha -> cleans server & cache, switches active to beta
    const afterRemove = (await connectionAction('connection-remove', {
      serverId: 'srv-alpha-01'
    })) as { active: string; servers: Array<{ serverId: string }> }
    expect(afterRemove.active).toBe('srv-beta-02')
    expect(afterRemove.servers.map((s) => s.serverId)).toEqual(['srv-beta-02'])
    expect(getCachedOverview('srv-alpha-01').cached).toBe(false)
  })

  it('bounds concurrent SSH exec channels under OpenSSH MaxSessions when >10 requests run concurrently', async () => {
    let inFlight = 0
    let peakInFlight = 0

    const conn = new SshConnection(
      {
        host: '198.51.100.30',
        port: 22,
        user: 'opsuser',
        fingerprint: TEST_FINGERPRINT,
        keyPath: ''
      },
      {
        maxConcurrentExecs: 4,
        authResolver: async () => [{ type: 'publickey', username: 'opsuser', key: 'fake' }],
        clientFactory: () => {
          const base = new FakeSshClient(TEST_HOST_KEY, (_cmd, _input) => ({
            code: 0,
            stdout:
              JSON.stringify({
                ok: true,
                protocolVersion: PROTOCOL_VERSION,
                data: makeServiceInfo('srv-conc-01', 'node-conc')
              }) + '\n'
          }))
          const origExec = base.exec.bind(base)
          base.exec = (command, cb) => {
            inFlight += 1
            peakInFlight = Math.max(peakInFlight, inFlight)
            setTimeout(() => {
              origExec(command, (err, channel) => {
                channel.once('close', () => {
                  inFlight -= 1
                })
                cb(err, channel)
              })
            }, 5)
          }
          return base
        }
      }
    )

    try {
      const replies = await Promise.all(
        Array.from({ length: 16 }, () => conn.request('service-info', {}))
      )
      expect(replies).toHaveLength(16)
      expect(peakInFlight).toBeLessThanOrEqual(4)
      expect(inFlight).toBe(0)
    } finally {
      conn.close()
    }
  })
})
