import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import net, { isIP } from 'node:net'
import { homedir, networkInterfaces } from 'node:os'
import path from 'node:path'
import { Client, type ClientChannel, type ConnectConfig } from 'ssh2'
import {
  isRpcVerb,
  MAX_REQUEST_BYTES,
  MAX_RESPONSE_BYTES,
  PROTOCOL_VERSION,
  SSH_IDLE_MS,
  type RpcVerb
} from '../shared/protocol.js'
import type {
  DeployConnectionInput,
  HostFingerprintResult,
  SshEndpointConfig
} from './runtime-bridge.js'

export const SSH_IDLE_TIMEOUT_MS = SSH_IDLE_MS
export const SSH_KEEPALIVE_INTERVAL_MS = 15_000
export const SSH_KEEPALIVE_COUNT_MAX = 3
export const SSH_READY_TIMEOUT_MS = 10_000
export const SSH_REQUEST_TIMEOUT_MS = 30_000
export const SSH_MAX_CONCURRENT_EXECS = 6
export const SSH_BRIDGE_COMMAND = '/usr/local/bin/dsh-server-ops'

const SAFE_ERROR_RE = /^[\u3400-\u9fffA-Za-z0-9 、，。()·:_/.,;"'-]{1,180}$/u
const FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/]{43}$/
const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i
const USERNAME_RE = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/

export interface SshClientLike {
  on(event: string, listener: (...args: any[]) => void): this
  once(event: string, listener: (...args: any[]) => void): this
  removeListener(event: string, listener: (...args: any[]) => void): this
  connect(config: ConnectConfig): void
  exec(command: string, callback: (err: Error | undefined, channel: ClientChannel) => void): void
  end(): void
  destroy(): void
}

export type SshClientFactory = () => SshClientLike

export type SshAuthEntry =
  | { type: 'agent'; username: string; agent: string }
  | { type: 'publickey'; username: string; key: Buffer | string }

export interface SshConnectionOptions {
  clientFactory?: SshClientFactory
  idleTimeoutMs?: number
  keepaliveIntervalMs?: number
  readyTimeoutMs?: number
  requestTimeoutMs?: number
  maxConcurrentExecs?: number
  authResolver?: (config: SshEndpointConfig) => Promise<SshAuthEntry[]>
}

export class ServiceUnavailableError extends Error {
  readonly grantOnly: boolean
  readonly adminRequired: boolean

  constructor(message: string, grantOnly = false, adminRequired = false) {
    super(message)
    this.name = 'ServiceUnavailableError'
    this.grantOnly = grantOnly
    this.adminRequired = adminRequired
  }
}

export function createSshClient(): Client {
  return new Client()
}

export function computeHostKeyFingerprint(key: Buffer | string): string {
  const buf = typeof key === 'string' ? Buffer.from(key, 'latin1') : key
  const digest = createHash('sha256').update(buf).digest('base64').replace(/=+$/, '')
  return `SHA256:${digest}`
}

export function extractSshKeyType(key: Buffer): string {
  if (key.length < 4) return 'unknown'
  const len = key.readUInt32BE(0)
  if (len <= 0 || len > 64 || 4 + len > key.length) return 'unknown'
  const raw = key.subarray(4, 4 + len).toString('ascii')
  return /^[a-z0-9@._-]+$/i.test(raw) ? raw : 'unknown'
}

export function validateHostAndPort(hostInput: unknown, portInput: unknown = 22): { host: string; port: number } {
  const host = typeof hostInput === 'string' ? hostInput.trim() : ''
  const port = Number(portInput ?? 22)
  if (!(isIP(host) || HOSTNAME_RE.test(host)) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('请填写有效的 SSH 主机和端口')
  }
  return { host, port }
}

export function validateEndpoint(
  rawInput: Record<string, unknown> | DeployConnectionInput | null | undefined
): SshEndpointConfig {
  const data = rawInput as Record<string, unknown> | null | undefined
  const host = typeof data?.host === 'string' ? data.host.trim() : ''
  const rawUser = typeof data?.user === 'string'
    ? data.user
    : typeof data?.username === 'string'
      ? data.username
      : ''
  const user = rawUser.trim()
  const rawFingerprint = typeof data?.fingerprint === 'string'
    ? data.fingerprint
    : typeof data?.hostKeySha256 === 'string'
      ? data.hostKeySha256
      : ''
  const fingerprint = rawFingerprint.trim()
  const keyPath = typeof data?.keyPath === 'string' ? data.keyPath.trim() : ''
  const port = Number(data?.port ?? 22)

  if (
    !(isIP(host) || HOSTNAME_RE.test(host)) ||
    !USERNAME_RE.test(user) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new Error('请填写有效的 SSH 主机、端口和用户名')
  }
  if (!FINGERPRINT_RE.test(fingerprint)) {
    throw new Error('请输入服务器公布的 SHA256 主机指纹')
  }
  if (
    keyPath &&
    (!(path.isAbsolute(keyPath) || /^[~][/\\]/.test(keyPath)) ||
      keyPath.length > 1000 ||
      /[\x00-\x1f]/.test(keyPath))
  ) {
    throw new Error('请填写本机 SSH 私钥的绝对路径')
  }
  return { host, port, user, fingerprint, keyPath }
}

