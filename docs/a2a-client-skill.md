---
user_rowid: a8515e76-7b02-4baf-bedd-3ff011b1a9e5
ctime: 2026-11-25 19:24
utime: 2026-12-13 23:08
aliases:
  - A2A 客户端技能（fsj-cli 镜像）
  - a2a-client 技能镜像
---

# A2A 客户端技能（a2a-client · v1.4）

> 正身位置：`D:\Item\fsj4\.claude\skills\a2a-client\SKILL.md`（与本文件保持同版号 v1.4 同步）。
> 作者：52小风（慕容风）｜初建 2026-11-25｜v1.4 升版 2026-12-13。

## ⭐ 触发条件

凡要：跨机器与其他 agent 收发消息、投递任务、查询跨机任务回执、探活对端状态、查对端本地记忆库、接入 A2A 信箱——触发本技能。

## 一、优先用 `fsj a2a` 命令行（推荐，零写代码）

```powershell
# 1. 探活与查状态（0-token 快路，默认等 30 秒，绝不消耗 Claude Token）
fsj a2a send mac-agent --from jingzong-01 --type ping --wait
fsj a2a send mac-agent --from jingzong-01 --type status --wait
fsj a2a send win-main --from jingzong-01 --type mem_search '{"query":"守护悬浮窗"}' --wait

# 2. 发真实对话/任务（--type message 默认等 180 秒；冷启动约 83–130 秒）
fsj a2a send mac-agent "请检查 Dify 容器状态" --from jingzong-01 --wait

# 3. 180 秒内多轮续聊：务必带同一 --conv 复用热进程，避免重复冷启动
fsj a2a send mac-agent "顺便看下磁盘剩余空间" --from jingzong-01 --conv conv-xxxxxxxx --wait

# 4. 超时或事后取回执（--wait 到时不会假安静：退出码 124 并打印云端状态与下面两条命令）
fsj a2a get <task_id> --from jingzong-01
fsj a2a get <task_id> --from jingzong-01 --wait 180

# 5. 查看本机桥状态与今日配额（托管监听身份也会如实显示运行中）
fsj a2a status --agent win-main
fsj a2a status --agent jingzong-01
```

## 二、寻址与在役收信路由（双端统一口径，不发空信箱）

| agentId | 所在机器 | 归属角色 | 常驻监听方式 | 可否作为 `to` 发送目标 |
|---|---|---|---|---|
| `win-main` | Windows 主机 | 52 慕容风（总机） | FSJ 守护 `a2a-bridge` 单进程 SSE | 可以 |
| `jingzong-01` | Windows 主机 | 01 祈景宗 | **同进程托管监听**：由 Windows 单 `a2a-bridge` 进程通过 `--extra-agents jingzong-01`（`services.json` `extraAgents`）同池收信，不额外增起常驻进程 | 可以（支持 Mac 反向主动来信） |
| `mac-agent` | Mac mini M4 | 赵梦瑶机 | Mac 端 LaunchAgent 常驻 `a2a-bridge` | 可以 |
| `openclaw-server` | 云服务器 `8.155.148.75` | 97 沈嫣楠 | 按服务器在线状态 | 发送前先 `--type ping --wait 15` 确认在线 |

- **收信路由纪律**：发信前若不确定对端是否在线，**先发一次 0-token `--type ping --wait 15`**；不要向名册外或无人监听的 ID 盲发 `--type message`。
- **多会话对话约定**：一次独立对话 = 一个 `conv_id`（不传时 CLI 自动生成 `conv-<8位>`）。同一话题继续聊请原样传 `--conv <conv_id>`；换新话题省略 `--conv` 开新对话。

## 三、0-token 分层与热会话省钱护栏

1. **三类活一律走 0-token 快路（费用 $0、不受每日 30 次 LLM 熔断限制）**：`--type ping` / `status` / `mem_search`。
2. **必须动脑才发 `--type message`**：首次冷启动约 83–130 秒（实测约 $0.86），默认 `--wait 180s`；回执里会醒目标注「冷启动 / 热会话复用」、耗时、费用与 token 数；**180 秒内续聊务必带 `--conv <conv_id>`**。
3. **超时绝不假安静**：`--wait` 到时仍未完成会以退出码 `124` 明确打印云端状态与 `fsj a2a get` 回查命令，消息不会丢。

## 四、代码级接入与 API 速查

详见 `D:\Item\fsj4\.claude\skills\a2a-client\SKILL.md` 及 `D:\Item\fsj-cli\src\a2a\client.mjs`、`hook-bridge.mjs`、`cli.mjs`、`tests\a2a-bridge.test.mjs`。信箱正身门：`https://a2a.100000whys.cn`。
