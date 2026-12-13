# FSJ 守护悬浮小条 WPF `AutomationId` 契约表（v3）

> 维护人：052 慕容风（开发线 shift-left 埋点）｜消费方：043 钱慧晴（网页/桌面测试）｜对应脚本：[scripts/fsj-svc-tray.ps1](../scripts/fsj-svc-tray.ps1)
> 生效版本：`fsj-cli` v3 双模悬浮条（守护 6 服务＋按需灰灯 | 进化四席圆头像＋能力边界卡＋S/M/L/XL 四档字号持久化），支持 .NET 原生 `UIAutomationClient` 与 `FlaUI` 零依赖定位。

## 一、窗口定位约定

悬浮小条采用 `WindowStyle="None"`、`AllowsTransparency="True"`、`ShowInTaskbar="False"`，因此**不在任务栏显示**。自动化定位建议按进程 + `AutomationId` 查找：

- 顶层窗口 `AutomationId`：`FsjHud.Window`（`Title="FSJ 守护"`）
- 宿主进程：`powershell.exe` 命令行包含 `fsj-svc-tray.ps1`

## 二、静态控件 `AutomationId` 清单

| 区域 | `AutomationId` | 控件类型 | 说明 / 断言要点 |
|---|---|---|---|
| 顶层窗口 | `FsjHud.Window` | Window | 悬浮条根容器 |
| 收起态胶囊 | `FsjHud.Capsule.Quota` | TextBlock | A2A 今日唤醒配额文本（如 `1/30` / `离线`） |
| 展开态顶栏 | `FsjHud.Header.TabGuard` | Button | 切换至「守护」视图（支持 UIA `InvokePattern`） |
| 展开态顶栏 | `FsjHud.Header.TabEvo` | Button | 切换至「进化」视图（支持 UIA `InvokePattern`） |
| 展开态顶栏 | `FsjHud.Header.Badge` | TextBlock | 模式状态徽章（`• 5/5 在线` / `• 4 席观测`） |
| 展开态顶栏 | `FsjHud.Header.BtnFontSize` | Button | 四档字号循环切换（`字S` / `字M` / `字L` / `字XL`，持久化至 `C:\temp\fsj-logs\svc\hud-prefs.json`） |
| 展开态顶栏 | `FsjHud.Header.BtnCollapse` | Button | 收起为桌面胶囊（`—`） |
| 展开态顶栏 | `FsjHud.Header.BtnClose` | Button | 关闭悬浮条（`×`，不影响后台服务） |
| 守护视图 | `FsjHud.Guard.FooterTime` | TextBlock | 最近巡检时间（`HH:mm 巡检`） |
| 守护日志抽屉 | `FsjHud.Guard.LogTitle` | TextBlock | 当前打开的服务日志标题 |
| 守护日志抽屉 | `FsjHud.Guard.LogText` | TextBlock | 日志正文 |
| 守护日志抽屉 | `FsjHud.Guard.BtnCopyLog` | Button | 复制日志 |
| 守护日志抽屉 | `FsjHud.Guard.BtnCloseLog` | Button | 收起日志抽屉 |
| 进化角色主卡 | `FsjHud.Evo.Profile.Name` | TextBlock | 角色名（如 `052 慕容风`） |
| 进化角色主卡 | `FsjHud.Evo.Profile.Role` | TextBlock | 角色定位副标（如 `技术总监`） |
| 进化角色主卡 | `FsjHud.Evo.Profile.Boundary` | TextBlock | 一句话能力边界（`边界：...`） |
| 进化顶卡 | `FsjHud.Evo.ScoreVal` | TextBlock | 真实实战总分数值（0–100；仅按真实提醒有用率与避返工累计，空库=0） |
| 进化顶卡 | `FsjHud.Evo.ScoreBadge` | TextBlock | 等级徽章（`实效 · 优` ≥80 / `实效 · 良` 50–79 / `起步积累` 1–49 / `待实战验证` 0） |
| 进化顶卡 | `FsjHud.Evo.ScoreSub` | TextBlock | 对账与 Schema 版本（如 `SQLite · 0 差集对齐 · v2.1.0`） |
| 进化战绩条 | `FsjHud.Evo.Reminder.Delivered` | TextBlock | 真实提醒次数（仅计非测试真实任务） |
| 进化战绩条 | `FsjHud.Evo.Reminder.Useful` | TextBlock | 确认有用次数（含避开返工） |
| 进化战绩条 | `FsjHud.Evo.Reminder.ReworkAvoided` | TextBlock | 帮避开返工次数 |
| 进化战绩条 | `FsjHud.Evo.Reminder.Sub` | TextBlock | 提醒有用率或待反馈提示 |
| 进化 KPI | `FsjHud.Evo.Kpi.SchemaVal` / `SchemaSub` | TextBlock | Schema 规范度（只读结构诊断，不计分）与字段明细 |
| 进化 KPI | `FsjHud.Evo.Kpi.StrategyVal` / `StrategySub` | TextBlock | 搜索策略多样性（只读诊断，不计分）与分布 |
| 进化 KPI | `FsjHud.Evo.Kpi.CausalRej` / `CausalTot` / `CausalSub` | TextBlock | 因果链证伪数 / 总数 / 证伪率（只读诊断，不计分） |
| 进化 KPI | `FsjHud.Evo.Kpi.DocsVal` / `DocsSub` | TextBlock | 活档对账数与状态 |
| 进化层级卡 | `FsjHud.Evo.TierTitle` / `TierRight` | TextBlock | Schema 字段总数与同义映射条数 |
| 进化底栏 | `FsjHud.Evo.FooterTime` | TextBlock | 最近同步时间（`HH:mm 同步`） |
| 进化底栏 | `FsjHud.Evo.BtnOpenDrawer` | Button | 展开进化下钻抽屉（支持 UIA `InvokePattern`） |
| 进化抽屉 | `FsjHud.Evo.Drawer.TabReminder` | Button | 切至「提醒战绩」页签 |
| 进化抽屉 | `FsjHud.Evo.Drawer.TabSchema` | Button | 切至「Schema 字段」页签（按表分组全量展示，不截断） |
| 进化抽屉 | `FsjHud.Evo.Drawer.TabCausal` | Button | 切至「因果链」页签 |
| 进化抽屉 | `FsjHud.Evo.Drawer.BtnClose` | Button | 收起进化下钻抽屉 |

