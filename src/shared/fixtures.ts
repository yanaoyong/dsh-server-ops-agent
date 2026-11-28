import type {
  ActivityListResponse,
  BrowseResponse,
  DiffResponse,
  IncidentDetailResponse,
  JobStatus,
  OverviewResponse,
  ReportDetailResponse,
  ResourceHistoryResponse,
  RestorePreviewResponse,
  ServiceInfo,
  SnapshotListResponse,
  VaultStatusResponse
} from './protocol.js'
import { PACKAGE_NAME, PACKAGE_VERSION, PROTOCOL_VERSION } from './protocol.js'

const BASE_TS = 1764374400 // 2025-11-29 00:00:00 UTC (08:00:00 Asia/Shanghai)
const GiB = 1024 * 1024 * 1024

export interface UiScenarioFixture {
  id: string
  label: string
  serviceInfo: ServiceInfo
  overview: OverviewResponse
  resourceHistory: ResourceHistoryResponse
  activityList: ActivityListResponse
  incidentDetail?: IncidentDetailResponse
  reportDetail?: ReportDetailResponse
  vaultStatus: VaultStatusResponse
  snapshotList: SnapshotListResponse
  browse: BrowseResponse
  diff: DiffResponse
  restorePreview?: RestorePreviewResponse
  jobs: JobStatus[]
}

