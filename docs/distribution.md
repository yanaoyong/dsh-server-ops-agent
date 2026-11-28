# DSH 服务器运维插件公开分发方案（`v0.4.0-beta.2`）

本插件采用 **单 npm 包分发 DSH 插件、GitHub Releases 分发同版本离线包与 Linux 服务端包、公开 `index.json` 用于 DSH 发现**。两端产物严格绑定同一版本号与 `protocolVersion: 1`，零公网端口，完全复用已有 SSH 通道。

---

## 一、构建产物与包边界

单一仓库（`dsh-server-ops-agent`）通过 `tsdown` 构建出 4 个明确入口，且 Linux 服务端发行包保持零外部 npm 依赖、严格小于 **1 MiB**：

| 产物 | 目标运行时 | 职责 |
| --- | --- | --- |
| `dist/plugin.js` | DSH Node 宿主 | 注册 `/server-operations/api` 路由、SSH 连接复用（5min 空闲回收）、KV 快照缓存与部署引擎 |
| `dist/workspace-tool.js` | DSH 原生会话 | 注册 13 个授权运维工具（观测 1 + 备份 6 + 恢复 3 + 部署 3），按工作区动态绑定主机 |
| `dist/client.js` | DSH Webview（`--dsw-alias-*`） | 注册侧栏入口与 3 Tab 工作台（总览 / 时间机器 / 动态与日报）+ 空态引导与设置抽屉 |
| `generated/linux-release.tgz` | Linux ARM64 / x86_64 | 内嵌 `server.js`、`install-linux.sh`、`dsh-server-ops`、`job-runner.py`、`catalog-export.py`、`container-probe.py`、`systemd` 单元与只读探针（`< 1 MiB`） |

`package.json` 通过以下字段声明 DSH 兼容性与加载入口：
- `engines.dsh`: `>=0.2.0-rc.2 || >=0.2.1-rc.2 || >=0.2.2-rc.1`
- `dsh.bundle.patch`: `./cordis.patch.yml`（同时注入工作台插件与 `server-ops-chat` 运维 Agent 预设）
- `dsh.client`: `{ platform: "web", immediately: true, inject: [...] }`
- `dsh.compatibility.dshReleases`: 声明各 RC / 正式版兼容状态，并与 `index.json` 保持同步

---

## 二、安装与首次连接流程

| 阶段 | 插件 / 服务端行为 |
| --- | --- |
| 1. 发现与安装 | 从 DSH 插件市场（`dsh-server-ops-agent@beta`）、公开索引 `index.json` 或 GitHub Release 离线 `.tgz` 安装。 |
| 2. 指纹校验与只读探测 | 核对管理员提供的 SHA-256 主机指纹，探测目标 Linux 的架构、`systemd`、Node 22 兼容性、挂载点与 `restic` 状态（也可在原生会话通过 `deploy_probe` 完成）。 |
| 3. 确认并部署 | 在界面或通过 `deploy_install` 真人确认卡明确展示指纹、Node 22 LTS 自拉需求、权限组（`server-ops-read` / `server-ops-admin`）与只读 `profile.yaml` 范围；确认后上传内置同版 Linux 包、校验 SHA-256、启动权限三分服务并自动重连 SSH。 |
| 4. 日常运维与恢复 | 桌面端以 <500ms KV 缓存呈现总览，通过双 Unix Socket 区分只读与管理操作；所有恢复强制落入隔离目录，绝不覆盖原文件。 |

---

## 三、架构不变量与 V2 边界

1. **DSH 关闭行为不变**：DSH 退出或离线不影响 Linux 服务端采样、纯函数 07:00 日报与定时备份，桌面端零常驻守护进程。
2. **界面清单封闭**：严格收敛在「总览 / 时间机器 / 动态与日报」3 个核心 Tab 与设置抽屉，对话交互统一走 DSH 原生工作区。
3. **不做清单（V2 范围）**：不做自动自愈执行引擎、不做服务端 LLM 归因、不在 `profile.yaml` 中允许未知键或密钥、不在 V1 扩展除 `restic` 一等引擎与只读历史归档适配之外的新备份栈。

---

## 四、发布渠道与版本流程

1. **源码与索引仓库**：维护公开源码、兼容矩阵、安装文档与 DSH 公开插件索引 [index.json](https://raw.githubusercontent.com/yanaoyong/dsh-server-ops-agent/main/index.json)。 [DSH 打包文档](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md) · [DSH 插件索引规范](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/plugin-market.zh.md)
2. **单标签双产物发布**：从版本标签（如 `v0.4.0-beta.2`）一次构建：
   - DSH 插件包：`dsh-server-ops-agent-<version>.tgz`
   - Linux 服务端包：`server-ops-agent-linux-<version>.tgz`（与插件内嵌 `generated/linux-release.tgz` 逐字节一致）
   - 校验文件：`SHA256SUMS`
   三份产物同步上传至 [GitHub Releases](https://github.com/yanaoyong/dsh-server-ops-agent/releases)（`--prerelease` 对应 `beta`），再在登录 npm 后发布至 `beta` 标签。
3. **诚实的 `index.json` 索引更新**：`index.json` **严禁宣告 npm registry 上尚不存在的版本**。完成 `npm login` 后，直接执行一键脚本完成扫描、发布到 `@beta`、核验 `npm view` 并同步更新 `index.json`：
   ```sh
   npm login
   node scripts/publish-beta.mjs
   git add index.json && git commit -m "chore: advertise 0.4.0-beta.2 in index.json" && git push
   ```
   （若已手动运行 `npm publish --tag beta --access public`，可执行 `node scripts/publish-beta.mjs --sync-index` 校验并更新 `index.json`。）

---

## 五、公开脱敏与发布验收清单

每次发布前必须全部通过以下核验：

- **构建与测试全绿**：`corepack pnpm typecheck && corepack pnpm run build && corepack pnpm run pack:linux && corepack pnpm test && corepack pnpm run verify:release` 零失败。
- **三层脱敏审计（0 命中）**：
  1. 公开仓库工作树及发布 diff 零私人主机名、私人域名/IP、本机绝对路径与凭据残留；
  2. 解压 `dsh-server-ops-agent-<version>.tgz` 逐文件扫描零 `/Users/` 或 `/home/` 本机绝对路径、零敏感词、无测试文件、无私钥/凭据；
  3. 解压 `server-ops-agent-linux-<version>.tgz` 逐文件扫描零 `/Users/` 或 `/home/` 绝对路径、零敏感词，且体积严格 `< 1 MiB`。
- **干净环境实测验收**：
  - 在独立隔离临时目录从打包产物 `.tgz` 解压校验 `package.json` 声明、`cordis.patch.yml`、Node 22 ESM 加载 `dist/plugin.js` 与 `dist/workspace-tool.js`（确认 13 个工具与 `/server-operations/api` 路由注册）；
  - 在隔离 VM 沙箱内通过 `window.__ModuleLoader__.load` 加载 `dist/client.js`，验证 `main` / `sidebar.panellist` 注册及无主机空态 `OnboardingView` 零报错渲染；
  - 端到端验证双 Unix Socket 权限边界、只读/管理动词路由、`restic` 通用目录索引与 `job-runner.py` 隔离目录恢复校验。
