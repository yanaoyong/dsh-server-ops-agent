import { validateUnitName, type BackupEngine, type VaultProvider } from './protocol.js'

// ---------------------------------------------------------------------------
// Profile Schema Types (Strictly Read-Only Monitoring + Pure-Function Reports)
// ---------------------------------------------------------------------------

export interface MountThresholdConfig {
  warnPct?: number
  badPct: number
  inodeWarnPct?: number
  inodeBadPct?: number
}

export interface ThresholdsConfig {
  defaultMountPct: number
  mounts: Record<string, MountThresholdConfig>
  memAvailPct: number
  loadPerCpu: number
  inodePct: number
  certReportDays: number
  certAlertDays: number
  sshFailures5m: number
}

export interface ContainerWatchConfig {
  name: string
  label?: string
  required: boolean
  restartWarnDelta?: number
}

export interface HttpProbeConfig {
  id: string
  label?: string
  url: string
  expectStatus: number[]
  timeoutMs: number
}

export interface ExternalSampleDbConfig {
  id: string
  label: string
  dbPath: string
  table: string
  tsColumn: string
  signalColumn?: string
  stateColumn?: string
  valueColumn?: string
  staleAfterSec: number
}

export interface SupervisorCheckConfig {
  id: string
  label: string
  container?: string
  socketPath?: string
  expectedPrograms: string[]
  taskDir?: string
  maxTaskAgeSec?: number
}

export interface VaultProfileConfig {
  id: string
  label: string
  engine: BackupEngine
  role: 'local' | 'remote'
  provider: VaultProvider
  metadataPath?: string
  catalogDbDir?: string
  statusFile?: string
  staleAfterSec: number
  readOnly: boolean
}

export interface StorageConfig {
  dataDir?: string
  catalogMaxSnapshots?: number
  restoreTtlHours?: number
  restoreMaxTotalMb?: number
}

export interface OpsProfile {
  schemaVersion: 1
  hostId?: string
  timezone: string
  dailyReportHour: number
  sampleIntervalSec: number
  storage?: StorageConfig
  ignoreFailedUnits?: string[]
  watchDirs?: string[]
  thresholds: ThresholdsConfig
  containers: ContainerWatchConfig[]
  httpProbes: HttpProbeConfig[]
  caddyfilePath?: string
  externalSampleDbs: ExternalSampleDbConfig[]
  supervisorChecks: SupervisorCheckConfig[]
  vaults: VaultProfileConfig[]
}

// ---------------------------------------------------------------------------
// Security Guardrails
// ---------------------------------------------------------------------------

const FORBIDDEN_SECURITY_KEYS = new Set([
  'actions',
  'action',
  'autofix',
  'auto_fix',
  'remediation',
  'remediate',
  'selfheal',
  'self_heal',
  'exec',
  'command',
  'commands',
  'shell',
  'script',
  'scripts',
  'hook',
  'hooks',
  'webhook',
  'webhooks',
  'llm',
  'model',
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
  'credentials'
])

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const SQL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const ABS_PATH_RE = /^\/[A-Za-z0-9._/@+-]*(?:\/[A-Za-z0-9._/@+-]+)*$/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

const ALLOWED_TOP_KEYS = new Set([
  'schemaVersion',
  'hostId',
  'timezone',
  'dailyReportHour',
  'sampleIntervalSec',
  'storage',
  'ignoreFailedUnits',
  'watchDirs',
  'thresholds',
  'containers',
  'httpProbes',
  'caddyfilePath',
  'externalSampleDbs',
  'supervisorChecks',
  'vaults'
])

const ALLOWED_STORAGE_KEYS = new Set([
  'dataDir',
  'catalogMaxSnapshots',
  'restoreTtlHours',
  'restoreMaxTotalMb'
])

const ALLOWED_THRESHOLD_KEYS = new Set([
  'defaultMountPct',
  'mounts',
  'memAvailPct',
  'loadPerCpu',
  'inodePct',
  'certReportDays',
  'certAlertDays',
  'sshFailures5m'
])

const ALLOWED_MOUNT_THRESHOLD_KEYS = new Set([
  'warnPct',
  'badPct',
  'inodeWarnPct',
  'inodeBadPct'
])

