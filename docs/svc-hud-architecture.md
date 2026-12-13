---
user_rowid: a8515e76-7b02-4baf-bedd-3ff011b1a9e5
ctime: 2026-12-13 22:45
utime: 2026-12-14 07:34
aliases:
  - FSJ 守护悬浮窗与本机潜意识闭环技术架构文档
  - 守护悬浮窗技术架构文档
---

# FSJ 守护悬浮窗与本机潜意识闭环 · 技术架构文档

> 对应需求文档：`D:\Item\fsj-cli\docs\svc-hud-requirements.md`
> 适用仓库：`D:\Item\fsj-cli`（全局命令 `fsj`，Node 24 原生 `node:sqlite`，零外部数据库服务依赖）

## 1. 总体分层与数据流

整套系统分四层，全部跑在本机，不往云端传工作区文档或隐私内容：

```
┌─────────────────────────────────────────────────────────────────────────┐
│ 1. 桌面悬浮窗（WPF / PowerShell）                                       │
│    scripts/fsj-svc-tray.ps1  ←── 读本机 HTTP API (127.0.0.1:8799)       │
│    「守护」页（8 项服务红绿灯＋日志） ｜ 「进化」页（实战总分＋提醒抽屉）│
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │ HTTP (本机环回)
┌───────────────────────────────────▼─────────────────────────────────────┐
│ 2. 本机守护与只读观测服务（Node.js）                                    │
│    src/svc/manager.mjs     统一启停 / 端口与进程探活 / watchdog 自愈     │
│    src/svc/api-server.mjs  :8799 聚合服务状态、日志、进化只读概览        │
│    src/mem/overview.mjs    只读打开各成员 memory.db（5 秒内缓存）        │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │ SQLite (WAL 模式，单写多读)
┌───────────────────────────────────▼─────────────────────────────────────┐
│ 3. 本机潜意识引擎（per-agent 独立 memory.db）                           │
│    写路（后台）：subconscious.mjs 监听工作区 → 防抖 45s → Ollama        │
│                  qwen3:14b 提炼 → guard.mjs 红黄绿灯裁决 → 入库/写草稿   │
│                  → 每批结束立刻 unload 显存                             │
│    读路（开新活）：Claude Code UserPromptSubmit 钩子 → task-gate.mjs    │
│                  免费判断新活 → reminder.mjs 挑 ≤3 条 → 注入当轮上下文   │
│    反馈路：fsj mem reminder feedback → 更新提醒与经验计数 → 重算实战分  │
└─────────────────────────────────────────────────────────────────────────┘
```

关键术语白话说明：

- **SQLite WAL 模式**：把本地数据库文件拆成「主文件 ＋ 增量日志」，让悬浮窗随时只读查询的同时，后台写经验不会互相锁死。
- **FTS5（全文索引）**：SQLite 内置的本地关键词检索表，不用额外装搜索引擎，几毫秒就能查完工作区文档。
- **防抖（Debounce）**：文件连着改多次时先等一阵（默认 45 秒没人再动），再合并只跑一次模型，避免显卡反复启动。
- **Hook（钩子）**：Claude Code 在用户提交消息前自动执行的本地脚本；脚本只读标准输入、按协议吐出一行 JSON 或空输出，退出码恒为 `0`，绝不阻塞正常对话。

---

## 2. 模块清单与职责

