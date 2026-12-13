// src/svc/api-server.mjs — 本机极轻状态与控制 HTTP API（仅监听 127.0.0.1:8799，0 LLM token）
import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  FSJ_CLI_ROOT,
  getAllStatus,
  loadServicesConfig,
  readServiceLogs,
  restartService,
  startService,
  stopService,
} from './manager.mjs';
import { BridgeStore } from '../a2a/bridge-store.mjs';
import { readAgentMemOverview } from '../mem/overview.mjs';

const THEME_PATH = resolve(FSJ_CLI_ROOT, 'config/svc-ui-theme.json');

function readBody(req) {
  return new Promise((ok) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      try { ok(raw ? JSON.parse(raw) : {}); } catch { ok({}); }
    });
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}

function renderHtmlPage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<title>FSJ 守护 · FSJ 服务守护</title>
<style>
  :root {
    --fsj-glass-panel-bg: rgba(21, 25, 34, 0.86);
    --fsj-glass-header-bg: rgba(244, 239, 228, 0.03);
    --fsj-glass-log-bg: rgba(13, 16, 23, 0.88);
    --fsj-card-bg: rgba(244, 239, 228, 0.035);
    --fsj-card-warn-bg: rgba(217, 155, 67, 0.06);
    --fsj-card-err-bg: rgba(207, 91, 78, 0.08);
    --fsj-btn-bg: rgba(244, 239, 228, 0.05);
    --fsj-btn-hover-bg: rgba(244, 239, 228, 0.11);
    --fsj-border-panel: rgba(244, 239, 228, 0.13);
    --fsj-border-card: rgba(244, 239, 228, 0.08);
    --fsj-border-divider: rgba(244, 239, 228, 0.07);
    --fsj-border-warn: rgba(217, 155, 67, 0.28);
    --fsj-border-err: rgba(207, 91, 78, 0.32);
    --fsj-text-primary: #F4EFE4;
    --fsj-text-secondary: #A8A298;
    --fsj-text-muted: #706B63;
    --fsj-text-err-soft: #E38B81;
    --fsj-accent-gold: #C49776;
    --fsj-ok: #3FA88E;
    --fsj-ok-glow: rgba(63, 168, 142, 0.24);
    --fsj-warn: #D99B43;
    --fsj-warn-glow: rgba(217, 155, 67, 0.26);
    --fsj-err: #CF5B4E;
    --fsj-err-glow: rgba(207, 91, 78, 0.28);
    --fsj-font-sans: "Noto Sans SC", "Microsoft YaHei UI", system-ui, sans-serif;
    --fsj-font-serif: "Noto Serif SC", "Songti SC", serif;
    --fsj-font-mono: "JetBrains Mono", "Cascadia Mono", Consolas, monospace;
  }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 24px; background: #0f131b; color: var(--fsj-text-primary); font: 13px/1.45 var(--fsj-font-sans); }
  .panel { width: 388px; margin: 0 auto; background: var(--fsj-glass-panel-bg); backdrop-filter: blur(18px) saturate(135%); border: 1px solid var(--fsj-border-panel); border-radius: 14px; overflow: hidden; box-shadow: 0 18px 42px rgba(5,8,15,.52); }
  .head { display: flex; justify-content: space-between; align-items: center; padding: 11px 14px; background: var(--fsj-glass-header-bg); border-bottom: 1px solid var(--fsj-border-divider); }
  .brand { display: flex; align-items: center; gap: 8px; }
  .seal { width: 22px; height: 22px; border-radius: 6px; border: 1px solid rgba(196,151,118,.4); background: rgba(196,151,118,.1); color: var(--fsj-accent-gold); font: 600 12px/20px var(--fsj-font-serif); text-align: center; }
  .title { font-weight: 600; font-size: 13.5px; }
  .pill { font-size: 10.5px; font-weight: 600; padding: 2px 8px; border-radius: 999px; border: 1px solid rgba(63,168,142,.3); background: rgba(63,168,142,.13); color: var(--fsj-ok); }
  .pill.err { border-color: rgba(207,91,78,.4); background: rgba(207,91,78,.16); color: var(--fsj-text-err-soft); }
  .rows { padding: 12px 14px 4px; }
  .row { height: 60px; display: flex; align-items: center; gap: 10px; padding: 0 10px 0 12px; margin-bottom: 8px; border-radius: 10px; background: var(--fsj-card-bg); border: 1px solid var(--fsj-border-card); }
  .row.yellow { background: var(--fsj-card-warn-bg); border-color: var(--fsj-border-warn); }
  .row.red { background: var(--fsj-card-err-bg); border-color: var(--fsj-border-err); }
  .dot { width: 8px; height: 8px; border-radius: 999px; flex: none; }
  .dot.green { background: var(--fsj-ok); box-shadow: 0 0 0 4px var(--fsj-ok-glow); }
  .dot.yellow { background: var(--fsj-warn); box-shadow: 0 0 0 4px var(--fsj-warn-glow); animation: w 3.2s ease-in-out infinite; }
  .dot.red { background: var(--fsj-err); box-shadow: 0 0 0 4px var(--fsj-err-glow); animation: e 1.8s ease-in-out infinite; }
  @keyframes w { 0%,100% { box-shadow: 0 0 0 3px rgba(217,155,67,.16); } 50% { box-shadow: 0 0 0 6px rgba(217,155,67,.34); } }
  @keyframes e { 0%,100% { box-shadow: 0 0 0 3px rgba(207,91,78,.18); } 50% { box-shadow: 0 0 0 6px rgba(207,91,78,.42); } }
  .meta { flex: 1; min-width: 0; }
  .name-row { display: flex; align-items: center; gap: 6px; }
  .name { font-weight: 600; font-size: 13px; }
  .qbadge { font: 600 10px/1 var(--fsj-font-mono); padding: 2px 6px; border-radius: 8px; background: rgba(196,151,118,.12); border: 1px solid rgba(196,151,118,.35); color: var(--fsj-accent-gold); }
  .sub { font: 11px/1.3 var(--fsj-font-mono); color: var(--fsj-text-muted); margin-top: 2px; }
  .sub .err-txt { font-family: var(--fsj-font-sans); color: var(--fsj-text-err-soft); }
  .sub .warn-txt { font-family: var(--fsj-font-sans); color: var(--fsj-warn); }
  button { height: 26px; padding: 0 10px; border-radius: 6px; background: var(--fsj-btn-bg); color: var(--fsj-text-secondary); border: 1px solid var(--fsj-border-card); font: 11.5px var(--fsj-font-sans); cursor: pointer; }
  button:hover { background: var(--fsj-btn-hover-bg); color: var(--fsj-text-primary); }
  button.gold { background: rgba(196,151,118,.2); border-color: rgba(196,151,118,.62); color: var(--fsj-text-primary); }
  button.log-active { background: rgba(196,151,118,.2); border-color: rgba(196,151,118,.6); color: var(--fsj-accent-gold); }
  button.danger { background: rgba(207,91,78,.24); border-color: rgba(207,91,78,.5); color: var(--fsj-text-primary); }
  .foot { height: 41px; padding: 0 14px; border-top: 1px solid var(--fsj-border-divider); display: flex; justify-content: space-between; align-items: center; font-size: 11px; color: var(--fsj-text-muted); }
  .drawer { background: var(--fsj-glass-log-bg); border-top: 1px solid var(--fsj-border-divider); border-radius: 0 0 13px 13px; height: 235px; padding: 10px 14px; display: none; flex-direction: column; }
  .drawer-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; font-size: 11.5px; font-weight: 600; color: var(--fsj-accent-gold); }
  pre { flex: 1; margin: 0; font: 10.5px/1.6 var(--fsj-font-mono); color: var(--fsj-text-secondary); overflow: auto; white-space: pre; }
