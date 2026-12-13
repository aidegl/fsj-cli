// md-check.mjs — 文档头安检门：查 .md 开头的文档头合不合规，能一键修、能装进 Git 提交前钩子
// 入口：fsj check md [--staged | <路径>...] [--json]          只查，不合规退出码 1
//       fsj check md --fix [--dry-run] [--staged | <路径>...]  修文档头（先 --dry-run 预演）
//       fsj check md --restore <清单.json>                    按清单撤销一次修复
//       fsj check md --install-hook | --uninstall-hook [仓库路径]
// 规矩正身：全队 CLAUDE.md「MD编辑排版建档规范」＋ 047《无情判官起手方案》五条红线；本文件是它的机检实现，
// 格物单（gewu.mjs --md）与提交钩子都走同一套规则。
import { readFileSync, writeFileSync, existsSync, statSync, readdirSync, mkdirSync, unlinkSync, chmodSync } from 'node:fs';
import { join, dirname, resolve, relative, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const REQUIRED_KEYS = ['user_rowid', 'ctime', 'utime', 'aliases'];
export const TIME_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01]) ([01]\d|2[0-3]):[0-5]\d$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_RE = /^[a-z][a-z0-9_]*$/;
const CJK_RE = /[\u3400-\u9fff\u3040-\u30ff]/;
const FIXED_NAMES = new Set(['agents.md', 'claude.md', 'skill.md', 'readme.md']);
const SEAT_CONTAINERS = ['agents'];
const MAX_BUF = 512 * 1024 * 1024;
// 这些目录里的 .md 不归安检门管：外部独立仓库、归档、临时、第三方包、构建产物、工具自己的产物
export const EXEMPT_DIRS = new Set(['.git', 'node_modules', 'archive', 'tmp', '.obsidian', '.playwright-mcp', 'dist', '.next', '.venv', 'venv', '__pycache__']);
export const FILE_LIMIT = 100;
const ROSTER_PATH = fileURLToPath(new URL('../../config/teams.json', import.meta.url));
const FSJ_BIN = fileURLToPath(new URL('../../bin/fsj.mjs', import.meta.url));
const HOOK_MARK = 'FSJ 文档头安检门';

const toPosix = (p) => String(p).split('\\').join('/');
const pad = (n) => String(n).padStart(2, '0');
const bjMinute = (ms) => new Date(ms + 8 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
const nowBj = () => bjMinute(Date.now());
const isInside = (child, parent) => {
  const c = resolve(child).toLowerCase(); const p = resolve(parent).toLowerCase();
  return c === p || c.startsWith(p.endsWith('\\') ? p : p + '\\');
};
const normEol = (s) => s.replace(/\r\n/g, '\n');

// ---------- 文档头解析（只认顶层键；缩进行与「- 」行算上一层键的内容） ----------
export function splitLines(text) {
  const out = []; let i = 0;
  while (i < text.length) {
    let j = text.indexOf('\n', i); const nl = j >= 0;
    if (!nl) j = text.length;
    let textEnd = j;
    if (nl && textEnd > i && text[textEnd - 1] === '\r') textEnd--;
    out.push({ text: text.slice(i, textEnd), start: i, end: nl ? j + 1 : text.length, eol: nl ? (textEnd < j ? '\r\n' : '\n') : '' });
    i = nl ? j + 1 : text.length;
  }
  return out;
}

const scalar = (raw) => {
  let s = String(raw ?? '').trim();
  if (s.startsWith('"')) { const m = /^"(?:[^"\\]|\\.)*"/.exec(s); return m ? JSON.parse(m[0]) : s.slice(1); }
  if (s.startsWith("'")) { const m = /^'(?:[^']|'')*'/.exec(s); return m ? m[0].slice(1, -1).replace(/''/g, "'") : s.slice(1); }
  const h = s.search(/\s#/); if (h >= 0) s = s.slice(0, h);
  return s.trim();
};

