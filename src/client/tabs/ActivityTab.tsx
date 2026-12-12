import { useMemo, useState } from 'react'
import type {
  ActivityFeedItem,
  ActivityKind,
  ActivityListResponse,
  AgentProposalRecord,
  AgentProposalsResponse,
  AgentRunsResponse,
  IncidentDetailResponse,
  ReportDetailResponse
} from '../../shared/protocol.js'
import { invalidateBridgeQuery, useApi, useBridgeQuery } from '../hooks.js'
import { formatBeijingDateTime, formatBeijingFull, healthLabel } from '../format.js'

export interface ActivityInitialData {
  activityList?: ActivityListResponse
  incidentDetail?: IncidentDetailResponse
  reportDetail?: ReportDetailResponse
  agentRuns?: AgentRunsResponse
  agentProposals?: AgentProposalsResponse
}

export interface ActivityTabProps {
  serverId: string
  initialData?: ActivityInitialData
  initialExpandedId?: string | null
  onOpenAgent: (topic?: string) => void
  onOncallMutated?: () => void
}

type ActivityFilter = 'all' | 'alert' | 'report' | 'ai'

const FILTER_LABELS: Record<ActivityFilter, string> = {
  all: '全部',
  alert: '告警与故障',
  report: '每日早报',
  ai: 'AI 值守与审批'
}

const REPORT_DATE_RE = /\b(\d{4}-\d{2}-\d{2})\b/

function extractReportDateKey(item: ActivityFeedItem): string {
  const fromId = item.id.match(REPORT_DATE_RE)
  if (fromId) return fromId[1]
  const fromTitle = item.title.match(REPORT_DATE_RE)
  return fromTitle ? fromTitle[1] : ''
}

