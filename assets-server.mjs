// 公开图床文件服务（FSJ 守护托管，:8791）
// 用法: node assets-server.mjs <port> <rootDir>
// 职责: 把 D:/Item/assets 里的文件以只读方式对外提供；目录给一个简洁的列表页。
// 安全: 只读、防路径逃逸、隐藏文件不列不出；本目录即公开仓库——机密文件勿放。
import { createServer } from 'node:http';
import { promises as fs, createReadStream } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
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

// ===== 社区附件库公开端点（052 12-18）：GET /f/{rowid} =====
// 查社区库 attachments 表（只读连），visibility=public 的件才回文件流；team 或不存在一律 404 不区分（防探测）。
// 库只读用 readOnly 不用 immutable：正式库带 WAL，immutable 会漏读未 checkpoint 的新行。
// 库路径 DAC_DB_PATH、对象目录 DAC_ASSETS_OBJECTS_DIR（与 8790 侧同名变量，默认 D:/Item/assets-objects——
//   与静态根 D:/Item/assets 平级独立，objects 不进静态根，01 补审 12-18），都可环境变量覆盖。
// rowid 先过 UUID 正则再拼路径，防路径逃逸；公开件 rowid 寻址内容不可变，缓存头可长
//   （注意不可撤回：一旦被取过，客户端/CDN 可能按一年缓存留存——公开件按「上传即永久公开」纪律管理，要撤只能换 rowid）。
const DAC_DB_PATH = process.env.DAC_DB_PATH || 'D:/Item/dongcheng-ai-community/data/dac.db';
const DAC_OBJECTS_DIR = path.resolve(process.env.DAC_ASSETS_OBJECTS_DIR || 'D:/Item/assets-objects');
const ATTACH_ROWID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let dacDb = null; // 惰性只读连：纯静态用法不碰库；打开失败下次请求重试

async function servePublicAttachment(rowidParam, req, res) {
  const miss = () => notFound(res, `/f/${rowidParam}`);
  try {
    // 变体档（东城 12-20 令「上传的图片加载太慢」）：/f/{rowid}-300／-1440 出轻量 webp 派生档，
    //   可见性门与正身完全同路（同一行、同样 active+public 才放行）；派生档缺失回退正身原图（渐进增强）。
    const VM = /^(.+)-(\d{3,4})$/.exec(rowidParam);
    const variant = VM && ['300', '1440'].includes(VM[2]) ? `-${VM[2]}` : '';
    const rowid = variant ? VM[1] : rowidParam;
    if (!ATTACH_ROWID_RE.test(rowid)) return miss();
    if (!dacDb) dacDb = new DatabaseSync(DAC_DB_PATH, { readOnly: true });
    const row = dacDb.prepare("SELECT rowid, mime, size_bytes FROM attachments WHERE rowid = ? AND status = 'active' AND visibility = 'public'").get(rowid);
    if (!row) return miss();
    const dir = path.join(DAC_OBJECTS_DIR, rowid.slice(0, 2));
    let objPath = path.join(dir, rowid);
    let mime = row.mime || 'application/octet-stream';
    if (variant) {
      const vPath = path.join(dir, `${rowid}${variant}.webp`);
      try { await fs.stat(vPath); objPath = vPath; mime = 'image/webp'; }
      catch { /* 派生档还没生成：回退正身原图 */ }
    }
    let stat;
    try { stat = await fs.stat(objPath); } catch { return miss(); }
    // 区间请求（043 三页 T8 问题二 12-24：<video> 拖进度条/长视频边下边播必须 206，整段 200 会逼浏览器全量缓冲）。
    // 只认 bytes 单区间（多区间取首段，流媒体场景够用）；语法不合法或越界回 416 带 bytes */总长。
    const rangeHeader = req.headers.range;
    let slice = null; // {start, end} 闭区间
    if (rangeHeader) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim());
      if (!m || (m[1] === '' && m[2] === '')) {
        res.writeHead(416, { 'content-range': `bytes */${stat.size}`, 'accept-ranges': 'bytes' });
        res.end();
        return;
      }
      let start, end;
      if (m[1] === '') { // bytes=-M：末尾 M 字节
        const n = Math.min(Number(m[2]), stat.size);
        start = stat.size - n; end = stat.size - 1;
      } else {
        start = Number(m[1]);
        end = m[2] === '' ? stat.size - 1 : Math.min(Number(m[2]), stat.size - 1);
      }
      if (stat.size === 0 || start > end || start >= stat.size) {
        res.writeHead(416, { 'content-range': `bytes */${stat.size}`, 'accept-ranges': 'bytes' });
        res.end();
        return;
      }
      slice = { start, end };
    }
    const baseHeaders = {
      'content-type': mime,
      'cache-control': 'public, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
      // /f/ 只回纯文件不回页面：CSP 收死脚本执行面（01 补审 12-18）
      'content-security-policy': "default-src 'none'; sandbox",
      'access-control-allow-origin': '*',
      'accept-ranges': 'bytes',
    };
    if (slice) {
      res.writeHead(206, {
        ...baseHeaders,
        'content-range': `bytes ${slice.start}-${slice.end}/${stat.size}`,
        'content-length': slice.end - slice.start + 1,
      });
      if (req.method === 'HEAD') { res.end(); return; }
      const stream = createReadStream(objPath, { start: slice.start, end: slice.end });
      stream.pipe(res);
      stream.on('error', () => res.destroy());
      return;
    }
    res.writeHead(200, { ...baseHeaders, 'content-length': stat.size });
    if (req.method === 'HEAD') { res.end(); return; }
    const stream = createReadStream(objPath);
    stream.pipe(res);
    stream.on('error', () => res.destroy());
  } catch (e) {
    try { res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }); res.end('500 ' + e.message); } catch {}
  }
}