function splitInline(s) {
  const out = []; let cur = ''; let q = null;
  for (const ch of s) {
    if (q) { if (ch === q) q = null; else cur += ch; }
    else if (ch === '"' || ch === "'") q = ch;
    else if (ch === ',') { if (cur.trim()) out.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function parseFrontmatter(text) {
  const bom = text.charCodeAt(0) === 0xFEFF;
  const lines = splitLines(bom ? text.slice(1) : text);
  const res = { bom, lines, has: false, closed: false, closeIdx: -1, keys: [], bodyStart: 0 };
  if (!lines.length || !/^---\s*$/.test(lines[0].text)) return res;
  res.has = true;
  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) if (/^(---|\.\.\.)\s*$/.test(lines[i].text)) { closeIdx = i; break; }
  res.closeIdx = closeIdx; res.closed = closeIdx >= 0;
  const end = closeIdx >= 0 ? closeIdx : lines.length;
  res.bodyStart = (bom ? 1 : 0) + (closeIdx >= 0 ? lines[closeIdx].end : 0);
  let cur = null;
  for (let i = 1; i < end; i++) {
    const t = lines[i].text;
    if (!t.trim() || t.startsWith('#')) continue;
    if (/^\s/.test(t) || /^-(\s|$)/.test(t)) { if (cur) cur.children.push(i); continue; }
    const m = /^([^\s#][^:]*?)[ \t]*:(?:[ \t]+(.*))?[ \t]*$/.exec(t);
    if (!m) { cur = null; continue; }
    cur = { name: m[1].trim(), lineNo: i + 1, lineIdx: i, raw: m[2] ?? '', value: scalar(m[2] ?? ''), children: [], items: [] };
    res.keys.push(cur);
  }
  res.keys.forEach((k, n) => {
    k.endIdx = n + 1 < res.keys.length ? res.keys[n + 1].lineIdx : end;
    const v = String(k.value ?? '').trim();
    if (/^\[.*\]$/.test(v)) k.items = splitInline(v.slice(1, -1));
    else {
      for (let i = k.lineIdx + 1; i < k.endIdx; i++) {
        const m = /^\s*-\s+(.*)$/.exec(lines[i].text);
        if (m) { const s = scalar(m[1]); if (s) k.items.push(s); }
      }
      if (!k.items.length && v && !/^[|>][-+]?$/.test(v)) k.items = [v];
      if (!k.items.length) for (let i = k.lineIdx + 1; i < k.endIdx; i++) { const t = lines[i].text.trim(); if (t) k.items.push(t); }
    }
  });
  return res;
}

// ---------- 规则检查 ----------
export function checkText(text, ctx) {
  const { rel = '', isNew = false, enforceFilename = false, home = null, roster = null, prevText = null, fileLimit = FILE_LIMIT, homeCount = null } = ctx;
  const violations = []; const hints = [];
  const bad = (code, message, line) => violations.push({ code, message, line: line || 1 });
  const p = parseFrontmatter(text);
  if (!p.has) bad('no_frontmatter', '没有文档头（文件开头要有 --- 包起来的四项：user_rowid、ctime、utime、aliases）');
  else if (!p.closed) bad('unclosed', '文档头没有收尾的 ---');
  const keys = p.keys;
  const firstKey = (n) => keys.find(k => k.name === n);

  const seen = new Map();
  for (const k of keys) {
    if (k.name === 'usr_rowid') { bad('old_key', `用了旧键「usr_rowid」，改名为「user_rowid」`, k.lineNo); continue; }
    if (seen.has(k.name)) bad('dup_key', `键「${k.name}」重复出现（第 ${seen.get(k.name)} 行已经有），只能留一个`, k.lineNo);
    else seen.set(k.name, k.lineNo);
    if (!KEY_RE.test(k.name)) {
      const why = CJK_RE.test(k.name) ? '键名不能用中文' : /\s/.test(k.name) ? '键名里不能有空格' : '键名只能用小写字母、数字、下划线';
      bad('bad_key', `键「${k.name}」不合规：${why}（改成小写下划线，如 applies_to）`, k.lineNo);
    }
  }

  const idKey = firstKey('user_rowid');
  if (!idKey) bad('missing_user_rowid', '缺 user_rowid（填自己 AGENTS.md 顶部那行 36 位 HAP 身份证号）');
  else {
    const id = String(idKey.value ?? '').trim();
    const isDecl = !!(home && home.declFile && ctx.abs && toPosix(resolve(home.declFile)).toLowerCase() === toPosix(resolve(ctx.abs)).toLowerCase());
    // 据点宪法自报的身份号也算在册（名单是索引不是正身，可能漏人）
    const known = (x) => roster.byRowid.has(x.toLowerCase()) || !!(home && home.rowid && home.rowid.toLowerCase() === x.toLowerCase());
    let isErp = false;
    if (!UUID_RE.test(id)) bad('bad_user_rowid', `user_rowid「${id.slice(0, 40)}」不是 36 位 UUID（要抄本人 AGENTS.md 顶部那行）`, idKey.lineNo);
    else {
      if (roster.byErp.get(id.toLowerCase())) { isErp = true; bad('erp_rowid', 'user_rowid 填成了 ERP 成员档案表的编号，要填 HAP 用户表的 36 位 UUID（本人 AGENTS.md 顶部那行）', idKey.lineNo); }
      else if (!known(id)) bad('unknown_user_rowid', `user_rowid「${id}」不在成员名单 config/teams.json 里（名单可能过期：先跑 fsj org build 刷新，或找 01 核实）`, idKey.lineNo);
      if (!isErp && home && UUID_RE.test(home.rowid) && !isDecl && id.toLowerCase() !== home.rowid.toLowerCase())
        bad('wrong_owner', `这份文件在「${home.name}」据点里（主人${home.cn ? ' ' + home.cn : ''}的身份号是 ${home.rowid}），文档头却写了别人的——改成据点主人的`, idKey.lineNo);
    }
  }

  const timeKeys = {};
  for (const name of ['ctime', 'utime']) {
    const k = firstKey(name); timeKeys[name] = k;
    const label = name === 'ctime' ? '创建' : '最后更新';
    if (!k) { bad('missing_' + name, `缺 ${name}（${label}时间，写成「2026-12-13 19:49」：北京时间、精确到分、不带秒和时区）`); continue; }
    if (!TIME_RE.test(String(k.value ?? '').trim())) bad('bad_' + name, `${name} 写成了「${String(k.value ?? '').trim().slice(0, 40)}」，要写成「2026-12-13 19:49」（北京时间、精确到分、不带秒和时区）`, k.lineNo);
  }
  if (timeKeys.ctime && timeKeys.utime && TIME_RE.test(String(timeKeys.ctime.value).trim()) && TIME_RE.test(String(timeKeys.utime.value).trim())
    && String(timeKeys.ctime.value).trim() > String(timeKeys.utime.value).trim()) bad('time_order', 'ctime 比 utime 还晚（创建时间不可能晚于最后更新时间），两个写反了', timeKeys.ctime.lineNo);

  if (prevText != null && timeKeys.utime && normEol(text) !== normEol(prevText)) {
    const prevU = parseFrontmatter(prevText).keys.find(k => k.name === 'utime');
    if (prevU && String(prevU.value).trim() === String(timeKeys.utime.value).trim())
      bad('stale_utime', `内容改了但 utime 没更新（还是 ${String(timeKeys.utime.value).trim()}）——改成这次修改的时间`, timeKeys.utime.lineNo);
  }

  const al = firstKey('aliases');
  if (!al) bad('missing_aliases', '缺 aliases（中文标题写在这里，如 aliases: [交接班记录]）');
  else if (!al.items.length) bad('empty_aliases', 'aliases 是空的（至少写一个中文名）', al.lineNo);
  else if (!al.items.some(x => CJK_RE.test(x))) bad('alias_not_chinese', `aliases 里没有中文名（现有：${al.items.join('、')}）——至少写一个中文标题`, al.lineNo);

  const name = basename(rel); const lower = name.toLowerCase();
  if (!FIXED_NAMES.has(lower)) {
    const stem = name.replace(/\.md$/i, '');
    if (!/^[a-z0-9._-]+$/.test(stem)) {
      const msg = `文件名「${name}」要用英文小写加短横线（如 judge-kickoff-plan.md），中文标题写进 aliases`;
      if (isNew && enforceFilename) bad('bad_filename', msg); else hints.push({ code: 'legacy_filename', message: msg + '（存量文件：建议改名时顺手改）', line: 1 });
    } else if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(stem)) hints.push({ code: 'filename_style', message: `文件名「${name}」建议改成纯小写短横线（现在用了点或下划线）`, line: 1 });
  }

  if (isNew && lower !== 'doc-map.md' && home && UUID_RE.test(home.rowid) && fileLimit > 0 && homeCount != null && homeCount > fileLimit)
    bad('file_limit', `这份新文档所在的据点「${home.name}」现有 ${homeCount} 个文件，超过 ${fileLimit} 条线：先把老项目归档（挪进 workspace/archive/）、更新 workspace/doc-map.md，再新建文档`);

  return { violations, hints, parsed: p };
}

// ---------- 成员名单与据点 ----------
export function loadRoster(path = process.env.FSJ_TEAMS_JSON || ROSTER_PATH) {
  try {
    const t = JSON.parse(readFileSync(path, 'utf8'));
    const members = (t.members || []).filter(m => m && m.user_rowid);
    return {
      path, generated: t.generated, count: members.length,
      byRowid: new Map(members.map(m => [String(m.user_rowid).toLowerCase(), m])),
      byErp: new Map(members.filter(m => m.erp_rowid).map(m => [String(m.erp_rowid).toLowerCase(), m])),
    };
  } catch (e) { return { path, error: e.message, count: 0, byRowid: new Map(), byErp: new Map() }; }
}

export function createHomeResolver() {
  const cache = new Map();
  const readDecl = (dir) => {
    if (cache.has(dir)) return cache.get(dir);
    let home = null;
    for (const f of ['AGENTS.md', 'CLAUDE.md']) {
      const p = join(dir, f);
      if (!existsSync(p)) continue;
      let fm; try { fm = parseFrontmatter(readFileSync(p, 'utf8')); } catch { continue; }
      const id = fm.keys.find(k => k.name === 'user_rowid') || fm.keys.find(k => k.name === 'usr_rowid');
      const cn = fm.keys.find(k => k.name === 'cn_name') || fm.keys.find(k => k.name === 'usr_name');
      home = { dir, name: basename(dir), rowid: id ? String(id.value ?? '').trim() : '', cn: cn ? String(cn.value ?? '').trim() : '', declFile: p };
      break;
    }
    cache.set(dir, home);
    return home;
  };
  // 据点 = 仓库根下 agents/<组>/<据点>（或 agents/<据点>）里带 AGENTS.md / CLAUDE.md 的那一层；项目拷贝自带的 CLAUDE.md 不算
  return (absFile, repoRoot) => {
    if (!repoRoot || !isInside(absFile, repoRoot)) return null;
    const seg = relative(repoRoot, dirname(absFile)).split('\\');
    if (seg[0] !== 'agents' || seg.length < 2) return null;
    let home = seg.length >= 3 ? readDecl(join(repoRoot, 'agents', seg[1], seg[2])) : null;
    if (!home) home = readDecl(join(repoRoot, 'agents', seg[1]));
    return home;
  };
}

function countFiles(dir) {
  let ents; try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  let n = 0;
  for (const e of ents) {
    if (EXEMPT_DIRS.has(e.name.toLowerCase())) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) { if (existsSync(join(p, '.git'))) continue; n += countFiles(p); }
    else if (e.isFile()) n++;
  }
  return n;
}

// ---------- git 与文件收集 ----------
const gitRun = (cwd, args, input) => spawnSync('git', ['-C', cwd, ...args], { input, maxBuffer: MAX_BUF, timeout: 120000, windowsHide: true });

export function repoRootOf(cwd = process.cwd()) {
  const r = spawnSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  if (r.status !== 0 || !r.stdout.trim()) return null;
  return resolve(r.stdout.trim());
}

function stagedEntries(repoRoot) {
  const r = gitRun(repoRoot, ['diff', '--cached', '--name-status', '-z', '-M', '--diff-filter=ACMR']);
  if (r.status !== 0) throw new Error('git diff --cached 跑不了：' + r.stderr.toString().trim());
  const toks = r.stdout.toString('utf8').split('\0');
  const out = [];
  for (let i = 0; i < toks.length; i++) {
    const st = toks[i][0]; if (!st) continue;
    const a = toks[++i]; let cur = a;
    if (st === 'R' || st === 'C') cur = toks[++i];
    if (cur && /\.md$/i.test(cur)) out.push({ rel: cur, abs: join(repoRoot, cur), status: st, prevRel: a, isNew: st === 'A' || st === 'R' || st === 'C' });
  }
  return out;
}

function stagedText(repoRoot, rel) {
  const r = gitRun(repoRoot, ['show', ':' + rel]);
  return r.status === 0 ? r.stdout.toString('utf8') : null;
}

function headText(repoRoot, rel) {
  const r = gitRun(repoRoot, ['show', 'HEAD:' + rel]);
  return r.status === 0 ? r.stdout.toString('utf8') : null;
}

function trackedSet(repoRoot) {
  const r = gitRun(repoRoot, ['ls-files', '-z']);
  if (r.status !== 0) throw new Error('git ls-files 跑不了：' + r.stderr.toString().trim());
  return new Set(r.stdout.toString('utf8').split('\0').filter(Boolean));
}

function ignoredOf(repoRoot, rels) {
  if (!rels.length) return new Set();
  const r = gitRun(repoRoot, ['check-ignore', '-z', '--stdin'], rels.join('\0') + '\0');
  return new Set(r.stdout.toString('utf8').split('\0').filter(Boolean));
}

function dirtySet(repoRoot) {
  const r = gitRun(repoRoot, ['status', '--porcelain=v1', '-z', '-uall']);
  if (r.status !== 0) throw new Error('git status 跑不了：' + r.stderr.toString().trim());
  const toks = r.stdout.toString('utf8').split('\0'); const out = new Set();
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]; if (!t) continue;
    out.add(t.slice(3));
    if (t[0] === 'R' || t[0] === 'C') { const x = toks[++i]; if (x) out.add(x); }
  }
  return out;
}

