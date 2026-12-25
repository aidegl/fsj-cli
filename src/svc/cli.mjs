// src/svc/cli.mjs — fsj svc 统一服务管理、自愈守护与悬浮红绿灯入口 CLI
import { existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import {
  FSJ_CLI_ROOT,
  batchInspectWindowsPids,
  getAllStatus,
  isPidAlive,
  loadServicesConfig,
  readServiceLogs,
  restartService,
  runWatchdog,
  startFastGuard,
  startService,
  stopService,
  tcpProbe,
} from './manager.mjs';
import { startSvcApiServer } from './api-server.mjs';

function parseFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      const key = tok.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(tok);
    }
  }
  return { flags, positional };
}

function fmtUptime(s) {
  if (s === null || s === undefined) return '-';
  if (s >= 3600) return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m${s % 60}s`;
  return `${s}s`;
}

function lightIcon(light) {
  return light === 'green' ? '🟢' : light === 'yellow' ? '🟡' : light === 'gray' ? '⚪' : '🔴';
}

function printUsage() {
  console.log([
    'fsj svc — 全机统一服务台账、自愈守护与桌面悬浮红绿灯 CLI（0 LLM token）',
    '',
    '用法：',
    '  fsj svc status                    查看 4 个核心服务实时状态、端口/PID 与 A2A 唤醒数',
    '  fsj svc start <name>              启动指定服务（幂等，自动清除手动停止标记）',
    '  fsj svc stop <name>               停止指定服务（记手动停止标记，守护不强拉）',
    '  fsj svc restart <name>            重启指定服务',
    '  fsj svc logs <name> [--lines 20]  查看服务最近 N 行日志',
    '  fsj svc watchdog [--dry-run]      执行一次统一自愈巡检（锁文件防双开）',
  '  fsj svc skills-gate               技能白名单守护巡检常驻（一般由 fsj svc start skills-gate 拉起）',
  '  fsj svc md-gate [--once]          全库文档头守护巡检常驻（一般由 fsj svc start md-gate 拉起；--once 手动跑一次）',
    '  fsj svc api start|run|stop        管理本机 127.0.0.1:8799 状态接口',
    '  fsj svc ui start|stop             启动/关闭桌面极轻悬浮红绿灯小条',
    '  (均支持 --json 与 --config <services.json>)',
  ].join('\n'));
}

export async function run(rawArgs, { json = false } = {}) {
  const { flags, positional } = parseFlags(rawArgs);
  const [sub, target] = positional;
  const configPath = flags.config ? resolve(flags.config) : null;
  const emit = (obj, textFn) => {
    if (json || flags.json) console.log(JSON.stringify(obj, null, 2));
    else console.log(textFn(obj));
  };

  if (!sub || sub === 'help' || flags.help) {
    printUsage();
    return;
  }

  if (sub === 'status') {
    const res = await getAllStatus({ configPath });
    emit(res, (r) => {
      const s = r.summary;
      const optPart = s.optional_off ? `｜按需未启 ${s.optional_off}` : '';
      const lines = [
        `【fsj svc status】总览 ${lightIcon(s.overall)} 正常 ${s.healthy}/${s.total}｜告警 ${s.warning}｜停止 ${s.down}${optPart}｜A2A 今日唤醒 ${s.a2a_wake_text}`,
      ];
      for (const it of r.services) {
        const ep = it.port ? ':' + it.port : (it.kind === 'process_service' ? 'PROC' : 'SSE');
        lines.push(
          `${lightIcon(it.light)} ${it.id.padEnd(17)} ${it.label}｜${ep}｜PID ${it.pid || '-'}｜时长 ${fmtUptime(it.uptime_s)}｜${it.detail}`
        );
      }
      return lines.join('\n');
    });
    return;
  }

  if (sub === 'start') {
    if (!target) throw new Error('用法：fsj svc start <service_id>');
    const res = await startService(target, { configPath });
    emit(res, (r) => `【fsj svc start】${r.ok ? '✓' : '✘'} ${r.id}${r.already_running ? '（已在运行）' : ''} PID=${r.pid || '-'}${r.note ? ' · ' + r.note : ''}`);
    return;
  }

  if (sub === 'stop') {
    if (!target) throw new Error('用法：fsj svc stop <service_id>');
    const res = await stopService(target, { configPath, manual: true });
    emit(res, (r) => `【fsj svc stop】${r.ok ? '✓' : '✘'} ${r.id}${r.respawned ? ' 停不掉' : ' 已停止（已标手动停止，守护不强拉）'}${r.note ? ' · ' + r.note : ''}`);
    return;
  }

  if (sub === 'restart') {
    if (!target) throw new Error('用法：fsj svc restart <service_id>');
    const res = await restartService(target, { configPath });
    emit(res, (r) => `【fsj svc restart】${r.ok ? '✓' : '✘'} ${r.id} PID=${r.pid || '-'}${r.note ? ' · ' + r.note : ''}`);
    return;
  }

  if (sub === 'logs') {
    if (!target) throw new Error('用法：fsj svc logs <service_id> [--lines 20]');
    const res = readServiceLogs(target, { configPath, lines: flags.lines ? Number(flags.lines) : 20 });
    emit(res, (r) =>
      `【fsj svc logs ${r.id}】${r.log_file || '无日志文件'}（最近 ${r.lines.length} 行）\n` +
      (r.lines.length ? r.lines.join('\n') : '（暂无日志）')
    );
    return;
  }

  if (sub === 'watchdog') {
    const res = await runWatchdog({ configPath, dryRun: Boolean(flags['dry-run']) });
    emit(res, (r) => {
      if (r.skipped_locked) return '【fsj svc watchdog】已有巡检进程持有锁，本次跳过防双开';
      return `【fsj svc watchdog】巡检完成（${r.ts}）\n` +
        r.actions.map((a) => `- ${a.id}: ${a.action} (${a.state})`).join('\n');
    });
    return;
  }

  if (sub === 'skills-gate') {
    // 台账㊰：技能白名单守护巡检常驻（登记 services.json 由 fsj svc start 拉起）
    await import('./skills-gate.mjs');
    return;
  }

  if (sub === 'md-gate') {
    // 12-25：全库文档头守护巡检常驻（登记 services.json 由 fsj svc start 拉起；--once 手动跑一次）
    const { runMdGate } = await import('./md-gate.mjs');
    await runMdGate(rawArgs);
    return;
  }

  if (sub === 'api') {
    const cfg = loadServicesConfig(configPath);
    const port = Number(flags.port || cfg.apiPort || 8799);
    const pidFile = resolve(cfg.runtimeDir, 'svc-api.pid');
    const logFile = resolve(cfg.runtimeDir, 'svc-api.log');

    if (target === 'run') {
      writeFileSync(pidFile, String(process.pid), 'utf8');
      const { url } = await startSvcApiServer({ configPath, port });
      console.error(`[fsj-svc-api] listening on ${url}`);
      // 快探（01 12-24 批）：台账里标了 fastProbeMs 的服务由这个常驻进程按短间隔探活，不通就拉起
      startFastGuard({ configPath });
      process.on('SIGINT', () => { try { unlinkSync(pidFile); } catch {} process.exit(0); });
      process.on('SIGTERM', () => { try { unlinkSync(pidFile); } catch {} process.exit(0); });
      await new Promise(() => {});
      return;
    }

    if (target === 'start') {
      if (await tcpProbe(port)) {
        emit({ ok: true, already_running: true, port, url: `http://127.0.0.1:${port}` }, (o) => `【fsj svc api】已在运行 ${o.url}`);
        return;
      }
      const fsjEntry = resolve(FSJ_CLI_ROOT, 'bin/fsj.mjs');
      const args = [fsjEntry, 'svc', 'api', 'run', '--port', String(port)];
      if (configPath) args.push('--config', configPath);
      const fd = openSync(logFile, 'a');
      const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', fd, fd], windowsHide: true });
      child.unref();
      writeFileSync(pidFile, String(child.pid), 'utf8');
      for (let i = 0; i < 15; i++) {
        await new Promise((r) => setTimeout(r, 200));
        if (await tcpProbe(port)) break;
      }
      emit({ ok: true, pid: child.pid, port, url: `http://127.0.0.1:${port}` }, (o) => `【fsj svc api】✓ 已启动 ${o.url} (PID=${o.pid})`);
      return;
    }

    if (target === 'stop') {
      // 先认进程号文件；文件没了或里面那个进程不在了（运行目录迁过、面板是别的班次手工起的），按端口找监听进程。
      // 停完复查端口——没停掉就如实说。12-25 实测过假成功：老面板进程还在跑，这里却报「已停止 (PID=-)」。
      let pid = null;
      try { pid = Number(readFileSync(pidFile, 'utf8').trim()); } catch { pid = null; }
      if (!pid || !isPidAlive(pid)) {
        const meta = await batchInspectWindowsPids({ ports: [port] });
        pid = Number(meta.byPort?.[String(port)]) || null;
      }
      if (!pid) {
        try { unlinkSync(pidFile); } catch {}
        if (await tcpProbe(port)) {
          emit({ ok: false, port }, (o) => `【fsj svc api】✘ 端口 ${o.port} 上有东西在应答，但查不到它的进程号——没停，请按端口手动查`);
          process.exitCode = 1;
          return;
        }
        emit({ ok: true, stopped_pid: null, already_stopped: true }, () => '【fsj svc api】本来就没在运行，不用停');
        return;
      }
      try { process.kill(pid, 'SIGTERM'); } catch {}
      let gone = false;
      for (let i = 0; i < 20 && !gone; i++) {
        await new Promise((r) => setTimeout(r, 150));
        gone = !(await tcpProbe(port));
      }
      try { unlinkSync(pidFile); } catch {}
      if (!gone) {
        emit({ ok: false, stopped_pid: pid, port }, (o) => `【fsj svc api】✘ 已向进程 ${o.stopped_pid} 发停止信号，但端口 ${o.port} 还在应答——没停掉`);
        process.exitCode = 1;
        return;
      }
      emit({ ok: true, stopped_pid: pid }, (o) => `【fsj svc api】✓ 已停止 (PID=${o.stopped_pid})`);
      return;
    }

    throw new Error('用法：fsj svc api start | run | stop');
  }

  if (sub === 'ui') {
    const cfg = loadServicesConfig(configPath);
    const uiPidFile = resolve(cfg.runtimeDir, 'svc-ui.pid');
    const ps1Path = resolve(FSJ_CLI_ROOT, 'scripts/fsj-svc-tray.ps1');

    if (target === 'start') {
      // 确保本地 API 在跑
      const port = Number(cfg.apiPort || 8799);
      if (!(await tcpProbe(port))) {
        await run(['api', 'start', ...(configPath ? ['--config', configPath] : [])], { json: true });
      }
      let existing = null;
      try { existing = Number(readFileSync(uiPidFile, 'utf8').trim()); } catch {}
      if (existing && isPidAlive(existing)) {
        emit({ ok: true, already_running: true, pid: existing }, (o) => `【fsj svc ui】悬浮红绿灯已在运行 (PID=${o.pid})`);
        return;
      }
      // 用 PowerShell Start-Process -WindowStyle Hidden -PassThru 拉起原生 WPF 悬浮窗：
      // 脱离父进程存活、零黑框闪烁、返回真实 GUI 进程 PID（直接 Node detached spawn powershell 在 Win 5.1 下会因无控制台直接退出）
      const psCmd = `$p = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-STA','-WindowStyle','Hidden','-ExecutionPolicy','Bypass','-File','${ps1Path.replace(/'/g, "''")}','-ApiUrl','http://127.0.0.1:${port}') -WindowStyle Hidden -PassThru; $p.Id`;
      const { execFileSync } = await import('node:child_process');
      const pidStr = execFileSync('powershell', ['-NoProfile', '-Command', psCmd], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10000,
      }).trim();
      const uiPid = Number(pidStr);
      if (!uiPid || Number.isNaN(uiPid)) throw new Error(`启动悬浮窗失败：未获得有效 PID（${pidStr}）`);
      writeFileSync(uiPidFile, String(uiPid), 'utf8');
      emit({ ok: true, pid: uiPid, apiUrl: `http://127.0.0.1:${port}` }, (o) => `【fsj svc ui】✓ 桌面悬浮红绿灯小条已启动 (PID=${o.pid})`);
      return;
    }

    if (target === 'stop') {
      let pid = null;
      try { pid = Number(readFileSync(uiPidFile, 'utf8').trim()); } catch {}
      if (pid && isPidAlive(pid)) {
        try { process.kill(pid, 'SIGTERM'); } catch {}
      }
      try { unlinkSync(uiPidFile); } catch {}
      emit({ ok: true, stopped_pid: pid || null }, (o) => `【fsj svc ui】✓ 已关闭悬浮窗 (PID=${o.stopped_pid || '-'})`);
      return;
    }

    throw new Error('用法：fsj svc ui start | stop');
  }

  throw new Error(`未知 svc 子命令 "${sub}"，运行 fsj svc help 查看用法`);
}
