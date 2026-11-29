import { parseProfileYaml } from './profile.js'

// ---------------------------------------------------------------------------
// V3 Oncall Rules Schema (/etc/server-ops-agent/rules.yaml, root:root 0644)
// ---------------------------------------------------------------------------

export interface OncallRules {
  schemaVersion: 1
  enabled: boolean
  l0: {
    enabled: true
    maxStepsPerRun: number
  }
  l1: {
    restorePurgeExpired: boolean
    vaultUnlockStaleAndRetry: {
      enabled: boolean
      minLockAgeSec: number
      allowVaults: string[]
    }
    serviceRestartAllowlisted: {
      enabled: boolean
      allowUnits: string[]
      allowContainers: string[]
    }
    backupSnapshotNow: {
      enabled: boolean
      allowVaults: string[]
    }
  }
  guardrails: {
    cooldownSec: number
    maxConsecutiveFailures: number
    failureWindowSec: number
  }
  budget: {
    timezone: string
    maxDailyRuns: number
    maxDailyTokens: number
  }
  morningReportEnhancement: boolean
}

export interface ActionCooldownState {
  lastAttemptAt: number
  lastResult: 'ok' | 'failed'
  consecutiveFailures: number
  firstFailureAt: number | null
  lockedUntil?: number | null
}

export type PolicyLevel = 'L0' | 'L1' | 'L2' | 'L3'

export interface OncallPolicyDecision {
  level: PolicyLevel
  allowed: boolean
  escalatedToL2?: boolean
  reason: string
}

// Forbidden keys in rules.yaml (zero credentials, zero arbitrary shell)
const FORBIDDEN_RULE_KEYS = new Set([
  'apikey',
  'api_key',
  'password',
  'passwd',
  'passphrase',
  'secret',
  'secrets',
  'token',
  'tokens',
  'privatekey',
  'private_key',
  'credentials',
  'shell',
  'exec',
  'command',
  'commands',
  'script',
  'scripts',
  'webhookurl',
  'webhook_url'
])

// Hard L3 forbidden systemd units & container names (code-level non-overridable)
export const L3_FORBIDDEN_UNITS = new Set([
  'ssh',
  'ssh.service',
  'sshd',
  'sshd.service',
  'systemd-journald',
  'systemd-journald.service',
  'dbus',
  'dbus.service',
  'networking',
  'networking.service',
  'systemd-networkd',
  'systemd-networkd.service',
  'ufw',
  'ufw.service',
  'firewalld',
  'firewalld.service',
  'iptables',
  'iptables.service',
  'nftables',
  'nftables.service',
  'server-ops-agent',
  'server-ops-agent.service',
  'server-ops-oncall',
  'server-ops-oncall.service',
  'server-ops-jobs',
  'server-ops-jobs.service',
  'server-ops-jobs.path'
])

const L3_FORBIDDEN_PATH_PREFIXES = [
  '/etc/shadow',
  '/etc/gshadow',
  '/etc/sudoers',
  '/etc/sudoers.d',
  '/etc/ssh',
  '/etc/pam.d',
  '/etc/server-ops-agent/vaults.d',
  '/etc/server-ops-agent/llm.d',
  '/etc/server-ops-agent/notifiers.d',
  '/etc/server-ops-agent/rules.yaml',
  '/etc/server-ops-agent/profile.yaml',
  '/proc',
  '/sys',
  '/dev',
  '/boot'
]

const L0_READONLY_ACTIONS = new Set([
  'overview',
  'resource-history',
  'activity-list',
  'incident-detail',
  'report-detail',
  'vault.status',
  'snapshot.list',
  'browse',
  'diff',
  'job.status',
  'job.list',
  'logs.tail',
  'runtime.inspect',
  'config.read',
  'restore.diff',
  'restore.verify',
  'backup.advise'
])

const ALLOWED_TOP_KEYS = new Set([
  'schemaVersion',
  'enabled',
  'l0',
  'l1',
  'guardrails',
  'budget',
  'morningReportEnhancement'
])
const ALLOWED_L0_KEYS = new Set(['enabled', 'maxStepsPerRun'])
const ALLOWED_L1_KEYS = new Set([
  'restorePurgeExpired',
  'vaultUnlockStaleAndRetry',
  'serviceRestartAllowlisted',
  'backupSnapshotNow'
])
const ALLOWED_UNLOCK_KEYS = new Set(['enabled', 'minLockAgeSec', 'allowVaults'])
const ALLOWED_SVC_KEYS = new Set(['enabled', 'allowUnits', 'allowContainers'])
const ALLOWED_SNAP_KEYS = new Set(['enabled', 'allowVaults'])
const ALLOWED_GUARDRAIL_KEYS = new Set(['cooldownSec', 'maxConsecutiveFailures', 'failureWindowSec'])
const ALLOWED_BUDGET_KEYS = new Set(['timezone', 'maxDailyRuns', 'maxDailyTokens'])

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,127}$/

