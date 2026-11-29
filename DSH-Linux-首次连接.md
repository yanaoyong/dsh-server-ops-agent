# 在 DSH 连接并部署 Linux 服务器（`v0.5.0-beta.1`）

本指南适用于公开 beta `0.5.0-beta.1`。

- **DSH 兼容范围**：`>=0.2.0-rc.2 || >=0.2.1-rc.2 || >=0.2.2-rc.1`（已在 `0.2.2-rc.5` 验收）。
- **Linux 服务端要求**：`systemd`、OpenSSH、Python 3、`flock`、`tar`、`sha256sum` 及可运行 Node.js 22 的 glibc 环境（支持 Linux `arm64` 与 `x86_64`）。两端保持相同版本号。

---

## 一、在 DSH 安装插件

任选以下一种方式安装 `dsh-server-ops-agent`：

1. **通过插件市场 / 包名安装**：在 DSH 添加 `dsh-server-ops-agent@beta`。
2. **通过公开插件索引安装**：在 DSH 启用「自定义插件索引」，添加：
   ```text
   https://raw.githubusercontent.com/yanaoyong/dsh-server-ops-agent/main/index.json
   ```
3. **通过 GitHub Release 离线 `.tgz` 安装**：从 [GitHub Releases](https://github.com/yanaoyong/dsh-server-ops-agent/releases) 下载 `dsh-server-ops-agent-0.5.0-beta.1.tgz` 并核对 `SHA256SUMS` 后运行：
   ```sh
   dsh plugin --profile <你的profile> add "file:/path/to/dsh-server-ops-agent-0.5.0-beta.1.tgz" --offline
   ```

---

## 二、首次连接与 Agent 引导部署

### 方式 A：在「服务器运维」界面直接连接 / 部署
1. 打开侧栏「服务器运维」，在空态引导页或设置抽屉填写 SSH 主机地址、端口、用户名，以及服务器管理员核对过的 `SHA256:...` 主机指纹（可先在服务器执行 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` 获取）。
2. SSH 私钥可填写本机未加密私钥绝对路径；留空时插件会自动尝试 SSH Agent 及默认私钥（私钥始终保留在 DSH 宿主，不上传至服务器）。
3. 点击「验证并连接」：
   - 若服务器已安装同版守护进程，将直接接入并展示「总览 / 时间机器 / 动态与日报」3 个 Tab；
   - 若尚未部署且当前 SSH 账号具备 root 或免密 `sudo`，确认目标主机、版本与权限组后即可一键上传内置校验包、完成安装并自动重连 SSH；
   - 若为普通无 `sudo` 账号，页面会给出可直接交由管理员执行的标准安装命令。

### 方式 B：通过原生运维会话的 3 个部署工具引导安装
你也可以在 DSH 原生运维会话中直接让 Agent 协助接入新服务器：
1. **`deploy_probe`**：只读探测目标 Linux 的发行版、架构、`systemd`、Node 版本、Docker、挂载点、`restic` 与 `sudo` 能力；首次未传指纹时会先探测并返回 `SHA256:...` 主机指纹供你核对。
2. **`deploy_install`**：弹出 DSH 真人确认卡，逐项列出主机指纹、是否需要自拉官方 Node 22 LTS、授予的用户组与初始只读 `/etc/server-ops-agent/profile.yaml` 挂载点范围；仅在你点击「确认安装」后上传安装包、执行部署并强制重连 SSH 使新用户组生效。
3. **`deploy_status`**：随时复核目标主机的守护进程、`read.sock`/`admin.sock` 与 root 任务执行器就绪态。

---

## 三、手工离线安装、升级与回滚

从 GitHub Release 下载 `linux-release.tgz` 与 `SHA256SUMS`，核对 SHA-256 校验值后解压至服务器临时目录：

```sh
sha256sum -c SHA256SUMS --ignore-missing
mkdir -p /tmp/server-ops-release && tar -xzf linux-release.tgz -C /tmp/server-ops-release
cd /tmp/server-ops-release

# 1. 首次安装
sudo sh install-linux.sh install

# 2. 按需授予 SSH 登录用户权限组（将 opslogin 替换为实际 SSH 用户名；root 无需授组）
sudo usermod -aG server-ops-read -- opslogin
# 若需要从 DSH 触发立即快照、远端重试与隔离目录恢复，再授予管理组：
sudo usermod -aG server-ops-admin -- opslogin

# 3. 查看主机指纹供 DSH 连接核对
sudo ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

> 授予新用户组后，须**断开并重新建立 SSH 连接**才能生效。团队协作场景下，可为只读值班成员仅授予 `server-ops-read`，管理员授予 `server-ops-read` + `server-ops-admin`。

### 常用维护命令
- **升级**：`sudo sh install-linux.sh upgrade`（自动备份旧版本、`systemd` 单元与 `/usr/local/bin/dsh-server-ops`；若新版本健康检查失败，自动回滚至升级前状态，原 SQLite 账本与 DSH 工作区保持不变）。
- **回滚**：`sudo sh install-linux.sh rollback`（原子切回 `/opt/server-ops-agent/previous` 并校验就绪态）。
- **启停 / 卸载**：`sudo sh install-linux.sh start | stop | uninstall`（卸载保留 `/var/lib/server-ops-agent` 与 `/etc/server-ops-agent` 数据目录）。

---

## 四、运行时、安全边界与 `restic` 备份配置

### 1. Node.js 22 运行时（零污染系统环境）
安装器优先复用系统全局可用的带 `node:sqlite` 的 Node.js `>=22.13`（自动忽略 `/root/` 或 `/home/` 下的 `nvm` 路径以避免被 `ProtectHome=true` 拦截）。若系统未安装兼容 Node，安装器会在 `/opt/server-ops-agent/node` 按固定 SHA-256 下载校验官方 **Node.js 22.23.5 LTS**。离线服务器可将对应架构的 [官方 Node.js tar.xz](https://nodejs.org/dist/v22.23.5/) 提前放到 `install-linux.sh` 同目录下。

### 2. 权限四分与关键路径
| 路径 / 单元 | 权限 / 属主 | 职责与安全边界 |
| --- | --- | --- |
| `/usr/local/bin/dsh-server-ops` | `0755 root:root` | SSH 唯一执行入口，按动词转发至 `read.sock` 或 `admin.sock` |
| `server-ops-agent.service` | `User=server-ops` | 低权限守护进程（`ProtectSystem=strict`、`NoNewPrivileges`，**不含 `docker` 组**，物理隔离 `vaults.d/`、`llm.d/`、`notifiers.d/`），60s 采样、SQLite WAL（30 天留存清理）、趋势前兆与 07:00 纯函数早报 |
| `server-ops-oncall.service` | `User=server-ops-oncall` | 24h 规则受控值守 LLM 服务（Node 22 原生 `fetch`、零重依赖，物理隔离 `vaults.d/`），遵循 `rules.yaml` 执行 L0 只读取证、按需 L1 自动动作与 L2 提案入队；未配 Key 或超预算自动无缝退化回 V2 纯函数模式 |
| `server-ops-container-probe.timer` | `root` (`oneshot`) | 每 60s 以 root 执行只读容器/supervisor 探测，导出脱敏 JSON 至 `/var/lib/server-ops-agent-root/probes/containers.json`（`0640 root:server-ops-read`） |
| `server-ops-jobs.path` / `.service` | `root` (`oneshot`) | 监控 `/var/lib/server-ops-agent/jobs/` 中 `0600` 任务文件，使用 root 独占 `/run/server-ops-agent-jobs/job-runner.lock` 与 `O_NOFOLLOW`/`dirfd` 校验执行白名单任务（含四重锁原子回填与自动秒级回滚） |
| `server-ops-catalog-export.timer` | `root` (`oneshot`) | 定期导出备份快照只读目录索引与单快照删除比例异常至 `/var/lib/server-ops-agent-root/catalog/` |
| `/etc/server-ops-agent/profile.yaml` | `0644 root:root` | 只读监测配置（挂载点阈值、容器、HTTP 探针、日报时区与备份库元数据路径）；拒绝未知键、自动修复键与凭据键 |
| `/etc/server-ops-agent/rules.yaml` | `0644 root:root` | 24h 值守 L0–L3 安全策略与每日预算（出厂 Safe-by-Default 仅开 L0，L1 需显式勾选开启；LLM 不可自改） |
| `/etc/server-ops-agent/llm.d/` | `0700 server-ops-oncall` | 物理隔离的值守 LLM API Key 配置目录（文件 `0600`），与 `vaults.d/` 及 `server-ops` 采样守护进程互不可见 |
| `/etc/server-ops-agent/notifiers.d/` | `0700 server-ops-oncall` | 可选单向出站 Webhook 配置目录（文件 `0600`，支持飞书/钉钉/企微/Telegram/通用），仅发出脱敏摘要与 DSH 审批提示 |
| `/etc/server-ops-agent/vaults.d/` | `0700 root:root` | 仅 root 可读的备份库凭据/环境配置目录，`server-ops` 与 `server-ops-oncall` 均无权访问 |
| `/var/lib/server-ops-agent-root/` | `0755 root:root` | root 所有父目录，子目录 `results/`、`restores/`、`rollback-orig/`、`catalog/`、`probes/` 均为 `0750 root:server-ops-read`；普通恢复强制落盘至 `restores/<jobId>/files`，四重锁回填覆盖前必先备份原件至数据卷 `rollback-orig/`（24h TTL） |

### 3. 配置 `restic` 一等时间机器
1. 参考安装目录内的 `profile.example.yaml`，在 `/etc/server-ops-agent/profile.yaml` 的 `vaults:` 中声明本地与远端 `restic` 备份库元数据（不写入任何密码或 Token）。
2. 将 `restic` 仓库路径与密码文件配置在仅 root 可读的 `/etc/server-ops-agent/vaults.d/<vaultId>.json`（`chmod 0600`），并确保主机已安装 `restic`（兼容 `0.12+` v1 与 v2 仓库，插件绝不自动触发 `migrate upgrade_repo_v2`）。
3. 修改配置后运行 `sudo systemctl restart server-ops-agent`，并可手动执行一次 `sudo systemctl start server-ops-catalog-export.service` 立即刷新时间机器快照索引。

### 4. 按需启用 24h AI 值守与单向 Webhook（可选）
1. 在服务器以 root 复制 `rules.example.yaml` 至 `/etc/server-ops-agent/rules.yaml`（`chmod 0644`），按需调整 L1 白名单服务与每日预算上限（默认仅开启 L0 只读取证）。
2. 在 `/etc/server-ops-agent/llm.d/oncall.json` 写入 OpenAI 兼容或 DeepSeek API 凭据（`baseUrl`、`apiKey`、`model`），并设为 `chown server-ops-oncall:server-ops-oncall && chmod 0600`。
3. （可选）在 `/etc/server-ops-agent/notifiers.d/channels.json` 配置单向出站 Webhook 通道列表（`chmod 0600`），并执行 `sudo systemctl restart server-ops-oncall`。未配置时服务自动待机，100% 退化回纯函数告警与 07:00 日报。

> **架构不变量提醒**：关闭 DSH 桌面端不会中断服务器采样、07:00 日报、定时备份或 24h 规则受控值守；未显式经四重锁确认卡批准前，系统绝不覆盖业务原文件。
