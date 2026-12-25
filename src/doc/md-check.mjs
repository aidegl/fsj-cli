// md-check.mjs — 文档头安检门：查 .md 开头的文档头合不合规，能一键修（可撤销）、能装进 Git 提交前钩子
// 入口：fsj check md [--staged | <路径>...] [--tmp-check] [--json]      只查，不合规退出码 1
//       fsj check md --fix [--dry-run] [--with-cross] [--summary 复核单.md] [--report 清单.json] [--staged | <路径>...]
//                                                                         修文档头（先 --dry-run 预演，过审再实跑）
//       fsj check md --restore <清单.json>                               按清单撤销一次修复
//       fsj check md --install-hook | --uninstall-hook [仓库路径]
// 规矩正身：全队 CLAUDE.md「MD编辑排版建档规范」＋ 047《FSJ文档维护规范》《判官实测验收清单》；本文件是它的机检实现，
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
const MAX_BUF = 512 * 1024 * 1024;
// 这些目录里的 .md 不归安检门管：外部独立仓库、归档、临时、第三方包、构建产物、编辑器自己的配置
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
const uniq = (arr) => [...new Set(arr)];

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
  const { rel = '', isNew = false, enforceFilename = false, home = null, roster = null, prevText = null, fileLimit = FILE_LIMIT, homeCount = null, nowText = nowBj(), firstCommit = null, mtimeMs = NaN, platform = process.platform } = ctx;
  const violations = []; const hints = [];
  const bad = (code, message, line) => violations.push({ code, message, line: line || 1 });
  const p = parseFrontmatter(text);
  if (!p.has) bad('no_frontmatter', '没有文档头（文件开头要有 --- 包起来的四项：user_rowid、ctime、utime、aliases）');
  else if (!p.closed) bad('unclosed', '文档头没有收尾的 ---');
  const keys = p.keys;
  const firstKey = (n) => keys.find(k => k.name === n);

  const seen = new Map();
  for (const k of keys) {
    if (k.name === 'usr_rowid') { bad('old_key', '用了旧键「usr_rowid」，改名为「user_rowid」', k.lineNo); continue; }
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
    const raw = String(k.raw ?? '').trim();
    const unq = (/^"([^"]*)"$/.exec(raw) || /^'([^']*)'$/.exec(raw))?.[1] ?? raw;
    if (!TIME_RE.test(unq)) bad('bad_' + name, `${name} 写成了「${raw.slice(0, 40)}」，要写成「2026-12-13 19:49」（北京时间、精确到分、不带秒和时区、不带尾注）`, k.lineNo);
    // 时间不许写到未来：格式对、但比当前时刻还晚（多半是凭推算写的），照样拦
    else if (unq > nowText) bad('future_' + name, `${name} 写着「${unq}」，可是现在才「${nowText}」——时间不能晚于当前时刻，不许凭推算往未来写；改成现在的真实时间或更早`, k.lineNo);
  }
  if (timeKeys.ctime && timeKeys.utime && TIME_RE.test(String(timeKeys.ctime.value).trim()) && TIME_RE.test(String(timeKeys.utime.value).trim())
    && String(timeKeys.ctime.value).trim() > String(timeKeys.utime.value).trim()) bad('time_order', 'ctime 比 utime 还晚（创建时间不可能晚于最后更新时间），两个写反了', timeKeys.ctime.lineNo);

  // 创建时间不能晚于这份文件第一次进 git 的时间（证据在 git 历史里，跟盘上的时间无关）。
  // Windows 上 12-21 起拦；之前和非 Windows 先只提示（01 12-17 定，整改期限 12-20）
  const cv = timeKeys.ctime ? String(timeKeys.ctime.value ?? '').trim() : '';
  if (firstCommit && TIME_RE.test(cv) && cv <= nowText && cv > firstCommit) {
    const msg = `ctime 写着「${cv}」，可是这份文件第一次进 git 是「${firstCommit}」——创建时间写晚了；改成「${firstCommit}」或更早`;
    const code = 'late_ctime';
    if (platform === 'win32' && nowText >= LATE_CTIME_BLOCK_FROM) bad(code, msg, timeKeys.ctime.lineNo); else hints.push({ code, message: msg, line: timeKeys.ctime.lineNo });
  }
  // 更新时间不能晚于这份文件最后一次真正写入的时间，留 1 分钟宽容（防跨分钟那几秒的钟差）。Windows 上直接拦，非 Windows 先只提示
  const uv = timeKeys.utime ? String(timeKeys.utime.value ?? '').trim() : '';
  if (Number.isFinite(mtimeMs) && TIME_RE.test(uv) && bjMs(uv) - mtimeMs > WRITE_TOLERANCE_MS) {
    const msg = `utime 写着「${uv}」，可是这份文件最后一次真正写入是「${bjMinute(Math.floor(mtimeMs / 60000) * 60000)}」——更新时间写到了未来；改成最后写入的时间或更早`;
    const code = 'utime_after_write';
    if (platform === 'win32') bad(code, msg, timeKeys.utime.lineNo); else hints.push({ code, message: msg, line: timeKeys.utime.lineNo });
  }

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

  // ---------- 认格字段校验（079 定稿 v1，东城 12-25 批；有字段则校验、无字段不报错——等认填铺开后过两周改必填） ----------
  const gridKey = firstKey('grid');
  const parentKey = firstKey('parent_grid');
  const gridDefKey = firstKey('grid_def');
  const reviewerKey = firstKey('reviewer');
  const zhengshenKey = firstKey('zhengshen');

  // 合法格值段（079 定稿 §7：预定义格＋自定义格段；落到未列段 → 停止自配、报东城开新段）
  const GRID_RANGES = [
    [9991, 10000], // 必读池
    [9960, 9960],  // 组织格总锚
    [9921, 9929],  // 项目段
    [8901, 8999],  // 两位角色格
    ...Array.from({ length: 9 }, (_, i) => [8100 + (8 - i) * 100, 8100 + (8 - i) * 100 + 99]), // 三位角色（按算式 8900−100×⌊角色号÷100⌋＋余数：100–199→8800–8899、200–299→8700–8799、…900–999→8100–8199）
    [7951, 7999],  // 域自定义
    [7901, 7950],  // 个人自定义
  ];
  const PREDEF_GRIDS = [
    [9991, 10000], // 必读
    [9960, 9960],  // 组织格总锚
    [9921, 9929],  // 项目段
    [8901, 8999],  // 角色格
  ];
  const gridInRange = (n, ranges) => ranges.some(([lo, hi]) => n >= lo && n <= hi);

  let gridVal = null;
  if (gridKey) {
    const raw = String(gridKey.value ?? '').trim();
    gridVal = Number(raw);
    if (!raw || !Number.isInteger(gridVal) || gridVal <= 0)
      bad('bad_grid', `grid「${raw.slice(0, 20)}」不是正整数——格值要写数字（如 9960、8979、7960）`, gridKey.lineNo);
    else if (!gridInRange(gridVal, GRID_RANGES))
      bad('bad_grid_range', `grid ${gridVal} 不在任何合法段内（合法段：9991–10000 必读／9960 组织锚／9921–9929 项目／8901–8999 角色／三位角色按现有角色号经算式映射（8900−100×⌊角色号÷100⌋＋余数）／7951–7999 域自定义／7901–7950 个人自定义）`, gridKey.lineNo);
  }

  if (parentKey) {
    const raw = String(parentKey.value ?? '').trim();
    const pv = Number(raw);
    if (!raw || !Number.isInteger(pv) || pv <= 0)
      bad('bad_parent_grid', `parent_grid「${raw.slice(0, 20)}」不是正整数——父格值要写数字`, parentKey.lineNo);
    else if (!gridInRange(pv, GRID_RANGES))
      bad('bad_parent_grid_range', `parent_grid ${pv} 不在任何合法段内`, parentKey.lineNo);
    else if (gridVal !== null && gridVal > pv)
      bad('parent_violation', `子格 ${gridVal} 高于父格 ${pv}——父子规则：子格权重不高于父格`, parentKey.lineNo);
  }

  if (gridDefKey) {
    const raw = String(gridDefKey.value ?? '').trim();
    if (!raw) bad('empty_grid_def', 'grid_def 是空的——自定义格要写一句含义', gridDefKey.lineNo);
    else if (gridVal !== null && gridInRange(gridVal, PREDEF_GRIDS))
      bad('grid_def_on_predefined', `grid ${gridVal} 是预定义格（含义已定），不许另写 grid_def——自定义格才需要写含义`, gridDefKey.lineNo);
  }

  if (reviewerKey) {
    const raw = String(reviewerKey.value ?? '').trim();
    if (!raw) bad('empty_reviewer', 'reviewer 是空的——写审核人（域默认审核人或自定义）', reviewerKey.lineNo);
  }

  if (zhengshenKey) {
    const raw = String(zhengshenKey.value ?? '').trim();
    if (!raw) bad('empty_zhengshen', 'zhengshen 是空的——写正身位置（Notion 链接或文件路径）', zhengshenKey.lineNo);
    else if (!/^(https?:\/\/|\/|D:\/|\.\/|\[\[)/.test(raw))
      bad('bad_zhengshen', `zhengshen「${raw.slice(0, 40)}」不像链接或路径——写 Notion URL、文件路径或 wikilink`, zhengshenKey.lineNo);
  }

  // dim（维/时辰类别）校验（079 定稿 §六：术语以 Figma 分区名为准——十二类正名）
  const DIM_NAMES = ['子·计划01', '丑·信息02', '寅·技术03', '卯·想法04', '辰·人脉05', '巳·项目06', '午·流程07', '未·仓08', '申·规则09', '酉·价值10', '戌·经验11', '亥·目标12'];
  const dimKey = firstKey('dim');
  if (dimKey) {
    const raw = String(dimKey.value ?? '').trim();
    if (!raw) bad('empty_dim', 'dim 是空的——写维/时辰类别（如 子·计划01）', dimKey.lineNo);
    else if (!DIM_NAMES.includes(raw))
      bad('bad_dim', `dim「${raw}」不在十二类正名里（合法值：${DIM_NAMES.join('／')}）——术语以 079 正身页 §六 Figma 分区名为准`, dimKey.lineNo);
    // dim 与 grid 所在格的类别一致性先不校验（等认填跑顺再说——01 12-25 定）
  }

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
      bySeat: new Map(members.filter(m => m.seat_key || m.no).map(m => [String(m.seat_key || m.no).padStart(3, '0'), m])),
    };
  } catch (e) { return { path, error: e.message, count: 0, byRowid: new Map(), byErp: new Map(), bySeat: new Map() }; }
}