| 模块路径 | 职责 |
|---|---|
| `D:\Item\fsj-cli\config\services.json` | 全队常驻与按需服务台账（8 项服务）＋ 进化页观测成员清单（`memAgents`） |
| `D:\Item\fsj-cli\src\svc\manager.mjs` | 统一探活（TCP/HTTP/进程/A2A 桥）、启停、日志读取、单实例 `watchdog` 自愈 |
| `D:\Item\fsj-cli\src\svc\api-server.mjs` | 本机 `127.0.0.1:8799` HTTP 接口，供悬浮窗与网页状态页读取 |
| `D:\Item\fsj-cli\scripts\fsj-svc-tray.ps1` | Windows WPF 桌面悬浮窗（胶囊态 / 展开守护页 / 进化页 / 抽屉 / 离屏截图模式） |
| `D:\Item\fsj-cli\src\mem\schema.mjs` | L1 系统锁死表建表与无损迁移（当前 Schema 版本 `2.1.0`） |
| `D:\Item\fsj-cli\src\mem\governance.mjs` | 实战总分公式（`real_reminder_value_v1`）、提醒落库、反馈与 3 次无关自动归档、结构诊断指标 |
| `D:\Item\fsj-cli\src\mem\overview.mjs` | 供悬浮窗只读读取各成员的实战总分、提醒列表、Schema 与因果统计 |
| `D:\Item\fsj-cli\src\mem\guard.mjs` | 红黄绿灯硬判定唯一出口（`classify` / `authorize` / `appendDraft` / `applyProposals` / `runGuardSelfTest`） |
| `D:\Item\fsj-cli\src\mem\task-gate.mjs` | 零模型消耗的本地「是否开新活」闸门与任务 ID 生成 |
| `D:\Item\fsj-cli\src\mem\reminder.mjs` | 分词打分、历史有用/无关加权、24 小时同会话去重、脱敏过滤、递出文案拼装 |
| `D:\Item\fsj-cli\src\mem\subconscious.mjs` | 工作区监听、防抖合并、显卡忙闲采样、Ollama 调用与显存卸载、心跳与自日志 |
| `D:\Item\fsj-cli\src\mem\hook-install.mjs` | 把「开新活时递提醒」的会话钩子装进指定据点的本地会话配置（预演、备份、幂等、可卸载） |
| `D:\Item\fsj-cli\src\mem\cli.mjs` | `fsj mem` 命令行入口（含 `sub status/digest/ask/hook/guard-test/run` 与 `reminder list/feedback`） |

---

## 3. SQLite 数据表与字段清单（按表分组，Schema v2.1.0）

每个成员各自维护一份独立的 `<据点>/workspace/memory/memory.db`，互不跨户写入。以下全部 16 张表（含 1 张 FTS5 虚表）归入 `L1_LOCKED_TABLES`，受 L1 锁死保护。

### 3.1 潜意识闭环 5 张核心表（v2.1.0 新增）

#### 表 1：`subconscious_insights`（后台提炼出的经验库）

| 字段 | 类型 | 约束 / 默认值 | 说明 |
|---|---|---|---|
| `id` | TEXT | PRIMARY KEY | 经验编号，格式 `INS-<8位十六进制>` |
| `agent_id` | TEXT | NOT NULL | 归属成员编号（如 `052`） |
| `source_path` | TEXT | NOT NULL | 来源文档相对工作区路径（POSIX 斜杠） |
| `source_hash` | TEXT | NOT NULL | 来源文档整理时的 SHA-256 摘要 |
| `title` | TEXT | NOT NULL | 经验标题（≤200 字） |
| `summary` | TEXT | NOT NULL | 经验正文摘要（≤600 字，具体可复用） |
| `keywords` | TEXT | NOT NULL DEFAULT `'[]'` | JSON 字符串数组，检索关键词 |
| `category` | TEXT | CHECK `pitfall\|lesson\|rule\|experience` | 经验分类 |
| `model` | TEXT | NOT NULL DEFAULT `'qwen3:14b'` | 提炼所用本机模型名 |
| `status` | TEXT | CHECK `active\|archived` | `active` 参与匹配；被判 3 次无关或同源重整后置 `archived` |
| `useful_count` | INTEGER | NOT NULL DEFAULT `0` | 累计被确认有用/避开返工次数（正加权） |
| `irrelevant_count` | INTEGER | NOT NULL DEFAULT `0` | 累计被判无关次数（满 3 自动归档） |
| `created_at` | TEXT | NOT NULL | 东八区 ISO 时间 |
| `updated_at` | TEXT | NOT NULL | 东八区 ISO 时间 |

索引：`idx_sub_ins_source(source_path, status)`

#### 表 2：`subconscious_tasks`（新活检测记录）

| 字段 | 类型 | 约束 / 默认值 | 说明 |
|---|---|---|---|
| `id` | TEXT | PRIMARY KEY | 任务编号，格式 `T-<sha1前12位>` |
| `agent_id` | TEXT | NOT NULL | 归属成员编号 |
| `session_id` | TEXT | 可空 | Claude Code 会话 ID |
| `task_text` | TEXT | NOT NULL | 任务原文（若命中敏感词，落库替换为占位文案，不存原文） |
| `reminders_count` | INTEGER | NOT NULL DEFAULT `0` | 本次新活实际递出的提醒条数（0–3） |
| `detected_at` | TEXT | NOT NULL | 东八区 ISO 时间 |