export function createDefaultRules(): OncallRules {
  return {
    schemaVersion: 1,
    enabled: true,
    l0: {
      enabled: true,
      maxStepsPerRun: 6
    },
    l1: {
      restorePurgeExpired: false,
      vaultUnlockStaleAndRetry: {
        enabled: false,
        minLockAgeSec: 7200,
        allowVaults: []
      },
      serviceRestartAllowlisted: {
        enabled: false,
        allowUnits: [],
        allowContainers: []
      },
      backupSnapshotNow: {
        enabled: false,
        allowVaults: []
      }
    },
    guardrails: {
      cooldownSec: 1800,
      maxConsecutiveFailures: 2,
      failureWindowSec: 86400
    },
    budget: {
      timezone: 'Asia/Shanghai',
      maxDailyRuns: 30,
      maxDailyTokens: 200000
    },
    morningReportEnhancement: true
  }
}

function assertPlainObj(val: unknown, label: string): Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) {
    throw new Error(`${label} must be an object`)
  }
  return val as Record<string, unknown>
}

function assertAllowed(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_RULE_KEYS.has(key.toLowerCase())) {
      throw new Error(`Forbidden security/credential key "${key}" in ${label}`)
    }
    if (!allowed.has(key)) {
      throw new Error(`Unknown key "${key}" in ${label}`)
    }
  }
}

function assertBool(val: unknown, label: string, fallback: boolean): boolean {
  if (val === undefined) return fallback
  if (typeof val !== 'boolean') throw new Error(`${label} must be a boolean`)
  return val
}

