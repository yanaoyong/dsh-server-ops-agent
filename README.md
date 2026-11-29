# DSH 服务器运维 Agent (`v0.5.0-beta.1`)

面向 DeepSeek Harness（DSH）的 Linux 24h 规则受控 AI 运维、智能备份时间机器与原生运维会话插件。通过既有 SSH 连接直连服务器上的低权限守护进程，**零公网监听端口、桌面端零常驻后台**，在 DSH 内提供统一的监控总览、四重锁原子时间机器与绑定主机的原生运维 Agent 工作区。

---

## 核心特性

### 1. 3 Tab 运维工作台 + 24h AI 值守总览
- **全局顶栏 + 设置抽屉**：一键切换多台 Linux 主机、查看在线与最近同步时间、从「问运维 Agent」打开绑定目标主机的 DSH 原生工作区（`运维 · <主机名>`），并在设置抽屉查看 24h AI 值守开关、`/etc/server-ops-agent/rules.yaml` 生效状态、每日预算与 `llm.d/` 隔离配置状态。
- **Tab 1 · 总览（Overview）**：顶部状态定心条（内嵌 24h AI 值守摘要、每日 07:00 纯函数/AI 点评早报摘要与待审批 L2 提案直达入口）、2×2 核心 24h 趋势卡（CPU / 内存 / 磁盘挂载点及 24h 净变化与 Top 目录 / SSH 安全事件）、动态服务与探针矩阵、底部备份健康条。支持 DSH KV 快照缓存（<500ms 首屏渲染），冷连接自动刷新实时数据。
- **Tab 2 · 时间机器（Time Machine）**：展示本地与远端备份库状态、支持单端重试与立即触发快照；双栏快照浏览器（左栏时间轴 + 右栏分页目录表格、防抖搜索、「仅看较上一快照变化」与 `added/modified/deleted` 差异筛选），支持一键发起安全隔离恢复、脱敏 Exact Diff 预览与**四重锁原子回填**。
- **Tab 3 · 动态与日报（Activity）**：统一筛选「AI 值守与审批（L2 待审批提案审批/拒绝与 AI 值守轨迹）」「告警事件（含磁盘/TLS/大面积删除趋势前兆）」「每日 07:00 早报（支持一键让 Agent 解读）」与「后台任务归档」；所有深度排查统一在 DSH 左侧原生工作区完成，页面内零手搓聊天框。

### 2. 权限四分 + 24h 独立值守 LLM + 零公网端口架构
- **SSH 瘦身转发入口（`/usr/local/bin/dsh-server-ops`）**：通过 DSH 单 SSH 连接复用（5 分钟空闲自动回收、强制 SHA-256 主机指纹校验），每次请求按 RPC 动词路由至对应 Unix Socket，读完即退无孤儿进程。
- **双 Unix Socket 低权限守护进程（`server-ops-daemon`）**：以低权限 `User=server-ops` 运行（开启 `ProtectSystem=strict`、`NoNewPrivileges` 与 `InaccessiblePaths` 物理隔离 `vaults.d/`、`llm.d/`、`notifiers.d/`，**绝不加入 `docker` 组**），负责 60 秒采样、趋势前兆评估、SQLite WAL 账本（含 30 天自动留存清理）与纯函数 07:00 日报：
  - `read.sock`（`server-ops-read` 组）：仅允许只读观测、脱敏排障取证、快照目录浏览与 AI 值守记录查询；
  - `admin.sock`（`server-ops-admin` 组）：仅允许写入经 schema 校验的 `0600` 异步任务请求文件与 L2 审批决策。