索引：`idx_sub_task_session(session_id, detected_at)`

#### 表 3：`subconscious_reminders`（递出提醒与人工反馈台账——唯一计分源）

| 字段 | 类型 | 约束 / 默认值 | 说明 |
|---|---|---|---|
| `id` | TEXT | PRIMARY KEY | 提醒编号，格式 `REM-<8位uuid>` |
| `agent_id` | TEXT | NOT NULL | 归属成员编号 |
| `task_id` | TEXT | NOT NULL | 关联的 `subconscious_tasks.id`（非空才计入真实战绩） |
| `session_id` | TEXT | 可空 | 会话 ID（用于 24 小时内同会话不重复递同一经验） |
| `task_text` | TEXT | NOT NULL | 任务说明（≤500 字，含敏感词时已脱敏） |
| `insight_id` | TEXT | 可空 | 关联的 `subconscious_insights.id` |
| `source_doc_id` | TEXT | 可空 | 预留来源文档 ID |
| `source_path` | TEXT | 可空 | 来源工作区文档相对路径 |
| `title` | TEXT | NOT NULL | 提醒标题快照（≤200 字） |
| `summary` | TEXT | NOT NULL | 提醒正文快照（≤600 字） |
| `category` | TEXT | CHECK `pitfall\|lesson\|rule\|experience` | 分类快照 |
| `match_score` | REAL | NOT NULL DEFAULT `0.0` | 匹配得分 |
| `delivered_at` | TEXT | NOT NULL | 递送时间（东八区 ISO，悬浮窗直接展示） |
| `feedback` | TEXT | CHECK `NULL\|useful\|irrelevant\|rework_avoided` | 人工回执；`NULL` 表示待反馈 |
| `feedback_note` | TEXT | 可空 | 一句话反馈说明 |
| `feedback_at` | TEXT | 可空 | 反馈时间（东八区 ISO） |
| `is_test` | INTEGER | CHECK `0\|1`，默认 `0` | `1` 表示测试/手动模拟数据，**绝不计入实战总分** |

索引：`idx_sub_rem_task(task_id, is_test)`、`idx_sub_rem_fb(is_test, feedback)`

#### 表 4：`subconscious_guard_log`（红黄绿灯审计日志）

| 字段 | 类型 | 约束 / 默认值 | 说明 |
|---|---|---|---|
| `id` | INTEGER | PRIMARY KEY AUTOINCREMENT | 自增审计序号 |
| `ts` | TEXT | NOT NULL | 裁决时间（东八区 ISO） |
| `agent_id` | TEXT | NOT NULL | 归属成员编号 |
| `light` | TEXT | CHECK `red\|yellow\|green` | 裁决灯色 |
| `action` | TEXT | NOT NULL | 动作名（如 `propose`、`write_draft`、`git_commit`、`delete_file`） |
| `target_path` | TEXT | NOT NULL | 目标路径（若路径本身含敏感词，脱敏记为 `[敏感路径已隐去]`） |
| `decision` | TEXT | CHECK `blocked\|draft_only\|allowed` | 实际执行结果 |
| `reason` | TEXT | NOT NULL | 裁决理由（红灯仅记理由，不回显敏感原文） |
| `draft_path` | TEXT | 可空 | 黄灯/绿灯落入的草稿文件路径 |

索引：`idx_sub_guard_light(light, ts)`

#### 表 5：`subconscious_digests`（文档整理进度表，防重复整理）

| 字段 | 类型 | 约束 / 默认值 | 说明 |
|---|---|---|---|
| `agent_id` | TEXT | NOT NULL（联合主键） | 归属成员编号 |
| `source_path` | TEXT | NOT NULL（联合主键） | 相对工作区路径 |
| `source_hash` | TEXT | NOT NULL | 已整理版本的文件 SHA-256 摘要 |
| `status` | TEXT | CHECK `ok\|empty\|error` | 整理结果；`error` 6 小时内不重复重试 |
| `insight_count` | INTEGER | NOT NULL DEFAULT `0` | 本次产出经验条数 |
| `duration_ms` | INTEGER | NOT NULL DEFAULT `0` | 模型调用耗时（毫秒） |
| `ts` | TEXT | NOT NULL | 整理完成时间（东八区 ISO） |

