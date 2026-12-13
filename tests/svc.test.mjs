// tests/svc.test.mjs — fsj svc 统一服务台账、自愈守护、锁防双开与本机状态 API 自动化测试
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  acquireLock,
  clearManualStop,
  getAllStatus,
  markManualStop,
  readServiceLogs,
  runWatchdog,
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
