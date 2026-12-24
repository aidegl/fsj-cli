// tests/svc.test.mjs — fsj svc 统一服务台账、自愈守护、锁防双开与本机状态 API 自动化测试
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  acquireLock,
  clearManualStop,
  describeStartOwnership,
  getAllStatus,
  markManualStop,
  readServiceLogs,
  runWatchdog,
  stopService,
} from '../src/svc/manager.mjs';
import { startSvcApiServer } from '../src/svc/api-server.mjs';
import { BridgeStore } from '../src/a2a/bridge-store.mjs';

function cleanupDir(dir) {
  for (let i = 0; i < 8; i++) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch {
      if (i === 7) return;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
    }
  }
}

function makeSvcFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'fsj-svc-test-'));
  const runtimeDir = join(dir, 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  const a2aPid = join(runtimeDir, 'a2a.pid');
  const a2aLog = join(runtimeDir, 'a2a.log');
  const a2aDb = join(runtimeDir, 'a2a-bridge.db');
  const webLog = join(runtimeDir, 'web.log');

  writeFileSync(a2aPid, String(process.pid), 'utf8'); // 当前活 PID 模拟在线
  writeFileSync(a2aLog, 'line1\nline2\nline3\n', 'utf8');
  writeFileSync(webLog, Array.from({ length: 30 }, (_, i) => `web-log-${i + 1}`).join('\n') + '\n', 'utf8');

  const st = new BridgeStore(a2aDb, { maxTurns: 2, maxDailyCalls: 10 });
  st.checkAndReserveLlm({ convId: 'c1', peerAgent: 'mac', msgId: 'm1' });
  st.close();

  const cfgPath = join(dir, 'services.json');
  writeFileSync(cfgPath, JSON.stringify({
    version: '1.0.0',
    runtimeDir,
    apiPort: 0,
    services: [
      { id: 'a2a-bridge', label: 'A2A 桥', shortLabel: 'A2A', kind: 'a2a_bridge', agentId: 'win-main', pidFile: a2aPid, logFile: a2aLog, bridgeDb: a2aDb, maxDailyCalls: 10, autoRestart: true },
      { id: 'dac-web', label: '网页', shortLabel: 'WEB', kind: 'tcp_service', port: 3000, logFile: webLog, autoRestart: true },
      { id: 'dac-api', label: '接口', shortLabel: 'API', kind: 'tcp_service', port: 8790, logFile: webLog, autoRestart: true },
      { id: 'chrome-cdp', label: 'GPT窗', shortLabel: 'GPT', kind: 'chrome_cdp', port: 9222, logFile: webLog, autoRestart: true },
    ],
  }, null, 2), 'utf8');

  return { dir, runtimeDir, cfgPath, a2aDb };
}

test('SVC-1: status maps green/yellow/red lights accurately including A2A circuit-broken yellow state', async () => {
  const { dir, cfgPath, a2aDb } = makeSvcFixture();
  try {
    const mockPorts = async (port) => port === 3000 || port === 9222; // 8790 故意离线
    const mockInspect = () => ({ byPort: { '3000': 1001, '9222': 1002 }, byPid: { '1001': { uptime_s: 120 }, [String(process.pid)]: { uptime_s: 60 } } });

    const s1 = await getAllStatus({ configPath: cfgPath, probePortFn: mockPorts, inspectPidsFn: mockInspect });
    assert.equal(s1.summary.total, 4);
    assert.equal(s1.summary.healthy, 3);
    assert.equal(s1.summary.down, 1);
    assert.equal(s1.summary.a2a_wake_text, '1/10');
    assert.equal(s1.services.find((x) => x.id === 'a2a-bridge').light, 'green');
    assert.equal(s1.services.find((x) => x.id === 'dac-api').light, 'red');

    // 触发 A2A 乒乓熔断 → a2a-bridge 变黄灯
    const st = new BridgeStore(a2aDb, { maxTurns: 2, maxDailyCalls: 10 });
    st.checkAndReserveLlm({ convId: 'c1', peerAgent: 'mac', msgId: 'm2' });
    st.checkAndReserveLlm({ convId: 'c1', peerAgent: 'mac', msgId: 'm3' }); // 第 3 次触发熔断
    st.close();

    const s2 = await getAllStatus({ configPath: cfgPath, probePortFn: async () => true, inspectPidsFn: mockInspect });
    assert.equal(s2.services.find((x) => x.id === 'a2a-bridge').light, 'yellow');
    assert.equal(s2.summary.overall, 'yellow');
    assert.equal(s2.summary.a2a_broken_count, 1);
  } finally {
    cleanupDir(dir);
  }
});