function exemptReason(abs, base) {
  const rel = relative(base, abs);
  if (!rel || rel.startsWith('..') || /^[a-z]:/i.test(rel)) return null;
  const seg = rel.split(/[\\/]/);
  let dir = base;
  for (const s of seg.slice(0, -1)) {
    dir = join(dir, s);
    if (EXEMPT_DIRS.has(s.toLowerCase())) return `在豁免目录「${s}/」里`;
    if (existsSync(join(dir, '.git'))) return `在外部独立仓库里（${toPosix(relative(base, dir))}）`;
  }
  return null;
}

function walkDir(dir, base, out, skipped) {
  let ents; try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const p = join(dir, e.name);
    if (EXEMPT_DIRS.has(e.name.toLowerCase())) {
      if (e.isDirectory() && e.name !== '.git' && e.name !== 'node_modules') skipped.push({ path: toPosix(relative(base, p)), reason: `在豁免目录「${e.name}/」里` });
      continue;
    }
    if (e.isDirectory()) {
      if (existsSync(join(p, '.git'))) { skipped.push({ path: toPosix(relative(base, p)), reason: '在外部独立仓库里' }); continue; }
      walkDir(p, base, out, skipped);
    } else if (e.isFile() && /\.md$/i.test(e.name)) out.push(p);
  }
}

