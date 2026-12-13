---
user_rowid: a8515e76-7b02-4baf-bedd-3ff011b1a9e5
ctime: 2026-12-13 23:08
utime: 2026-12-13 23:08
aliases:
  - A2A 桥可控写权限与超时长任务升级方案
  - A2A 写权限与长任务方案
---

# A2A 桥「可控写权限 ＋ 超时与长任务升级」方案（呈东城拍板）

> 状态：**待拍板方案（未改任何线上 Windows / Mac 桥权限配置）**。获批后再按本方案改代码、同步更新双端桥参数并交 43 号钱慧晴验收。

## 1. 现场暴露的两个真问题

1. **只读模式收到写指令，不直接拒绝，硬卡满 150 秒才报错**：Mac 端当前以 `--permission-mode plan`（只读）启动，收到「安装软件 / 下载代码」指令时不会立刻回「我只有只读权限」，而是闷头等到第 150 秒撞穿 `hook-bridge.mjs` 里写死的 `timeoutMs = 150_000` 才报超时失败，既白烧 Token 又误导调用方以为是网络卡住。
2. **冷启动本身就要 83–130 秒，150 秒硬上限几乎没有余量**：纯只读查机已经花掉 83–130 秒，离 150 秒只剩 20 秒；CLI 没暴露 `--timeout`，且下载、安装、构建这类动辄几分钟的真长任务目前没有异步回执机制，放在单轮对话里注定超时。

---

## 2. 方案一：跨机写权限分级边界（绝不裸开全权限）

把远端节点的权限明确分成三档，每台机器启动桥时只选一个档位，高危动作写死在代码里、不靠模型自觉：

| 档位 | 启动参数 / 适用节点 | 允许做什么 | 绝对禁止（硬拦截并写告警日志 `a2a-alerts.jsonl`） |
|---|---|---|---|
| **L0 只读档**（`readonly`，默认） | `--permission-mode plan`（现行默认） | 只读查机、看日志、查代码、查本地数据库 | 一切文件写入、软件安装、Shell 变更命令（命中立即 0-token 拒执） |
| **L1 受控写档**（`sandbox_write`，推荐给 Mac/Win 节点开启） | `--permission-mode acceptEdits` ＋ `--add-dir <限定工作目录>` ＋ `--allowedTools <显式白名单>` | 仅限**指定工作目录内**改文件（如 Mac 仅放开 `/Users/ashuo/a2a-mac` 与 `/Users/ashuo/apps`）；Shell 仅放开**命令白名单前缀**（`git status/pull/log/diff`、`docker ps/logs`、`brew install`、`npm/pnpm/uv/pip` 安装与构建、或经 52 审核封装好的本地脚本） | 1. 删库 / 删系统或根目录（`rm -rf /`、`DROP TABLE`、`--force` 破坏性清理）<br>2. 读写或外传 `.env`、密钥、Cookie、SSH 私钥、Token 文件<br>3. 修改 `AGENTS.md`、`CLAUDE.md`、`.claude/settings*.json`、技能白名单或系统计划任务<br>4. `sudo` 提权、修改系统网络/防火墙/代理、`git push --force`<br>5. 越出白名单目录写任何文件 |
| **L2 老板本机确认档**（`host_confirm`） | 任何超出 L1 白名单的动作 | 不跨机自动执行，桥直接返回结构化「待批单」（含拟执行的完整命令、影响目录、风险点），交老板在目标机本机执行或明确授权后再跑 | 同上，绝不因另一台机器发来一句话就自动提权 |

补充两道护栏：
- **发送方身份白名单（`--allow-write-from`）**：即使节点开了 L1 受控写，也只认白名单发送方（例如仅允许 `jingzong-01` 与 `win-main` 发写任务，外部或社区访客租户永远锁在 L0 只读）。
- **逐条写操作审计**：凡经 A2A 触发的 L1 写任务，除 `bridge.db` 事件账外，单记 `a2a-write-audit.jsonl`（时间、发送方、任务号、执行目录、工具调用摘要、退出状态、费用），老板随时可查。

---

## 3. 方案二：只读节点「快速拒执」（不再闷等 150 秒）

当节点处于 L0 `plan`（只读）模式时，加双层快速拦截：