</style>
</head>
<body>
<div class="panel">
  <div class="head">
    <div class="brand"><div class="seal">守</div><div class="title">FSJ 守护</div><div class="pill" id="pill">• 4/4 在线</div></div>
  </div>
  <div class="rows" id="rows">加载中…</div>
  <div class="foot" id="foot"><span>▸ 点击服务「日志」展开最近 20 行</span><span id="ts" style="font-family:var(--fsj-font-mono)">--:-- 巡检</span></div>
  <div class="drawer" id="drawer">
    <div class="drawer-head"><span id="logTitle">· 最近 20 行日志</span><button onclick="closeLog()">收起</button></div>
    <pre id="logs"></pre>
  </div>
</div>
<script>
const NAMES = { 'a2a-bridge':'A2A 事件桥', 'dac-web':'社区网页', 'dac-api':'社区接口', 'chrome-cdp':'ChatGPT' };
let openLog = null;
async function refresh() {
  const r = await fetch('/api/status'); const d = await r.json();
  const pill = document.getElementById('pill');
  if (d.summary.down === 0 && d.summary.warning === 0) {
    pill.className = 'pill'; pill.textContent = '• ' + d.summary.healthy + '/' + d.summary.total + ' 在线';
  } else {
    pill.className = 'pill err';
    const p = [];
    if (d.summary.warning) p.push(d.summary.warning + ' 熔断');
    if (d.summary.down) p.push(d.summary.down + ' 离线');
    pill.textContent = '• ' + p.join(' · ');
  }
  document.getElementById('ts').textContent = (d.ts || '').slice(11,16) + ' 巡检';
  document.getElementById('rows').innerHTML = d.services.map(s => {
    const isWarn = s.light === 'yellow', isErr = s.light === 'red', isA2A = s.kind === 'a2a_bridge';
    const a2a = s.extra || s.a2a;
    const badge = isA2A && a2a ? '<span class="qbadge">' + a2a.llm_calls + '/' + a2a.max_daily_calls + '</span>' : '';
    const pre = s.port ? ':' + s.port : 'bridge';
    const stat = isErr ? '<span class="err-txt">已退出</span>' : (isA2A && isWarn ? '<span class="warn-txt">触发熔断</span>' : ('PID ' + (s.pid || '-')));
    const priBtn = (isA2A && isWarn)
      ? '<button class="gold" onclick="act(\'circuit-reset\',\'' + s.id + '\',this)">重置熔断</button>'
      : '<button class="' + (isErr ? 'danger' : '') + '" onclick="act(\'restart\',\'' + s.id + '\',this)">重启</button>';
    const togBtn = s.running
      ? '<button onclick="act(\'stop\',\'' + s.id + '\',this)" title="手动停止（守护不强拉）">停</button>'
      : '<button style="background:rgba(63,168,142,.14);border-color:rgba(63,168,142,.38);color:var(--fsj-ok)" onclick="act(\'start\',\'' + s.id + '\',this)">启</button>';
    return '<div class="row ' + s.light + '">' +
      '<div class="dot ' + s.light + '"></div>' +
      '<div class="meta"><div class="name-row"><span class="name">' + (NAMES[s.id] || s.label) + '</span>' + badge + '</div>' +
      '<div class="sub">' + pre + ' · ' + stat + '</div></div>' +
      priBtn + togBtn + '<button class="' + (openLog === s.id ? 'log-active' : '') + '" onclick="showLogs(\'' + s.id + '\')">日志</button></div>';
  }).join('');
}
async function act(action, id, btn) {
  if (btn) { btn.disabled = true; btn.textContent = action === 'circuit-reset' ? '重置中…' : '重启中…'; }
  await fetch('/api/action', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ action, id, all: action==='circuit-reset' }) });
  setTimeout(refresh, 1500);
}
async function showLogs(id) {
  if (openLog === id) { closeLog(); return; }
  openLog = id;
  const r = await fetch('/api/logs?name=' + encodeURIComponent(id) + '&lines=20');
  const d = await r.json();
  document.getElementById('logTitle').textContent = '▾ ' + (NAMES[id] || id) + ' · 最近 20 行日志';
  document.getElementById('logs').textContent = d.lines.length ? d.lines.join('\\n') : '（暂无日志）';
  document.getElementById('foot').style.display = 'none';
  document.getElementById('drawer').style.display = 'flex';
  refresh();
}
function closeLog() {
  openLog = null;
  document.getElementById('drawer').style.display = 'none';
  document.getElementById('foot').style.display = 'flex';
  refresh();
}
refresh(); setInterval(refresh, 3000);
</script>
</body>
</html>`;
}

export function startSvcApiServer({ configPath = null, port = null } = {}) {
  const cfg = loadServicesConfig(configPath);
  const listenPort = Number(port !== null && port !== undefined ? port : (cfg.apiPort ?? 8799));
  let cachedStatus = null;
  let cachedAt = 0;
  let inflightRefresh = null;
  const memOverviewCache = new Map(); // agentId -> { data, ts }

  function getMemAgentsList() {
    const curCfg = loadServicesConfig(configPath);
    const list = Array.isArray(curCfg.memAgents) ? curCfg.memAgents : [];
    return list.map((a) => {
      const avatarRel = a.avatar ? String(a.avatar) : `assets/avatars/${a.id}.png`;
      const avatarPath = resolve(FSJ_CLI_ROOT, avatarRel);
      const capabilities = Array.isArray(a.capabilities)
        ? a.capabilities.map((x) => String(x)).filter(Boolean)
        : [];
      return {
        id: String(a.id),
        label: String(a.label || a.id),
        role: String(a.role || ''),
        capabilities,
        boundary: String(a.boundary || ''),
        avatar_path: avatarPath,
        avatar_exists: existsSync(avatarPath),
        avatar_url: `/api/avatars/${encodeURIComponent(String(a.id))}.png`,
        db_path: resolve(a.dbPath),
        exists: existsSync(resolve(a.dbPath)),
      };
    });
  }

  function getMemOverviewCached(agentKey, { force = false } = {}) {
    const agents = getMemAgentsList();
    const target = agentKey ? agents.find((a) => a.id === agentKey) : agents[0];
    if (!target) {
      return { ok: false, error: `未配置记忆观测专员 "${agentKey || ''}"`, available: agents.map((a) => a.id) };
    }
    const cached = memOverviewCache.get(target.id);
    if (!force && cached && Date.now() - cached.ts < 5000) {
      return {
        ...cached.data,
        role: target.role,
        capabilities: target.capabilities,
        boundary: target.boundary,
        avatar_path: target.avatar_path,
        avatar_exists: target.avatar_exists,
        avatar_url: target.avatar_url,
      };
    }
    const raw = readAgentMemOverview({ id: target.id, label: target.label, dbPath: target.db_path });
    const data = {
      ...raw,
      role: target.role,
      capabilities: target.capabilities,
      boundary: target.boundary,
      avatar_path: target.avatar_path,
      avatar_exists: target.avatar_exists,
      avatar_url: target.avatar_url,
    };
    memOverviewCache.set(target.id, { data, ts: Date.now() });
    return data;
  }

  function triggerRefresh() {
    if (inflightRefresh) return inflightRefresh;
    inflightRefresh = getAllStatus({ configPath })
      .then((st) => {
        cachedStatus = st;
        cachedAt = Date.now();
        return st;
      })
      .finally(() => {
        inflightRefresh = null;
      });
    return inflightRefresh;
  }

  // 后台每 3 秒静默预热缓存，保证悬浮窗每次拉 /api/status 都在 1ms 内返回，绝不阻塞 UI
  const bgTimer = setInterval(() => {
    triggerRefresh().catch(() => {});
  }, 3000);
  bgTimer.unref();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${listenPort}`);
    try {
      if (req.method === 'GET' && url.pathname === '/api/health') {
        sendJson(res, 200, { ok: true, port: listenPort });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/theme') {
        const theme = existsSync(THEME_PATH) ? JSON.parse(readFileSync(THEME_PATH, 'utf8')) : {};
        sendJson(res, 200, theme);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/status') {
        const force = url.searchParams.get('fresh') === '1';
        if (force || !cachedStatus) {
          const st = await triggerRefresh();
          sendJson(res, 200, st);
          return;
        }
        // SWR 策略：立刻返回内存缓存（<1ms），若已过 2.5s 在后台静默刷新
        if (Date.now() - cachedAt > 2500) triggerRefresh().catch(() => {});
        sendJson(res, 200, cachedStatus);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/mem/agents') {
        sendJson(res, 200, { ok: true, agents: getMemAgentsList() });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/mem/overview') {
        const agentKey = url.searchParams.get('agent') || '';
        const force = url.searchParams.get('fresh') === '1';
        const data = getMemOverviewCached(agentKey, { force });
        sendJson(res, data.ok ? 200 : 404, data);
        return;
      }

      if (req.method === 'GET' && url.pathname.startsWith('/api/avatars/')) {
        const fname = url.pathname.slice('/api/avatars/'.length);
        if (!/^[a-zA-Z0-9_-]+\.png$/.test(fname)) {
          sendJson(res, 400, { ok: false, error: 'invalid avatar name' });
          return;
        }
        const fp = resolve(FSJ_CLI_ROOT, 'assets/avatars', fname);
        if (!existsSync(fp)) {
          sendJson(res, 404, { ok: false, error: 'avatar not found' });
          return;
        }
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-cache' });
        res.end(readFileSync(fp));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/logs') {
        const name = url.searchParams.get('name') || '';
        const lines = Number(url.searchParams.get('lines') || 20);
        const data = readServiceLogs(name, { configPath, lines });
        sendJson(res, 200, data);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/action') {
        const body = await readBody(req);
        const action = String(body.action || '');
        const id = String(body.id || '');
        cachedStatus = null;

        if (action === 'start') {
          sendJson(res, 200, await startService(id, { configPath }));
          return;
        }
        if (action === 'stop') {
          sendJson(res, 200, await stopService(id, { configPath, manual: true }));
          return;
        }
        if (action === 'restart') {
          sendJson(res, 200, await restartService(id, { configPath }));
          return;
        }
        if (action === 'circuit-reset') {
          const curCfg = loadServicesConfig(configPath);
          const a2aSvc = curCfg.services.find((s) => s.kind === 'a2a_bridge');
          if (!a2aSvc?.bridgeDb || !existsSync(a2aSvc.bridgeDb)) {
            sendJson(res, 200, { ok: true, reset_count: 0, note: '尚无 A2A 状态库' });
            return;
          }
          const st = new BridgeStore(a2aSvc.bridgeDb);
          const r = st.resetCircuit({ convId: body.conv_id || null, all: body.all !== false && !body.conv_id });
          st.close();
          sendJson(res, 200, { ok: true, ...r });
          return;
        }
        sendJson(res, 400, { ok: false, error: `未知动作: ${action}` });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/') {
        const theme = existsSync(THEME_PATH) ? JSON.parse(readFileSync(THEME_PATH, 'utf8')) : {};
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderHtmlPage(theme));
        return;
      }

      sendJson(res, 404, { error: 'not found' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
    }
  });

  server.on('close', () => clearInterval(bgTimer));

  return new Promise((ok, rej) => {
    server.once('error', rej);
    server.listen(listenPort, '127.0.0.1', () => {
      triggerRefresh().catch(() => {});
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : listenPort;
      ok({ server, port: actualPort, url: `http://127.0.0.1:${actualPort}` });
    });
  });
}