export function collect({ cwd = process.cwd(), staged = false, targets = [] }) {
  const files = []; const skipped = [];
  if (staged) {
    const repoRoot = repoRootOf(cwd);
    if (!repoRoot) throw new Error('当前目录不在 git 仓库里，--staged 用不了');
    for (const e of stagedEntries(repoRoot)) {
      const why = exemptReason(e.abs, repoRoot);
      if (why) skipped.push({ path: e.rel, reason: why }); else files.push(e);
    }
    return { repoRoot, files, skipped };
  }
  const roots = targets.length ? targets.map(t => resolve(cwd, t)) : [resolve(cwd)];
  let repoRoot = null;
  for (const root of roots) {
    let st; try { st = statSync(root); } catch { throw new Error('路径不存在：' + root); }
    const rootRepo = repoRootOf(st.isDirectory() ? root : dirname(root));
    if (!repoRoot && rootRepo) repoRoot = rootRepo;
  }
  if (!repoRoot) repoRoot = repoRootOf(cwd);
  const trackedCache = new Map();
  const getTracked = (r) => {
    if (!r) return null;
    if (!trackedCache.has(r)) trackedCache.set(r, trackedSet(r));
    return trackedCache.get(r);
  };
  for (const root of roots) {
    const st = statSync(root);
    const rootRepo = repoRootOf(st.isDirectory() ? root : dirname(root));
    const base = rootRepo || (st.isDirectory() ? root : dirname(root));
    const tracked = getTracked(rootRepo);
    const list = [];
    if (st.isDirectory()) walkDir(root, base, list, skipped); else if (/\.md$/i.test(root)) list.push(root);
    for (const abs of list) {
      const why = exemptReason(abs, base);
      const rel = toPosix(relative(base, abs));
      if (why) { skipped.push({ path: rel, reason: why }); continue; }
      const isTracked = tracked ? tracked.has(rel) : null;
      files.push({ abs, rel, status: isTracked === null ? '?' : isTracked ? 'M' : 'A', prevRel: rel, isNew: isTracked === null ? null : !isTracked });
    }
  }
  return { repoRoot, files, skipped };
}

// 一次读完全仓提交史：每个文件名 -> 提交分钟（北京时间，旧→新），改名跟着走
function historyTimes(repoRoot) {
  const r = gitRun(repoRoot, ['-c', 'core.quotepath=false', 'log', '--reverse', '--name-status', '-M', '--format=COMMIT%x09%aI']);
  if (r.status !== 0) throw new Error('git log 跑不了：' + r.stderr.toString().trim());
  const first = new Map(); const last = new Map(); const renameTo = new Map();
  let t = null;
  const touch = (p) => { if (!t || !p) return; if (!first.has(p)) first.set(p, t); last.set(p, t); };
  for (const line of r.stdout.toString('utf8').split('\n')) {
    if (!line) continue;
    if (line.startsWith('COMMIT\t')) { const d = new Date(line.slice(7).trim()); t = isNaN(d) ? null : bjMinute(d.getTime()); continue; }
    if (line[0] === 'C') { touch(line.split('\t')[2]); continue; }
    if (line[0] === 'R') { const [, from, to] = line.split('\t'); if (from && to) renameTo.set(from, to); touch(to); continue; }
    if (line[0] === 'D') continue;
    touch(line.slice(1).replace(/^\t+/, ''));
  }
  const canon = (p) => { let g = 0; while (renameTo.has(p) && g++ < 50) p = renameTo.get(p); return p; };
  const byCanon = new Map();
  for (const p of first.keys()) { const c = canon(p); const arr = byCanon.get(c) || []; arr.push(first.get(p), last.get(p)); byCanon.set(c, arr); }
  return (rel) => (byCanon.get(rel) || []).sort();
}

function fsTimes(abs) {
  const st = statSync(abs);
  let birth = st.birthtimeMs; const mt = st.mtimeMs;
  if (!(birth > 0) || birth > mt) birth = mt;
  return { birth: bjMinute(Math.floor(birth / 60000) * 60000), mtime: bjMinute(Math.floor(mt / 60000) * 60000) };
}