export async function resolveAuthMethods(
  config: Pick<SshEndpointConfig, 'user' | 'keyPath'>
): Promise<SshAuthEntry[]> {
  const methods: SshAuthEntry[] = []
  if (!config.keyPath && process.env.SSH_AUTH_SOCK) {
    methods.push({
      type: 'agent',
      username: config.user,
      agent: process.env.SSH_AUTH_SOCK
    })
  }
  const files = config.keyPath
    ? [config.keyPath.startsWith('~') ? path.join(homedir(), config.keyPath.slice(2)) : config.keyPath]
    : ['id_ed25519', 'id_ecdsa', 'id_rsa'].map((name) => path.join(homedir(), '.ssh', name))

  for (const file of files) {
    try {
      const info = await stat(file)
      if (info.isFile() && info.size <= 64 * 1024) {
        methods.push({
          type: 'publickey',
          username: config.user,
          key: await readFile(file)
        })
      }
    } catch {
      // Ignore missing or unreadable default key files; fail below if none available.
    }
  }
  if (methods.length === 0) {
    throw new Error('找不到可用的 SSH 身份，请填写私钥路径或启用 SSH agent')
  }
  return methods
}

export interface ResolvedSshTransport {
  host: string
  port: number
  localAddress?: string
}

function resolveInterfaceIpv4(ifaceName: string): string | undefined {
  const entries = networkInterfaces()[ifaceName]
  if (!entries) return undefined
  const v4 = entries.find((e) => e.family === 'IPv4' && !e.internal)
  return v4?.address
}

/**
 * Resolves OpenSSH ~/.ssh/config HostName, BindAddress, BindInterface, or `nc -b <iface>`
 * directives purely in-process (zero shell execution) so ssh2 honors interface binding
 * on hosts behind TUN/VPN routes.
 */
export function resolveSshTransport(host: string, port: number): ResolvedSshTransport {
  const cfgPath = path.join(homedir(), '.ssh', 'config')
  let content: string
  try {
    content = readFileSync(cfgPath, 'utf8')
  } catch {
    return { host, port }
  }

  interface HostBlock {
    patterns: string[]
    hostname?: string
    port?: number
    bindAddress?: string
    bindInterface?: string
    proxyCommand?: string
  }

  const blocks: HostBlock[] = []
  let current: HostBlock | null = null
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (!line) continue
    const match = /^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.+)$/.exec(line)
    if (!match) continue
    const key = match[1].toLowerCase()
    const value = match[2].trim().replace(/^"(.*)"$/, '$1')
    if (key === 'host') {
      current = { patterns: value.split(/\s+/).filter(Boolean) }
      blocks.push(current)
      continue
    }
    if (!current) continue
    if (key === 'hostname' && !current.hostname) current.hostname = value
    else if (key === 'port' && !current.port) {
      const p = Number.parseInt(value, 10)
      if (Number.isInteger(p) && p >= 1 && p <= 65535) current.port = p
    } else if (key === 'bindaddress' && !current.bindAddress) current.bindAddress = value
    else if (key === 'bindinterface' && !current.bindInterface) current.bindInterface = value
    else if (key === 'proxycommand' && !current.proxyCommand) current.proxyCommand = value
  }

  const targetLower = host.toLowerCase()
  const matched = blocks.find(
    (b) =>
      b.patterns.some((p) => p !== '*' && p.toLowerCase() === targetLower) ||
      (b.hostname && b.hostname.toLowerCase() === targetLower)
  )
  if (!matched) return { host, port }

  const resolvedHost = matched.hostname || host
  const resolvedPort = port || matched.port || 22
  let localAddress: string | undefined
  if (matched.bindAddress && isIP(matched.bindAddress)) {
    localAddress = matched.bindAddress
  } else if (matched.bindInterface) {
    localAddress = resolveInterfaceIpv4(matched.bindInterface)
  } else if (matched.proxyCommand) {
    const ncBind = /\bnc\b[^\n]*?\s-b\s+([A-Za-z0-9._-]+)\b/.exec(matched.proxyCommand)
    if (ncBind) {
      localAddress = resolveInterfaceIpv4(ncBind[1])
    }
  }

  return {
    host: resolvedHost,
    port: resolvedPort,
    ...(localAddress ? { localAddress } : {})
  }
}

