import { useId, useMemo, useRef, useState, type MouseEvent } from 'react'
import type { HealthState, ResourceSamplePoint } from '../../shared/protocol.js'
import { formatBeijingDateTime, formatBeijingTime, splitSeriesByGaps } from '../format.js'

export interface TrendSvgChartProps {
  points: ResourceSamplePoint[]
  gaps: [number, number][]
  fromTs: number
  toTs: number
  intervalSec: number
  accessor: (p: ResourceSamplePoint) => number | undefined
  unit?: string
  tooltipUnit?: string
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

type HoverState =
  | { kind: 'point'; ts: number; value: number; x: number; y: number }
  | { kind: 'gap'; startTs: number; endTs: number; x: number }
  | null

export function TrendSvgChart({
  points,
  gaps,
  fromTs,
  toTs,
  intervalSec,
  accessor,
  unit = '%',
  tooltipUnit,
  minY = 0,
  maxY,
  thresholdY,
  tone = 'business',
  height = 128,
  ariaLabel
}: TrendSvgChartProps) {
  const uid = useId().replace(/:/g, '')
  const svgRef = useRef<SVGSVGElement | null>(null)
  const [hover, setHover] = useState<HoverState>(null)

  const width = 420
  const padL = 38
  const padR = 10
  const padT = 10
  const padB = 22
  const innerW = width - padL - padR
  const innerH = height - padT - padB

  const segments = useMemo(
    () => splitSeriesByGaps(points, accessor, gaps, intervalSec),
    [points, accessor, gaps, intervalSec]
  )
  const flatPoints = useMemo(
    () => segments.flatMap((s) => s.points),
    [segments]
  )
  const allValues = flatPoints.map((pt) => pt.value)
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
  const formatTooltipValue = (v: number) => {
    const suffix = tooltipUnit ?? unit
    if (suffix === '%') return `${v.toFixed(1)}%`
    const numStr = v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : `${Math.round(v)}`
    return suffix ? `${numStr} ${suffix}` : numStr
  }

  function handleMouseMove(e: MouseEvent<SVGSVGElement>) {
    const svg = svgRef.current
    if (!svg) return
    const rect = svg.getBoundingClientRect()
    if (rect.width <= 0) return

    const viewX = ((e.clientX - rect.left) / rect.width) * width
    if (viewX < padL - 6 || viewX > width - padR + 6) {
      setHover(null)
      return
    }
    const clampedX = Math.max(padL, Math.min(width - padR, viewX))
    const hoverTs = fromTs + ((clampedX - padL) / innerW) * spanT

    // Check if pointer is inside an explicit missing-data gap band
    for (const [gStart, gEnd] of gaps) {
      if (hoverTs >= gStart && hoverTs <= gEnd) {
        setHover({ kind: 'gap', startTs: gStart, endTs: gEnd, x: clampedX })
        return
      }
    }

    if (flatPoints.length === 0) {
      setHover(null)
      return
    }

    // Binary search nearest valid sample point by timestamp
    let lo = 0
    let hi = flatPoints.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (flatPoints[mid].ts < hoverTs) lo = mid + 1
      else hi = mid
    }
    let best = flatPoints[lo]
    if (lo > 0 && Math.abs(flatPoints[lo - 1].ts - hoverTs) < Math.abs(best.ts - hoverTs)) {
      best = flatPoints[lo - 1]
    }
    const bestX = xOf(best.ts)
    const bestY = yOf(best.value)
    setHover({ kind: 'point', ts: best.ts, value: best.value, x: bestX, y: bestY })
  }

  const tooltipLeftPct = hover ? Math.min(92, Math.max(8, (hover.x / width) * 100)) : 50
  const tooltipAlignClass =
    tooltipLeftPct > 68 ? 'is-align-right' : tooltipLeftPct < 32 ? 'is-align-left' : 'is-align-center'