// 把仓内 agents/<席位> 与 agents/<组>/<席位> 顶部有效 36 位 UUID 收入名单（如非 108 席的 wuming）
export function mergeRepoSeats(roster, repoRoot) {
  if (!roster || !repoRoot) return roster;
  const agentsDir = join(repoRoot, 'agents');
  let top; try { top = readdirSync(agentsDir, { withFileTypes: true }); } catch { return roster; }
  const dirs = [];
  for (const e of top) {
    if (!e.isDirectory() || EXEMPT_DIRS.has(e.name.toLowerCase())) continue;
    const d1 = join(agentsDir, e.name);
    dirs.push(d1);
    let sub; try { sub = readdirSync(d1, { withFileTypes: true }); } catch { continue; }
    for (const s of sub) if (s.isDirectory() && !EXEMPT_DIRS.has(s.name.toLowerCase())) dirs.push(join(d1, s.name));
  }
  for (const dir of dirs) {
    for (const f of ['AGENTS.md', 'CLAUDE.md']) {
      const p = join(dir, f);
      if (!existsSync(p)) continue;
      let fm; try { fm = parseFrontmatter(readFileSync(p, 'utf8')); } catch { break; }
      const id = fm.keys.find(k => k.name === 'user_rowid') || fm.keys.find(k => k.name === 'usr_rowid');
      const cn = fm.keys.find(k => k.name === 'cn_name') || fm.keys.find(k => k.name === 'usr_name');
      const rowid = id ? String(id.value ?? '').trim() : '';
      if (UUID_RE.test(rowid) && !roster.byRowid.has(rowid.toLowerCase())) {
        roster.byRowid.set(rowid.toLowerCase(), {
          user_rowid: rowid,
          cn_name: cn ? String(cn.value ?? '').trim() : basename(dir),
          seat_dir: basename(dir),
          source: 'repo_agents_md',
        });
        roster.count = roster.byRowid.size;
      }
      break;
    }
  }
  return roster;
}

export function createHomeResolver(roster = null) {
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
      home = { dir, name: basename(dir), rowid: id ? String(id.value ?? '').trim() : '', cn: cn ? String(cn.value ?? '').trim() : '', declFile: p, rosterRowid: '' };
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
    if (home && !home.rosterRowid) {
      const no = /^(\d{1,3})/.exec(basename(home.dir));
      const m = roster && no ? roster.bySeat.get(no[1].padStart(3, '0')) : null;
      home.rosterRowid = m ? String(m.user_rowid) : '';
    }
    return home;
  };
}

function countFiles(dir) {
  let ents; try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  let n = 0;
  for (const e of ents) {
    if (EXEMPT_DIRS.has(e.name.toLowerCase())) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) { if (existsSync(join(p, '.git')) || existsSync(join(p, '.github'))) continue; n += countFiles(p); }
    else if (e.isFile()) n++;
  }
  return n;
}

// 据点 workspace/tmp/ 里还留着多少文件（「完事必清空」专项）
function countTmp(dir) {
  const start = join(dir, 'workspace', 'tmp');
  let n = 0; const examples = [];
  const walk = (d) => {
    let ents; try { ents = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = join(d, e.name);
      if (e.isDirectory()) { if (e.name === '.git' || e.name === 'node_modules') continue; walk(p); }
      else if (e.isFile()) { n++; if (examples.length < 3) examples.push(toPosix(relative(dir, p))); }
    }
  };
  walk(start);
  return { n, examples };
}

function outpostRows(homes, repoRoot, fileLimit, withTmp) {
  const rows = [];
  for (const home of homes.values()) {
    const files = countFiles(home.dir);
    const row = { name: home.name, dir: repoRoot ? toPosix(relative(repoRoot, home.dir)) : home.dir, files, over_limit: files > fileLimit };
    if (withTmp) { const t = countTmp(home.dir); row.tmp_files = t.n; row.tmp_examples = t.examples; }
    rows.push(row);
  }
  return rows.sort((a, b) => b.files - a.files);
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
    if (cur && /\.md$/i.test(cur)) out.push({ rel: cur, abs: join(repoRoot, cur), status: st, prevRel: a, isNew: st === 'A' || st === 'R' || st === 'C', repo: repoRoot });
  }
  return out;
}

// 一次进程读一批 Git 对象（「:路径」= 暂存区里的版本，「HEAD:路径」= 上次提交的版本）；读不到的记成 null
function readBlobs(repoRoot, specs) {
  const out = new Map();
  if (!specs.length) return out;
  const r = gitRun(repoRoot, ['cat-file', '--batch'], specs.join('\n') + '\n');
  if (r.status !== 0) throw new Error('git cat-file 跑不了：' + r.stderr.toString().trim());
  const buf = r.stdout; let pos = 0;
  for (const spec of specs) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) { out.set(spec, null); break; }
    const m = /^[0-9a-f]+ \S+ (\d+)$/.exec(buf.slice(pos, nl).toString('utf8'));
    pos = nl + 1;
    if (!m) { out.set(spec, null); continue; }
    const size = Number(m[1]);
    out.set(spec, buf.slice(pos, pos + size).toString('utf8'));
    pos += size + 1;
  }
  return out;
}

function trackedSet(repoRoot) {
  const r = gitRun(repoRoot, ['ls-files', '-z']);
  if (r.status !== 0) throw new Error('git ls-files 跑不了：' + r.stderr.toString().trim());
  return new Set(r.stdout.toString('utf8').split('\0').filter(Boolean));
}

function ignoredOf(repoRoot, rels) {
  if (!rels.length) return new Set();
  const r = gitRun(repoRoot, ['check-ignore', '--stdin', '-z'], rels.join('\0') + '\0');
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

// 第三方上游包（不给外部源码或官方技能包盖我方 user_rowid）：① 解压版开源仓（子目录含 .github）；② 明道云官方上游技能包（.claude/skills/hap-*）
function thirdPartyDirReason(dir, relDirPosix) {
  if (existsSync(join(dir, '.github'))) return `在第三方开源项目里（${relDirPosix}，含 .github 目录）`;
  const segs = relDirPosix.split('/');
  const n = segs.length;
  if (n >= 3 && segs[n - 3].toLowerCase() === '.claude' && segs[n - 2].toLowerCase() === 'skills' && /^hap-/i.test(segs[n - 1])) {
    return `在第三方官方技能包里（${relDirPosix}，明道云上游）`;
  }
  return null;
}

function exemptReason(abs, base) {
  const rel = relative(base, abs);
  if (!rel || rel.startsWith('..') || /^[a-z]:/i.test(rel)) return null;
  const seg = rel.split(/[\\/]/);
  let dir = base;
  for (const s of seg.slice(0, -1)) {
    dir = join(dir, s);
    if (EXEMPT_DIRS.has(s.toLowerCase())) return `在豁免目录「${s}/」里`;
    const relPosix = toPosix(relative(base, dir));
    if (existsSync(join(dir, '.git'))) return `在外部独立仓库里（${relPosix}）`;
    const tp = thirdPartyDirReason(dir, relPosix);
    if (tp) return tp;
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
      const relPosix = toPosix(relative(base, p));
      if (existsSync(join(p, '.git'))) { skipped.push({ path: relPosix, reason: '在外部独立仓库里' }); continue; }
      const tp = thirdPartyDirReason(p, relPosix);
      if (tp) { skipped.push({ path: relPosix, reason: tp }); continue; }
      walkDir(p, base, out, skipped);
    } else if (e.isFile() && /\.md$/i.test(e.name)) out.push(p);
  }
}