export async function probeHostFingerprint(
  hostInput: string,
  portInput = 22,
  options: { clientFactory?: SshClientFactory; timeoutMs?: number } = {}
): Promise<HostFingerprintResult> {
  const { host, port } = validateHostAndPort(hostInput, portInput)
  const client: SshClientLike = options.clientFactory
    ? options.clientFactory()
    : (createSshClient() as unknown as SshClientLike)
  const timeoutMs = options.timeoutMs ?? SSH_READY_TIMEOUT_MS
  const transport = options.clientFactory ? { host, port } : resolveSshTransport(host, port)

  return new Promise<HostFingerprintResult>((resolve, reject) => {
    let settled = false
    let captured: HostFingerprintResult | null = null
    let boundSock: net.Socket | null = null

    const finish = (err: Error | null, result?: HostFingerprintResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        boundSock?.destroy()
      } catch {
        // ignore
      }
      try {
        client.destroy()
      } catch {
        // ignore
      }
      if (err) reject(err)
      else if (result) resolve(result)
    }

    const timer = setTimeout(() => {
      finish(new Error('探测服务器 SSH 指纹超时'))
    }, timeoutMs)

    client.on('error', () => {
      if (captured) {
        finish(null, captured)
        return
      }
      finish(new Error('无法连接到目标 SSH 端口以获取主机指纹'))
    })

    client.once('close', () => {
      if (captured) {
        finish(null, captured)
        return
      }
      finish(new Error('SSH 握手提前关闭，未能获取主机指纹'))
    })

    try {
      const connectOpts: ConnectConfig = {
        username: 'probe',
        readyTimeout: timeoutMs,
        hostVerifier: (key: Buffer | string) => {
          const buf = typeof key === 'string' ? Buffer.from(key, 'latin1') : key
          captured = {
            host,
            port,
            fingerprint: computeHostKeyFingerprint(buf),
            keyType: extractSshKeyType(buf)
          }
          finish(null, captured)
          return false
        }
      }
      if (transport.localAddress) {
        boundSock = net.connect({
          host: transport.host,
          port: transport.port,
          localAddress: transport.localAddress
        })
        boundSock.setNoDelay(true)
        boundSock.once('error', () => {
          finish(new Error('无法连接到目标 SSH 端口以获取主机指纹'))
        })
        connectOpts.sock = boundSock
      } else {
        connectOpts.host = transport.host
        connectOpts.port = transport.port
      }
      client.connect(connectOpts)
    } catch {
      finish(new Error('无法发起 SSH 指纹探测'))
    }
  })
}

export interface RunCommandResult {
  code: number | null
  output: string
  stderr: string
}

export class SshConnection {
  readonly config: SshEndpointConfig
  lastConnectedAt: number | null = null
  verified: Promise<unknown> | null = null

  private readonly clientFactory: SshClientFactory
  private readonly usesCustomFactory: boolean
  private readonly idleTimeoutMs: number
  private readonly keepaliveIntervalMs: number
  private readonly readyTimeoutMs: number
  private readonly requestTimeoutMs: number
  private readonly maxConcurrentExecs: number
  private readonly authResolver: (config: SshEndpointConfig) => Promise<SshAuthEntry[]>

  private client: SshClientLike | null = null
  private connecting: Promise<SshClientLike> | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private pending = 0
  private activeExecs = 0
  private execWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = []
  private closed = false

  constructor(config: SshEndpointConfig, options: SshConnectionOptions = {}) {
    this.config = config
    this.usesCustomFactory = Boolean(options.clientFactory)
    this.clientFactory =
      options.clientFactory ?? (() => createSshClient() as unknown as SshClientLike)
    this.idleTimeoutMs = options.idleTimeoutMs ?? SSH_IDLE_TIMEOUT_MS
    this.keepaliveIntervalMs = options.keepaliveIntervalMs ?? SSH_KEEPALIVE_INTERVAL_MS
    this.readyTimeoutMs = options.readyTimeoutMs ?? SSH_READY_TIMEOUT_MS
    this.requestTimeoutMs = options.requestTimeoutMs ?? SSH_REQUEST_TIMEOUT_MS
    this.maxConcurrentExecs = Math.max(
      1,
      Math.min(10, Math.floor(options.maxConcurrentExecs ?? SSH_MAX_CONCURRENT_EXECS))
    )
    this.authResolver = options.authResolver ?? resolveAuthMethods
  }

