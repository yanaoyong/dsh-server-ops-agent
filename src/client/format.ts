import type { HealthState, ResourceSamplePoint } from '../shared/protocol.js'

const SHANGHAI_TZ = 'Asia/Shanghai'

export function formatShortServerId(serverId: string, maxLen = 12): string {
  if (!serverId) return ''
  return serverId.length > maxLen ? `${serverId.slice(0, maxLen)}…` : serverId
}

export function relativeParentPath(entryPath: string, currentPath: string): string | null {
  if (!entryPath) return null
  const prefix = currentPath ? `${currentPath}/` : ''
  const rel = prefix && entryPath.startsWith(prefix) ? entryPath.slice(prefix.length) : entryPath
  const lastSlash = rel.lastIndexOf('/')
  return lastSlash > 0 ? rel.slice(0, lastSlash) : null
}

export function formatBytes(bytes: number | null | undefined, digits = 1): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—'
  const abs = Math.abs(bytes)
  const sign = bytes < 0 ? '-' : ''
  if (abs < 1024) return `${sign}${Math.round(abs)} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  let value = abs / 1024
  let idx = 0
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024
    idx++
  }
  return `${sign}${value.toFixed(value >= 100 ? 0 : digits)} ${units[idx]}`
}

export function formatDelta24h(deltaBytes: number | null | undefined, lowConfidence = false): {
  label: string
  tone: 'up' | 'down' | 'flat' | 'unknown'
} {
  if (deltaBytes === null || deltaBytes === undefined || !Number.isFinite(deltaBytes)) {
    return { label: '采样不足', tone: 'unknown' }
  }
  const mb = deltaBytes / (1024 * 1024)
  if (!lowConfidence && Math.abs(mb) < 50) {
    return { label: '平稳', tone: 'flat' }
  }
  if (deltaBytes > 0) {
    return { label: `+${formatBytes(deltaBytes)} ↑`, tone: 'up' }
  }
  return { label: `${formatBytes(deltaBytes)} ↓`, tone: 'down' }
}

export function formatPercent(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return `${value.toFixed(digits)}%`
}

export function formatDaysLeft(days: number | null | undefined, volatile = false): string {
  if (volatile) return '波动较大 · 暂无趋势预估'
  if (days === null || days === undefined || !Number.isFinite(days)) return '暂无增长预估'
  if (days < 1) return '预计不足 1 天写满'
  if (days > 365) return '预计 >365 天'
  return `预计 ${days < 10 ? days.toFixed(1) : Math.round(days)} 天`
}

export function formatUptime(sec: number | null | undefined): string {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return '—'
  const days = Math.floor(sec / 86400)
  const hours = Math.floor((sec % 86400) / 3600)
  const mins = Math.floor((sec % 3600) / 60)
  if (days > 0) return `${days} 天 ${hours} 小时`
  if (hours > 0) return `${hours} 小时 ${mins} 分钟`
  return `${Math.max(1, mins)} 分钟`
}

export function formatRelativeTime(tsSec: number | null | undefined, nowSec = Math.floor(Date.now() / 1000)): string {
  if (!tsSec || !Number.isFinite(tsSec)) return '未知'
  const diff = nowSec - tsSec
  if (diff < 0) return '刚刚'
  if (diff < 60) return `${Math.max(1, Math.round(diff))} 秒前`
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`
  return `${Math.floor(diff / 86400)} 天前`
}

function shanghaiParts(tsSec: number): Record<string, string> {
  const formatter = new Intl.DateTimeFormat('zh-CN', {
    timeZone: SHANGHAI_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  })
  const out: Record<string, string> = {}
  for (const part of formatter.formatToParts(new Date(tsSec * 1000))) {
    out[part.type] = part.value
  }
  return out
}

export function formatBeijingDate(tsSec: number): string {
  const p = shanghaiParts(tsSec)
  return `${p.year}-${p.month}-${p.day}`
}

export function formatBeijingTime(tsSec: number): string {
  const p = shanghaiParts(tsSec)
  return `${p.hour}:${p.minute}`
}

export function formatBeijingDateTime(tsSec: number | null | undefined): string {
  if (!tsSec || !Number.isFinite(tsSec)) return '—'
  const p = shanghaiParts(tsSec)
  return `${p.month}-${p.day} ${p.hour}:${p.minute}`
}

export function formatBeijingFull(tsSec: number | null | undefined): string {
  if (!tsSec || !Number.isFinite(tsSec)) return '—'
  const p = shanghaiParts(tsSec)
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`
}

export function healthLabel(state: HealthState): string {
  switch (state) {
    case 'ok':
      return '正常'
    case 'warn':
      return '需关注'
    case 'bad':
      return '异常'
    default:
      return '未知'
  }
}

export interface SeriesSegment {
  points: Array<{ ts: number; value: number }>
}

/**
 * Splits a time series into contiguous segments so missing-data gaps are never
 * bridged with misleading straight lines.
 */
export function splitSeriesByGaps(
  points: ResourceSamplePoint[],
  accessor: (p: ResourceSamplePoint) => number | undefined,
  gaps: [number, number][],
  maxStepSec: number
): SeriesSegment[] {
  const valid: Array<{ ts: number; value: number }> = []
  for (const p of points) {
    const value = accessor(p)
    if (value !== undefined && Number.isFinite(value)) {
      valid.push({ ts: p.ts, value })
    }
  }
  valid.sort((a, b) => a.ts - b.ts)
  if (valid.length === 0) return []

  const segments: SeriesSegment[] = []
  let current: Array<{ ts: number; value: number }> = [valid[0]]

  for (let i = 1; i < valid.length; i++) {
    const prev = valid[i - 1]
    const next = valid[i]
    const crossesGap = gaps.some(([gStart, gEnd]) => gEnd > prev.ts && gStart < next.ts)
    const exceedsStep = maxStepSec > 0 && next.ts - prev.ts > maxStepSec * 2.5
    if (crossesGap || exceedsStep) {
      segments.push({ points: current })
      current = [next]
    } else {
      current.push(next)
    }
  }
  if (current.length > 0) {
    segments.push({ points: current })
  }
  return segments
}
