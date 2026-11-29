import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PACKAGE_VERSION,
  PROTOCOL_VERSION,
  validateServerId,
  type Capability,
  type DeployStatusResult,
  type OverviewResponse,
  type ServiceInfo
} from '../shared/protocol.js'
import type {
  DeployConnectionInput,
  DeployInstallOptions,
  DeployInstallOutcome,
  DeployProbeExtendedResult,
  SshEndpointConfig
} from './runtime-bridge.js'
import {
  SshConnection,
  validateEndpoint,
  type SshConnectionOptions
} from './ssh-client.js'

const REPOSITORY_URL = 'https://github.com/yanaoyong/dsh-server-ops-agent'
export const LINUX_RELEASE_ASSET_NAME = 'linux-release.tgz' as const
const MAX_RELEASE_BYTES = 2 * 1024 * 1024

export interface ReleaseAssetInfo {
  version: string
  digest: string
  bytes: number
  archivePath: string
}

export interface DeployDependencies {
  connectionFactory?: (config: SshEndpointConfig) => SshConnection
  connectionOptions?: SshConnectionOptions
  releaseLoader?: () => Promise<{ info: ReleaseAssetInfo; archive: Buffer }>
  onInstalled?: (result: {
    config: SshEndpointConfig
    serviceInfo: ServiceInfo
    overview: OverviewResponse | null
    client: SshConnection
  }) => Promise<void>
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function resolvePackageRoot(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    path.resolve(currentDir, '..'),
    path.resolve(currentDir, '../..')
  ]
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'package.json'))) {
      return dir
    }
  }
  return candidates[0]
}

export async function loadReleaseMetadata(): Promise<ReleaseAssetInfo> {
  const root = resolvePackageRoot()
  const metadataPath = path.join(root, 'generated', 'linux-release.json')
  const archivePath = path.join(root, 'generated', LINUX_RELEASE_ASSET_NAME)
  const raw = JSON.parse(await readFile(metadataPath, 'utf8')) as Record<string, unknown>
  const version = typeof raw.version === 'string' ? raw.version : ''
  const digest = typeof raw.digest === 'string' ? raw.digest : ''
  const bytes = typeof raw.bytes === 'number' ? raw.bytes : -1
  if (
    !version ||
    !/^[0-9a-f]{64}$/.test(digest) ||
    !Number.isSafeInteger(bytes) ||
    bytes < 1 ||
    bytes > MAX_RELEASE_BYTES
  ) {
    throw new Error('插件内的 Linux 发行包元数据无效')
  }
  return { version, digest, bytes, archivePath }
}

export async function loadVerifiedReleaseArchive(): Promise<{
  info: ReleaseAssetInfo
  archive: Buffer
}> {
  const info = await loadReleaseMetadata()
  const archive = await readFile(info.archivePath)
  const actualDigest = createHash('sha256').update(archive).digest('hex')
  if (archive.length !== info.bytes || actualDigest !== info.digest) {
    throw new Error('插件内的 Linux 发行包校验失败')
  }
  return { info, archive }
}