  get isConnected(): boolean {
    return this.client !== null && !this.closed
  }

  private async connect(): Promise<SshClientLike> {
    const auth = await this.authResolver(this.config)
    if (this.closed) throw new Error('SSH 连接已关闭')

    const client = this.clientFactory()
    this.client = client
    let wrongKey = false

    return new Promise<SshClientLike>((resolve, reject) => {
      let settled = false
      const settle = (err: Error | null, value?: SshClientLike) => {
        if (settled) return
        settled = true
        if (err) reject(err)
        else if (value) resolve(value)
      }
      const failure = () =>
        settle(new Error(wrongKey ? '服务器 SSH 主机指纹不匹配' : 'SSH 连接或身份认证失败'))

      client.on('error', (error: Error & { level?: string }) => {
        if (!error.level || !['agent', 'client-authentication'].includes(error.level)) {
          failure()
        }
      })

      client.once('close', () => {
        if (this.client === client) {
          this.client = null
          this.connecting = null
          this.verified = null
        }
        failure()
      })

      client.once('ready', () => {
        this.lastConnectedAt = Math.floor(Date.now() / 1000)
        settle(null, client)
      })

      try {
        const transport = this.usesCustomFactory
          ? { host: this.config.host, port: this.config.port }
          : resolveSshTransport(this.config.host, this.config.port)
        const connectOpts: ConnectConfig = {
          username: this.config.user,
          authHandler: auth as unknown as ConnectConfig['authHandler'],
          readyTimeout: this.readyTimeoutMs,
          keepaliveInterval: this.keepaliveIntervalMs,
          keepaliveCountMax: SSH_KEEPALIVE_COUNT_MAX,
          hostVerifier: (key: Buffer | string) => {
            const actual = computeHostKeyFingerprint(key)
            wrongKey = actual !== this.config.fingerprint
            return !wrongKey
          }
        }
        if (transport.localAddress) {
          const boundSock = net.connect({
            host: transport.host,
            port: transport.port,
            localAddress: transport.localAddress
          })
          boundSock.setNoDelay(true)
          boundSock.once('error', () => {
            failure()
          })
          client.once('close', () => {
            boundSock.destroy()
          })
          connectOpts.sock = boundSock
        } else {
          connectOpts.host = transport.host
          connectOpts.port = transport.port
        }
        client.connect(connectOpts)
      } catch {
        if (this.client === client) {
          this.client = null
          this.connecting = null
        }
        failure()
      }
    })
  }

  async request<T = unknown>(action: RpcVerb, data: Record<string, unknown> = {}): Promise<T> {
    if (!isRpcVerb(action)) {
      throw new Error(`不支持的运维操作：${String(action)}`)
    }
    const requestId = randomUUID().replace(/-/g, '').slice(0, 24)
    const envelope = {
      protocolVersion: PROTOCOL_VERSION,
      requestId,
      action,
      data
    }
    const input = `${JSON.stringify(envelope)}\n`
    if (Buffer.byteLength(input) > MAX_REQUEST_BYTES + 1) {
      throw new Error('请求超过大小上限')
    }

    const { code, output } = await this.run(
      SSH_BRIDGE_COMMAND,
      input,
      this.requestTimeoutMs,
      MAX_RESPONSE_BYTES + 1
    )

    if (code === 127) {
      throw new ServiceUnavailableError('服务器运维入口尚未安装', false)
    }
    if (code !== 0) {
      throw new Error('服务器运维入口不可用')
    }

    const firstLine = output.trim()
    let body: Record<string, unknown>
    try {
      body = JSON.parse(firstLine) as Record<string, unknown>
    } catch {
      throw new Error('服务器运维入口返回格式无效')
    }

    if (body && typeof body === 'object') {
      if (body.ok === false || typeof body.error === 'string') {
        const rawErr = typeof body.error === 'string' ? body.error : '服务器运维请求失败'
        const message = SAFE_ERROR_RE.test(rawErr) ? rawErr : '服务器运维请求失败'
        const errorCode = typeof body.errorCode === 'string' ? body.errorCode : ''
        if (
          errorCode === 'PERMISSION_DENIED' ||
          errorCode === 'ADMIN_PERMISSION_DENIED' ||
          message.includes('没有运维服务读取权限') ||
          message.includes('没有运维服务管理权限')
        ) {
          const adminRequired =
            message.includes('管理权限') ||
            message.includes('server-ops-admin') ||
            errorCode === 'ADMIN_PERMISSION_DENIED'
          throw new ServiceUnavailableError(message, true, adminRequired)
        }
        throw new Error(message)
      }
      if (body.ok === true && 'data' in body) {
        return body.data as T
      }
    }

    return body as T
  }