export function collect({ cwd = process.cwd(), staged = false, targets = [], repoRoot: rootHint = null }) {
  const files = []; const skipped = []; const dirTargets = [];
  if (staged) {
    const repoRoot = rootHint || repoRootOf(cwd);
    if (!repoRoot) throw new Error('当前目录不在 git 仓库里，--staged 用不了');
    for (const e of stagedEntries(repoRoot)) {
      const why = exemptReason(e.abs, repoRoot);
      if (why) skipped.push({ path: e.rel, reason: why }); else files.push(e);
    }
    return { repoRoot, files, skipped, dirTargets };
  }
  const roots = targets.length ? targets.map(t => resolve(cwd, t)) : [resolve(cwd)];
  let repoRoot = null;
  const trackedCache = new Map();
  const getTracked = (r) => {
    if (!r) return null;
    if (!trackedCache.has(r)) trackedCache.set(r, trackedSet(r));
    return trackedCache.get(r);
  };
  for (const root of roots) {
    let st; try { st = statSync(root); } catch { throw new Error('路径不存在：' + root); }
    const isDir = st.isDirectory();
    const rootRepo = repoRootOf(isDir ? root : dirname(root));
    if (!repoRoot && rootRepo) repoRoot = rootRepo;
    const base = rootRepo || (isDir ? root : dirname(root));
    const tracked = getTracked(rootRepo);
    const list = [];
    if (isDir) { dirTargets.push(root); walkDir(root, base, list, skipped); } else if (/\.md$/i.test(root)) list.push(root);
    for (const abs of list) {
      const why = exemptReason(abs, base);
      const rel = toPosix(relative(base, abs));
      if (why) { skipped.push({ path: rel, reason: why }); continue; }
      const isTracked = tracked ? tracked.has(rel) : null;
      files.push({ abs, rel, repo: rootRepo, status: isTracked === null ? '?' : isTracked ? 'M' : 'A', prevRel: rel, isNew: isTracked === null ? null : !isTracked });
    }
  }
  // 被 .gitignore 排除的进不了仓库，也就不过安检门
  const ignoredFiles = new Set();
  const byRepo = new Map();
  for (const f of files) { if (!f.repo) continue; const arr = byRepo.get(f.repo) || []; arr.push(f); byRepo.set(f.repo, arr); }
  for (const [repo, arr] of byRepo) {
    const ig = ignoredOf(repo, arr.map(f => toPosix(relative(repo, f.abs))));
    for (const f of arr) if (ig.has(toPosix(relative(repo, f.abs)))) ignoredFiles.add(f);
  }
  if (ignoredFiles.size) {
    for (let i = files.length - 1; i >= 0; i--) {
      if (!ignoredFiles.has(files[i])) continue;
      skipped.push({ path: files[i].rel, reason: '被 .gitignore 排除，不进仓库' });
      files.splice(i, 1);
    }
  }
  return { repoRoot, files, skipped, dirTargets };
}

