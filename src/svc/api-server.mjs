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

function renderHtmlPage(theme) {
  const c = theme.colors || {};
  const hex6 = (argb, fb) => {
    if (!argb || typeof argb !== 'string') return fb;
    const s = argb.replace('#', '');
    return '#' + (s.length === 8 ? s.slice(2) : s);
  };
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<title>FSJ 服务守护 · 红绿灯面板</title>
<style>
  :root {
    --bg: ${hex6(c.panelBg, '#1d160f')};
    --row: ${hex6(c.rowBg, '#2a2118')};
    --log: ${hex6(c.logBg, '#14100b')};
    --fg: ${hex6(c.textPrimary, '#fbf1db')};
    --sub: ${hex6(c.textSecondary, '#b7a88d')};
    --gold: ${hex6(c.accentGold, '#e3bc6d')};
    --green: ${hex6(c.lightGreen, '#52c47f')};
    --yellow: ${hex6(c.lightYellow, '#e3bc6d')};
    --red: ${hex6(c.lightRed, '#e05a47')};
  }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 18px; background: #14100b; color: var(--fg); font: 13px/1.5 "Microsoft YaHei UI", sans-serif; }
  .panel { max-width: 460px; margin: 0 auto; background: var(--bg); border: 1px solid rgba(183,168,141,.35); border-radius: 12px; padding: 14px; }
  .head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; }
  .title { font-weight: 700; font-size: 15px; color: var(--gold); }
  .badge { font-family: Consolas, monospace; font-size: 12px; background: var(--row); padding: 3px 8px; border-radius: 999px; color: var(--fg); }
  .row { display: flex; align-items: center; gap: 10px; background: var(--row); border-radius: 8px; padding: 9px 10px; margin-bottom: 8px; }
  .dot { width: 10px; height: 10px; border-radius: 50%; flex: none; }
  .dot.green { background: var(--green); }
  .dot.yellow { background: var(--yellow); }
  .dot.red { background: var(--red); }
  .meta { flex: 1; min-width: 0; }
  .name { font-weight: 600; font-size: 13px; }
  .sub { font-size: 11px; color: var(--sub); font-family: Consolas, monospace; }
  button { background: #34291e; color: var(--fg); border: 1px solid rgba(183,168,141,.28); border-radius: 6px; padding: 4px 8px; font-size: 11px; cursor: pointer; }
  button:hover { background: #473828; }
  button.danger { background: #5b2d20; }
  pre { margin: 10px 0 0; padding: 10px; background: var(--log); border-radius: 8px; font: 11px/1.45 Consolas, monospace; color: var(--sub); max-height: 220px; overflow: auto; white-space: pre-wrap; word-break: break-all; }
</style>
</head>
<body>
<div class="panel">
  <div class="head">
    <div class="title">FSJ 服务守护 · 0 Token</div>
    <div class="badge" id="quota">A2A --/--</div>
  </div>
  <div id="rows">加载中…</div>
  <div style="display:flex;justify-content:space-between;align-items:center;margin-top:8px;">
    <span class="sub" id="ts">每 3 秒自动刷新</span>
    <button onclick="act('circuit-reset','a2a-bridge')">重置 A2A 熔断</button>
  </div>
  <pre id="logs" style="display:none"></pre>
</div>
<script>
const fmtUp = s => s == null ? '-' : s >= 3600 ? Math.floor(s/3600)+'h'+Math.floor((s%3600)/60)+'m' : s >= 60 ? Math.floor(s/60)+'m' : s+'s';
async function refresh() {
  const r = await fetch('/api/status'); const d = await r.json();
  document.getElementById('quota').textContent = 'A2A ' + d.summary.a2a_wake_text + (d.summary.a2a_broken_count ? ' · 熔断'+d.summary.a2a_broken_count : '');
  document.getElementById('ts').textContent = '更新 ' + d.ts.slice(11,19) + ' · 0 Token';
  document.getElementById('rows').innerHTML = d.services.map(s =>
    '<div class="row">' +
      '<div class="dot ' + s.light + '"></div>' +
      '<div class="meta"><div class="name">' + s.label + '</div>' +
      '<div class="sub">' + (s.port ? ':'+s.port+' · ' : '') + 'PID ' + (s.pid || '-') + ' · ' + fmtUp(s.uptime_s) + ' · ' + s.detail + '</div></div>' +
      '<button onclick="act(\'restart\',\'' + s.id + '\')">重启</button>' +
      (s.running ? '<button class="danger" onclick="act(\'stop\',\'' + s.id + '\')">停</button>' : '<button onclick="act(\'start\',\'' + s.id + '\')">启</button>') +
      '<button onclick="showLogs(\'' + s.id + '\')">日志</button>' +
    '</div>'
  ).join('');
}
async function act(action, id) {
  await fetch('/api/action', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ action, id, all: action==='circuit-reset' }) });
  setTimeout(refresh, 400);
}
async function showLogs(id) {
  const r = await fetch('/api/logs?name=' + encodeURIComponent(id) + '&lines=20');
  const d = await r.json();
  const el = document.getElementById('logs');
  el.style.display = 'block';
  el.textContent = '[' + id + ' 最近 20 行]\n' + (d.lines.length ? d.lines.join('\n') : '(暂无日志)');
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
        if (!force && cachedStatus && Date.now() - cachedAt < 1500) {
          sendJson(res, 200, cachedStatus);
          return;
        }
        cachedStatus = await getAllStatus({ configPath });
        cachedAt = Date.now();
        sendJson(res, 200, cachedStatus);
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

  return new Promise((ok, rej) => {
    server.once('error', rej);
    server.listen(listenPort, '127.0.0.1', () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : listenPort;
      ok({ server, port: actualPort, url: `http://127.0.0.1:${actualPort}` });
    });
  });
}