const PROBE_SCRIPT = [
  'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  'os_id=unknown; os_ver=unknown',
  'if [ -r /etc/os-release ]; then . /etc/os-release 2>/dev/null || true; os_id="${ID:-unknown}"; os_ver="${VERSION_ID:-unknown}"; fi',
  'kernel=$(uname -s 2>/dev/null || echo unknown)',
  'arch_raw=$(uname -m 2>/dev/null || echo unknown)',
  'has_systemd=0; if [ -d /run/systemd/system ] || [ "$(cat /proc/1/comm 2>/dev/null || true)" = systemd ]; then has_systemd=1; fi',
  'sudo_ok=0; if [ "$(id -u)" = 0 ] || sudo -n true 2>/dev/null; then sudo_ok=1; fi',
  'sys_node=$(node --version 2>/dev/null || true)',
  'bundled_node=""',
  'if [ -x /opt/server-ops-agent/node/bin/node ]; then bundled_node=$(/opt/server-ops-agent/node/bin/node --version 2>/dev/null || true); fi',
  'if [ -z "$bundled_node" ] && [ -f /opt/server-ops-agent/node ] && [ -x /opt/server-ops-agent/node ]; then bundled_node=$(/opt/server-ops-agent/node --version 2>/dev/null || true); fi',
  'if [ -z "$bundled_node" ] && [ -x /opt/server-ops-agent/current/node ]; then bundled_node=$(/opt/server-ops-agent/current/node --version 2>/dev/null || true); fi',
  'py3=$(python3 --version 2>/dev/null | awk \'{print $2}\' || true)',
  'nc_unix=0; if command -v nc >/dev/null 2>&1 && (nc -h 2>&1 | grep -q -- "-U"); then nc_unix=1; fi',
  'docker_ok=0; if command -v docker >/dev/null 2>&1; then docker_ok=1; fi',
  'caddy_ok=0; if command -v caddy >/dev/null 2>&1 || [ -f /etc/caddy/Caddyfile ]; then caddy_ok=1; fi',
  'restic_ver=$(restic version 2>/dev/null | awk \'{print $2}\' || true)',
  'svc_active=0; if systemctl is-active --quiet server-ops-agent.service 2>/dev/null; then svc_active=1; fi',
  'svc_ver=""',
  'if [ -r /opt/server-ops-agent/current/manifest.json ]; then svc_ver=$(sed -n \'s/.*"version"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p\' /opt/server-ops-agent/current/manifest.json | head -n1); fi',
  'if [ -z "$svc_ver" ] && [ -r /opt/server-ops-agent/current/package.json ]; then svc_ver=$(sed -n \'s/.*"version"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p\' /opt/server-ops-agent/current/package.json | head -n1); fi',
  'root_avail=$(df -PB1 / 2>/dev/null | awk \'NR==2{print $4}\' || true)',
  'mounts=$(df -PT 2>/dev/null | awk \'NR>1 && $2 !~ /^(tmpfs|devtmpfs|squashfs|overlay|proc|sysfs|cgroup|cgroup2)$/ {print $7}\' | paste -sd, - || true)',
  'printf "KERNEL=%s\\nOS_ID=%s\\nOS_VER=%s\\nARCH=%s\\nSYSTEMD=%s\\nSUDO=%s\\nSYS_NODE=%s\\nBUNDLED_NODE=%s\\nPY3=%s\\nNC_UNIX=%s\\nDOCKER=%s\\nCADDY=%s\\nRESTIC=%s\\nSVC_ACTIVE=%s\\nSVC_VER=%s\\nROOT_AVAIL=%s\\nMOUNTS=%s\\n" "$kernel" "$os_id" "$os_ver" "$arch_raw" "$has_systemd" "$sudo_ok" "$sys_node" "$bundled_node" "$py3" "$nc_unix" "$docker_ok" "$caddy_ok" "$restic_ver" "$svc_active" "$svc_ver" "$root_avail" "$mounts"'
].join('\n')

const STATUS_SCRIPT = [
  'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  'installed=0; if [ -x /usr/local/bin/dsh-server-ops ] || [ -e /opt/server-ops-agent/current ]; then installed=1; fi',
  'active=0; if systemctl is-active --quiet server-ops-agent.service 2>/dev/null; then active=1; fi',
  'read_sock=0; if [ -S /run/server-ops-agent/read.sock ] || [ -S /run/server-ops-agent/control.sock ]; then read_sock=1; fi',
  'admin_sock=0; if [ -S /run/server-ops-agent/admin.sock ]; then admin_sock=1; fi',
  'runner=0; if systemctl is-active --quiet server-ops-jobs.path 2>/dev/null || systemctl is-enabled --quiet server-ops-jobs.path 2>/dev/null; then runner=1; fi',
  'printf "INSTALLED=%s\\nACTIVE=%s\\nREAD_SOCK=%s\\nADMIN_SOCK=%s\\nRUNNER=%s\\n" "$installed" "$active" "$read_sock" "$admin_sock" "$runner"'
].join('\n')

function parseKvLines(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rawLine of text.split(/\r?\n/)) {
    const idx = rawLine.indexOf('=')
    if (idx <= 0) continue
    const key = rawLine.slice(0, idx).trim()
    const val = rawLine.slice(idx + 1).trim()
    out[key] = val
  }
  return out
}

