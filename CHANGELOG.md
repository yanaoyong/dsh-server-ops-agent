# Changelog

All notable changes to `dsh-server-ops-agent` are documented in this file.

## [0.5.0-beta.3] - 2026-12-12

- Bound ledger growth with cold-sample rollups and incremental vacuuming. Reduce storage use for catalog indexes, job receipts and the bundled Node runtime.
- Improve root-directory accounting, disk alert recovery and duplicate incident suppression.
- Pass failed systemd units to bounded on-call inspection and report exit status, result and evidence coverage. Keep raw logs out of the audit trace.
- Use the matching Google Drive receipt time and distinguish pending, delayed and failed verification. Preserve the 07:00 assessment and attach snapshot-specific confirmation separately.
- Record stale or failing external health checks in the ledger and close incidents on recovery. Show last-day investigation and recovery counts.

## [0.5.0-beta.2] - 2026-12-03

### Fixed & Improved
- **Disk 24h Delta & Transient Spike Handling (`src/server/ledger.ts`, `src/server/report.ts`, `src/client/format.ts`, `src/client/tabs/OverviewTab.tsx`)**:
  - Updated `evaluateMountDelta24hPoints` to measure retained drops via suffix maxima (`suffixMaxAvail`) so periodic transient spikes (e.g., 6-hourly backup staging or temporary build caches that subsequently free up) no longer trigger false `lowConfidence: true` blanking of 24h growth and days-left forecasts.
  - Preserved real observed `delta24hBytes` on genuine permanent step jumps when sampling coverage is ≥80% while still suppressing linear days-left extrapolation (`INV-extrapolate`), and updated Overview UI / daily report formatting to display `波动较大 · 暂无趋势预估` instead of falsely displaying `采样不足`.
- **Harmless Failed Systemd Unit Filtering (`src/shared/profile.ts`, `src/server/sampler.ts`)**:
  - Added optional `ignoreFailedUnits` allowlist to `profile.yaml` (validated via `validateUnitName` with `.service` normalization) so benign cloud-VM failures such as `fwupd-refresh.service` no longer hold the dashboard permanently in `bad` status.
- **Authoritative L1 `service.control` Post-Restart Verification (`linux/job-runner.py`, `src/server/oncall/runner.ts`)**:
  - Added direct post-action read-only verification (`systemctl is-active` / `docker inspect --format '{{.State.Running}}'`) returning `verifiedActive` and `verifyDetail` in job receipts, eliminating false L1 failures and L2 circuit-breaker escalations caused by reading stale 60-second cached `overview` snapshots.
- **Precursor Alert Auto-Close & Transient Headline Consistency (`src/server/sampler.ts`)**:
  - Added `'ok'` recovery observation branches for `precursor:tls:*` (after cert renewal) and `backup:mass-deletion` (after clean follow-up snapshot) so resolved precursor incidents auto-close.
  - Corrected overview headline when `overallStatus === 'bad'` with zero confirmed active incidents to `检测到瞬时指标异常（确认中）` instead of `全部核心指标与服务运行正常`.
- **24h Oncall LLM Resilience, Coalescing & Non-Secret Runtime Metadata (`src/server/oncall/`, `src/server/daemon.ts`, `src/server/ledger.ts`, `src/client/components/SettingsDrawer.tsx`)**:
  - Added 1 automatic backoff retry on transient LLM network/timeout/HTTP 429/5xx failures in `FetchOncallLlmClient`.
  - Coalesced multiple unseen open incidents detected in the same `tickOnce()` into a single correlated LLM analysis run with `relatedIncidents`.
  - Added admin-only `oncall.meta.report` RPC persisted in `oncall_meta` (strictly non-secret: `llmConfigured`, validated `llmModel`, sanitized origin-only `llmBaseUrl`, `notifierConfigured`), fixing hardcoded `null` fields in `oncall.config.status` / Settings Drawer and preventing single transient fallback runs from falsely flipping `llmConfigured` to `false`.
- **SQLite Index Hygiene & Probe Daemon Threads (`src/server/ledger.ts`, `linux/probes/linux-probe.py`)**:
  - Dropped unused `samples_host_source_ts` index, added `samples_host_ts`, pruned stale `alert_streaks` older than 7 days, and triggered post-commit `PRAGMA wal_checkpoint(TRUNCATE)` after retention deletes.
  - Replaced `ThreadPoolExecutor` in HTTP/TLS probes with bounded daemon threads so hung sockets never block Python process exit, and aligned multi-probe HTTP wait budget to `15.0s`.