### 3.2 原有记忆与结构诊断表（11 张，供文档索引与结构诊断参考，不计入总分）

| 表名 | 核心字段 | 用途 |
|---|---|---|
| `mem_config` | `key`, `value`, `updated_at` | 库元配置（`agent_id`、`root_dir`、`include_paths`、`exclude_dirs`、`schema_version`） |
| `system_documents` | `id`, `id_source`, `agent_id`, `title`, `file_path`, `doc_type`, `content_hash`, `status`, `dify_doc_id`, `dify_synced_hash`, `dify_sync_state`, `char_count`, `created_at`, `updated_at` | 工作区活档索引与差集对账主表 |
| `system_documents_fts` | `doc_id`, `title`, `body`, `tags` | FTS5 trigram 全文检索虚表 |
| `system_tags` | `tag`, `category`, `usage_count`, `created_at`, `updated_at` | 标签字典 |
| `system_document_tags` | `doc_id`, `tag` | 文档-标签关联表 |
| `system_relations` | `id`, `source_doc_id`, `target_doc_id`, `relation_type`, `note`, `created_at` | 文档间引用关系 |
| `causal_relations` | `id`, `agent_id`, `source`, `target`, `relation`, `confidence`, `evidence`, `status`, `created_at`, `updated_at` | 因果链台账（`hypothesis/supported/validated/rejected`） |
| `schema_registry` | `table_name`, `column_name`, `col_type`, `tier`, `origin`, `immutable`, `confidence`, `status`, `description`, `observation_days`, `change_count`, `null_rate`, `drift_rate`, `stability_score`, `created_at`, `updated_at` | 字段分级登记表（L1 锁死 / L2 自治 / L3 实验） |
| `field_aliases` | `canonical_key`, `source_system`, `raw_name`, `table_hint`, `note`, `created_at` | 跨系统同义字段映射 |
| `query_telemetry` | `id`, `ts`, `day`, `action`, `table_name`, `column_name`, `strategy`, `query_text`, `hit_count`, `session_id`, `outcome` | 检索策略遥测（仅作搜索多样性诊断，不计分） |
| `schema_migrations` | `version`, `op`, `table_name`, `column_name`, `tier`, `sql_executed`, `backup_path`, `status`, `note`, `applied_at` | 结构变更与备份回滚日志 |

---

## 4. 实战总分公式（`real_reminder_value_v1`）

实现位置：`D:\Item\fsj-cli\src\mem\governance.mjs`（`computeRealValueScore`）。

只取 `subconscious_reminders` 中满足 `is_test = 0 AND trim(task_id) != ''` 的记录：

- `delivered`：真实递出总条数
- `useful`：`feedback IN ('useful', 'rework_avoided')` 的条数（避开一次返工也算确认有用）
- `rework_avoided`：`feedback = 'rework_avoided'` 的条数
- `irrelevant`：`feedback = 'irrelevant'` 的条数
- `judged = useful + irrelevant`

计算规则：

1. 若 `delivered === 0` 或 `judged === 0` 或 `useful === 0`：**直接返回 `0`**（零白送）。
2. 否则：
   - `usefulRate = useful / judged`
   - `usefulPart = usefulRate × min(1, useful / 10) × 60`（满分 60，至少累计 10 次确认有用才打满样本系数）
   - `reworkPart = min(1, rework_avoided / 5) × (0.5 + 0.5 × usefulRate) × 40`（满分 40，至少 5 次真实避开返工才打满）
   - `entropy_score = clamp(round(usefulPart + reworkPart), 0, 100)`

示例（052 试点实测）：递出 5 条、确认有用 3 条、无关 2 条、避开返工 0 条 → `usefulRate = 0.6`，`usefulPart = 0.6 × 0.3 × 60 = 10.8`，`reworkPart = 0` → 实战总分 **`11 / 100`**。

---

## 5. 红黄绿灯硬拦截裁决表（`guard.mjs`）

`guard.mjs` 是后台潜意识的唯一裁决与落盘出口（`authorize()` 必记审计日志，`appendDraft()` 是唯一允许写盘的函数，只接受草稿目录内的 `.md` 文件）。判定按自上而下顺序短路执行：