const ALLOWED_CONTAINER_KEYS = new Set(['name', 'label', 'required', 'restartWarnDelta'])
const ALLOWED_HTTP_PROBE_KEYS = new Set(['id', 'label', 'url', 'expectStatus', 'timeoutMs'])
const ALLOWED_EXTERNAL_DB_KEYS = new Set([
  'id',
  'label',
  'dbPath',
  'table',
  'tsColumn',
  'signalColumn',
  'stateColumn',
  'valueColumn',
  'staleAfterSec'
])
const ALLOWED_SUPERVISOR_KEYS = new Set([
  'id',
  'label',
  'container',
  'socketPath',
  'expectedPrograms',
  'taskDir',
  'maxTaskAgeSec'
])
const ALLOWED_VAULT_KEYS = new Set([
  'id',
  'label',
  'engine',
  'role',
  'provider',
  'metadataPath',
  'catalogDbDir',
  'statusFile',
  'staleAfterSec',
  'readOnly'
])

const VALID_ENGINES = new Set<BackupEngine>(['restic', 'duplicity-legacy'])
const VALID_PROVIDERS = new Set<VaultProvider>([
  'local',
  'baidu',
  'google-drive',
  's3',
  'rclone'
])

// ---------------------------------------------------------------------------
// Zero-Dependency Strict YAML Subset Parser (Also Accepts JSON)
// ---------------------------------------------------------------------------

interface YamlLine {
  lineNo: number
  indent: number
  text: string
}

export function parseProfileYaml(source: string): unknown {
  if (typeof source !== 'string') {
    throw new Error('Profile input must be a string')
  }
  const trimmed = source.trim()
  if (trimmed === '') {
    return {}
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return JSON.parse(trimmed)
  }

  const lines = tokenizeYamlLines(source)
  if (lines.length === 0) {
    return {}
  }
  const [value, nextIndex] = parseBlock(lines, 0, lines[0].indent)
  if (nextIndex < lines.length) {
    throw new Error(`YAML syntax error at line ${lines[nextIndex].lineNo}: unexpected trailing content`)
  }
  return value
}

function tokenizeYamlLines(source: string): YamlLine[] {
  const rawLines = source.replace(/\r\n/g, '\n').split('\n')
  const out: YamlLine[] = []
  let startedDocument = false
  let endedDocument = false
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]
    if (raw.includes('\t')) {
      throw new Error(`YAML syntax error at line ${i + 1}: tab indentation is not allowed`)
    }
    const stripped = stripComment(raw)
    if (stripped.trim() === '') continue
    const indent = stripped.length - stripped.trimStart().length
    const text = stripped.trim()
    if (endedDocument) throw new Error(`Unexpected YAML content after document end at line ${i + 1}`)
    if (text === '---') {
      if (startedDocument || out.length > 0 || indent !== 0) throw new Error(`Unexpected YAML document at line ${i + 1}`)
      startedDocument = true
      continue
    }
    if (text === '...') {
      endedDocument = true
      continue
    }
    out.push({ lineNo: i + 1, indent, text })
  }
  return out
}

function stripComment(line: string): string {
  let quote: "'" | '"' | null = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote === "'") {
      if (ch === "'" && line[i + 1] === "'") {
        i++
      } else if (ch === "'") {
        quote = null
      }
      continue
    }
    if (quote === '"') {
      if (ch === '\\') {
        i++
      } else if (ch === '"') {
        quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '#' && (i === 0 || line[i - 1] === ' ')) {
      return line.slice(0, i)
    }
  }
  return line
}

function parseBlock(lines: YamlLine[], start: number, indent: number): [unknown, number] {
  const first = lines[start]
  if (!first) return [null, start]
  if (first.indent < indent) return [null, start]
  if (isSeqItem(first.text)) {
    return parseSequence(lines, start, first.indent)
  }
  return parseMapping(lines, start, first.indent)
}

function isSeqItem(text: string): boolean {
  return text === '-' || text.startsWith('- ')
}

function parseSequence(lines: YamlLine[], start: number, indent: number): [unknown[], number] {
  const arr: unknown[] = []
  let i = start
  while (i < lines.length) {
    const line = lines[i]
    if (line.indent < indent) break
    if (line.indent > indent) {
      throw new Error(`YAML indentation error at line ${line.lineNo}`)
    }
    if (!isSeqItem(line.text)) break

    const rest = line.text === '-' ? '' : line.text.slice(2).trim()
    if (rest === '') {
      i++
      if (i < lines.length && lines[i].indent > indent) {
        const [item, next] = parseBlock(lines, i, lines[i].indent)
        arr.push(item)
        i = next
      } else {
        arr.push(null)
      }
      continue
    }

    const colonIdx = findMappingColon(rest)
    if (colonIdx !== -1) {
      // Inline mapping item starting on the same line as `- `
      const itemIndent = indent + 2
      const synthetic: YamlLine = { lineNo: line.lineNo, indent: itemIndent, text: rest }
      const subLines: YamlLine[] = [synthetic]
      i++
      while (i < lines.length && lines[i].indent >= itemIndent) {
        subLines.push(lines[i])
        i++
      }
      const [obj, consumed] = parseMapping(subLines, 0, itemIndent)
      if (consumed < subLines.length) {
        throw new Error(`YAML syntax error at line ${subLines[consumed].lineNo}`)
      }
      arr.push(obj)
      continue
    }

    arr.push(parseScalarOrFlow(rest, line.lineNo))
    i++
  }
  return [arr, i]
}

