#Requires -Version 5.1
<#
  一键注册「FSJ-Svc-Watchdog」Windows 计划任务（每 5 分钟静默巡检并自愈崩溃服务，0 LLM Token，无黑框弹窗）
  - 仅拉起 autoRestart=true 且未被手动停止的服务（a2a-bridge / dac-web / dac-api / chrome-cdp）
  - 锁文件防双开；使用当前登录用户权限（Limited），无需管理员提权
  用法（由老板/用户本人执行）：
    powershell -NoProfile -ExecutionPolicy Bypass -File "D:\Item\fsj-cli\scripts\install-watchdog-task.ps1"
  卸载：
    powershell -NoProfile -ExecutionPolicy Bypass -File "D:\Item\fsj-cli\scripts\install-watchdog-task.ps1" -Uninstall
#>
param(
  [int]$IntervalMinutes = 5,
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"
$TaskName = "FSJ-Svc-Watchdog"
$VbsPath  = "D:\Item\fsj-cli\scripts\fsj-svc-watchdog-hidden.vbs"

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host "[OK] 已移除计划任务：$TaskName"
  exit 0
}

if (-not (Test-Path $VbsPath)) {
  throw "未找到静默启动脚本：$VbsPath"
}

$action = New-ScheduledTaskAction `
  -Execute "C:\Windows\System32\wscript.exe" `
  -Argument "`"$VbsPath`"" `
  -WorkingDirectory "D:\Item\fsj-cli"

$trigger = New-ScheduledTaskTrigger `
  -Once `
  -At (Get-Date).AddMinutes(1) `
  -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes)

$triggerLogon = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 2)

$principal = New-ScheduledTaskPrincipal `
  -UserId $env:USERNAME `
  -LogonType Interactive `
  -RunLevel Limited

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $action `
  -Trigger @($trigger, $triggerLogon) `
  -Settings $settings `
  -Principal $principal `
  -Description "FSJ 统一服务自愈巡检（每 $IntervalMinutes 分钟静默检查 a2a-bridge/dac-web/dac-api/chrome-cdp，锁文件防双开，0 Token）" `
  -Force | Out-Null

Write-Host "[OK] 已注册计划任务：$TaskName（每 $IntervalMinutes 分钟 + 登录后自动巡检，日志见 C:\temp\fsj-logs\svc\watchdog.log）"
Get-ScheduledTask -TaskName $TaskName | Select-Object TaskName, State | Format-Table -AutoSize
