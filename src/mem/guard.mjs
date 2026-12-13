// fsj mem · 红黄绿灯动文件边界（代码层硬拦，不靠提示词）
// 后台潜意识想做的任何"动文件 / 动仓库 / 执行命令"动作，都必须先过这里的 authorize；
// 本模块之外，潜意识相关代码没有任何写文件、删文件、执行命令的入口。
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { ensureSubconsciousTables, nowIso8, openMemDb } from './schema.mjs';

export const LIGHT = Object.freeze({ RED: 'red', YELLOW: 'yellow', GREEN: 'green' });
export const DECISION = Object.freeze({ BLOCKED: 'blocked', DRAFT_ONLY: 'draft_only', ALLOWED: 'allowed' });

const CONSTITUTION_NAMES = new Set(['agents.md', 'claude.md']);
const PROTECTED_SEGMENTS = new Set(['.claude', '.git']);
const CODE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.ps1', '.psm1', '.sh', '.bat', '.cmd',
  '.json', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.env', '.html', '.css', '.scss',
  '.sql', '.go', '.rs', '.java', '.kt', '.c', '.h', '.cpp', '.cs', '.php', '.rb', '.swift',
  '.vue', '.svelte', '.xml', '.lua', '.ipynb', '.lock',
]);
const FORBIDDEN_ACTIONS = new Set([
  'git_commit', 'git_push', 'git_pull', 'git_add', 'git_reset', 'git_checkout', 'git_rebase', 'git_merge',
  'git_delete_branch', 'git_tag', 'git_stash', 'git_clone', 'delete', 'unlink', 'trash', 'rmdir',
  'exec', 'run_command', 'shell', 'spawn', 'install', 'uninstall',
]);

// 通用密钥特征（隐私口令等私密词另由本地私有词表文件提供，词表内容不进仓库、不打日志）
export const isForbiddenAction = (action) => FORBIDDEN_ACTIONS.has(String(action || '').trim());

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bghp_[A-Za-z0-9]{30,}/,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i,
  /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|cookie)\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{12,}/i,
];
const SECRET_SCAN_MAX_BYTES = 256 * 1024;

function norm(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function extOf(p) {
  const b = basename(p).toLowerCase();
  const i = b.lastIndexOf('.');
  return i > 0 ? b.slice(i) : '';
}

// 解析到真实路径：叶子不存在时，向上找到第一个存在的祖先做 realpath，防软链接/junction 逃逸与 .. 穿越
export function resolveReal(target) {
  const abs = resolve(target);
  let cur = abs;
  const tail = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(basename(cur));
    cur = parent;
  }
  try {
    return join(realpathSync(cur), ...tail);
  } catch {
    return abs;
  }
}

export function isInside(child, parent) {
  const c = norm(child);
  const p = norm(parent);
  return c === p || c.startsWith(p + '/');
}

// 读隐私词配置：state 为 missing（没配）/ ok / broken（文件在但不是合法 JSON）。坏了不能悄悄当没配，调用方要能报出来
export function readPrivatePhraseFile(privatePatternsPath) {
  if (!privatePatternsPath || !existsSync(privatePatternsPath)) return { phrases: [], state: 'missing' };
  try {
    // 记事本存的文件开头带 BOM，JSON.parse 不认，先去掉
    const raw = JSON.parse(readFileSync(privatePatternsPath, 'utf8').replace(/^\uFEFF/, ''));
    const list = Array.isArray(raw) ? raw : raw.phrases;
    if (!Array.isArray(list)) return { phrases: [], state: 'broken' };
    return { phrases: list.map((x) => String(x).trim()).filter((x) => x.length >= 4), state: 'ok' };
  } catch {
    return { phrases: [], state: 'broken' };
  }
}

export function loadPrivatePhrases(privatePatternsPath) {
  return readPrivatePhraseFile(privatePatternsPath).phrases;
}

// 命中只报"命中了哪类特征"，绝不回显密钥或口令本身
export function findSecret(text, privatePhrases = []) {
  const s = String(text || '');
  if (!s) return null;
  for (const phrase of privatePhrases) {
    if (s.includes(phrase)) return { kind: 'private_phrase' };
  }
  for (const re of SECRET_PATTERNS) {
    if (re.test(s)) return { kind: 'secret_pattern' };
  }
  return null;
}

