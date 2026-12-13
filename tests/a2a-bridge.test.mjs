// tests/a2a-bridge.test.mjs — A2A 零轮询事件唤醒桥与三道防烧钱硬熔断自动化测试
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';

function runCliAsync(args, opts = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', rejectRun);
    child.on('close', (status) => resolveRun({ status, stdout, stderr }));
  });
}

import { A2AHookBridge, WarmClaudePool } from '../src/a2a/hook-bridge.mjs';
import { initSchema, openMemDb } from '../src/mem/schema.mjs';
import { indexDocs } from '../src/mem/scanner.mjs';

function cleanupDir(dir) {
  for (let i = 0; i < 8; i++) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch {
      if (i === 7) return;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
    }
  }
}

// 轻量本地 SSE A2A 信箱桩（完整支持 stream / ack / claim / results / tasks）
function startMockMailbox() {
  const streams = new Map();
  const tasks = new Map();
  const acks = [];

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const auth = (req.headers.authorization || '').replace(/^Bearer\s+/, '');
    const agent = auth === 'tok-win' ? 'win-main' : auth === 'tok-jgz' ? 'jingzong-01' : null;
    if (!agent) { res.writeHead(401); res.end('{"error":"unauthorized"}'); return; }

    if (req.method === 'GET' && url.pathname === '/mailbox/inbox/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      streams.set(agent, res);
      req.on('close', () => { if (streams.get(agent) === res) streams.delete(agent); });
      return;
    }

    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      res.writeHead(200, { 'Content-Type': 'application/json' });

      if (req.method === 'POST' && url.pathname === '/mailbox/ack') {
        acks.push(body.msg_id);
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/mailbox/tasks/claim') {
        const t = { task_id: body.task_id, state: 'working', generation: 1 };
        tasks.set(body.task_id, t);
        res.end(JSON.stringify({ ok: true, task: t }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/mailbox/results') {
        const t = tasks.get(body.task_id) || { task_id: body.task_id, generation: 1 };
        t.state = body.failed ? 'failed' : 'completed';
        t.result = body.result;
        t.error = body.error;
        tasks.set(body.task_id, t);
        res.end(JSON.stringify({ ok: true, task: t }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });

  return new Promise((resolveStart) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolveStart({
        server,
        url: `http://127.0.0.1:${port}`,
        push(toAgent, msg) {
          const s = streams.get(toAgent);
          if (!s) throw new Error('no SSE stream for ' + toAgent);
          s.write(`id: ${msg.msg_id}\nevent: message\ndata: ${JSON.stringify(msg)}\n\n`);
        },
        waitStream(agentName) {
          return new Promise((ok) => {
            const iv = setInterval(() => {
              if (streams.has(agentName)) { clearInterval(iv); ok(); }
            }, 20);
          });
        },
        waitTaskDone(taskId) {
          return new Promise((ok, rej) => {
            const t0 = Date.now();
            const iv = setInterval(() => {
              const t = tasks.get(taskId);
              if (t && ['completed', 'failed'].includes(t.state)) { clearInterval(iv); ok(t); }
              else if (Date.now() - t0 > 5000) { clearInterval(iv); rej(new Error('timeout waiting task ' + taskId)); }
            }, 20);
          });
        },
        acks,
        tasks,
        close() {
          for (const s of streams.values()) { try { s.end(); } catch {} }
          return new Promise((ok) => server.close(ok));
        },
      });
    });
  });
}