- **24h 独立值守 LLM 服务（`server-ops-oncall.service`）**：以独立低权限 `User=server-ops-oncall` 运行（Node 22 原生 `fetch`、零重依赖，物理隔离 `vaults.d/`），仅可读取 `/etc/server-ops-agent/llm.d/`（`0600`）与 `notifiers.d/`（`0600`）；严格遵循 `/etc/server-ops-agent/rules.yaml`（`root:root 0644`，LLM 不可自改）的 L0–L3 安全矩阵。未配 Key、API 异常或触发每日预算时，**100% 无缝退化回纯函数告警与 07:00 日报**；可选单向出站脱敏 Webhook（飞书 / 钉钉 / 企业微信 / Telegram / 通用）提醒离线用户回 DSH 审批，严守零公网入站端口。
- **Root 只读探测与白名单任务执行器**：所有 root 写入目录统一隔离在 root 所有父目录 `/var/lib/server-ops-agent-root/` 下（`results/`、`restores/`、`catalog/`、`probes/` 均为 `0750 root:server-ops-read`），并通过 `O_NOFOLLOW` + `dirfd` 彻底杜绝符号链接劫持：
  - `server-ops-container-probe.timer` → `.service`：每 60s 以 root 执行只读容器/supervisor 探测并导出脱敏快照；
  - `server-ops-jobs.path` → `server-ops-jobs.service`：`oneshot` 触发执行，独占 `RuntimeDirectory=server-ops-agent-jobs` 锁文件，校验 `O_NOFOLLOW`、UID 与 `0600` 权限后按白名单动词执行任务（快照、远端重试、隔离恢复、四重锁原子回填、白名单服务控制、陈旧 restic 锁清理）。

### 3. `restic` 一等智能时间机器与四重锁原子回填
- 将 **`restic`** 作为公开版一等通用备份引擎，默认支持「本地仓库 + 远端存储（S3 / rclone 等）」，向后兼容 `restic 0.12+` v1 与 v2 仓库（绝不自动执行破坏性仓库格式迁移）。
- **智能备份治理**：内置只读漏备与膨胀目录盘点（`/etc/*`、自定义 systemd unit、`/var/www`、`/srv`、Docker 挂载卷与 `node_modules`/缓存膨胀检测），以及单快照大面积异常删除（`≥50%` 文件骤减）预警。
- **四重锁原子回填（`restore.verify` + `restore.apply`）**：
  1. **隔离区体检**：先恢复至 `/var/lib/server-ops-agent-root/restores/<jobId>/files`，校验文件存在性、类型、大小与可选语法检查；
  2. **原件自动备份**：覆盖前将现有文件完整备份至数据卷 `rollback-orig/`（保留 `uid`/`gid`/`mode`、校验 8 GiB 空间余量与 `O_NOFOLLOW`，24h TTL 自动清理）；
  3. **脱敏 Exact Diff 真人强确认**：展示经凭据正则脱敏且诚实标注截断的完整 unified diff，生成一次性 `confirmToken` 经真人确认；
  4. **原子替换与自动秒级回滚**：通过 `O_NOFOLLOW` + `os.replace` 原子替换目标文件，可选执行白名单 `reload` 并校验探针，若重载或探针失败**自动秒级回滚**至原件备份。

### 4. 22 个原生运维会话工具
在 DSH 原生运维工作区中，Agent 自动受限于以下 22 个受控工具（按当前工作区 `serverId` 动态绑定目标主机，严禁任意自由 shell）：
- **Agent 引导部署（3 个）**：`deploy_probe`、`deploy_install`（真人确认卡）、`deploy_status`。
- **主机观测与脱敏深排（5 个）**：`read_host_observations`、`inspect_service_logs`（≤300 行 / 32 KiB 脱敏与显式截断）、`inspect_runtime_state`（绝不读 `/proc/<pid>/environ`）、`read_sanitized_config`（白名单路径 + ≤64 KiB 脱敏）、`control_allowlisted_service`（白名单服务 reload/restart，真人确认卡）。
- **备份时间机器与治理（7 个）**：`read_backup_status`、`list_backup_snapshots`、`browse_backup_files`、`advise_backup_coverage`、`trigger_backup_snapshot`、`retry_backup_destination`、`read_backup_job`。
- **受控隔离恢复与四重锁回填（5 个）**：`find_missing_workspace_items`（支持 `added/modified/deleted` 且严守 `metadataComplete=false => modified: null`）、`recover_workspace_items`、`read_workspace_recovery`、`verify_and_diff_restore`、`apply_restored_file`（四重锁真人确认卡）。
- **24h AI 值守与 L2 审批（2 个）**：`read_oncall_status`、`decide_oncall_proposal`（L2 提案审批/拒绝）。

---

## 设计原则与四级安全边界（L0–L3）