export function isNodeVersionCompatible(version: string | null): boolean {
  if (!version) return false
  const cleaned = version.replace(/^v/, '')
  const [majorStr, minorStr] = cleaned.split('.')
  const major = Number(majorStr)
  const minor = Number(minorStr)
  if (!Number.isInteger(major) || !Number.isInteger(minor)) return false
  return major > 22 || (major === 22 && minor >= 13)
}

function mapArch(raw: string): string {
  if (raw === 'x86_64' || raw === 'amd64') return 'x64'
  if (raw === 'aarch64' || raw === 'arm64') return 'arm64'
  return raw || 'unknown'
}

export async function deployProbe(
  input: DeployConnectionInput | SshConnection,
  deps: DeployDependencies = {}
): Promise<DeployProbeExtendedResult> {
  const owned = !(input instanceof SshConnection)
  const config = owned ? validateEndpoint(input) : input.config
  const client = owned
    ? (deps.connectionFactory ?? ((cfg) => new SshConnection(cfg, deps.connectionOptions)))(config)
    : input

  try {
    const { code, output } = await client.run(`/bin/sh -c ${shellQuote(PROBE_SCRIPT)}`, '', 20_000, 16_384)
    if (code !== 0) {
      throw new Error('目标主机环境探测失败')
    }
    const kv = parseKvLines(output)
    const kernel = kv.KERNEL || 'unknown'
    const arch = mapArch(kv.ARCH || '')
    const hasSystemd = kv.SYSTEMD === '1'
    const sudoNonInteractive = kv.SUDO === '1'
    const systemNodeVersion = kv.SYS_NODE || null
    const bundledNodeVersion = kv.BUNDLED_NODE || null
    const bundledNodeInstalled = Boolean(bundledNodeVersion)
    const python3Version = kv.PY3 || null
    const hasNcUnixSocket = kv.NC_UNIX === '1'
    const resticVersion = kv.RESTIC || null
    const serviceActive = kv.SVC_ACTIVE === '1'
    const installedServiceVersion = kv.SVC_VER || null
    const rootAvailNum = kv.ROOT_AVAIL ? Number(kv.ROOT_AVAIL) : Number.NaN
    const rootAvailBytes = Number.isFinite(rootAvailNum) && rootAvailNum >= 0 ? rootAvailNum : null
    const mounts = kv.MOUNTS ? kv.MOUNTS.split(',').filter(Boolean) : ['/']

    const warnings: string[] = []
    const supportedPlatform = kernel === 'Linux' && (arch === 'x64' || arch === 'arm64')
    if (!supportedPlatform) {
      warnings.push(`不支持的系统架构：${kernel}/${arch}（仅支持 Linux x64/arm64）`)
    }
    if (!hasSystemd) {
      warnings.push('未检测到 systemd，无法注册 Linux 守护服务')
    }
    if (!sudoNonInteractive) {
      warnings.push('当前 SSH 用户不是 root 且不支持非交互 sudo -n，请改用手工命令安装')
    }
    if (!isNodeVersionCompatible(systemNodeVersion) && !isNodeVersionCompatible(bundledNodeVersion)) {
      warnings.push('系统 Node 版本低于 22.13（或未安装），安装器将自动拉取官方校验版 Node 22 LTS 至 /opt/server-ops-agent/node')
    }
    if (!python3Version) {
      warnings.push('未检测到 python3，探针与桥接依赖 python3')
    }
    if (rootAvailBytes !== null && rootAvailBytes < 512 * 1024 * 1024) {
      warnings.push('根分区可用空间不足 512 MiB，安装前请先清理空间')
    }

    const readyToInstall =
      supportedPlatform &&
      hasSystemd &&
      sudoNonInteractive &&
      Boolean(python3Version)

    return {
      host: config.host,
      osId: kv.OS_ID || 'unknown',
      osVersion: kv.OS_VER || 'unknown',
      arch,
      hasSystemd,
      sudoNonInteractive,
      systemNodeVersion,
      bundledNodeInstalled,
      bundledNodeVersion,
      installedServiceVersion,
      serviceActive,
      python3Version,
      hasNcUnixSocket,
      resticVersion,
      rootAvailBytes,
      readyToInstall,
      warnings,
      detected: {
        docker: kv.DOCKER === '1',
        caddy: kv.CADDY === '1',
        mounts
      }
    }
  } finally {
    if (owned) client.close()
  }
}