test('A2A-1: 0-polling SSE event-driven wake (idle = 0 LLM tokens, push wakes exactly once)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fsj-a2a-t1-'));
  const mb = await startMockMailbox();
  let llmCalls = 0;
  const bridge = new A2AHookBridge({
    serverUrl: mb.url,
    agentId: 'win-main',
    token: 'tok-win',
    dbPath: join(dir, 'client.db'),
    storeDbPath: join(dir, 'bridge.db'),
    alertLogPath: join(dir, 'alerts.jsonl'),
    llmInvoker: async ({ prompt }) => {
      llmCalls++;
      return { text: '事件触发单轮回复:' + prompt.slice(-20), sessionId: 'sess-e2e-1', durationMs: 12, usage: { input_tokens: 100, output_tokens: 20 }, costUsd: 0.001 };
    },
  });

  try {
    bridge.start();
    await mb.waitStream('win-main');
    // 空转挂起 250ms：零轮询 → LLM 调用必须严格为 0
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(llmCalls, 0, 'SSE 空转期间不得产生任何 LLM 调用');

    // 推送 1 条真实对话消息 → 按需触发恰好 1 次唤醒并回传结果
    mb.push('win-main', {
      msg_id: 'm-sse-1',
      task_id: 't-sse-1',
      from: 'jingzong-01',
      to: 'win-main',
      payload: { type: 'message', conv_id: 'conv-sse', text: '汇报当前进度' },
    });
    const done = await mb.waitTaskDone('t-sse-1');
    assert.equal(done.state, 'completed');
    assert.equal(llmCalls, 1);
    const parsed = JSON.parse(done.result);
    assert.equal(parsed.route, 'llm_wake');
    assert.equal(parsed.session_id, 'sess-e2e-1');
    assert.equal(parsed.turn, 1);
  } finally {
    bridge.stop();
    await mb.close();
    cleanupDir(dir);
  }
});

test('A2A-2: Tier-1 fast-path (ping/heartbeat/status/mem_search/auto_ack) consumes strictly 0 LLM tokens', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fsj-a2a-t2-'));
  const memRoot = join(dir, 'mem-root');
  mkdirSync(memRoot, { recursive: true });
  writeFileSync(join(memRoot, 'guide.md'), '# 零轮询架构\n通过 SSE 推送彻底消除轮询烧钱。\n', 'utf8');
  const memDb = join(dir, 'memory.db');
  const mdb = openMemDb(memDb);
  initSchema(mdb, { agentId: '052', rootDir: memRoot });
  indexDocs(mdb);
  mdb.close();

  let llmCalls = 0;
  const bridge = new A2AHookBridge({
    serverUrl: 'http://127.0.0.1:1',
    agentId: 'win-main',
    token: 'tok-win',
    dbPath: join(dir, 'client.db'),
    storeDbPath: join(dir, 'bridge.db'),
    memDbPath: memDb,
    alertLogPath: join(dir, 'alerts.jsonl'),
    llmInvoker: async () => { llmCalls++; return { text: 'should not run' }; },
  });

  try {
    const rPing = JSON.parse((await bridge.handleMessage({ msg_id: 'f1', task_id: 'tf1', from: 'mac-agent', payload: { type: 'ping' } })).result);
    assert.equal(rPing.pong, true);
    assert.equal(rPing.llm_tokens, 0);

    const rStatus = JSON.parse((await bridge.handleMessage({ msg_id: 'f2', task_id: 'tf2', from: 'mac-agent', payload: { type: 'status' } })).result);
    assert.equal(rStatus.route, 'fast_script');
    assert.equal(rStatus.llm_tokens, 0);

    const rMem = JSON.parse((await bridge.handleMessage({ msg_id: 'f3', task_id: 'tf3', from: 'jingzong-01', payload: { type: 'mem_search', query: '零轮询' } })).result);
    assert.equal(rMem.route, 'fast_local');
    assert.equal(rMem.llm_tokens, 0);
    assert.equal(rMem.search.count, 1);

    const rAck = JSON.parse((await bridge.handleMessage({ msg_id: 'f4', task_id: 'tf4', from: 'mac-agent', payload: { type: 'message', text: '收到，谢谢！', from_auto_reply: true } })).result);
    assert.equal(rAck.route, 'fast_script');
    assert.equal(rAck.llm_tokens, 0);

    assert.equal(llmCalls, 0, '轻量与礼貌回执消息必须 0 次调用 LLM');
    const snap = bridge.store.getStatusSnapshot();
    assert.equal(snap.today_quotas[0].fast_path_calls, 4);
    assert.equal(snap.today_quotas[0].llm_calls, 0);
  } finally {
    bridge.stop();
    cleanupDir(dir);
  }
});

