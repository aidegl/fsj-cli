// FSJ 派工台账看板快照（每小时一轮，052 12-30 建，01 派单/东城拍板）：
// ①读派工台账六档计数＋候验收前 3 条 ②填 HTML 看板（上限 200KB）③Notion File Upload 传新 .html
// ④看板页删旧 embed 块插新块。集成令牌运行时从 dac .env 读（NOTION_TOKEN），不写死进任何文件。
// 纯脚本不走 AI。计划任务 FSJ-Kanban-Hourly（wscript 隐藏引导）＋services.json 台账（mem-backup 同模式）。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const NOTION = 'https://api.notion.com/v1';
const NV = '2022-06-28';
const ENV_FILE = 'D:/Item/dongcheng-ai-community/.env';
const KANBAN_PAGE = '4469054c-0738-8105-8c29-c946fb1ed7bb'; // 「派工台账看板（快照版 · 自动刷新）」页面
const LOG_DIR = 'D:/Item/fsj-run/kanban';
const MAX_HTML = 200 * 1024; // HTML 上限 200KB（01 令）
const LEDGER_DB = '4359054c-0738-815e-bb1c-d9bedfb057ad'; // 派工台账（01 祈景宗 · 东城打分处）

const log = (m) => {
  const line = `[${new Date().toISOString()}] ${m}`;
  console.log(line);
  try { mkdirSync(LOG_DIR, { recursive: true }); writeFileSync(join(LOG_DIR, 'kanban-hourly.log'), line + '\n', { flag: 'a' }); } catch {}
};
const die = (m) => { log('失败：' + m); process.exit(1); };

// 集成令牌：运行时从 dac .env 读（东城亲发的集成 Secret），秘密凭证不落任何代码/台账文件
const envText = readFileSync(ENV_FILE, 'utf-8');
const token = (envText.match(/^NOTION_TOKEN=(.+)$/m) || [])[1]?.trim().replace(/^"|"$/g, '');
if (!token) die(`${ENV_FILE} 里没有 NOTION_TOKEN`);