function parseMapping(
  lines: YamlLine[],
  start: number,
  indent: number
): [Record<string, unknown>, number] {
  const obj: Record<string, unknown> = Object.create(null)
  let i = start
  while (i < lines.length) {
    const line = lines[i]
    if (line.indent < indent) break
    if (line.indent > indent) {
      throw new Error(`YAML indentation error at line ${line.lineNo}`)
    }
    if (isSeqItem(line.text)) break

    const colonIdx = findMappingColon(line.text)
    if (colonIdx === -1) {
      throw new Error(`YAML syntax error at line ${line.lineNo}: expected "key: value"`)
    }
    const rawKey = line.text.slice(0, colonIdx).trim()
    const key = parseMappingKey(rawKey, line.lineNo)
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      throw new Error(`YAML duplicate key "${key}" at line ${line.lineNo}`)
    }

    const rawValue = line.text.slice(colonIdx + 1).trim()
    if (rawValue !== '') {
      obj[key] = parseScalarOrFlow(rawValue, line.lineNo)
      i++
      continue
    }

    i++
    if (i < lines.length && lines[i].indent > indent) {
      const [child, next] = parseBlock(lines, i, lines[i].indent)
      obj[key] = child
      i = next
    } else {
      obj[key] = null
    }
  }
  return [obj, i]
}

function findMappingColon(text: string): number {
  let quote: "'" | '"' | null = null
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote === "'") {
      if (ch === "'" && text[i + 1] === "'") i++
      else if (ch === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (ch === '\\') i++
      else if (ch === '"') quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '[' || ch === '{') {
      depth++
      continue
    }
    if (ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1)
      continue
    }
    if (depth === 0 && ch === ':' && (i === text.length - 1 || text[i + 1] === ' ')) {
      return i
    }
  }
  return -1
}

function parseMappingKey(rawKey: string, lineNo: number): string {
  if (rawKey === '') {
    throw new Error(`YAML syntax error at line ${lineNo}: empty mapping key`)
  }
  if (
    (rawKey.startsWith('"') && rawKey.endsWith('"')) ||
    (rawKey.startsWith("'") && rawKey.endsWith("'"))
  ) {
    return unquoteString(rawKey, lineNo)
  }
  if (rawKey.startsWith('&') || rawKey.startsWith('*') || rawKey.startsWith('!')) {
    throw new Error(`YAML anchors, aliases, and tags are forbidden (line ${lineNo})`)
  }
  return rawKey
}

function parseScalarOrFlow(raw: string, lineNo: number): unknown {
  if (raw.startsWith('&') || raw.startsWith('*') || raw.startsWith('!')) {
    throw new Error(`YAML anchors, aliases, and tags are forbidden (line ${lineNo})`)
  }
  if (raw.startsWith('[')) {
    return parseFlowArray(raw, lineNo)
  }
  if (raw.startsWith('{')) {
    return parseFlowObject(raw, lineNo)
  }
  if (
    (raw.startsWith('"') && raw.endsWith('"')) ||
    (raw.startsWith("'") && raw.endsWith("'"))
  ) {
    return unquoteString(raw, lineNo)
  }
  if (raw.startsWith('"') || raw.startsWith("'")) throw new Error(`Unterminated YAML quote at line ${lineNo}`)
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (raw === 'null' || raw === '~') return null
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw)) {
    return Number(raw)
  }
  return raw
}

function parseFlowArray(raw: string, lineNo: number): unknown[] {
  if (!raw.endsWith(']')) {
    throw new Error(`YAML syntax error at line ${lineNo}: unterminated flow array`)
  }
  const inner = raw.slice(1, -1).trim()
  if (inner === '') return []
  return splitFlowItems(inner, lineNo).map((item) => parseScalarOrFlow(item, lineNo))
}

function parseFlowObject(raw: string, lineNo: number): Record<string, unknown> {
  if (!raw.endsWith('}')) {
    throw new Error(`YAML syntax error at line ${lineNo}: unterminated flow object`)
  }
  const inner = raw.slice(1, -1).trim()
  if (inner === '') return {}
  const obj: Record<string, unknown> = Object.create(null)
  for (const part of splitFlowItems(inner, lineNo)) {
    const colon = findMappingColon(part)
    if (colon === -1) {
      throw new Error(`YAML syntax error at line ${lineNo}: invalid flow entry "${part}"`)
    }
    const key = parseMappingKey(part.slice(0, colon).trim(), lineNo)
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      throw new Error(`YAML duplicate key "${key}" at line ${lineNo}`)
    }
    const val = part.slice(colon + 1).trim()
    obj[key] = parseScalarOrFlow(val, lineNo)
  }
  return obj
}