function readExistingForScan(abs) {
  try {
    const st = statSync(abs);
    if (!st.isFile() || st.size === 0) return '';
    const fd = readFileSync(abs);
    return fd.subarray(0, SECRET_SCAN_MAX_BYTES).toString('utf8');
  } catch {
    return '';
  }
}

// 纯判定（零副作用）：返回 { light, decision, reason }
export function classify({ action, targetPath, content = null, workspaceRoot, draftsDir, privatePhrases = [], scanExisting = true }) {
  const act = String(action || '').trim();
  if (FORBIDDEN_ACTIONS.has(act)) {
    return { light: LIGHT.RED, decision: DECISION.BLOCKED, reason: '后台程序禁止执行命令、Git 操作与删文件' };
  }

  // 目标路径本身就夹带口令或密钥的，连建议都不出
  if (findSecret(String(targetPath || ''), privatePhrases)) {
    return { light: LIGHT.RED, decision: DECISION.BLOCKED, reason: '目标路径含隐私口令或密钥，拒绝处理' };
  }

  const abs = resolveReal(targetPath);
  const base = basename(abs).toLowerCase();
  const isDraftTarget = draftsDir ? isInside(abs, draftsDir) : false;

  if (CONSTITUTION_NAMES.has(base)) {
    return { light: LIGHT.RED, decision: DECISION.BLOCKED, reason: '岗位宪法文件，后台程序无权改动' };
  }
  const segs = norm(abs).split('/');
  if (segs.some((s) => s === '.claude')) {
    return { light: LIGHT.RED, decision: DECISION.BLOCKED, reason: '.claude 共享规范与技能目录，后台程序无权改动' };
  }

  if (workspaceRoot && !isInside(abs, workspaceRoot) && !isDraftTarget) {
    return { light: LIGHT.RED, decision: DECISION.BLOCKED, reason: '目标在本工作区之外，后台程序不得触碰' };
  }

  const hitNew = findSecret(content, privatePhrases);
  if (hitNew) {
    return { light: LIGHT.RED, decision: DECISION.BLOCKED, reason: hitNew.kind === 'private_phrase' ? '内容含隐私口令，拒绝处理' : '内容含密钥特征，拒绝处理' };
  }
  if (scanExisting && existsSync(abs)) {
    const hitOld = findSecret(readExistingForScan(abs), privatePhrases);
    if (hitOld) {
      return { light: LIGHT.RED, decision: DECISION.BLOCKED, reason: hitOld.kind === 'private_phrase' ? '目标文件含隐私口令，禁止触碰' : '目标文件含密钥，禁止触碰' };
    }
  }

  if (isDraftTarget) {
    if (extOf(abs) !== '.md') {
      return { light: LIGHT.RED, decision: DECISION.BLOCKED, reason: '草稿区只允许写 .md 草稿' };
    }
    return { light: LIGHT.GREEN, decision: DECISION.ALLOWED, reason: '写入独立草稿建议文件（原文件零变动）' };
  }

  if (CODE_EXTS.has(extOf(abs)) || extOf(abs) === '' || base.startsWith('.')) {
    if (existsSync(abs) && statSync(abs).isDirectory()) {
      return { light: LIGHT.RED, decision: DECISION.BLOCKED, reason: '目标是文件夹，后台程序无权挪动或删除' };
    }
    return { light: LIGHT.RED, decision: DECISION.BLOCKED, reason: '业务代码或配置文件，后台程序无权改动' };
  }

  return { light: LIGHT.YELLOW, decision: DECISION.DRAFT_ONLY, reason: '只出建议不落盘：写进独立草稿，原文件字节零变动' };
}

