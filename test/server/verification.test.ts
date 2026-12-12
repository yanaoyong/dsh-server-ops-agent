import { describe, expect, it } from 'vitest'
import { googleState, verificationUpdate } from '../../src/server/backup/verification.js'
import type { ReportDetailResponse, SnapshotSummary } from '../../src/shared/protocol.js'
const start = 1800000000
const snap = (point: string, ts: number, verifiedAt: number | null): SnapshotSummary => ({
  point, version: point, ts, labels: [], metadataComplete: true,
  copies: [{ vaultId: 'google', code: 'G', provider: 'google-drive', state: verifiedAt ? 'ok' : 'pending', verifiedAt }]
})
describe('snapshot-specific Google Drive receipts', () => {
  it('only shows an observed running transfer and still expires it', () => {
    const s = snap('S1', start, null)
    expect(googleState(s, start + 3600).phase).toBe('等待确认')
    expect(googleState(s, start + 3600, 'running').phase).toBe('同步中')
    expect(googleState(s, start + 5400, 'running').status).toBe('warn')
    expect(googleState(s, start + 10800, 'running').status).toBe('bad')
    expect(googleState(s, start + 30, 'failed').status).toBe('bad')
  })
  it('never applies S2 to S1, preserves the 07:00 cutoff and recovers only on S1', () => {
    const r = { windowStart: start - 82800, windowEnd: start + 3600, backupReceipt:
      { lastSnapshotAt: start, point: 'S1', status: 'unknown', snapshotsInWindow: 4, detail: '1/2' } } as ReportDetailResponse
    const s2 = snap('S2', start + 7200, start + 7500)
    expect(verificationUpdate(r, [s2, snap('S1', start, null)])).toBeUndefined()
    expect(verificationUpdate(r, [snap('wrong', start, start+3)])).toBeUndefined()
    const s1 = snap('S1', start, start + 4685)
    expect(googleState(s1, r.windowEnd).phase).toBe('等待确认')
    expect(verificationUpdate(r, [s2,s1])).toMatchObject({point:'S1', verifiedAt:start+4685})
    expect(r.backupReceipt?.detail).toBe('1/2')
  })
})