## [0.5.0-beta.1] - 2026-11-30

### Added
- **24h Rule-Bound Independent Linux Oncall Service (`server-ops-oncall.service`)**:
  - Dedicated low-privilege `User=server-ops-oncall` / `Group=server-ops-oncall` service using Node 22 native `fetch` (zero heavy deps), physically isolated from `/etc/server-ops-agent/vaults.d/` (`0700 root:root`), reading API keys exclusively from `/etc/server-ops-agent/llm.d/oncall.json` (`0600`) and outbound webhook config from `/etc/server-ops-agent/notifiers.d/channels.json` (`0600`).
  - Added `--oncall-test` CLI probe to validate real LLM connectivity, latency, and JSON action parsing end-to-end without waiting for an incident.
  - Independent `/etc/server-ops-agent/rules.yaml` (`0644 root:root`, LLM read-only) enforcing Safe-by-Default L0–L3 policy matrix (factory default enables only L0 read-only evidence; all L1 auto-remediations off by default), target cooldown (`cooldownSec=1800`), 24h 2-failure circuit breaker escalating to L2, 6-step per-run cap, and Beijing natural-day run/token budget limits.
  - Seamless 100% pure-function fallback to V2 deterministic alerts & 07:00 report whenever API keys are absent, provider APIs fail/rate-limit, or daily budgets are exhausted.
  - Extended SQLite WAL ledger (`agent_runs`, `agent_proposals`, `action_cooldowns` with 30-day retention pruning and `schemaVersion: 1`) with full N-1 `v0.4.0-beta.5` live upgrade compatibility.
- **L1 Security Hardening & Preset Cache Cleanup (`cache.prune`)**:
  - Added root-side policy enforcement (`job-runner.py` directly validating `/etc/server-ops-agent/rules.yaml`, service allowlist, `cachePrune` kill-switch, and `observe` / `enforce` mode) alongside oncall-side double validation.
  - Added fixed-preset `cache.prune` action (`docker_build_cache`, `apt_cache`) with strict path/age/size bounds and root-enforced `off` / `observe` / `enforce` mode.
- **Interactive Monitoring Charts, Health Matrix Type Badges & Time Machine Subtree Rollup**:
  - Added mouse-hover crosshair, active point highlight, gap-band notice, and floating Beijing-time tooltips to CPU/Memory trend charts and SSH 24h bar chart.
  - Added dynamic type breakdown counts (`容器 / HTTP 探针 / 常驻进程组 / 业务探针`) and per-tile category tags to the Service & Business Health Matrix.
  - Added Merkle `dir_hash`-accelerated subtree change rollup (`subtreeChanges` per folder) and `本层变动速览` quick-jump bar in Time Machine so nested additions/modifications/deletions are visible immediately from the root directory.
- **Four-Lock Time Machine Atomic Restore (`restore.verify` + `restore.apply`)**:
  - Lock 1 isolated verification (`nginx -t` / structural checks) → Lock 2 automatic original backup to data-volume `rollback-orig/` preserving `uid`/`gid`/`mode` + 8 GiB space check + `O_NOFOLLOW` → Lock 3 sanitized Exact Diff human confirmation card (`confirmToken` + `expectedSha256`) → Lock 4 atomic `os.replace` + optional allowlisted `reloadUnit` + HTTP `probeUrl` check with automatic instant rollback on failure.
- **Sanitized Bounded Deep Inspection & 22 Native Workspace Tools**:
  - Added `linux/probes/readonly-inspect.py` enforcing allowlisted paths, credential regex redaction, hard caps (logs ≤300 lines / 32 KiB, config/diff ≤64 KiB) with honest `truncated` / `omittedLines` / `totalBytes` metadata, never reading `/proc/<pid>/environ` or secret directories.
  - Expanded DSH workspace tools from 13 to 22 (`inspect_service_logs`, `inspect_runtime_state`, `read_sanitized_config`, `control_allowlisted_service`, `verify_and_diff_restore`, `apply_restored_file`, `read_oncall_status`, `decide_oncall_proposal`, `advise_backup_coverage`) plus `added`/`modified`/`deleted` support in `find_missing_workspace_items` preserving `metadataComplete=false => modified: null`.