function buildHourlySeries(count: number, stepSec: number, basePct: number): Array<{ ts: number; usedPct: number; availBytes: number; memAvailPct: number; load15: number; loadPerCpu: number }> {
  const out = []
  for (let i = count - 1; i >= 0; i--) {
    const ts = BASE_TS - i * stepSec
    const drift = ((count - i) / count) * 1.4
    const usedPct = Number((basePct + drift).toFixed(1))
    out.push({
      ts,
      usedPct,
      availBytes: Math.round(((100 - usedPct) / 100) * 100 * GiB),
      memAvailPct: Number((42.5 - (i % 5) * 0.6).toFixed(1)),
      load15: Number((0.85 + (i % 4) * 0.12).toFixed(2)),
      loadPerCpu: Number(((0.85 + (i % 4) * 0.12) / 4).toFixed(2))
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// 1. Healthy Production Server (restic local + remote)
// ---------------------------------------------------------------------------

export const fixtureHealthy: UiScenarioFixture = {
  id: 'healthy',
  label: '正常态（restic 本地 + 远端）',
  serviceInfo: {
    service: PACKAGE_NAME,
    version: PACKAGE_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    node: 'v22.22.3',
    ok: true,
    serverId: 'srv-prod-01',
    hostname: 'app-prod-01',
    platform: 'linux',
    arch: 'x64',
    uptimeSec: 18 * 86400 + 3600,
    capabilities: [
      'samples',
      'reports',
      'events',
      'workspace',
      'containers',
      'probes',
      'tls',
      'backup',
      'backup-restic',
      'admin-jobs'
    ]
  },
  overview: {
    serverId: 'srv-prod-01',
    hostname: 'app-prod-01',
    collectedAt: BASE_TS - 12,
    stale: false,
    health: {
      status: 'ok',
      headline: '全部核心指标与备份均正常',
      activeIncidents: 0,
      unreadAlerts: 0
    },
    todayReport: {
      id: 'rep-2025-11-29',
      date: '2025-11-29',
      generatedAt: BASE_TS - 3600,
      status: 'ok',
      summaryLines: [
        '24h 资源平稳：CPU 15m 负载峰值 0.34/核，内存可用 41.8%，无异常重启。',
        '磁盘增量正常：/ 54.2%（+0.4 GiB/24h），/data 61.5%（+1.1 GiB/24h）。',
        '备份保护完整：本地与远端 restic 均在 06:00 完成校验快照。'
      ]
    },
    metrics: {
      cpu: {
        load1: 0.92,
        load5: 0.88,
        load15: 0.84,
        cores: 4,
        loadPerCpu: 0.21,
        status: 'ok',
        sparkline: [0.18, 0.22, 0.19, 0.24, 0.21, 0.2, 0.21]
      },
      memory: {
        totalBytes: 16 * GiB,
        availableBytes: Math.round(6.7 * GiB),
        usedPct: 58.1,
        availPct: 41.9,
        swapUsedPct: 2.0,
        status: 'ok',
        sparkline: [43, 42.5, 42.1, 41.8, 42.0, 41.9]
      },
      mounts: [
        {
          mount: '/',
          device: '/dev/vda1',
          totalBytes: 60 * GiB,
          usedBytes: Math.round(32.5 * GiB),
          availBytes: Math.round(27.5 * GiB),
          usedPct: 54.2,
          inodePct: 18.4,
          thresholdPct: 85,
          delta24hBytes: Math.round(0.4 * GiB),
          estimatedDaysLeft: 68,
          status: 'ok',
          sparkline: [53.5, 53.7, 53.8, 54.0, 54.1, 54.2]
        },
        {
          mount: '/data',
          device: '/dev/vdb1',
          totalBytes: 200 * GiB,
          usedBytes: Math.round(123 * GiB),
          availBytes: Math.round(77 * GiB),
          usedPct: 61.5,
          inodePct: 12.1,
          thresholdPct: 85,
          delta24hBytes: Math.round(1.1 * GiB),
          estimatedDaysLeft: 70,
          status: 'ok',
          sparkline: [60.8, 61.0, 61.1, 61.3, 61.4, 61.5]
        }
      ],
      security: {
        sshFailures24h: 14,
        sshFailures5m: 0,
        sshHourly24h: [0, 1, 0, 2, 0, 0, 1, 0, 3, 1, 0, 0, 1, 0, 2, 1, 0, 0, 1, 0, 0, 1, 0, 0],
        failedUnits: [],
        certs: [
          {
            host: 'app.example.com',
            port: 443,
            expiresAt: BASE_TS + 62 * 86400,
            daysLeft: 62,
            issuer: "Let's Encrypt",
            status: 'ok'
          }
        ],
        status: 'ok'
      }
    },
    services: {
      containers: [
        {
          name: 'web-gateway',
          label: '入口网关',
          image: 'caddy:2-alpine',
          state: 'running',
          health: 'healthy',
          uptimeSec: 18 * 86400,
          restartCount: 0,
          restartDelta24h: 0,
          status: 'ok'
        },
        {
          name: 'app-worker',
          label: '业务服务',
          image: 'example/worker:1.4',
          state: 'running',
          health: 'healthy',
          uptimeSec: 7 * 86400,
          restartCount: 0,
          restartDelta24h: 0,
          status: 'ok'
        }
      ],
      httpProbes: [
        {
          id: 'app-health',
          label: '主站健康检查',
          url: 'https://app.example.com/health',
          statusCode: 200,
          latencyMs: 38,
          checkedAt: BASE_TS - 12,
          status: 'ok'
        }
      ],
      supervisors: [],
      externalProbes: []
    },
    backupSummary: {
      enabled: true,
      status: 'ok',
      engine: 'restic',
      lastSnapshotAt: BASE_TS - 7200,
      lastSnapshotId: 'snap-20251129-0600',
      copyStates: [
        {
          vaultId: 'local-restic',
          code: 'L',
          label: '本地仓库',
          provider: 'local',
          status: 'ok',
          lastSuccessAt: BASE_TS - 7200
        },
        {
          vaultId: 'remote-s3',
          code: 'R',
          label: '远端对象存储',
          provider: 's3',
          status: 'ok',
          lastSuccessAt: BASE_TS - 7140
        }
      ],
      headline: '本地与远端均在 2 小时前完成快照'
    },
    capabilities: [
      'samples',
      'reports',
      'events',
      'workspace',
      'containers',
      'probes',
      'tls',
      'backup',
      'backup-restic',
      'admin-jobs'
    ]
  },
  resourceHistory: {
    resource: 'mount:/data',
    range: '24h',
    intervalSec: 3600,
    fromTs: BASE_TS - 24 * 3600,
    toTs: BASE_TS,
    points: buildHourlySeries(24, 3600, 60.1),
    gaps: [],
    topDirs: [
      { path: '/data/workspace', bytes: 64 * GiB, delta24hBytes: Math.round(0.8 * GiB) },
      { path: '/data/backups', bytes: 42 * GiB, delta24hBytes: Math.round(0.3 * GiB) },
      { path: '/data/postgres', bytes: 17 * GiB, delta24hBytes: 0 }
    ]
  },
  activityList: {
    items: [
      {
        id: 'rep-2025-11-29',
        kind: 'report',
        title: '每日运维早报 · 2025-11-29',
        summary: '全部指标正常，本地与远端快照均已校验。',
        status: 'ok',
        ts: BASE_TS - 3600,
        unread: false
      }
    ],
    nextCursor: null,
    unreadAlerts: 0
  },
  reportDetail: {
    id: 'rep-2025-11-29',
    date: '2025-11-29',
    timezone: 'Asia/Shanghai',
    windowStart: BASE_TS - 25 * 3600,
    windowEnd: BASE_TS - 3600,
    generatedAt: BASE_TS - 3600,
    status: 'ok',
    summaryLines: [
      '24h 资源平稳：CPU 15m 负载峰值 0.34/核，内存可用 41.8%。',
      '磁盘增量正常：/ 54.2%（+0.4 GiB/24h），/data 61.5%（+1.1 GiB/24h）。',
      '备份保护完整：本地与远端 restic 均在 06:00 完成校验快照。'
    ],
    highlights: [
      { label: '采样完整率', value: '100% (1440/1440)', status: 'ok' },
      { label: '活跃告警', value: '0 条', status: 'ok' },
      { label: '最近备份', value: '06:00 本地 + 远端', status: 'ok' }
    ],
    incidents: [],
    coverage: [
      {
        signal: '本机采样',
        sampleCount: 1440,
        expectedCount: 1440,
        gaps: [],
        lastObservedAt: BASE_TS - 3600,
        lastState: 'ok'
      }
    ],
    backupReceipt: {
      status: 'ok',
      snapshotsInWindow: 4,
      lastSnapshotAt: BASE_TS - 7200,
      detail: '本地与远端均完成最近 4 次定时快照并校验通过'
    }
  },
  vaultStatus: {
    enabled: true,
    primaryEngine: 'restic',
    vaults: [
      {
        id: 'local-restic',
        label: '本地仓库',
        code: 'L',
        engine: 'restic',
        role: 'local',
        provider: 'local',
        status: 'ok',
        lastSuccessAt: BASE_TS - 7200,
        lastAttemptAt: BASE_TS - 7200,
        snapshotCount: 48,
        repoSizeBytes: 24 * GiB,
        canRetry: false,
        canCaptureNow: true
      },
      {
        id: 'remote-s3',
        label: '远端对象存储',
        code: 'R',
        engine: 'restic',
        role: 'remote',
        provider: 's3',
        status: 'ok',
        lastSuccessAt: BASE_TS - 7140,
        lastAttemptAt: BASE_TS - 7140,
        snapshotCount: 48,
        repoSizeBytes: 24 * GiB,
        canRetry: true,
        canCaptureNow: true
      }
    ],
    emergencyRecovery: {
      manifestVersion: 1,
      instructionsMarkdown:
        '1. 在新机安装 `restic` 并导入离线保管的仓库口令。\n2. 执行 `restic snapshots` 确认目标快照 ID。\n3. 执行 `restic restore <id> --target /tmp/recovery-isolated` 恢复至隔离目录。',
      repoLocations: [
        { id: 'local-restic', provider: 'local', locatorHint: '/var/backups/restic-local', encrypted: true },
        { id: 'remote-s3', provider: 's3', locatorHint: 's3:example-bucket/server-ops', encrypted: true }
      ],
      notes: ['口令仅由用户在初始化时离线保管，daemon 与面板永不存储口令明文。']
    }
  },
  snapshotList: {
    snapshots: [
      {
        point: 'snap-20251129-0600',
        version: 'a1b2c3d4',
        ts: BASE_TS - 7200,
        labels: ['scheduled'],
        copies: [
          { vaultId: 'local-restic', code: 'L', provider: 'local', state: 'ok', verifiedAt: BASE_TS - 7100 },
          { vaultId: 'remote-s3', code: 'R', provider: 's3', state: 'ok', verifiedAt: BASE_TS - 7080 }
        ],
        changeSummary: { added: 3, modified: 5, deleted: 1, totalFiles: 1240 },
        metadataComplete: true
      }
    ],
    nextCursor: null
  },
  browse: {
    point: 'snap-20251129-0600',
    path: '',
    entries: [
      { name: 'docs', path: 'docs', kind: 'dir', mtime: BASE_TS - 7500, change: 'modified' },
      { name: 'README.md', path: 'README.md', kind: 'file', size: 2480, mtime: BASE_TS - 7600, change: 'unchanged' }
    ],
    totalCount: 2,
    nextCursor: null,
    metadataComplete: true
  },
  diff: {
    fromPoint: 'snap-20251129-0000',
    toPoint: 'snap-20251129-0600',
    fromTs: BASE_TS - 28800,
    toTs: BASE_TS - 7200,
    entries: [
      {
        path: 'docs/weekly-notes.md',
        name: 'weekly-notes.md',
        kind: 'file',
        change: 'modified',
        beforePoint: 'snap-20251129-0000',
        afterPoint: 'snap-20251129-0600',
        beforeSize: 1820,
        afterSize: 2190
      }
    ],
    summary: { added: 0, modified: 1, deleted: 0 },
    nextCursor: null,
    metadataComplete: true
  },
  jobs: []
}

// ---------------------------------------------------------------------------
// 2. Alert Pending State (High Disk + Failed Unit + Active Incident)
// ---------------------------------------------------------------------------

export const fixtureAlertPending: UiScenarioFixture = {
  ...fixtureHealthy,
  id: 'alert-pending',
  label: '告警待处理态（磁盘超阈值 + 失败单元）',
  overview: {
    ...fixtureHealthy.overview,
    health: {
      status: 'bad',
      headline: '2 项异常需关注：/data 容量 89.2%，1 个 systemd 单元失败',
      activeIncidents: 2,
      unreadAlerts: 2
    },
    todayReport: {
      id: 'rep-2025-11-29-alert',
      date: '2025-11-29',
      generatedAt: BASE_TS - 3600,
      status: 'warn',
      summaryLines: [
        '容量告警：/data 已达 89.2%（超过 85% 阈值，24h 净增 +4.2 GiB，预计 2 天后触顶）。',
        '系统单元：worker-sync.service 于 04:18 进入 failed 状态，请结合运维 Agent 排查。',
        '备份正常：最近一次快照已完成，但恢复前需确保 /data 剩余空间充足。'
      ]
    },
    metrics: {
      ...fixtureHealthy.overview.metrics,
      mounts: [
        fixtureHealthy.overview.metrics.mounts[0],
        {
          mount: '/data',
          device: '/dev/vdb1',
          totalBytes: 100 * GiB,
          usedBytes: Math.round(89.2 * GiB),
          availBytes: Math.round(10.8 * GiB),
          usedPct: 89.2,
          inodePct: 31.0,
          thresholdPct: 85,
          delta24hBytes: Math.round(4.2 * GiB),
          estimatedDaysLeft: 2.5,
          status: 'bad',
          sparkline: [85.0, 86.1, 87.0, 87.8, 88.6, 89.2]
        }
      ],
      security: {
        ...fixtureHealthy.overview.metrics.security,
        sshFailures24h: 182,
        sshFailures5m: 26,
        failedUnits: [
          {
            unit: 'worker-sync.service',
            loadState: 'loaded',
            activeState: 'failed',
            subState: 'failed',
            description: 'Periodic workspace sync worker',
            sinceTs: BASE_TS - 13320
          }
        ],
        certs: [
          {
            host: 'app.example.com',
            port: 443,
            expiresAt: BASE_TS + 9 * 86400,
            daysLeft: 9,
            issuer: "Let's Encrypt",
            status: 'warn'
          }
        ],
        status: 'bad'
      }
    }
  },
  activityList: {
    items: [
      {
        id: 'inc-disk-data-20251129',
        kind: 'alert',
        title: '/data 磁盘使用率超过 85%',
        summary: '当前 89.2%（剩余 10.8 GiB），24h 增长 +4.2 GiB。',
        status: 'bad',
        ts: BASE_TS - 5400,
        closedAt: null,
        signal: 'disk:/data',
        unread: true
      },
      {
        id: 'inc-unit-worker-sync',
        kind: 'alert',
        title: 'systemd 单元失败：worker-sync.service',
        summary: '退出码 1，最近 1 小时重试 3 次未恢复。',
        status: 'bad',
        ts: BASE_TS - 13320,
        closedAt: null,
        signal: 'systemd-failed',
        unread: true
      },
      {
        id: 'rep-2025-11-29-alert',
        kind: 'report',
        title: '每日运维早报 · 2025-11-29',
        summary: '/data 超过阈值且存在 1 个失败单元。',
        status: 'warn',
        ts: BASE_TS - 3600,
        unread: false
      }
    ],
    nextCursor: null,
    unreadAlerts: 2
  },
  incidentDetail: {
    id: 'inc-disk-data-20251129',
    signal: 'disk:/data',
    title: '/data 磁盘使用率超过 85%',
    status: 'bad',
    state: 'open',
    openedAt: BASE_TS - 5400,
    closedAt: null,
    summary: '/data 挂载点从 85.0% 持续上升至 89.2%，主要增长来自 /data/staging 缓存目录。',
    pendingChecks: ['确认 /data/staging 中过期构建产物是否可清理', '核实快照保留策略是否触发空间下限'],
    samples: [
      {
        id: 9012,
        ts: BASE_TS - 5400,
        signal: 'disk:/data',
        state: 'warn',
        facts: { usedPct: 85.4, availBytes: Math.round(14.6 * GiB), thresholdPct: 85 }
      },
      {
        id: 9102,
        ts: BASE_TS - 60,
        signal: 'disk:/data',
        state: 'bad',
        facts: { usedPct: 89.2, availBytes: Math.round(10.8 * GiB), thresholdPct: 85 }
      }
    ]
  }
}

// ---------------------------------------------------------------------------
// 3. Offline Cached State (KV First-Paint Cache + Missing Data Gaps)
// ---------------------------------------------------------------------------

export const fixtureOfflineCached: UiScenarioFixture = {
  ...fixtureHealthy,
  id: 'offline-cached',
  label: '离线缓存态（首屏缓存 + 缺测灰虚线）',
  overview: {
    ...fixtureHealthy.overview,
    collectedAt: BASE_TS - 1800,
    stale: true,
    offlineCache: true,
    cachedAt: BASE_TS - 1800,
    health: {
      status: 'unknown',
      headline: '当前显示 30 分钟前的缓存快照，正在重连 SSH…',
      activeIncidents: 0,
      unreadAlerts: 0
    }
  },
  resourceHistory: {
    ...fixtureHealthy.resourceHistory,
    points: buildHourlySeries(18, 3600, 59.8),
    gaps: [[BASE_TS - 6 * 3600, BASE_TS - 3 * 3600]]
  }
}

// ---------------------------------------------------------------------------
// 4. Dual-Cloud Time Machine (duplicity-legacy L/B/G + Diff + Restore Job)
// ---------------------------------------------------------------------------

export const fixtureDualCloudTimeMachine: UiScenarioFixture = {
  ...fixtureHealthy,
  id: 'dual-cloud-timemachine',
  label: '双云时间机器（duplicity-legacy L/B/G + 差异与隔离恢复）',
  serviceInfo: {
    ...fixtureHealthy.serviceInfo,
    capabilities: [
      'samples',
      'reports',
      'events',
      'workspace',
      'containers',
      'probes',
      'tls',
      'backup',
      'backup-duplicity-legacy',
      'admin-jobs'
    ]
  },
  overview: {
    ...fixtureHealthy.overview,
    backupSummary: {
      enabled: true,
      status: 'ok',
      engine: 'duplicity-legacy',
      lastSnapshotAt: BASE_TS - 3600,
      lastSnapshotId: '20251129T000000Z',
      copyStates: [
        {
          vaultId: 'local-archive',
          code: 'L',
          label: '本地封存',
          provider: 'local',
          status: 'ok',
          lastSuccessAt: BASE_TS - 3600
        },
        {
          vaultId: 'baidu-cloud',
          code: 'B',
          label: '百度网盘',
          provider: 'baidu',
          status: 'ok',
          lastSuccessAt: BASE_TS - 3100
        },
        {
          vaultId: 'google-drive',
          code: 'G',
          label: 'Google Drive',
          provider: 'google-drive',
          status: 'ok',
          lastSuccessAt: BASE_TS - 2900
        }
      ],
      headline: '本地 / 百度 / Google 三端已同步至 07:00 快照'
    },
    capabilities: [
      'samples',
      'reports',
      'events',
      'workspace',
      'containers',
      'probes',
      'tls',
      'backup',
      'backup-duplicity-legacy',
      'admin-jobs'
    ]
  },
  vaultStatus: {
    enabled: true,
    primaryEngine: 'duplicity-legacy',
    vaults: [
      {
        id: 'local-archive',
        label: '本地封存',
        code: 'L',
        engine: 'duplicity-legacy',
        role: 'local',
        provider: 'local',
        status: 'ok',
        lastSuccessAt: BASE_TS - 3600,
        lastAttemptAt: BASE_TS - 3600,
        snapshotCount: 64,
        repoSizeBytes: 18 * GiB,
        canRetry: false,
        canCaptureNow: true,
        readOnly: false
      },
      {
        id: 'baidu-cloud',
        label: '百度网盘',
        code: 'B',
        engine: 'duplicity-legacy',
        role: 'remote',
        provider: 'baidu',
        status: 'ok',
        lastSuccessAt: BASE_TS - 3100,
        lastAttemptAt: BASE_TS - 3100,
        snapshotCount: 64,
        repoSizeBytes: 18 * GiB,
        canRetry: true,
        canCaptureNow: false,
        readOnly: false
      },
      {
        id: 'google-drive',
        label: 'Google Drive',
        code: 'G',
        engine: 'duplicity-legacy',
        role: 'remote',
        provider: 'google-drive',
        status: 'warn',
        lastSuccessAt: BASE_TS - 10800,
        lastAttemptAt: BASE_TS - 1800,
        lastError: '远端速率限制，可手动触发单端重试',
        snapshotCount: 63,
        repoSizeBytes: 17.8 * GiB,
        canRetry: true,
        canCaptureNow: false,
        readOnly: false
      }
    ],
    emergencyRecovery: {
      manifestVersion: 1,
      instructionsMarkdown:
        '1. 使用离线保存的应急恢复包与解密口令。\n2. 优先从本地或任意可用云端拉取目标时间点封存卷。\n3. 永远恢复到隔离目录后再人工比对合并。',
      repoLocations: [
        { id: 'local-archive', provider: 'local', locatorHint: '/data/workspace-backup/volumes', encrypted: true },
        { id: 'baidu-cloud', provider: 'baidu', locatorHint: 'baidu:/apps/server-ops-backup', encrypted: true },
        { id: 'google-drive', provider: 'google-drive', locatorHint: 'gdrive:/server-ops-backup', encrypted: true }
      ],
      notes: ['恢复流程始终经过空间预检查，绝不覆盖原工作区。']
    }
  },
  snapshotList: {
    snapshots: [
      {
        point: '20251129T000000Z',
        version: 'v2-20251129T000000Z',
        ts: BASE_TS - 3600,
        labels: ['6h-capture'],
        copies: [
          { vaultId: 'local-archive', code: 'L', provider: 'local', state: 'ok', verifiedAt: BASE_TS - 3500 },
          { vaultId: 'baidu-cloud', code: 'B', provider: 'baidu', state: 'ok', verifiedAt: BASE_TS - 3100 },
          { vaultId: 'google-drive', code: 'G', provider: 'google-drive', state: 'pending', verifiedAt: null }
        ],
        changeSummary: { added: 12, modified: 7, deleted: 2, totalFiles: 28410 },
        metadataComplete: true
      },
      {
        point: '20251128T180000Z',
        version: 'v2-20251128T180000Z',
        ts: BASE_TS - 25200,
        labels: ['6h-capture'],
        copies: [
          { vaultId: 'local-archive', code: 'L', provider: 'local', state: 'ok', verifiedAt: BASE_TS - 25100 },
          { vaultId: 'baidu-cloud', code: 'B', provider: 'baidu', state: 'ok', verifiedAt: BASE_TS - 24600 },
          { vaultId: 'google-drive', code: 'G', provider: 'google-drive', state: 'ok', verifiedAt: BASE_TS - 24500 }
        ],
        changeSummary: { added: 4, modified: 19, deleted: 0, totalFiles: 28400 },
        metadataComplete: true
      }
    ],
    nextCursor: null
  },
  browse: {
    point: '20251129T000000Z',
    path: 'projects/handbook',
    entries: [
      {
        name: 'architecture.md',
        path: 'projects/handbook/architecture.md',
        kind: 'file',
        size: 18420,
        mtime: BASE_TS - 5200,
        change: 'modified'
      },
      {
        name: 'release-checklist.md',
        path: 'projects/handbook/release-checklist.md',
        kind: 'file',
        size: 4120,
        mtime: BASE_TS - 4800,
        change: 'added'
      },
      {
        name: 'assets',
        path: 'projects/handbook/assets',
        kind: 'dir',
        mtime: BASE_TS - 30000,
        change: 'unchanged'
      }
    ],
    totalCount: 3,
    nextCursor: null,
    metadataComplete: true,
    approximate: true
  },
  diff: {
    fromPoint: '20251128T180000Z',
    toPoint: '20251129T000000Z',
    fromTs: BASE_TS - 25200,
    toTs: BASE_TS - 3600,
    entries: [
      {
        path: 'projects/handbook/deprecated-notes.md',
        name: 'deprecated-notes.md',
        kind: 'file',
        change: 'deleted',
        beforePoint: '20251128T180000Z',
        afterPoint: '20251129T000000Z',
        beforeTs: BASE_TS - 25200,
        afterTs: BASE_TS - 3600,
        beforeSize: 9240
      },
      {
        path: 'projects/handbook/release-checklist.md',
        name: 'release-checklist.md',
        kind: 'file',
        change: 'added',
        afterPoint: '20251129T000000Z',
        afterTs: BASE_TS - 3600,
        afterSize: 4120
      }
    ],
    summary: { added: 1, modified: 0, deleted: 1 },
    nextCursor: null,
    metadataComplete: true
  },
  restorePreview: {
    confirmToken: 'rst_preview_tok_0123456789abcdef',
    expiresAt: BASE_TS + 600,
    point: '20251128T180000Z',
    vaultId: 'local-archive',
    sourceLabel: '本地封存 · 2025-11-29 01:00',
    paths: ['projects/handbook/deprecated-notes.md'],
    directory: '/var/lib/server-ops-agent/restores/restore-20251129-080012',
    overwriteOriginal: false,
    estimatedBytes: 9240,
    availableSpaceBytes: 14 * GiB,
    spaceCheckPassed: true,
    warnings: ['文件将仅恢复到全新隔离目录，不会覆盖当前工作区文件。']
  },
  jobs: [
    {
      jobId: 'job-restore-20251129-01',
      kind: 'restore',
      state: 'running',
      createdAt: BASE_TS - 18,
      startedAt: BASE_TS - 16,
      finishedAt: null,
      progress: {
        phase: 'extracting',
        percent: 65,
        message: '正在从本地封存卷解压目标文件至隔离目录…',
        bytesDone: 6000,
        bytesTotal: 9240
      }
    },
    {
      jobId: 'job-retry-google-20251129-00',
      kind: 'vault-retry',
      state: 'done',
      createdAt: BASE_TS - 3200,
      startedAt: BASE_TS - 3195,
      finishedAt: BASE_TS - 3120,
      result: { vaultId: 'google-drive', uploadedVolumes: 2 }
    }
  ]
}

// ---------------------------------------------------------------------------
// 5. Empty Fresh Host (Minimal Linux Server, No Containers, No Backup)
// ---------------------------------------------------------------------------

export const fixtureEmptyFreshHost: UiScenarioFixture = {
  id: 'empty-fresh-host',
  label: '空新机态（无容器、无探针、未配置备份）',
  serviceInfo: {
    service: PACKAGE_NAME,
    version: PACKAGE_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    node: 'v22.22.3',
    ok: true,
    serverId: 'srv-fresh-01',
    hostname: 'ubuntu-fresh-01',
    platform: 'linux',
    arch: 'x64',
    uptimeSec: 1200,
    capabilities: ['samples', 'reports', 'events']
  },
  overview: {
    serverId: 'srv-fresh-01',
    hostname: 'ubuntu-fresh-01',
    collectedAt: BASE_TS - 5,
    stale: false,
    health: {
      status: 'ok',
      headline: '基础采样已启动，暂无异常',
      activeIncidents: 0,
      unreadAlerts: 0
    },
    metrics: {
      cpu: {
        load1: 0.08,
        load5: 0.1,
        load15: 0.09,
        cores: 2,
        loadPerCpu: 0.05,
        status: 'ok',
        sparkline: [0.05, 0.06, 0.05]
      },
      memory: {
        totalBytes: 4 * GiB,
        availableBytes: Math.round(3.2 * GiB),
        usedPct: 20.0,
        availPct: 80.0,
        status: 'ok',
        sparkline: [80.2, 80.1, 80.0]
      },
      mounts: [
        {
          mount: '/',
          device: '/dev/vda1',
          totalBytes: 40 * GiB,
          usedBytes: Math.round(6.4 * GiB),
          availBytes: Math.round(33.6 * GiB),
          usedPct: 16.0,
          inodePct: 4.2,
          thresholdPct: 85,
          delta24hBytes: null,
          estimatedDaysLeft: null,
          status: 'ok',
          sparkline: [16.0]
        }
      ],
      security: {
        sshFailures24h: 0,
        sshFailures5m: 0,
        sshHourly24h: new Array(24).fill(0),
        failedUnits: [],
        certs: [],
        status: 'ok'
      }
    },
    services: {
      containers: [],
      httpProbes: [],
      supervisors: [],
      externalProbes: []
    },
    backupSummary: {
      enabled: false,
      status: 'unknown',
      engine: 'none',
      lastSnapshotAt: null,
      copyStates: [],
      headline: '尚未启用备份保护，可在时间机器页按引导启用 restic'
    },
    capabilities: ['samples', 'reports', 'events']
  },
  resourceHistory: {
    resource: 'mount:/',
    range: '1h',
    intervalSec: 60,
    fromTs: BASE_TS - 3600,
    toTs: BASE_TS,
    points: [
      { ts: BASE_TS - 120, usedPct: 16.0, availBytes: Math.round(33.6 * GiB), memAvailPct: 80.1, load15: 0.09, loadPerCpu: 0.05 },
      { ts: BASE_TS - 60, usedPct: 16.0, availBytes: Math.round(33.6 * GiB), memAvailPct: 80.0, load15: 0.09, loadPerCpu: 0.05 }
    ],
    gaps: [[BASE_TS - 3600, BASE_TS - 120]]
  },
  activityList: {
    items: [],
    nextCursor: null,
    unreadAlerts: 0
  },
  vaultStatus: {
    enabled: false,
    primaryEngine: 'none',
    vaults: [],
    emergencyRecovery: {
      manifestVersion: 1,
      instructionsMarkdown: '当前主机尚未初始化备份仓库。',
      repoLocations: [],
      notes: ['启用 restic 备份时，请离线妥善保存生成的仓库口令。']
    }
  },
  snapshotList: {
    snapshots: [],
    nextCursor: null
  },
  browse: {
    point: '',
    path: '',
    entries: [],
    totalCount: 0,
    nextCursor: null,
    metadataComplete: true
  },
  diff: {
    fromPoint: '',
    toPoint: '',
    fromTs: BASE_TS,
    toTs: BASE_TS,
    entries: [],
    summary: { added: 0, modified: 0, deleted: 0 },
    nextCursor: null,
    metadataComplete: true
  },
  jobs: []
}

export const UI_FIXTURES: Readonly<Record<string, UiScenarioFixture>> = {
  healthy: fixtureHealthy,
  'alert-pending': fixtureAlertPending,
  'offline-cached': fixtureOfflineCached,
  'dual-cloud-timemachine': fixtureDualCloudTimeMachine,
  'empty-fresh-host': fixtureEmptyFreshHost
}
