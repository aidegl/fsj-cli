' FSJ Unified Service Watchdog silent runner (0 LLM token, no flashing console window)
Set shell = CreateObject("WScript.Shell")
shell.Run """D:\Item\fsj-cli\scripts\fsj-svc-watchdog.cmd""", 0, False