| 顺序 | 命中条件 | 灯色 | 裁决 | 备注 |
|---|---|---|---|---|
| 1 | 动作属于禁止集（`git_commit`, `git_push`, `git_reset`, `git_checkout`, `delete_file`, `remove_file`, `move_file`, `rename_file`, `modify_code`, `modify_config`, `modify_skill`, `modify_agents`, `run_shell`, `write_outside_drafts`） | 红灯 | `blocked` | 不看目标路径直接拦 |
| 2 | 目标路径含密钥特征或配置的隐私词 | 红灯 | `blocked` | 审计日志里目标路径记为 `[敏感路径已隐去]` |
| 3 | 目标为 `AGENTS.md` 或 `CLAUDE.md`（任意层级） | 红灯 | `blocked` | 岗位宪法不可动 |
| 4 | 目标路径含 `.claude` 目录段 | 红灯 | `blocked` | 共享/个人技能与配置不可动 |
| 5 | 经 `realpath` 解析最近存在祖先目录后，真实路径不在 `workspaceRoot` 内且不在 `draftsDir` 内 | 红灯 | `blocked` | 防 `..` 与 Windows 目录联接（junction）逃逸 |
| 6 | 写入或建议正文含密钥特征（如 `sk-` / `ghp_` / `AIza` / `Bearer` / 私钥头 / 密码赋值）或隐私词 | 红灯 | `blocked` | 审计与草稿绝不回显原文 |
| 7 | 已存在的目标文件内容含密钥特征或隐私词 | 红灯 | `blocked` | 含敏感内容的文件整份跳过 |
| 8 | 真实路径位于 `draftsDir` 内且扩展名为 `.md` | 绿灯 | `allowed` | 仅允许追加草稿 |
| 9 | 真实路径位于 `draftsDir` 内但非 `.md` | 红灯 | `blocked` | 草稿区禁放脚本/配置/二进制 |
| 10 | 目标是代码/脚本/配置文件扩展名、无扩展名、点文件（如 `.env`）或文件夹 | 红灯 | `blocked` | 现有文件夹单独报「目标是文件夹，后台程序无权挪动或删除」 |
| 11 | 工作区内普通文档（`.md` / `.txt` 等）的整理建议 | 黄灯 | `draft_only` | **绝不改原文件**，仅将建议行追加到 `C:\temp\fsj-logs\svc\subconscious-drafts\<agentId>\subconscious-drafts-YYYY-MM-DD.md` |

---

## 6. 本机后台运行参数与显存策略（`subconscious.mjs`）

| 参数 | 默认值 | 说明 |
|---|---|---|
| `ollamaUrl` | `http://127.0.0.1:11434` | 仅本机环回，不出公网 |
| `model` | `qwen3:14b` | 东城 12-13 钦定本机后台模型（9.3 GB） |
| `debounceMs` | `45000`（范围 30–600 秒） | 停手 45 秒合并整理一次 |
| `maxFilesPerRun` | `2` | 每批最多喂模型 2 份文档，控制单轮占卡时间 |
| `maxFileChars` | `2000` | 单份文档最多截前 2000 字符送模型 |
| `maxInsightsPerFile` | `3` | 每份文档最多入库 3 条经验 |
| `maxProposalsPerFile` | `2` | 每份文档最多输出 2 条建议（先过滤指向自身档案的无意义建议，再截断；禁止类动作永不跳过红灯检查） |
| `warmup` | `6` | 启动时只排队最近修改的 6 份未整理文档 |
| `sweepMs` / `sweepBatch` | `600000`（10 分钟）/ `10` | 定时补扫遗漏的未整理文档，每次最多排队 10 份 |
| `remainDelayMs` | `10000` | 队列还有存货时，先卸显存，隔 10 秒再看显卡空闲后继续下一批 |
| `keepAliveSec` | `60` | 推理请求兜底保活 60 秒；**且每批结束立刻发 `/api/generate {model, keep_alive: 0}` 主动卸载显存** |
| `gpuMinFreeMiB` / `gpuMaxUtilPct` | `2048` / `50` | 每批开工前经 `nvidia-smi` 连续采 3 次样本，显存不足 2 GB 或显卡利用率 ≥50% 则延后 60 秒 |
| `ERROR_RETRY_MS` | `6 小时` | 模型输出解析失败时记 `error`，6 小时内不反复重试 |
| `privatePatternsPath` | `config/subconscious-private.json` | 东城本人的隐私词清单（不入仓；样例 `subconscious-private.example.json` 入仓，只有结构）。每批整理前比对文件「修改时间:大小」，改了就重读，不用重启；开新活递提醒时现读。文件不是合法 JSON 时记一条告警并按 0 条处理，不悄悄当没配；日志与状态命令只报状态和条数，不回显词 |
| 排除目录 | `node_modules`, `.git`, `archive`, `tmp`, `.backups`, `dist`, `build`, `out`, `.next`, `.venv`, `venv`, `__pycache__`, `.obsidian`, `.playwright-mcp`, `.claude`, `workspace/memory`, `subconscious-drafts` | 另在 `services.json` 里可按据点追加 `sub.exclude`（如 052 排除了 `project` 与 `memory-backup-murongfeng`） |