const REMOTE_INSTALL_SCRIPT = `set -eu
umask 077
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
digest="$1"
bytes="$2"
mode="$3"
grant_admin="$4"
bootstrap_node="\${5:-1}"
if [ "$mode" = install ] || [ "$mode" = upgrade ]; then
  scratch=$(mktemp -d /tmp/dsh-server-ops.XXXXXXXX)
  trap 'rm -rf -- "$scratch"' EXIT
  trap 'exit 1' HUP INT TERM
  head -c "$((bytes + 1))" > "$scratch/release.tgz"
  printf '%s  %s\\n' "$digest" "$scratch/release.tgz" | sha256sum -c --status || exit 23
  tar -xzf "$scratch/release.tgz" -C "$scratch"
  SERVER_OPS_BOOTSTRAP_NODE="$bootstrap_node" sh "$scratch/install-linux.sh" "$mode" >/dev/null || exit 24
fi
if [ -n "\${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ]; then
  getent group server-ops-read >/dev/null 2>&1 || groupadd --system server-ops-read || true
  usermod -aG server-ops-read -- "$SUDO_USER" || exit 25
  if [ "$grant_admin" = "1" ]; then
    getent group server-ops-admin >/dev/null 2>&1 || groupadd --system server-ops-admin || true
    usermod -aG server-ops-admin -- "$SUDO_USER" || exit 26
  fi
fi
`

function buildRemoteRootCommand(
  digest: string,
  bytes: number,
  mode: 'install' | 'upgrade' | 'grant',
  grantAdmin: boolean,
  bootstrapNode22 = true
): string {
  const grantFlag = grantAdmin ? '1' : '0'
  const bootstrapFlag = bootstrapNode22 ? '1' : '0'
  const cmd = `/bin/sh -c ${shellQuote(REMOTE_INSTALL_SCRIPT)} dsh-release ${digest} ${bytes} ${mode} ${grantFlag} ${bootstrapFlag}`
  return `if [ "$(id -u)" = 0 ]; then ${cmd}; else sudo -n ${cmd}; fi`
}

export async function deployInstall(
  input: DeployConnectionInput,
  options: DeployInstallOptions = {},
  deps: DeployDependencies = {}
): Promise<DeployInstallOutcome> {
  const config = validateEndpoint(input)
  const grantAdmin = options.grantAdmin ?? true
  const bootstrapNode22 = options.bootstrapNode22 ?? true
  const mode: 'install' | 'upgrade' = options.upgrade ? 'upgrade' : 'install'
  const createConn = deps.connectionFactory ?? ((cfg) => new SshConnection(cfg, deps.connectionOptions))
  const loadArchive = deps.releaseLoader ?? loadVerifiedReleaseArchive

  const { info, archive } = await loadArchive()

  const installClient = createConn(config)
  try {
    const cmd = buildRemoteRootCommand(info.digest, info.bytes, mode, grantAdmin, bootstrapNode22)
    const { code } = await installClient.run(cmd, archive, 240_000, 8192)
    if (code === 23) throw new Error('服务器收到的安装包 SHA-256 校验失败')
    if (code === 24) throw new Error('Linux 运维服务安装失败，请检查依赖和 systemd 日志')
    if (code === 25) throw new Error('服务已安装，但授予 server-ops-read 读取组失败')
    if (code === 26) throw new Error('服务已安装，但授予 server-ops-admin 管理组失败')
    if (code !== 0) throw new Error('SSH 账号需要 root 或非交互 sudo 权限才能执行一键部署')
  } finally {
    // Mandatory disconnect so supplementary groups from usermod -aG take effect on a new SSH login!
    installClient.close()
  }

  // Establish a brand-new SSH connection to verify service-info and initial sample.
  const verifyClient = createConn(config)
  let transferredToStore = false
  try {
    const serviceInfo = await verifyClient.request<ServiceInfo>('service-info', {})
    if (
      !serviceInfo ||
      serviceInfo.protocolVersion !== PROTOCOL_VERSION ||
      typeof serviceInfo.version !== 'string'
    ) {
      throw new Error('部署后验证 service-info 失败：协议版本不兼容')
    }
    const serverId = validateServerId(serviceInfo.serverId)
    const host =
      typeof serviceInfo.hostname === 'string' && serviceInfo.hostname.trim()
        ? serviceInfo.hostname.trim()
        : config.host

    let overview: OverviewResponse | null = null
    try {
      overview = await verifyClient.request<OverviewResponse>('overview', {})
    } catch {
      // First sample may still be warming up; service-info already proved daemon + socket readiness.
      overview = null
    }

    const grantedGroups =
      config.user === 'root'
        ? []
        : grantAdmin
          ? ['server-ops-read', 'server-ops-admin']
          : ['server-ops-read']

    if (deps.onInstalled) {
      await deps.onInstalled({
        config,
        serviceInfo,
        overview,
        client: verifyClient
      })
      transferredToStore = true
    }

    return {
      ok: true,
      serverId,
      host,
      version: serviceInfo.version,
      reconnected: true,
      grantedGroups,
      serviceInfo,
      overview
    }
  } finally {
    if (!transferredToStore) {
      verifyClient.close()
    }
  }
}

