# DSH 服务器运维 Agent (`v0.5.0-beta.3`)

Google Drive 回执以快照版本与远端验证时间为准。自快照开始 90 分钟后仍未验证会提示延迟，180 分钟后按失败处理。确认失败会立即显示。07:00 日报保留原结论，验证完成后另列同一快照的回执。业务探针须由主机管理员通过 `externalSampleDbs` 注册。

面向 **DeepSeek Harness（DSH）** 的 Linux 24h 规则受控 AI 运维、智能备份时间机器与原生运维会话插件。通过既有 SSH 连接直连服务器上的低权限守护进程，**零公网入站端口、桌面端零常驻后台**，在 DSH 内提供统一的监控总览、四重锁原子时间机器与绑定主机的原生运维 Agent 工作区。

> 📖 **在线图文使用指南（网页版）**：[https://yanaoyong.github.io/dsh-server-ops-agent/guide.html](https://yanaoyong.github.io/dsh-server-ops-agent/guide.html)  
> 📦 **npm 插件包**：[`dsh-server-ops-agent@beta`](https://www.npmjs.com/package/dsh-server-ops-agent) · **DSH 公开索引**：`https://raw.githubusercontent.com/yanaoyong/dsh-server-ops-agent/main/index.json` · **离线包与校验清单**：[GitHub Releases](https://github.com/yanaoyong/dsh-server-ops-agent/releases)

---

## 系统架构与安全边界

![DSH 服务器运维 Agent 架构与 L0-L3 安全边界](docs/images/00-architecture.svg)

核心架构坚持**两条不可违背的不变量**：
1. **DSH 关闭行为不变**：桌面端关闭或本机离线后，Linux 服务端继续由独立 `systemd` 守护进程执行 60s 采样、SQLite WAL 记录、每日 07:00 日报、定时备份与（可选开启的）24h AI 值守；重新打开 DSH 即经由既有 SSH 同步最新状态，桌面端零后台常驻。
2. **权限四分与零公网端口**：`server-ops`（观测/SQLite，绝不加入 `docker` 组）、`server-ops-oncall`（24h 独立 LLM 值守，物理隔离备份凭据）、`server-ops-container-probe`（root 只读容器探针）与 `server-ops-jobs`（root 白名单任务执行器 + `O_NOFOLLOW`）各司其职；全链路零公网入站监听端口。

---

## 快速上手（3 步接入）

### 第 1 步：在 DSH 安装插件（任选其一）

| 方式 | 适用场景 | 操作步骤 |
| :--- | :--- | :--- |
| **方式 A · 插件市场安装（推荐）** | 直接从 npm 公开源安装 | 在 DSH 左侧进入「插件」→ 添加 `dsh-server-ops-agent@beta` |
| **方式 B · 公开自定义插件索引** | 自动追踪 beta 版本更新 | 在 DSH 启用「自定义插件索引」→ 添加索引地址：<br>`https://raw.githubusercontent.com/yanaoyong/dsh-server-ops-agent/main/index.json` |
| **方式 C · GitHub Release 离线包** | 离线环境 / 手动校验 SHA256 | 从 [Releases](https://github.com/yanaoyong/dsh-server-ops-agent/releases) 下载 `dsh-server-ops-agent-0.5.0-beta.3.tgz` 与 `linux-release.tgz`，对照 `SHA256SUMS` 校验后导入 |

兼容范围：`engines.dsh` 支持 `>=0.2.0-rc.2 || >=0.2.1-rc.2 || >=0.2.2-rc.1`（已实测 `0.2.2-rc.5`）；Linux 服务端支持 **ARM64 / x86_64**（`systemd` + OpenSSH + Python 3 + glibc）。

### 第 2 步：添加 Linux 主机并校验 SSH 指纹
1. 点击 DSH 左侧导航栏的 **「服务器运维」**，在右上角打开 **「设置」** 抽屉并点击 **「添加主机」**。
2. 填写主机名称、IP/域名、SSH 端口、登录用户名与私钥路径（或本机 SSH Agent），点击 **「探测 SSH 指纹」** 核对并锁定服务器 SHA-256 指纹。
3. DSH 全程复用单条 SSH 通道（5 分钟空闲自动回收），无需额外开放任何防火墙端口。

### 第 3 步：由运维 Agent 引导部署服务端
1. 点击顶栏 **「问运维 Agent」**，自动进入绑定该主机的专属工作区（`运维 · <主机名>`）。
2. 发送「帮我部署或升级服务器运维服务端」，Agent 会依次执行：
   - `deploy_probe`：只读探测操作系统、架构、磁盘余量与当前版本；
   - `deploy_install`：弹出**真人确认卡**，经你确认后上传内置的零依赖 `linux-release.tgz` 并完成权限组初始化、`systemd` 单元安装与服务启动；
   - `deploy_status`：核验 `server-ops-daemon`、`server-ops-oncall` 与探针运行状态。

> 详细手工安装、权限组与 `restic` 仓库接入说明见 [DSH-Linux-首次连接.md](DSH-Linux-首次连接.md)。

---

## 核心界面图文指南

### 1. 总览（Overview）— 一屏掌握主机健康、24h 曲线与 AI 值守

![总览界面：顶部 AI 值守状态条、2x2 交互式趋势图、服务健康矩阵与备份保护条](docs/images/01-overview.png)

- **顶部状态定心条 & 24h AI 值守摘要**：实时展示主机在线态、最近同步时间、07:00 日报入口，以及 `server-ops-oncall` 的运行模式（`规则受控 AI 值守` 或 `V2 纯函数兜底`）、今日调用预算与待审批 L2 提案直达按钮。
- **2×2 核心资源与安全趋势卡（支持鼠标悬停交互）**：
  - **CPU 与系统负载 / 内存与 Swap**：支持切换 `6h / 24h / 7d` 窗口；鼠标移入曲线即显示垂直标尺与**北京时间精确数值浮窗**，采样缺口以灰纹区诚实标示（绝不虚假连线）。
  - **磁盘容量与 24h 增长**：按独立文件系统（`st_dev` 隔离）展示挂载点余量、24h 净变化与可用天数预估（样本不足时自动标示 `低置信度` 防误报）；点击任一挂载点可展开 Top 占用目录。
  - **安全与网关**：汇总 `systemd` 失败单元数、最近到期 TLS 证书（6h 缓存 + 并发检测）、以及近 24h SSH 异常尝试柱状图（悬停查看逐小时精确次数）。
- **服务与业务健康矩阵**：顶部自动按类别统计并展示每张卡片的类型标签（`容器` / `HTTP 探针` / `常驻进程组` / `业务探针`），一眼区分容器与探测项，不再混淆。
- **底部备份保护条**：展示本地仓库与远端云端副本状态，一键进入时间机器。

---

### 2. 时间机器（Time Machine）— 多端快照浏览、目录改动速览与四重锁原子回填

![时间机器界面：多存储端筛选、快照时间轴、本层变动速览条与四重锁安全恢复](docs/images/02-timemachine.png)

- **多存储端筛选与即时快照**：顶栏展示本地仓库 `[L]` 及远端异地副本（如 `[B] 百度网盘`、`[G] Google Drive` 或 S3/rclone 远端），支持点击标签按存储端过滤快照，或随时触发 **「立即创建快照」**。
- **直观的改动聚合与「本层变动速览」**：
  - 左侧时间轴标注每个时间点的变动统计（`+新增 ~修改 -删除`；仓库元数据不含 `size/mtime` 时诚实显示 `~—` 而不伪造 `0`）。
  - 右侧目录表格利用 Merkle `dir_hash` 自动向上汇总**每个目录树内部的变动计数**（如 `+18 ~4 -1`、`新增 +5`），并在表头提供 **「本层变动速览」** 快捷条，点一下即可直达有变动的深层目录，告别逐层盲翻。
- **四重锁安全恢复（`restore.verify` + `restore.apply`）**：
  1. **锁 1 · 隔离区体检**：先恢复到受控隔离目录 `/var/lib/server-ops-agent-root/restores/<jobId>/files`，校验文件完整性与可选语法检查（如 `nginx -t`）；
  2. **锁 2 · 原件自动备份**：覆盖前将线上原件完整备份至数据卷 `rollback-orig/`（保留 `uid/gid/mode`、校验 8 GiB 余量与 `O_NOFOLLOW`，24h 后自动清理）；
  3. **锁 3 · 脱敏 Exact Diff 真人强确认**：展示经凭据正则脱敏的 unified diff 并签发一次性 `confirmToken`，必须经真人在桌面端确认；
  4. **锁 4 · 原子替换与秒级自回滚**：通过 `O_NOFOLLOW` + `os.replace` 原子替换目标文件，可选执行白名单 `reload` 并校验探针；若重载或探针失败，**自动秒级回滚**至原件备份。

---

### 3. 动态与日报（Activity & Reports）— L2 审批队列、告警证据与 07:00 日报

![动态与日报界面：L2 待审批提案队列、告警事件与每日 07:00 日报](docs/images/03-activity.png)

- **AI 值守与 L2 审批队列**：当服务端值守 AI 判断需要高影响操作（如回填线上配置、重启非 L1 白名单服务、或某项 L1 自愈连败 2 次触发熔断升级）时，会生成带完整证据链与回滚方案的结构化提案，等待真人在 DSH 点击 **「批准执行」** 或 **「驳回」**。
- **告警事件与趋势前兆**：汇集磁盘骤增、TLS 证书临期、单快照大面积异常删除（`≥50%` 文件骤减）等事件，每条均支持一键 **「问运维 Agent 排查」**，自动带上下文切入原生工作区。
- **每日 07:00 早报**：服务端在每天 07:00 自动生成结构化早报（有 LLM 时附带 AI 点评，无 LLM 时自动纯函数生成），支持点击 **「让 Agent 解读早报」** 深入追问。

---

## 24h 服务端 AI 值守与 L0–L3 安全配置指南

服务端 24h 值守服务（`server-ops-oncall.service`）出厂默认运行在 **「安全只读模式（L0）」**：未配置 API Key 时自动 100% 退化为纯函数确定性告警与日报；配置任意 OpenAI 兼容 LLM 后即刻启用 AI 研判与日报解读。

### 四级安全边界一览（`/etc/server-ops-agent/rules.yaml`，`root:root 0644`，LLM 不可自改）

| 级别 | 定位 | 默认状态 | 典型能力与硬约束 |
| :---: | :--- | :---: | :--- |
| **L0** | 只读取证与无损建议 | **默认开启** | 读取脱敏日志（≤300 行 / 32 KiB）、白名单配置、运行态、备份覆盖度盘点、趋势研判与 07:00 日报解读 |
| **L1** | 白名单低风险自愈与缓存清理 | **默认全关（按需开启）** | 仅允许显式勾选的固定动作：清理陈旧 restic 锁并重试、重启白名单内指定 systemd 服务/容器、清理过期隔离目录、预设安全缓存清理（`docker_build_cache` / `apt_cache`，支持 `off` / `observe` / `enforce`）；**双层策略拦截**（值守侧 + root 执行器直读 `rules.yaml`）、单目标冷却（默认 30 分钟）、24h 连败 2 次自动熔断升 L2 |
| **L2** | 真人强确认提案 | **需真人审批** | 线上配置四重锁回填、非 L1 白名单服务重启、或被熔断升级的修复动作；统一进入 DSH「动态与日报」审批队列，可选单向 Webhook 离线提醒 |
| **L3** | 永久硬禁止 | **永久禁止** | 严禁自由 shell、严禁读取 `vaults.d/` / `llm.d/` / `notifiers.d/` / `/proc/*/environ`、严禁修改 `rules.yaml` 与 `profile.yaml`、严禁破坏性仓库迁移或开放公网监听端口 |

### 步骤 1：配置值守 LLM 凭据（仅 `server-ops-oncall` 可读）

在 Linux 服务器以 root 创建 `/etc/server-ops-agent/llm.d/oncall.json`（支持 DeepSeek、OpenAI 及任意 OpenAI-compatible 接口）：

```bash
sudo install -d -m 0750 -o root -g server-ops-oncall /etc/server-ops-agent/llm.d
sudo tee /etc/server-ops-agent/llm.d/oncall.json >/dev/null <<'EOF'
{
  "baseUrl": "https://api.deepseek.com/v1",
  "model": "deepseek-chat",
  "apiKey": "<YOUR_API_KEY>",
  "timeoutMs": 30000,
  "maxTokens": 800
}
EOF
sudo chown server-ops-oncall:server-ops-oncall /etc/server-ops-agent/llm.d/oncall.json
sudo chmod 0600 /etc/server-ops-agent/llm.d/oncall.json
```

### 步骤 2：配置 L0–L3 安全策略 `/etc/server-ops-agent/rules.yaml`

```yaml
schemaVersion: 1
enabled: true
l0:
  enabled: true
  maxStepsPerRun: 6
l1:
  restorePurgeExpired: true
  vaultUnlockStaleAndRetry:
    enabled: true
    minLockAgeSec: 1800
    allowVaults:
      - workspace
  serviceRestartAllowlisted:
    enabled: false
    allowUnits: []       # 仅填入允许自动重启的非核心 systemd 服务（禁止 sshd/dbus/firewalld 等 L3 单元）
    allowContainers: []  # 仅填入允许自动重启的业务容器名
  backupSnapshotNow:
    enabled: false
    allowVaults: []
  cachePrune:
    dockerBuildCache: observe   # off | observe | enforce（建议先 observe 演练，确认后再切 enforce）
    aptCache: observe           # off | observe | enforce
guardrails:
  cooldownSec: 1800
  maxConsecutiveFailures: 2
  failureWindowSec: 86400
budget:
  timezone: Asia/Shanghai
  maxDailyRuns: 30
  maxDailyTokens: 200000
morningReportEnhancement: true
```

### 步骤 3：重启服务并运行端到端 LLM 连通性自测

```bash
sudo systemctl restart server-ops-oncall.service
sudo -u server-ops-oncall /opt/server-ops-agent/runtime/bin/node \
  /opt/server-ops-agent/dist/server.js --oncall-test
```

当输出 `"status": "completed"` 与 `"mode": "llm"` 时，表示真实 LLM 链路、策略引擎与 JSON 动作解析均已就绪；DSH「总览」顶部的 AI 值守条也会同步变为 **「规则受控 AI 值守」**。

---

## 22 个原生运维会话工具

在 DSH 左侧绑定主机的原生运维工作区（`运维 · <主机名>`）中，Agent 严禁任意自由 shell，仅能调用以下 22 个受控工具：

| 分类 | 数量 | 工具列表 |
| :--- | :---: | :--- |
| **Agent 引导部署** | 3 | `deploy_probe`、`deploy_install`（真人确认卡）、`deploy_status` |
| **主机观测与脱敏深排** | 5 | `read_host_observations`、`inspect_service_logs`、`inspect_runtime_state`、`read_sanitized_config`、`control_allowlisted_service`（真人确认卡） |
| **时间机器与备份治理** | 7 | `read_backup_status`、`list_backup_snapshots`、`browse_backup_files`、`advise_backup_coverage`、`trigger_backup_snapshot`、`retry_backup_destination`、`read_backup_job` |
| **隔离恢复与四重锁回填** | 5 | `find_missing_workspace_items`、`recover_workspace_items`、`read_workspace_recovery`、`verify_and_diff_restore`、`apply_restored_file`（四重锁确认卡） |
| **24h AI 值守与审批** | 2 | `read_oncall_status`、`decide_oncall_proposal` |

---

## 更多文档与从源码构建

- 📖 **在线图文指南**：[https://yanaoyong.github.io/dsh-server-ops-agent/guide.html](https://yanaoyong.github.io/dsh-server-ops-agent/guide.html)
- 🔧 **首次连接、权限组与 restic 接入**：[DSH-Linux-首次连接.md](DSH-Linux-首次连接.md)
- 📦 **公开分发方案与验收标准**：[docs/distribution.md](docs/distribution.md)
- 📝 **完整变更日志**：[CHANGELOG.md](CHANGELOG.md)

从源码构建（需要 Node.js `>=22.13`、`pnpm` via `corepack` 与 Python 3）：

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm typecheck
corepack pnpm run build
corepack pnpm run pack:linux
corepack pnpm test
npm run verify:release
```

本项目采用 [MIT 许可证](LICENSE)。插件包内的 `generated/ssh-licenses.txt` 记录内置 SSH 依赖的开源许可信息。