test('A2A-3: same conv_id resumes session_id and deduplicates repeated msg_id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fsj-a2a-t3-'));
  const seenSessions = [];
  const bridge = new A2AHookBridge({
    serverUrl: 'http://127.0.0.1:1',
    agentId: 'win-main',
    token: 'tok-win',
    dbPath: join(dir, 'client.db'),
    storeDbPath: join(dir, 'bridge.db'),
    alertLogPath: join(dir, 'alerts.jsonl'),
    llmInvoker: async ({ sessionId }) => {
      seenSessions.push(sessionId);
      return { text: 'ok', sessionId: sessionId || 'sess-created-42', durationMs: 5, usage: { input_tokens: 50, output_tokens: 10 }, costUsd: 0.001 };
    },
  });

  try {
    const r1 = JSON.parse((await bridge.handleMessage({ msg_id: 'm1', task_id: 't1', from: 'jingzong-01', payload: { conv_id: 'conv-resume', text: '第一问' } })).result);
    assert.equal(r1.session_id, 'sess-created-42');
    assert.equal(r1.turn, 1);

    const r2 = JSON.parse((await bridge.handleMessage({ msg_id: 'm2', task_id: 't2', from: 'jingzong-01', payload: { conv_id: 'conv-resume', text: '第二问追问' } })).result);
    assert.equal(r2.session_id, 'sess-created-42');
    assert.equal(r2.turn, 2);
    assert.deepEqual(seenSessions, [null, 'sess-created-42'], '第二轮必须携带首轮保存的 session_id 续聊');

    // 重复投递同一 msg_id → 幂等拒绝，不再调用 LLM
    const rDup = JSON.parse((await bridge.handleMessage({ msg_id: 'm2', task_id: 't2', from: 'jingzong-01', payload: { conv_id: 'conv-resume', text: '第二问追问' } })).result);
    assert.equal(rDup.circuit_broken, true);
    assert.equal(rDup.code, 'DUPLICATE_MSG');
    assert.equal(seenSessions.length, 2);
  } finally {
    bridge.stop();
    cleanupDir(dir);
  }
});

test('A2A-4: Gate 2 breaks ping-pong loops (>6 turns) & burst floods, logs alerts, and recovers via circuit-reset', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fsj-a2a-t4-'));
  let clock = 1_700_000_000_000;
  let llmCalls = 0;
  const alertPath = join(dir, 'alerts.jsonl');

  const bridge = new A2AHookBridge({
    serverUrl: 'http://127.0.0.1:1',
    agentId: 'win-main',
    token: 'tok-win',
    dbPath: join(dir, 'client.db'),
    storeDbPath: join(dir, 'bridge.db'),
    alertLogPath: alertPath,
    maxTurns: 6,
    maxDailyCalls: 30,
    burstWindowMs: 60_000,
    maxBurst: 4,
    nowMs: () => clock,
    llmInvoker: async ({ sessionId }) => {
      llmCalls++;
      return { text: `reply-${llmCalls}`, sessionId: sessionId || 'sess-pp', durationMs: 5, usage: { input_tokens: 10, output_tokens: 5 } };
    },
  });

  try {
    // 1. 每次间隔 20s 跑完 6 轮正常对话（不触发 60s 突发限制）
    for (let i = 1; i <= 6; i++) {
      clock += 20_000;
      const r = JSON.parse((await bridge.handleMessage({ msg_id: `pp-${i}`, task_id: `tpp-${i}`, from: 'mac-agent', payload: { conv_id: 'conv-pp', text: `第 ${i} 轮` } })).result);
      assert.equal(r.ok, true);
      assert.equal(r.turn, i);
    }
    assert.equal(llmCalls, 6);

    // 第 7 轮必须触发防乒乓硬熔断
    clock += 20_000;
    const r7 = JSON.parse((await bridge.handleMessage({ msg_id: 'pp-7', task_id: 'tpp-7', from: 'mac-agent', payload: { conv_id: 'conv-pp', text: '第 7 轮继续乒乓' } })).result);
    assert.equal(r7.ok, false);
    assert.equal(r7.circuit_broken, true);
    assert.equal(r7.code, 'CIRCUIT_BROKEN_PINGPONG');
    assert.equal(llmCalls, 6, '熔断后绝不能再调 LLM');

    // 验证告警日志已落盘
    assert.equal(existsSync(alertPath), true);
    assert.match(readFileSync(alertPath, 'utf8'), /GATE2_PINGPONG/);

    // 2. 人工 circuit-reset 后恢复可用
    const reset = bridge.store.resetCircuit({ convId: 'conv-pp' });
    assert.equal(reset.reset_count, 1);
    clock += 120_000;
    const rAfter = JSON.parse((await bridge.handleMessage({ msg_id: 'pp-8', task_id: 'tpp-8', from: 'mac-agent', payload: { conv_id: 'conv-pp', text: '人工重置后新轮' } })).result);
    assert.equal(rAfter.ok, true);
    assert.equal(rAfter.turn, 1);

    // 3. 突发连发测试：新会话 5 秒内连发 5 次 → 第 5 次必须触发 GATE2_BURST
    for (let j = 1; j <= 4; j++) {
      clock += 1000;
      const rb = JSON.parse((await bridge.handleMessage({ msg_id: `burst-${j}`, task_id: `tb-${j}`, from: 'mac-agent', payload: { conv_id: 'conv-burst', text: `突发 ${j}` } })).result);
      assert.equal(rb.ok, true);
    }
    clock += 1000;
    const rb5 = JSON.parse((await bridge.handleMessage({ msg_id: 'burst-5', task_id: 'tb-5', from: 'mac-agent', payload: { conv_id: 'conv-burst', text: '突发 5' } })).result);
    assert.equal(rb5.circuit_broken, true);
    assert.equal(rb5.code, 'CIRCUIT_BROKEN_RATE');
  } finally {
    bridge.stop();
    cleanupDir(dir);
  }
});