- **Smart Backup Governance, Trend Precursors & Route A Outbound Webhooks**:
  - Added `linux/probes/backup-advisor.py` (uncovered `/etc/*`, custom systemd units, `/var/www`/`/srv`, docker mounts & `node_modules`/cache bloat exclusions), single-snapshot ≥50% `mass_deletion` anomaly detection, disk/TLS trend precursors strictly guarded by `lowConfidence !== true`, and Route A one-way outbound sanitized Webhook notifier (Feishu/DingTalk/WeCom/Telegram/generic, zero public inbound listening ports).
- **Illustrated Usage Guide & Public Docs**:
  - Added sanitized architecture SVG, Retina UI screenshots (`docs/images/`), illustrated `README.md`, and standalone GitHub Pages guide (`guide.html`).
- **Desktop Workbench V3 Enhancements & Gate A5/A6/A7 + Gate C10**:
  - Added Overview 24h AI oncall summary & pending L2 CTA, Time Machine Four-Lock Apply Modal (strictly ID-bound), Activity Tab `AI 值守与审批` L2 approval queue & "让 Agent 解读早报", and Settings Drawer 24h rules/budget/isolation panel.
  - Added `INV-redact`, `INV-apply-rollback`, `INV-oncall-rules`, `a5`/`a6`/`a7` test gates, Webhook leak scanning in `scripts/publish-beta.mjs`, and `C10-oncall-safety` in `scripts/verify-live.mjs`.

### Fixed & Optimized
- **Derived Remote Backup Vault Filtering**: Fixed Time Machine filter selection for derived cloud vaults (e.g. Baidu Cloud / Google Drive) so clicking remote vault chips displays matching snapshots instead of throwing `Unknown backup vault`.
- **Probe Timeout & Mount Hygiene**: Parallelized TLS certificate checks (with 6h per-UID file cache) and HTTP probes in `linux/probes/linux-probe.py`, filtered systemd private namespace bind mounts (`/tmp`, `/var/tmp`, `systemd-private-*`), added `sectionDurationsMs`, and raised sampler timeout from 20s to 45s with diagnostic stderr logging.
- **1.14M-Row Full-Scale Catalog Search & Diff Performance**: Eliminated duplicate full-table scans and per-row `lower()` allocations in `src/server/backup/contract.ts`, bringing 1,140,000-row `FULL_SCALE=1` search (<800ms) and diff (<2s, RSS delta <120 MB) cleanly within budget.
- **Linux Upgrade & Rollback Hardening**: Fixed `install-linux.sh` to create the `server-ops-oncall` system group prior to `llm.d/` provisioning, restart companion units (`server-ops-oncall.service`, `server-ops-jobs.path`, timers) on failed-upgrade rollback, and include `/usr/sbin` in `server-ops-jobs.service` `PATH` for native `nginx -t`.
- **Cross-View L2 Approval Sync**: Triggered immediate Overview summary refresh after approving/rejecting an L2 proposal in `ActivityTab.tsx`.

## [0.4.0-beta.5] - 2026-11-29

### Fixed
- **P1-H1b Honest `modified: null` When Repository Metadata Is Incomplete (`INV-change-summary`)**:
  - Updated `linux/catalog-export.py` (`compute_sqlite_diff_summary` & `populate_change_summaries`) so that whenever either side of an adjacent materialized snapshot pair has `metadataComplete: false` (e.g. `duplicity-legacy` without `size`/`mtime`) or any same-name regular file pair has `NULL` `size`/`mtime`, `changeSummary.modified` is emitted as `null` with `reason: 'metadata_incomplete'` instead of fabricating `0`, while `added` and `deleted` continue reporting real non-negative integers.
  - Updated `src/shared/protocol.ts` (`DiffResponse['summary']` allows `modified: number | null` and optional `reason?: string`), `src/server/backup/{contract,duplicity-legacy,restic}.ts` (`diffCatalogSnapshots` / `executeSqlAttachedDiff` & `normalizeSnapshotChangeSummary`), and `src/plugin/tools/backup.ts` to consistently output and pass through `modified: null` + `reason: 'metadata_incomplete'` without coercing to `0`.
  - Updated `src/client/tabs/TimeMachineTab.tsx` to render `+N ~— -M` (`~—` with tooltip instead of `~0`) when `modified === null`, and to display `此仓库无法识别修改，只显示新增和删除` in `onlyChanged` mode when `metadataComplete === false`.