  return (
    <div className="ops-chart-wrap" onMouseLeave={() => setHover(null)}>
      {hover && (
        <div
          className={`ops-chart-tooltip ${tooltipAlignClass}`}
          style={{ left: `${tooltipLeftPct.toFixed(1)}%` }}
          role="status"
          aria-live="polite"
        >
          {hover.kind === 'point' ? (
            <>
              <span className="ops-chart-tooltip-time ops-tabular">{formatBeijingDateTime(hover.ts)}</span>
              <strong className="ops-chart-tooltip-val ops-tabular">{formatTooltipValue(hover.value)}</strong>
            </>
          ) : (
            <>
              <span className="ops-chart-tooltip-time ops-tabular">
                {formatBeijingTime(hover.startTs)} – {formatBeijingTime(hover.endTs)}
              </span>
              <strong className="ops-chart-tooltip-val">采样缺测区间</strong>
            </>
          )}
        </div>
      )}

      <svg
        ref={svgRef}
        className="ops-svg-chart is-interactive"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={ariaLabel}
        preserveAspectRatio="none"
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setHover(null)}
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

        {/* Interactive hover crosshair & active point marker */}
        {hover && (
          <g className="ops-chart-hover" pointerEvents="none">
            <line
              x1={hover.x}
              y1={padT}
              x2={hover.x}
              y2={padT + innerH}
              stroke="var(--dsw-alias-border-l3, rgba(100,116,139,0.55))"
              strokeWidth="1"
              strokeDasharray="3 2"
            />
            {hover.kind === 'point' && (
              <circle
                cx={hover.x}
                cy={hover.y}
                r="3.8"
                fill={strokeColor}
                stroke="var(--dsw-alias-bg-base, #ffffff)"
                strokeWidth="1.6"
              />
            )}
          </g>
        )}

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
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const max = Math.max(1, ...buckets)
  const w = 240
  const h = 42
  const gap = 2
  const barW = (w - gap * (buckets.length - 1)) / buckets.length

  const hoverLeftPct =
    hoverIdx !== null ? Math.min(92, Math.max(8, ((hoverIdx + 0.5) / buckets.length) * 100)) : 50
  const hoverAlignClass =
    hoverLeftPct > 68 ? 'is-align-right' : hoverLeftPct < 32 ? 'is-align-left' : 'is-align-center'
  const hoursAgo = hoverIdx !== null ? buckets.length - 1 - hoverIdx : 0

  return (
    <div className="ops-chart-wrap ops-ssh-chart-wrap" onMouseLeave={() => setHoverIdx(null)}>
      {hoverIdx !== null && (
        <div
          className={`ops-chart-tooltip ${hoverAlignClass}`}
          style={{ left: `${hoverLeftPct.toFixed(1)}%` }}
          role="status"
          aria-live="polite"
        >
          <span className="ops-chart-tooltip-time">
            {hoursAgo === 0 ? '最近 1 小时' : `${hoursAgo} 小时前`}
          </span>
          <strong className="ops-chart-tooltip-val ops-tabular">{buckets[hoverIdx]} 次</strong>
        </div>
      )}
      <svg
        className="ops-ssh-bars is-interactive"
        viewBox={`0 0 ${w} ${h}`}
        role="img"
        aria-label="近 24 小时异常 SSH 尝试分布"
      >
        {buckets.map((count, i) => {
          const barH = count > 0 ? Math.max(4, (count / max) * (h - 6)) : 2
          const y = h - barH
          const high = count >= 20
          const isHovered = hoverIdx === i
          const fill =
            count === 0
              ? 'var(--dsw-alias-border-l2, rgba(0,0,0,0.1))'
              : high
                ? 'var(--dsw-alias-state-error-primary, #ec1313)'
                : 'var(--dsw-alias-state-warn-primary, #f59e0b)'
          return (
            <g
              key={i}
              onMouseEnter={() => setHoverIdx(i)}
              onMouseLeave={() => setHoverIdx((prev) => (prev === i ? null : prev))}
            >
              {/* Full-height transparent hit target for easy hover even on 0-count bars */}
              <rect
                x={i * (barW + gap)}
                y={0}
                width={Math.max(2, barW) + gap}
                height={h}
                fill="transparent"
              />
              <rect
                x={i * (barW + gap)}
                y={y}
                width={Math.max(2, barW)}
                height={barH}
                rx="1.5"
                fill={fill}
                opacity={hoverIdx === null || isHovered ? 1 : 0.45}
              >
                <title>{`第 ${i + 1} 小时：${count} 次`}</title>
              </rect>
            </g>
          )
        })}
      </svg>
    </div>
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
