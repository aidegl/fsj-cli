// src/a2a/cli.mjs — fsj a2a CLI（send / get / status / bridge start|run|stop|status / circuit-reset）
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

export const FAST_PAYLOAD_TYPES = new Set(['ping', 'heartbeat', 'health', 'status', 'ack', 'noop', 'mem_search']);
export const TERMINAL_TASK_STATES = new Set(['completed', 'failed', 'canceled']);
// 冷启动实测 83–130s，message 默认等 180s 防撞穿；0-token 快路 1–9s，默认等 30s
export const DEFAULT_WAIT_FAST_S = 30;
export const DEFAULT_WAIT_MESSAGE_S = 180;
export const TIMEOUT_EXIT_CODE = 124;

function getRuntimeDir() {
  return process.env.FSJ_A2A_RUNTIME_DIR || (
    process.platform === 'win32'
      ? 'C:/temp/fsj-logs/a2a-bridge'
      : resolve(homedir(), '.fsj/a2a-bridge')
  );
}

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

function safeAgentName(agentId) {
  return String(agentId).replace(/[^a-zA-Z0-9_-]/g, '_');
}

function runtimePaths(agentId) {
  const dir = getRuntimeDir();
  const safe = safeAgentName(agentId);
  mkdirSync(dir, { recursive: true });
  return {
    dir,
    pidFile: resolve(dir, `${safe}.pid`),
    logFile: resolve(dir, `${safe}.log`),
    clientDb: resolve(dir, `${safe}-client.db`),
    bridgeDb: resolve(dir, `${safe}-bridge.db`),
    metaFile: resolve(dir, `${safe}.meta.json`),
    aliasFile: resolve(dir, `${safe}.alias.json`),
    alertLog: resolve(dir, `a2a-alerts.jsonl`),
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

function readJsonSafe(file) {
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

export function parseExtraAgents(raw, mainAgentId) {
  if (!raw || raw === true) return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(',');
  const out = [];
  for (const x of items) {
    const id = String(x || '').trim();
    if (id && id !== mainAgentId && !out.includes(id)) out.push(id);
  }
  return out;
}

function writeHostedAliases(hostAgent, extraAgents, hostPaths) {
  const meta = {
    hostAgent,
    extraAgents,
    listeningAgents: [hostAgent, ...extraAgents],
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(hostPaths.metaFile, JSON.stringify(meta, null, 2), 'utf8');
  for (const ex of extraAgents) {
    const ep = runtimePaths(ex);
    writeFileSync(ep.aliasFile, JSON.stringify({
      agentId: ex,
      hostAgent,
      pidFile: hostPaths.pidFile,
      logFile: hostPaths.logFile,
      bridgeDb: hostPaths.bridgeDb,
      updatedAt: meta.updatedAt,
    }, null, 2), 'utf8');
  }
}

function clearHostedAliases(hostAgent, hostPaths) {
  const meta = readJsonSafe(hostPaths.metaFile);
  if (meta && Array.isArray(meta.extraAgents)) {
    for (const ex of meta.extraAgents) {
      const ep = runtimePaths(ex);
      const al = readJsonSafe(ep.aliasFile);
      if (al && al.hostAgent === hostAgent) {
        try { unlinkSync(ep.aliasFile); } catch {}
      }
    }
  }
  try { unlinkSync(hostPaths.metaFile); } catch {}
}

// 解析某 agent 的常驻桥运行状态：支持独立进程，也支持被主桥（如 win-main）同进程托管监听
export function resolveBridgeRuntime(agentId) {
  const rp = runtimePaths(agentId);
  const ownPid = readPid(rp.pidFile);
  if (isPidAlive(ownPid)) {
    const meta = readJsonSafe(rp.metaFile);
    const listeningAgents = Array.isArray(meta?.listeningAgents) && meta.listeningAgents.length ? meta.listeningAgents : [agentId];
    return {
      alive: true,
      pid: ownPid,
      hostedBy: null,
      listeningAgents,
      pidFile: rp.pidFile,
      logFile: rp.logFile,
      bridgeDb: rp.bridgeDb,
    };
  }
  const alias = readJsonSafe(rp.aliasFile);
  if (alias && alias.hostAgent && alias.pidFile) {
    const hostPid = readPid(alias.pidFile);
    if (isPidAlive(hostPid)) {
      const hostMeta = readJsonSafe(runtimePaths(alias.hostAgent).metaFile);
      return {
        alive: true,
        pid: hostPid,
        hostedBy: alias.hostAgent,
        listeningAgents: hostMeta?.listeningAgents || [alias.hostAgent, agentId],
        pidFile: alias.pidFile,
        logFile: alias.logFile || rp.logFile,
        bridgeDb: alias.bridgeDb || rp.bridgeDb,
      };
    }
  }
  return {
    alive: false,
    pid: null,
    hostedBy: null,
    listeningAgents: [],
    pidFile: rp.pidFile,
    logFile: rp.logFile,
    bridgeDb: rp.bridgeDb,
  };
}

export async function fetchTaskOnce({ serverUrl, token, taskId }) {
  const r = await fetch(`${serverUrl}/a2a/tasks/${encodeURIComponent(taskId)}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  });
  const body = await r.json().catch(() => ({}));
  if (r.status === 404) return { found: false, httpStatus: 404, task: null, error: body.error || 'task_not_found' };
  if (!r.ok) throw new Error(`查询任务失败 HTTP ${r.status}: ${body.error || JSON.stringify(body)}`);
  const task = body.task || body;
  return { found: true, httpStatus: r.status, task };
}

export async function pollTask({ serverUrl, token, taskId, waitSec, pollMs = 1000, initialCloudState = 'pending' }) {
  const limitMs = Math.max(0, Number(waitSec) || 0) * 1000;
  const startedAt = Date.now();
  const deadline = startedAt + limitMs;
  let lastTask = null;
  let found = false;

  const probe = async () => {
    try {
      const res = await fetchTaskOnce({ serverUrl, token, taskId });
      if (res.found && res.task) {
        found = true;
        lastTask = res.task;
      }
      return res;
    } catch {
      return null;
    }
  };

  while (Date.now() < deadline) {
    const sleepMs = Math.min(pollMs, Math.max(50, deadline - Date.now()));
    await new Promise((res) => setTimeout(res, sleepMs));
    const res = await probe();
    if (res?.task && TERMINAL_TASK_STATES.has(res.task.state)) {
      return {
        completed: true,
        timedOut: false,
        waitedSec: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
        cloudState: res.task.state,
        found: true,
        task: res.task,
      };
    }
  }

  // 到时后再补查一次云端最新状态，避免最后 1 秒刚完成却误报超时
  const finalRes = await probe();
  if (finalRes?.task && TERMINAL_TASK_STATES.has(finalRes.task.state)) {
    return {
      completed: true,
      timedOut: false,
      waitedSec: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
      cloudState: finalRes.task.state,
      found: true,
      task: finalRes.task,
    };
  }

  return {
    completed: false,
    timedOut: true,
    waitedSec: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
    cloudState: lastTask?.state || initialCloudState,
    found,
    task: lastTask,
  };
}

export function tryParseBridgeResult(rawResult) {
  if (!rawResult) return null;
  if (typeof rawResult === 'object') return rawResult;
  const s = String(rawResult).trim();
  if (!s.startsWith('{')) return null;
  try {
    const obj = JSON.parse(s);
    if (obj && typeof obj === 'object' && ('route' in obj || 'reply' in obj || 'circuit_broken' in obj || 'pong' in obj)) {
      return obj;
    }
  } catch {}
  return null;
}

export function formatTaskResultLines(task, { from = 'win-main', convId = null } = {}) {
  const lines = [];
  if (!task) return lines;
  lines.push(`回执状态：${task.state}`);
  if (task.error) lines.push(`错误：${task.error}`);
  const parsed = tryParseBridgeResult(task.result);
  if (parsed) {
    if (parsed.circuit_broken) {
      lines.push(`通道：熔断拦截（${parsed.code || 'CIRCUIT_BROKEN'}）｜费用：$0`);
      if (parsed.message) lines.push(`说明：${parsed.message}`);
      return lines;
    }
    if (parsed.route === 'llm_wake') {
      const hitLabel = parsed.warm_hit ? '热会话复用' : '冷启动';
      const durSec = parsed.duration_ms != null ? `${(Number(parsed.duration_ms) / 1000).toFixed(1)}s` : '-';
      const costStr = parsed.cost_usd != null ? `$${Number(parsed.cost_usd).toFixed(4)}` : '-';
      const turnStr = parsed.turn && parsed.max_turns ? `｜轮次：${parsed.turn}/${parsed.max_turns}` : '';
      const u = parsed.usage || {};
      const tokStr = (u.input_tokens || u.output_tokens || u.cache_read_input_tokens)
        ? `｜tokens：in=${u.input_tokens || 0} out=${u.output_tokens || 0} cache_read=${u.cache_read_input_tokens || 0}`
        : '';
      lines.push(`通道：LLM 唤醒（${hitLabel}）｜耗时：${durSec}｜模型：${parsed.model || 'default'}｜费用：${costStr}${turnStr}${tokStr}`);
      if (parsed.reply !== undefined && parsed.reply !== '') lines.push(`回复：${parsed.reply}`);
      const cid = parsed.conv_id || convId;
      if (!parsed.warm_hit && cid && (!parsed.max_turns || (parsed.turn || 1) < parsed.max_turns)) {
        lines.push(`省钱提示：180 秒内续聊请带 --conv ${cid} 复用热会话，避免再次冷启动；查状态/心跳请用 0-token 快路 --type ping|status|mem_search`);
      }
      return lines;
    }
    if (parsed.route === 'fast_script' || parsed.route === 'fast_local') {
      lines.push(`通道：0-token 快路（${parsed.type || parsed.route}）｜费用：$0｜agent=${parsed.agent || '-'}`);
      if (Array.isArray(parsed.listening_agents) && parsed.listening_agents.length > 1) {
        lines.push(`本机同桥托管监听：${parsed.listening_agents.join(', ')}`);
      }
      lines.push(`结果：${task.result}`);
      return lines;
    }
  }
  if (task.result) lines.push(`结果：${task.result}`);
  return lines;
}

function buildFollowUpCommands(taskId, from) {
  const fromArg = from && from !== 'win-main' ? ` --from ${from}` : '';
  return {
    get: `fsj a2a get ${taskId}${fromArg}`,
    wait: `fsj a2a get ${taskId}${fromArg} --wait ${DEFAULT_WAIT_MESSAGE_S}`,
  };
}

function printUsage() {
  console.log([
    'fsj a2a — A2A 零轮询事件唤醒与防烧钱桥接 CLI',
    '',
    '用法：',
    `  fsj a2a send <to> <text|json> [--from win-main] [--conv <id>] [--type message|ping|status|mem_search] [--model <id>] [--wait [秒]]`,
    `  fsj a2a get <task_id> [--from win-main] [--wait [秒]] [--json]      事后查询或继续等待任务回执`,
    '  fsj a2a status [--agent win-main] [--config <path>]',
    '  fsj a2a bridge start  [--agent win-main] [--extra-agents jingzong-01] [--max-turns 6] [--max-daily 30] [--warm-ttl 180] [--model <id>] [--permission-mode plan] [--mem-db <path>]',
    '  fsj a2a bridge run    [--agent win-main] [--extra-agents ...] ...   （前台运行，供看护脚本/守护托管）',
    '  fsj a2a bridge stop   [--agent win-main]',
    '  fsj a2a bridge status [--agent win-main]',
    '  fsj a2a circuit-reset [--conv <id> | --all] [--agent win-main]',
    '',
    '省钱与稳定性护栏：',
    `  · 0-token 快路优先：探活/查状态/查本地记忆库一律用 --type ping | status | mem_search（0 token，默认 --wait ${DEFAULT_WAIT_FAST_S}s）`,
    `  · 热会话复用：--type message 冷启动约 83–130s（默认 --wait ${DEFAULT_WAIT_MESSAGE_S}s）；多轮续聊请在 180s 内复用 --conv <conv_id>`,
    '  · 超时不静默：--wait 到时仍未完成会打印云端实时状态与回查命令，并以退出码 124 提示（消息未丢，随时 fsj a2a get 取回执）',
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

    const effectiveType = String(payload.type || 'message').toLowerCase();
    const isFast = FAST_PAYLOAD_TYPES.has(effectiveType);

    const msg_id = crypto.randomUUID();
    const task_id = flags.task || 'a2a-' + crypto.randomUUID().slice(0, 8);
    const r = await fetch(`${serverUrl}/a2a/message:send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg_id, task_id, to, payload }),
      signal: AbortSignal.timeout(15_000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`发送失败 HTTP ${r.status}: ${j.error || JSON.stringify(j)}`);

    let taskResult = null;
    let timedOut = false;
    let waitedSec = 0;
    let waitLimitSec = null;
    let cloudState = j.message?.state || 'queued';
    const followUp = buildFollowUpCommands(task_id, from);

    if (flags.wait !== undefined) {
      const defaultSec = isFast ? DEFAULT_WAIT_FAST_S : DEFAULT_WAIT_MESSAGE_S;
      waitLimitSec = flags.wait === true ? defaultSec : Number(flags.wait);
      if (!Number.isFinite(waitLimitSec) || waitLimitSec <= 0) {
        throw new Error(`--wait 必须是大于 0 的秒数，收到：${flags.wait}`);
      }
      const polled = await pollTask({
        serverUrl,
        token,
        taskId: task_id,
        waitSec: waitLimitSec,
        initialCloudState: cloudState,
      });
      waitedSec = polled.waitedSec;
      cloudState = polled.cloudState;
      taskResult = polled.task;
      timedOut = polled.timedOut;
      if (timedOut) process.exitCode = TIMEOUT_EXIT_CODE;
    }

    const parsedResult = taskResult ? tryParseBridgeResult(taskResult.result) : null;
    emit({
      ok: !timedOut,
      sent: true,
      timed_out: timedOut,
      from,
      to,
      type: effectiveType,
      msg_id,
      task_id,
      conv_id: payload.conv_id,
      seq: j.message?.seq,
      state: j.message?.state,
      cloud_state: cloudState,
      waited_s: waitedSec,
      wait_limit_s: waitLimitSec,
      follow_up_cmd: timedOut ? followUp.get : null,
      follow_up_wait_cmd: timedOut ? followUp.wait : null,
      task: taskResult,
      parsed_result: parsedResult,
    }, (o) => {
      const lines = [`【a2a send】${o.from} -> ${o.to}｜task=${o.task_id}｜conv=${o.conv_id}｜seq=${o.seq}`];
      if (o.timed_out) {
        lines.push(`⏱ 等待 ${o.wait_limit_s}s 超时（实等 ${o.waited_s}s），远端仍在执行，消息没有丢｜当前云端状态：${o.cloud_state}`);
        lines.push(`事后取回执：${o.follow_up_cmd}`);
        lines.push(`继续等待：  ${o.follow_up_wait_cmd}`);
        if (!isFast && o.wait_limit_s < DEFAULT_WAIT_MESSAGE_S) {
          lines.push(`提示：--type message 冷启动实测约 83–130s，建议直接用默认 --wait（${DEFAULT_WAIT_MESSAGE_S}s）或事后 fsj a2a get 取回执`);
        }
      } else if (o.task) {
        lines.push(...formatTaskResultLines(o.task, { from: o.from, convId: o.conv_id }));
      } else {
        lines.push(`已投递（未加 --wait）；稍后查回执：${followUp.get}`);
      }
      return lines.join('\n');
    });
    return;
  }

  if (sub === 'get') {
    const taskId = rest[0];
    const from = flags.from || flags.agent || 'win-main';
    if (!taskId) {
      throw new Error('用法：fsj a2a get <task_id> [--from win-main] [--wait [秒]] [--json]');
    }
    const token = cfg.agents?.[from];
    if (!token) throw new Error(`配置中未找到查询身份 "${from}"（可用：${Object.keys(cfg.agents || {}).join(', ')}）`);

    const followUp = buildFollowUpCommands(taskId, from);
    const first = await fetchTaskOnce({ serverUrl, token, taskId });
    let task = first.task;
    let found = first.found;
    let cloudState = task?.state || (found ? 'unknown' : 'not_claimed_yet');
    let timedOut = false;
    let waitedSec = 0;
    let waitLimitSec = null;

    if (flags.wait !== undefined && !(task && TERMINAL_TASK_STATES.has(task.state))) {
      waitLimitSec = flags.wait === true ? DEFAULT_WAIT_MESSAGE_S : Number(flags.wait);
      if (!Number.isFinite(waitLimitSec) || waitLimitSec <= 0) {
        throw new Error(`--wait 必须是大于 0 的秒数，收到：${flags.wait}`);
      }
      const polled = await pollTask({
        serverUrl,
        token,
        taskId,
        waitSec: waitLimitSec,
        initialCloudState: cloudState,
      });
      waitedSec = polled.waitedSec;
      cloudState = polled.cloudState;
      task = polled.task;
      found = polled.found;
      timedOut = polled.timedOut;
      if (timedOut) process.exitCode = TIMEOUT_EXIT_CODE;
    }

    const parsedResult = task ? tryParseBridgeResult(task.result) : null;
    const isTerminal = Boolean(task && TERMINAL_TASK_STATES.has(task.state));
    emit({
      ok: !timedOut,
      found,
      task_id: taskId,
      from,
      cloud_state: cloudState,
      terminal: isTerminal,
      timed_out: timedOut,
      waited_s: waitedSec,
      wait_limit_s: waitLimitSec,
      follow_up_wait_cmd: !isTerminal ? followUp.wait : null,
      task,
      parsed_result: parsedResult,
    }, (o) => {
      const lines = [`【a2a get】task=${o.task_id}｜云端状态=${o.cloud_state}`];
      if (o.timed_out) {
        lines.push(`⏱ 继续等待 ${o.wait_limit_s}s 仍未结束（实等 ${o.waited_s}s），当前云端状态：${o.cloud_state}`);
        lines.push(`稍后再查：${followUp.get}`);
        lines.push(`继续等待：${followUp.wait}`);
      } else if (!o.found) {
        lines.push('云端尚未建任务（收信方可能尚未 claim，或 task_id 不存在）');
        lines.push(`继续等待：${followUp.wait}`);
      } else if (o.terminal) {
        lines.push(...formatTaskResultLines(o.task, { from: o.from }));
      } else {
        lines.push(`任务仍在执行中（generation=${o.task.generation ?? '-'}，lease_until=${o.task.lease_until || '-'}）`);
        lines.push(`继续等待：${followUp.wait}`);
      }
      return lines.join('\n');
    });
    return;
  }

  if (sub === 'status') {
    const agentId = flags.agent || 'win-main';
    const token = cfg.agents?.[agentId];
    const rt = resolveBridgeRuntime(agentId);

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
    const bridgeDb = flags.db ? resolve(flags.db) : rt.bridgeDb;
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
      bridge: {
        alive: rt.alive,
        pid: rt.pid,
        hostedBy: rt.hostedBy,
        listeningAgents: rt.listeningAgents,
        pidFile: rt.pidFile,
        logFile: rt.logFile,
        bridgeDb,
      },
      store: storeSnap,
    }, (o) => {
      const procText = o.bridge.alive
        ? (o.bridge.hostedBy
            ? `运行中 (PID=${o.bridge.pid}，由 ${o.bridge.hostedBy} 多身份桥同进程托管监听)`
            : `运行中 (PID=${o.bridge.pid}${o.bridge.listeningAgents.length > 1 ? `，同进程监听：${o.bridge.listeningAgents.join(', ')}` : ''})`)
        : '未运行';
      const lines = [
        `【a2a status】agent=${o.agent}｜信箱=${o.serverUrl}（${o.serverReachable ? '在线' : '不可达'} / ${o.authStatus || '未鉴权'}）`,
        `常驻桥进程：${procText}`,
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
    const rt = resolveBridgeRuntime(agentId);
    const bridgeDb = flags.db ? resolve(flags.db) : rt.bridgeDb;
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
      const rt = resolveBridgeRuntime(agentId);
      emit({
        agent: agentId,
        alive: rt.alive,
        pid: rt.pid,
        hostedBy: rt.hostedBy,
        listeningAgents: rt.listeningAgents,
        pidFile: rt.pidFile,
        logFile: rt.logFile,
        bridgeDb: rt.bridgeDb,
      }, (o) => {
        const stateText = o.alive
          ? (o.hostedBy ? `运行中 PID=${o.pid}（由 ${o.hostedBy} 托管监听）` : `运行中 PID=${o.pid}`)
          : '未运行';
        return `【a2a bridge status】agent=${o.agent}｜${stateText}｜日志=${o.logFile}`;
      });
      return;
    }

    if (action === 'stop') {
      const pid = readPid(rp.pidFile);
      clearHostedAliases(agentId, rp);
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
      for (const k of ['extra-agents', 'max-turns', 'max-daily', 'burst-window-ms', 'max-burst', 'permission-mode', 'model', 'warm-ttl', 'max-warm', 'mem-db', 'cwd', 'system-context']) {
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
      const extraList = parseExtraAgents(flags['extra-agents'], agentId);
      if (extraList.length) writeHostedAliases(agentId, extraList, rp);
      emit({ ok: true, agent: agentId, extraAgents: extraList, pid: child.pid, logFile: rp.logFile, bridgeDb: rp.bridgeDb }, (o) =>
        `【a2a bridge start】✓ 已后台启动零轮询 SSE 桥 ${o.agent}${o.extraAgents.length ? `（同进程托管：${o.extraAgents.join(', ')}）` : ''} (PID=${o.pid})\n日志：${o.logFile}`
      );
      return;
    }

    if (action === 'run') {
      const token = cfg.agents?.[agentId];
      if (!token) throw new Error(`配置中未找到 agent "${agentId}" 的 token`);
      const extraIds = parseExtraAgents(flags['extra-agents'], agentId);
      const extraAgents = extraIds.map((id) => {
        const t = cfg.agents?.[id];
        if (!t) throw new Error(`配置中未找到额外监听 agent "${id}" 的 token`);
        return { agentId: id, token: t, dbPath: runtimePaths(id).clientDb };
      });
      writeFileSync(rp.pidFile, String(process.pid), 'utf8');
      writeHostedAliases(agentId, extraIds, rp);

      const bridge = new A2AHookBridge({
        serverUrl,
        agentId,
        token,
        dbPath: rp.clientDb,
        extraAgents,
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
        clearHostedAliases(agentId, rp);
        try { unlinkSync(rp.pidFile); } catch {}
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);

      const warmSec = flags['warm-ttl'] !== undefined ? Number(flags['warm-ttl']) : 180;
      console.error(`[a2a-bridge] ${bridge.listeningAgents.join('+')} online (0-polling SSE) @ ${serverUrl} | maxTurns=${bridge.store.maxTurns} maxDaily=${bridge.store.maxDailyCalls} warmTtl=${warmSec}s model=${flags.model || 'default'}`);
      await bridge.start();
      return;
    }

    throw new Error(`未知 bridge 动词 "${action || ''}"：支持 start | run | stop | status`);
  }

  throw new Error(`未知 a2a 子命令 "${sub}"，运行 fsj a2a help 查看用法`);
}