export async function deployStatus(
  input: DeployConnectionInput | SshConnection,
  deps: DeployDependencies = {}
): Promise<DeployStatusResult> {
  const owned = !(input instanceof SshConnection)
  const config = owned ? validateEndpoint(input) : input.config
  const client = owned
    ? (deps.connectionFactory ?? ((cfg) => new SshConnection(cfg, deps.connectionOptions)))(config)
    : input

  try {
    const { output } = await client.run(`/bin/sh -c ${shellQuote(STATUS_SCRIPT)}`, '', 15_000, 4096)
    const kv = parseKvLines(output)
    let installed = kv.INSTALLED === '1'
    let active = kv.ACTIVE === '1'
    let readSocketReady = kv.READ_SOCK === '1'
    const adminSocketReady = kv.ADMIN_SOCK === '1'
    const jobRunnerReady = kv.RUNNER === '1'

    let version: string | null = null
    let protocolVersion: number | null = null
    let serverId: string | null = null
    let capabilities: Capability[] = []

    try {
      const info = await client.request<ServiceInfo>('service-info', {})
      if (info && typeof info === 'object') {
        installed = true
        active = true
        readSocketReady = true
        version = typeof info.version === 'string' ? info.version : null
        protocolVersion = typeof info.protocolVersion === 'number' ? info.protocolVersion : null
        serverId = typeof info.serverId === 'string' ? info.serverId : null
        capabilities = Array.isArray(info.capabilities) ? info.capabilities : []
      }
    } catch {
      // Fall back to systemd/socket probe results when daemon is not yet ready or user lacks group.
    }

    return {
      installed,
      active,
      version,
      protocolVersion,
      serverId,
      readSocketReady,
      adminSocketReady,
      jobRunnerReady,
      capabilities
    }
  } finally {
    if (owned) client.close()
  }
}

export async function buildManualInstallInstructions(
  config: Pick<SshEndpointConfig, 'user'>,
  options: { grantOnly?: boolean; grantAdmin?: boolean } = {}
): Promise<{
  version: string
  releaseUrl: string
  instructions: string
}> {
  let version: string = PACKAGE_VERSION
  let digest = '<SHA256_DIGEST>'
  try {
    const meta = await loadReleaseMetadata()
    version = meta.version
    digest = meta.digest
  } catch {
    // Allow instruction generation even when archive has not been packed yet.
  }

  const tag = `v${version}`
  const filename = LINUX_RELEASE_ASSET_NAME
  const grantAdmin = options.grantAdmin ?? true
  const lines: string[] = []

  if (!options.grantOnly) {
    lines.push(`printf '%s  %s\\n' ${digest} ${filename} | sha256sum -c -`)
    lines.push(`mkdir -p server-ops-install && tar -xzf ${filename} -C server-ops-install`)
    lines.push('sudo sh server-ops-install/install-linux.sh install')
  }
  if (config.user !== 'root') {
    lines.push(`sudo usermod -aG server-ops-read -- ${shellQuote(config.user)}`)
    if (grantAdmin) {
      lines.push(`sudo usermod -aG server-ops-admin -- ${shellQuote(config.user)}`)
    }
  }

  return {
    version,
    releaseUrl: `${REPOSITORY_URL}/releases/tag/${tag}`,
    instructions: lines.join('\n')
  }
}