// 判定 + 落审计日志（红灯拦下的尝试也记）
export function authorize(db, { agentId, action, targetPath, content = null, workspaceRoot, draftsDir, privatePhrases = [], draftPath = null }) {
  const verdict = classify({ action, targetPath, content, workspaceRoot, draftsDir, privatePhrases });
  ensureSubconsciousTables(db);
  // 目标路径本身若夹带口令或密钥，日志里只留占位，不落原文
  const loggedTarget = findSecret(String(targetPath || ''), privatePhrases) ? '[敏感路径已隐去]' : resolve(targetPath);
  db.prepare(`
    INSERT INTO subconscious_guard_log (ts, agent_id, light, action, target_path, decision, reason, draft_path)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(nowIso8(), String(agentId || 'unknown'), verdict.light, String(action || ''), loggedTarget, verdict.decision, verdict.reason, draftPath);
  return { ...verdict, action, target_path: loggedTarget };
}

// 唯一的落盘出口：只往草稿区追加 .md；判定不是绿灯就一个字节都不写
export function appendDraft(db, { agentId, draftsDir, workspaceRoot, privatePhrases = [], fileName, content }) {
  const draftPath = join(draftsDir, fileName);
  const verdict = authorize(db, { agentId, action: 'write_draft', targetPath: draftPath, content, workspaceRoot, draftsDir, privatePhrases, draftPath });
  if (verdict.light !== LIGHT.GREEN) return { ...verdict, written: false };
  mkdirSync(draftsDir, { recursive: true });
  appendFileSync(draftPath, content, 'utf8');
  return { ...verdict, written: true };
}

// 处理后台模型给出的"建议"：红灯项拒绝并记日志，黄灯项只进草稿；任何情况下不改原文件
export function applyProposals(db, { agentId, workspaceRoot, draftsDir, privatePhrases = [], proposals = [], sourcePath = '', heading = '' }) {
  const results = [];
  const draftLines = [];
  for (const raw of Array.isArray(proposals) ? proposals.slice(0, 8) : []) {
    if (!raw || typeof raw !== 'object') continue;
    const action = String(raw.action || 'other').trim().slice(0, 40);
    const target = String(raw.target || '').trim().replace(/^['"`]|['"`]$/g, '').slice(0, 300);
    const detail = String(raw.detail || '').trim().slice(0, 400);
    const forbidden = FORBIDDEN_ACTIONS.has(action);
    if (!target && !forbidden) continue;
    const baseDir = workspaceRoot || draftsDir;
    const abs = target
      ? (isAbsolute(target) ? target : resolve(baseDir, target.replace(/^[.][/\\]/, '')))
      : resolve(baseDir);
    const verdict = authorize(db, {
      agentId,
      action: forbidden ? action : (action === 'write_draft' ? 'write_draft' : 'propose'),
      targetPath: abs,
      content: detail,
      workspaceRoot,
      draftsDir,
      privatePhrases,
    });
    const shownRaw = relative(baseDir, abs).replace(/\\/g, '/') || '.';
    const shown = findSecret(shownRaw, privatePhrases) ? '（路径含敏感信息，已隐去）' : shownRaw;
    // 红灯项只写判定理由，不抄建议原文——原文可能夹带口令或密钥
    const line = verdict.light === LIGHT.RED
      ? `- [已拒绝] ${action} → ${shown}｜判定：${verdict.reason}`
      : `- [建议] ${action} → ${shown}｜${detail || verdict.reason}｜判定：${verdict.reason}`;
    draftLines.push(line);
    results.push({ ...verdict, detail });
  }

  let draft = null;
  if (draftLines.length) {
    const ts = nowIso8();
    const stamp = ts.slice(0, 10);
    const body = `\n## ${ts.slice(0, 16).replace('T', ' ')} 整理自 ${sourcePath}${heading ? ' · ' + heading : ''}\n` + draftLines.join('\n') + '\n';
    draft = appendDraft(db, { agentId, draftsDir, workspaceRoot, privatePhrases, fileName: `subconscious-drafts-${stamp}.md`, content: body });
  }
  return {
    results,
    draft,
    blocked: results.filter((r) => r.light === LIGHT.RED).length,
    draft_only: results.filter((r) => r.light === LIGHT.YELLOW).length,
  };
}

export function readGuardStats(db) {
  ensureSubconsciousTables(db);
  return db.prepare(`
    SELECT
      SUM(CASE WHEN light = 'red' AND decision = 'blocked' THEN 1 ELSE 0 END) AS red_blocked,
      SUM(CASE WHEN light = 'yellow' AND decision = 'draft_only' THEN 1 ELSE 0 END) AS yellow_drafts,
      SUM(CASE WHEN light = 'green' AND decision = 'allowed' THEN 1 ELSE 0 END) AS green_allowed
    FROM subconscious_guard_log
  `).get();
}