### 两条架构不变量
1. **DSH 关闭行为不变**：DSH 桌面端关闭或本机离线后，Linux 服务器继续由独立 `systemd` 守护进程完成 60s 采样、SQLite WAL 记录、纯函数/AI 07:00 日报、定时备份与（可选开启的）24h 规则受控值守；DSH 桌面端零常驻后台进程，重新打开即通过 SSH 同步最新状态。
2. **界面清单封闭**：导航严格收敛为 3 个核心 Tab（总览 / 时间机器 / 动态与日报）+ 全局顶栏与设置抽屉；所有对话式深排与 L2 确认统一走 DSH 原生工作区与动态审批队列，不新增内嵌聊天框或冗余页面，绝不开公网入站监听端口。

### 四级受控安全边界（`/etc/server-ops-agent/rules.yaml`，`root:root 0644`，LLM 不可自改）
- **L0（默认开启 · 只读取证与无损建议）**：允许值守 LLM 调用脱敏只读工具（日志、运行态、白名单配置、备份目录与覆盖度盘点）完成根因归因、07:00 早报解读与趋势前兆研判。
- **L1（出厂默认全部关闭 · Safe-by-Default 按需勾选）**：仅允许管理员在 `rules.yaml` 显式勾选的白名单低风险动作（如解锁陈旧 restic 锁后重试、重启显式白名单内的服务、清理过期隔离目录），并硬约束：单目标冷却（默认 30 分钟）、24h 连败 2 次自动熔断升 L2、单轮最多 6 步、北京时间每日调用次数与 Token 预算熔断。
- **L2（必须真人强确认）**：涉及业务配置四重锁回填、非 L1 白名单服务控制或被熔断升级的修复动作，由值守 LLM 生成结构化提案进入 DSH「动态与日报」待审批队列（可选通过单向脱敏 Webhook 推送离线提醒），仅经真人在 DSH 确认后执行。
- **L3（永久硬禁止）**：严禁一切自由 shell 命令字符串、凭据/密钥目录读取（`vaults.d/`、`llm.d/`、`notifiers.d/`、`/proc/*/environ`）、自动改写 `rules.yaml` / `profile.yaml`、破坏性磁盘/仓库迁移或开放任何公网入站监听端口。

---

## 安装与分发

兼容范围：`engines.dsh` 支持 `>=0.2.0-rc.2 || >=0.2.1-rc.2 || >=0.2.2-rc.1`（已验证 `0.2.2-rc.5`）；Linux 服务端支持 ARM64 与 x86_64（`systemd` + OpenSSH + Python 3 + glibc）。

1. **DSH 插件市场安装（npm `beta` 标签）**：
   在 DSH 添加插件 `dsh-server-ops-agent@beta`。
2. **DSH 公开自定义插件索引**：
   在 DSH 启用「自定义插件索引」，向「发现」添加公开索引地址：
   `https://raw.githubusercontent.com/yanaoyong/dsh-server-ops-agent/main/index.json`
3. **GitHub Release 离线包与服务端包**：
   从 [GitHub Releases](https://github.com/yanaoyong/dsh-server-ops-agent/releases) 下载同版本产物并对照 `SHA256SUMS` 校验：
   - DSH 插件离线包：`dsh-server-ops-agent-0.5.0-beta.1.tgz`
   - Linux 服务端离线包：`linux-release.tgz`
   - 校验清单：`SHA256SUMS`

更多配置细节见：
- [安装、升级、权限组、24h 值守与 restic 接入指南](DSH-Linux-首次连接.md)
- [公开分发方案与验收标准](docs/distribution.md)

---

## 从源码构建

构建环境需要 Node.js `>=22.13`（带内置 `node:sqlite`）、`pnpm`（via `corepack`）与 Python 3。检出目标标签后运行：

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm typecheck
corepack pnpm run build
corepack pnpm run pack:linux
corepack pnpm test
npm pack
cp generated/linux-release.tgz linux-release.tgz
shasum -a 256 dsh-server-ops-agent-0.5.0-beta.1.tgz linux-release.tgz > SHA256SUMS
```

`corepack pnpm run pack:linux` 会生成小于 1 MiB 的零依赖 Linux 服务端发行包并内置到 DSH 插件中；发布时将该 Linux 包、插件 `.tgz` 与 `SHA256SUMS` 同步上传至 GitHub Release，并将插件包发布至 npm `beta` 标签。

本项目采用 [MIT 许可证](LICENSE)。插件包内的 `generated/ssh-licenses.txt` 记录内置 SSH 依赖的开源许可信息。
