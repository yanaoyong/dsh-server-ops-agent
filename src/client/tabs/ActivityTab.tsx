import { useMemo, useState } from 'react'
import type {
  ActivityFeedItem,
  ActivityKind,
  ActivityListResponse,
  IncidentDetailResponse,
  ReportDetailResponse
} from '../../shared/protocol.js'
import { useApi, useBridgeQuery } from '../hooks.js'
import { formatBeijingDateTime, formatBeijingFull, healthLabel } from '../format.js'

export interface ActivityInitialData {
  activityList?: ActivityListResponse
  incidentDetail?: IncidentDetailResponse
  reportDetail?: ReportDetailResponse
}

export interface ActivityTabProps {
  serverId: string
  initialData?: ActivityInitialData
  initialExpandedId?: string | null
  onOpenAgent: (topic?: string) => void
}

type ActivityFilter = 'all' | 'alert' | 'report'

const FILTER_LABELS: Record<ActivityFilter, string> = {
  all: '全部',
  alert: '告警与故障',
  report: '每日早报'
}

const REPORT_DATE_RE = /\b(\d{4}-\d{2}-\d{2})\b/

function extractReportDateKey(item: ActivityFeedItem): string {
  const fromId = item.id.match(REPORT_DATE_RE)
  if (fromId) return fromId[1]
  const fromTitle = item.title.match(REPORT_DATE_RE)
  return fromTitle ? fromTitle[1] : ''
}