  private async acquireExecSlot(): Promise<void> {
    if (this.closed) throw new Error('SSH 连接已关闭')
    if (this.activeExecs < this.maxConcurrentExecs) {
      this.activeExecs += 1
      return
    }
    await new Promise<void>((resolve, reject) => {
      this.execWaiters.push({ resolve, reject })
    })
    if (this.closed) {
      this.releaseExecSlot()
      throw new Error('SSH 连接已关闭')
    }
  }

  private releaseExecSlot(): void {
    while (this.execWaiters.length > 0) {
      const next = this.execWaiters.shift()
      if (!next) break
      if (this.closed) {
        next.reject(new Error('SSH 连接已关闭'))
      } else {
        // Transfer this activeExecs slot directly to the woken waiter (zero microtask race).
        next.resolve()
        return
      }
    }
    this.activeExecs = Math.max(0, this.activeExecs - 1)
  }

  async run(
    command: string,
    input: string | Buffer,
    timeoutMs: number,
    limitBytes: number
  ): Promise<RunCommandResult> {
    if (this.closed) throw new Error('SSH 连接已关闭')
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    this.pending += 1
    try {
      await this.acquireExecSlot()
      try {
        if (!this.connecting) {
          this.connecting = this.connect().catch((error) => {
            this.client?.destroy()
            this.client = null
            this.connecting = null
            this.verified = null
            throw error
          })
        }
        const client = await this.connecting
        return await this.exec(client, command, input, timeoutMs, limitBytes)
      } finally {
        this.releaseExecSlot()
      }
    } finally {
      this.pending -= 1
      if (this.pending === 0 && !this.closed) {
        this.idleTimer = setTimeout(() => {
          this.idleTimer = null
          this.disconnect()
        }, this.idleTimeoutMs)
        this.idleTimer.unref?.()
      }
    }
  }

  private exec(
    client: SshClientLike,
    command: string,
    input: string | Buffer,
    timeoutMs: number,
    limitBytes: number
  ): Promise<RunCommandResult> {
    return new Promise<RunCommandResult>((resolve, reject) => {
      let stream: ClientChannel | undefined
      let settled = false

      const finish = (error: Error | null, value?: RunCommandResult) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        client.removeListener('close', disconnected)
        if (error) reject(error)
        else if (value) resolve(value)
      }

      const disconnected = () => finish(new Error('SSH 连接已断开，请重试'))
      const timer = setTimeout(() => {
        finish(new Error('Linux 运维操作超时'))
        stream?.destroy()
        if (!stream) client.destroy()
      }, timeoutMs)

      client.once('close', disconnected)
      client.exec(command, (error, channel) => {
        if (settled) {
          channel?.destroy()
          return
        }
        if (error) {
          finish(new Error('无法打开服务器运维入口'))
          return
        }
        stream = channel
        let size = 0
        const stdoutParts: Buffer[] = []
        const stderrParts: Buffer[] = []
        let stderrSize = 0
        const maxStderr = 16 * 1024

        channel.stderr?.on('data', (part: Buffer) => {
          if (stderrSize < maxStderr) {
            const slice = part.subarray(0, maxStderr - stderrSize)
            stderrParts.push(slice)
            stderrSize += slice.length
          }
        })

        channel.on('data', (part: Buffer) => {
          size += part.length
          if (size > limitBytes) {
            finish(new Error('服务器返回结果超过大小上限'))
            channel.destroy()
          } else {
            stdoutParts.push(part)
          }
        })

        channel.on('error', disconnected)
        channel.on('close', (code: number | null) => {
          if (settled) return
          finish(null, {
            code: typeof code === 'number' ? code : null,
            output: Buffer.concat(stdoutParts).toString('utf8'),
            stderr: Buffer.concat(stderrParts).toString('utf8')
          })
        })

        channel.end(input)
      })
    })
  }

  /**
   * Disconnect the underlying SSH transport without marking this wrapper closed.
   * Subsequent requests will establish a fresh SSH session (e.g. after usermod -aG).
   */
  disconnect(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    const active = this.client
    this.client = null
    this.connecting = null
    this.verified = null
    if (active) {
      try {
        active.end()
      } catch {
        active.destroy()
      }
    }
  }

  close(): void {
    this.closed = true
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    const waiters = this.execWaiters.splice(0)
    for (const waiter of waiters) {
      waiter.reject(new Error('SSH 连接已关闭'))
    }
    const active = this.client
    this.client = null
    this.connecting = null
    this.verified = null
    active?.destroy()
  }
}
