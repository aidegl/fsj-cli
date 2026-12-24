// src/svc/manager.mjs — FSJ 全机统一服务台账、探活、启停、日志与自愈守护核心（0 LLM token，零外部依赖）
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  openSync,
  readSync,
  closeSync,
  statSync,
  appendFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConnection } from 'node:net';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { BridgeStore, nowIso8 } from '../a2a/bridge-store.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const FSJ_CLI_ROOT = resolve(HERE, '../..');
export const DEFAULT_SERVICES_CONFIG = resolve(FSJ_CLI_ROOT, 'config/services.json');

export function loadServicesConfig(configPath = null) {
  const p = resolve(configPath || process.env.FSJ_SVC_CONFIG || DEFAULT_SERVICES_CONFIG);
  if (!existsSync(p)) throw new Error(`未找到服务清单：${p}`);
  const cfg = JSON.parse(readFileSync(p, 'utf8'));
  const runtimeDir = resolve(cfg.runtimeDir || 'D:/Item/fsj-run/svc');
  mkdirSync(runtimeDir, { recursive: true });
  return { path: p, runtimeDir, ...cfg };
}

function probeSingleHost(port, host, timeoutMs) {
  return new Promise((ok) => {
    const s = createConnection({ host, port }, () => { s.destroy(); ok(true); });
    s.once('error', () => { s.destroy(); ok(false); });
    s.setTimeout(timeoutMs, () => { s.destroy(); ok(false); });
  });
}

export async function tcpProbe(port, host = null, timeoutMs = 1000) {
  if (host) return probeSingleHost(port, host, timeoutMs);
  // 同时兼容 IPv4 (127.0.0.1/0.0.0.0) 与 IPv6 (::1/::，如 Next.js 默认绑定)
  const [v4, v6] = await Promise.all([
    probeSingleHost(port, '127.0.0.1', timeoutMs),
    probeSingleHost(port, '::1', timeoutMs),
  ]);
  return v4 || v6;
}

export function isPidAlive(pid) {
  if (!pid || Number.isNaN(Number(pid))) return false;
  try { process.kill(Number(pid), 0); return true; }
  catch { return false; }
}

