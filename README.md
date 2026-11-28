# DSH 服务器运维 Agent (`v0.4.0-beta.2`)

面向 DeepSeek Harness（DSH）的 Linux 运维、备份时间机器与原生运维会话插件。通过既有 SSH 连接直连服务器上的低权限守护进程，**零公网监听端口、桌面端零常驻后台**，在 DSH 内提供统一的监控总览、时间机器恢复与绑定主机的原生运维 Agent 工作区。

---

## 核心特性

### 1. 全新 3 Tab 运维工作台
- **全局顶栏 + 设置抽屉**：一键切换多台 Linux 主机、查看在线与最近同步时间、从「问运维 Agent」打开绑定目标主机的 DSH 原生工作区（`运维 · <主机名>`）。
- **Tab 1 · 总览（Overview）**：顶部状态定心条（内嵌可展开的每日 07:00 纯函数早报摘要）、2×2 核心 24h 趋势卡（CPU / 内存 / 磁盘挂载点及 24h 净变化与 Top 目录 / SSH 安全事件）、动态服务与探针矩阵、底部备份健康条。支持 DSH KV 快照缓存（<500ms 首屏渲染），冷连接自动刷新实时数据。
- **Tab 2 · 时间机器（Time Machine）**：展示本地与远端备份库状态、支持单端重试与立即触发快照；双栏快照浏览器（左栏时间轴 + 右栏分页目录表格、防抖搜索、「仅看较上一快照变化」筛选），支持一键发起安全隔离恢复。
- **Tab 3 · 动态与日报（Activity）**：统一筛选告警事件、每日 07:00 纯函数巡检日报与后台任务归档；所有深度排查统一在 DSH 左侧原生工作区完成，页面内零手搓聊天框。

### 2. 权限三分 + 零公网端口架构
- **SSH 瘦身转发入口（`/usr/local/bin/dsh-server-ops`）**：通过 DSH 单 SSH 连接复用（5 分钟空闲自动回收、强制 SHA-256 主机指纹校验），每次请求按 RPC 动词路由至对应 Unix Socket，读完即退无孤儿进程。
- **双 Unix Socket 低权限守护进程（`server-ops-daemon`）**：以低权限 `User=server-ops` 运行（开启 `ProtectSystem=strict` 与 `NoNewPrivileges`，**绝不加入 `docker` 组**），负责 60 秒采样、SQLite WAL 账本（含 30 天自动留存清理）与纯函数 07:00 日报，**永不持有任何备份凭据或密钥**：
  - `read.sock`（`server-ops-read` 组）：仅允许只读观测、快照目录浏览与任务状态查询；
  - `admin.sock`（`server-ops-admin` 组）：仅允许写入经 schema 校验的 `0600` 异步任务请求文件（如立即快照、远端重试、安全隔离恢复）。
- **Root 只读探测与白名单任务执行器**：所有 root 写入目录统一隔离在 root 所有父目录 `/var/lib/server-ops-agent-root/` 下（`results/`、`restores/`、`catalog/`、`probes/` 均为 `0750 root:server-ops-read`，`server-ops` 仅只读），并通过 `O_NOFOLLOW` + `dirfd` 彻底杜绝符号链接劫持：
  - `server-ops-container-probe.timer` → `.service`：每 60s 以 root 执行只读容器/supervisor 探测并导出脱敏快照；
  - `server-ops-jobs.path` → `server-ops-jobs.service`：`oneshot` 触发执行，独占 `RuntimeDirectory=server-ops-agent-jobs` 锁文件，校验 `O_NOFOLLOW`、UID 与 `0600` 权限后按白名单动词与 8 GiB 空间预留执行任务。

### 3. `restic` 一等通用时间机器与安全隔离恢复
- 将 **`restic`** 作为公开版一等通用备份引擎，默认支持「本地仓库 + 远端存储（S3 / rclone 等）」，向后兼容 `restic 0.12+` v1 与 v2 仓库（绝不自动执行破坏性仓库格式迁移）。
- 通过定时只读索引导出（`catalog-export.py`）生成轻量快照目录索引，实现毫秒级目录浏览、关键词检索与跨快照差异对比（`diff`）。
- **绝对不覆盖原文件**：无论是 UI 操作还是 Agent 调用，所有恢复均强制先预览目标路径与空间检查、生成一次性 `confirmToken` 并经真人确认，再由 root 执行器恢复到独立的隔离目录 `/var/lib/server-ops-agent-root/restores/<jobId>/files`。

