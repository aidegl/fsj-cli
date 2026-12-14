// 公开图床文件服务（FSJ 守护托管，:8791）
// 用法: node assets-server.mjs <port> <rootDir>
// 职责: 把 D:/Item/assets 里的文件以只读方式对外提供；目录给一个简洁的列表页。
// 安全: 只读、防路径逃逸、隐藏文件不列不出；本目录即公开仓库——机密文件勿放。
import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const PORT = Number(process.argv[2] || 8791);
const ROOT = path.resolve(process.argv[3] || './public');

const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.avif': 'image/avif',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.pdf': 'application/pdf', '.zip': 'application/zip',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
};

function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

function esc(s) { return s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

async function listPage(rel, urlPath) {
  const abs = path.join(ROOT, rel);
  const entries = await fs.readdir(abs, { withFileTypes: true });
  const rows = [];
  if (rel) rows.push(`<tr><td colspan="3"><a href="${esc(path.posix.join('/', path.posix.dirname(urlPath), './'))}">../</a></td></tr>`);
  for (const e of entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1))) {
    if (e.name.startsWith('.')) continue;
    const href = esc(path.posix.join('/', urlPath, e.name));
    const stat = e.isDirectory() ? null : await fs.stat(path.join(abs, e.name));
    const size = stat ? `<td class="s">${fmtSize(stat.size)}</td>` : '<td class="s">—</td>';
    const mtime = stat ? `<td class="s">${stat.mtime.toISOString().slice(0, 16).replace('T', ' ')}</td>` : '<td class="s">—</td>';
    rows.push(`<tr><td><a href="${href}${e.isDirectory() ? '/' : ''}">${esc(e.name)}${e.isDirectory() ? '/' : ''}</a></td>${size}${mtime}</tr>`);
  }
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(urlPath || '/')} · FSJ 图床</title><style>body{font:14px/1.6 system-ui,-apple-system,'Microsoft YaHei',sans-serif;max-width:860px;margin:40px auto;padding:0 16px;color:#222}
h1{font-size:18px;border-bottom:1px solid #eee;padding-bottom:8px}table{width:100%;border-collapse:collapse}td{padding:6px 8px;border-bottom:1px solid #f2f2f2}
a{color:#0a66c2;text-decoration:none}a:hover{text-decoration:underline}.s{color:#888;white-space:nowrap;font-size:12px}footer{margin-top:24px;color:#aaa;font-size:12px}</style>
</head><body><h1>📦 ${esc(urlPath || '/')}</h1><table>${rows.join('')}</table>
<footer>FSJ 公开图床 · 只读</footer></body></html>`;
}

function notFound(res, urlPath) {
  res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><meta charset="utf-8"><title>404</title><body style="font-family:system-ui;max-width:600px;margin:80px auto"><h1>404 · 没有这个文件</h1><p>${esc(urlPath)}</p><p><a href="/">返回列表</a></p></body>`);
}

const server = createServer(async (req, res) => {
  try {
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    const rel = path.normalize(urlPath).replace(/^([/\\])+/, '');
    const abs = path.resolve(ROOT, rel);
    if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) { notFound(res, urlPath); return; }
    let stat;
    try { stat = await fs.stat(abs); } catch { notFound(res, urlPath); return; }
    if (stat.isDirectory()) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(await listPage(rel === '.' ? '' : rel, urlPath));
      return;
    }
    if (path.basename(abs).startsWith('.')) { notFound(res, urlPath); return; }
    const ext = path.extname(abs).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'content-length': stat.size,
      'cache-control': 'public, max-age=3600',
      'access-control-allow-origin': '*',
    });
    if (req.method === 'HEAD') { res.end(); return; }
    const stream = (await import('node:fs')).createReadStream(abs);
    stream.pipe(res);
    stream.on('error', () => res.destroy());
  } catch (e) {
    try { res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }); res.end('500 ' + e.message); } catch {}
  }
});

server.listen(PORT, '0.0.0.0', () => console.log(`[assets-server] :${PORT} -> ${ROOT} (公开只读)`));
