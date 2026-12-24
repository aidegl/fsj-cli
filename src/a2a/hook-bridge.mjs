// src/a2a/hook-bridge.mjs — A2A 零轮询事件驱动唤醒桥（SSE 长连接 + 两级分流 + 三道硬熔断）
// 铁律：
//   1. 平时纯 Node SSE 挂起，0 轮询、0 LLM token 空转
//   2. 轻量消息（ping/heartbeat/status/health/mem_search/纯礼貌回执）走 0-Claude 直答
//   3. 需动脑对话按 conv_id -> session_id 按需单轮无头唤醒 claude -p --resume，答完即休眠
//   4. 防乒乓死循环 + 突发频控 + 日上限三道硬熔断写死在代码层
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { AgentClient } from './client.mjs';
import { BridgeStore, nowIso8 } from './bridge-store.mjs';
import { openMemDb } from '../mem/schema.mjs';
import { searchDocs } from '../mem/scanner.mjs';

const FAST_TYPES = new Set(['ping', 'heartbeat', 'health', 'status', 'ack', 'noop', 'mem_search']);
const PURE_COURTESY_RE = /^((收到|好的|谢谢|感谢|明白|了解|没问题|ok|okay|ack|thanks|thank you|got it|roger)[，,、！!。.\s✅👍]*){1,3}$/i;

export function resolveClaudeBinary(explicitBin = null) {
  const winCandidates = process.platform === 'win32'
    ? [
        'C:/Users/99739/AppData/Roaming/npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe',
        'C:/Users/99739/AppData/Local/Claude-3p/claude-code/2.1.345/a93061786b48/claude.exe',
      ]
    : [
        resolve(homedir(), '.local/bin/claude'),
        '/opt/homebrew/bin/claude',
        '/usr/local/bin/claude',
      ];
  const candidates = [explicitBin, process.env.CLAUDE_BIN, ...winCandidates, 'claude'].filter(Boolean);
  for (const c of candidates) {
    if (c === 'claude' || existsSync(c)) return c;
  }
  return 'claude';
}

// 剥离桌面端宿主注入的 CLAUDE*/ANTHROPIC* 变量，确保无头 claude.exe 正常读取 ~/.claude/settings.json
export function buildCleanClaudeEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(CLAUDE|ANTHROPIC)/i.test(k)) continue;
    env[k] = v;
  }
  return env;
}

// 热唤醒会话池（stream-json 常驻 + 空闲自动休眠归零 + 按消息热切模型 + LRU 上限）
// 平时 0 进程 / 0 Token；首条消息冷启后热保活 warmTtlMs（默认 180s），期间同 conv_id 秒级热唤醒，空闲到期自动退回 0 进程
export class WarmClaudePool {
  constructor({
    claudeBin = null,
    cwd = process.cwd(),
    permissionMode = 'plan',
    defaultModel = null,
    timeoutMs = 150_000,
    warmTtlMs = 180_000,
    maxWorkers = 2,
    spawnFn = spawn,
  } = {}) {
    this.bin = resolveClaudeBinary(claudeBin);
    this.cwd = cwd;
    this.permissionMode = permissionMode;
    this.defaultModel = defaultModel || null;
    this.timeoutMs = timeoutMs;
    this.warmTtlMs = warmTtlMs;
    this.maxWorkers = Math.max(1, maxWorkers);
    this.spawnFn = spawnFn;
    this.workers = new Map(); // convId -> worker
  }

  _evictIfNeeded(excludeConvId) {
    if (this.workers.size < this.maxWorkers) return;
    let oldestKey = null;
    let oldestTs = Infinity;
    for (const [k, w] of this.workers.entries()) {
      if (k === excludeConvId || w.busy) continue;
      if (w.lastUsedAt < oldestTs) {
        oldestTs = w.lastUsedAt;
        oldestKey = k;
      }
    }
    if (oldestKey) this.closeWorker(oldestKey);
  }

  _spawnWorker({ convId, sessionId = null, model = null }) {
    this._evictIfNeeded(convId);
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-mode', this.permissionMode,
    ];
    if (sessionId) args.push('--resume', sessionId);
    if (model) args.push('--model', model);

