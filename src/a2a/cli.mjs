// src/a2a/cli.mjs — fsj a2a CLI（send / status / bridge start|run|stop|status / circuit-reset）
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, openSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { BridgeStore } from './bridge-store.mjs';
import { A2AHookBridge } from './hook-bridge.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FSJ_CLI_ROOT = resolve(HERE, '../..');
const DEFAULT_CFG = resolve(FSJ_CLI_ROOT, 'config/a2a.local.json');
const RUNTIME_DIR = process.env.FSJ_A2A_RUNTIME_DIR || (
  process.platform === 'win32'
    ? 'C:/temp/fsj-logs/a2a-bridge'
    : resolve(homedir(), '.fsj/a2a-bridge')
);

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

function loadA2AConfig(cfgPath) {
  const p = resolve(cfgPath || process.env.A2A_CONFIG || DEFAULT_CFG);
  if (!existsSync(p)) throw new Error(`未找到 A2A 配置文件：${p}`);
  const cfg = JSON.parse(readFileSync(p, 'utf8'));
  const serverUrl = String(process.env.A2A_SERVER || cfg.serverUrl || cfg.publicUrl || `http://127.0.0.1:${cfg.port || 8787}`).replace(/\/+$/, '');
  return { path: p, serverUrl, cfg };
}

function runtimePaths(agentId) {
  const safe = String(agentId).replace(/[^a-zA-Z0-9_-]/g, '_');
  mkdirSync(RUNTIME_DIR, { recursive: true });
  return {
    pidFile: resolve(RUNTIME_DIR, `${safe}.pid`),
    logFile: resolve(RUNTIME_DIR, `${safe}.log`),
    clientDb: resolve(RUNTIME_DIR, `${safe}-client.db`),
    bridgeDb: resolve(RUNTIME_DIR, `${safe}-bridge.db`),
    alertLog: resolve(RUNTIME_DIR, `a2a-alerts.jsonl`),
  };
}

function isPidAlive(pid) {
  if (!pid || Number.isNaN(Number(pid))) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
}

function readPid(pidFile) {
  if (!existsSync(pidFile)) return null;
  try {
    const p = Number(readFileSync(pidFile, 'utf8').trim());
    return Number.isFinite(p) ? p : null;
  } catch {
    return null;
  }
}

function printUsage() {
  console.log([
    'fsj a2a — A2A 零轮询事件唤醒与防烧钱桥接 CLI',
    '',
    '用法：',
    '  fsj a2a send <to> <text|json> [--from win-main] [--conv <id>] [--type message|ping|status|mem_search] [--model <id>] [--wait [秒]]',
    '  fsj a2a status [--agent win-main] [--config <path>]',
    '  fsj a2a bridge start  [--agent win-main] [--max-turns 6] [--max-daily 30] [--warm-ttl 180] [--model <id>] [--permission-mode plan] [--mem-db <path>]',
    '  fsj a2a bridge run    [--agent win-main] ...  （前台运行，供看护脚本/计划任务托管）',
    '  fsj a2a bridge stop   [--agent win-main]',
    '  fsj a2a bridge status [--agent win-main]',
    '  fsj a2a circuit-reset [--conv <id> | --all] [--agent win-main]',
  ].join('\n'));
}

