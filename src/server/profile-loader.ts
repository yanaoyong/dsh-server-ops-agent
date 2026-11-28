import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { type OpsProfile, parseAndValidateProfile, validateProfile } from '../shared/profile.js'

export const DEFAULT_PROFILE_PATH = '/etc/server-ops-agent/profile.yaml'

const IGNORED_FS_TYPES = new Set([
  'proc',
  'sysfs',
  'tmpfs',
  'devtmpfs',
  'devpts',
  'securityfs',
  'cgroup',
  'cgroup2',
  'pstore',
  'efivarfs',
  'bpf',
  'autofs',
  'mqueue',
  'hugetlbfs',
  'debugfs',
  'tracefs',
  'fusectl',
  'configfs',
  'ramfs',
  'overlay',
  'squashfs',
  'nsfs',
  'rpc_pipefs',
  'binfmt_misc',
  'fuse.lxcfs',
  'fuse.portal'
])

export interface LoadedProfile {
  profile: OpsProfile
  profileHash: string
  sourcePath: string | null
  isDefaultFallback: boolean
}

export function discoverLocalMounts(procMountsText?: string): string[] {
  let content = procMountsText
  if (content === undefined) {
    if (process.platform === 'linux' && existsSync('/proc/mounts')) {
      try {
        content = readFileSync('/proc/mounts', 'utf8')
      } catch {
        return ['/']
      }
    } else {
      return ['/']
    }
  }

  const mounts = new Set<string>()
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const parts = line.split(/\s+/)
    if (parts.length < 3) continue
    const device = parts[0]
    const mountPoint = parts[1].replace(/\\040/g, ' ')
    const fsType = parts[2]
    if (IGNORED_FS_TYPES.has(fsType)) continue
    if (!device.startsWith('/dev/') && mountPoint !== '/') continue
    if (mountPoint.startsWith('/snap/') || mountPoint.startsWith('/boot/efi')) continue
    if (/^\/[A-Za-z0-9._/@+-]*(?:\/[A-Za-z0-9._/@+-]+)*$/.test(mountPoint)) {
      mounts.add(mountPoint)
    }
  }
  mounts.add('/')
  return [...mounts].sort()
}

export function buildDefaultProfile(mounts?: string[]): OpsProfile {
  const discovered = mounts ?? discoverLocalMounts()
  const mountRules: OpsProfile['thresholds']['mounts'] = {}
  for (const m of discovered) {
    mountRules[m] = { warnPct: 80, badPct: 85 }
  }
  return validateProfile({
    schemaVersion: 1,
    timezone: 'Asia/Shanghai',
    dailyReportHour: 7,
    sampleIntervalSec: 60,
    thresholds: {
      defaultMountPct: 85,
      mounts: mountRules,
      memAvailPct: 15,
      loadPerCpu: 2.0,
      inodePct: 85,
      certReportDays: 30,
      certAlertDays: 14,
      sshFailures5m: 20
    },
    containers: [],
    httpProbes: [],
    externalSampleDbs: [],
    supervisorChecks: [],
    vaults: []
  })
}

export function hashProfile(profile: OpsProfile): string {
  return createHash('sha256').update(JSON.stringify(profile)).digest('hex').slice(0, 16)
}

export function loadProfile(options: {
  profilePath?: string
  discoveredMounts?: string[]
} = {}): LoadedProfile {
  const targetPath = options.profilePath ?? process.env.SERVER_OPS_PROFILE ?? DEFAULT_PROFILE_PATH
  if (!existsSync(targetPath)) {
    const fallback = buildDefaultProfile(options.discoveredMounts)
    return {
      profile: fallback,
      profileHash: hashProfile(fallback),
      sourcePath: null,
      isDefaultFallback: true
    }
  }

  const rawText = readFileSync(targetPath, 'utf8')
  const profile = parseAndValidateProfile(rawText)
  return {
    profile,
    profileHash: hashProfile(profile),
    sourcePath: targetPath,
    isDefaultFallback: false
  }
}
