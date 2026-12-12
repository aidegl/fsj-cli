@echo off
REM A2A Zero-Polling SSE Bridge Self-Healing Watchdog (idempotent: skips if PID alive)
REM Usage: a2a-bridge-watchdog.cmd [agentId]
set AGENT=%~1
if "%AGENT%"=="" set AGENT=win-main
node "D:\Item\fsj-cli\bin\fsj.mjs" a2a bridge start --agent %AGENT% --max-turns 6 --max-daily 30