const api = async (path, opts = {}) => {
  const res = await fetch(NOTION + path, {
    ...opts,
    headers: { Authorization: `Bearer ${token}`, 'Notion-Version': NV, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${opts.method || 'GET'} ${path.split('?')[0]} → HTTP ${res.status} ${body?.code || ''} ${body?.message || ''}`.slice(0, 220));
  return body;
};

// ── ①台账全行（分页）→ 六档计数＋候验收前 3 ──
const rows = [];
let cursor;
do {
  const page = await api(`/databases/${LEDGER_DB}/query`, { method: 'POST', body: JSON.stringify({ page_size: 100, start_cursor: cursor || undefined }) });
  rows.push(...page.results);
  cursor = page.has_more ? page.next_cursor : null;
} while (cursor);

const textOf = (v) => (Array.isArray(v) ? v : []).map((t) => t.plain_text || '').join('');
const SIX = ['通过', '候验收', '在办', '终止', '待派工', '打回后过'];
const counts = Object.fromEntries(SIX.map((k) => [k, 0]));
const waits = [];
for (const r of rows) {
  const p = r.properties || {};
  const st = p['01验收']?.select?.name || '(空)';
  if (st in counts) counts[st] += 1;
  if (st === '候验收' && waits.length < 3) {
    waits.push({
      name: textOf(p['任务']?.title).slice(0, 30) || '(未命名)',
      who: p['员工']?.select?.name || '',
      note: textOf(p['交付物在哪']?.rich_text).slice(0, 36) || '',
    });
  }
}
log(`台账拉取 ${rows.length} 行：` + SIX.map((k) => `${k}=${counts[k]}`).join(' / '));

// ── ②填 HTML 模板（照 01 样例的样式语言）──
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const waitCards = waits.map((w) => `<div class="card"><b>${esc(w.name)}</b>${esc([w.who, w.note].filter(Boolean).join(' · '))}</div>`).join('');
const col = (cls, icon, label, n, extra = '') =>
  `<div class="col ${cls}"><h3>${icon} ${label}</h3><span class="n">${n}</span>${extra}</div>`;
const stamp = (() => { const d = new Date(); const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; })(); // 本机时钟就在东城时区，直接取本地时间（别再加 8h，12-30 实踩双重偏移）

const html = `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>FSJ 派工台账看板（快照版）</title>
<style>
body{margin:0;padding:18px;background:#F1EADA;color:#231A11;font-family:-apple-system,'Segoe UI',sans-serif}
h2{margin:0 0 4px;font-size:18px}
.stamp{margin:0 0 14px;font-size:12px;color:#5A4B33}
.row{display:flex;gap:12px;flex-wrap:wrap}
.col{flex:1;min-width:150px;background:#FBF7EE;border:1px solid #D8CDB6;border-radius:10px;padding:10px}
.col h3{margin:0 0 8px;font-size:13px;color:#5A4B33}
.col.done{border-color:#768486}.col.wait{border-color:#B99242}.col.doing{border-color:#AA917A}
.col.term{border-color:#B0A48E}.col.new{border-color:#8FA08B}.col.back{border-color:#C4A68A}
.card{background:#fff;border:1px solid #E2D9C4;border-radius:8px;padding:8px 9px;margin-bottom:8px;font-size:12.5px;line-height:1.5}
.card b{display:block;font-size:12px;margin-bottom:2px}
.n{display:inline-block;background:#231A11;color:#F1EADA;border-radius:6px;padding:1px 8px;font-size:12px;margin-bottom:8px}
</style>
</head>
<body>
<h2>FSJ 派工台账看板 · 快照版</h2>
<p class="stamp">快照时间：${stamp}（脚本每小时自动刷新）· 状态以台账页为准，此处是可视化投影</p>
<div class="row">
  ${col('done', '✅', '通过', counts['通过'])}
  ${col('wait', '🕐', '候验收', counts['候验收'], waitCards)}
  ${col('doing', '🔧', '在办', counts['在办'])}
  ${col('term', '⏹', '终止', counts['终止'])}
  ${col('new', '📋', '待派工', counts['待派工'])}
  ${col('back', '↩', '打回后过', counts['打回后过'])}
</div>
</body>
</html>`;

if (Buffer.byteLength(html) > MAX_HTML) die(`HTML 超上限：${Buffer.byteLength(html)}B > ${MAX_HTML}B`);
log(`HTML 生成 ${Buffer.byteLength(html)}B`);

// ── ③File Upload 两步上传 .html ──
const form = (fu) => {
  const fd = new FormData();
  fd.append('file', new Blob([html], { type: 'text/html' }), 'fsj-kanban.html');
  return fd;
};
const created = await api('/file_uploads', { method: 'POST', body: JSON.stringify({ mode: 'single_part', filename: 'fsj-kanban.html', content_type: 'text/html' }) });
const sendRes = await fetch(`${NOTION}/file_uploads/${created.id}/send`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}`, 'Notion-Version': NV },
  body: form(created.id),
});
const sent = await sendRes.json().catch(() => null);
if (!sendRes.ok || sent?.status !== 'uploaded') die(`File Upload 失败：HTTP ${sendRes.status} ${JSON.stringify(sent).slice(0, 200)}`);
log(`上传完成 file_upload=${created.id}`);

// ── ④看板页：删旧 embed 块 → 插新 embed（file_upload 引用）──
const children = await api(`/blocks/${KANBAN_PAGE}/children?page_size=100`);
const oldEmbeds = children.results.filter((b) => b.type === 'embed').map((b) => b.id);
for (const id of oldEmbeds) {
  await api(`/blocks/${id}`, { method: 'DELETE' });
  log(`旧 embed 已删 ${id.slice(0, 8)}`);
}
await api(`/blocks/${KANBAN_PAGE}/children`, {
  method: 'PATCH',
  body: JSON.stringify({ children: [{ object: 'block', type: 'embed', embed: { type: 'file_upload', file_upload: { id: created.id } } }] }),
});
log(`新 embed 已插入（共替换 ${oldEmbeds.length} 块）✅ 完成`);