test('A2A-5: Gate 3 enforces daily hard LLM cap + tenant quota isolation while keeping 0-token fast-path open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fsj-a2a-t5-'));
  let llmCalls = 0;
  const alertPath = join(dir, 'alerts.jsonl');

  const bridge = new A2AHookBridge({
    serverUrl: 'http://127.0.0.1:1',
    agentId: 'win-main',
    token: 'tok-win',
    dbPath: join(dir, 'client.db'),
    storeDbPath: join(dir, 'bridge.db'),
    alertLogPath: alertPath,
    maxTurns: 10,
    maxDailyCalls: 3,
    tenantDailyLimits: { community_guest: 1 },
    llmInvoker: async () => {
      llmCalls++;
      return { text: 'ok', sessionId: 's-day', durationMs: 5, usage: { input_tokens: 20, output_tokens: 5 } };
    },
  });

  try {
    // 内部租户 3 次达顶，第 4 次必熔断
    for (let i = 1; i <= 3; i++) {
      const r = JSON.parse((await bridge.handleMessage({ msg_id: `d-${i}`, task_id: `td-${i}`, from: 'jingzong-01', payload: { conv_id: `c-d-${i}`, text: `任务 ${i}` } })).result);
      assert.equal(r.ok, true);
    }
    const r4 = JSON.parse((await bridge.handleMessage({ msg_id: 'd-4', task_id: 'td-4', from: 'jingzong-01', payload: { conv_id: 'c-d-4', text: '超额第 4 次' } })).result);
    assert.equal(r4.ok, false);
    assert.equal(r4.circuit_broken, true);
    assert.equal(r4.code, 'CIRCUIT_BROKEN_DAILY');
    assert.equal(llmCalls, 3);
    assert.match(readFileSync(alertPath, 'utf8'), /GATE3_DAILY_QUOTA/);

    // 熔断后 0-token 心跳仍然畅通
    const rPing = JSON.parse((await bridge.handleMessage({ msg_id: 'd-ping', task_id: 'td-ping', from: 'jingzong-01', payload: { type: 'ping' } })).result);
    assert.equal(rPing.pong, true);
    assert.equal(llmCalls, 3);

    // 预留的社区外部租户独立配额（上限 1 次）
    const rg1 = JSON.parse((await bridge.handleMessage({ msg_id: 'g-1', task_id: 'tg-1', from: 'user-agent-9', payload: { conv_id: 'cg-1', tenant_id: 'community_guest', text: '社区访客提问' } })).result);
    assert.equal(rg1.ok, true);
    const rg2 = JSON.parse((await bridge.handleMessage({ msg_id: 'g-2', task_id: 'tg-2', from: 'user-agent-9', payload: { conv_id: 'cg-2', tenant_id: 'community_guest', text: '社区访客超额提问' } })).result);
    assert.equal(rg2.circuit_broken, true);
    assert.equal(rg2.code, 'CIRCUIT_BROKEN_DAILY');
    assert.equal(llmCalls, 4);
  } finally {
    bridge.stop();
    cleanupDir(dir);
  }
});