## 三、动态渲染控件 `AutomationId` 命名规则

以下控件由运行时 `New-Object` 动态生成，均通过 `AutomationProperties.SetAutomationId(...)` 同步埋点：

| 区域 | `AutomationId` 模板 | 控件类型 | 示例 |
|---|---|---|---|
| 守护服务名 | `FsjHud.Guard.SvcName.<svcId>` | TextBlock | `FsjHud.Guard.SvcName.a2a-bridge`、`FsjHud.Guard.SvcName.dac-web` |
| 守护主按钮 | `FsjHud.Guard.BtnPrimary.<svcId>` | Button | `FsjHud.Guard.BtnPrimary.a2a-bridge`（重启 / 重置熔断） |
| 守护启停按钮 | `FsjHud.Guard.BtnToggle.<svcId>` | Button | `FsjHud.Guard.BtnToggle.dac-api`（停 / 启） |
| 守护日志按钮 | `FsjHud.Guard.BtnLog.<svcId>` | Button | `FsjHud.Guard.BtnLog.chrome-cdp` |
| 进化 Agent 药丸 | `FsjHud.Evo.AgentPill.<agentId>` | Button | `FsjHud.Evo.AgentPill.001`、`004`、`052`、`061` |
| 进化能力标签 | `FsjHud.Evo.Profile.Cap.<1-based-index>` | TextBlock | `FsjHud.Evo.Profile.Cap.1`（角色能力短标签，配置驱动） |
| Schema 字段名 | `FsjHud.Evo.SchemaField.<table>.<col>` | TextBlock | `FsjHud.Evo.SchemaField.mj_jobs.exp_lighting_mood` |
| Schema 置信度 | `FsjHud.Evo.SchemaConf.<table>.<col>` | TextBlock | `FsjHud.Evo.SchemaConf.mj_jobs.exp_lighting_mood` |
| 提醒战绩正文 | `FsjHud.Evo.ReminderText.<1-based-index>` | TextBlock | `FsjHud.Evo.ReminderText.1`（标题与提醒摘要） |
| 因果链标签 | `FsjHud.Evo.CausalBadge.<1-based-index>` | TextBlock | `FsjHud.Evo.CausalBadge.1`（证伪 / 验证 / 假设） |
| 因果链正文 | `FsjHud.Evo.CausalText.<1-based-index>` | TextBlock | `FsjHud.Evo.CausalText.1` |
| 因果链创建时间 | `FsjHud.Evo.CausalTime.<1-based-index>` | TextBlock | `FsjHud.Evo.CausalTime.1`（`创建 12-13 11:26:46`，东八区、跨年带年份；判定时间与创建时间不同时追加 ` · 判定 MM-dd HH:mm:ss`；该条记录没有创建时间则不生成此控件） |

> **契约稳定性与断言口径说明（43 号实战验收补齐）**：
> 1. **稳定性边界**：WPF 树中凡带 `x:Name` 的布局/辅助控件也会向 UIA 暴露默认 ID，但**仅本文档二、三节显式登记的 `FsjHud.*` ID 保证跨版本稳定**；未登记的内部命名控件随时可能调整，自动化用例不得依赖。
> 2. **收起/隐藏态断言口径**：抽屉或切页通过 WPF `Visibility="Collapsed"` 隐藏时，部分子元素在 UIA 树中可能仍保留节点但 `Current.IsOffscreen == True`（非强制从树中移除）；断言「已收起/不可见」请以 `IsOffscreen == True` 或对应可见态触发按钮状态为准。
> 3. **启动默认态与单实例锁**：悬浮窗启动时受全局互斥锁 `Global\FSJ_SVC_FLOATING_HUD_V1` 保护（非 `-Capture*` 模式下第二实例自动退出），初始默认态为收起态桌面胶囊（无失焦自动收起逻辑，仅手动点 `—`、胶囊或重启会回到胶囊态）。
> 4. WPF 中纯布局容器（`Border`/`StackPanel`）默认没有 UIA `AutomationPeer`，因此所有契约 ID 均精确落在实际带 Peer 的 `Window` / `Button` / `TextBlock` 上，保证 Windows UIA 树 100% 可见。

## 四、零依赖 `.NET UIAutomationClient` 轻量探活示例（PowerShell）

```powershell
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::AutomationIdProperty, "FsjHud.Window"
)
$hud = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
$all = $hud.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$all | ForEach-Object {
  $aid = $_.Current.AutomationId
  if ($aid) { "$aid | $($_.Current.ControlType.ProgrammaticName) | $($_.Current.Name)" }
}
```