1. **前置零消耗预检（`<10ms`、0 Token）**：
   - 若发送方在 payload 显式标了 `intent: "write"` / `require_write: true`，或正文命中明确写操作模式（如「安装 / 下载并安装 / brew install / npm install / 改代码 / 部署 / 删除 / 重启服务」且不含「只查 / 不要改 / 先评估」等只读限定），桥在唤醒 Claude **之前**直接秒回结构化结果：
     ```json
     {
       "ok": false,
       "route": "readonly_rejected",
       "code": "READONLY_MODE",
       "agent": "mac-agent",
       "permission_mode": "plan",
       "llm_tokens": 0,
       "message": "当前节点处于只读模式（plan），拒绝执行安装/写入类操作。请改发只读查询，或由管理员开启 L1 受控写档后重试。"
     }
     ```
   - 调用方 `fsj a2a send --wait` / `get` 立刻看到明确的「只读拒执」提示，**零等待、零 Token 浪费**。
2. **模型层兜底硬约束**：
   - 对边界模糊、进入 Claude 的消息，在 `plan` 模式的 `compactPrompt` 顶部固定加一句：「当前节点为严格只读模式；若任务需要安装软件、修改文件或执行变更命令，请立即用一句话说明『当前为只读模式，无法执行该写操作』并直接结束，严禁反复尝试或等待审批。」

---

## 4. 方案三：超时可配 ＋ 云端租约联动 ＋ 真长任务异步协议

### 4.1 放开 `--timeout` 并与云端租约 `leaseSeconds` 自动联动

- `fsj a2a bridge start/run` 新增 `--timeout <秒>`（默认从写死 `150` 秒上调到 **`300` 秒**，足够覆盖 130 秒冷启动 ＋ 正常多步查机/安装；最大上限 `900` 秒）。
- **租约联动校验**：云端信箱当前 `LEASE_SECONDS = 300` 秒（`mailbox-server.mjs:18`），客户端 `client.mjs` 已在执行期间每 `min(60, floor(leaseSeconds / 3))` 秒自动发 `POST /mailbox/lease/renew` 续租。升级点：
  1. 桥启动时固定把续租心跳设为 `≤ leaseSeconds / 3`（如 60 秒一次），并在日志里打印续租成功/失败计数；
  2. 若连续 2 次续租返回 `409 stale generation`（说明租约已丢给别的执行者），本地立刻中止当前超时子进程，防止同一任务在两处重复跑；
  3. 同步更新 `fsj a2a send` / `get` 的默认等待建议（单轮默认 `180s`，长任务传 `--wait 360` 或直接异步轮询）。

### 4.2 超过单轮上限的真长任务（如下载大镜像、编译构建）：两段式异步协议

不让 Claude 死等 10 分钟大下载，改为「**30 秒内先受理，后台跑任务，0-token 查进度**」：

1. **第一段（受理回执，≤30 秒返回）**：节点识别到是长耗时安装/下载/构建任务（或在 L1 下调用受控异步脚本启动后台进程），把标准输出重定向到独立日志，立即向信箱返回 `completed` 状态的结构化受理回执：
   ```json
   {
     "ok": true,
     "route": "async_job_accepted",
     "job_id": "job-20261213-a1b2",
     "pid": 48210,
     "log_file": "/Users/ashuo/.fsj/a2a-jobs/job-20261213-a1b2.log",
     "check_cmd": "fsj a2a send mac-agent --type job_status '{\"job_id\":\"job-20261213-a1b2\"}' --wait 20"
   }
   ```
2. **第二段（0-token 查进度与取终态）**：新增 0-token 快路类型 `--type job_status`（不唤醒 Claude、费用 `$0`），桥直接查该 `job_id` 的进程存活状态、退出码、已耗时与日志最后 20 行返回给调用方；任务完成后直接返回 `status: "succeeded" | "failed"` 与最终摘要。

---

## 5. 需要东城拍板的 3 个选择（给建议默认项）

1. **Mac 端（`mac-agent`）是否启用 L1 受控写档？**
   - **建议**：开启 L1，但目录严格锁在 `/Users/ashuo/a2a-mac` 与 `/Users/ashuo/apps`，只允许 `jingzong-01` 和 `win-main` 发起写任务，且保留上述 5 条红线硬拒绝；Windows 端（`win-main` / `jingzong-01`）可先保持 L0 只读，按需再开。
2. **单轮 `--timeout` 默认值是否从 150 秒调到 300 秒？**
   - **建议**：调到 300 秒，同时配齐只读快速拒执（防白等）和续租断链保护。
3. **是否同步落地两段式异步长任务（`async_job_accepted` ＋ 0-token `job_status`）？**
   - **建议**：一并落地——像安装 `orca`、拉 Docker 镜像、跑构建这类活，走异步才不会卡住会话和白烧 Claude Token。

拍板后预计 1 个工作批次内完成代码改造、同步更新 Windows/Mac 桥启动参数，并交 43 号钱慧晴实测验收（只读秒拒、L1 白名单内可写＋越界硬拒、超时与异步 `job_status` 0-token 查进度）。