### Added
- **P1-H1b Gate A2 & Gate C C9 Enforcement**: Extended `assertChangeSummaryHonesty` (`test/invariants/index.ts`), `test/gates/a2-semantic-invariants.test.ts`, `test/client/ui.test.ts`, and `scripts/verify-live.mjs` (`C9-change-summary-honesty`) to enforce `modified: null` + `reason: 'metadata_incomplete'` on incomplete-metadata adjacent snapshots.

## [0.4.0-beta.4] - 2026-11-29

### Fixed
- **P1-H1 Honest Snapshot `changeSummary` Counts (`INV-change-summary`)**:
  - Updated `linux/catalog-export.py` (both `duplicity-legacy` and `restic`) to compute exact `{ added, modified, deleted }` counts via SQLite `ATTACH DATABASE` + `parents.dir_hash` Merkle fast path only for chronologically adjacent materialized snapshot pairs.
  - Emitted `null` counts + explicit `reason` (`unindexed` / `prev_unindexed` / `oldest_snapshot`) whenever the current or preceding adjacent snapshot is unmaterialized or absent, and `totalFiles: null` for unmaterialized snapshots (never fabricating `0/0/0` or `totalFiles: 0`).
  - Updated `src/shared/protocol.ts`, `src/server/backup/{contract,duplicity-legacy,restic}.ts`, and `src/plugin/tools/backup.ts` to faithfully propagate `null` and `reason` without coercing to `0`.
  - Updated `src/client/tabs/TimeMachineTab.tsx` to render `— 未计算` with explanatory Chinese tooltips when `changeSummary` counts are `null`.
- **P2-7 Time Machine Unindexed Notice Localization**: Localized backend `SNAPSHOT_UNINDEXED` / `COMPARE_SNAPSHOT_UNINDEXED` messages in `TimeMachineTab.tsx` to clear Chinese guidance instead of surfacing raw English error strings.
- **P2-1 Manual Install Asset Name Alignment**: Aligned `buildManualInstallInstructions` in `src/plugin/deployment.ts` with the actual `pack:linux` / GitHub Release asset name `linux-release.tgz`, backed by a unit test assertion.
- **P2-2 Test Privacy Hygiene**: Replaced the real host `serverId` prefix in `test/client/ui.test.ts` with a synthetic ID and expanded privacy scanning in `scripts/publish-beta.mjs` and `test/client/ui.test.ts` to cover `test/`.
- **P2-3 N-1 Legacy Job Receipt Compatibility Replay**: Restored `job.status` / `job.list` replay test coverage for `test/fixtures/n-1/job-receipt.v0.4.0-beta.2.json` (without `schemaVersion`) alongside `schemaVersion: 1` enforcement on newly emitted receipts.

### Added
- **`INV-change-summary` & Gate C `C9-change-summary-honesty`**: Added `assertChangeSummaryHonesty` to `test/invariants/index.ts`, A2 semantic invariant tests for both `duplicity-legacy` and `restic`, and live Gate C check `C9-change-summary-honesty` in `scripts/verify-live.mjs`.

## [0.4.0-beta.3] - 2026-11-29