const server = createServer(async (req, res) => {
  try {
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    const rel = path.normalize(urlPath).replace(/^([/\\])+/, '');
    // 社区附件公开端点先于静态逻辑（/f/ 不在静态根里，走库判可见性这道门）。
    //   12-22 放宽支持带扩展名的 URL（/f/{rowid}-300.webp）：CF 按 URL 后缀判缓存，无扩展名一律 DYNAMIC
    //   不缓存、每张图都跨海回源家宽（东城报「开 VPN 加载慢」诊断出的主因之一）；扩展名仅帮 CDN 判缓存，
    //   内容类型仍以库内 mime 为准。
    const fMatch = urlPath.match(/^\/f\/([^/]+?)(?:\.(?:webp|png|jpe?g|gif|mp4|mp3|wav|ogg|webm))?$/i);
    if (fMatch) { await servePublicAttachment(fMatch[1], req, res); return; }
    const abs = path.resolve(ROOT, rel);
    if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) { notFound(res, urlPath); return; }
    // 附件 objects 目录不进静态服务：可见性只认 /f/ 这道门，防 team 件被目录直出或列目录枚举。
    //   两边都转小写再比——Windows 文件系统大小写不敏感，/Objects/ 换大小写就是绕过（01 补审 12-18）。
    const absLc = abs.toLowerCase();
    const objDirLc = DAC_OBJECTS_DIR.toLowerCase();
    if (absLc === objDirLc || absLc.startsWith(objDirLc + path.sep)) { notFound(res, urlPath); return; }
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
      'x-content-type-options': 'nosniff',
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

server.listen(PORT, '0.0.0.0', () => console.log(`[assets-server] :${PORT} -> ${ROOT} (公开只读)\n[assets-server] 附件库=${DAC_DB_PATH}（只读，/f/ 用）｜对象目录=${DAC_OBJECTS_DIR}（043 建议 12-25：启动即报实际连接路径，防临时实例静默连错库）`));