function assertInt(val: unknown, label: string, min: number, max: number, fallback: number): number {
  if (val === undefined) return fallback
  if (typeof val !== 'number' || !Number.isInteger(val) || val < min || val > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}`)
  }
  return val
}

function assertSafeIdList(val: unknown, label: string, checkL3Units = false): string[] {
  if (val === undefined) return []
  if (!Array.isArray(val) || val.length > 64) {
    throw new Error(`${label} must be an array of at most 64 items`)
  }
  return val.map((item, idx) => {
    if (typeof item !== 'string' || !SAFE_ID_RE.test(item) || item.includes('..')) {
      throw new Error(`Invalid identifier at ${label}[${idx}]`)
    }
    if (checkL3Units && (L3_FORBIDDEN_UNITS.has(item) || L3_FORBIDDEN_UNITS.has(`${item}.service`))) {
      throw new Error(`L3 forbidden system unit "${item}" is not allowed in ${label}`)
    }
    return item
  })
}

export function validateRules(raw: unknown): OncallRules {
  const defaults = createDefaultRules()
  const obj = assertPlainObj(raw, 'rules')
  assertAllowed(obj, ALLOWED_TOP_KEYS, 'rules')

  if (obj.schemaVersion !== undefined && obj.schemaVersion !== 1) {
    throw new Error(`rules.schemaVersion must be 1, got ${String(obj.schemaVersion)}`)
  }

  const enabled = assertBool(obj.enabled, 'rules.enabled', defaults.enabled)
  const morningReportEnhancement = assertBool(
    obj.morningReportEnhancement,
    'rules.morningReportEnhancement',
    defaults.morningReportEnhancement
  )

  let maxStepsPerRun = defaults.l0.maxStepsPerRun
  if (obj.l0 !== undefined) {
    const l0 = assertPlainObj(obj.l0, 'rules.l0')
    assertAllowed(l0, ALLOWED_L0_KEYS, 'rules.l0')
    if (l0.enabled !== undefined && l0.enabled !== true) {
      throw new Error('rules.l0.enabled must be true')
    }
    maxStepsPerRun = assertInt(l0.maxStepsPerRun, 'rules.l0.maxStepsPerRun', 1, 12, defaults.l0.maxStepsPerRun)
  }

  const l1Result = structuredClone(defaults.l1)
  if (obj.l1 !== undefined) {
    const l1 = assertPlainObj(obj.l1, 'rules.l1')
    assertAllowed(l1, ALLOWED_L1_KEYS, 'rules.l1')
    l1Result.restorePurgeExpired = assertBool(
      l1.restorePurgeExpired,
      'rules.l1.restorePurgeExpired',
      false
    )
    if (l1.vaultUnlockStaleAndRetry !== undefined) {
      const u = assertPlainObj(l1.vaultUnlockStaleAndRetry, 'rules.l1.vaultUnlockStaleAndRetry')
      assertAllowed(u, ALLOWED_UNLOCK_KEYS, 'rules.l1.vaultUnlockStaleAndRetry')
      l1Result.vaultUnlockStaleAndRetry = {
        enabled: assertBool(u.enabled, 'rules.l1.vaultUnlockStaleAndRetry.enabled', false),
        minLockAgeSec: assertInt(u.minLockAgeSec, 'rules.l1.vaultUnlockStaleAndRetry.minLockAgeSec', 300, 86400, 7200),
        allowVaults: assertSafeIdList(u.allowVaults, 'rules.l1.vaultUnlockStaleAndRetry.allowVaults')
      }
    }
    if (l1.serviceRestartAllowlisted !== undefined) {
      const s = assertPlainObj(l1.serviceRestartAllowlisted, 'rules.l1.serviceRestartAllowlisted')
      assertAllowed(s, ALLOWED_SVC_KEYS, 'rules.l1.serviceRestartAllowlisted')
      l1Result.serviceRestartAllowlisted = {
        enabled: assertBool(s.enabled, 'rules.l1.serviceRestartAllowlisted.enabled', false),
        allowUnits: assertSafeIdList(s.allowUnits, 'rules.l1.serviceRestartAllowlisted.allowUnits', true),
        allowContainers: assertSafeIdList(s.allowContainers, 'rules.l1.serviceRestartAllowlisted.allowContainers', true)
      }
    }
    if (l1.backupSnapshotNow !== undefined) {
      const b = assertPlainObj(l1.backupSnapshotNow, 'rules.l1.backupSnapshotNow')
      assertAllowed(b, ALLOWED_SNAP_KEYS, 'rules.l1.backupSnapshotNow')
      l1Result.backupSnapshotNow = {
        enabled: assertBool(b.enabled, 'rules.l1.backupSnapshotNow.enabled', false),
        allowVaults: assertSafeIdList(b.allowVaults, 'rules.l1.backupSnapshotNow.allowVaults')
      }
    }
  }

  const guardrails = { ...defaults.guardrails }
  if (obj.guardrails !== undefined) {
    const g = assertPlainObj(obj.guardrails, 'rules.guardrails')
    assertAllowed(g, ALLOWED_GUARDRAIL_KEYS, 'rules.guardrails')
    guardrails.cooldownSec = assertInt(g.cooldownSec, 'rules.guardrails.cooldownSec', 60, 86400, defaults.guardrails.cooldownSec)
    guardrails.maxConsecutiveFailures = assertInt(
      g.maxConsecutiveFailures,
      'rules.guardrails.maxConsecutiveFailures',
      1,
      10,
      defaults.guardrails.maxConsecutiveFailures
    )
    guardrails.failureWindowSec = assertInt(
      g.failureWindowSec,
      'rules.guardrails.failureWindowSec',
      300,
      7 * 86400,
      defaults.guardrails.failureWindowSec
    )
  }

  const budget = { ...defaults.budget }
  if (obj.budget !== undefined) {
    const b = assertPlainObj(obj.budget, 'rules.budget')
    assertAllowed(b, ALLOWED_BUDGET_KEYS, 'rules.budget')
    if (b.timezone !== undefined) {
      if (typeof b.timezone !== 'string' || b.timezone.length < 1 || b.timezone.length > 64) {
        throw new Error('rules.budget.timezone must be a non-empty string')
      }
      budget.timezone = b.timezone
    }
    budget.maxDailyRuns = assertInt(b.maxDailyRuns, 'rules.budget.maxDailyRuns', 1, 500, defaults.budget.maxDailyRuns)
    budget.maxDailyTokens = assertInt(
      b.maxDailyTokens,
      'rules.budget.maxDailyTokens',
      1000,
      5_000_000,
      defaults.budget.maxDailyTokens
    )
  }

  return {
    schemaVersion: 1,
    enabled,
    l0: { enabled: true, maxStepsPerRun },
    l1: l1Result,
    guardrails,
    budget,
    morningReportEnhancement
  }
}

export function parseAndValidateRules(yamlText: string): OncallRules {
  return validateRules(parseProfileYaml(yamlText))
}

export function isL3ForbiddenTarget(target: string): boolean {
  const trimmed = target.trim()
  if (L3_FORBIDDEN_UNITS.has(trimmed) || L3_FORBIDDEN_UNITS.has(`${trimmed}.service`)) {
    return true
  }
  for (const pref of L3_FORBIDDEN_PATH_PREFIXES) {
    if (trimmed === pref || trimmed.startsWith(`${pref}/`)) {
      return true
    }
  }
  return false
}

export function evaluateActionPolicy(
  rules: OncallRules,
  action: string,
  target: string,
  cooldown: ActionCooldownState | null,
  nowTs: number
): OncallPolicyDecision {
  // L0: Read-only evidence gathering (always allowed within step cap)
  if (L0_READONLY_ACTIONS.has(action)) {
    if (isL3ForbiddenTarget(target)) {
      return { level: 'L3', allowed: false, reason: `L3 hard boundary blocks reading ${target}` }
    }
    return { level: 'L0', allowed: true, reason: 'L0 read-only evidence action' }
  }

  // L3: Hard forbidden actions or L3 targets
  if (
    action === 'shell.exec' ||
    action === 'exec' ||
    action === 'rm' ||
    action === 'firewall.modify' ||
    action === 'rules.modify' ||
    action === 'ssh.modify' ||
    isL3ForbiddenTarget(target)
  ) {
    return {
      level: 'L3',
      allowed: false,
      reason: `L3 hard security boundary forbids action "${action}" on target "${target}"`
    }
  }

  // Always L2: Four-lock atomic file apply, backup source modification, log deletion
  if (action === 'restore.apply' || action === 'backup.modify_sources' || action === 'logs.delete') {
    return {
      level: 'L2',
      allowed: false,
      escalatedToL2: true,
      reason: `Action "${action}" requires explicit human L2 approval`
    }
  }

  // L1 candidate actions (Safe-by-Default: must be explicitly enabled & allowlisted)
  let l1AllowedByRule = false
  let disabledReason = `L1 action "${action}" is disabled by Safe-by-Default policy`

  if (action === 'restore.purge_expired') {
    l1AllowedByRule = rules.l1.restorePurgeExpired
  } else if (action === 'vault.unlock') {
    const cfg = rules.l1.vaultUnlockStaleAndRetry
    if (cfg.enabled && cfg.allowVaults.includes(target)) {
      l1AllowedByRule = true
    } else if (cfg.enabled) {
      disabledReason = `Vault "${target}" is not in l1.vaultUnlockStaleAndRetry.allowVaults`
    }
  } else if (action === 'service.control') {
    const cfg = rules.l1.serviceRestartAllowlisted
    if (cfg.enabled && (cfg.allowUnits.includes(target) || cfg.allowContainers.includes(target))) {
      l1AllowedByRule = true
    } else if (cfg.enabled) {
      disabledReason = `Target "${target}" is not in l1.serviceRestartAllowlisted allowlist`
    }
  } else if (action === 'snapshot.now') {
    const cfg = rules.l1.backupSnapshotNow
    if (cfg.enabled && cfg.allowVaults.includes(target)) {
      l1AllowedByRule = true
    } else if (cfg.enabled) {
      disabledReason = `Vault "${target}" is not in l1.backupSnapshotNow.allowVaults`
    }
  } else {
    return {
      level: 'L3',
      allowed: false,
      reason: `Unrecognized action "${action}" is rejected by default`
    }
  }

  if (!l1AllowedByRule) {
    return {
      level: 'L2',
      allowed: false,
      escalatedToL2: true,
      reason: `${disabledReason}; escalated to L2 human proposal`
    }
  }

  // Guardrail 1: Circuit breaker — consecutive failures within 24h window -> escalate to L2!
  if (cooldown) {
    const withinFailureWindow =
      cooldown.firstFailureAt !== null &&
      nowTs - cooldown.firstFailureAt <= rules.guardrails.failureWindowSec
    if (withinFailureWindow && cooldown.consecutiveFailures >= rules.guardrails.maxConsecutiveFailures) {
      return {
        level: 'L2',
        allowed: false,
        escalatedToL2: true,
        reason: `Circuit breaker tripped: ${cooldown.consecutiveFailures} consecutive failures within ${rules.guardrails.failureWindowSec}s; escalated to L2`
      }
    }

    // Guardrail 2: Per-(action, target) cooldown window
    const elapsed = nowTs - cooldown.lastAttemptAt
    if (elapsed >= 0 && elapsed < rules.guardrails.cooldownSec) {
      return {
        level: 'L1',
        allowed: false,
        escalatedToL2: false,
        reason: `Cooldown active for (${action}, ${target}): ${rules.guardrails.cooldownSec - elapsed}s remaining`
      }
    }
  }

  return {
    level: 'L1',
    allowed: true,
    reason: `L1 allowlisted action "${action}" on "${target}" permitted`
  }
}

export function formatCalendarDayKey(unixSec: number, timezone = 'Asia/Shanghai'): string {
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    })
    return fmt.format(new Date(unixSec * 1000))
  } catch {
    // Fallback to UTC+8
    const d = new Date((unixSec + 8 * 3600) * 1000)
    const y = d.getUTCFullYear()
    const m = String(d.getUTCMonth() + 1).padStart(2, '0')
    const day = String(d.getUTCDate()).padStart(2, '0')
    return `${y}-${m}-${day}`
  }
}