test('A2A-6: Global fsj a2a CLI binary exposes send/status/bridge/circuit-reset', () => {
  const fsjBin = fileURLToPath(new URL('../bin/fsj.mjs', import.meta.url));
  const out = execFileSync(process.execPath, [fsjBin, 'a2a', 'help'], { encoding: 'utf8' });
  assert.match(out, /fsj a2a/);
  assert.match(out, /circuit-reset/);
  assert.match(out, /bridge start/);
  assert.match(out, /--warm-ttl/);
});

test('A2A-7: WarmClaudePool reuses warm worker on turn 2, tracks delta cost, supports --model hot-switch, and auto-sleeps on idle TTL', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const spawned = [];

  function fakeSpawn(bin, args) {
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.killed = false;
    proc.kill = () => { proc.killed = true; proc.emit('exit', 0); };

    const rec = { bin, args, turns: 0, cumCost: 0 };
    spawned.push(rec);

    const modelIdx = args.indexOf('--model');
    const modelName = modelIdx >= 0 ? args[modelIdx + 1] : 'default';
    const resumeIdx = args.indexOf('--resume');
    const sid = resumeIdx >= 0 ? args[resumeIdx + 1] : `sid-${spawned.length}`;

    let buf = '';
    proc.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        rec.turns += 1;
        rec.cumCost += rec.turns === 1 ? 0.03 : 0.005;
        proc.stdout.write(JSON.stringify({
          type: 'result',
          is_error: false,
          session_id: sid,
          result: `reply:${modelName}:t${rec.turns}:${req.message.content}`,
          total_cost_usd: Number(rec.cumCost.toFixed(6)),
          usage: { input_tokens: 100, output_tokens: 10 },
        }) + '\n');
      }
    });
    return proc;
  }

  const pool = new WarmClaudePool({
    claudeBin: 'fake-claude',
    defaultModel: 'claude-sonnet-5',
    warmTtlMs: 120,
    maxWorkers: 2,
    spawnFn: fakeSpawn,
  });

  try {
    // 第 1 轮冷启动
    const r1 = await pool.invoke({ convId: 'c-warm', prompt: 'hello-1' });
    assert.equal(r1.warmHit, false);
    assert.equal(r1.model, 'claude-sonnet-5');
    assert.equal(r1.costUsd, 0.03);
    assert.equal(spawned.length, 1);

    // 第 2 轮同会话秒级热命中：不新拉进程，成本按增量 0.005 计算
    const r2 = await pool.invoke({ convId: 'c-warm', prompt: 'hello-2' });
    assert.equal(r2.warmHit, true);
    assert.equal(r2.sessionId, 'sid-1');
    assert.equal(r2.costUsd, 0.005);
    assert.equal(spawned.length, 1, '热唤醒复用同一个常驻进程');

    // 第 3 轮按需热切大模型：优雅替换旧进程并自动 --resume 原 session_id
    const r3 = await pool.invoke({ convId: 'c-warm', prompt: 'heavy-3', model: 'claude-opus-5' });
    assert.equal(r3.warmHit, false);
    assert.equal(r3.model, 'claude-opus-5');
    assert.equal(r3.sessionId, 'sid-1');
    assert.equal(spawned.length, 2);
    assert.ok(spawned[1].args.includes('--resume'));
    assert.ok(spawned[1].args.includes('claude-opus-5'));

    // 等待超过空闲 TTL（120ms）→ 自动休眠退回 0 进程
    await new Promise((ok) => setTimeout(ok, 220));
    assert.equal(pool.getStats().length, 0, '空闲到期后应自动退出归零');
  } finally {
    pool.closeAll();
  }
});

