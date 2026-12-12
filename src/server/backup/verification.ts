import type { CopyPhase, HealthState, SnapshotSummary, ReportDetailResponse, BackupFollowup } from '../../shared/protocol.js'

// Snapshot timestamps are start times. Allow packing + upload and a catalog refresh.
// An explicit failure takes precedence over any grace period.
export function googleState(s: SnapshotSummary, now: number, transfer?: string):
  { phase: CopyPhase; status: HealthState } {
  const copy = s.copies.find(c => c.provider === 'google-drive')
  if (!copy || s.ts > now) return { phase: '未知', status: 'unknown' }
  if (copy.state === 'ok' && copy.verifiedAt && copy.verifiedAt <= now && copy.verifiedAt >= s.ts)
    return { phase: '已验证', status: 'ok' }
  if (copy.state === 'ok' && !copy.verifiedAt) return { phase: '未知', status: 'unknown' }
  if (copy.state === 'failed' || transfer === 'failed' || now - s.ts >= 10800)
    return { phase: '验证失败', status: 'bad' }
  if (now - s.ts >= 5400) return { phase: '同步延迟', status: 'warn' }
  return { phase: transfer === 'running' ? '同步中' : '等待确认', status: 'unknown' }
}

// Never replace the original 07:00 assessment or infer success from a later snapshot.
export function verificationUpdate(report: ReportDetailResponse, snaps: SnapshotSummary[]): BackupFollowup | undefined {
  const r = report.backupReceipt
  if (!r?.lastSnapshotAt || r.status === 'ok') return
  const matches = snaps.filter(s => s.ts === r.lastSnapshotAt && (!r.point || s.point === r.point)
    && s.ts >= report.windowStart && s.ts <= report.windowEnd)
  if (matches.length !== 1) return
  const snap = matches[0]
  const g = (snap.copies ?? []).find(c => c.provider === 'google-drive')
  if (g?.state !== 'ok' || !g.verifiedAt || g.verifiedAt < snap.ts) return
  return { point: snap.point, verifiedAt: g.verifiedAt, label: 'Google Drive 已验证' }
}