    const proc = this.spawnFn(this.bin, args, {
      env: buildCleanClaudeEnv(),
      cwd: this.cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const worker = {
      convId,
      model: model || null,
      sessionId: sessionId || null,
      proc,
      alive: true,
      busy: false,
      buf: '',
      stderrBuf: '',
      pending: null, // { resolve, reject, timer, t0 }
      queue: [],
      idleTimer: null,
      prevTotalCostUsd: 0,
      lastUsedAt: Date.now(),
      turns: 0,
    };

    const failPending = (err) => {
      if (worker.pending) {
        const p = worker.pending;
        worker.pending = null;
        clearTimeout(p.timer);
        p.reject(err);
      }
      while (worker.queue.length) {
        const q = worker.queue.shift();
        q.reject(err);
      }
    };

    proc.stdout.on('data', (chunk) => {
      worker.buf += chunk.toString('utf8');
      let idx;
      while ((idx = worker.buf.indexOf('\n')) >= 0) {
        const line = worker.buf.slice(0, idx).trim();
        worker.buf = worker.buf.slice(idx + 1);
        if (!line) continue;
        let obj = null;
        try { obj = JSON.parse(line); } catch { continue; }
        if (obj.session_id && !worker.sessionId) worker.sessionId = obj.session_id;
        if (obj.type === 'result' && worker.pending) {
          const p = worker.pending;
          worker.pending = null;
          clearTimeout(p.timer);
          worker.busy = false;
          worker.lastUsedAt = Date.now();
          worker.turns += 1;

          if (obj.is_error) {
            const detail = obj.result || obj.api_error || 'warm claude error';
            p.reject(new Error(`headless claude error: ${detail}`));
          } else {
            // stream-json 的 total_cost_usd 为进程累计值，按差值折算本轮真实成本
            const cumCost = Number(obj.total_cost_usd || 0);
            const deltaCost = Math.max(0, cumCost - worker.prevTotalCostUsd);
            if (cumCost > worker.prevTotalCostUsd) worker.prevTotalCostUsd = cumCost;
            if (obj.session_id) worker.sessionId = obj.session_id;
            p.resolve({
              text: String(obj.result || '').trim(),
              sessionId: worker.sessionId,
              durationMs: Math.round(performance.now() - p.t0),
              costUsd: Number(deltaCost.toFixed(6)),
              usage: obj.usage || {},
              warmHit: p.warmHit,
              model: worker.model || 'default',
            });
          }
          this._pumpNext(worker);
        }
      }
    });

    proc.stderr.on('data', (d) => {
      worker.stderrBuf = (worker.stderrBuf + d.toString('utf8')).slice(-1024);
    });

    proc.on('error', (err) => {
      worker.alive = false;
      if (worker.idleTimer) clearTimeout(worker.idleTimer);
      if (this.workers.get(convId) === worker) this.workers.delete(convId);
      failPending(err);
    });

    proc.on('exit', (code) => {
      worker.alive = false;
      if (worker.idleTimer) clearTimeout(worker.idleTimer);
      if (this.workers.get(convId) === worker) this.workers.delete(convId);
      const msg = worker.stderrBuf.trim() || `warm claude exited (code=${code})`;
      failPending(new Error(`headless claude error: ${msg.slice(0, 240)}`));
    });

    this.workers.set(convId, worker);
    return worker;
  }

  _armIdleTimer(worker) {
    if (worker.idleTimer) clearTimeout(worker.idleTimer);
    if (this.warmTtlMs <= 0) {
      this.closeWorker(worker.convId);
      return;
    }
    worker.idleTimer = setTimeout(() => {
      if (!worker.busy) this.closeWorker(worker.convId);
    }, this.warmTtlMs);
    if (typeof worker.idleTimer.unref === 'function') worker.idleTimer.unref();
  }

  _pumpNext(worker) {
    if (!worker.alive || worker.busy) return;
    const next = worker.queue.shift();
    if (!next) {
      this._armIdleTimer(worker);
      return;
    }
    if (worker.idleTimer) clearTimeout(worker.idleTimer);
    worker.busy = true;
    const t0 = performance.now();
    const timer = setTimeout(() => {
      if (worker.pending) {
        const p = worker.pending;
        worker.pending = null;
        this.closeWorker(worker.convId);
        p.reject(new Error(`headless claude error: warm turn timeout (${this.timeoutMs}ms)`));
      }
    }, this.timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    worker.pending = { resolve: next.resolve, reject: next.reject, timer, t0, warmHit: next.warmHit };
    try {
      worker.proc.stdin.write(JSON.stringify({
        type: 'user',
        message: { role: 'user', content: next.prompt },
      }) + '\n');
    } catch (err) {
      clearTimeout(timer);
      worker.pending = null;
      worker.busy = false;
      this.closeWorker(worker.convId);
      next.reject(err);
    }
  }

  async invoke({ prompt, sessionId = null, convId = 'default', model = null }) {
    const effectiveModel = model || this.defaultModel || null;
    let worker = this.workers.get(convId);
    let warmHit = false;

    // 模型热切换：若发件方显式切换了模型，优雅关闭旧热进程并按 --resume 拉起新模型进程
    if (worker && (!worker.alive || (worker.model || null) !== effectiveModel)) {
      const carrySid = worker.sessionId || sessionId;
      this.closeWorker(convId);
      worker = null;
      sessionId = carrySid;
    }

    if (worker && worker.alive) {
      warmHit = true;
    } else {
      worker = this._spawnWorker({ convId, sessionId, model: effectiveModel });
      warmHit = false;
    }

    try {
      return await new Promise((resolveRun, rejectRun) => {
        worker.queue.push({ prompt, warmHit, resolve: resolveRun, reject: rejectRun });
        this._pumpNext(worker);
      });
    } catch (err) {
      // 若命中的是已失效热进程，自动回退一次冷启 --resume 重试
      if (warmHit) {
        this.closeWorker(convId);
        const fresh = this._spawnWorker({ convId, sessionId: worker.sessionId || sessionId, model: effectiveModel });
        return await new Promise((resolveRun, rejectRun) => {
          fresh.queue.push({ prompt, warmHit: false, resolve: resolveRun, reject: rejectRun });
          this._pumpNext(fresh);
        });
      }
      throw err;
    }
  }

  closeWorker(convId) {
    const w = this.workers.get(convId);
    if (!w) return;
    this.workers.delete(convId);
    w.alive = false;
    if (w.idleTimer) clearTimeout(w.idleTimer);
    try { w.proc.stdin.end(); } catch {}
    try { w.proc.kill('SIGTERM'); } catch {}
  }

  closeAll() {
    for (const k of [...this.workers.keys()]) this.closeWorker(k);
  }

  getStats() {
    const now = Date.now();
    return [...this.workers.values()].map((w) => ({
      conv_id: w.convId,
      model: w.model || 'default',
      session_id: w.sessionId,
      turns: w.turns,
      busy: w.busy,
      idle_s: Math.round((now - w.lastUsedAt) / 1000),
    }));
  }
}

export function defaultHeadlessClaudeInvoker({
  claudeBin = null,
  cwd = process.cwd(),
  permissionMode = 'plan',
  model = null,
  timeoutMs = 150_000,
  warmTtlMs = 180_000,
  maxWarmWorkers = 2,
} = {}) {
  if (warmTtlMs > 0) {
    const pool = new WarmClaudePool({
      claudeBin,
      cwd,
      permissionMode,
      defaultModel: model,
      timeoutMs,
      warmTtlMs,
      maxWorkers: maxWarmWorkers,
    });
    const fn = ({ prompt, sessionId = null, convId = 'default', payload = null }) =>
      pool.invoke({ prompt, sessionId, convId, model: payload?.model || null });
    fn.close = () => pool.closeAll();
    fn.getWarmStats = () => pool.getStats();
    fn.warmTtlMs = warmTtlMs;
    return fn;
  }

  const bin = resolveClaudeBinary(claudeBin);
  return async ({ prompt, sessionId = null, payload = null }) => {
    const effectiveModel = payload?.model || model || null;
    const args = ['-p', prompt, '--output-format', 'json', '--permission-mode', permissionMode];
    if (sessionId) args.push('--resume', sessionId);
    if (effectiveModel) args.push('--model', effectiveModel);

    const t0 = performance.now();
    return new Promise((resolveRun, rejectRun) => {
      execFile(
        bin,
        args,
        { env: buildCleanClaudeEnv(), cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => {
          const elapsed = Math.round(performance.now() - t0);
          const raw = String(stdout || '').trim();
          let parsed = null;
          if (raw) {
            try { parsed = JSON.parse(raw); } catch {
              const lastLine = raw.split(/\r?\n/).filter(Boolean).pop();
              try { parsed = JSON.parse(lastLine); } catch {}
            }
          }
          if (parsed && !parsed.is_error) {
            resolveRun({
              text: String(parsed.result || '').trim(),
              sessionId: parsed.session_id || sessionId || null,
              durationMs: parsed.duration_ms || elapsed,
              costUsd: Number(parsed.total_cost_usd || 0),
              usage: parsed.usage || {},
              warmHit: false,
              model: effectiveModel || 'default',
            });
            return;
          }
          const detail = parsed?.result || parsed?.api_error || String(stderr || err?.message || 'headless claude failed').slice(0, 240);
          rejectRun(new Error(`headless claude error: ${detail}`));
        }
      );
    });
  };
}

export function parseIncomingPayload(rawPayload) {
  if (!rawPayload) return {};
  if (typeof rawPayload === 'object') return rawPayload;
  try { return JSON.parse(rawPayload); } catch { return { type: 'message', text: String(rawPayload) }; }
}

export function classifyRoute(payload) {
  const type = String(payload.type || 'message').toLowerCase();
  if (FAST_TYPES.has(type)) {
    return type === 'mem_search' ? 'fast_local' : 'fast_script';
  }
  const text = String(payload.text || payload.prompt || payload.question || '').trim();
  if (!text) return 'fast_script';
  // 防止两台 Agent 互发「收到/谢谢」触发 LLM 乒乓
  if (payload.auto_ack === true || (payload.no_reply === true) || (PURE_COURTESY_RE.test(text) && payload.from_auto_reply === true)) {
    return 'fast_script';
  }
  return 'llm_wake';
}

export class A2AHookBridge {
  constructor({
    serverUrl,
    agentId,
    token,
    dbPath,
    extraAgents = [],
    storeDbPath = null,
    memDbPath = null,
    maxTurns = 6,
    maxDailyCalls = 30,
    burstWindowMs = 60_000,
    maxBurst = 4,
    tenantDailyLimits = {},
    alertLogPath = 'D:/Item/fsj-run/a2a-bridge/a2a-alerts.jsonl',
    llmInvoker = null,
    claudeOptions = {},
    systemContext = '',
    leaseSeconds = 90,
    nowMs = () => Date.now(),
  }) {
    this.agentId = agentId;
    this.serverUrl = serverUrl.replace(/\/+$/, '');
    this.memDbPath = memDbPath;
    this.systemContext = systemContext;
    this.startedAt = nowMs();
    this.nowMs = nowMs;

    this.store = new BridgeStore(storeDbPath || `${dbPath}.bridge.db`, {
      maxTurns,
      maxDailyCalls,
      burstWindowMs,
      maxBurst,
      tenantDailyLimits,
      alertLogPath,
      nowMs,
    });

    this.llmInvoker = llmInvoker || defaultHeadlessClaudeInvoker(claudeOptions);
    this.client = new AgentClient({
      serverUrl: this.serverUrl,
      agentId: this.agentId,
      token,
      dbPath,
      leaseSeconds,
      handler: (m) => this.handleMessage(m, this.agentId),
    });
    this.clients = [this.client];
    for (const ex of Array.isArray(extraAgents) ? extraAgents : []) {
      if (!ex || !ex.agentId || !ex.token || ex.agentId === this.agentId) continue;
      this.clients.push(new AgentClient({
        serverUrl: this.serverUrl,
        agentId: ex.agentId,
        token: ex.token,
        dbPath: ex.dbPath || `${dbPath}.${ex.agentId}.db`,
        leaseSeconds,
        handler: (m) => this.handleMessage(m, ex.agentId),
      }));
    }
    this.listeningAgents = this.clients.map((c) => c.agentId);
  }

  async start() {
    if (this.clients.length === 1) return this.client.connect();
    return Promise.all(this.clients.map((c) => c.connect()));
  }

  stop() {
    if (typeof this.llmInvoker?.close === 'function') this.llmInvoker.close();
    for (const c of this.clients) c.close();
    this.store.close();
  }

  // 单条消息处理器（也可被单测直接调用或由 SSE 推送触发；receiverAgentId 支持单进程多身份收信）
  async handleMessage(m, receiverAgentId = this.agentId) {
    const t0 = performance.now();
    const targetAgent = receiverAgentId || this.agentId;
    const payload = parseIncomingPayload(m.payload);
    const convId = String(payload.conv_id || m.task_id || m.msg_id);
    const tenantId = String(payload.tenant_id || 'internal');
    const fromAgent = String(m.from || payload.from || 'unknown');
    const route = classifyRoute(payload);

    // ---- 分流 1：纯脚本 / 本地 SQLite 直答（0 Claude token，不受日上限熔断影响）----
    if (route === 'fast_script' || route === 'fast_local') {
      this.store.recordFastPath({ tenantId });
      const type = String(payload.type || 'message').toLowerCase();
      let resObj;

      if (route === 'fast_local' && type === 'mem_search') {
        const dbFile = payload.mem_db ? resolve(payload.mem_db) : this.memDbPath;
        const q = String(payload.query || payload.text || '').trim();
        if (!dbFile || !existsSync(dbFile)) {
          resObj = { ok: false, route: 'fast_local', error: '本地记忆库未配置或不存在', llm_tokens: 0 };
        } else {
          const mdb = openMemDb(dbFile);
          try {
            const s = searchDocs(mdb, { query: q, limit: Number(payload.limit || 5) });
            resObj = { ok: true, route: 'fast_local', agent: targetAgent, conv_id: convId, llm_tokens: 0, search: s };
          } finally {
            mdb.close();
          }
        }
      } else if (type === 'status' || type === 'health') {
        resObj = {
          ok: true,
          route: 'fast_script',
          agent: targetAgent,
          listening_agents: this.listeningAgents,
          conv_id: convId,
          uptime_s: Math.round((this.nowMs() - this.startedAt) / 1000),
          llm_tokens: 0,
          warm_workers: typeof this.llmInvoker?.getWarmStats === 'function' ? this.llmInvoker.getWarmStats() : [],
          bridge: this.store.getStatusSnapshot(),
        };
      } else {
        resObj = {
          ok: true,
          route: 'fast_script',
          agent: targetAgent,
          conv_id: convId,
          type,
          pong: true,
          llm_tokens: 0,
          ts: nowIso8(),
        };
      }

      const elapsed = Math.round(performance.now() - t0);
      this.store.logEvent({
        msgId: m.msg_id, taskId: m.task_id, convId, fromAgent, tenantId, route,
        durationMs: elapsed, summary: `0-token ${type} -> ${targetAgent}`,
      });
      return { result: JSON.stringify(resObj) };
    }

    // ---- 分流 2：需要 Agent 动脑 → 先过闸门 2（防乒乓/突发）与闸门 3（日上限）----
    const gate = this.store.checkAndReserveLlm({ convId, peerAgent: fromAgent, tenantId, msgId: m.msg_id });
    if (!gate.allowed) {
      const elapsed = Math.round(performance.now() - t0);
      this.store.logEvent({
        msgId: m.msg_id, taskId: m.task_id, convId, fromAgent, tenantId,
        route: gate.code.toLowerCase(), sessionId: gate.session_id || '',
        durationMs: elapsed, summary: gate.reason,
      });
      return {
        result: JSON.stringify({
          ok: false,
          circuit_broken: true,
          code: gate.code,
          conv_id: convId,
          agent: targetAgent,
          llm_tokens: 0,
          message: gate.reason,
        }),
      };
    }

    // 构造精简无头单轮提示词（压缩上下文、减少无谓 token 消耗）
    const userText = String(payload.text || payload.prompt || payload.question || '').trim();
    const compactPrompt = [
      `[A2A 入站消息] from=${fromAgent} to=${targetAgent} conv_id=${convId} turn=${gate.turn}/${this.store.maxTurns}`,
      this.systemContext ? `[身份约束] ${this.systemContext}` : null,
      `要求：简洁直接回答对方问题，不要发无意义的礼貌客套句；若无需继续往返请明确收尾。`,
      `内容：${userText}`,
    ].filter(Boolean).join('\n');

    let llmOut;
    try {
      llmOut = await this.llmInvoker({ prompt: compactPrompt, sessionId: gate.session_id, convId, fromAgent, targetAgent, payload });
    } catch (err) {
      const elapsed = Math.round(performance.now() - t0);
      this.store.logEvent({
        msgId: m.msg_id, taskId: m.task_id, convId, fromAgent, tenantId,
        route: 'llm_error', sessionId: gate.session_id || '',
        durationMs: elapsed, summary: err.message,
      });
      return { failed: true, error: err.message };
    }

    const usage = llmOut.usage || {};
    const costUsd = Number(llmOut.costUsd || 0);
    const sid = llmOut.sessionId || gate.session_id || '';
    this.store.recordLlmCompletion({ convId, sessionId: sid, tenantId, usage, costUsd });

    const elapsed = Math.round(performance.now() - t0);
    this.store.logEvent({
      msgId: m.msg_id, taskId: m.task_id, convId, fromAgent, tenantId,
      route: 'llm_wake', sessionId: sid, durationMs: elapsed, usage, costUsd,
      summary: String(llmOut.text || '').slice(0, 140),
    });

    return {
      result: JSON.stringify({
        ok: true,
        route: 'llm_wake',
        agent: targetAgent,
        conv_id: convId,
        session_id: sid,
        warm_hit: Boolean(llmOut.warmHit),
        model: llmOut.model || 'default',
        turn: gate.turn,
        max_turns: this.store.maxTurns,
        daily_used: gate.daily_used,
        daily_limit: gate.daily_limit,
        duration_ms: llmOut.durationMs || elapsed,
        cost_usd: costUsd,
        usage: {
          input_tokens: Number(usage.input_tokens || 0),
          output_tokens: Number(usage.output_tokens || 0),
          cache_read_input_tokens: Number(usage.cache_read_input_tokens || 0),
        },
        reply: llmOut.text,
      }),
    };
  }
}