// 一次读完全仓提交史：每个文件名 -> 提交分钟（北京时间，旧→新），改名跟着走
function historyTimes(repoRoot, renameMin = null, { onlyA = false } = {}) {
  // renameMin：认改名的相似度门槛（如 '90%'）；不给就用 git 默认的 50%。onlyA：只记新增（查首次入库用）
  const r = gitRun(repoRoot, ['-c', 'core.quotepath=false', 'log', '--reverse', '--name-status', '-M' + (renameMin || ''), ...(onlyA ? ['--diff-filter=A'] : []), '--format=COMMIT%x09%aI']);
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

const isModified = (f) => f.status === 'M' || f.status === 'R' || f.status === 'C';

export function checkAll({ cwd = process.cwd(), staged = false, targets = [], rosterPath, fileLimit = FILE_LIMIT, repoRoot: rootHint = null, tmpCheck = false } = {}) {
  const roster = loadRoster(rosterPath);
  if (roster.error) throw new Error(`成员名单读不到（${roster.path}）：${roster.error}`);
  const { repoRoot, files, skipped, dirTargets } = collect({ cwd, staged, targets, repoRoot: rootHint });
  const seenRepos = new Set([repoRoot, ...files.map(f => f.repo)].filter(Boolean));
  for (const r of seenRepos) mergeRepoSeats(roster, r);
  const homeOf = createHomeResolver(roster);
  const blobs = staged ? readBlobs(repoRoot, files.map(f => ':' + f.rel)) : null;
  const prevFiles = staged ? files.filter(isModified) : [];
  const heads = prevFiles.length ? readBlobs(repoRoot, prevFiles.map(f => 'HEAD:' + f.prevRel)) : null;
  const counts = new Map(); const homes = new Map(); const out = [];
  const nowText = nowBj(); // 整轮检查用同一个「现在」，免得跨过整分时前后文件标准不一
  // 已跟踪文件才查「创建时间晚于首次进 git」：份数少逐份精查（--follow，每份一次 git），份数多先一趟粗筛
  const histFiles = repoRoot ? files.filter(f => f.status === 'M' && (f.repo || repoRoot) === repoRoot) : [];
  // 提交那一刻 accuracy 优先：60 份以内都逐份精查，超大范围才退粗筛
  const firstOf = histFiles.length ? (histFiles.length > 60 ? historyFirst(repoRoot) : followFirst(repoRoot)) : null;
  for (const f of files) {
    const repo = f.repo || repoRoot;
    let text;
    try {
      text = staged ? blobs.get(':' + f.rel) : null;
      if (text == null) text = readFileSync(f.abs, 'utf8');
    } catch (e) { out.push({ path: f.rel, status: f.status, ok: false, violations: [{ code: 'unreadable', line: 1, message: '读不了文件：' + e.message }], hints: [] }); continue; }
    const home = homeOf(f.abs, repo);
    if (home) homes.set(home.dir, home);
    const prevText = heads && isModified(f) ? heads.get('HEAD:' + f.prevRel) : null;
    let homeCount = null;
    if (f.isNew && home && UUID_RE.test(home.rowid)) {
      if (!counts.has(home.dir)) counts.set(home.dir, countFiles(home.dir));
      homeCount = counts.get(home.dir);
    }
    const firstCommit = firstOf && f.status === 'M' ? firstOf(f.rel) : null;
    let mtimeMs = NaN; try { mtimeMs = statSync(f.abs).mtimeMs; } catch { /* 文件不在盘上（比如只删没改）就不比 */ }
    const r = checkText(text, { abs: f.abs, rel: f.rel, isNew: f.isNew === true, enforceFilename: f.isNew !== null, home, roster, prevText, fileLimit, homeCount, nowText, firstCommit, mtimeMs });
    out.push({ path: f.rel, status: f.status, ok: r.violations.length === 0, violations: r.violations, hints: r.hints });
  }
  const res = { repo_root: repoRoot, staged, file_limit: staged ? fileLimit : null, checked: out.length, failed: out.filter(x => !x.ok).length, files: out, skipped };
  if (!staged && dirTargets.length && homes.size) res.outposts = outpostRows(homes, repoRoot, fileLimit, tmpCheck);
  return res;
}

// ---------- 一键修复 ----------
function parseTimeLoose(v) {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?/.exec(String(v).trim());
  if (!m) return null;
  const y = +m[1]; const mo = +m[2]; const d = +m[3];
  const real = new Date(Date.UTC(y, mo - 1, d));
  if (real.getUTCFullYear() !== y || real.getUTCMonth() !== mo - 1 || real.getUTCDate() !== d) return null;
  const date = `${y}-${pad(mo)}-${pad(d)}`;
  if (m[4] === undefined) return { date, minute: null };
  const hh = +m[4]; const mi = +m[5]; const tz = m[7];
  if (hh > 23 || mi > 59) return null;
  if (!tz || /^[+-]0?8:?00$/.test(tz)) return { date, minute: `${pad(hh)}:${pad(mi)}` };
  const offMin = (tz === 'Z' ? 0 : ((+tz.slice(1, 3)) * 60 + (tz[4] === ':' ? +tz.slice(5, 7) : +tz.slice(3, 5)))) * (tz[0] === '-' ? -1 : 1);
  const t = bjMinute(Date.UTC(y, mo - 1, d, hh, mi) - offMin * 60000);
  return { date: t.slice(0, 10), minute: t.slice(11) };
}

function cleanTitle(s) {
  s = s.replace(/\s+#+\s*$/, '').replace(/\*\*/g, '').trim();
  if (s.length > 40) {
    const cuts = ['（', '(', '｜', '|', ' — ', ' - ', '：', ': ', '·'].map(x => s.indexOf(x)).filter(i => i > 1 && i <= 40);
    if (cuts.length) s = s.slice(0, Math.min(...cuts)).trim();
  }
  return s.slice(0, 60);
}

// 取正文第一个一级标题当标题；cjkOnly 时只要带中文的，找不到返回空串
function firstTitle(text, p, { cjkOnly = false } = {}) {
  const src = text.slice(p.bom ? 1 : 0);
  const lines = p.closed ? splitLines(text.slice(p.bodyStart)) : splitLines(src);
  let fence = false; let first = '';
  for (const l of lines.slice(0, 80)) {
    if (/^\s*(```|~~~)/.test(l.text)) { fence = !fence; continue; }
    if (fence) continue;
    const m = /^#\s+(.+?)\s*$/.exec(l.text);
    if (!m) continue;
    const t = cleanTitle(m[1]);
    if (!t) continue;
    if (CJK_RE.test(t)) return t;
    if (!first) first = t;
  }
  return cjkOnly ? '' : first;
}

const yamlItem = (s) => (/^[^\s\[\]{},#'"%@`&*!|>-][^,:\[\]{}#]*$/.test(s) ? s : JSON.stringify(s));
const dominantEol = (text) => ((text.match(/\r\n/g) || []).length > (text.match(/(?<!\r)\n/g) || []).length ? '\r\n' : '\n');

function rebuildText(text, p, actions, addLines) {
  const eol = dominantEol(text);
  const src = p.bom ? text.slice(1) : text;
  const bom = p.bom ? '\uFEFF' : '';
  if (!p.has) {
    const sep = src.startsWith('\r') || src.startsWith('\n') ? '' : eol;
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

// 「创建时间晚于首次进 git」从提示改成拦的起点（北京时间；01 12-17 定，整改期限 12-20）
export const LATE_CTIME_BLOCK_FROM = process.env.FSJ_LATE_CTIME_BLOCK_FROM || '2026-12-21 00:00';
// 更新时间允许比盘上最后写入晚这么多（跨分钟那几秒的钟差）
const WRITE_TOLERANCE_MS = 60000;
// 文档头里的「YYYY-MM-DD HH:mm」换成时间戳（北京时间）
const bjMs = (minuteText) => Date.parse(minuteText + ':00+08:00');
// 逐份 --follow 查第一次进 git 的分钟（取全部提交里最早一条＝首次入库；跟着改名搬目录走，最准；每份一次 git 进程，约 0.3 秒）
function followFirst(repoRoot) {
  const cache = new Map();
  return (rel) => {
    if (!cache.has(rel)) {
      let first = "";
      const r = gitRun(repoRoot, ["-c", "core.quotepath=false", "log", "--follow", "--name-status", "--format=COMMIT%x09%aI", "--", rel]);
      if (r.status === 0) first = firstCommitTime(r.stdout.toString("utf8"), rel);
      cache.set(rel, first);
    }
    return cache.get(rel);
  };
}
// 从 --follow --name-status 的输出里找「沿改名链回溯到的第一次新增」那笔提交的时间（北京时间到分）。
// 从最新往旧走：改名（R）就把 current 换成旧路径继续回溯，遇到新增（A）就是首次入库；删除（D）断链为止。
// 不取「全部提交里最早一条」——默认相似度下小模板文件会误链到更早的别人（12-25 实测：notes-date 被链到初始提交）。
function firstCommitTime(logText, rel) {
  const lines = logText.split("\n");
  let cur = rel;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith("COMMIT\t")) continue;
    const iso = line.slice(7).trim();
    for (let j = i + 1; j < lines.length && !lines[j].startsWith("COMMIT"); j++) {
      const parts = lines[j].split("\t"); if (!parts[0] || !parts[0].trim()) continue;
      const st = parts[0][0];
      const dest = (st === "R" || st === "C") ? parts[2] : parts[1];
      if (dest !== cur) continue;
      if (st === "A" || st === "C") { const d = new Date(iso); return isNaN(d) ? "" : bjMinute(d.getTime()); }
      if (st === "D") return "";
      if (st === "R") { cur = parts[1]; break; }
    }
  }
  return "";
}
// 一趟读完全仓提交史查第一次进 git 的分钟（快，约 1 秒；对大改过的文件可能查晚，只会少报不会冤枉）
function historyFirst(repoRoot) {
  // 兜底：整仓一趟的粗筛（只在改动文件超过 60 份时用）；它认不出跨目录搬迁，只会把首次入库查晚——宁少报不冤枉
  const times = historyTimes(repoRoot);
  return (rel) => times(rel)[0] || '';
}

const EDIT_LABEL = {
  'identity:erp': '错表：ERP 成员表编号换成 HAP 用户表 UUID',
  'identity:placeholder': '身份号不是 UUID（拼音/工牌占位），换成据点主人的',
  'identity:owner': '身份号是别人的，换成据点主人的',
  'identity:missing': '补 user_rowid（据点主人）',
  'old_key:rename': '旧键 usr_rowid 改名为 user_rowid',
  'time:missing': '补上缺的时间',
  'time:date': '只写了日期的补成分钟',
  'time:precision': '时间改成精确到分',
  'time:unparsed': '认不出的时间写法重写',
  'time:swap': 'ctime 与 utime 写反，对调',
  'time:stale': '内容改了 utime 没动，更新到这次修改',
  'time:future': '时间写到了未来，改回真实时间',
  'time:after_write': '更新时间写到了最后写入之后，改回最后写入的那一分钟',
  'time:late_ctime': '创建时间写晚了，改回第一次进 git 的时间',
  'alias:missing': '补 aliases（取自一级标题）',
  'alias:add_cjk': 'aliases 里没有中文名，补一个（取自一级标题）',
  'dup:dup': '删掉重复的键',
  'dup:old_key': '删掉旧键 usr_rowid（已有 user_rowid）',
};
const editLabel = (x) => EDIT_LABEL[`${x.kind}:${x.why}`] || `${x.kind}:${x.why}`;

// 给一份文件定修法：能自动改的写进 edits，定不了的写进 manual，不该机器拍板的写进 held（整份不动）
export function planFix({ text, rel, abs, home, roster, gitTimes = null, fileTimes = null, prevText = null, nowText = nowBj(), allowOwnerRewrite = false, firstCommitOf = null, trackedRel = null, mtimeMs = NaN }) {
  const p = parseFrontmatter(text);
  const edits = []; const manual = []; const held = []; const covered = new Set();
  const note = (msg, codes = []) => { manual.push(msg); for (const c of codes) covered.add(c); };
  const unchanged = () => ({ text, edits: [], manual: uniq(manual), held, before_header: '', after_header: '' });
  if (p.has && !p.closed) { note('文档头没有收尾的 ---，不敢自动改，请手工补上收尾的 ---'); return unchanged(); }

  const actions = new Map(); const add = [];
  const keys = p.keys; const firstKey = (n) => keys.find(k => k.name === n);
  const rosterKnown = (id) => UUID_RE.test(id) && (!roster.count || roster.byRowid.has(id.toLowerCase()));
  const nameOf = (id) => { const m = roster.byRowid.get(String(id).toLowerCase()); return m ? (m.cn_name || m.user_rowid) : ''; };
  const homeId = home && UUID_RE.test(String(home.rowid || '')) ? String(home.rowid) : null;
  const isDecl = !!(home && home.declFile && abs && toPosix(resolve(home.declFile)).toLowerCase() === toPosix(resolve(abs)).toLowerCase());
  const ownerText = () => `文件在「${home.name}」据点里（主人${home.cn ? ' ' + home.cn : ''}）`;

  // ① 作者身份号：能确定的才改；跨人/历史转交、据点身份号没定的，机器不拍板
  const uk = firstKey('user_rowid'); const ok = firstKey('usr_rowid');
  const curRaw = uk ? String(uk.value ?? '').trim() : ''; const oldRaw = ok ? String(ok.value ?? '').trim() : '';
  const rawIds = [curRaw, oldRaw].filter(Boolean);
  const uuidId = rawIds.find(x => UUID_RE.test(x));
  let rowid = homeId; let idWhy = '';
  if (home && !homeId) {
    held.push({ kind: 'home_tbd', before: home.rowid || '(空)', after: home.rosterRowid || '', note: `${ownerText()}，据点 AGENTS.md 里的 user_rowid 还是「${home.rowid || '(空)'}」，据点身份号没定，这个据点的文件先不动` + (home.rosterRowid ? `（名单 config/teams.json 里该席位的号是 ${home.rosterRowid}：核实后先回填据点 AGENTS.md，再重跑修复）` : '') });
    return unchanged();
  }
  if (uuidId) {
    const low = uuidId.toLowerCase(); const erp = roster.byErp.get(low);
    if (erp) {
      const mapped = String(erp.user_rowid);
      if (!homeId || mapped.toLowerCase() === homeId.toLowerCase()) { rowid = mapped; idWhy = 'erp'; }
      else if (allowOwnerRewrite) { rowid = homeId; idWhy = 'owner'; }
      else { held.push({ kind: 'cross', before: uuidId, after: homeId, owner: home.cn || home.name, note: `${ownerText()}，文档头填的却是 ${nameOf(low) || '别人'} 的 ERP 成员表编号——可能是历史转交的旧文档，也可能只是照别人的头抄的；机器不乱改作者归属，请核对后再定` }); return unchanged(); }
    } else if (rosterKnown(uuidId)) {
      if (homeId && low !== homeId.toLowerCase() && !isDecl) {
        if (allowOwnerRewrite) rowid = homeId;
        else { held.push({ kind: 'cross', before: uuidId, after: homeId, owner: home.cn || home.name, note: `${ownerText()}，文档头写的却是 ${nameOf(low) || '别人'}的身份号——可能是历史转交的旧文档，也可能只是照别人的头抄的；机器不乱改作者归属，请核对后再定` }); return unchanged(); }
      } else rowid = uuidId;
    } else if (homeId && !isDecl) {
      if (allowOwnerRewrite) rowid = homeId;
      else { held.push({ kind: 'cross', before: uuidId, after: homeId, owner: home.cn || home.name, note: `${ownerText()}，文档头写的是成员名单外的身份号「${uuidId}」——可能是已离队同事或抄错的号；机器不乱改作者归属，请核对后再定` }); return unchanged(); }
    } else if (homeId) rowid = uuidId;
    else note(`现有的 user_rowid「${uuidId}」不在成员名单 config/teams.json 里（名单可能过期：先跑 fsj org build 刷新，或找 01 核实），文件又不在任何据点里，机器不乱改作者`, ['unknown_user_rowid']);
  } else if (rawIds.length && !homeId) {
    note(`身份号「${rawIds[0].slice(0, 40)}」不是 36 位 UUID，文件又不在任何据点里，定不了作者：请本人把${ok && !uk ? '旧键 usr_rowid 改名为 user_rowid，并' : ''}填自己的 36 位 UUID`, ['bad_user_rowid']);
  } else if (!homeId) {
    note('定不了作者身份号（不在据点里，文档里也没有可用的身份号），请本人补 user_rowid', ['missing_user_rowid']);
  }

  if (ok) {
    if (!uk && rowid) { actions.set(ok, { replace: `user_rowid: ${rowid}` }); edits.push({ kind: 'old_key', key: 'user_rowid', before: `usr_rowid: ${oldRaw}`, after: `user_rowid: ${rowid}`, why: 'rename' }); }
    else if (uk) { actions.set(ok, { drop: true }); edits.push({ kind: 'dup', key: 'usr_rowid', before: `usr_rowid: ${oldRaw}`, after: '(删掉，已有 user_rowid)', why: 'old_key' }); }
  }
  if (uk && rowid && curRaw !== rowid) {
    actions.set(uk, { replace: `user_rowid: ${rowid}` });
    edits.push({ kind: 'identity', key: 'user_rowid', before: curRaw, after: rowid, why: idWhy || (UUID_RE.test(curRaw) ? 'owner' : 'placeholder') });
  }
  if (!uk && !ok && rowid) { add.push(`user_rowid: ${rowid}`); edits.push({ kind: 'identity', key: 'user_rowid', before: '(缺)', after: rowid, why: 'missing' }); }

  // ② 时间：只认 Git 真实提交分钟（暂存模式用文件真实时间）；查不到的不编。
  // ctime 的证据一律用逐份 --follow 的首次入库（12-25 01 定死的口径）：整仓一趟的粗筛会在
  // 几百份同名模板之间串线、也会漏跨目录搬迁，只配当兜底
  const pool = gitTimes || [];
  const fc0 = trackedRel && firstCommitOf ? firstCommitOf(trackedRel) : '';
  const first = pool[0] || ''; const last = pool[pool.length - 1] || '';
  const ck = firstKey('ctime'); const ukk = firstKey('utime');
  const normTime = (name, k) => {
    const raw = k ? String(k.value ?? '').trim() : '';
    const loose = raw ? parseTimeLoose(raw) : null;
    if (loose && loose.minute) {
      if (TIME_RE.test(raw)) {
        if (raw > nowText) return fixFuture(name, raw);
        // 创建时间没写到未来、但比这份文件第一次进 git 还晚：改回第一次进 git 的分钟（逐份 --follow 查准）
        if (name === 'ctime' && trackedRel && firstCommitOf && (!first || raw > first)) { const fc = firstCommitOf(trackedRel); if (fc && raw > fc) return { text: fc, why: 'late_ctime' }; }
        return { text: raw };
      }
      const norm = `${loose.date} ${loose.minute}`;
      return norm <= nowText ? { text: norm, why: 'precision' } : fixFuture(name, raw);
    }
    if (loose && loose.date) {
      if (name === 'ctime') {
        if (fc0) return { text: fc0, why: 'date' };
        const onDate = pool.find(x => x.startsWith(loose.date));
        if (onDate) return { text: onDate, why: 'date' };
        if (!first || loose.date > last.slice(0, 10)) return { check: `ctime 只写了日期「${loose.date}」，比本仓库最后一次提交（${last || '查不到'}）还晚，对不上，请本人核对后写成「YYYY-MM-DD HH:mm」`, code: 'bad_ctime' };
        if (loose.date < first.slice(0, 10)) return { check: `ctime 只写了日期「${loose.date}」，比本仓库第一次提交（${first}）还早——像是旧仓迁来的老文档，那天的真实分钟查不到，机器不乱填，请本人补成「${loose.date} HH:mm」`, code: 'bad_ctime' };
        return { text: first, why: 'date' };
      }
      if (last && loose.date <= last.slice(0, 10)) return { text: last, why: 'date' };
      return { check: `utime 只写了日期「${loose.date}」，比本仓库最后一次提交（${last || '查不到'}）还晚，对不上，请本人核对后写成「YYYY-MM-DD HH:mm」`, code: 'bad_utime' };
    }
    const t = name === 'ctime' && fc0 ? fc0 : first ? (name === 'ctime' ? first : last) : fileTimes ? (name === 'ctime' ? fileTimes.birth : fileTimes.mtime) : '';
    if (!t) return { check: `补不了 ${name}（查不到提交记录），请本人补`, code: 'missing_' + name };
    return { text: t, why: raw ? 'unparsed' : 'missing' };
  };
  // 写到未来的时间怎么改回真实时间：utime 改成现在（改文档头本身就是一次修改）；ctime 只认查得到的更早真实时间（暂存模式看文件创建时间，否则看 Git 首次提交），查不到就留给本人
  const fixFuture = (name, raw) => {
    if (name === 'utime') return { text: nowText, why: 'future' };
    const ev = [fc0, first, fileTimes ? fileTimes.birth : ''].filter(x => x && x <= nowText).sort()[0];
    if (ev) return { text: ev, why: 'future' };
    return { check: `ctime 写着「${String(raw).slice(0, 40)}」，比现在（${nowText}）还晚，又查不到这份文件更早的真实时间，请本人核对后改成当前时刻或更早`, code: 'future_ctime' };
  };
  const ct = normTime('ctime', ck); const ut = normTime('utime', ukk);
  if (ct.check) note(ct.check, [ct.code]); if (ut.check) note(ut.check, [ut.code]);
  // 更新时间写到了「最后一次真正写入」之后：改回最后写入的那一分钟；创建时间比最后写入还晚的不可能，改回查得到的更早真实时间
  const mt = Number.isFinite(mtimeMs) ? bjMinute(Math.floor(mtimeMs / 60000) * 60000) : '';
  if (!ut.check && ut.text && mt && bjMs(ut.text) - mtimeMs > WRITE_TOLERANCE_MS) { ut.text = mt; ut.why = 'after_write'; }
  if (!ct.check && ct.text && mt && ct.text > mt) {
    ct.text = [firstCommitOf && trackedRel ? firstCommitOf(trackedRel) : '', first, fileTimes ? fileTimes.birth : ''].filter(x => x && x <= mt).sort()[0] || mt; ct.why = 'late_ctime';
  }
  let swapped = false;
  if (ck && ukk && ct.text && ut.text && TIME_RE.test(String(ck.value ?? '').trim()) && TIME_RE.test(String(ukk.value ?? '').trim()) && ct.text > ut.text) {
    [ct.text, ut.text] = [ut.text, ct.text]; swapped = true;
  }
  if (prevText != null && ukk && ut.text && !ut.check && normEol(text) !== normEol(prevText)) {
    const prevU = parseFrontmatter(prevText).keys.find(k => k.name === 'utime');
    const prevLoose = prevU ? parseTimeLoose(String(prevU.value ?? '')) : null;
    if (prevLoose && prevLoose.minute && ut.text === `${prevLoose.date} ${prevLoose.minute}`) { ut.text = nowText; ut.why = 'stale'; }
  }
  for (const [name, k, v] of [['ctime', ck, ct], ['utime', ukk, ut]]) {
    if (!v.text || v.check) continue;
    const cur = k ? String(k.value ?? '').trim() : '';
    if (v.text === cur) continue;
    if (!k) add.push(`${name}: ${v.text}`); else actions.set(k, { replace: `${name}: ${v.text}` });
    if (!swapped) edits.push({ kind: 'time', key: name, before: cur || '(缺)', after: v.text, why: v.why || 'precision' });
  }
  if (swapped) edits.push({ kind: 'time', key: 'ctime+utime', before: `ctime ${String(ck.value).trim()} / utime ${String(ukk.value).trim()}`, after: `ctime ${ct.text} / utime ${ut.text}`, why: 'swap' });

  // ③ aliases：缺的取一级标题；已有但没中文名的，从一级标题补一个中文的，原有的保留
  const al = firstKey('aliases');
  const declTitle = isDecl && home && home.cn ? `${home.cn}岗位宪法` : '';
  if (!al || !al.items.length) {
    const title = declTitle || firstTitle(text, p) || basename(rel).replace(/\.md$/i, '');
    if (CJK_RE.test(title)) {
      const line = `aliases: [${yamlItem(title)}]`;
      if (al) actions.set(al, { replace: line }); else add.push(line);
      edits.push({ kind: 'alias', key: 'aliases', before: al ? '(空)' : '(缺)', after: title, why: 'missing' });
    } else note(`缺中文名：一级标题和文件名里都没有中文（现在是「${title}」），请本人在 aliases 里写一个中文标题`, ['missing_aliases', 'empty_aliases', 'alias_not_chinese']);
  } else if (!al.items.some(x => CJK_RE.test(x))) {
    const title = declTitle || firstTitle(text, p, { cjkOnly: true });
    if (title) {
      const inline = /^\s*\[(.*)\]\s*(?:#.*)?$/.exec(al.raw);
      const line = inline ? `aliases: [${inline[1].trim().replace(/,\s*$/, '')}, ${yamlItem(title)}]` : `aliases: [${al.items.map(yamlItem).join(', ')}, ${yamlItem(title)}]`;
      actions.set(al, { replace: line });
      edits.push({ kind: 'alias', key: 'aliases', before: al.items.join('、'), after: [...al.items, title].join('、'), why: 'add_cjk' });
    } else note(`aliases「${al.items.join('、')}」里没有中文名，正文一级标题也找不到中文，请本人补一个中文标题`, ['alias_not_chinese']);
  }

  // ④ 重复键删多余的；键名不合规的机器猜不出该叫什么，留给人
  const seen = new Set();
  for (const k of keys) {
    if (k.name === 'usr_rowid') { seen.add(k.name); continue; }
    if (seen.has(k.name)) {
      if (k.children.length) note(`键「${k.name}」重复且带多行内容，请本人合并成一个`, ['dup_key']);
      else { actions.set(k, { drop: true }); edits.push({ kind: 'dup', key: k.name, before: `第 ${k.lineNo} 行多出一份 ${k.name}`, after: '(删掉，保留第一个)', why: 'dup' }); }
    }
    seen.add(k.name);
    if (!KEY_RE.test(k.name)) {
      const why = CJK_RE.test(k.name) ? '中文键名' : /\s/.test(k.name) ? '带空格' : '不是小写下划线';
      note(`键「${k.name}」是${why}，机器猜不出该叫什么，请本人改成小写下划线`, ['bad_key']);
    }
  }

  const next = rebuildText(text, p, actions, add);
  if (next === text) return unchanged();
  const before_header = p.has && p.closed ? text.slice(0, p.bodyStart) : '';
  const after_header = next.slice(0, next.length - (text.length - before_header.length));
  const fc = trackedRel && firstCommitOf ? firstCommitOf(trackedRel) : null;
  for (const x of checkText(next, { abs, rel, isNew: false, home, roster, firstCommit: fc, mtimeMs }).violations) if (!covered.has(x.code)) manual.push(x.message);
  return { text: next, edits, manual: uniq(manual), held, before_header, after_header };
}

function tallyEdits(entries) {
  const m = new Map();
  for (const e of entries) for (const x of e.edits) { const k = editLabel(x); m.set(k, (m.get(k) || 0) + 1); }
  return Object.fromEntries([...m.entries()].sort((a, b) => b[1] - a[1]));
}

const seatOf = (path) => { const m = /^(agents\/[^/]+\/[^/]+)\//.exec(path) || /^(agents\/[^/]+)\//.exec(path); return m ? m[1].split('/').pop() : path.includes('/') ? `公共区/${path.split('/')[0]}` : '公共区'; };
const codeText = (s) => '`' + String(s) + '`';

export function fixAll({ cwd = process.cwd(), staged = false, targets = [], rosterPath, apply = false, reportPath, summaryPath, withCross = false, repoRoot: rootHint = null, tmpCheck = false } = {}) {
  const roster = loadRoster(rosterPath);
  if (roster.error) throw new Error(`成员名单读不到（${roster.path}）：${roster.error}`);
  const { repoRoot, files, skipped: exempt, dirTargets } = collect({ cwd, staged, targets, repoRoot: rootHint });
  const seenRepos = new Set([repoRoot, ...files.map(f => f.repo)].filter(Boolean));
  for (const r of seenRepos) mergeRepoSeats(roster, r);
  const homeOf = createHomeResolver(roster);
  const dirtyByRepo = new Map(); const timesByRepo = new Map();
  const getDirty = (repo) => { if (!dirtyByRepo.has(repo)) dirtyByRepo.set(repo, dirtySet(repo)); return dirtyByRepo.get(repo); };
  const getTimes = (repo) => { if (!timesByRepo.has(repo)) timesByRepo.set(repo, historyTimes(repo)); return timesByRepo.get(repo); };
  const followsByRepo = new Map();
  const getFollow = (repo) => { if (!followsByRepo.has(repo)) followsByRepo.set(repo, followFirst(repo)); return followsByRepo.get(repo); };
  const blobs = staged ? readBlobs(repoRoot, files.map(f => ':' + f.rel)) : null;
  const prevFiles = staged ? files.filter(isModified) : [];
  const heads = prevFiles.length ? readBlobs(repoRoot, prevFiles.map(f => 'HEAD:' + f.prevRel)) : null;
  const entries = []; const skippedFix = []; const held = []; const homes = new Map();
  for (const f of files) {
    const repo = f.repo || repoRoot;
    const relPosix = toPosix(relative(repo || cwd, f.abs));
    let text = staged ? blobs.get(':' + f.rel) : null;
    if (text == null) { try { text = readFileSync(f.abs, 'utf8'); } catch (e) { skippedFix.push({ path: f.rel, reason: '读不了文件：' + e.message }); continue; } }
    if (!staged && repo && getDirty(repo).has(relPosix)) {
      skippedFix.push({ path: f.rel, reason: f.status === 'A' ? '还没进版本库的新文件（等本人提交时，安检门会让他顺手补）' : '有没提交的改动（本人正在改，不抢着动）' });
      continue;
    }
    const home = homeOf(f.abs, repo);
    if (home) homes.set(home.dir, home);
    const prevText = heads && isModified(f) ? heads.get('HEAD:' + f.prevRel) : null;
    const timesOf = staged || !repo ? null : getTimes(repo);
    // 已跟踪的文件才有「第一次进 git」可比（本次提交里的改名件、复制件算新件，不比）
    const trackedRel = repo && f.status === 'M' ? f.rel : null;
    const r = planFix({ text, rel: f.rel, abs: f.abs, home, roster, gitTimes: timesOf ? timesOf(f.rel) : [], fileTimes: staged || !repo ? fsTimes(f.abs) : null, prevText, allowOwnerRewrite: staged || withCross, firstCommitOf: trackedRel && repo ? getFollow(repo) : null, trackedRel, mtimeMs: (() => { try { return statSync(f.abs).mtimeMs; } catch { return NaN; } })() });
    if (r.held.length) { held.push({ path: f.rel, abs: f.abs, ...r.held[0] }); continue; }
    entries.push({ path: f.rel, abs: f.abs, before_header: r.before_header || '', after_header: r.after_header || '', changed: r.text !== text, edits: r.edits, manual: r.manual, text: r.text });
  }
  const changed = entries.filter(e => e.changed);
  if (apply) {
    for (const e of changed) writeFileSync(e.abs, e.text);
    if (staged && changed.length) {
      const r = gitRun(repoRoot, ['add', '--', ...changed.map(e => e.path)]);
      if (r.status !== 0) throw new Error('文件改好了但重新暂存失败，请手动 git add：' + r.stderr.toString().trim());
    }
  }
  const byKind = (k) => held.filter(h => h.kind === k).length;
  const manifest = {
    created_at: nowBj(), applied: apply, repo_root: repoRoot, staged,
    summary: {
      targets: entries.length, changed: changed.length, need_manual: entries.filter(e => e.manual.length).length,
      held_cross: byKind('cross'), held_home_tbd: byKind('home_tbd'), held_total: held.length,
      skipped: skippedFix.length, exempt: exempt.length,
      exempt_changed: changed.filter(e => repoRoot && exemptReason(e.abs, repoRoot)).length,
    },
    by_change: tallyEdits(changed),
    entries: changed.map(({ text, ...e }) => e),
    manual: entries.filter(e => e.manual.length).map(e => ({ path: e.path, notes: e.manual })),
    held, skipped: skippedFix, exempt,
  };
  if (!staged && dirTargets.length && homes.size) manifest.outposts = outpostRows(homes, repoRoot, FILE_LIMIT, tmpCheck);
  if (reportPath) { mkdirSync(dirname(resolve(reportPath)), { recursive: true }); writeFileSync(resolve(reportPath), JSON.stringify(manifest, null, 1) + '\n'); }
  if (summaryPath) { mkdirSync(dirname(resolve(summaryPath)), { recursive: true }); writeFileSync(resolve(summaryPath), summaryMarkdown(manifest, roster)); }
  return manifest;
}

// 复核单（给人看的 Markdown）：高危错填逐条列改前改后；跨人、据点身份没定、要本人处理的分开列
function summaryMarkdown(m, roster) {
  const s = m.summary; const changed = m.entries; const now = nowBj();
  let me = process.env.FSJ_ROWID && UUID_RE.test(process.env.FSJ_ROWID) ? process.env.FSJ_ROWID : '';
  if (!me) {
    const root = m.repo_root || repoRootOf(process.cwd());
    const home = root ? createHomeResolver(roster)(join(process.cwd(), 'x.md'), root) : null;
    if (home && UUID_RE.test(home.rowid)) me = home.rowid;
  }
  const L = [];
  if (me) L.push('---', `user_rowid: ${me}`, `ctime: ${now}`, `utime: ${now}`, 'aliases: [文档头存量修复复核单]', '---', '');
  L.push('# 文档头存量修复复核单', '');
  L.push(`> 仓库：${m.repo_root || '（不在 git 仓库里）'}｜生成时间：${m.created_at}｜${m.applied ? '**这是实跑后的清单**' : '**这是预演，没改任何文件**'}`, '');
  L.push('## 一、总览', '');
  L.push(`- 纳入修复范围 ${s.targets} 份：机器会改 ${s.changed} 份；改完仍有 ${s.need_manual} 份要本人处理（第六、七节）`);
  L.push(`- 不让机器拍板、整份没动：跨人/历史转交 ${s.held_cross} 份（第四节）、据点身份号没定 ${s.held_home_tbd} 份（第五节）`);
  L.push(`- 没碰：有未提交改动或还没入库 ${s.skipped} 份（第八节）`);
  L.push(`- 豁免区 ${s.exempt} 份（外部独立仓库、archive、tmp、.gitignore 排除的）不在范围内，**豁免区计划改动数 = ${s.exempt_changed}**`);
  L.push(`- 可撤销：实跑后执行 fsj check md --restore <清单.json>，按清单一字不差撤回`, '');

  const pick = (kind, why) => changed.flatMap(e => e.edits.filter(x => x.kind === kind && (!why || x.why === why)).map(x => ({ path: e.path, ...x })));
  const listSection = (title, rows, fmt) => {
    L.push(`### ${title}（${rows.length} 条）`, '');
    if (!rows.length) { L.push('（无）', ''); return; }
    for (const x of rows) L.push(`- ${x.path}：${fmt(x)}`);
    L.push('');
  };
  L.push('## 二、高危错填：改前 → 改后（机器自动改，逐条可核）', '');
  listSection('2.1 错表：ERP 成员档案表编号 → HAP 用户表 UUID', pick('identity', 'erp'), x => `${codeText(x.before)} → ${codeText(x.after)}`);
  listSection('2.2 身份号不是 UUID（拼音/工牌占位）→ 据点主人的 UUID', pick('identity', 'placeholder'), x => `${codeText(x.before)} → ${codeText(x.after)}`);
  listSection('2.3 旧键 usr_rowid → user_rowid', changed.flatMap(e => e.edits.filter(x => x.kind === 'old_key').map(x => ({ path: e.path, ...x }))), x => `${codeText(x.before)} → ${codeText(x.after)}`);
  listSection('2.4 时间带秒/带 T/带时区 → 精确到分', pick('time', 'precision'), x => `${x.key}：${codeText(x.before)} → ${codeText(x.after)}`);
  listSection('2.5 重复键删多余的', changed.flatMap(e => e.edits.filter(x => x.kind === 'dup').map(x => ({ path: e.path, ...x }))), x => `${codeText(x.before)} → ${x.after}`);

  const agg = new Map();
  for (const e of changed) {
    const seat = seatOf(e.path);
    const row = agg.get(seat) || { n: 0, c: {} };
    row.n++;
    for (const x of e.edits) {
      if (x.kind === 'identity' && x.why !== 'missing') continue;
      if (x.kind === 'old_key' || x.kind === 'dup' || (x.kind === 'time' && x.why === 'precision')) continue;
      const k = editLabel(x); row.c[k] = (row.c[k] || 0) + 1;
    }
    agg.set(seat, row);
  }
  const cols = uniq([...agg.values()].flatMap(r => Object.keys(r.c)));
  L.push('## 三、补缺与补分钟（量大、低风险，按据点聚合；逐条改前改后在清单.json 的 entries[].edits）', '');
  if (cols.length) {
    L.push('| 据点 | 改动文件数 | ' + cols.join(' | ') + '|', '|---|---|' + cols.map(() => '---').join('|') + '|');
    for (const [seat, row] of [...agg.entries()].sort((a, b) => b[1].n - a[1].n)) L.push(`| ${seat} | ${row.n} | ${cols.map(c => row.c[c] || '').join(' | ')} |`);
  } else L.push('（无）');
  L.push('');

  const heldSection = (title, kind) => {
    const rows = m.held.filter(h => h.kind === kind);
    L.push(`## ${title}（${rows.length} 份）`, '');
    if (!rows.length) { L.push('（无）', ''); return; }
    for (const x of rows) L.push(`- ${x.path}：${x.note}${x.after ? `（如核实应归据点主人，改成 ${codeText(x.after)}；执行时加 --with-cross 即可一次改掉）` : ''}`);
    L.push('');
  };
  heldSection('四、跨人/历史转交：单列待核，没改', 'cross');
  heldSection('五、据点身份号没定：没改', 'home_tbd');

  const timeNotes = []; const otherNotes = [];
  for (const x of m.manual) { (x.notes.every(n => /(ctime|utime)/.test(n)) ? timeNotes : otherNotes).push(x); }
  const noteSection = (title, rows) => {
    L.push(`## ${title}（${rows.length} 份）`, '');
    if (!rows.length) { L.push('（无）', ''); return; }
    for (const x of rows) L.push(`- ${x.path}：${x.notes.join('；')}`);
    L.push('');
  };
  noteSection('六、时间要本人核对（机器查不到真实分钟，没有乱填）', timeNotes);
  noteSection('七、改完仍需本人处理（中文键名、没有中文名、定不了作者等）', otherNotes);

  L.push(`## 八、没碰的文件（${m.skipped.length} 份）`, '');
  const byReason = new Map();
  for (const x of m.skipped) { const k = x.reason.replace(/（.*$/, ''); const arr = byReason.get(k) || []; arr.push(x.path); byReason.set(k, arr); }
  if (!m.skipped.length) L.push('（无）');
  for (const [k, arr] of byReason) { L.push(`- **${k}** ×${arr.length}`); for (const p of arr) L.push(`  - ${p}`); }
  L.push('');

  if (m.outposts && m.outposts.length) {
    const over = m.outposts.filter(o => o.over_limit); const tmp = m.outposts.filter(o => o.tmp_files > 0);
    L.push('## 九、据点体检（顺带扫出，不属于本次修复范围）', '');
    L.push(`- 超 ${FILE_LIMIT} 个文件的据点 ×${over.length}：` + (over.length ? over.map(o => `${o.name} ${o.files} 个`).join('、') : '无'));
    if (m.outposts.some(o => o.tmp_files != null)) L.push(`- workspace/tmp/ 有残留的据点 ×${tmp.length}：` + (tmp.length ? tmp.map(o => `${o.name} ${o.tmp_files} 个`).join('、') : '无'));
    L.push('');
  }
  return L.join('\n') + '\n';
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
    '"$NODE" "$FSJ" check md --staged --hook || exit 1',
    'if [ -f "scripts/global-skills-allowlist.json" ]; then "$NODE" "$FSJ" check skills || exit 1; fi',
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
function printOutposts(rows) {
  if (!rows || !rows.length) return;
  const over = rows.filter(o => o.over_limit);
  if (over.length) console.log(`⚠ 超 ${FILE_LIMIT} 个文件的据点 ×${over.length}（先归档整理、更新 doc-map.md，再往里新建文档）：` + over.map(o => `${o.name} ${o.files} 个`).join('、'));
  const tmp = rows.filter(o => o.tmp_files > 0);
  if (tmp.length) {
    console.log(`⚠ workspace/tmp/ 有残留的据点 ×${tmp.length}（任务做完当场清空）：`);
    for (const o of tmp) console.log(`    ${o.name}：${o.tmp_files} 个文件${o.tmp_examples.length ? '，如 ' + o.tmp_examples.join('、') : ''}`);
  }
}

function printCheck(res, { hook = false, json = false } = {}) {
  if (json) { console.log(JSON.stringify(res, null, 1)); return; }
  const bad = res.files.filter(f => !f.ok);
  const where = res.staged ? '本次暂存' : '指定范围';
  console.log(`【check md】查了${where}内 ${res.files.length} 份 .md：${res.files.length - bad.length} 份合规，${bad.length} 份不合规` + (res.skipped.length ? `，另有 ${res.skipped.length} 份在豁免范围（外部独立仓库 / archive / tmp / .gitignore 排除等）没查` : ''));
  if (bad.length && hook) console.log('✘ 提交被拦下：下面这些文档头不合规，改好再提交');
  // 提交时先把「暂时只提示不拦」的两条亮出来，让人知道以后会被拦
  if (hook) for (const f of res.files) for (const h of f.hints) if (h.code === 'late_ctime' || (h.code === 'utime_after_write' && process.platform !== 'win32')) console.log(`△（先提示不拦，${h.code === 'late_ctime' ? '12-21 起' : '实测后'}改拦）${f.path}  ${h.message}`);
  for (const f of bad) { console.log(`✘ ${f.path}`); for (const v of f.violations) console.log(`    第 ${v.line} 行  ${v.message}`); }
  if (!hook) for (const f of res.files) for (const h of f.hints) console.log(`△ ${f.path}  ${h.message}`);
  if (!hook) printOutposts(res.outposts);
  if (bad.length) console.log(hook ? '一键修并重新暂存：fsj check md --fix --staged' : '修法：fsj check md --fix <路径>（先加 --dry-run 看会改什么）');
}

function printFix(m, { json = false } = {}) {
  if (json) { console.log(JSON.stringify(m, null, 1)); return; }
  const s = m.summary;
  console.log(`【check md --fix】${m.applied ? '已修' : '预演（没改任何文件）'}｜目标 ${s.targets} 份：${m.applied ? '改了' : '会改'} ${s.changed} 份，改完仍需本人处理 ${s.need_manual} 份；不让机器拍板没动 ${s.held_total} 份（跨人/历史转交 ${s.held_cross}、据点身份号没定 ${s.held_home_tbd}）；跳过 ${s.skipped} 份`);
  for (const [k, n] of Object.entries(m.by_change)) console.log(`  · ${k} ×${n}`);
  const show = (title, rows, max = 12) => {
    if (!rows.length) return;
    console.log(`  ${title} ×${rows.length}：`);
    for (const x of rows.slice(0, max)) console.log(`    - ${x.path}：${(x.notes || [x.note]).join('；')}`);
    if (rows.length > max) console.log(`    … 其余 ${rows.length - max} 条见复核单 / 清单`);
  };
  show('跨人/历史转交，待核没动', m.held.filter(h => h.kind === 'cross'));
  show('据点身份号没定，没动', m.held.filter(h => h.kind === 'home_tbd'));
  show('需本人处理', m.manual);
  const byReason = new Map();
  for (const x of m.skipped) { const k = x.reason.replace(/（.*$/, ''); byReason.set(k, (byReason.get(k) || 0) + 1); }
  for (const [k, n] of byReason) console.log(`  - 跳过 ×${n}：${k}`);
  console.log(`  - 豁免区 ${s.exempt} 份不在范围内，计划改动数 ${s.exempt_changed}`);
  printOutposts(m.outposts);
  if (!m.applied) console.log('确认没问题后去掉 --dry-run 实跑；每份具体怎么改见 --summary 复核单.md / --report 清单.json');
}

const USAGE = `fsj check md — 文档头安检门
  fsj check md [--json]                 查当前目录下所有 .md（顺带报超 100 文件的据点）
  fsj check md <路径>... [--json]       查指定文件或目录
  fsj check md --staged [--json]        只查本次暂存的新增/改动 .md（提交前钩子用的就是它）
  fsj check md --tmp-check [路径]       同上，另外报各据点 workspace/tmp/ 残留
  fsj check md --fix [--dry-run] [--summary 复核单.md] [--report 清单.json] [--with-cross] [--staged | <路径>...]
                                         修文档头；不加 --staged 时只动「已提交且没有未提交改动」的文件
                                         跨人/历史转交的默认只列不改，核对无误后加 --with-cross 一起改
  fsj check md --restore <清单.json>    按清单撤销一次修复
  fsj check md --install-hook | --uninstall-hook [仓库路径]
规矩：.md 开头必须有 user_rowid / ctime / utime / aliases 四项，键名小写下划线，时间写成「2026-12-13 19:49」、不能晚于当前时刻、不能晚于这份文件最后一次真正写入的时间；
      已跟踪文件的创建时间不能晚于它第一次进 git 的时间（Windows 上 12-21 起拦，之前只提示）；
      外部独立仓库、archive/、tmp/、.gitignore 排除的不查；据点超过 100 个文件时不能再往里新建文档。`;

export async function run(argv, { json = false } = {}) {
  const has = (n) => argv.includes(n);
  if (has('--help') || has('-h')) { console.log(USAGE); return 0; }
  const valueOf = (n) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined; };
  const VALUE_OPTS = ['--report', '--restore', '--summary'];
  const paths = argv.filter((a, i) => !a.startsWith('--') && !VALUE_OPTS.includes(argv[i - 1]));
  // 钩子里 Git 就在仓库根目录跑，省掉一次「找仓库根」的进程
  const hook = has('--hook');
  const rootHint = hook && existsSync(join(process.cwd(), '.git')) ? process.cwd() : null;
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
      const rp = valueOf('--report'); const sp = valueOf('--summary');
      const m = fixAll({ targets: paths, staged: has('--staged'), apply: !has('--dry-run'), reportPath: rp, summaryPath: sp, withCross: has('--with-cross'), tmpCheck: has('--tmp-check'), repoRoot: rootHint });
      printFix(m, { json });
      if (!json) { if (rp) console.log(`  修复清单已存：${resolve(rp)}`); if (sp) console.log(`  复核单已存：${resolve(sp)}`); }
      return 0;
    }
    if (argv.some(a => ['--dry-run', '--report', '--summary', '--with-cross'].includes(a))) throw new Error('--dry-run / --report / --summary / --with-cross 要和 --fix 一起用');
    const res = checkAll({ targets: paths, staged: has('--staged'), tmpCheck: has('--tmp-check'), repoRoot: rootHint });
    printCheck(res, { hook, json });
    return res.failed ? 1 : 0;
  } catch (e) {
    console.error('✘ ' + e.message);
    if (!argv.length) console.error(USAGE);
    return 2;
  }
}