export function ActivityTab({ serverId, initialData, initialExpandedId, onOpenAgent, onOncallMutated }: ActivityTabProps) {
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
  const [decidingId, setDecidingId] = useState<string | null>(null)
  const [decideNotice, setDecideNotice] = useState<{ tone: 'ok' | 'bad'; text: string } | null>(null)

  const listQuery = useBridgeQuery<ActivityListResponse>(
    filter !== 'ai' ? `activity:${serverId}:${filter}` : null,
    () =>
      api.getActivityList(
        { kind: filter === 'all' ? 'all' : (filter as ActivityKind), limit: 50 },
        serverId
      ),
    {
      enabled: filter !== 'ai',
      initialData: filter === 'all' ? initialData?.activityList : undefined,
      staleTimeMs: 15_000
    }
  )

  const proposalsQuery = useBridgeQuery<AgentProposalsResponse>(
    `agent-proposals:${serverId}`,
    () => api.getAgentProposals({ status: 'all', limit: 30 }, serverId),
    {
      initialData: initialData?.agentProposals,
      staleTimeMs: 15_000
    }
  )

  const runsQuery = useBridgeQuery<AgentRunsResponse>(
    filter === 'ai' ? `agent-runs:${serverId}` : null,
    () => api.getAgentRuns({ limit: 30 }, serverId),
    {
      enabled: filter === 'ai',
      initialData: initialData?.agentRuns,
      staleTimeMs: 15_000
    }
  )

  const proposals = proposalsQuery.data?.proposals ?? []
  const pendingProposals = proposals.filter((p) => p.status === 'pending')
  const agentRuns = runsQuery.data?.runs ?? []

  async function handleProposalDecision(proposal: AgentProposalRecord, decision: 'approve' | 'reject') {
    setDecidingId(proposal.id)
    setDecideNotice(null)
    try {
      const res = await api.decideAgentProposal(
        {
          proposalId: proposal.id,
          decision,
          note: decision === 'approve' ? 'DSH 动态与日报页批准执行' : 'DSH 动态与日报页人工驳回'
        },
        serverId
      )
      setDecideNotice({
        tone: 'ok',
        text:
          decision === 'approve'
            ? `已批准 L2 提案 ${proposal.id}${res.job ? `，后台任务 ${res.job.jobId} 已入队` : ''}。`
            : `已驳回 L2 提案 ${proposal.id}（未执行任何变更）。`
      })
      invalidateBridgeQuery(`agent-proposals:${serverId}`)
      invalidateBridgeQuery(`agent-runs:${serverId}`)
      void proposalsQuery.refetch()
      if (filter === 'ai') void runsQuery.refetch()
      onOncallMutated?.()
    } catch (err) {
      setDecideNotice({
        tone: 'bad',
        text: err instanceof Error ? err.message : '提交 L2 审批决定失败'
      })
    } finally {
      setDecidingId(null)
    }
  }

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

        {detail.backupFollowup && <div className="ops-caption">
          回执更新 · {detail.backupFollowup.label} · {formatBeijingDateTime(detail.backupFollowup.verifiedAt)} · {detail.backupFollowup.point}
        </div>}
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
              {key === 'ai' && pendingProposals.length > 0 && (
                <span className="ops-tab-badge ops-tabular ops-ml-xs">{pendingProposals.length}</span>
              )}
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

      {decideNotice && (
        <div className={`ops-inline-alert ${decideNotice.tone === 'ok' ? 'is-ok' : 'is-bad'}`} role="status">
          {decideNotice.text}
        </div>
      )}

      {/* L2 Pending Proposals Queue (shown on 'all' and 'ai' tabs whenever pending > 0) */}
      {(filter === 'all' || filter === 'ai') && pendingProposals.length > 0 && (
        <section className="ops-card" aria-label="L2 待审批提案队列">
          <div className="ops-card-head">
            <div>
              <span className="ops-card-label">L2 待审批提案队列（需真人确认）</span>
              <div className="ops-caption">所有审批闭环收敛于 DSH 内，批准后由 root 白名单执行器无 Shell 执行</div>
            </div>
            <span className="ops-pill is-warn ops-tabular">{pendingProposals.length} 项待批</span>
          </div>
          <div className="ops-activity-list">
            {pendingProposals.map((prop) => {
              const busy = decidingId === prop.id
              return (
                <article key={prop.id} className="ops-server-item">
                  <div className="ops-server-meta">
                    <div className="ops-activity-meta">
                      <span className="ops-pill is-warn">L2 待审批</span>
                      <span className="ops-caption ops-mono">{prop.id}</span>
                      <span className="ops-caption ops-mono">{prop.action} → {prop.target}</span>
                      <span className="ops-caption ops-tabular">{formatBeijingDateTime(prop.createdAt)}</span>
                    </div>
                    <strong>{prop.title}</strong>
                    <p className="ops-muted">{prop.rationale}</p>
                  </div>
                  <div className="ops-server-actions">
                    <button
                      type="button"
                      className="ops-btn ops-btn-primary ops-btn-sm"
                      disabled={busy}
                      onClick={() => void handleProposalDecision(prop, 'approve')}
                    >
                      {busy ? '处理中…' : '批准执行'}
                    </button>
                    <button
                      type="button"
                      className="ops-btn ops-btn-danger-ghost ops-btn-sm"
                      disabled={busy}
                      onClick={() => void handleProposalDecision(prop, 'reject')}
                    >
                      驳回
                    </button>
                  </div>
                </article>
              )
            })}
          </div>
        </section>
      )}

      {/* AI Oncall Trajectory View */}
      {filter === 'ai' ? (
        <div className="ops-tab-stack">
          {runsQuery.data?.budget && (
            <section className="ops-card">
              <div className="ops-card-head">
                <div>
                  <span className="ops-card-label">24h 值守当日预算（北京时间自然日重置）</span>
                  <div className="ops-caption ops-tabular">
                    日期 {runsQuery.data.budget.dayKey} · 调用 {runsQuery.data.budget.runsToday}/
                    {runsQuery.data.budget.maxDailyRuns} 次 · Token {runsQuery.data.budget.tokensToday}/
                    {runsQuery.data.budget.maxDailyTokens}
                  </div>
                </div>
                <span className={`ops-pill is-${runsQuery.data.budget.exhausted ? 'warn' : 'ok'}`}>
                  {runsQuery.data.budget.exhausted ? '已熔断（纯函数兜底）' : '预算正常'}
                </span>
              </div>
            </section>
          )}

          {runsQuery.loading ? (
            <div className="ops-card ops-empty-inline">正在加载 24h 值守轨迹…</div>
          ) : agentRuns.length === 0 ? (
            <section className="ops-empty-card">
              <div className="ops-empty-icon" aria-hidden="true">🤖</div>
              <h2>暂无 24h 值守触发记录</h2>
              <p className="ops-muted">
                发生告警跃迁、后台任务失败、趋势前兆或每日 07:00 早报时，服务端值守服务将按 rules.yaml 自动取证并记录轨迹。
              </p>
            </section>
          ) : (
            <div className="ops-activity-list">
              {agentRuns.map((run) => (
                <article key={run.id} className="ops-card ops-activity-card">
                  <div className="ops-activity-meta">
                    <span className={`ops-pill is-${run.mode === 'llm' ? 'ok' : 'idle'}`}>
                      {run.mode === 'llm' ? 'AI 值守' : '纯函数兜底'}
                    </span>
                    <span className="ops-pill is-idle">{run.triggerKind}</span>
                    <span className="ops-caption ops-mono">{run.id}</span>
                    <span className="ops-caption ops-tabular">{formatBeijingDateTime(run.startedAt)}</span>
                    <span className="ops-caption ops-tabular">
                      {run.stepsUsed} 步 · {run.tokensUsed} tokens
                    </span>
                  </div>
                  <p className="ops-incident-summary">{run.summary}</p>
                </article>
              ))}
            </div>
          )}

          {proposals.filter((p) => p.status !== 'pending').length > 0 && (
            <section className="ops-card">
              <div className="ops-card-head">
                <span className="ops-card-label">历史 L2 审批记录</span>
              </div>
              <div className="ops-jobs-list">
                {proposals
                  .filter((p) => p.status !== 'pending')
                  .map((p) => (
                    <div key={p.id} className="ops-job-row">
                      <div className="ops-job-row-main">
                        <span className={`ops-pill is-${p.status === 'approved' ? 'ok' : 'idle'}`}>
                          {p.status === 'approved' ? '已批准' : p.status === 'rejected' ? '已驳回' : p.status}
                        </span>
                        <span className="ops-mono">{p.action} → {p.target}</span>
                        <span className="ops-caption">{p.title}</span>
                      </div>
                      <span className="ops-caption ops-tabular">
                        {p.decidedAt ? formatBeijingDateTime(p.decidedAt) : formatBeijingDateTime(p.createdAt)}
                      </span>
                    </div>
                  ))}
              </div>
            </section>
          )}
        </div>
      ) : listQuery.loading ? (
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
