import { useId } from 'react'
import type { HealthState, ResourceSamplePoint } from '../../shared/protocol.js'
import { formatBeijingTime, splitSeriesByGaps } from '../format.js'

export interface TrendSvgChartProps {
  points: ResourceSamplePoint[]
  gaps: [number, number][]
  fromTs: number
  toTs: number
  intervalSec: number
  accessor: (p: ResourceSamplePoint) => number | undefined
  unit?: string
  minY?: number
  maxY?: number
  thresholdY?: number
  tone?: 'business' | 'success' | 'warn' | 'error'
  height?: number
  ariaLabel: string
}

const TONE_VAR: Record<NonNullable<TrendSvgChartProps['tone']>, string> = {
  business: 'var(--dsw-alias-link, #4176e6)',
  success: 'var(--dsw-alias-state-success-primary, #22c55e)',
  warn: 'var(--dsw-alias-state-warn-primary, #f59e0b)',
  error: 'var(--dsw-alias-state-error-primary, #ec1313)'
}

export function TrendSvgChart({
  points,
  gaps,
  fromTs,
  toTs,
  intervalSec,
  accessor,
  unit = '%',
  minY = 0,
  maxY,
  thresholdY,
  tone = 'business',
  height = 128,
  ariaLabel
}: TrendSvgChartProps) {
  const uid = useId().replace(/:/g, '')
  const width = 420
  const padL = 38
  const padR = 10
  const padT = 10
  const padB = 22
  const innerW = width - padL - padR
  const innerH = height - padT - padB

  const segments = splitSeriesByGaps(points, accessor, gaps, intervalSec)
  const allValues = segments.flatMap((s) => s.points.map((pt) => pt.value))
  const computedMax =
    maxY ??
    Math.max(
      thresholdY ? thresholdY * 1.1 : 1,
      allValues.length > 0 ? Math.max(...allValues) * 1.15 : 100
    )
  const computedMin = Math.min(minY, allValues.length > 0 ? Math.min(...allValues) : minY)
  const spanY = Math.max(0.01, computedMax - computedMin)
  const spanT = Math.max(1, toTs - fromTs)

  const xOf = (ts: number) => padL + ((Math.max(fromTs, Math.min(toTs, ts)) - fromTs) / spanT) * innerW
  const yOf = (val: number) => padT + innerH - ((Math.max(computedMin, Math.min(computedMax, val)) - computedMin) / spanY) * innerH

  const strokeColor = TONE_VAR[tone]
  const yMid = (computedMin + computedMax) / 2
  const formatY = (v: number) => (unit === '%' ? `${Math.round(v)}%` : v < 10 ? v.toFixed(1) : `${Math.round(v)}`)

  return (
    <div className="ops-chart-wrap">
      <svg
        className="ops-svg-chart"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={ariaLabel}
        preserveAspectRatio="none"
      >
        <defs>
          <linearGradient id={`area-${uid}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={strokeColor} stopOpacity="0.22" />
            <stop offset="100%" stopColor={strokeColor} stopOpacity="0.01" />
          </linearGradient>
          <pattern
            id={`gap-hatch-${uid}`}
            width="6"
            height="6"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <line
              x1="0"
              y1="0"
              x2="0"
              y2="6"
              stroke="var(--dsw-alias-border-l3, rgba(128,128,128,0.28))"
              strokeWidth="2"
            />
          </pattern>
        </defs>

        {/* Horizontal grid lines */}
        {[computedMin, yMid, computedMax].map((tick, idx) => {
          const y = yOf(tick)
          return (
            <g key={idx}>
              <line
                x1={padL}
                y1={y}
                x2={width - padR}
                y2={y}
                stroke="var(--dsw-alias-border-l1, rgba(0,0,0,0.06))"
                strokeWidth="1"
              />
              <text
                x={padL - 6}
                y={y + 3.5}
                textAnchor="end"
                className="ops-chart-tick"
              >
                {formatY(tick)}
              </text>
            </g>
          )
        })}

        {/* Missing-data gap bands (honest hatched gray blocks, never bridged) */}
        {gaps.map(([gStart, gEnd], idx) => {
          const x1 = xOf(gStart)
          const x2 = xOf(gEnd)
          const w = Math.max(4, x2 - x1)
          return (
            <g key={`gap-${idx}`} className="ops-chart-gap-band">
              <rect
                x={x1}
                y={padT}
                width={w}
                height={innerH}
                fill={`url(#gap-hatch-${uid})`}
                opacity="0.7"
              />
              <rect
                x={x1}
                y={padT}
                width={w}
                height={innerH}
                fill="var(--dsw-alias-bg-module-platform, rgba(140,145,155,0.14))"
                opacity="0.45"
                stroke="var(--dsw-alias-border-l3, rgba(128,128,128,0.3))"
                strokeDasharray="3 3"
                strokeWidth="1"
              />
            </g>
          )
        })}

        {/* Optional threshold line */}
        {thresholdY !== undefined && thresholdY >= computedMin && thresholdY <= computedMax && (
          <line
            x1={padL}
            y1={yOf(thresholdY)}
            x2={width - padR}
            y2={yOf(thresholdY)}
            stroke="var(--dsw-alias-state-warn-primary, #f59e0b)"
            strokeWidth="1.2"
            strokeDasharray="4 3"
          />
        )}

        {/* Disconnected data segments (never connect across missing-data gaps) */}
        {segments.map((seg, idx) => {
          if (seg.points.length === 1) {
            const pt = seg.points[0]
            return (
              <circle
                key={`pt-${idx}`}
                cx={xOf(pt.ts)}
                cy={yOf(pt.value)}
                r="3"
                fill={strokeColor}
              />
            )
          }
          const linePath = seg.points
            .map((pt, i) => `${i === 0 ? 'M' : 'L'} ${xOf(pt.ts).toFixed(1)} ${yOf(pt.value).toFixed(1)}`)
            .join(' ')
          const first = seg.points[0]
          const last = seg.points[seg.points.length - 1]
          const areaPath = `${linePath} L ${xOf(last.ts).toFixed(1)} ${(padT + innerH).toFixed(1)} L ${xOf(first.ts).toFixed(1)} ${(padT + innerH).toFixed(1)} Z`
          return (
            <g key={`seg-${idx}`}>
              <path d={areaPath} fill={`url(#area-${uid})`} />
              <path
                d={linePath}
                fill="none"
                stroke={strokeColor}
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>
          )
        })}

        {/* X axis timestamps */}
        <text x={padL} y={height - 5} textAnchor="start" className="ops-chart-tick">
          {formatBeijingTime(fromTs)}
        </text>
        <text x={padL + innerW / 2} y={height - 5} textAnchor="middle" className="ops-chart-tick">
          {formatBeijingTime(Math.round((fromTs + toTs) / 2))}
        </text>
        <text x={width - padR} y={height - 5} textAnchor="end" className="ops-chart-tick">
          {formatBeijingTime(toTs)}
        </text>
      </svg>

      {gaps.length > 0 && (
        <div className="ops-chart-legend">
          <span className="ops-gap-swatch" aria-hidden="true" />
          <span>灰纹区间表示采样缺测（共 {gaps.length} 段），不以直线插值补全</span>
        </div>
      )}
    </div>
  )
}