function readPidFile(pidFile) {
  if (!pidFile || !existsSync(pidFile)) return null;
  try {
    const n = Number(readFileSync(pidFile, 'utf8').trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch { return null; }
}

// 单次轻量 PowerShell 异步批量查监听端口 PID、无端口常驻进程与进程启动时间（非阻塞，不卡死 HTTP API 事件循环）
export function batchInspectWindowsPids({ ports = [], pids = [], processProbes = [] } = {}) {
  const result = { byPort: {}, byPid: {}, byProcess: {} };
  if (process.platform !== 'win32') return Promise.resolve(result);
  const cleanPorts = [...new Set(ports.filter((p) => Number.isInteger(p) && p > 0))];
  const cleanPids = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))];
  const cleanProbes = (processProbes || []).filter((p) => p && p.id && p.processName);
  if (!cleanPorts.length && !cleanPids.length && !cleanProbes.length) return Promise.resolve(result);

  // 合并为单次 WMI 查询（只取 3 个字段），避免每多登记一个 process_service 就多跑一轮 ~1s 的全字段 CIM 扫描撞超时
  const uniqueProcNames = [...new Set(cleanProbes.map((pr) => String(pr.processName).replace(/'/g, "''")))];
  const probeBlock = cleanProbes.length
    ? `$allProcs = @(Get-CimInstance Win32_Process -Filter "${uniqueProcNames.map((n) => `Name='${n}'`).join(' OR ')}" -Property ProcessId,Name,CommandLine)\n` +
      cleanProbes
        .map((pr) => {
          const safeId = String(pr.id).replace(/'/g, "''");
          const safeName = String(pr.processName).replace(/'/g, "''");
          const safeMatch = String(pr.cmdMatch || '').replace(/'/g, "''");
          return `
$matched = $allProcs | Where-Object {
  $_.Name -ieq '${safeName}' -and (-not $_.CommandLine -or $_.CommandLine -notlike '*--type=*') ${safeMatch ? `-and $_.CommandLine -like '*${safeMatch}*'` : ''}
} | Select-Object -First 1
if ($matched) {
  $procProbeMap['${safeId}'] = [int]$matched.ProcessId
  [void]$pidSet.Add([int]$matched.ProcessId)
}`;
        })
        .join('\n')
    : '';

  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$portMap = @{}
$procProbeMap = @{}
$pidSet = New-Object System.Collections.Generic.HashSet[int]
${cleanPids.length ? `${cleanPids.join(',')} | ForEach-Object { [void]$pidSet.Add([int]$_) }` : ''}
${cleanPorts.length ? `
$wantPorts = @(${cleanPorts.join(',')})
foreach ($line in (netstat -ano)) {
  if ($line -match '^\\s*TCP\\s+\\S+:(\\d+)\\s+(?:0\\.0\\.0\\.0:0|\\[::\\]:0)\\s+\\S+\\s+(\\d+)\\s*$') {
    $pt = [int]$Matches[1]
    $op = [int]$Matches[2]
    if (($wantPorts -contains $pt) -and $op -gt 0 -and -not $portMap.ContainsKey([string]$pt)) {
      $portMap[[string]$pt] = $op
      [void]$pidSet.Add($op)
    }
  }
}
` : ''}
${probeBlock}
$procMap = @{}
foreach ($p in $pidSet) {
  $pr = Get-Process -Id $p
  if ($pr) {
    $st = $null
    try { $st = [int][Math]::Floor((New-TimeSpan -Start $pr.StartTime -End (Get-Date)).TotalSeconds) } catch {}
    $procMap[[string]$p] = @{ pid = [int]$p; name = $pr.ProcessName; uptime_s = $st; mem_mb = [Math]::Round($pr.WorkingSet64 / 1MB, 1) }
  }
}
@{ byPort = $portMap; byPid = $procMap; byProcess = $procProbeMap } | ConvertTo-Json -Depth 4 -Compress
`;
  return new Promise((ok) => {
    execFile(
      'powershell',
      ['-NoProfile', '-Command', psScript],
      { encoding: 'utf8', timeout: 12000, windowsHide: true },
      (err, stdout) => {
        if (!err && stdout) {
          try {
            const parsed = JSON.parse(stdout.trim());
            ok({
              byPort: parsed.byPort || {},
              byPid: parsed.byPid || {},
              byProcess: parsed.byProcess || {},
            });
            return;
          } catch {}
        }
        ok(result);
      }
    );
  });
}

export function manualStopFlagPath(runtimeDir, svcId) {
  return resolve(runtimeDir, `manual-stop-${svcId}.flag`);
}

export function isManuallyStopped(runtimeDir, svcId) {
  return existsSync(manualStopFlagPath(runtimeDir, svcId));
}

export function markManualStop(runtimeDir, svcId) {
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(manualStopFlagPath(runtimeDir, svcId), nowIso8() + '\n', 'utf8');
}

export function clearManualStop(runtimeDir, svcId) {
  const f = manualStopFlagPath(runtimeDir, svcId);
  if (existsSync(f)) {
    try { unlinkSync(f); } catch {}
  }
}

// 锁文件防并发双开（支持超时与死 PID 自动回收）
export function acquireLock(lockPath, staleMs = 90_000) {
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx');
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: nowIso8(), ts: Date.now() }), 'utf8');
      closeSync(fd);
      return () => { try { unlinkSync(lockPath); } catch {} };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const raw = JSON.parse(readFileSync(lockPath, 'utf8'));
        const expired = Date.now() - Number(raw.ts || 0) > staleMs;
        if (expired || !isPidAlive(raw.pid)) {
          unlinkSync(lockPath);
          continue;
        }
        return null; // 确实有活着的守护进程正在跑
      } catch {
        try { unlinkSync(lockPath); } catch {}
      }
    }
  }
  return null;
}

function readA2AMetrics(svc) {
  if (!svc.bridgeDb || !existsSync(svc.bridgeDb)) {
    return {
      llm_calls: 0,
      max_daily_calls: svc.maxDailyCalls || 30,
      fast_path_calls: 0,
      blocked_calls: 0,
      broken_count: 0,
      broken_convs: [],
      daily_exhausted: false,
      cost_usd: 0,
    };
  }
  const st = new BridgeStore(svc.bridgeDb, {
    maxTurns: svc.maxTurns || 6,
    maxDailyCalls: svc.maxDailyCalls || 30,
  });
  try {
    const snap = st.getStatusSnapshot();
    const q = snap.today_quotas.find((x) => x.tenant_id === 'internal') || snap.today_quotas[0] || {
      llm_calls: 0, fast_path_calls: 0, blocked_calls: 0, total_cost_usd: 0,
    };
    const limit = snap.limits.maxDailyCalls || 30;
    return {
      llm_calls: q.llm_calls || 0,
      max_daily_calls: limit,
      fast_path_calls: q.fast_path_calls || 0,
      blocked_calls: q.blocked_calls || 0,
      broken_count: snap.broken_conversations.length,
      broken_convs: snap.broken_conversations.map((c) => ({ conv_id: c.conv_id, reason: c.broken_reason })),
      daily_exhausted: (q.llm_calls || 0) >= limit,
      cost_usd: Number(q.total_cost_usd || 0),
    };
  } finally {
    st.close();
  }
}

export async function getAllStatus({ configPath = null, probePortFn = tcpProbe, inspectPidsFn = batchInspectWindowsPids } = {}) {
  const cfg = loadServicesConfig(configPath);
  const ports = cfg.services.map((s) => s.port).filter(Boolean);
  const filePids = cfg.services.map((s) => readPidFile(s.pidFile)).filter(Boolean);
  const processProbes = cfg.services
    .filter((s) => s.kind === 'process_service' && s.processName)
    .map((s) => ({ id: s.id, processName: s.processName, cmdMatch: s.cmdMatch || '' }));

  // 先完成极速非阻塞 TCP 探活（~3ms），再批量查进程 PID/时长，避免同步子进程阻塞事件循环导致探活误超时
  //   台账条目带 host 的（远端服务，如 Mac 上的数据库）就探那台机器；没带的照旧探本机 IPv4＋IPv6
  const portStates = await Promise.all(cfg.services.map(async (s) => (s.port ? await probePortFn(s.port, s.host || null) : null)));
  const pidMeta = await Promise.resolve(inspectPidsFn({ ports, pids: filePids, processProbes }));

  const items = [];
  let a2aSummary = { llm_calls: 0, max_daily_calls: 30, broken_count: 0, daily_exhausted: false };

  for (let i = 0; i < cfg.services.length; i++) {
    const s = cfg.services[i];
    const manualStop = isManuallyStopped(cfg.runtimeDir, s.id);
    const optional = Boolean(s.optional);
    let running = false;
    let pid = null;
    let light = optional ? 'gray' : 'red'; // green | yellow | red | gray
    let detail = '';
    let extra = null;

    if (s.kind === 'a2a_bridge') {
      const fpid = readPidFile(s.pidFile);
      running = isPidAlive(fpid);
      pid = running ? fpid : null;
      const m = readA2AMetrics(s);
      a2aSummary = m;
      extra = m;
      if (!running) {
        light = optional ? 'gray' : 'red';
        detail = manualStop ? '已手动停止' : '桥进程未运行';
      } else if (m.broken_count > 0 || m.daily_exhausted) {
        light = 'yellow';
        detail = m.daily_exhausted
          ? `日限流已触顶 ${m.llm_calls}/${m.max_daily_calls}`
          : `${m.broken_count} 个会话熔断待重置`;
      } else {
        light = 'green';
        detail = `SSE 在线 · 唤醒 ${m.llm_calls}/${m.max_daily_calls}`;
      }
    } else if (s.kind === 'process_service') {
      const matchedPid = pidMeta.byProcess?.[s.id] || null;
      running = Boolean(matchedPid);
      pid = running ? Number(matchedPid) : null;
      light = running ? 'green' : (optional ? 'gray' : 'red');
      detail = running
        ? '常驻进程在线'
        : (optional ? (manualStop ? '按需 · 已停止' : '按需 · 未启动') : (manualStop ? '已手动停止' : '进程未运行'));
    } else {
      // 远端服务（台账带 host）：只验活——在线绿灯、不通红灯；进程号、启停都不归这台机器管
      const remote = Boolean(s.host);
      const where = remote ? `${s.host}:${s.port}` : `:${s.port}`;
      running = Boolean(portStates[i]);
      pid = running && !remote ? (pidMeta.byPort?.[String(s.port)] || null) : null;
      light = running ? 'green' : (optional ? 'gray' : 'red');
      detail = running
        ? (remote ? `远端 ${where} 在线 · 只验活` : `端口 ${where} 在线`)
        : (optional ? (manualStop ? '按需 · 已停止' : '按需 · 未启动') : (remote ? `远端 ${where} 不通` : (manualStop ? '已手动停止' : `端口 ${where} 未监听`)));
    }

    const pInfo = pid ? (pidMeta.byPid?.[String(pid)] || null) : null;
    items.push({
      id: s.id,
      label: s.label,
      short_label: s.shortLabel || s.id,
      kind: s.kind,
      port: s.port,
      host: s.host || null,
      running,
      light,
      optional,
      manual_stopped: manualStop,
      auto_restart: Boolean(s.autoRestart),
      pid,
      uptime_s: pInfo?.uptime_s ?? null,
      mem_mb: pInfo?.mem_mb ?? null,
      log_file: s.logFile || null,
      detail,
      extra,
    });
  }

  const requiredItems = items.filter((x) => !x.optional);
  const healthyCount = items.filter((x) => x.light === 'green').length;
  const requiredHealthyCount = requiredItems.filter((x) => x.light === 'green').length;
  const warnCount = items.filter((x) => x.light === 'yellow').length;
  const downCount = requiredItems.filter((x) => x.light === 'red').length;
  const optionalOffCount = items.filter((x) => x.light === 'gray').length;

  return {
    ts: nowIso8(),
    summary: {
      total: items.length,
      required_total: requiredItems.length,
      healthy: healthyCount,
      required_healthy: requiredHealthyCount,
      warning: warnCount,
      down: downCount,
      optional_off: optionalOffCount,
      overall: downCount > 0 ? 'red' : warnCount > 0 ? 'yellow' : 'green',
      a2a_wake_text: `${a2aSummary.llm_calls}/${a2aSummary.max_daily_calls}`,
      a2a_broken_count: a2aSummary.broken_count,
    },
    services: items,
  };
}

function findService(cfg, id) {
  const s = cfg.services.find((x) => x.id === id);
  if (!s) throw new Error(`未知服务 "${id}"（可选：${cfg.services.map((x) => x.id).join(', ')}）`);
  return s;
}

export async function startService(svcId, { configPath = null, waitMs = 6000 } = {}) {
  const cfg = loadServicesConfig(configPath);
  const s = findService(cfg, svcId);
  // 远端服务（台账带 host）：守护只验活，不替别的机器启动东西
  if (s.host) return { ok: false, id: s.id, action: 'start', remote: true, note: `这是远端服务（${s.host}:${s.port ?? '-'}），守护只验活；启动要在它所在的机器上做` };
  clearManualStop(cfg.runtimeDir, s.id);

  // 幂等检查：已运行则跳过
  const cur = (await getAllStatus({ configPath })).services.find((x) => x.id === s.id);
  if (cur?.running) {
    return { ok: true, id: s.id, action: 'start', already_running: true, pid: cur.pid };
  }

  const lockPath = resolve(cfg.runtimeDir, `start-${s.id}.lock`);
  const release = acquireLock(lockPath, 30_000);
  if (!release) {
    return { ok: false, id: s.id, action: 'start', note: '已有并发启动锁持有中，跳过重复拉起' };
  }

  let guardChild = null;
  try {
    if (s.kind === 'a2a_bridge') {
      const fsjEntry = resolve(FSJ_CLI_ROOT, 'bin/fsj.mjs');
      const args = [
        fsjEntry, 'a2a', 'bridge', 'start',
        '--agent', s.agentId || 'win-main',
        '--max-turns', String(s.maxTurns || 6),
        '--max-daily', String(s.maxDailyCalls || 30),
      ];
      if (s.memDb && existsSync(s.memDb)) args.push('--mem-db', s.memDb);
      if (Array.isArray(s.extraAgents) && s.extraAgents.length) args.push('--extra-agents', s.extraAgents.join(','));
      execFileSync(process.execPath, args, { encoding: 'utf8', timeout: 15000, windowsHide: true });
    } else if (s.kind === 'chrome_cdp' || s.kind === 'process_service') {
      if (s.logFile) {
        mkdirSync(dirname(s.logFile), { recursive: true });
        appendFileSync(s.logFile, `[${nowIso8()}] fsj svc start ${s.id}\n`, 'utf8');
      }
      const child = spawn(s.startCmd, s.startArgs || [], {
        cwd: s.cwd || undefined,
        detached: true,
        stdio: 'ignore',
        windowsHide: s.windowsHide === true,
      });
      child.unref();
    } else {
      let stdio = 'ignore';
      let fd = null;
      if (s.logFile) {
        mkdirSync(dirname(s.logFile), { recursive: true });
        if (s.redirectLog) {
          fd = openSync(s.logFile, 'a');
          stdio = ['ignore', fd, fd];
        }
      }
      const child = spawn(s.startCmd, s.startArgs || [], {
        cwd: s.cwd || undefined,
        detached: true,
        stdio,
        windowsHide: true,
      });
      child.unref();
      if (fd !== null) closeSync(fd);
      guardChild = child;
    }

    // 等待探活确认就绪
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 400));
      const now = (await getAllStatus({ configPath })).services.find((x) => x.id === s.id);
      if (now?.running) {
        return {
          ok: true, id: s.id, action: 'start', started: true, pid: now.pid,
          ...(guardChild ? describeStartOwnership({ childPid: guardChild.pid, childGone: guardChild.exitCode !== null || guardChild.signalCode !== null, portPid: now.pid }) : {}),
        };
      }
    }
    return { ok: false, id: s.id, action: 'start', started: false, note: `已拉起但 ${waitMs}ms 内未检测到就绪，请查日志` };
  } finally {
    release();
  }
}

// 端口通了不等于守护亲管：自己拉的那个已经退出、或占着端口的不是它，就是别的程序抢了先（如 Ollama 托盘一发现服务没了就自己重开）
export function describeStartOwnership({ childPid, childGone, portPid }) {
  if (!childGone && portPid === childPid) return { owned_by_guard: true };
  return { owned_by_guard: false, note: `端口被别的程序抢先拉起（PID ${portPid ?? '-'}），守护这次没接管，只盯端口并读它自己写的日志` };
}

function taskkillTree(pid) {
  try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 8000, windowsHide: true }); } catch {}
}

export async function stopService(svcId, {
  configPath = null,
  manual = true,
  inspectPidsFn = batchInspectWindowsPids,
  killFn = taskkillTree,
  probeFn = tcpProbe,
  waitFn = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const cfg = loadServicesConfig(configPath);
  const s = findService(cfg, svcId);
  // 远端服务（台账带 host）：守护只验活，不去停别的机器上的进程，也不给它记「手动停止」
  if (s.host) return { ok: false, id: s.id, action: 'stop', remote: true, note: `这是远端服务（${s.host}:${s.port ?? '-'}），守护只验活；停止要在它所在的机器上做` };
  if (manual) markManualStop(cfg.runtimeDir, s.id);

  if (s.kind === 'a2a_bridge') {
    const fsjEntry = resolve(FSJ_CLI_ROOT, 'bin/fsj.mjs');
    execFileSync(process.execPath, [fsjEntry, 'a2a', 'bridge', 'stop', '--agent', s.agentId || 'win-main'], {
      encoding: 'utf8', timeout: 10000, windowsHide: true,
    });
    return { ok: true, id: s.id, action: 'stop', manual_stopped: manual };
  }

  if (s.kind === 'chrome_cdp') {
    // 精准只杀带 chrome-cdp-profile 的 Chrome 进程，绝不碰用户日常 Chrome
    const marker = s.profileMarker || 'chrome-cdp-profile';
    if (process.platform === 'win32') {
      const ps = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*${marker}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
      try { execFileSync('powershell', ['-NoProfile', '-Command', ps], { timeout: 8000, windowsHide: true }); } catch {}
    }
    if (s.logFile) {
      mkdirSync(dirname(s.logFile), { recursive: true });
      appendFileSync(s.logFile, `[${nowIso8()}] fsj svc stop chrome-cdp\n`, 'utf8');
    }
    return { ok: true, id: s.id, action: 'stop', manual_stopped: manual };
  }

  if (s.kind === 'process_service') {
    const meta = await inspectPidsFn({
      processProbes: [{ id: s.id, processName: s.processName, cmdMatch: s.cmdMatch || '' }],
    });
    const pid = meta.byProcess?.[s.id];
    if (pid && process.platform === 'win32') killFn(pid);
    if (s.logFile) {
      mkdirSync(dirname(s.logFile), { recursive: true });
      appendFileSync(s.logFile, `[${nowIso8()}] fsj svc stop ${s.id} pid=${pid || '-'}\n`, 'utf8');
    }
    return { ok: true, id: s.id, action: 'stop', stopped_pid: pid || null, manual_stopped: manual };
  }

  // tcp_service (dac-web / dac-api / ollama / world-tree-editor): 查监听端口 PID 并连同进程树一起停掉
  const meta = await inspectPidsFn({ ports: [s.port] });
  const pid = meta.byPort?.[String(s.port)];
  if (pid && process.platform === 'win32') killFn(pid);
  const res = { ok: true, id: s.id, action: 'stop', stopped_pid: pid || null, manual_stopped: manual };
  // 另有程序看着的服务：停完按登记的时长等一等再探，停不掉就如实说，不报假成功
  const watchMs = Number(s.respawnWatchMs || 0);
  if (pid && watchMs > 0) {
    await waitFn(watchMs);
    if (await probeFn(s.port)) {
      return { ...res, ok: false, respawned: true, note: `停了又起来：被别的程序重新拉起（多半是它自带的托盘或看护程序），守护停不掉它` };
    }
  }
  return res;
}

export async function restartService(svcId, { configPath = null } = {}) {
  const stopped = await stopService(svcId, { configPath, manual: false });
  await new Promise((r) => setTimeout(r, 600));
  const res = await startService(svcId, { configPath });
  const note = res.note || (stopped.respawned ? '旧进程一停就被别的程序重新拉起（多半是它自带的托盘或看护程序），守护没接管' : '');
  return { ...res, action: 'restart', ...(note ? { note } : {}) };
}

// 只读文件末尾 maxBytes；开头落在半行或半个字符上时丢掉那一截（整段只有这一行时留下，去头去尾等于什么都不显示）
function readTail(file, maxBytes = 65536) {
  const st = statSync(file);
  if (st.size <= maxBytes) return readFileSync(file, 'utf8');
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(maxBytes + 1);
    const n = readSync(fd, buf, 0, maxBytes + 1, st.size - maxBytes - 1);
    const text = buf.subarray(0, n).toString('utf8');
    if (buf[0] === 0x0a) return text.slice(1);
    const nl = text.indexOf('\n', 1);
    if (nl >= 0 && nl < text.length - 1) return text.slice(nl + 1);
    return text.slice(1).replace(/^\uFFFD+/, '');
  } finally {
    closeSync(fd);
  }
}

export function readServiceLogs(svcId, { configPath = null, lines = 20 } = {}) {
  const cfg = loadServicesConfig(configPath);
  const s = findService(cfg, svcId);
  // 主日志要守护亲手拉起进程才有；进程被别的程序先开了（如 Ollama 托盘开机自启）时退到登记的备用日志。都存在读最新那份，防把旧日志当现状
  const found = [s.logFile, ...(Array.isArray(s.fallbackLogFiles) ? s.fallbackLogFiles : [])]
    .filter(Boolean)
    .filter((file) => existsSync(file))
    .map((file) => ({ file, mtimeMs: statSync(file).mtimeMs, size: statSync(file).size }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (!found.length) {
    return { id: s.id, log_file: s.logFile || null, exists: false, lines: [] };
  }
  const picked = found[0];
  // 大日志只读尾部最多 64KB，防撑爆内存
  const raw = readTail(picked.file);
  const arr = raw.split(/\r?\n/).filter((l, idx, a) => !(idx === a.length - 1 && l === ''));
  return {
    id: s.id,
    log_file: picked.file,
    primary_log_file: s.logFile || null,
    log_source: picked.file === s.logFile ? 'primary' : 'fallback',
    exists: true,
    size_bytes: picked.size,
    lines: arr.slice(-Math.max(1, Math.min(200, Number(lines) || 20))),
  };
}

// 统一自愈守护（锁文件防双开 + 跳过手动停止项 + 崩溃自动拉起 + 0 LLM token）
export async function runWatchdog({
  configPath = null,
  dryRun = false,
  getStatusFn = getAllStatus,
  startFn = startService,
} = {}) {
  const cfg = loadServicesConfig(configPath);
  const lockPath = resolve(cfg.runtimeDir, 'watchdog.lock');
  const release = acquireLock(lockPath, 90_000);
  if (!release) {
    return { ok: true, skipped_locked: true, ts: nowIso8(), actions: [] };
  }

  const actions = [];
  const logFile = resolve(cfg.runtimeDir, 'watchdog.log');
  try {
    const status = await getStatusFn({ configPath });
    for (const svc of status.services) {
      if (svc.running) {
        actions.push({ id: svc.id, state: svc.light, action: 'noop_healthy' });
        continue;
      }
      if (!svc.auto_restart) {
        actions.push({ id: svc.id, state: svc.light, action: 'skip_auto_restart_disabled' });
        continue;
      }
      if (svc.manual_stopped) {
        actions.push({ id: svc.id, state: 'red', action: 'skip_manual_stopped' });
        continue;
      }
      if (dryRun) {
        actions.push({ id: svc.id, state: 'red', action: 'would_restart' });
        continue;
      }
      const res = await startFn(svc.id, { configPath });
      actions.push({ id: svc.id, state: res.ok ? 'recovered' : 'restart_failed', action: 'auto_restarted', ok: res.ok, pid: res.pid || null, note: res.note || '' });
      appendFileSync(logFile, `[${nowIso8()}] auto_restart ${svc.id} ok=${res.ok} pid=${res.pid || '-'}\n`, 'utf8');
    }
    return { ok: true, skipped_locked: false, ts: nowIso8(), actions };
  } finally {
    release();
  }
}

// 快探（052 12-25；01 批）。为什么要有：正式站三个服务意外停机时，原来要等 5 分钟一轮的巡检才拉回，
//   对外最长 5 分钟不可用（12-18 网页服务被停了 3 分半才回来就是这毛病）。
//   守护面板进程本来就常驻，让它多干一件事：台账里标了 fastProbeMs 的服务，按那个间隔探一次端口，不通就走原有的拉起流程。
//   没标 fastProbeMs 的服务照旧只走 5 分钟巡检。手动停止的、不自动重启的、远端只验活的都不碰。
//   不会把活着的服务重启：拉起前 startService 会先确认它确实没在跑，端口抖一下不触发。
export const FAST_GUARD_TICK_MS = 5000;

export function startFastGuard({
  configPath = null,
  probeFn = tcpProbe,
  recoverFn = null,
  setTimer = setInterval,
  clearTimer = clearInterval,
  clock = () => Date.now(),
} = {}) {
  const nextAt = new Map(); // 服务 id → 下次该探的时刻
  const inflight = new Set(); // 正在拉起中的，不重复下手
  let stopped = false;
  const log = (line) => {
    try {
      const cfg = loadServicesConfig(configPath);
      appendFileSync(resolve(cfg.runtimeDir, 'watchdog.log'), `[${nowIso8()}] ${line}\n`, 'utf8');
    } catch { /* 日志写不进去也不能影响拉起 */ }
  };
  const tick = async () => {
    if (stopped) return { checked: 0, recovered: [] };
    let cfg;
    try { cfg = loadServicesConfig(configPath); } catch { return { checked: 0, recovered: [] }; }
    const now = clock();
    let checked = 0;
    const recovered = [];
    for (const s of cfg.services) {
      if (stopped) break;
      const every = Number(s.fastProbeMs);
      if (!s.port || !Number.isFinite(every) || every <= 0 || s.host) continue; // 只管标了间隔的本机端口服务
      if (s.autoRestart === false || inflight.has(s.id) || isManuallyStopped(cfg.runtimeDir, s.id)) continue;
      if ((nextAt.get(s.id) ?? 0) > now) continue;
      nextAt.set(s.id, now + every);
      checked++;
      let ok = false;
      try { ok = await probeFn(s.port, null); } catch { ok = false; }
      if (ok || stopped) continue;
      inflight.add(s.id);
      try {
        const res = await (recoverFn ? recoverFn(s.id) : startService(s.id, { configPath }));
        recovered.push(s.id);
        log(`fast_probe_restart ${s.id} ok=${res ? Boolean(res.ok) : false} pid=${res && res.pid ? res.pid : '-'}`);
      } catch (e) {
        log(`fast_probe_restart ${s.id} ok=false error=${String((e && e.message) || e).slice(0, 200)}`);
      } finally {
        inflight.delete(s.id);
      }
    }
    return { checked, recovered };
  };
  const timer = setTimer(() => { tick(); }, FAST_GUARD_TICK_MS);
  if (timer && typeof timer.unref === 'function') timer.unref(); // 不拖住进程退出
  return { tick, stop: () => { stopped = true; clearTimer(timer); } };
}