export function ActivityTab({ serverId, initialData, initialExpandedId, onOpenAgent }: ActivityTabProps) {
  const api = useApi()
  const [filter, setFilter] = useState<ActivityFilter>('all')
  const [keyword, setKeyword] = useState('')
  const [expandedId, setExpandedId] = useState<string | null>(
    () =>
      initialExpandedId !== undefined
        ? initialExpandedId
        : (initialData?.incidentDetail?.id ?? initialData?.reportDetail?.id ?? null)
  )
  const [rawOpenIds, setRawOpenIds] = useState<Record<string, boolean>>({})

  const listQuery = useBridgeQuery<ActivityListResponse>(
    `activity:${serverId}:${filter}`,
    () =>
      api.getActivityList(
        { kind: filter === 'all' ? 'all' : (filter as ActivityKind), limit: 50 },
        serverId
      ),
    {
      initialData: filter === 'all' ? initialData?.activityList : undefined,
      staleTimeMs: 15_000
    }
  )

  const items = listQuery.data?.items ?? []

  const filteredItems = useMemo(() => {
    const q = keyword.trim().toLowerCase()
    const matched = items.filter((item) => {
      if (filter !== 'all' && item.kind !== filter) return false
      if (!q) return true
      return (
        item.id.toLowerCase().includes(q) ||
        item.title.toLowerCase().includes(q) ||
        item.summary.toLowerCase().includes(q) ||
        (item.signal?.toLowerCase().includes(q) ?? false)
      )
    })
    if (filter === 'report') {
      return [...matched].sort(
        (a, b) =>
          extractReportDateKey(b).localeCompare(extractReportDateKey(a)) ||
          b.ts - a.ts ||
          b.id.localeCompare(a.id)
      )
    }
    return matched
  }, [items, filter, keyword])

  const expandedItem = filteredItems.find((i) => i.id === expandedId) ?? null

  const incidentDetailQuery = useBridgeQuery<IncidentDetailResponse>(
    expandedItem && expandedItem.kind !== 'report' ? `incident:${serverId}:${expandedItem.id}` : null,
    () => api.getIncidentDetail(expandedItem!.id, serverId),
    {
      enabled: Boolean(expandedItem && expandedItem.kind !== 'report'),
      initialData:
        initialData?.incidentDetail && initialData.incidentDetail.id === expandedItem?.id
          ? initialData.incidentDetail
          : undefined,
      staleTimeMs: 20_000
    }
  )

  const reportDetailQuery = useBridgeQuery<ReportDetailResponse>(
    expandedItem && expandedItem.kind === 'report' ? `report:${serverId}:${expandedItem.id}` : null,
    () => api.getReportDetail({ id: expandedItem!.id }, serverId),
    {
      enabled: Boolean(expandedItem && expandedItem.kind === 'report'),
      initialData:
        initialData?.reportDetail && initialData.reportDetail.id === expandedItem?.id
          ? initialData.reportDetail
          : undefined,
      staleTimeMs: 60_000
    }
  )

  function toggleExpand(item: ActivityFeedItem) {
    setExpandedId((prev) => (prev === item.id ? null : item.id))
  }

  function renderReportExpanded(detail: ReportDetailResponse) {
    const badges = [
      ...detail.highlights,
      ...(detail.backupReceipt
        ? [{ label: '备份回执', value: `${detail.backupReceipt.snapshotsInWindow} 次快照`, status: detail.backupReceipt.status }]
        : [])
    ].slice(0, 4)

    const totalGaps = detail.coverage.reduce((sum, c) => sum + c.gaps.length, 0)

    return (
      <div className="ops-activity-expanded">
        <div className="ops-highlight-grid">
          {badges.map((b, i) => (
            <div key={i} className="ops-highlight-chip">
              <span className="ops-caption">{b.label}</span>
              <strong className={`ops-tabular is-text-${b.status}`}>{b.value}</strong>
            </div>
          ))}
        </div>

        <ul className="ops-bullet-list">
          {detail.summaryLines.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>

        {detail.backupReceipt && (
          <div className="ops-caption">备份摘要：{detail.backupReceipt.detail}</div>
        )}

        <div className="ops-activity-actions">
          <button
            type="button"
            className="ops-btn ops-btn-secondary ops-btn-xs"
            onClick={() => onOpenAgent(`explain-report:${detail.id}`)}
          >
            ✨ 让 Agent 解读这份早报
          </button>
        </div>

        <details className="ops-details-box">
          <summary>
            采样覆盖与缺测详情（{detail.coverage.length} 项信号 · 缺测 {totalGaps} 段）
          </summary>
          <div className="ops-coverage-list">
            {detail.coverage.map((c) => (
              <div key={c.signal} className="ops-coverage-row ops-tabular">
                <span className="ops-mono">{c.signal}</span>
                <span>
                  {c.sampleCount}/{c.expectedCount} 次采样
                </span>
                <span className={c.gaps.length > 0 ? 'is-text-warn' : 'ops-caption'}>
                  {c.gaps.length > 0 ? `缺测 ${c.gaps.length} 段` : '无缺测'}
                </span>
              </div>
            ))}
          </div>
        </details>
      </div>
    )
  }

  function renderIncidentExpanded(detail: IncidentDetailResponse) {
    const showRaw = Boolean(rawOpenIds[detail.id])

    return (
      <div className="ops-activity-expanded">
        <p className="ops-incident-summary">{detail.summary}</p>

        {detail.pendingChecks.length > 0 && (
          <div className="ops-pending-checks">
            <span className="ops-caption">建议核查要点：</span>
            <ul className="ops-bullet-list">
              {detail.pendingChecks.map((chk, idx) => (
                <li key={idx}>{chk}</li>
              ))}
            </ul>
          </div>
        )}

        {detail.logSummary && (
          <div className="ops-log-summary">
            <span className="ops-caption">
              日志聚合（{detail.logSummary.unit ?? '系统'}，窗口 {detail.logSummary.windowSec}s，命中{' '}
              {detail.logSummary.matchedCount} 条）
            </span>
          </div>
        )}

        {detail.samples.length > 0 && (
          <div className="ops-raw-evidence">
            <button
              type="button"
              className="ops-link-btn"
              onClick={() => setRawOpenIds((prev) => ({ ...prev, [detail.id]: !showRaw }))}
            >
              {showRaw ? '收起原始观测证据 ▲' : `展开原始观测证据（${detail.samples.length} 条采样） ▾`}
            </button>
            {showRaw && (
              <div className="ops-evidence-list">
                {detail.samples.map((s) => (
                  <div key={s.id} className="ops-evidence-item">
                    <div className="ops-evidence-head">
                      <span className={`ops-pill is-${s.state}`}>{healthLabel(s.state)}</span>
                      <span className="ops-mono">{s.signal}</span>
                      <span className="ops-caption ops-tabular">{formatBeijingFull(s.ts)}</span>
                    </div>
                    <pre className="ops-pre-inline">{JSON.stringify(s.facts, null, 2)}</pre>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="ops-tab-stack">
      {/* Filter Pills + Search */}
      <div className="ops-activity-toolbar">
        <div className="ops-segmented" role="group" aria-label="动态类型筛选">
          {(Object.keys(FILTER_LABELS) as ActivityFilter[]).map((key) => (
            <button
              key={key}
              type="button"
              className={`ops-seg-btn ${filter === key ? 'is-active' : ''}`}
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
            >
              {FILTER_LABELS[key]}
            </button>
          ))}
        </div>

        <input
          type="search"
          className="ops-search-input"
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
          placeholder="搜索编号、信号或关键词…"
          aria-label="搜索动态与日报"
        />
      </div>

      {/* Feed List */}
      {listQuery.loading ? (
        <div className="ops-card ops-empty-inline">正在加载动态与每日早报…</div>
      ) : filteredItems.length === 0 ? (
        <section className="ops-empty-card">
          <div className="ops-empty-icon" aria-hidden="true">📋</div>
          <h2>暂无匹配的告警或早报记录</h2>
          <p className="ops-muted">
            服务运行平稳，每日 07:00 将自动由纯函数汇总过去 24 小时采样生成结构化早报。
          </p>
        </section>
      ) : (
        <div className="ops-activity-list">
          {filteredItems.map((item) => {
            const isExpanded = expandedId === item.id
            const isReport = item.kind === 'report'
            return (
              <article
                key={item.id}
                className={`ops-card ops-activity-card ${item.unread ? 'is-unread' : ''}`}
              >
                <div className="ops-activity-head">
                  <button
                    type="button"
                    className="ops-activity-trigger"
                    aria-expanded={isExpanded}
                    onClick={() => toggleExpand(item)}
                  >
                    <div className="ops-activity-meta">
                      <span className={`ops-pill is-${item.status}`}>
                        {isReport ? '07:00 日报' : healthLabel(item.status)}
                      </span>
                      <span className="ops-caption ops-mono">{item.id}</span>
                      <span className="ops-caption ops-tabular">{formatBeijingDateTime(item.ts)}</span>
                      {item.unread && <span className="ops-unread-dot" aria-label="未读" />}
                    </div>
                    <h3 className="ops-activity-title">{item.title}</h3>
                    <p className="ops-muted">{item.summary}</p>
                  </button>

                  <div className="ops-activity-actions">
                    <button
                      type="button"
                      className="ops-btn ops-btn-ghost ops-btn-sm"
                      onClick={() => toggleExpand(item)}
                    >
                      {isExpanded ? '收起 ▲' : '详情 ▾'}
                    </button>
                    <button
                      type="button"
                      className="ops-btn ops-btn-info ops-btn-sm"
                      onClick={() => onOpenAgent(isReport ? `explain-report:${item.id}` : `record:${item.id}`)}
                    >
                      在 Agent 会话中深挖
                    </button>
                  </div>
                </div>

                {isExpanded && (() => {
                  const matchedReportDetail =
                    isReport && reportDetailQuery.data?.id === item.id
                      ? reportDetailQuery.data
                      : null
                  const matchedIncidentDetail =
                    !isReport && incidentDetailQuery.data?.id === item.id
                      ? incidentDetailQuery.data
                      : null
                  return (
                    <>
                      {isReport ? (
                        matchedReportDetail ? (
                          renderReportExpanded(matchedReportDetail)
                        ) : reportDetailQuery.error ? (
                          <div className="ops-inline-alert is-bad" role="alert">
                            加载日报失败：{reportDetailQuery.error}
                          </div>
                        ) : (
                          <div className="ops-inline-loading" role="status">
                            正在加载完整日报…
                          </div>
                        )
                      ) : matchedIncidentDetail ? (
                        renderIncidentExpanded(matchedIncidentDetail)
                      ) : incidentDetailQuery.error ? (
                        <div className="ops-inline-alert is-bad" role="alert">
                          加载事件详情失败：{incidentDetailQuery.error}
                        </div>
                      ) : (
                        <div className="ops-inline-loading" role="status">
                          正在加载事件观测证据…
                        </div>
                      )}
                    </>
                  )
                })()}
              </article>
            )
          })}
        </div>
      )}
    </div>
  )
}