test('A2A-8: send --wait timeout reports cloud state + exit 124 (never silent), and fsj a2a get fetches reply with cold/warm & cost info', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fsj-a2a-t8-'));
  const fsjBin = fileURLToPath(new URL('../bin/fsj.mjs', import.meta.url));
  const tasks = new Map();
  let seq = 0;

  const srv = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : {};
      if (req.method === 'POST' && url.pathname === '/a2a/message:send') {
        seq++;
        const tid = body.task_id;
        tasks.set(tid, { task_id: tid, state: 'running', generation: 1, lease_until: '2026-12-13T23:59:00Z', result: '', error: '' });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, message: { msg_id: body.msg_id, task_id: tid, seq, state: 'queued' } }));
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/a2a/tasks/')) {
        const tid = decodeURIComponent(url.pathname.slice('/a2a/tasks/'.length));
        const t = tasks.get(tid);
        if (!t) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'not_found' })); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ task: t }));
        return;
      }
      res.writeHead(404); res.end();
    });
  });

  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const port = srv.address().port;
  const cfgPath = join(dir, 'a2a.json');
  writeFileSync(cfgPath, JSON.stringify({ serverUrl: `http://127.0.0.1:${port}`, agents: { 'jingzong-01': 'tok-01', 'win-main': 'tok-win' } }));

  try {
    // 1. send --wait 1 在远端仍在 running 时不能 exit 0 假安静：必须退出 124 + 显示云端状态 + 给出 fsj a2a get 回查命令
    const rTimeout = await runCliAsync([
      fsjBin, 'a2a', 'send', 'mac-agent', '请检查系统',
      '--from', 'jingzong-01', '--task', 'a2a-slow1', '--conv', 'conv-slow1',
      '--wait', '1', '--config', cfgPath,
    ]);
    assert.equal(rTimeout.status, 124, `timeout 应返回 124，实际=${rTimeout.status} stdout=${rTimeout.stdout} stderr=${rTimeout.stderr}`);
    assert.match(rTimeout.stdout, /超时/);
    assert.match(rTimeout.stdout, /当前云端状态：running/);
    assert.match(rTimeout.stdout, /fsj a2a get a2a-slow1 --from jingzong-01/);
    assert.match(rTimeout.stdout, /--wait 180/);

    // 2. 模拟远端 1.1s 后完成，验证 fsj a2a get --wait 4 能续等并打印冷启/耗时/费用/正文与 180s 复用提示
    setTimeout(() => {
      tasks.set('a2a-slow1', {
        task_id: 'a2a-slow1',
        state: 'completed',
        generation: 1,
        result: JSON.stringify({
          ok: true,
          route: 'llm_wake',
          agent: 'mac-agent',
          conv_id: 'conv-slow1',
          warm_hit: false,
          model: 'claude-sonnet-5-5',
          turn: 1,
          max_turns: 6,
          duration_ms: 129600,
          cost_usd: 0.86,
          usage: { input_tokens: 109000, output_tokens: 420, cache_read_input_tokens: 249000 },
          reply: 'Mac 系统自检全部正常',
        }),
      });
    }, 1100);

    const rGetWait = await runCliAsync([
      fsjBin, 'a2a', 'get', 'a2a-slow1', '--from', 'jingzong-01', '--wait', '4', '--config', cfgPath,
    ]);
    assert.equal(rGetWait.status, 0, rGetWait.stderr);
    assert.match(rGetWait.stdout, /云端状态=completed/);
    assert.match(rGetWait.stdout, /冷启动/);
    assert.match(rGetWait.stdout, /129\.6s/);
    assert.match(rGetWait.stdout, /\$0\.8600/);
    assert.match(rGetWait.stdout, /Mac 系统自检全部正常/);
    assert.match(rGetWait.stdout, /--conv conv-slow1/);

    // 3. 事后直接 fsj a2a get（不带 --wait）秒取已完成回执
    const rGetNow = await runCliAsync([
      fsjBin, 'a2a', 'get', 'a2a-slow1', '--from', 'jingzong-01', '--config', cfgPath, '--json',
    ]);
    assert.equal(rGetNow.status, 0, rGetNow.stderr);
    const parsed = JSON.parse(rGetNow.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.terminal, true);
    assert.equal(parsed.parsed_result.reply, 'Mac 系统自检全部正常');
  } finally {
    srv.close();
    cleanupDir(dir);
  }
});