export function checkAll({ cwd = process.cwd(), staged = false, targets = [], rosterPath, fileLimit = FILE_LIMIT } = {}) {
  const roster = loadRoster(rosterPath);
  if (roster.error) throw new Error(`成员名单读不到（${roster.path}）：${roster.error}`);
  const { repoRoot, files, skipped } = collect({ cwd, staged, targets });
  const homeOf = createHomeResolver();
  const counts = new Map(); const out = [];
  for (const f of files) {
    let text;
    try {
      text = staged ? stagedText(repoRoot, f.rel) : readFileSync(f.abs, 'utf8');
      if (text == null) text = readFileSync(f.abs, 'utf8');
    } catch (e) { out.push({ path: f.rel, status: f.status, ok: false, violations: [{ code: 'unreadable', line: 1, message: '读不了文件：' + e.message }], hints: [] }); continue; }
    const home = homeOf(f.abs, repoRoot);
    const prevText = staged && (f.status === 'M' || f.status === 'R' || f.status === 'C') ? headText(repoRoot, f.prevRel) : null;
    let homeCount = null;
    if (f.isNew && home && UUID_RE.test(home.rowid)) {
      if (!counts.has(home.dir)) counts.set(home.dir, countFiles(home.dir));
      homeCount = counts.get(home.dir);
    }
    const r = checkText(text, { abs: f.abs, rel: f.rel, isNew: f.isNew === true, enforceFilename: f.isNew !== null, home, roster, prevText, fileLimit, homeCount });
    out.push({ path: f.rel, status: f.status, ok: r.violations.length === 0, violations: r.violations, hints: r.hints });
  }
  return { repo_root: repoRoot, staged, file_limit: staged ? fileLimit : null, checked: out.length, failed: out.filter(x => !x.ok).length, files: out, skipped };
}

// ---------- 一键修复 ----------
function parseTimeLoose(v) {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?/.exec(String(v).trim());
  if (!m) return null;
  const y = +m[1]; const mo = +m[2]; const d = +m[3];
  const real = new Date(Date.UTC(y, mo - 1, d));
  if (real.getUTCFullYear() !== y || real.getUTCMonth() !== mo - 1 || real.getUTCDate() !== d) return null;
  if (m[4] === undefined) return { date: `${y}-${pad(mo)}-${pad(d)}`, minute: null };
  const hh = +m[4]; const mi = +m[5]; const ss = m[6] ? +m[6] : 0; const tz = m[7];
  if (hh > 23 || mi > 59) return null;
  let text = `${y}-${pad(mo)}-${pad(d)} ${pad(hh)}:${pad(mi)}`;
  if (tz && !/^[+-]0?8:?00$/.test(tz)) {
    const off = tz === 'Z' ? 0 : ((+tz.slice(1, 3)) * 60 + (tz[4] === ':' ? +tz.slice(5, 7) : +tz.slice(3, 5))) * (tz[0] === '-' ? -1 : 1);
    text = bjMinute(Date.UTC(y, mo - 1, d, hh, mi, ss) - off * 60000);
  }
  return { date: text.slice(0, 10), minute: text.slice(11) };
}