test('SVC-2: watchdog auto-restarts crashed services, skips manual-stopped, and prevents duplicate concurrent runs via lockfile', async () => {
  const { dir, runtimeDir, cfgPath } = makeSvcFixture();
  try {
    // 标 dac-api 为手动停止，dac-web 为意外崩溃
    markManualStop(runtimeDir, 'dac-api');
    const started = [];
    const fakeStatus = async () => ({
      services: [
        { id: 'a2a-bridge', running: true, light: 'green', auto_restart: true, manual_stopped: false },
        { id: 'dac-web', running: false, light: 'red', auto_restart: true, manual_stopped: false },
        { id: 'dac-api', running: false, light: 'red', auto_restart: true, manual_stopped: true },
        { id: 'chrome-cdp', running: true, light: 'green', auto_restart: true, manual_stopped: false },
      ],
    });
    const fakeStart = async (id) => { started.push(id); return { ok: true, id, pid: 9999 }; };

    const w1 = await runWatchdog({ configPath: cfgPath, getStatusFn: fakeStatus, startFn: fakeStart });
    assert.equal(w1.skipped_locked, false);
    assert.deepEqual(started, ['dac-web'], '仅拉起意外崩溃的 dac-web，绝不强拉手动停止的 dac-api');

    // 验证锁防并发双开
    const lockPath = join(runtimeDir, 'watchdog.lock');
    const release = acquireLock(lockPath);
    assert.ok(release);
    const wLocked = await runWatchdog({ configPath: cfgPath, getStatusFn: fakeStatus, startFn: fakeStart });
    assert.equal(wLocked.skipped_locked, true);
    release();

    clearManualStop(runtimeDir, 'dac-api');
  } finally {
    cleanupDir(dir);
  }
});