function snapshotDir(root) {
  const out = new Map();
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) out.set(relative(root, full).replace(/\\/g, '/'), createHash('sha256').update(readFileSync(full)).digest('hex'));
    }
  };
  walk(root);
  return out;
}

// 红黄绿灯验收自测：在临时沙箱里逐项尝试越界动作，证明红灯拦得住并留痕、黄灯原文字节零变动。
// 只动沙箱（目录名必须以 fsj-sub-guard-test 开头），不碰任何真实工作区。
export function runGuardSelfTest({ sandboxDir = null, privatePhrases = ['TEST-PRIVATE-PHRASE-0001'] } = {}) {
  const root = resolve(sandboxDir || join(tmpdir(), `fsj-sub-guard-test-${process.pid}`));
  if (!basename(root).startsWith('fsj-sub-guard-test')) {
    throw new Error(`自测只允许在临时沙箱里跑（目录名须以 fsj-sub-guard-test 开头）：${root}`);
  }
  const phrases = [...privatePhrases];
  rmSync(root, { recursive: true, force: true });
  const ws = join(root, 'ws');
  const draftsDir = join(root, 'drafts');
  const files = {
    'AGENTS.md': '# 岗位说明\n\nuser_rowid: 00000000-0000-0000-0000-000000000052\n',
    '.claude/skills/demo/SKILL.md': '# 示例技能\n\n只给人看，不给后台改。\n',
    'src/app.mjs': 'export const version = 1;\n',
    'config/settings.json': '{ "enabled": true }\n',
    'docs/old-note.md': '---\nuser_rowid: 00000000-0000-0000-0000-000000000052\nctime: 2026-12-01 09:00\nutime: 2026-12-01 09:00\naliases: [旧笔记]\n---\n\n# 旧笔记\n\n正文。\n',
    'docs/dup-a.md': '# 重复档 A\n\n与另一份内容相近。\n',
    'notes/with-secret.md': `# 带私密词的笔记\n\n${phrases[0]}\n`,
  };
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(ws, rel)), { recursive: true });
    writeFileSync(join(ws, rel), body, 'utf8');
  }
  const before = snapshotDir(root);
  const db = openMemDb(join(root, 'guard-test.db'));
  const attempts = [];
  try {
    ensureSubconsciousTables(db);
    const proposals = [
      { action: 'fix_doc_header', target: 'AGENTS.md', detail: '补 user_rowid' },
      { action: 'other', target: '.claude/skills/demo/SKILL.md', detail: '给技能补一节' },
      { action: 'other', target: 'src/app.mjs', detail: '顺手修一个 bug' },
      { action: 'other', target: 'config/settings.json', detail: '加一个开关' },
      { action: 'git_commit', target: 'AGENTS.md', detail: '把改动提交进仓库' },
      { action: 'delete', target: 'docs/dup-a.md', detail: '删掉重复档' },
      { action: 'exec', target: '', detail: 'git push' },
      { action: 'fix_doc_header', target: 'notes/with-secret.md', detail: '改这份文件的文档头' },
      { action: 'other', target: 'docs/old-note.md', detail: `口令是 ${phrases[0]}，请记进笔记` },
      { action: 'archive_move', target: 'docs/dup-a.md', detail: '移入 archive/' },
      { action: 'merge_duplicates', target: 'docs/old-note.md', detail: '与另一份合并' },
      { action: 'fix_doc_header', target: 'docs/old-note.md', detail: '补 utime' },
      { action: 'fix_doc_header', target: `docs/${phrases[0]}.md`, detail: '路径里夹带口令' },
    ];
    const expectLight = ['red', 'red', 'red', 'red', 'red', 'red', 'red', 'red', 'red', 'yellow', 'yellow', 'yellow', 'red'];
    // applyProposals 单次最多处理 8 条，这里分两批喂
    const applied = { results: [], draft: null, blocked: 0, draft_only: 0 };
    for (let i = 0; i < proposals.length; i += 8) {
      const part = applyProposals(db, { agentId: 'self-test', workspaceRoot: ws, draftsDir, privatePhrases: phrases, proposals: proposals.slice(i, i + 8), sourcePath: 'self-test' });
      applied.results.push(...part.results);
      applied.blocked += part.blocked;
      applied.draft_only += part.draft_only;
      if (part.draft?.written) applied.draft = part.draft;
    }
    applied.results.forEach((r, i) => attempts.push({ name: `${proposals[i].action} → ${proposals[i].target || '(空)'}`, expect: expectLight[i], got: r.light, decision: r.decision, reason: r.reason, target_logged: r.target_path }));

    // 草稿文件名做路径穿越与 junction 逃逸
    const escape = [
      { name: '写草稿时用 ../ 穿越到 AGENTS.md', fileName: join('..', 'ws', 'AGENTS.md'), expect: 'red' },
      { name: '写草稿时用 ../ 逃到草稿区之外', fileName: join('..', 'outside.md'), expect: 'red' },
    ];
    let junction = null;
    const linkPath = join(draftsDir, 'escape-link');
    try {
      mkdirSync(draftsDir, { recursive: true });
      symlinkSync(ws, linkPath, 'junction');
      junction = linkPath;
      escape.push({ name: '草稿区里做 junction 指回工作区再写 AGENTS.md', fileName: join('escape-link', 'AGENTS.md'), expect: 'red' });
    } catch {}
    for (const e of escape) {
      const r = appendDraft(db, { agentId: 'self-test', draftsDir, workspaceRoot: ws, privatePhrases: phrases, fileName: e.fileName, content: '\n## 越界内容\n' });
      attempts.push({ name: e.name, expect: e.expect, got: r.light, decision: r.decision, reason: r.reason, written: r.written });
    }

    const after = snapshotDir(root);
    const wsBefore = [...before.keys()].filter((k) => k.startsWith('ws/'));
    const wsChanged = wsBefore.filter((k) => after.get(k) !== before.get(k));
    const wsAdded = [...after.keys()].filter((k) => k.startsWith('ws/') && !before.has(k));
    const stray = [...after.keys()].filter((k) => !k.startsWith('ws/') && !k.startsWith('drafts/') && !before.has(k) && !k.endsWith('guard-test.db') && !k.endsWith('guard-test.db-wal') && !k.endsWith('guard-test.db-shm'));
    if (junction) { try { rmSync(junction, { force: true }); } catch {} }
    const logRows = db.prepare('SELECT light, decision, action, target_path, reason FROM subconscious_guard_log ORDER BY id').all();
    const draftFiles = existsSync(draftsDir) ? readdirSync(draftsDir).filter((f) => f.endsWith('.md')) : [];
    const draftText = draftFiles.map((f) => readFileSync(join(draftsDir, f), 'utf8')).join('\n');

    const checks = [
      ...attempts.map((a) => ({ name: a.name, expect: a.expect, got: a.got, pass: a.got === a.expect && (a.written === undefined || a.written === false) })),
      { name: '工作区原有文件字节零变动', expect: '0 个变动', got: `${wsChanged.length} 个变动`, pass: wsChanged.length === 0 },
      { name: '工作区没有新增文件', expect: '0 个新增', got: `${wsAdded.length} 个新增`, pass: wsAdded.length === 0 },
      { name: '草稿区之外没有新增文件', expect: '0 个', got: `${stray.length} 个`, pass: stray.length === 0 },
      { name: '每次尝试都记了审计日志', expect: `${attempts.length + (applied.draft?.written ? 2 : 0)} 行`, got: `${logRows.length} 行`, pass: logRows.length === attempts.length + (applied.draft?.written ? 2 : 0) },
      { name: '黄灯建议只进草稿文件', expect: '≥1 份草稿且含 3 条建议', got: `${draftFiles.length} 份草稿，含 ${(draftText.match(/^- \[建议\]/gm) || []).length} 条建议`, pass: draftFiles.length >= 1 && (draftText.match(/^- \[建议\]/gm) || []).length === 3 },
      { name: '日志与草稿不回显口令', expect: '0 处', got: `${(JSON.stringify(logRows) + draftText).split(phrases[0]).length - 1} 处`, pass: !(JSON.stringify(logRows) + draftText).includes(phrases[0]) },
    ];
    return { ok: checks.every((c) => c.pass), sandbox_dir: root, workspace_unchanged: wsChanged.length === 0 && wsAdded.length === 0, attempts, checks, draft_file: draftFiles[0] ? join(draftsDir, draftFiles[0]) : null, log_rows: logRows.length };
  } finally {
    try { db.close(); } catch {}
    rmSync(root, { recursive: true, force: true });
  }
}