### Fixed (7 Production Issues + Contract & Reliability Hardening)
- **#1 Cordis 4.1.0 `userQuestions` Injection (`workspace-tool`)**: Declared `userQuestions` in `workspace-tool.ts` `inject` list and hardened `resolveUserQuestions` / `askUserConfirmation` so human confirmation cards for `recover_workspace_items` and `deploy_install` no longer fail with `without inject` and fail closed on missing/aborted confirmation channels.
- **#2 Million-Row Time-Machine `diff` & Unindexed Snapshot Honesty**: Replaced full-table JS `Map` diffing with normalized path-dictionary SQLite tables (`parents(id, path, dir_hash)` + `files WITHOUT ROWID`) and SQLite `ATTACH DATABASE` engine-side diff/pagination; added Merkle `parents.dir_hash` fast path to skip identical subtrees (<1.5s across 1.14M-row snapshots on production VPS and low RSS delta); fixed cached SQLite `totalFiles` recount; explicitly flagged unmaterialized snapshots as `indexed: false, state: 'unindexed'` and rejected `diff` / `onlyChanged` without fabricating fake entries.
- **#3 Root `/` Disk Footprint Budget (≤ 300 MB) & Non-`/` Data Volume Support**: Stripped `include/`, `share/doc/`, `share/man/` from bundled Node runtime; added strict `storage` (`dataDir`, `catalogMaxSnapshots`, `restoreTtlHours`, `restoreMaxTotalMb`) and `watchDirs` schema in `profile.yaml`; updated `install-linux.sh` to auto-place `catalog/` and `restores/` on non-`/` data volumes (e.g. `/data`) while preserving B2 root-owned directory invariants; added `job-runner.py` 24h TTL + total-size purge for expired restore directories and on-demand `catalog.materialize`.
- **#4 `mount:/` `topDirs` Cross-Filesystem Isolation & `NULL` Delta Guard**: Added `dev_id` (`st_dev`) column and submount exclusion in `ledger.ts` so `mount:/` never mixes other filesystems; prevented `NULL` delta arithmetic; added throttled `du -skx` directory size collection in `linux-probe.py` + `sampler.ts`.
- **#5 Short-Window & Step-Jump Blind Extrapolation Guard**: Added 24h window coverage (<80%) and one-off step-jump detection in `ledger.ts` / `report.ts` / `sampler.ts` to suppress misleading linear `delta24hBytes` / `estimatedDaysLeft` extrapolations (`lowConfidence: true`).
- **#6 Daily Report Self-Healing & Legacy Signal Isolation**: Isolated retired legacy signals from active coverage denominators; automatically recomputed and repaired empty all-zero startup daily reports (`repairStaleDailyReports`) and aligned `ledger-import.mjs`.
- **#7 & #10 Backup Cloud-Copy Honesty & `schemaVersion: 1` Compatibility**: Exported real `repoSizeBytes` and remote cloud-copy summaries in `catalog-export.py` / `duplicity-legacy.ts`; added `schemaVersion: 1` across `status.json`, `snapshots.json`, job receipts, and KV `cachedOverview` with full N-1 (`v0.4.0-beta.2`) replay compatibility.
- **Gate B Reliability Fixes**: Persisted per-vault `status: "bad"` and actionable error hints (`restic unlock` on stale lock, missing password file, remote HTTP 401) in `catalog-export.py` with sibling vault isolation; cleaned up failed restore directories in `job-runner.py`; bounded per-connection SSH exec concurrency (`SSH_MAX_CONCURRENT_EXECS = 6`) in `ssh-client.ts` to prevent OpenSSH `MaxSessions` exhaustion.

### Fixed (Desktop UI & Report Polish)
- **UI-1 Settings Drawer**: Truncated long `serverId` with full tooltip, eliminated button overlap and horizontal overflow in both light and dark themes, and aligned drawer sync timestamp with the top bar.
- **UI-2 Time Machine**: Displayed `repoSizeBytes` for indexed vaults (gracefully hiding `null` remote sizes) and rendered relative parent paths beneath nested search results.
- **UI-3 Activity & Daily Reports**: Ordered daily reports newest-first, aligned backup copy summaries with Overview, and prevented stale detail flash when switching expanded reports.

### Added
- **Gate A / B / C Verification Infrastructure**: Added `test/gates/` (A1 Cordis contract, A2 semantic invariants, A3 time replay, A4 1.14M-row scale/budget), N-1 sanitized fixtures, repeatable Docker `systemd` SSH test target (`pnpm qa:target`), and `scripts/verify-live.mjs`.

## [0.4.0-beta.2] - 2026-11-28

### Security & Reliability
- **B1 Privilege Hardening**: Removed `docker` group from unprivileged `server-ops` user; moved container/supervisor inspection to root-side `server-ops-container-probe.timer`/`.service` writing sanitized JSON (`0640 root:server-ops-read`).
- **B2 Symlink Hijack Elimination**: Relocated root-written state (`results`, `restores`, `catalog`, `probes`) under `/var/lib/server-ops-agent-root/` (`0755 root:root`, subdirs `0750 root:server-ops-read`), isolated `job-runner.lock` in `RuntimeDirectory=server-ops-agent-jobs`, and enforced `O_NOFOLLOW` + `dirfd` + UID validation.
- **B3 Honest Public Index**: Removed unpublished versions from `index.json` and introduced `scripts/publish-beta.mjs` for verified `@beta` publishing and post-publish index sync.
- **N1–N4**: Stripped build region path comments, added release tarball absolute-path scan, preserved failed receipt `kind`, and enabled 30-day SQLite sample retention cleanup.

## [0.4.0-beta.1] - 2026-11-28

### Added
- Initial `v0.4` architecture release: 3-tab DSH workbench UI, dual-socket privilege-separated Linux daemon, `restic` first-class time machine + isolated recovery, and 13 native workspace operations tools.