test('A2A-9: single A2AHookBridge hosts extraAgents (win-main + jingzong-01) and status recognizes hosted alias', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fsj-a2a-t9-'));
  const mb = await startMockMailbox();
  const receivedTargets = [];

  const bridge = new A2AHookBridge({
    serverUrl: mb.url,
    agentId: 'win-main',
    token: 'tok-win',
    dbPath: join(dir, 'win-main-client.db'),
    extraAgents: [
      { agentId: 'jingzong-01', token: 'tok-jgz', dbPath: join(dir, 'jingzong-01-client.db') },
    ],
    storeDbPath: join(dir, 'win-main-bridge.db'),
    alertLogPath: join(dir, 'alerts.jsonl'),
    llmInvoker: async ({ targetAgent, prompt }) => {
      receivedTargets.push(targetAgent);
      return { text: `answered-by-${targetAgent}`, sessionId: `sid-${targetAgent}`, durationMs: 12, costUsd: 0.01, usage: { input_tokens: 10, output_tokens: 5 } };
    },
  });

  bridge.start();
  await Promise.all([mb.waitStream('win-main'), mb.waitStream('jingzong-01')]);

  try {
    // 1. 0-token status 发给 jingzong-01 → 同进程接听并返回 listening_agents
    mb.push('jingzong-01', { msg_id: 'm-01-st', task_id: 't-01-st', from: 'mac-agent', to: 'jingzong-01', payload: { type: 'status' } });
    const tSt = await mb.waitTaskDone('t-01-st');
    const stObj = JSON.parse(tSt.result);
    assert.equal(stObj.ok, true);
    assert.equal(stObj.agent, 'jingzong-01');
    assert.deepEqual(stObj.listening_agents, ['win-main', 'jingzong-01']);

    // 2. 真实消息分别发给 win-main 和 jingzong-01 → 同一进程各自应答
    mb.push('win-main', { msg_id: 'm-wm', task_id: 't-wm', from: 'mac-agent', to: 'win-main', payload: { conv_id: 'c-wm', text: '给总机' } });
    mb.push('jingzong-01', { msg_id: 'm-01', task_id: 't-01', from: 'mac-agent', to: 'jingzong-01', payload: { conv_id: 'c-01', text: '给01' } });
    const rWm = JSON.parse((await mb.waitTaskDone('t-wm')).result);
    const r01 = JSON.parse((await mb.waitTaskDone('t-01')).result);
    assert.equal(rWm.agent, 'win-main');
    assert.equal(rWm.reply, 'answered-by-win-main');
    assert.equal(r01.agent, 'jingzong-01');
    assert.equal(r01.reply, 'answered-by-jingzong-01');
    assert.equal(receivedTargets.includes('win-main'), true);
    assert.equal(receivedTargets.includes('jingzong-01'), true);

    // 3. 验证 CLI status 对 hosted alias 的识别
    const rtDir = join(dir, 'rt');
    mkdirSync(rtDir, { recursive: true });
    writeFileSync(join(rtDir, 'win-main.pid'), String(process.pid));
    writeFileSync(join(rtDir, 'win-main.meta.json'), JSON.stringify({ hostAgent: 'win-main', extraAgents: ['jingzong-01'], listeningAgents: ['win-main', 'jingzong-01'] }));
    writeFileSync(join(rtDir, 'jingzong-01.alias.json'), JSON.stringify({
      agentId: 'jingzong-01',
      hostAgent: 'win-main',
      pidFile: join(rtDir, 'win-main.pid'),
      logFile: join(rtDir, 'win-main.log'),
      bridgeDb: join(dir, 'win-main-bridge.db'),
    }));
    const cfgPath = join(dir, 'a2a.json');
    writeFileSync(cfgPath, JSON.stringify({ serverUrl: mb.url, agents: { 'win-main': 'tok-win', 'jingzong-01': 'tok-jgz' } }));
    const fsjBin = fileURLToPath(new URL('../bin/fsj.mjs', import.meta.url));
    const stOut = await runCliAsync([fsjBin, 'a2a', 'status', '--agent', 'jingzong-01', '--config', cfgPath], {
      env: { ...process.env, FSJ_A2A_RUNTIME_DIR: rtDir },
    });
    assert.equal(stOut.status, 0, stOut.stderr);
    assert.match(stOut.stdout, /由 win-main 多身份桥同进程托管监听/);
  } finally {
    bridge.stop();
    await mb.close();
    cleanupDir(dir);
  }
});