export async function run(rawArgs, { json = false } = {}) {
  const { flags, positional } = parseFlags(rawArgs);
  const [sub, ...rest] = positional;
  const emit = (obj, textFn) => {
    if (json || flags.json) console.log(JSON.stringify(obj, null, 2));
    else console.log(textFn(obj));
  };

  if (!sub || sub === 'help' || flags.help) {
    printUsage();
    return;
  }

  const { serverUrl, cfg, path: cfgPath } = loadA2AConfig(flags.config);

  if (sub === 'send') {
    const to = rest[0];
    const from = flags.from || 'win-main';
    const rawText = rest.slice(1).join(' ');
    if (!to || (!rawText && !flags.type)) {
      throw new Error('用法：fsj a2a send <to> <text|json> [--from win-main] [--conv <id>] [--type ping|status|message] [--wait [秒]]');
    }
    const token = cfg.agents?.[from];
    if (!token) throw new Error(`配置中未找到发送方身份 "${from}"（可用：${Object.keys(cfg.agents || {}).join(', ')}）`);

    let payload;
    if (rawText) {
      try { payload = JSON.parse(rawText); } catch { payload = { type: flags.type || 'message', text: rawText }; }
    } else {
      payload = { type: flags.type };
    }
    if (flags.type && !payload.type) payload.type = flags.type;
    if (flags.conv) payload.conv_id = flags.conv;
    if (flags.tenant) payload.tenant_id = flags.tenant;
    if (flags.model) payload.model = String(flags.model);
    if (!payload.conv_id) payload.conv_id = 'conv-' + crypto.randomUUID().slice(0, 8);

    const msg_id = crypto.randomUUID();
    const task_id = flags.task || 'a2a-' + crypto.randomUUID().slice(0, 8);
    const r = await fetch(`${serverUrl}/a2a/message:send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg_id, task_id, to, payload }),
      signal: AbortSignal.timeout(15000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`发送失败 HTTP ${r.status}: ${j.error || JSON.stringify(j)}`);

    let taskResult = null;
    if (flags.wait) {
      const waitSec = flags.wait === true ? 90 : Number(flags.wait);
      const deadline = Date.now() + waitSec * 1000;
      while (Date.now() < deadline) {
        await new Promise((res) => setTimeout(res, 1000));
        const tr = await fetch(`${serverUrl}/a2a/tasks/${task_id}`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(10000),
        });
        if (tr.ok) {
          const tj = await tr.json().catch(() => ({}));
          const tObj = tj.task || tj;
          if (['completed', 'failed', 'canceled'].includes(tObj.state)) {
            taskResult = tObj;
            break;
          }
        }
      }
    }

    emit({ ok: true, from, to, msg_id, task_id, conv_id: payload.conv_id, seq: j.message?.seq, state: j.message?.state, task: taskResult }, (o) => {
      const lines = [`【a2a send】${o.from} -> ${o.to}｜task=${o.task_id}｜conv=${o.conv_id}｜seq=${o.seq}`];
      if (o.task) {
        lines.push(`回执状态：${o.task.state}`);
        if (o.task.result) lines.push(`结果：${o.task.result}`);
        if (o.task.error) lines.push(`错误：${o.task.error}`);
      }
      return lines.join('\n');
    });
    return;
  }

  if (sub === 'status') {
    const agentId = flags.agent || 'win-main';
    const token = cfg.agents?.[agentId];
    const rp = runtimePaths(agentId);
    const pid = readPid(rp.pidFile);
    const alive = isPidAlive(pid);

    let serverReachable = false;
    let authStatus = null;
    try {
      const pr = await fetch(`${serverUrl}/.well-known/agent-card.json`, { signal: AbortSignal.timeout(5000) });
      serverReachable = pr.status < 500;
      if (token) {
        const ar = await fetch(`${serverUrl}/a2a/tasks/__probe__`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(5000),
        });
        authStatus = ar.status === 401 ? 'unauthorized' : 'authenticated';
      }
    } catch {}

    let storeSnap = null;
    const bridgeDb = flags.db ? resolve(flags.db) : rp.bridgeDb;
    if (existsSync(bridgeDb)) {
      const st = new BridgeStore(bridgeDb);
      storeSnap = st.getStatusSnapshot();
      st.close();
    }

    emit({
      agent: agentId,
      serverUrl,
      serverReachable,
      authStatus,
      bridge: { alive, pid: alive ? pid : null, pidFile: rp.pidFile, logFile: rp.logFile, bridgeDb },
      store: storeSnap,
    }, (o) => {
      const lines = [
        `【a2a status】agent=${o.agent}｜信箱=${o.serverUrl}（${o.serverReachable ? '在线' : '不可达'} / ${o.authStatus || '未鉴权'}）`,
        `常驻桥进程：${o.bridge.alive ? `运行中 (PID=${o.bridge.pid})` : '未运行'}`,
      ];
      if (o.store) {
        const q = o.store.today_quotas[0] || { llm_calls: 0, fast_path_calls: 0, blocked_calls: 0, input_tokens: 0, output_tokens: 0, total_cost_usd: 0 };
        lines.push(`今日配额（${o.store.day}）：LLM 唤醒 ${q.llm_calls}/${o.store.limits.maxDailyCalls}｜0-token 直答 ${q.fast_path_calls}｜熔断拦截 ${q.blocked_calls}`);
        lines.push(`今日 token：in=${q.input_tokens} / out=${q.output_tokens} / cost=$${Number(q.total_cost_usd || 0).toFixed(4)}｜熔断会话：${o.store.broken_conversations.length}`);
      }
      return lines.join('\n');
    });
    return;
  }

  if (sub === 'circuit-reset') {
    const agentId = flags.agent || 'win-main';
    const rp = runtimePaths(agentId);
    const bridgeDb = flags.db ? resolve(flags.db) : rp.bridgeDb;
    if (!existsSync(bridgeDb)) throw new Error(`未找到桥接状态库：${bridgeDb}`);
    const st = new BridgeStore(bridgeDb);
    const res = st.resetCircuit({ convId: flags.conv || null, all: Boolean(flags.all) });
    st.close();
    emit({ ok: true, agent: agentId, ...res }, (r) => `【a2a circuit-reset】✓ 已重置 ${r.reset_count} 条会话熔断状态（范围：${r.scope}）`);
    return;
  }

  if (sub === 'bridge') {
    const action = rest[0];
    const agentId = flags.agent || 'win-main';
    const rp = runtimePaths(agentId);

    if (action === 'status') {
      const pid = readPid(rp.pidFile);
      const alive = isPidAlive(pid);
      emit({ agent: agentId, alive, pid: alive ? pid : null, pidFile: rp.pidFile, logFile: rp.logFile, bridgeDb: rp.bridgeDb }, (o) =>
        `【a2a bridge status】agent=${o.agent}｜${o.alive ? `运行中 PID=${o.pid}` : '未运行'}｜日志=${o.logFile}`
      );
      return;
    }

    if (action === 'stop') {
      const pid = readPid(rp.pidFile);
      if (!pid || !isPidAlive(pid)) {
        try { unlinkSync(rp.pidFile); } catch {}
        emit({ ok: true, agent: agentId, stopped: false, note: '进程未在运行' }, (o) => `【a2a bridge stop】${o.agent} 当前未在运行`);
        return;
      }
      process.kill(pid, 'SIGTERM');
      try { unlinkSync(rp.pidFile); } catch {}
      emit({ ok: true, agent: agentId, stopped: true, pid }, (o) => `【a2a bridge stop】✓ 已停止 ${o.agent} (PID=${o.pid})`);
      return;
    }

    if (action === 'start') {
      const existing = readPid(rp.pidFile);
      if (isPidAlive(existing)) {
        emit({ ok: true, agent: agentId, already_running: true, pid: existing, logFile: rp.logFile }, (o) =>
          `【a2a bridge start】${o.agent} 已在运行 (PID=${o.pid})，跳过重复拉起`
        );
        return;
      }
      const fsjEntry = resolve(FSJ_CLI_ROOT, 'bin/fsj.mjs');
      const childArgs = [fsjEntry, 'a2a', 'bridge', 'run', '--agent', agentId, '--config', cfgPath];
      for (const k of ['max-turns', 'max-daily', 'burst-window-ms', 'max-burst', 'permission-mode', 'model', 'warm-ttl', 'max-warm', 'mem-db', 'cwd', 'system-context']) {
        if (flags[k] !== undefined && flags[k] !== true) childArgs.push(`--${k}`, String(flags[k]));
      }
      const logFd = openSync(rp.logFile, 'a');
      const child = spawn(process.execPath, childArgs, {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        windowsHide: true,
      });
      child.unref();
      writeFileSync(rp.pidFile, String(child.pid), 'utf8');
      emit({ ok: true, agent: agentId, pid: child.pid, logFile: rp.logFile, bridgeDb: rp.bridgeDb }, (o) =>
        `【a2a bridge start】✓ 已后台启动零轮询 SSE 桥 ${o.agent} (PID=${o.pid})\n日志：${o.logFile}`
      );
      return;
    }

    if (action === 'run') {
      const token = cfg.agents?.[agentId];
      if (!token) throw new Error(`配置中未找到 agent "${agentId}" 的 token`);
      writeFileSync(rp.pidFile, String(process.pid), 'utf8');

      const bridge = new A2AHookBridge({
        serverUrl,
        agentId,
        token,
        dbPath: rp.clientDb,
        storeDbPath: flags.db ? resolve(flags.db) : rp.bridgeDb,
        memDbPath: flags['mem-db'] ? resolve(flags['mem-db']) : null,
        maxTurns: flags['max-turns'] ? Number(flags['max-turns']) : 6,
        maxDailyCalls: flags['max-daily'] ? Number(flags['max-daily']) : 30,
        burstWindowMs: flags['burst-window-ms'] ? Number(flags['burst-window-ms']) : 60_000,
        maxBurst: flags['max-burst'] ? Number(flags['max-burst']) : 4,
        alertLogPath: rp.alertLog,
        systemContext: flags['system-context'] || '',
        claudeOptions: {
          cwd: flags.cwd ? resolve(flags.cwd) : FSJ_CLI_ROOT,
          permissionMode: flags['permission-mode'] || 'plan',
          model: flags.model || null,
          warmTtlMs: flags['warm-ttl'] !== undefined ? Number(flags['warm-ttl']) * 1000 : 180_000,
          maxWarmWorkers: flags['max-warm'] !== undefined ? Number(flags['max-warm']) : 2,
        },
        leaseSeconds: Math.max(30, Math.floor((cfg.leaseSeconds || 300) / 3)),
      });

      const shutdown = () => {
        bridge.stop();
        try { unlinkSync(rp.pidFile); } catch {}
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);

      const warmSec = flags['warm-ttl'] !== undefined ? Number(flags['warm-ttl']) : 180;
      console.error(`[a2a-bridge] ${agentId} online (0-polling SSE) @ ${serverUrl} | maxTurns=${bridge.store.maxTurns} maxDaily=${bridge.store.maxDailyCalls} warmTtl=${warmSec}s model=${flags.model || 'default'}`);
      await bridge.start();
      return;
    }

    throw new Error(`未知 bridge 动词 "${action || ''}"：支持 start | run | stop | status`);
  }

  throw new Error(`未知 a2a 子命令 "${sub}"，运行 fsj a2a help 查看用法`);
}