### 4. 13 个原生运维会话工具（含 3 个 Agent 引导部署工具）
在 DSH 原生运维工作区中，Agent 自动受限于以下 13 个授权工具（按当前工作区 `serverId` 动态绑定目标主机）：
- **Agent 引导部署（3 个）**：
  - `deploy_probe`：只读探测目标主机的 OS/架构、systemd、Node 运行时、Docker、挂载点、`restic` 与 `sudo` 能力（未提供指纹时先返回 SHA-256 主机指纹供用户核对）；
  - `deploy_install`：通过 DSH `userQuestions` 真人确认卡明确展示主机指纹、Node 22 LTS 自拉需求、授予的用户组与初始只读 `profile.yaml` 范围，经确认后上传校验安装包、部署服务并强制重连 SSH 验证；
  - `deploy_status`：检查目标主机或当前工作区主机的守护进程、双 Unix Socket 与任务执行器就绪态。
- **主机观测（1 个）**：`read_host_observations`（快照总览、事件/日报/任务编号取证、资源与动态挂载点历史趋势）。
- **备份时间机器（6 个）**：`read_backup_status`、`list_backup_snapshots`、`browse_backup_files`、`trigger_backup_snapshot`、`retry_backup_destination`、`read_backup_job`。
- **受控隔离恢复（3 个）**：`find_missing_workspace_items`、`recover_workspace_items`（强制预览 + 真人确认卡）、`read_workspace_recovery`。

---

## 架构不变量与不做清单（V2 范围）

### 两条架构不变量
1. **DSH 关闭行为不变**：DSH 桌面端关闭或本机离线后，Linux 服务器继续由独立 `systemd` 守护进程完成 60s 采样、SQLite WAL 记录、纯函数 07:00 日报与定时备份；DSH 桌面端零常驻后台进程，重新打开即通过 SSH 同步最新状态。
2. **界面清单封闭**：导航严格收敛为 3 个核心 Tab（总览 / 时间机器 / 动态与日报）+ 全局顶栏与设置抽屉；所有对话式交互统一走 DSH 原生工作区，不新增内嵌聊天框或冗余演练页。

### 明确不做清单（V2 范围）
- **不做自动自愈/无人值守修复引擎**：`/etc/server-ops-agent/profile.yaml`（`root:root 0644`）仅接受只读监测、阈值与 07:00 日报参数，严格 schema 校验会拒绝一切未知键、自动修复键与凭据键。
- **不做服务端 LLM 归因**：每日 07:00 早报与告警完全基于纯函数规则生成，服务端不保存任何模型 API Key。
- **不在 V1 扩展额外备份引擎**：公开版专注 `restic` 一等引擎（并保留冻结历史归档的只读/恢复适配能力），不引入多套互不兼容的新备份工具栈。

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
   - DSH 插件离线包：`dsh-server-ops-agent-0.4.0-beta.2.tgz`
   - Linux 服务端离线包：`server-ops-agent-linux-0.4.0-beta.2.tgz`
   - 校验清单：`SHA256SUMS`

更多配置细节见：
- [安装、升级、权限组与 restic 接入指南](DSH-Linux-首次连接.md)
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
cp generated/linux-release.tgz server-ops-agent-linux-0.4.0-beta.2.tgz
shasum -a 256 dsh-server-ops-agent-0.4.0-beta.2.tgz server-ops-agent-linux-0.4.0-beta.2.tgz > SHA256SUMS
```

`corepack pnpm run pack:linux` 会生成小于 1 MiB 的零依赖 Linux 服务端发行包并内置到 DSH 插件中；发布时将该 Linux 包、插件 `.tgz` 与 `SHA256SUMS` 同步上传至 GitHub Release，并将插件包发布至 npm `beta` 标签。

本项目采用 [MIT 许可证](LICENSE)。插件包内的 `generated/ssh-licenses.txt` 记录内置 SSH 依赖的开源许可信息。