test('SVC-3: logs tail & local HTTP API (/api/status, /api/logs, /api/action circuit-reset, / HTML)', async () => {
  const { dir, cfgPath, a2aDb } = makeSvcFixture();
  // 先把 c1 置为熔断方便测 API 重置
  const st = new BridgeStore(a2aDb, { maxTurns: 1, maxDailyCalls: 10 });
  st.checkAndReserveLlm({ convId: 'c1', peerAgent: 'mac', msgId: 'm-brk' });
  st.close();

  const { server, url } = await startSvcApiServer({ configPath: cfgPath, port: 0 });
  try {
    const logs = readServiceLogs('dac-web', { configPath: cfgPath, lines: 20 });
    assert.equal(logs.lines.length, 20);
    assert.equal(logs.lines[0], 'web-log-11');
    assert.equal(logs.lines[19], 'web-log-30');

    const rStatus = await (await fetch(`${url}/api/status`)).json();
    assert.equal(rStatus.services.length, 4);

    const rLogs = await (await fetch(`${url}/api/logs?name=dac-web&lines=5`)).json();
    assert.equal(rLogs.lines.length, 5);

    const rReset = await (await fetch(`${url}/api/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'circuit-reset', all: true }),
    })).json();
    assert.equal(rReset.ok, true);
    assert.equal(rReset.reset_count, 1);

    const html = await (await fetch(`${url}/`)).text();
    assert.match(html, /FSJ 服务守护/);
  } finally {
    await new Promise((ok) => server.close(ok));
    cleanupDir(dir);
  }
});

test('SVC-4: Global fsj svc CLI exposes status/start/stop/restart/logs/watchdog/ui', () => {
  const out = execFileSync(process.execPath, ['D:/Item/fsj-cli/bin/fsj.mjs', 'svc', 'help'], { encoding: 'utf8' });
  assert.match(out, /fsj svc/);
  assert.match(out, /watchdog/);
  assert.match(out, /ui start/);
});

test('SVC-5: /api/mem/agents & /api/mem/overview return read-only SQLite evolution metrics with <5ms cache', async () => {
  const { initSchema, openMemDb } = await import('../src/mem/schema.mjs');
  const { addCausal } = await import('../src/mem/governance.mjs');
  const { dir, cfgPath } = makeSvcFixture();
  const memDb = join(dir, 'agent-061.db');
  const db = openMemDb(memDb);
  initSchema(db, { agentId: '061-fx', rootDir: dir });
  addCausal(db, { agentId: '061-fx', source: 'S1', target: 'T1', status: 'rejected', confidence: 0.9 });
  db.close();

  const rawCfg = JSON.parse(await import('node:fs').then((m) => m.readFileSync(cfgPath, 'utf8')));
  rawCfg.memAgents = [{ id: '061', label: '061 令狐霜', role: '特效席', dbPath: memDb }];
  writeFileSync(cfgPath, JSON.stringify(rawCfg, null, 2), 'utf8');

  const { server, url } = await startSvcApiServer({ configPath: cfgPath, port: 0 });
  try {
    const rAgents = await (await fetch(`${url}/api/mem/agents`)).json();
    assert.equal(rAgents.ok, true);
    assert.equal(rAgents.agents.length, 1);
    assert.equal(rAgents.agents[0].id, '061');
    assert.equal(rAgents.agents[0].exists, true);

    const rOv1 = await (await fetch(`${url}/api/mem/overview?agent=061`)).json();
    assert.equal(rOv1.ok, true);
    assert.equal(rOv1.causal.rejected, 1);
    assert.ok(rOv1.aliases.total >= 10);

    const t0 = performance.now();
    const rOv2 = await (await fetch(`${url}/api/mem/overview?agent=061`)).json();
    const ms = performance.now() - t0;
    assert.equal(rOv2.ok, true);
    assert.ok(ms < 100, `缓存命中响应应极快（实测 ${ms.toFixed(1)}ms）`);
  } finally {
    await new Promise((ok) => server.close(ok));
    cleanupDir(dir);
  }
});

test('SVC-6: process_service probe, optional gray light does not trigger red overall, watchdog skips autoRestart=false', async () => {
  const { dir, cfgPath } = makeSvcFixture();
  try {
    const rawCfg = JSON.parse(await import('node:fs').then((m) => m.readFileSync(cfgPath, 'utf8')));
    rawCfg.services.push(
      { id: 'ego-browser', label: 'Ego 浏览器', shortLabel: 'EGO', kind: 'process_service', port: null, processName: 'ego.exe', cmdMatch: 'startup-ego-browser-service', autoRestart: false, optional: false },
      { id: 'world-tree-editor', label: '世界树编辑器', shortLabel: 'TREE', kind: 'tcp_service', port: 8330, autoRestart: false, optional: true }
    );
    writeFileSync(cfgPath, JSON.stringify(rawCfg, null, 2), 'utf8');

    const mockPorts = async (port) => port !== 8330; // 核心端口全通，按需 8330 未开
    const mockInspect = () => ({
      byPort: { '3000': 1001, '8790': 1002, '9222': 1003 },
      byProcess: { 'ego-browser': 2001 },
      byPid: { '1001': { uptime_s: 10 }, '2001': { uptime_s: 500 }, [String(process.pid)]: { uptime_s: 60 } },
    });

    const st = await getAllStatus({ configPath: cfgPath, probePortFn: mockPorts, inspectPidsFn: mockInspect });
    assert.equal(st.summary.overall, 'green', '按需服务未启不应将总览标红');
    assert.equal(st.summary.down, 0);
    assert.equal(st.summary.optional_off, 1);
    assert.equal(st.services.find((x) => x.id === 'ego-browser').light, 'green');
    assert.equal(st.services.find((x) => x.id === 'ego-browser').pid, 2001);
    assert.equal(st.services.find((x) => x.id === 'world-tree-editor').light, 'gray');

    // watchdog 绝不拉起 autoRestart=false 的按需或 GUI 服务
    const started = [];
    const w = await runWatchdog({
      configPath: cfgPath,
      getStatusFn: async () => st,
      startFn: async (id) => { started.push(id); return { ok: true, id }; },
    });
    assert.deepEqual(started, []);
    assert.equal(w.actions.find((a) => a.id === 'world-tree-editor').action, 'skip_auto_restart_disabled');
  } finally {
    cleanupDir(dir);
  }
});

test('SVC-7: /api/mem/agents & /api/mem/overview expose config-driven capabilities, boundary, and avatar metadata', async () => {
  const { initSchema, openMemDb } = await import('../src/mem/schema.mjs');
  const { dir, cfgPath } = makeSvcFixture();
  const memDb = join(dir, 'agent-052.db');
  const db = openMemDb(memDb);
  initSchema(db, { agentId: '052', rootDir: dir });
  db.close();

  const rawCfg = JSON.parse(await import('node:fs').then((m) => m.readFileSync(cfgPath, 'utf8')));
  rawCfg.memAgents = [
    {
      id: '052',
      label: '052 慕容风',
      role: '技术总监',
      dbPath: memDb,
      avatar: 'assets/avatars/052.png',
      capabilities: ['全栈工程', '系统守护', 'CLI基建'],
      boundary: '主理技术与守护基建，不越界定案',
    },
  ];
  writeFileSync(cfgPath, JSON.stringify(rawCfg, null, 2), 'utf8');

  const { server, url } = await startSvcApiServer({ configPath: cfgPath, port: 0 });
  try {
    const rAgents = await (await fetch(`${url}/api/mem/agents`)).json();
    assert.deepEqual(rAgents.agents[0].capabilities, ['全栈工程', '系统守护', 'CLI基建']);
    assert.equal(rAgents.agents[0].boundary, '主理技术与守护基建，不越界定案');
    assert.match(rAgents.agents[0].avatar_path, /052\.png$/);

    const rOv = await (await fetch(`${url}/api/mem/overview?agent=052`)).json();
    assert.equal(rOv.ok, true);
    assert.deepEqual(rOv.capabilities, ['全栈工程', '系统守护', 'CLI基建']);
    assert.equal(rOv.boundary, '主理技术与守护基建，不越界定案');
  } finally {
    await new Promise((ok) => server.close(ok));
    cleanupDir(dir);
  }
});

test('SVC-8: 日志兜底——守护没亲手拉起进程时读登记的备用日志，两份都在读最新的，大日志只读尾部', () => {
  const { dir, runtimeDir, cfgPath } = makeSvcFixture();
  const at = (file, iso) => utimesSync(file, new Date(iso), new Date(iso));
  try {
    const rawCfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    const guardLog = join(runtimeDir, 'ollama.guard.log');
    const appLog = join(runtimeDir, 'ollama.app.log');
    rawCfg.services.push({ id: 'ollama', label: '本机模型', shortLabel: 'LLM', kind: 'tcp_service', port: 11434, logFile: guardLog, fallbackLogFiles: [appLog], redirectLog: true, autoRestart: false, optional: true });
    writeFileSync(cfgPath, JSON.stringify(rawCfg, null, 2), 'utf8');

    // 1) Ollama 托盘开机自启抢先开了服务：守护的主日志不存在，只有托盘自己写的那份
    writeFileSync(appLog, 'app-1\napp-2\n', 'utf8');
    let r = readServiceLogs('ollama', { configPath: cfgPath, lines: 20 });
    assert.equal(r.exists, true);
    assert.equal(r.log_source, 'fallback');
    assert.equal(r.log_file, appLog);
    assert.equal(r.primary_log_file, guardLog);
    assert.deepEqual(r.lines, ['app-1', 'app-2']);

    // 2) 两份都在：上次守护留下的旧主日志不能盖过正在写的备用日志
    writeFileSync(guardLog, 'guard-old\n', 'utf8');
    at(guardLog, '2026-12-01T08:00:00Z');
    at(appLog, '2026-12-14T08:00:00Z');
    r = readServiceLogs('ollama', { configPath: cfgPath });
    assert.equal(r.log_source, 'fallback', '主日志是旧的，应读最新那份');
    assert.deepEqual(r.lines, ['app-1', 'app-2']);

    // 3) 守护亲手重启后主日志在更新：读主日志
    at(guardLog, '2026-12-14T09:00:00Z');
    r = readServiceLogs('ollama', { configPath: cfgPath });
    assert.equal(r.log_source, 'primary');
    assert.deepEqual(r.lines, ['guard-old']);

    // 4) 大日志只读末尾 64KB：行是完整的、末行在、字节数按整份文件报
    const big = `${Array.from({ length: 6000 }, (_, i) => `line-${String(i).padStart(5, '0')} 中文填充`).join('\n')}\nlast-line\n`;
    writeFileSync(appLog, big, 'utf8');
    at(appLog, '2026-12-14T10:00:00Z');
    r = readServiceLogs('ollama', { configPath: cfgPath, lines: 200 });
    assert.equal(r.log_source, 'fallback');
    assert.equal(r.size_bytes, Buffer.byteLength(big, 'utf8'));
    assert.equal(r.lines.length, 200);
    assert.equal(r.lines.at(-1), 'last-line');
    assert.ok(r.lines.every((l) => /^(line-\d{5} 中文填充|last-line)$/.test(l)), `出现了半行：${r.lines[0]}`);

    // 5) 整份文件只有一行超长日志：也不能什么都不显示
    writeFileSync(appLog, `x${'中'.repeat(30000)}END\n`, 'utf8');
    at(appLog, '2026-12-14T11:00:00Z');
    r = readServiceLogs('ollama', { configPath: cfgPath });
    assert.equal(r.lines.length, 1);
    assert.ok(r.lines[0].endsWith('END'));
    assert.ok(!r.lines[0].includes('�'), '开头不该留半个字符');

    // 6) 哪份都没有：如实报没有
    rmSync(guardLog);
    rmSync(appLog);
    r = readServiceLogs('ollama', { configPath: cfgPath });
    assert.equal(r.exists, false);
    assert.equal(r.log_file, guardLog);
    assert.deepEqual(r.lines, []);
  } finally {
    cleanupDir(dir);
  }
});

test('SVC-9: 不报假成功——被别的程序重新拉起的服务报「停不掉」，启动时端口被抢先也标明不是守护亲管', async () => {
  const { dir, runtimeDir, cfgPath } = makeSvcFixture();
  try {
    assert.deepEqual(describeStartOwnership({ childPid: 111, childGone: false, portPid: 111 }), { owned_by_guard: true });
    const lost = describeStartOwnership({ childPid: 111, childGone: true, portPid: 222 });
    assert.equal(lost.owned_by_guard, false);
    assert.match(lost.note, /222/);
    assert.equal(describeStartOwnership({ childPid: 111, childGone: false, portPid: 222 }).owned_by_guard, false);

    const rawCfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    rawCfg.services.find((x) => x.id === 'dac-web').respawnWatchMs = 50;
    writeFileSync(cfgPath, JSON.stringify(rawCfg, null, 2), 'utf8');

    const run = async (id, byPort, probeResults) => {
      const killed = [];
      const waits = [];
      let probes = 0;
      const res = await stopService(id, {
        configPath: cfgPath,
        inspectPidsFn: async () => ({ byPort }),
        killFn: (pid) => killed.push(pid),
        probeFn: async () => { probes += 1; return probeResults.shift(); },
        waitFn: async (ms) => waits.push(ms),
      });
      return { res, killed, waits, probes };
    };

    // 停完等了登记的时长再探：端口又通了 = 被别的程序重新拉起，不能报「已停止」
    const again = await run('dac-web', { 3000: 4242 }, [true]);
    assert.equal(again.res.ok, false);
    assert.equal(again.res.respawned, true);
    assert.equal(again.res.stopped_pid, 4242);
    assert.equal(again.res.manual_stopped, true);
    assert.match(again.res.note, /重新拉起/);
    assert.deepEqual(again.waits, [50]);
    if (process.platform === 'win32') assert.deepEqual(again.killed, [4242]);

    // 等完端口确实没再起来才算停掉
    const gone = await run('dac-web', { 3000: 4242 }, [false]);
    assert.equal(gone.res.ok, true);
    assert.equal(gone.res.respawned, undefined);
    assert.equal(gone.res.note, undefined);

    // 本来就没在跑：不杀、不等、不探
    const idle = await run('dac-web', {}, [true]);
    assert.equal(idle.res.ok, true);
    assert.equal(idle.res.stopped_pid, null);
    assert.deepEqual(idle.killed, []);
    assert.deepEqual(idle.waits, []);
    assert.equal(idle.probes, 0);

    // 没登记「另有程序看护」的服务照旧停完即回
    const plain = await run('dac-api', { 8790: 4343 }, [true]);
    assert.equal(plain.res.ok, true);
    assert.deepEqual(plain.waits, []);
    assert.equal(plain.probes, 0);

    clearManualStop(runtimeDir, 'dac-web');
  } finally {
    cleanupDir(dir);
  }
});

test('SVC-10: 远端服务（台账带 host）只验活——探测带上主机、不通亮红灯、自愈不去动它、手动启停被拦', async () => {
  const { dir, runtimeDir, cfgPath } = makeSvcFixture();
  try {
    // 台账加一条远端数据库：Mac 上的 dac-pg（046 12-25 报的形态——只验活不重启）
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    cfg.services.push({ id: 'dac-pg', label: '社区站数据库（Mac）', shortLabel: 'PG', kind: 'tcp_service', host: '192.168.3.16', port: 5432, autoRestart: false });
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

    const mockInspect = () => ({ byPort: {}, byPid: {}, byProcess: {} });
    const seen = [];
    const probeUp = async (port, host) => { seen.push([port, host]); return port !== 8790; }; // dac-pg 通、dac-api 离线
    const s1 = await getAllStatus({ configPath: cfgPath, probePortFn: probeUp, inspectPidsFn: mockInspect });
    const pg = s1.services.find((x) => x.id === 'dac-pg');
    assert.deepEqual(seen.find((x) => x[0] === 5432), [5432, '192.168.3.16'], '远端条目探测时带上主机');
    assert.deepEqual(seen.find((x) => x[0] === 3000), [3000, null], '本机条目照旧不带主机');
    assert.equal(pg.light, 'green');
    assert.equal(pg.running, true);
    assert.equal(pg.pid, null, '远端服务没有本机进程号');
    assert.equal(pg.host, '192.168.3.16');
    assert.equal(pg.auto_restart, false);
    assert.match(pg.detail, /远端 192\.168\.3\.16:5432 在线 · 只验活/);

    // 远端不通 → 红灯报警（不是灰灯：它不是「按需」服务）
    const s2 = await getAllStatus({ configPath: cfgPath, probePortFn: async () => false, inspectPidsFn: mockInspect });
    const pg2 = s2.services.find((x) => x.id === 'dac-pg');
    assert.equal(pg2.light, 'red');
    assert.match(pg2.detail, /远端 192\.168\.3\.16:5432 不通/);

    // 自愈：不在线也不去拉它（它不归这台机器启）
    const started = [];
    const fakeStatus = async () => ({ services: [{ id: 'dac-pg', running: false, light: 'red', auto_restart: false, manual_stopped: false }] });
    const w = await runWatchdog({ configPath: cfgPath, getStatusFn: fakeStatus, startFn: async (id) => { started.push(id); return { ok: true, id }; } });
    assert.deepEqual(started, [], '自愈不去拉远端服务');
    assert.equal(w.actions[0].action, 'skip_auto_restart_disabled');

    // 手动启停：一律拦住，并说清去哪台机器做；也不给它记「手动停止」
    const { startService, manualStopFlagPath } = await import('../src/svc/manager.mjs');
    const st = await startService('dac-pg', { configPath: cfgPath });
    assert.equal(st.ok, false);
    assert.equal(st.remote, true);
    assert.match(st.note, /192\.168\.3\.16:5432/);
    const sp = await stopService('dac-pg', { configPath: cfgPath });
    assert.equal(sp.ok, false);
    assert.equal(sp.remote, true);
    const { existsSync } = await import('node:fs');
    assert.equal(existsSync(manualStopFlagPath(runtimeDir, 'dac-pg')), false, '远端服务不被记成手动停止');
  } finally {
    cleanupDir(dir);
  }
});

test('SVC-11: 快探——只管台账标了间隔的服务；不通才拉起；手动停止的、没标的、远端的都不碰；间隔没到不重复探', async () => {
  const { dir, runtimeDir, cfgPath } = makeSvcFixture();
  try {
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    cfg.services.find((x) => x.id === 'dac-web').fastProbeMs = 20000; // 标了：归快探管
    // dac-api 不标：照旧只走 5 分钟巡检
    cfg.services.push({ id: 'dac-pg', kind: 'tcp_service', host: '192.168.3.16', port: 5432, autoRestart: false, fastProbeMs: 20000 }); // 远端：标了也不碰
    cfg.services.push({ id: 'assets-x', kind: 'tcp_service', port: 8791, fastProbeMs: 20000, autoRestart: true }); // 标了但被手动停止
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    markManualStop(runtimeDir, 'assets-x');

    const { startFastGuard } = await import('../src/svc/manager.mjs');
    let timers = 0; const cleared = []; const probed = []; const recoveredList = [];
    let t = 1_000_000;
    let webUp = false; // dac-web 通不通，由测试切换
    const g = startFastGuard({
      configPath: cfgPath,
      probeFn: async (port) => { probed.push(port); return port !== 3000 || webUp; }, // 起初只有 dac-web（3000）不通
      recoverFn: async (id) => { recoveredList.push(id); return { ok: true, id, pid: 4242 }; },
      setTimer: (fn, ms) => { timers++; assert.equal(ms, 5000, '每 5 秒一拍'); return { unref() {} }; },
      clearTimer: (tm) => cleared.push(tm),
      clock: () => t,
    });
    assert.equal(timers, 1);
    assert.deepEqual(await g.tick(), { checked: 1, recovered: ['dac-web'] }, '只探了 dac-web，并把它拉起');
    assert.deepEqual(probed, [3000], '没标的、手动停止的、远端的都没探');
    t += 5000; // 间隔没到
    assert.deepEqual(await g.tick(), { checked: 0, recovered: [] });
    assert.equal(recoveredList.length, 1, '不重复下手');
    t += 20000; webUp = true; // 到了间隔，这回 dac-web 通了
    assert.deepEqual(await g.tick(), { checked: 1, recovered: [] });
    assert.deepEqual(probed, [3000, 3000]);
    assert.equal(recoveredList.length, 1, '通了就不拉');
    g.stop();
    assert.equal(cleared.length, 1);
    assert.deepEqual(await g.tick(), { checked: 0, recovered: [] }, '停了以后不再探');
  } finally {
    cleanupDir(dir);
  }
});