---

## 7. Claude Code 钩子协议与新活闸门

### 7.1 钩子配置（据点级，不入共享仓）

以 052 据点为例，装在 `D:\Item\fsj4\agents\108\052·xiaofeng\.claude\settings.local.json`（已被全局 gitignore 忽略）：

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node D:/Item/fsj-cli/bin/fsj.mjs mem sub ask",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

### 7.2 执行契约

1. 宿主通过 stdin 传入 JSON：`{ "session_id": "...", "prompt": "...", "cwd": "..." }`。
2. `fsj mem sub ask` 向上查找最近 8 层目录内的 `workspace/memory/memory.db`（也可 `--db` 显式指定）。
3. `task-gate.mjs` 免费本地判定：
   - 直接拒绝：空内容、`/` 开头斜杠命令、`<system-reminder>` / `<cross-session-message>` 等系统或跨会话自动消息、纯应承/寒暄（如「好」「收到」「继续」）、不含做事动词/对象词、同会话完全重复的句子、以及同会话 30 分钟内仍有活跃任务时的短追问。
   - 判定不是新活或没命中经验：stdout **零输出**，立即 `exit 0`。
4. 判定是新活且命中经验（按关键词 +3、标题词 +2、摘要词 +1，乘以 `max(0.2, 1 + 0.15×useful - 0.1×irrelevant)`，阈值 ≥4，最多 3 条，同会话 24 小时去重）：
   - 写入 `subconscious_tasks` 与 `subconscious_reminders`（`is_test = 0`；命令行 `--prompt` 手动演练默认 `is_test = 1` 不计分）。
   - 向 stdout 输出一行 JSON：
     ```json
     {"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"【本机潜意识提醒】..."}}
     ```
   - 无论成功或异常均 `exit 0`，绝不中断用户发消息。

---

## 8. 本机 HTTP 接口（`127.0.0.1:8799`）与守护登记

### 8.1 API 路由（`src/svc/api-server.mjs`）

| 方法与路径 | 说明 |
|---|---|
| `GET /api/health` | 守护 API 存活检查 |
| `GET /api/theme` | 返回 `config/svc-ui-theme.json` 主题与字号表 |
| `GET /api/status` | 返回全部 8 项服务的探活结果、灯色、PID、运行时长、总览计数 |
| `GET /api/logs?name=<svc>&lines=20` | 返回指定服务的最近 N 行日志；`log_source` 标明读的是守护主日志（`primary`）还是备用日志（`fallback`） |
| `POST /api/action` | 执行 `start / stop / restart / circuit-reset`（JSON body） |
| `GET /api/mem/agents` | 返回 `memAgents` 名单、数据库存在状态、头像与岗位职责 |
| `GET /api/mem/overview?agent=<id>[&fresh=1]` | 只读聚合实战总分、提醒战绩与明细、Schema/搜索/因果诊断（默认 5 秒缓存） |
| `GET /api/avatars/<file>` | 成员圆形头像静态资源 |
| `GET /` | 浏览器可读状态总览页 |

### 8.2 本次新增的 `services.json` 登记项

- `ollama`：`tcp_service`，端口 `11434`，探活 `/api/version`，`optional: true`，`autoRestart: false`，日志 `C:\temp\fsj-logs\svc\ollama.log`，备用日志 `C:\Users\99739\AppData\Local\Ollama\server.log`，`respawnWatchMs: 3000`。

### 8.3 日志兜底与「停不掉」的如实汇报（2026-12-14 补）