export function MiniSparkline({
  values,
  tone = 'business',
  ariaLabel
}: {
  values?: number[]
  tone?: 'business' | 'success' | 'warn' | 'error'
  ariaLabel: string
}) {
  if (!values || values.length < 2) {
    return <span className="ops-spark-empty">采样积累中</span>
  }
  const w = 132
  const h = 34
  const pad = 3
  const min = Math.min(...values)
  const max = Math.max(...values)
  const span = Math.max(0.01, max - min)
  const color = TONE_VAR[tone]

  const pts = values.map((v, i) => {
    const x = pad + (i / (values.length - 1)) * (w - pad * 2)
    const y = pad + (h - pad * 2) - ((v - min) / span) * (h - pad * 2)
    return { x, y }
  })

  const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ')
  const area = `${d} L ${pts[pts.length - 1].x.toFixed(1)} ${h - pad} L ${pts[0].x.toFixed(1)} ${h - pad} Z`

  return (
    <svg className="ops-sparkline" viewBox={`0 0 ${w} ${h}`} role="img" aria-label={ariaLabel}>
      <path d={area} fill={color} opacity="0.12" />
      <path d={d} fill="none" stroke={color} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function SshMiniBarChart({ hourly }: { hourly: number[] }) {
  const buckets = hourly.length > 0 ? hourly.slice(-24) : new Array(24).fill(0)
  const max = Math.max(1, ...buckets)
  const w = 240
  const h = 42
  const gap = 2
  const barW = (w - gap * (buckets.length - 1)) / buckets.length

  return (
    <svg
      className="ops-ssh-bars"
      viewBox={`0 0 ${w} ${h}`}
      role="img"
      aria-label="近 24 小时异常 SSH 尝试分布"
    >
      {buckets.map((count, i) => {
        const barH = count > 0 ? Math.max(4, (count / max) * (h - 6)) : 2
        const y = h - barH
        const high = count >= 20
        const fill =
          count === 0
            ? 'var(--dsw-alias-border-l2, rgba(0,0,0,0.1))'
            : high
              ? 'var(--dsw-alias-state-error-primary, #ec1313)'
              : 'var(--dsw-alias-state-warn-primary, #f59e0b)'
        return (
          <rect
            key={i}
            x={i * (barW + gap)}
            y={y}
            width={Math.max(2, barW)}
            height={barH}
            rx="1.5"
            fill={fill}
          >
            <title>{`第 ${i + 1} 小时：${count} 次`}</title>
          </rect>
        )
      })}
    </svg>
  )
}

export function CapacityMeter({
  usedPct,
  thresholdPct,
  status
}: {
  usedPct: number
  thresholdPct?: number
  status: HealthState
}) {
  const clamped = Math.max(0, Math.min(100, usedPct))
  const barClass =
    status === 'bad'
      ? 'ops-meter-fill is-bad'
      : status === 'warn'
        ? 'ops-meter-fill is-warn'
        : 'ops-meter-fill is-ok'

  return (
    <div className="ops-meter-track" role="progressbar" aria-valuenow={Math.round(clamped)} aria-valuemin={0} aria-valuemax={100}>
      <div className={barClass} style={{ width: `${clamped}%` }} />
      {thresholdPct !== undefined && thresholdPct > 0 && thresholdPct < 100 && (
        <span
          className="ops-meter-threshold"
          style={{ left: `${thresholdPct}%` }}
          title={`告警阈值 ${thresholdPct}%`}
        />
      )}
    </div>
  )
}