function splitFlowItems(inner: string, lineNo: number): string[] {
  const parts: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let depth = 0
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (quote === "'") {
      current += ch
      if (ch === "'" && inner[i + 1] === "'") {
        current += inner[++i]
      } else if (ch === "'") {
        quote = null
      }
      continue
    }
    if (quote === '"') {
      current += ch
      if (ch === '\\' && i + 1 < inner.length) {
        current += inner[++i]
      } else if (ch === '"') {
        quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === '[' || ch === '{') {
      depth++
      current += ch
      continue
    }
    if (ch === ']' || ch === '}') {
      depth--
      if (depth < 0) {
        throw new Error(`YAML syntax error at line ${lineNo}: mismatched closing bracket`)
      }
      current += ch
      continue
    }
    if (ch === ',' && depth === 0) {
      parts.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (quote !== null || depth !== 0) {
    throw new Error(`YAML syntax error at line ${lineNo}: unclosed flow structure`)
  }
  if (current.trim() !== '') {
    parts.push(current.trim())
  }
  return parts
}

function unquoteString(raw: string, lineNo: number): string {
  if (raw.startsWith("'")) {
    return raw.slice(1, -1).replace(/''/g, "'")
  }
  try {
    return JSON.parse(raw) as string
  } catch {
    throw new Error(`YAML syntax error at line ${lineNo}: invalid double-quoted string`)
  }
}

// ---------------------------------------------------------------------------
// Strict Profile Schema Validator
// ---------------------------------------------------------------------------

export function validateProfile(raw: unknown): OpsProfile {
  const obj = assertPlainObject(raw, 'profile')
  assertAllowedKeys(obj, ALLOWED_TOP_KEYS, 'profile')

  if (obj.schemaVersion !== undefined && obj.schemaVersion !== 1) {
    throw new Error(`profile.schemaVersion must be 1, got ${String(obj.schemaVersion)}`)
  }

  const hostId =
    obj.hostId === undefined ? undefined : assertIdentifier(obj.hostId, 'profile.hostId')
  const timezone =
    obj.timezone === undefined ? 'Asia/Shanghai' : assertSafeString(obj.timezone, 'profile.timezone', 64)
  const dailyReportHour =
    obj.dailyReportHour === undefined
      ? 7
      : assertIntegerRange(obj.dailyReportHour, 'profile.dailyReportHour', 0, 23)
  const sampleIntervalSec =
    obj.sampleIntervalSec === undefined
      ? 60
      : assertIntegerRange(obj.sampleIntervalSec, 'profile.sampleIntervalSec', 15, 3600)

  const storage = validateStorage(obj.storage)
  if (obj.ignoreFailedUnits !== undefined && !Array.isArray(obj.ignoreFailedUnits)) {
    throw new Error('profile.ignoreFailedUnits must be an array')
  }
  const ignoreFailedUnits = obj.ignoreFailedUnits?.map(validateUnitName)
  const watchDirs = validateWatchDirs(obj.watchDirs)
  const thresholds = validateThresholds(obj.thresholds)
  const containers = validateContainers(obj.containers)
  const httpProbes = validateHttpProbes(obj.httpProbes)
  const caddyfilePath =
    obj.caddyfilePath === undefined
      ? undefined
      : assertAbsPath(obj.caddyfilePath, 'profile.caddyfilePath')
  const externalSampleDbs = validateExternalSampleDbs(obj.externalSampleDbs)
  const supervisorChecks = validateSupervisorChecks(obj.supervisorChecks)
  const vaults = validateVaults(obj.vaults)

  return {
    schemaVersion: 1,
    ...(hostId !== undefined ? { hostId } : {}),
    timezone,
    dailyReportHour,
    sampleIntervalSec,
    ...(storage !== undefined ? { storage } : {}),
    ...(ignoreFailedUnits !== undefined ? { ignoreFailedUnits } : {}),
    ...(watchDirs !== undefined ? { watchDirs } : {}),
    thresholds,
    containers,
    httpProbes,
    ...(caddyfilePath !== undefined ? { caddyfilePath } : {}),
    externalSampleDbs,
    supervisorChecks,
    vaults
  }
}

function validateStorage(raw: unknown): StorageConfig | undefined {
  if (raw === undefined) return undefined
  const obj = assertPlainObject(raw, 'profile.storage')
  assertAllowedKeys(obj, ALLOWED_STORAGE_KEYS, 'profile.storage')
  const dataDir =
    obj.dataDir === undefined ? undefined : assertAbsPath(obj.dataDir, 'profile.storage.dataDir')
  const catalogMaxSnapshots =
    obj.catalogMaxSnapshots === undefined
      ? undefined
      : assertIntegerRange(obj.catalogMaxSnapshots, 'profile.storage.catalogMaxSnapshots', 1, 100)
  const restoreTtlHours =
    obj.restoreTtlHours === undefined
      ? undefined
      : assertIntegerRange(obj.restoreTtlHours, 'profile.storage.restoreTtlHours', 1, 720)
  const restoreMaxTotalMb =
    obj.restoreMaxTotalMb === undefined
      ? undefined
      : assertIntegerRange(obj.restoreMaxTotalMb, 'profile.storage.restoreMaxTotalMb', 64, 1024 * 1024)
  return {
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(catalogMaxSnapshots !== undefined ? { catalogMaxSnapshots } : {}),
    ...(restoreTtlHours !== undefined ? { restoreTtlHours } : {}),
    ...(restoreMaxTotalMb !== undefined ? { restoreMaxTotalMb } : {})
  }
}

function validateWatchDirs(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) throw new Error('profile.watchDirs must be an array')
  if (raw.length > 64) throw new Error('profile.watchDirs must contain at most 64 paths')
  return raw.map((item, idx) => assertAbsPath(item, `profile.watchDirs[${idx}]`))
}

export function parseAndValidateProfile(yamlText: string): OpsProfile {
  return validateProfile(parseProfileYaml(yamlText))
}

function validateThresholds(raw: unknown): ThresholdsConfig {
  if (raw === undefined) {
    return {
      defaultMountPct: 85,
      mounts: {},
      memAvailPct: 15,
      loadPerCpu: 2.0,
      inodePct: 85,
      certReportDays: 30,
      certAlertDays: 14,
      sshFailures5m: 20
    }
  }
  const obj = assertPlainObject(raw, 'profile.thresholds')
  assertAllowedKeys(obj, ALLOWED_THRESHOLD_KEYS, 'profile.thresholds')

  const defaultMountPct =
    obj.defaultMountPct === undefined
      ? 85
      : assertNumberRange(obj.defaultMountPct, 'profile.thresholds.defaultMountPct', 1, 99)
  const memAvailPct =
    obj.memAvailPct === undefined
      ? 15
      : assertNumberRange(obj.memAvailPct, 'profile.thresholds.memAvailPct', 1, 95)
  const loadPerCpu =
    obj.loadPerCpu === undefined
      ? 2.0
      : assertNumberRange(obj.loadPerCpu, 'profile.thresholds.loadPerCpu', 0.1, 64)
  const inodePct =
    obj.inodePct === undefined
      ? 85
      : assertNumberRange(obj.inodePct, 'profile.thresholds.inodePct', 1, 99)
  const certReportDays =
    obj.certReportDays === undefined
      ? 30
      : assertIntegerRange(obj.certReportDays, 'profile.thresholds.certReportDays', 1, 365)
  const certAlertDays =
    obj.certAlertDays === undefined
      ? 14
      : assertIntegerRange(obj.certAlertDays, 'profile.thresholds.certAlertDays', 1, 365)

  if (certAlertDays > certReportDays) {
    throw new Error('profile.thresholds.certAlertDays must be <= certReportDays')
  }

  const sshFailures5m =
    obj.sshFailures5m === undefined
      ? 20
      : assertIntegerRange(obj.sshFailures5m, 'profile.thresholds.sshFailures5m', 1, 100000)

  const mounts: Record<string, MountThresholdConfig> = {}
  if (obj.mounts !== undefined) {
    const mountsObj = assertPlainObject(obj.mounts, 'profile.thresholds.mounts')
    for (const [mountPath, cfg] of Object.entries(mountsObj)) {
      checkSecurityKey(mountPath, 'profile.thresholds.mounts')
      assertAbsPath(mountPath, `profile.thresholds.mounts["${mountPath}"]`)
      if (typeof cfg === 'number') {
        mounts[mountPath] = {
          badPct: assertNumberRange(cfg, `profile.thresholds.mounts["${mountPath}"]`, 1, 99)
        }
        continue
      }
      const mObj = assertPlainObject(cfg, `profile.thresholds.mounts["${mountPath}"]`)
      assertAllowedKeys(
        mObj,
        ALLOWED_MOUNT_THRESHOLD_KEYS,
        `profile.thresholds.mounts["${mountPath}"]`
      )
      const badPct = assertNumberRange(
        mObj.badPct,
        `profile.thresholds.mounts["${mountPath}"].badPct`,
        1,
        99
      )
      const warnPct =
        mObj.warnPct === undefined
          ? undefined
          : assertNumberRange(
              mObj.warnPct,
              `profile.thresholds.mounts["${mountPath}"].warnPct`,
              1,
              99
            )
      if (warnPct !== undefined && warnPct >= badPct) {
        throw new Error(`profile.thresholds.mounts["${mountPath}"].warnPct must be < badPct`)
      }
      const inodeWarnPct =
        mObj.inodeWarnPct === undefined
          ? undefined
          : assertNumberRange(
              mObj.inodeWarnPct,
              `profile.thresholds.mounts["${mountPath}"].inodeWarnPct`,
              1,
              99
            )
      const inodeBadPct =
        mObj.inodeBadPct === undefined
          ? undefined
          : assertNumberRange(
              mObj.inodeBadPct,
              `profile.thresholds.mounts["${mountPath}"].inodeBadPct`,
              1,
              99
            )
      if (inodeWarnPct !== undefined && inodeBadPct !== undefined && inodeWarnPct >= inodeBadPct) {
        throw new Error(
          `profile.thresholds.mounts["${mountPath}"].inodeWarnPct must be < inodeBadPct`
        )
      }
      mounts[mountPath] = {
        badPct,
        ...(warnPct !== undefined ? { warnPct } : {}),
        ...(inodeWarnPct !== undefined ? { inodeWarnPct } : {}),
        ...(inodeBadPct !== undefined ? { inodeBadPct } : {})
      }
    }
  }

  return {
    defaultMountPct,
    mounts,
    memAvailPct,
    loadPerCpu,
    inodePct,
    certReportDays,
    certAlertDays,
    sshFailures5m
  }
}

function validateContainers(raw: unknown): ContainerWatchConfig[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error('profile.containers must be an array')
  const seen = new Set<string>()
  return raw.map((item, idx) => {
    const p = `profile.containers[${idx}]`
    const obj = assertPlainObject(item, p)
    assertAllowedKeys(obj, ALLOWED_CONTAINER_KEYS, p)
    const name = assertIdentifier(obj.name, `${p}.name`)
    if (seen.has(name)) throw new Error(`Duplicate container name "${name}" in profile.containers`)
    seen.add(name)
    const label = obj.label === undefined ? undefined : assertSafeString(obj.label, `${p}.label`, 80)
    const required = obj.required === undefined ? true : assertBoolean(obj.required, `${p}.required`)
    const restartWarnDelta =
      obj.restartWarnDelta === undefined
        ? undefined
        : assertIntegerRange(obj.restartWarnDelta, `${p}.restartWarnDelta`, 1, 1000)
    return {
      name,
      required,
      ...(label !== undefined ? { label } : {}),
      ...(restartWarnDelta !== undefined ? { restartWarnDelta } : {})
    }
  })
}

function validateHttpProbes(raw: unknown): HttpProbeConfig[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error('profile.httpProbes must be an array')
  const seen = new Set<string>()
  return raw.map((item, idx) => {
    const p = `profile.httpProbes[${idx}]`
    const obj = assertPlainObject(item, p)
    assertAllowedKeys(obj, ALLOWED_HTTP_PROBE_KEYS, p)
    const id = assertIdentifier(obj.id, `${p}.id`)
    if (seen.has(id)) throw new Error(`Duplicate probe id "${id}" in profile.httpProbes`)
    seen.add(id)
    const label = obj.label === undefined ? undefined : assertSafeString(obj.label, `${p}.label`, 80)
    const url = assertHttpUrl(obj.url, `${p}.url`)
    let expectStatus = [200]
    if (obj.expectStatus !== undefined) {
      if (!Array.isArray(obj.expectStatus) || obj.expectStatus.length === 0) {
        throw new Error(`${p}.expectStatus must be a non-empty array of HTTP status codes`)
      }
      expectStatus = obj.expectStatus.map((code, ci) =>
        assertIntegerRange(code, `${p}.expectStatus[${ci}]`, 100, 599)
      )
    }
    const timeoutMs =
      obj.timeoutMs === undefined
        ? 5000
        : assertIntegerRange(obj.timeoutMs, `${p}.timeoutMs`, 100, 30000)
    return {
      id,
      url,
      expectStatus,
      timeoutMs,
      ...(label !== undefined ? { label } : {})
    }
  })
}

function validateExternalSampleDbs(raw: unknown): ExternalSampleDbConfig[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error('profile.externalSampleDbs must be an array')
  const seen = new Set<string>()
  return raw.map((item, idx) => {
    const p = `profile.externalSampleDbs[${idx}]`
    const obj = assertPlainObject(item, p)
    assertAllowedKeys(obj, ALLOWED_EXTERNAL_DB_KEYS, p)
    const id = assertIdentifier(obj.id, `${p}.id`)
    if (seen.has(id)) throw new Error(`Duplicate externalSampleDb id "${id}"`)
    seen.add(id)
    const label = assertSafeString(obj.label, `${p}.label`, 80)
    const dbPath = assertAbsPath(obj.dbPath, `${p}.dbPath`)
    const table = assertSqlIdent(obj.table, `${p}.table`)
    const tsColumn = assertSqlIdent(obj.tsColumn, `${p}.tsColumn`)
    const signalColumn =
      obj.signalColumn === undefined ? undefined : assertSqlIdent(obj.signalColumn, `${p}.signalColumn`)
    const stateColumn =
      obj.stateColumn === undefined ? undefined : assertSqlIdent(obj.stateColumn, `${p}.stateColumn`)
    const valueColumn =
      obj.valueColumn === undefined ? undefined : assertSqlIdent(obj.valueColumn, `${p}.valueColumn`)
    if ((!signalColumn || !stateColumn) && !valueColumn) {
      throw new Error(`${p} requires either signalColumn+stateColumn or valueColumn`)
    }
    const staleAfterSec =
      obj.staleAfterSec === undefined
        ? 600
        : assertIntegerRange(obj.staleAfterSec, `${p}.staleAfterSec`, 30, 86400 * 7)
    return {
      id,
      label,
      dbPath,
      table,
      tsColumn,
      staleAfterSec,
      ...(signalColumn !== undefined ? { signalColumn } : {}),
      ...(stateColumn !== undefined ? { stateColumn } : {}),
      ...(valueColumn !== undefined ? { valueColumn } : {})
    }
  })
}

function validateSupervisorChecks(raw: unknown): SupervisorCheckConfig[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error('profile.supervisorChecks must be an array')
  const seen = new Set<string>()
  return raw.map((item, idx) => {
    const p = `profile.supervisorChecks[${idx}]`
    const obj = assertPlainObject(item, p)
    assertAllowedKeys(obj, ALLOWED_SUPERVISOR_KEYS, p)
    const id = assertIdentifier(obj.id, `${p}.id`)
    if (seen.has(id)) throw new Error(`Duplicate supervisorCheck id "${id}"`)
    seen.add(id)
    const label = assertSafeString(obj.label, `${p}.label`, 80)
    const container =
      obj.container === undefined ? undefined : assertIdentifier(obj.container, `${p}.container`)
    const socketPath =
      obj.socketPath === undefined ? undefined : assertAbsPath(obj.socketPath, `${p}.socketPath`)
    let expectedPrograms: string[] = []
    if (obj.expectedPrograms !== undefined) {
      if (!Array.isArray(obj.expectedPrograms)) {
        throw new Error(`${p}.expectedPrograms must be an array`)
      }
      expectedPrograms = obj.expectedPrograms.map((prog, pi) =>
        assertIdentifier(prog, `${p}.expectedPrograms[${pi}]`)
      )
    }
    const taskDir =
      obj.taskDir === undefined ? undefined : assertAbsPath(obj.taskDir, `${p}.taskDir`)
    const maxTaskAgeSec =
      obj.maxTaskAgeSec === undefined
        ? undefined
        : assertIntegerRange(obj.maxTaskAgeSec, `${p}.maxTaskAgeSec`, 60, 86400 * 30)
    return {
      id,
      label,
      expectedPrograms,
      ...(container !== undefined ? { container } : {}),
      ...(socketPath !== undefined ? { socketPath } : {}),
      ...(taskDir !== undefined ? { taskDir } : {}),
      ...(maxTaskAgeSec !== undefined ? { maxTaskAgeSec } : {})
    }
  })
}

function validateVaults(raw: unknown): VaultProfileConfig[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error('profile.vaults must be an array')
  const seen = new Set<string>()
  return raw.map((item, idx) => {
    const p = `profile.vaults[${idx}]`
    const obj = assertPlainObject(item, p)
    assertAllowedKeys(obj, ALLOWED_VAULT_KEYS, p)
    const id = assertIdentifier(obj.id, `${p}.id`)
    if (seen.has(id)) throw new Error(`Duplicate vault id "${id}" in profile.vaults`)
    seen.add(id)
    const label = assertSafeString(obj.label, `${p}.label`, 80)
    if (typeof obj.engine !== 'string' || !VALID_ENGINES.has(obj.engine as BackupEngine)) {
      throw new Error(`${p}.engine must be "restic" or "duplicity-legacy"`)
    }
    const engine = obj.engine as BackupEngine
    if (obj.role !== 'local' && obj.role !== 'remote') {
      throw new Error(`${p}.role must be "local" or "remote"`)
    }
    if (typeof obj.provider !== 'string' || !VALID_PROVIDERS.has(obj.provider as VaultProvider)) {
      throw new Error(`${p}.provider must be one of: local, baidu, google-drive, s3, rclone`)
    }
    const provider = obj.provider as VaultProvider
    const metadataPath =
      obj.metadataPath === undefined
        ? undefined
        : assertAbsPath(obj.metadataPath, `${p}.metadataPath`)
    const catalogDbDir =
      obj.catalogDbDir === undefined
        ? undefined
        : assertAbsPath(obj.catalogDbDir, `${p}.catalogDbDir`)
    const statusFile =
      obj.statusFile === undefined ? undefined : assertAbsPath(obj.statusFile, `${p}.statusFile`)
    const staleAfterSec =
      obj.staleAfterSec === undefined
        ? 86400
        : assertIntegerRange(obj.staleAfterSec, `${p}.staleAfterSec`, 300, 86400 * 30)
    const readOnly =
      obj.readOnly === undefined ? false : assertBoolean(obj.readOnly, `${p}.readOnly`)
    return {
      id,
      label,
      engine,
      role: obj.role,
      provider,
      staleAfterSec,
      readOnly,
      ...(metadataPath !== undefined ? { metadataPath } : {}),
      ...(catalogDbDir !== undefined ? { catalogDbDir } : {}),
      ...(statusFile !== undefined ? { statusFile } : {})
    }
  })
}

// ---------------------------------------------------------------------------
// Primitive Assertions
// ---------------------------------------------------------------------------

function assertPlainObject(value: unknown, pathLabel: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${pathLabel} must be an object`)
  }
  return value as Record<string, unknown>
}

function checkSecurityKey(key: string, pathLabel: string): void {
  if (FORBIDDEN_SECURITY_KEYS.has(key.toLowerCase())) {
    throw new Error(
      `Forbidden security/automation key "${key}" at ${pathLabel}: profile.yaml is strictly read-only monitoring config`
    )
  }
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  pathLabel: string
): void {
  for (const key of Object.keys(obj)) {
    checkSecurityKey(key, pathLabel)
    if (!allowed.has(key)) {
      throw new Error(`Unknown key "${key}" at ${pathLabel}`)
    }
  }
}

function assertSafeString(value: unknown, pathLabel: string, maxLen: number): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > maxLen) {
    throw new Error(`${pathLabel} must be a non-empty string (max ${maxLen} chars)`)
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Error(`${pathLabel} must not contain control characters`)
  }
  return value
}

function assertIdentifier(value: unknown, pathLabel: string): string {
  if (typeof value !== 'string' || !SAFE_ID_RE.test(value) || value.includes('..')) {
    throw new Error(`${pathLabel} must be a valid identifier`)
  }
  return value
}

function assertSqlIdent(value: unknown, pathLabel: string): string {
  if (typeof value !== 'string' || !SQL_IDENT_RE.test(value)) {
    throw new Error(`${pathLabel} must be a safe SQL identifier`)
  }
  return value
}

function assertAbsPath(value: unknown, pathLabel: string): string {
  if (
    typeof value !== 'string' ||
    value.length > 512 ||
    CONTROL_CHAR_RE.test(value) ||
    !ABS_PATH_RE.test(value) ||
    value.includes('/../') ||
    value.endsWith('/..') ||
    value.includes('/./') ||
    value.endsWith('/.')
  ) {
    throw new Error(`${pathLabel} must be a safe absolute POSIX path`)
  }
  return value
}

function assertHttpUrl(value: unknown, pathLabel: string): string {
  if (typeof value !== 'string' || value.length > 512 || CONTROL_CHAR_RE.test(value)) {
    throw new Error(`${pathLabel} must be a valid http(s) URL`)
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(`${pathLabel} must be a valid http(s) URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${pathLabel} protocol must be http: or https:`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(`${pathLabel} must not embed credentials in URL`)
  }
  return value
}

function assertBoolean(value: unknown, pathLabel: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`${pathLabel} must be a boolean`)
  }
  return value
}

function assertNumberRange(value: unknown, pathLabel: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${pathLabel} must be a number between ${min} and ${max}`)
  }
  return value
}

function assertIntegerRange(value: unknown, pathLabel: string, min: number, max: number): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new Error(`${pathLabel} must be an integer between ${min} and ${max}`)
  }
  return value
}