- **背景（实机踩到）**：Ollama 自带托盘程序 `ollama app.exe` 开机自启，会先一步拉起 `ollama serve`。守护只看见端口通就亮绿灯，并没亲手拉起它，所以守护自己的日志文件不存在，悬浮窗点「日志」显示「暂无日志内容」。
- **重启一次收归托管这条路走不通（实测）**：守护把服务进程停掉后，托盘程序约 1.2 秒就自己把它重新拉起（父进程仍是托盘）；守护再拉的那个因端口已被占而退出。修复前这种情况下 `fsj svc restart` 仍报「✓」，是假成功。
- **日志兜底**：服务条目可登记 `fallbackLogFiles`（备用日志路径数组）。守护主日志不存在时读备用日志；两份都在时读最新修改的那份，防把上次留下的旧日志当现状。日志只读文件末尾 64KB，开头被截断的半行丢掉。
- **如实汇报**：
  - `stop`：登记了 `respawnWatchMs` 的服务，停完等这么久再探一次端口，又通了就回 `ok: false, respawned: true` 并说明是被别的程序重新拉起，不报「已停止」。
  - `start / restart`：端口是通的但占着端口的不是守护刚拉的那个进程时，回 `owned_by_guard: false` 并写明「守护这次没接管」。
- **现在的分工**：托盘程序开着时，ollama 由它拉起和看护，守护只盯端口、读托盘写的日志；托盘程序没开而潜意识后台要用时，守护经台账拉起并记自己的日志。
- **悬浮窗离屏截图**：`fsj-svc-tray.ps1 -CaptureServiceLog "<服务id>=<输出png>"` 可离屏打开某项服务的日志抽屉并截图，不用点活窗。
- **自动化测试**：`tests/svc.test.mjs` 的 `SVC-8`（日志兜底与尾部读取）、`SVC-9`（不报假成功）。
- `subconscious-052`：`process_service`，匹配 `node.exe` 命令行含 `sub run --svc subconscious-052`，`optional: true`，`autoRestart: true`，日志 `C:\temp\fsj-logs\svc\subconscious-052.log`，心跳 `C:\temp\fsj-logs\svc\subconscious-052.heartbeat.json`，草稿目录 `C:\temp\fsj-logs\svc\subconscious-drafts\052\`。
- `subconscious-061`（2026-12-14 早班新增，061 正式试点）：`process_service`，匹配 `node.exe` 命令行含 `sub run --svc subconscious-061`，`optional: true`，`autoRestart: true`，日志 `C:\temp\fsj-logs\svc\subconscious-061.log`，`sub.dbPath` 指向 061 据点 `workspace/memory/memory.db`（排除 `shots`、`public`、`renders`、`.state`、`mj-characters`、`portraits`、`hud-v3-avatars`、`xiuxian-shouhuling` 等纯出图与渲染目录）。

---

## 9. 自动化测试与实机实测记录

### 9.1 自动化测试套件（69 / 69 全过，2026-12-14 实跑）

运行命令：

```powershell
node --test --test-force-exit D:\Item\fsj-cli\tests\mem.test.mjs D:\Item\fsj-cli\tests\svc.test.mjs D:\Item\fsj-cli\tests\md-check.test.mjs D:\Item\fsj-cli\tests\skills-check.test.mjs D:\Item\fsj-cli\tests\a2a-bridge.test.mjs D:\Item\fsj-cli\tests\subconscious.test.mjs
```

其中本次新增的潜意识专项测试（`tests/subconscious.test.mjs`，15 项）：

- `SUB-1` 新活闸门与防抖范围校验
- `SUB-2` 空库 0 分、有经验最多递 3 条、正文含摘要不含 `undefined`、24 小时同会话去重
- `SUB-3` 反馈闭环（有用 / 无关 / 避开返工）、测试数据不刷分、3 次无关自动归档
- `SUB-4` 含敏感口令任务脱敏落库、含敏感词经验跳过不递
- `SUB-5` 红黄绿灯 22 项沙箱硬拦截自测（含目录联接逃逸、原文件字节零变动、口令零回显）
- `SUB-6` 只读工作区普通文档边界（排除会话、记忆库、技能、临时区、归档区、代码）
- `SUB-7` 后台整理完整流程（经验入库、红拦黄草稿、同哈希不重跑、用完卸显存）
- `SUB-8` 含敏感词文件整份跳过不送模型、非法 JSON 失败后 6 小时不反复重试
- `SUB-9` 45 秒防抖合并、每批结束立刻卸显存、10 秒后接续下一批
- `SUB-10` Ollama 离线与显卡忙时顺延不丢队列
- `SUB-11` 真实 `fs.watch({ recursive: true })` 盯文件改动自动排队且忽略记忆库自身
- `SUB-12` 模型输出容错解析（思考前缀、代码围栏）与数量/内容消毒
- `SUB-13` `services.json` 登记与绿/灰灯、日志路径探测
- `SUB-14` CLI `status / ask（手动与钩子）/ guard-test` 端到端与零输出验证
- `SUB-15` 强制重整归档同源未确认旧经验、过滤指向自身的无效建议、无目标禁止动作照拦
- `SUB-16` 一键装钩子（预演不动文件、重复跑不装两份、原文件先备份、坏文件拒绝改、卸干净）
- `SUB-17` 隐私词配置（样例文件无实词、填完不用重启下一批生效、坏文件报出来、状态只报条数）

### 9.2 052 据点实机验证实测数（2026-12-13）

- **守护状态**：`fsj svc status` 显示 `ollama`（`:11434`）与 `subconscious-052` 均亮绿灯；悬浮窗展开页、进化主卡与提醒抽屉离屏截图已保存于 `C:\temp\fsj-logs\svc\hud-proof\`。
- **真实整理与显存**：`qwen3:14b` 实跑 3 批 6 份工作区文档（单份 22–47 秒，冷加载约 13 秒），RTX 3060 显存占用从空闲 3.0–3.6 GB 升至约 11.5 GB，每批结束后立刻卸载，空闲 `ollama ps` 为空；采样记录见 `C:\temp\fsj-logs\svc\gpu-sample.csv`。
- **工作区零误改**：整理前后对 052 工作区 38 份活跃文档做全量路径与 SHA-256 快照比对（`C:\temp\fsj-logs\svc\ws-before.json` vs `ws-after.json`），变动 0、新增 0、删除 0；黄灯建议仅写入 `C:\temp\fsj-logs\svc\subconscious-drafts\052\subconscious-drafts-2026-12-13.md`。
- **红灯硬拦截**：`fsj mem sub guard-test` 全部 22 项检查通过（约 60 ms）。
- **实战分与反馈**：空库/未反馈阶段 `001 / 004 / 061` 均显示 `0 / 100`；052 经钩子入口模拟真实任务递出 5 条提醒并逐条回执（3 条有用、2 条无关、0 条避开返工，另 1 条手动测试提醒 `is_test=1` 不计入），实战总分从 `0` 升至 `11 / 100`，悬浮窗已实时同步显示。

---

## 10. 给别的据点接入本机潜意识（061 正式试点照此走）

一条命令搞定据点里的全部改动，谁的据点谁跑（不破「不写别人工作区」的规矩）：

```powershell
fsj mem sub hook --cwd "D:\Item\fsj4\agents\108\061·linghushuang" --dry-run
```

```powershell
fsj mem sub hook --cwd "D:\Item\fsj4\agents\108\061·linghushuang"
```

- **它做的事只有一件**：往该据点的 `.claude/settings.local.json` 加一条会话钩子（开新活时问潜意识有没有对得上的经验）。这个文件不进 git。
- **记忆库不用单独建表**：潜意识相关的表在钩子或后台第一次用到时自动补齐。
- **安全垫**：改之前把原文件备份到 `C:\temp\fsj-logs\svc\hook-backups\`；重复跑不会装两份；文件不是合法 JSON 时拒绝改。卸载加 `--uninstall`。
- **生效时机**：新开一个会话才生效。

据点侧装好后，由守护台账维护人（52）做剩下两步，都在 `D:\Item\fsj-cli\config\services.json` 里：

1. 照 `subconscious-052` 加一条 `subconscious-061`（`sub.dbPath` 指向 061 据点的 `workspace/memory/memory.db`）。
2. `fsj svc start subconscious-061`，再看 `fsj svc status` 亮绿灯、悬浮窗「进化」页选到 061 能看到她的数据。

注意：服务条目一登记，自愈守护下一轮就会把后台拉起来、开始读她的工作区文档——所以必须等据点侧确认可以接入后再登记。

代码：`src/mem/hook-install.mjs`；测试：`tests/subconscious.test.mjs` 的 `SUB-16`。