function cleanTitle(s) {
  s = s.replace(/\s+#+\s*$/, '').replace(/\*\*/g, '').trim();
  if (s.length > 40) {
    const cuts = ['（', '(', '｜', '|', ' — ', ' - ', '：', ': ', '·'].map(x => s.indexOf(x)).filter(i => i > 1 && i <= 40);
    if (cuts.length) s = s.slice(0, Math.min(...cuts)).trim();
  }
  return s.slice(0, 60);
}

function deriveTitle(text, p, rel) {
  const src = text.slice(p.bom ? 1 : 0);
  const lines = p.closed ? splitLines(text.slice(p.bodyStart)) : splitLines(src);
  let fence = false;
  for (const l of lines.slice(0, 80)) {
    if (/^\s*(```|~~~)/.test(l.text)) { fence = !fence; continue; }
    if (fence) continue;
    const m = /^#\s+(.+?)\s*$/.exec(l.text);
    if (m) { const t = cleanTitle(m[1]); if (t) return t; }
  }
  return basename(rel).replace(/\.md$/i, '');
}

const yamlItem = (s) => (/^[^\s\[\]{},#'"%@`&*!|>-][^,:\[\]{}#]*$/.test(s) ? s : JSON.stringify(s));
const dominantEol = (text) => ((text.match(/\r\n/g) || []).length > (text.match(/(?<!\r)\n/g) || []).length ? '\r\n' : '\n');

function rebuildText(text, p, actions, addLines) {
  const eol = dominantEol(text);
  const src = p.bom ? text.slice(1) : text;
  const bom = p.bom ? '\uFEFF' : '';
  if (!p.has) {
    const sep = src.startsWith('\n') || src.startsWith('\r\n') ? '' : eol;
    return bom + ['---', ...addLines, '---', ''].join(eol) + sep + src;
  }
  const L = p.lines;
  const emit = new Array(p.closeIdx).fill(null);
  for (const k of p.keys) {
    const act = actions.get(k);
    if (!act) continue;
    if (act.drop) { emit[k.lineIdx] = ''; for (const c of k.children) emit[c] = ''; }
    else if (act.replace != null) { emit[k.lineIdx] = act.replace + (L[k.lineIdx].eol || eol); for (const c of k.children) emit[c] = ''; }
  }
  let body = '';
  for (let i = 1; i < p.closeIdx; i++) body += emit[i] !== null ? emit[i] : L[i].text + (L[i].eol || eol);
  const add = addLines.length ? addLines.join(eol) + eol : '';
  return bom + L[0].text + (L[0].eol || eol) + body + add + src.slice(L[p.closeIdx].start);
}

// 给一份文件定修法：能自动改的写进 actions/addLines，定不了的写进 manual
export function planFix({ text, rel, abs, home, roster, gitTimes = null, fileTimes = null, prevText = null, nowText = nowBj() }) {
  const p = parseFrontmatter(text);
  const changes = []; const manual = [];
  if (p.has && !p.closed) return { text, changes, manual: ['文档头没有收尾的 ---，不敢自动改，请手工补上收尾的 ---'] };
  const actions = new Map(); const add = [];
  const keys = p.keys; const firstKey = (n) => keys.find(k => k.name === n);
  const inRoster = (id) => UUID_RE.test(id) && (!roster.count || roster.byRowid.has(id.toLowerCase()));

  const homeOk = !!(home && (inRoster(home.rowid) || UUID_RE.test(home.rowid)));
  const uk = firstKey('user_rowid'); const ok = firstKey('usr_rowid');
  const rawIds = [uk, ok].filter(Boolean).map(k => String(k.value ?? '').trim());
  let rowid = homeOk ? home.rowid : null; let rowidWhy = '';
  if (!rowid) {
    const good = rawIds.find(inRoster);
    const erp = rawIds.map(id => roster.byErp.get(id.toLowerCase())).find(Boolean);
    if (good) rowid = good;
    else if (erp) { rowid = erp.user_rowid; rowidWhy = '身份号从 ERP 成员表编号换成 HAP 用户表 UUID'; }
  } else rowidWhy = (uk || ok) && rawIds[0] !== rowid ? '身份号改成据点主人的' : '';
  if (ok) {
    if (!uk && rowid) { actions.set(ok, { replace: `user_rowid: ${rowid}` }); changes.push('旧键 usr_rowid 改名为 user_rowid'); }
    else if (uk) { actions.set(ok, { drop: true }); changes.push('删掉旧键 usr_rowid'); }
  }
  if (uk && rowid && String(uk.value ?? '').trim() !== rowid) { actions.set(uk, { replace: `user_rowid: ${rowid}` }); changes.push(rowidWhy || '改正 user_rowid'); }
  if (!uk && !ok && rowid) { add.push(`user_rowid: ${rowid}`); changes.push('补 user_rowid（据点主人）'); }
  if (!uk && ok && !rowid) manual.push('定不了作者身份号（不在据点里，现有身份号也对不上名单），请本人把 usr_rowid 改成自己的 user_rowid');
  if (uk && !rowid) manual.push('现有的 user_rowid 不在成员名单里且文件不在任何据点中，请本人改成自己的 36 位 UUID');
  if (!uk && !ok && !rowid) manual.push('定不了作者身份号（不在据点里，文档里也没有可用的身份号），请本人补 user_rowid');

  const pool = gitTimes || [];
  const normTime = (name, k) => {
    const raw = k ? String(k.value ?? '').trim() : '';
    const loose = raw ? parseTimeLoose(raw) : null;
    if (loose && loose.minute) return { text: `${loose.date} ${loose.minute}`, note: TIME_RE.test(raw) ? '' : `${name} 改成精确到分（原写法「${raw.slice(0, 30)}」）` };
    let t = null;
    if (loose && loose.date) {
      const onDate = pool.filter(x => x.startsWith(loose.date));
      if (onDate.length) t = name === 'ctime' ? onDate[0] : onDate[onDate.length - 1];
      else if (pool.length) t = name === 'ctime' ? pool[0] : pool[pool.length - 1];
    } else if (pool.length) t = name === 'ctime' ? pool[0] : pool[pool.length - 1];
    if (!t && fileTimes) t = name === 'ctime' ? fileTimes.birth : fileTimes.mtime;
    if (!t) return { text: '', note: '' };
    const from = pool.length ? 'Git 真实提交分钟' : '文件真实创建/修改时间';
    return { text: t, note: raw ? `${name} 原来只写了日期「${raw.slice(0, 20)}」，按${from}补成「${t}」` : `补 ${name}「${t}」（${from}）` };
  };

  const ck = firstKey('ctime'); const ukk = firstKey('utime');
  const ct = normTime('ctime', ck); const ut = normTime('utime', ukk);
  if (ck && ut.text && ct.text && ct.text > ut.text && ck.value && ukk.value && TIME_RE.test(String(ck.value).trim()) && TIME_RE.test(String(ukk.value).trim())) {
    [ct.text, ut.text] = [ut.text, ct.text]; changes.push('ctime 与 utime 写反了，对调');
  }
  if (prevText != null && ukk && normEol(text) !== normEol(prevText)) {
    const prevU = parseFrontmatter(prevText).keys.find(k => k.name === 'utime');
    if (prevU && ut.text && parseTimeLoose(String(prevU.value))?.minute && ut.text === `${parseTimeLoose(String(prevU.value)).date} ${parseTimeLoose(String(prevU.value)).minute}`) {
      ut.text = nowText; ut.note = `内容改了但 utime 没动，更新到「${nowText}」`;
    }
  }
  for (const [name, k, v] of [['ctime', ck, ct], ['utime', ukk, ut]]) {
    if (!v.text) { if (!k) manual.push(`补不了 ${name}（查不到提交记录），请本人补`); continue; }
    if (v.note) changes.push(v.note);
    if (!k) add.push(`${name}: ${v.text}`);
    else if (String(k.value ?? '').trim() !== v.text) actions.set(k, { replace: `${name}: ${v.text}` });
  }

  const al = firstKey('aliases');
  if (!al || !al.items.length) {
    const title = deriveTitle(text, p, rel);
    const line = `aliases: [${yamlItem(title)}]`;
    changes.push(`补 aliases「${title}」（取自一级标题${title === basename(rel).replace(/\.md$/i, '') ? '' : '/文件名'}）`);
    if (!CJK_RE.test(title)) manual.push(`aliases「${title}」不是中文名，请本人补一个中文标题`);
    if (al) actions.set(al, { replace: line }); else add.push(line);
  } else if (!al.items.some(x => CJK_RE.test(x))) manual.push(`aliases「${al.items.join('、')}」里没有中文名，请本人补一个中文标题`);

  const seen = new Set();
  for (const k of keys) {
    if (seen.has(k.name)) {
      if (k.children.length) manual.push(`键「${k.name}」重复且带多行内容，请本人合并成一个`);
      else { actions.set(k, { drop: true }); changes.push(`删掉重复的键 ${k.name}（保留第一个）`); }
    }
    seen.add(k.name);
    if (k.name !== 'usr_rowid' && !KEY_RE.test(k.name)) {
      const why = CJK_RE.test(k.name) ? '中文键名' : /\s/.test(k.name) ? '带空格' : '不是小写下划线';
      manual.push(`键「${k.name}」是${why}，机器猜不出该叫什么，请本人改成小写下划线`);
    }
  }

  let next = rebuildText(text, p, actions, add);
  if (!add.length && ![...actions.values()].some(a => a.drop || a.replace != null)) next = text;
  const left = checkText(next, { abs, rel, isNew: false, home, roster }).violations;
  if (!manual.length && left.length) manual.push(...left.map(x => x.message));
  if (next === text) return { text, changes: [], manual: [...new Set(manual)] };
  const before_header = p.has && p.closed ? text.slice(0, p.bodyStart) : '';
  const after_header = next.slice(0, next.length - (text.length - before_header.length));
  return { text: next, changes: [...new Set(changes)], manual: [...new Set(manual)], before_header, after_header };
}

export function fixAll({ cwd = process.cwd(), staged = false, targets = [], rosterPath, apply = false, reportPath } = {}) {
  const roster = loadRoster(rosterPath);
  if (roster.error) throw new Error(`成员名单读不到（${roster.path}）：${roster.error}`);
  const { repoRoot, files, skipped } = collect({ cwd, staged, targets });
  const homeOf = createHomeResolver();
  const dirty = staged ? new Set() : repoRoot ? dirtySet(repoRoot) : new Set();
  const ignored = repoRoot ? ignoredOf(repoRoot, files.map(f => toPosix(relative(repoRoot, f.abs)))) : new Set();
  const timesOf = staged || !repoRoot ? null : historyTimes(repoRoot);
  const entries = []; const skippedFix = [];
  for (const f of files) {
    const relPosix = toPosix(relative(repoRoot || cwd, f.abs));
    if (!staged && repoRoot && dirty.has(relPosix)) {
      skippedFix.push({ path: f.rel, reason: ignored.has(relPosix) ? '被 gitignore 忽略，不进仓库' : f.status === 'A' ? '还没进版本库的新文件（等本人提交时顺手补）' : '有没提交的改动（本人正在改，不抢着动）' });
      continue;
    }
    const text = readFileSync(f.abs, 'utf8');
    const home = homeOf(f.abs, repoRoot);
    const prevText = staged && (f.status === 'M' || f.status === 'R' || f.status === 'C') ? headText(repoRoot, f.prevRel) : null;
    const r = planFix({ text, rel: f.rel, abs: f.abs, home, roster, gitTimes: timesOf ? timesOf(f.rel) : [], fileTimes: staged || !repoRoot ? fsTimes(f.abs) : null, prevText });
    entries.push({ path: f.rel, abs: f.abs, before_header: r.before_header || '', after_header: r.after_header || '', changed: r.text !== text, changes: r.changes, manual: r.manual, text: r.text });
  }
  const changed = entries.filter(e => e.changed);
  if (apply) {
    for (const e of changed) writeFileSync(e.abs, e.text);
    if (staged && changed.length) {
      const r = gitRun(repoRoot, ['add', '--', ...changed.map(e => e.path)]);
      if (r.status !== 0) throw new Error('文件改好了但重新暂存失败，请手动 git add：' + r.stderr.toString().trim());
    }
  }
  const manifest = {
    created_at: nowBj(), applied: apply, repo_root: repoRoot, staged,
    summary: { targets: entries.length, changed: changed.length, need_manual: entries.filter(e => e.manual.length).length, skipped: skippedFix.length, exempt_dirs: skipped.length },
    by_change: tally(changed.flatMap(e => e.changes.map(c => c.replace(/「.*$/, '').replace(/（.*$/, '')))),
    entries: changed.map(({ text, ...e }) => e),
    manual: entries.filter(e => e.manual.length).map(e => ({ path: e.path, notes: e.manual })),
    skipped: skippedFix,
    exempt: skipped,
  };
  if (reportPath) { mkdirSync(dirname(resolve(reportPath)), { recursive: true }); writeFileSync(resolve(reportPath), JSON.stringify(manifest, null, 1) + '\n'); }
  return manifest;
}

function tally(arr) {
  const m = new Map();
  for (const x of arr) { const k = x.replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/g, '<时间>').slice(0, 24); m.set(k, (m.get(k) || 0) + 1); }
  return Object.fromEntries([...m.entries()].sort((a, b) => b[1] - a[1]));
}

export function restore(manifestPath) {
  const m = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const done = []; const missed = [];
  for (const e of m.entries || []) {
    const abs = e.abs || join(m.repo_root || '', e.path);
    let cur; try { cur = readFileSync(abs, 'utf8'); } catch { missed.push({ path: e.path, why: '文件不在了' }); continue; }
    if (!e.after_header || !cur.startsWith(e.after_header)) { missed.push({ path: e.path, why: '文档头在修复之后又被改过，不覆盖' }); continue; }
    writeFileSync(abs, e.before_header + cur.slice(e.after_header.length));
    done.push(e.path);
  }
  return { restored: done.length, missed };
}

// ---------- 提交前钩子 ----------
function hookText() {
  const q = (p) => '"' + toPosix(p) + '"';
  return [
    '#!/bin/sh',
    `# ${HOOK_MARK}（fsj check md --install-hook 生成，勿手改）`,
    '# 被拦后一键修并重新暂存：fsj check md --fix --staged',
    `NODE=${q(process.execPath)}`,
    `FSJ=${q(FSJ_BIN)}`,
    'if [ ! -f "$NODE" ]; then echo "✘ 提交被拦下：文档头安检门跑不起来（找不到 $NODE）。找 52 慕容风重装：fsj check md --install-hook" >&2; exit 1; fi',
    'if [ ! -f "$FSJ" ]; then echo "✘ 提交被拦下：文档头安检门跑不起来（找不到 $FSJ）。找 52 慕容风重装：fsj check md --install-hook" >&2; exit 1; fi',
    '"$NODE" "$FSJ" check md --staged --hook',
    '',
  ].join('\n');
}

export function installHook(repoDir, { uninstall = false } = {}) {
  const root = repoRootOf(repoDir);
  if (!root) throw new Error('不是 git 仓库：' + resolve(repoDir));
  const hp = gitRun(root, ['config', '--get', 'core.hooksPath']).stdout.toString('utf8').trim();
  if (hp) throw new Error(`这个仓库设了 core.hooksPath=${hp}，钩子要装到那里才生效——找 52 慕容风装`);
  const gd = gitRun(root, ['rev-parse', '--git-dir']).stdout.toString('utf8').trim();
  const file = join(resolve(root, gd), 'hooks', 'pre-commit');
  if (uninstall) {
    if (!existsSync(file)) return { file, removed: false, note: '没装过' };
    if (!readFileSync(file, 'utf8').includes(HOOK_MARK)) return { file, removed: false, note: '这个 pre-commit 不是安检门，没动它' };
    unlinkSync(file);
    return { file, removed: true };
  }
  if (existsSync(file) && !readFileSync(file, 'utf8').includes(HOOK_MARK)) throw new Error('仓库里已经有别的 pre-commit 钩子，不覆盖——要并存找 52 慕容风合并：' + file);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, hookText());
  try { chmodSync(file, 0o755); } catch { /* Windows 上没有权限位，忽略 */ }
  return { file, removed: false, installed: true };
}

// ---------- 输出与入口 ----------
function printCheck(res, { hook = false, json = false } = {}) {
  if (json) { console.log(JSON.stringify(res, null, 1)); return; }
  const bad = res.files.filter(f => !f.ok);
  const where = res.staged ? '本次暂存' : '指定范围';
  console.log(`【check md】查了${where}内 ${res.files.length} 份 .md：${res.files.length - bad.length} 份合规，${bad.length} 份不合规` + (res.skipped.length ? `，另有 ${res.skipped.length} 份在豁免范围（外部独立仓库 / archive / tmp 等）没查` : ''));
  for (const f of bad) { console.log(`✘ ${f.path}`); for (const v of f.violations) console.log(`    第 ${v.line} 行  ${v.message}`); }
  if (!hook) for (const f of res.files) for (const h of f.hints) console.log(`△ ${f.path}  ${h.message}`);
  if (bad.length) console.log(hook ? '一键修并重新暂存：fsj check md --fix --staged' : '修法：fsj check md --fix <路径>（先加 --dry-run 看会改什么）');
}

function printFix(m, { json = false, apply = false } = {}) {
  if (json) { console.log(JSON.stringify(m, null, 1)); return; }
  console.log(`【check md --fix】${apply ? '已修' : '预演（没改任何文件）'}｜目标 ${m.summary.targets} 份：会改 ${m.summary.changed} 份，改完仍需本人处理 ${m.summary.need_manual} 份，跳过 ${m.summary.skipped} 份`);
  for (const [k, n] of Object.entries(m.by_change)) console.log(`  · ${k} ×${n}`);
  for (const x of m.manual) console.log(`  ? ${x.path}：${x.notes.join('；')}`);
  const byReason = new Map();
  for (const s of m.skipped) { const k = s.reason.replace(/（.*$/, ''); byReason.set(k, (byReason.get(k) || 0) + 1); }
  for (const [k, n] of byReason) console.log(`  - 跳过 ×${n}：${k}`);
  if (!apply) console.log('确认没问题后去掉 --dry-run 实跑；想看每份具体怎么改，加 --report <清单.json>');
}

const USAGE = `fsj check md — 文档头安检门
  fsj check md [--json]                 查当前目录下所有 .md
  fsj check md <路径>... [--json]       查指定文件或目录
  fsj check md --staged [--json]        只查本次暂存的新增/改动 .md（提交前钩子用的就是它）
  fsj check md --fix [--dry-run] [--report 清单.json] [--staged | <路径>...]
                                         修文档头；不加 --staged 时只动「已提交且没有未提交改动」的文件
  fsj check md --restore <清单.json>    按清单撤销一次修复
  fsj check md --install-hook | --uninstall-hook [仓库路径]
规矩：.md 开头必须有 user_rowid / ctime / utime / aliases 四项，键名小写下划线，时间写成「2026-12-13 19:49」；
      外部独立仓库、archive/、tmp/ 不查；据点超过 100 个文件时不能再往里新建文档。`;

export async function run(argv, { json = false } = {}) {
  const has = (n) => argv.includes(n);
  if (has('--help') || has('-h')) { console.log(USAGE); return 0; }
  const valueOf = (n) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined; };
  const paths = argv.filter((a, i) => !a.startsWith('--') && !['--report', '--restore'].includes(argv[i - 1]));
  try {
    if (has('--install-hook') || has('--uninstall-hook')) {
      const r = installHook(paths[0] || process.cwd(), { uninstall: has('--uninstall-hook') });
      console.log(json ? JSON.stringify(r) : r.installed ? `已装提交前安检门：${r.file}\n以后每次提交，新增/改动的 .md 文档头不合规就会被拦下；被拦后敲 fsj check md --fix --staged 一键修。` : r.removed ? `已卸掉提交前安检门：${r.file}` : `没动：${r.note}`);
      return 0;
    }
    if (has('--restore')) {
      const f = valueOf('--restore');
      if (!f) throw new Error('用法：fsj check md --restore <清单.json>');
      const r = restore(f);
      console.log(json ? JSON.stringify(r) : `【check md --restore】恢复 ${r.restored} 份` + (r.missed.length ? `，${r.missed.length} 份没恢复：\n` + r.missed.map(x => `  - ${x.path}：${x.why}`).join('\n') : ''));
      return 0;
    }
    if (has('--fix')) {
      const rp = valueOf('--report');
      const m = fixAll({ targets: paths, staged: has('--staged'), apply: !has('--dry-run'), reportPath: rp });
      printFix(m, { json, apply: m.applied });
      if (rp && !json) console.log(`  修复清单已存：${resolve(rp)}`);
      return 0;
    }
    if (argv.some(a => ['--dry-run', '--report'].includes(a))) throw new Error('--dry-run / --report 要和 --fix 一起用');
    const res = checkAll({ targets: paths, staged: has('--staged') });
    printCheck(res, { hook: has('--hook'), json });
    return res.failed ? 1 : 0;
  } catch (e) {
    console.error('✘ ' + e.message);
    if (!argv.length || has('--help')) console.error(USAGE);
    return 2;
  }
}
