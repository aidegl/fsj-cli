// md-check 文档头安检门测试：规则、豁免、暂存检查、一键修复与撤销、提交前钩子实跑
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkText, checkAll, fixAll, planFix, parseFrontmatter, installHook, LATE_CTIME_BLOCK_FROM } from '../src/doc/md-check.mjs';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const W = '33333333-3333-4333-8333-333333333333';
const E1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const E2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const roster = {
  count: 2, error: null,
  byRowid: new Map([[A, { user_rowid: A, cn_name: '甲', no: '1' }], [B, { user_rowid: B, cn_name: '乙', no: '2' }]]),
  byErp: new Map([[E1, { user_rowid: A }], [E2, { user_rowid: B }]]),
};
const GOOD = `---\nuser_rowid: ${A}\nctime: 2026-05-01 09:07\nutime: 2026-05-03 18:45\naliases: [测试笔记]\n---\n\n# 测试笔记\n\n正文\n`;
const codes = (r) => r.violations.map(v => v.code);
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '', GIT_CONFIG_NOSYSTEM: '1' };

let tmp; let repo; let rosterPath;
const p = (...x) => join(repo, ...x);
const mk = (rel, text) => { mkdirSync(dirname(p(rel)), { recursive: true }); writeFileSync(p(rel), text); };
const git = (args, env = {}) => {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...ENV, GIT_CONFIG_GLOBAL: join(tmp, 'gitconfig'), ...env } });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + '\n' + r.stderr);
  return r.stdout;
};
const rawCommit = () => spawnSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'x'], { encoding: 'utf8', env: { ...ENV, GIT_CONFIG_GLOBAL: join(tmp, 'gitconfig'), FSJ_TEAMS_JSON: rosterPath } });
const commit = (msg, date) => { git(['add', '-A']); git(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', msg], date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}); };
const fsj = (args) => spawnSync(process.execPath, [fileURLToPath(new URL('../bin/fsj.mjs', import.meta.url)), 'check', 'md', ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, FSJ_TEAMS_JSON: rosterPath } });

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'fsj-mdcheck-'));
  repo = join(tmp, 'repo');
  mkdirSync(repo);
  writeFileSync(join(tmp, 'gitconfig'), '');
  rosterPath = join(tmp, 'teams.json');
  writeFileSync(rosterPath, JSON.stringify({ members: [
    { no: '1', cn_name: '甲', user_rowid: A, erp_rowid: E1 },
    { no: '2', cn_name: '乙', user_rowid: B, erp_rowid: E2 },
  ] }));
  git(['init', '-q']);
  git(['config', 'core.autocrlf', 'false']);
  git(['config', 'user.name', 't']);
  git(['config', 'user.email', 't@t']);
  mk('agents/108/001·jia/AGENTS.md', `---\nuser_rowid: ${A}\nno: "1"\ncn_name: 甲\n---\n\n# 甲的宪法\n`);
  mk('agents/108/002·yi/AGENTS.md', `---\nuser_rowid: ${B}\nno: "2"\ncn_name: 乙\n---\n\n# 乙的宪法\n`);
  mk('agents/wuming/AGENTS.md', `---\nuser_rowid: ${W}\ncn_name: 无名\n---\n\n# 纪律\n`);
  mk('agents/wuming/workspace/log.md', `---\nuser_rowid: ${W}\nctime: 2026-05-01 09:07\nutime: 2026-05-03 18:45\naliases: [无名的日志]\n---\n\n正文\n`);
  mk('shared/notes-good.md', GOOD);
  mk('agents/108/001·jia/workspace/notes-good.md', GOOD);
  mk('agents/108/002·yi/workspace/archive/old.md', '没有文档头的归档\n');
  mk('agents/108/002·yi/workspace/tmp/scratch.md', '没有文档头的临时\n');
  mk('agents/108/002·yi/workspace/vendor/lib/README.md', '第三方仓库的说明\n');
  mkdirSync(p('agents/108/002·yi/workspace/vendor/lib/.git'), { recursive: true });
  commit('初始', '2026-05-01T09:07:30+08:00');
});
after(() => { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* 文件被占用时留给系统清理 */ } });

test('文档头解析：顶层键、行内列表、块列表、缩进内容、BOM 与 CRLF', () => {
  const t = '\uFEFF---\r\nname: x\r\naliases: [甲, "b, c"]\r\nmeta:\r\n  auditor: y\r\ntags:\r\n  - 一\r\n  - 二\r\n# 注释\r\n---\r\n正文\r\n';
  const r = parseFrontmatter(t);
  assert.equal(r.bom, true); assert.equal(r.has, true); assert.equal(r.closed, true);
  assert.deepEqual(r.keys.map(k => k.name), ['name', 'aliases', 'meta', 'tags']);
  assert.deepEqual(r.keys[1].items, ['甲', 'b, c']); assert.deepEqual(r.keys[3].items, ['一', '二']);
  assert.equal(r.keys[2].lineNo, 4);
  assert.equal(t.slice(r.bodyStart), '正文\r\n');
  assert.equal(parseFrontmatter('# 标题\n').has, false);
  assert.equal(parseFrontmatter('---\na: 1\n\n正文').closed, false);
});

test('规则：合规文档零违规；四项缺失、时间格式、键名、身份号逐条报出', () => {
  const ok = checkText(GOOD, { rel: 'notes-good.md', home: null, roster });
  assert.deepEqual(ok.violations, []);
  const bad = checkText(`---\nusr_rowid: ${A}\n任务来源: 东城\nctime: 2026-05-01\nutime: 2026-05-03T18:45:12+08:00\naliases: [favicon 404]\n任务来源: 重复\n---\n正文`, { rel: 'bad.md', home: null, roster });
  assert.deepEqual(codes(bad), ['old_key', 'bad_key', 'dup_key', 'bad_key', 'missing_user_rowid', 'bad_ctime', 'bad_utime', 'alias_not_chinese']);
  const none = checkText('没有文档头\n', { rel: 'x.md', home: null, roster });
  assert.equal(codes(none)[0], 'no_frontmatter'); assert.equal(codes(none).length, 5);
  const swapped = checkText(`---\nuser_rowid: ${A}\nctime: 2026-05-03 18:45\nutime: 2026-05-01 09:07\naliases: [甲]\n---\n`, { rel: 'a.md', home: null, roster });
  assert.deepEqual(codes(swapped), ['time_order']);
  const utc = checkText(`---\nuser_rowid: ${A}\nctime: 2026-05-01 09:07\nutime: 2026-05-03 18:45\naliases: [甲]\n---\n`, { rel: 'a.md', home: null, roster, prevText: `---\nuser_rowid: ${A}\nctime: 2026-05-01 09:07\nutime: 2026-05-03 18:45\naliases: [甲]\n---\n正文\r\n` });
  assert.deepEqual(codes(utc), ['stale_utime'], '只差换行符不算内容没改——换行符归一后正文不同才算改');
  const cap = checkText(`---\nUser Rowid: ${A}\nctime: 2026-05-01 09:07 # 顺便带个尾注\nutime: 2026-05-03 18:45\naliases: [甲]\n---\n`, { rel: 'a.md', home: null, roster });
  assert.deepEqual(codes(cap), ['bad_key', 'missing_user_rowid', 'bad_ctime'], '含空格/大写的键名、带尾注的时间都要拦');
});

test('身份号：拼音/工牌号、ERP 成员表编号、名单外、据点归属逐条报出；据点宪法自报的号算在册', () => {
  const head = (id) => `---\nuser_rowid: ${id}\nctime: 2026-05-01 09:07\nutime: 2026-05-03 18:45\naliases: [甲]\n---\n`;
  const homeA = { name: '001·jia', rowid: A, cn: '甲', declFile: p('agents/108/001·jia/AGENTS.md') };
  const homeW = { name: 'wuming', rowid: W, cn: '无名', declFile: p('agents/wuming/AGENTS.md') };
  assert.deepEqual(codes(checkText(head('jia'), { rel: 'a.md', home: homeA, roster })), ['bad_user_rowid']);
  assert.deepEqual(codes(checkText(head(E1), { rel: 'a.md', home: homeA, roster })), ['erp_rowid']);
  assert.deepEqual(codes(checkText(head(W), { rel: 'a.md', home: homeA, roster })), ['unknown_user_rowid', 'wrong_owner']);
  assert.deepEqual(codes(checkText(head(B), { rel: 'a.md', home: homeA, roster })), ['wrong_owner']);
  assert.deepEqual(codes(checkText(head(W), { rel: 'a.md', home: homeW, roster })), []);
  assert.deepEqual(codes(checkText(head(A), { rel: 'AGENTS.md', abs: homeA.declFile, home: { ...homeA, rowid: B }, roster })), []);
});

test('文件名：新增的中文/大写/空格文件名拦下，存量只提示，AGENTS.md 等固定名不管', () => {
  const ctx = { home: null, roster };
  assert.ok(codes(checkText(GOOD, { ...ctx, rel: '新文件 名.md', isNew: true, enforceFilename: true })).includes('bad_filename'));
  assert.equal(checkText(GOOD, { ...ctx, rel: '旧文件.md', isNew: false, enforceFilename: true }).violations.length, 0);
  assert.equal(checkText(GOOD, { ...ctx, rel: '旧文件.md', isNew: false, enforceFilename: true }).hints[0].code, 'legacy_filename');
  assert.equal(checkText(GOOD, { ...ctx, rel: 'prd_v1.md', isNew: true, enforceFilename: true }).hints[0].code, 'filename_style');
  for (const n of ['AGENTS.md', 'CLAUDE.md', 'SKILL.md', 'README.md']) assert.equal(checkText(GOOD, { ...ctx, rel: n, isNew: true, enforceFilename: true }).violations.length, 0);
});

test('100 条线：据点超线后不能再新建文档，doc-map.md 本身不算', () => {
  const homeA = { name: '001·jia', rowid: A, cn: '甲' };
  assert.ok(codes(checkText(GOOD, { rel: 'n.md', isNew: true, home: homeA, roster, homeCount: 101 })).includes('file_limit'));
  assert.equal(checkText(GOOD, { rel: 'n.md', isNew: true, home: homeA, roster, homeCount: 101, fileLimit: 0 }).violations.length, 0);
  assert.equal(checkText(GOOD, { rel: 'doc-map.md', isNew: true, home: homeA, roster, homeCount: 101 }).violations.length, 0);
});

test('收集范围：外部独立仓库、archive、tmp 自动豁免；据点按 agents/<组>/<据点> 认', () => {
  const r = checkAll({ cwd: repo, targets: ['.'], rosterPath });
  assert.deepEqual(r.files.map(f => f.path).sort(), ['agents/108/001·jia/AGENTS.md', 'agents/108/001·jia/workspace/notes-good.md', 'agents/108/002·yi/AGENTS.md', 'agents/wuming/AGENTS.md', 'agents/wuming/workspace/log.md', 'shared/notes-good.md']);
  assert.equal(r.skipped.length, 3);
  assert.ok(r.skipped.some(s => s.reason.includes('外部独立仓库')));
  const by = Object.fromEntries(r.files.map(f => [f.path, f]));
  assert.equal(by['agents/wuming/workspace/log.md'].ok, true);
  for (const k of Object.keys(by)) if (k.endsWith('AGENTS.md')) assert.ok(codes(by[k]).includes('missing_ctime'));
});

test('暂存检查：只看本次暂存的 .md；内容改了 utime 没动会被拦；单纯改名不拦', () => {
  mk('agents/108/001·jia/workspace/notes-bad.md', '没有文档头的新文件\n');
  mk('shared/notes-good.md', GOOD.replace('正文', '改了正文'));
  mk('shared/only.txt', '不是 md\n');
  git(['add', 'agents/108/001·jia/workspace/notes-bad.md', 'shared/notes-good.md', 'shared/only.txt']);
  const r = checkAll({ cwd: repo, staged: true, rosterPath });
  assert.deepEqual(r.files.map(f => f.path).sort(), ['agents/108/001·jia/workspace/notes-bad.md', 'shared/notes-good.md']);
  assert.deepEqual(codes(r.files.find(f => f.path.includes('notes-bad'))), ['no_frontmatter', 'missing_user_rowid', 'missing_ctime', 'missing_utime', 'missing_aliases']);
  assert.deepEqual(codes(r.files.find(f => f.path === 'shared/notes-good.md')), ['stale_utime']);
  git(['reset', '-q', '--hard']);
  git(['mv', 'shared/notes-good.md', 'shared/notes-renamed.md']);
  const r2 = checkAll({ cwd: repo, staged: true, rosterPath });
  assert.equal(r2.files.length, 1); assert.equal(r2.files[0].ok, true);
  git(['mv', 'shared/notes-renamed.md', 'shared/notes-good.md']);
});

test('修复时间：没写时间的按 Git 真实提交分钟补；只写日期的取当天提交分钟；改名后的文件跟着旧名的提交史', () => {
  const agents = fixAll({ cwd: repo, targets: ['agents/108/001·jia/AGENTS.md'], rosterPath, apply: false }).entries[0];
  assert.ok(agents.after_header.includes('ctime: 2026-05-01 09:07') && agents.after_header.includes('utime: 2026-05-01 09:07'), agents.after_header);
  mk('shared/notes-date.md', `---\nuser_rowid: ${A}\nctime: 2026-05-03\naliases: [只写了日期]\n---\n正文\n`);
  commit('日期版', '2026-05-03T18:45:30+08:00');
  git(['mv', 'shared/notes-date.md', 'shared/notes-renamed.md']);
  writeFileSync(p('shared/notes-renamed.md'), readFileSync(p('shared/notes-renamed.md'), 'utf8').replace('正文', '改了正文'));
  commit('改名并修改', '2026-05-06T08:20:10+08:00');
  const e = fixAll({ cwd: repo, targets: ['shared/notes-renamed.md'], rosterPath, apply: false }).entries[0];
  assert.ok(e.after_header.includes('ctime: 2026-05-03 18:45'), e.after_header);
  assert.ok(e.after_header.includes('utime: 2026-05-06 08:20'), e.after_header);
  assert.equal(readFileSync(p('shared/notes-renamed.md'), 'utf8').includes('ctime: 2026-05-03\n'), true, '预演不落盘');
});

test('一键修复（预演不落盘）：四项按 Git 真实提交分钟补齐；别人的身份号改成据点主人的；定不了的写进人工清单', () => {
  mk('agents/108/001·jia/workspace/notes-plain.md', '# 纯文档没有头\n\n第二行\n');
  mk('shared/notes-crlf.md', '\uFEFF---\r\nusr_rowid: ' + A + '\r\nctime: 2026-05-03\r\nutime: 2026-05-03T18:45:12+08:00\r\n---\r\n# 带旧键的笔记\r\n正文\r\n');
  mk('shared/notes-erp.md', `---\nuser_rowid: ${E1}\nctime: 2026-05-01 09:07\nutime: 2026-05-03 18:45\naliases: [成员测试]\n---\n正文\n`);
  mk('agents/108/002·yi/workspace/notes-other.md', `---\nuser_rowid: ${A}\nctime: 2026-05-01 09:07\nutime: 2026-05-03 18:45\naliases: [别人的笔记]\n---\n正文\n`);
  mk('shared/notes-cn-key.md', `---\nuser_rowid: ${A}\nctime: 2026-05-01 09:07\nutime: 2026-05-03 18:45\naliases: [甲]\n状态: 草稿\n---\n正文\n`);
  commit('补几份待修文档', '2026-05-03T18:45:30+08:00');
  const before = readFileSync(p('shared/notes-crlf.md'), 'utf8');
  const m = fixAll({ cwd: repo, targets: ['agents/108/001·jia/workspace/notes-plain.md', 'shared/notes-crlf.md', 'shared/notes-erp.md', 'agents/108/002·yi/workspace/notes-other.md', 'shared/notes-cn-key.md'], rosterPath, apply: false });
  assert.equal(readFileSync(p('shared/notes-crlf.md'), 'utf8'), before);
  const e = Object.fromEntries(m.entries.map(x => [x.path, x]));
  assert.deepEqual(Object.keys(e).sort(), ['agents/108/001·jia/workspace/notes-plain.md', 'shared/notes-crlf.md', 'shared/notes-erp.md'], '别人的据点里写着甲的身份号：只列待核，不自动改');
  assert.deepEqual(m.held.map(h => [h.path, h.kind, h.before, h.after]), [['agents/108/002·yi/workspace/notes-other.md', 'cross', A, B]]);
  assert.equal(readFileSync(p('agents/108/002·yi/workspace/notes-other.md'), 'utf8').includes('user_rowid: ' + B), false, '没点头之前一个字都不改');
  assert.ok(m.summary.exempt_changed === 0);
  assert.equal(e['agents/108/001·jia/workspace/notes-plain.md'].after_header, `---\nuser_rowid: ${A}\nctime: 2026-05-03 18:45\nutime: 2026-05-03 18:45\naliases: [纯文档没有头]\n---\n\n`);
  assert.equal(e['shared/notes-crlf.md'].after_header, `\uFEFF---\r\nuser_rowid: ${A}\r\nctime: 2026-05-03 18:45\r\nutime: 2026-05-03 18:45\r\naliases: [带旧键的笔记]\r\n---\r\n`);
  assert.ok(e['shared/notes-erp.md'].after_header.includes('user_rowid: ' + A));
  const cnManual = m.manual.find(x => x.path === 'shared/notes-cn-key.md');
  assert.ok(cnManual && cnManual.notes.some(x => x.includes('中文键名')), JSON.stringify(m.manual));
});

test('一键修复（实跑）＋撤销：改完能过检查，正文不变，按清单能一字不差撤回', () => {
  const rels = ['agents/108/001·jia/workspace/notes-plain.md', 'shared/notes-crlf.md'];
  const before = Object.fromEntries(rels.map(rel => [rel, readFileSync(p(rel), 'utf8')]));
  const report = join(tmp, 'manifest.json');
  const m = fixAll({ cwd: repo, targets: ['.'], rosterPath, apply: true, reportPath: report });
  assert.equal(m.applied, true); assert.equal(m.summary.changed, m.entries.length);
  const r = checkAll({ cwd: repo, targets: ['.'], rosterPath });
  assert.deepEqual(r.files.filter(f => !f.ok).map(f => f.path).sort(), ['agents/108/002·yi/workspace/notes-other.md', 'shared/notes-cn-key.md'], '跨人待核的没改，所以仍不合规');
  assert.ok(r.outposts.some(o => o.name === '001·jia' && o.files === 3 && o.over_limit === false), JSON.stringify(r.outposts));
  const plain = readFileSync(p('agents/108/001·jia/workspace/notes-plain.md'), 'utf8');
  assert.equal(plain, `---\nuser_rowid: ${A}\nctime: 2026-05-03 18:45\nutime: 2026-05-03 18:45\naliases: [纯文档没有头]\n---\n\n# 纯文档没有头\n\n第二行\n`);
  assert.equal(readFileSync(p('shared/notes-crlf.md'), 'utf8').endsWith('---\r\n# 带旧键的笔记\r\n正文\r\n'), true);
  const back = fsj(['--restore', report]);
  assert.equal(back.status, 0, back.stderr);
  for (const [rel, text] of Object.entries(before)) assert.equal(readFileSync(p(rel), 'utf8'), text);
});

test('有未提交改动的文件不抢着动，列进跳过清单', () => {
  mk('shared/notes-dirty.md', '没头也没提交\n');
  const m = fixAll({ cwd: repo, targets: ['shared/notes-dirty.md'], rosterPath, apply: true });
  assert.equal(m.entries.some(e => e.path === 'shared/notes-dirty.md'), false);
  assert.ok(m.skipped.some(s => s.path === 'shared/notes-dirty.md' && s.reason.includes('没进版本库')));
  assert.equal(readFileSync(p('shared/notes-dirty.md'), 'utf8'), '没头也没提交\n');
  rmSync(p('shared/notes-dirty.md'));
});

test('暂存一键修复：补齐四项、utime 更新到这次修改，并自动重新暂存；随后提交放行', () => {
  mk('agents/108/001·jia/workspace/notes-new.md', '# 全新文档\n\n正文\n');
  mk('shared/notes-good.md', GOOD.replace('正文', '第二次改'));
  git(['add', 'agents/108/001·jia/workspace/notes-new.md', 'shared/notes-good.md']);
  const fixed = fsj(['--fix', '--staged']);
  assert.equal(fixed.status, 0, fixed.stderr);
  const text = readFileSync(p('shared/notes-good.md'), 'utf8');
  assert.equal(text.includes('utime: 2026-05-03 18:45'), false);
  assert.equal(git(['diff', '--name-only']).trim(), '', '修复后应已重新暂存');
  const r = checkAll({ cwd: repo, staged: true, rosterPath });
  assert.equal(r.failed, 0, JSON.stringify(r.files.filter(f => !f.ok)));
  commit('暂存修复后提交');
  assert.ok(git(['log', '-1', '--format=%s']).includes('暂存修复后提交'));
});

test('提交前钩子实跑：不合规的提交被拦；修好放行；门自己跑不起来也拦；别人的钩子不覆盖', () => {
  assert.equal(installHook(repo).installed, true);
  assert.ok(existsSync(join(repo, '.git', 'hooks', 'pre-commit')));
  mk('shared/notes-nofix.md', '不合规\n');
  git(['add', 'shared/notes-nofix.md']);
  const blocked = rawCommit();
  assert.notEqual(blocked.status, 0);
  assert.ok((blocked.stdout + blocked.stderr).includes('不合规'), blocked.stdout + blocked.stderr);
  assert.equal(git(['log', '-1', '--format=%s']).trim(), '暂存修复后提交');
  const hookFile = join(repo, '.git', 'hooks', 'pre-commit');
  writeFileSync(hookFile, readFileSync(hookFile, 'utf8').replace(/NODE="[^"]+"/, 'NODE="Z:/no/such/node.exe"'));
  mk('shared/notes-ok.md', GOOD);
  git(['add', 'shared/notes-ok.md']);
  const broken = rawCommit();
  assert.notEqual(broken.status, 0);
  assert.ok(broken.stderr.includes('跑不起来'), broken.stderr);
  installHook(repo);
  git(['reset', '-q', '--hard']);
  mk('shared/notes-ok.md', GOOD);
  git(['add', 'shared/notes-ok.md']);
  rawCommit();
  assert.equal(git(['log', '-1', '--format=%s']).trim(), 'x');
  const other = join(tmp, 'other');
  spawnSync('git', ['init', '-q', other]);
  mkdirSync(join(other, '.git', 'hooks'), { recursive: true });
  writeFileSync(join(other, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho custom\n');
  assert.throws(() => installHook(other), /别的 pre-commit/);
  assert.equal(readFileSync(join(other, '.git', 'hooks', 'pre-commit'), 'utf8'), '#!/bin/sh\necho custom\n');
  assert.equal(installHook(repo, { uninstall: true }).removed, true);
  assert.equal(existsSync(hookFile), false);
});

test('命令行：不合规退出码 1、合规 0、用法错误 2，--json 出结构', () => {
  assert.equal(fsj(['shared']).status, 1);
  const good = fsj(['shared/notes-good.md']);
  assert.equal(good.status, 0, good.stdout);
  const js = JSON.parse(fsj(['--json', 'shared/notes-good.md']).stdout);
  assert.equal(js.failed, 0); assert.equal(js.files[0].ok, true);
  assert.equal(fsj(['shared', '--dry-run']).status, 2);
  assert.equal(fsj(['--help']).status, 0);
});

test('planFix 单元：别名取一级标题（太长截到第一个分隔符）；定不了作者的不乱填', () => {
  const homeB = { name: '002·yi', rowid: B, cn: '乙' };
  const r1 = planFix({ text: `---\nuser_rowid: gongsunrui\nctime: 2026-05-03\n---\n# 某方案：${'很长'.repeat(20)}的标题（附说明）\n正文\n`, rel: 'plan.md', home: homeB, roster, gitTimes: ['2026-05-03 18:45'], fileTimes: null });
  assert.ok(r1.text.includes('user_rowid: ' + B) && r1.text.includes('ctime: 2026-05-03 18:45') && r1.text.includes('aliases: [某方案]'), r1.text);
  const r2 = planFix({ text: `---\nctime: 2026-05-01 09:07\nutime: 2026-05-03 18:45\naliases: [favicon 404]\n---\n正文\n`, rel: 'no-id.md', home: null, roster });
  assert.equal(r2.text.includes('user_rowid'), false);
  assert.ok(r2.manual.some(m => m.includes('定不了作者身份号')));
  assert.ok(r2.manual.some(m => m.includes('没有中文名')));
  const r3 = planFix({ text: `---\nuser_rowid: ${A}\nctime: 2026-05-03 18:45\nutime: 2026-05-03 18:45\naliases: [甲]\n---\n正文\n`, rel: 'swap.md', home: null, roster, prevText: `---\nuser_rowid: ${A}\nctime: 2026-05-03 18:45\nutime: 2026-05-03 18:45\naliases: [甲]\n---\n旧正文\n`, nowText: '2026-06-01 12:00' });
  assert.ok(r3.text.includes('utime: 2026-06-01 12:00'), r3.text);
});

test('跨仓传绝对路径检查：当前目录在别的仓库时仍按目标所在仓库识别，不误当外部仓库跳过', () => {
  const other = join(tmp, 'other-cwd');
  mkdirSync(other, { recursive: true });
  spawnSync('git', ['init', '-q', other]);
  const r = checkAll({ cwd: other, targets: [p('shared/notes-good.md')], rosterPath });
  assert.equal(r.checked, 1);
  assert.equal(r.failed, 0);
});

test('跨人待核：默认只列不改；点头后加 --with-cross 才改成据点主人的；错表编号对得上据点主人的直接换', () => {
  const t = `---\nuser_rowid: ${A}\nctime: 2026-05-01 09:07\nutime: 2026-05-03 18:45\naliases: [别人的笔记]\n---\n正文\n`;
  const homeB = { name: '002·yi', rowid: B, cn: '乙' };
  const held = planFix({ text: t, rel: 'notes-other.md', home: homeB, roster });
  assert.equal(held.held[0].kind, 'cross'); assert.equal(held.text, t); assert.equal(held.edits.length, 0);
  const ok = planFix({ text: t, rel: 'notes-other.md', home: homeB, roster, allowOwnerRewrite: true });
  assert.equal(ok.held.length, 0);
  assert.ok(ok.text.includes('user_rowid: ' + B));
  assert.deepEqual(ok.edits.map(x => `${x.kind}:${x.why}`), ['identity:owner']);
  const erpMine = planFix({ text: t.replace(A, E2), rel: 'notes-other.md', home: homeB, roster });
  assert.deepEqual(erpMine.edits.map(x => `${x.kind}:${x.why}:${x.after}`), [`identity:erp:${B}`]);
  const erpOther = planFix({ text: t.replace(A, E1), rel: 'notes-other.md', home: homeB, roster });
  assert.equal(erpOther.held[0].kind, 'cross');
});

test('据点身份号没定（如 038 写着 TBD）：这个据点的文件整份不动，单列出来并附名单里的号供核实', () => {
  const C = '44444444-4444-4444-8444-444444444444';
  const roster38 = join(tmp, 'teams38.json');
  writeFileSync(roster38, JSON.stringify({ members: [
    { no: '1', cn_name: '甲', user_rowid: A, erp_rowid: E1 },
    { no: '2', cn_name: '乙', user_rowid: B, erp_rowid: E2 },
    { no: '038', cn_name: '月', user_rowid: C, erp_rowid: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
  ] }));
  mk('agents/108/038·yue/AGENTS.md', `---\nuser_rowid: tbd-待hap建户\nno: "38"\ncn_name: 月\n---\n\n# 月的宪法\n`);
  mk('agents/108/038·yue/workspace/log.md', '没有头的日志\n');
  commit('038 据点');
  const m = fixAll({ cwd: repo, targets: ['agents/108/038·yue'], rosterPath: roster38, apply: true });
  assert.deepEqual(m.entries, []);
  assert.deepEqual(m.held.map(h => [h.kind, h.after]), [['home_tbd', C], ['home_tbd', C]]);
  assert.equal(readFileSync(p('agents/108/038·yue/workspace/log.md'), 'utf8'), '没有头的日志\n');
});

test('迁入旧档：声明的创建日期早于首次入库 → 一律改成首次入库的北京时间分钟（12-25 01 定的口径，原日期留对照表不留在文档头）', () => {
  mk('shared/old-doc.md', `---\nuser_rowid: ${A}\nctime: 2020-01-02\naliases: [迁入旧档]\n---\n正文\n`);
  commit('迁入旧档', '2026-05-06T08:20:10+08:00');
  const m = fixAll({ cwd: repo, targets: ['shared/old-doc.md'], rosterPath, apply: false });
  const e = m.entries[0];
  assert.ok(e.after_header.includes('ctime: 2026-05-06 08:20\n'), e.after_header);
  assert.ok(e.after_header.includes('utime: 2026-05-06 08:20'), e.after_header);
  assert.ok(!m.manual[0] || !m.manual[0].notes.some(n => n.includes('不乱填')), JSON.stringify(m.manual));
});

test('aliases 只有英文名时从一级标题补一个中文名，原有的保留、正文一字不动；正文一级标题也没中文的留给人', () => {
  const homeA = { name: '001·jia', rowid: A, cn: '甲' };
  const r1 = planFix({ text: `---\nuser_rowid: ${A}\nctime: 2026-05-01 09:07\nutime: 2026-05-03 18:45\naliases: [session-log]\n---\n\n# 甲的交接班记录\n`, rel: 'session-log.md', home: homeA, roster });
  assert.ok(r1.text.includes('aliases: [session-log, 甲的交接班记录]\n'), r1.text);
  assert.ok(r1.text.endsWith('---\n\n# 甲的交接班记录\n'));
  const r2 = planFix({ text: `---\nuser_rowid: ${A}\nctime: 2026-05-01 09:07\nutime: 2026-05-03 18:45\naliases: [session-log]\n---\n\n# Session Log\n`, rel: 'session-log.md', home: homeA, roster });
  assert.equal(r2.text.includes('甲的交接班记录'), false);
  assert.ok(r2.manual.some(m => m.includes('没有中文名')));
});

test('被 .gitignore 排除的文件不查；--tmp-check 报得出各据点 workspace/tmp 残留', () => {
  mk('shared/ignored.md', '被忽略的文档，没有头\n');
  writeFileSync(p('.gitignore'), 'shared/ignored.md\n');
  commit('忽略规则');
  const r = checkAll({ cwd: repo, targets: ['shared'], rosterPath });
  assert.equal(r.files.some(f => f.path === 'shared/ignored.md'), false);
  assert.ok(r.skipped.some(s => s.path === 'shared/ignored.md' && s.reason.includes('.gitignore')));
  mk('agents/108/001·jia/workspace/tmp/scratch.mjs', 'x');
  const h = checkAll({ cwd: repo, targets: ['agents/108/001·jia'], rosterPath, tmpCheck: true });
  const o = h.outposts.find(x => x.name === '001·jia');
  assert.equal(o.tmp_files, 1); assert.deepEqual(o.tmp_examples, ['workspace/tmp/scratch.mjs']);
  rmSync(p('agents/108/001·jia/workspace/tmp'), { recursive: true, force: true });
});

test('豁免第三方开源项目（含 .github）与明道云官方技能包（.claude/skills/hap-*），保留我方 fsj-*；仓内非 108 席 AGENTS.md 并入白名单', () => {
  const W = 'a4501620-fff9-4780-a77c-c810a7f8d44e';
  mk('agents/wuming/AGENTS.md', `---\nuser_rowid: ${W}\ncn_name: 无名\nctime: 2026-05-01 09:00\nutime: 2026-05-01 09:00\naliases: [无名宪法]\n---\n# 无名\n`);
  mk('agents/wuming/workspace/note.md', `---\nuser_rowid: ${W}\nctime: 2026-05-01 09:00\nutime: 2026-05-01 09:00\naliases: [无名笔记]\n---\n正文\n`);
  mk('agents/wuming/.claude/skills/hap-cli/README.md', '# upstream hap cli\n');
  mk('agents/wuming/.claude/skills/fsj-world-tree/SKILL.md', '无头的自建技能\n');
  mk('agents/108/001·jia/workspace/py-wx-dump/.github/ISSUE_TEMPLATE.md', 'template\n');
  mk('agents/108/001·jia/workspace/py-wx-dump/README.md', '# upstream open source\n');
  commit('补刀2与3测试样本');
  const r = checkAll({ cwd: repo, targets: ['agents/wuming', 'agents/108/001·jia/workspace/py-wx-dump'], rosterPath });
  // wuming 非 108 席并入名单：note.md 零违规
  const note = r.files.find(f => f.path === 'agents/wuming/workspace/note.md');
  assert.ok(note && note.ok, JSON.stringify(note));
  // hap-* 与含 .github 的开源包被豁免，fsj-* 自建技能照常拦截
  assert.equal(r.files.some(f => f.path.includes('hap-cli')), false);
  assert.equal(r.files.some(f => f.path.includes('py-wx-dump')), false);
  assert.ok(r.skipped.some(s => s.path.includes('hap-cli') && s.reason.includes('第三方官方技能包')));
  assert.ok(r.skipped.some(s => s.path.includes('py-wx-dump') && s.reason.includes('第三方开源项目')));
  const ownSkill = r.files.find(f => f.path === 'agents/wuming/.claude/skills/fsj-world-tree/SKILL.md');
  assert.ok(ownSkill && !ownSkill.ok, '我方自建 fsj-* 技能必须保留检查');
});


test('时间不许写到未来：ctime/utime 比「现在」还晚就拦；等于现在不拦；不传现在就用真实时钟', () => {
  const head = (c, u) => `---\nuser_rowid: ${A}\nctime: ${c}\nutime: ${u}\naliases: [甲]\n---\n正文\n`;
  const NOW = '2026-12-17 10:36'; const ctx = { rel: 'a.md', home: null, roster, nowText: NOW };
  assert.deepEqual(codes(checkText(head('2026-12-17 10:00', '2026-12-17 10:36'), ctx)), []);
  assert.deepEqual(codes(checkText(head('2026-12-17 10:00', '2026-12-17 10:37'), ctx)), ['future_utime']);
  assert.deepEqual(codes(checkText(head('2026-12-17 10:40', '2026-12-17 10:45'), ctx)), ['future_ctime', 'future_utime']);
  assert.deepEqual(codes(checkText(head('2026-12-17 10:40', '2026-12-16 18:00'), ctx)), ['future_ctime', 'time_order']);
  const v = checkText(head('2026-12-17 10:00', '2026-12-17 10:45'), ctx).violations[0];
  assert.equal(v.line, 4); assert.ok(v.message.includes(NOW), v.message);
  const later = new Date(Date.now() + 13 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
  assert.ok(codes(checkText(head('2026-01-01 08:00', later), { rel: 'a.md', home: null, roster })).includes('future_utime'), later);
  assert.ok(!codes(checkText(GOOD, { rel: 'a.md', home: null, roster })).some(c => c.startsWith('future_')), '过去的时间不误伤');
});

test('一键修认「写到未来」：utime 改回现在，ctime 改回 Git 首次提交分钟；查不到更早真实时间的留给本人', () => {
  const later = (min) => new Date(Date.now() + min * 60e3 + 8 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
  const text = `---\nuser_rowid: ${A}\nctime: ${later(4)}\nutime: ${later(9)}\naliases: [写到未来]\n---\n正文\n`;
  mk('shared/notes-future.md', text);
  commit('未来时间入库');
  const m = fixAll({ cwd: repo, targets: ['shared/notes-future.md'], rosterPath, apply: false });
  const e = m.entries[0];
  assert.ok(e, JSON.stringify(m));
  assert.ok(!e.after_header.includes(`ctime: ${later(4)}`) && !e.after_header.includes(`utime: ${later(9)}`), e.after_header);
  assert.ok(e.edits.filter(x => x.why === 'future').length === 2, JSON.stringify(e.edits));
  assert.ok(!m.manual.some(x => x.path === 'shared/notes-future.md'), JSON.stringify(m.manual));
  const noEvidence = planFix({ text, rel: 'x.md', home: null, roster });
  assert.ok(noEvidence.manual.some(n => n.includes('比现在') && n.includes('更早的真实时间')), JSON.stringify(noEvidence.manual));
});

test('提交前钩子实跑：时间写到未来的提交被拦；一键修把时间改回真实时间后放行', () => {
  assert.equal(installHook(repo).installed, true);
  const later = (min) => new Date(Date.now() + min * 60e3 + 8 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
  mk('shared/notes-future-new.md', `---\nuser_rowid: ${A}\nctime: ${later(4)}\nutime: ${later(9)}\naliases: [写到未来]\n---\n正文\n`);
  git(['add', 'shared/notes-future-new.md']);
  const blocked = rawCommit();
  assert.notEqual(blocked.status, 0);
  const out = blocked.stdout + blocked.stderr;
  assert.ok(out.includes('不能晚于当前时刻') && out.includes('ctime 写着') && out.includes('utime 写着'), out);
  const fixed = fsj(['--fix', '--staged']);
  assert.equal(fixed.status, 0, fixed.stderr + fixed.stdout);
  const h = readFileSync(p('shared/notes-future-new.md'), 'utf8');
  assert.ok(!h.includes(`ctime: ${later(4)}`) && !h.includes(`utime: ${later(9)}`), h);
  assert.equal(git(['diff', '--name-only']).trim(), '', '修复后应已重新暂存');
  const r = checkAll({ cwd: repo, staged: true, rosterPath });
  assert.equal(r.failed, 0, JSON.stringify(r.files.filter(f => !f.ok)));
  commit('未来时间修好后提交');
  assert.equal(git(['log', '-1', '--format=%s']).trim(), '未来时间修好后提交');
  assert.equal(installHook(repo, { uninstall: true }).removed, true);
});

const BJ = (ms) => new Date(ms + 8 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
const HEAD = (c, u) => `---\nuser_rowid: ${A}\nctime: ${c}\nutime: ${u}\naliases: [甲]\n---\n正文\n`;
// 12-21 起 Windows 上「创建时间晚于首次进 git」从提示改成拦；测试按真实开关取期望，过了这天也不用改
const LATE_BLOCKS = process.platform === 'win32' && BJ(Date.now()) >= LATE_CTIME_BLOCK_FROM;

test('创建时间不晚于首次进 git：12-21 前只提示、12-21 起 Windows 拦、别的系统仍提示；不晚的零提示', () => {
  const ctx = { rel: 'a.md', home: null, roster, nowText: '2026-12-17 11:00', firstCommit: '2026-11-09 17:18' };
  const text = HEAD('2026-12-13 19:29', '2026-12-14 08:00');
  const before = checkText(text, ctx);
  const ON = '2026-12-17 11:00' >= LATE_CTIME_BLOCK_FROM; // 这天在不在拦截期，按真实开关算
  assert.deepEqual(codes(before), ON ? ['late_ctime'] : []);
  if (!ON) assert.equal(before.hints[0].code, 'late_ctime');
  const shown = ON ? before.violations[0].message : before.hints[0].message;
  assert.ok(shown.includes('2026-11-09 17:18'), shown);
  const after = checkText(text, { ...ctx, nowText: '2026-12-21 00:00' });
  assert.deepEqual(codes(after), ['late_ctime']);
  const mac = checkText(text, { ...ctx, nowText: '2026-12-25 09:00', platform: 'darwin' });
  assert.deepEqual(codes(mac), []); assert.equal(mac.hints[0].code, 'late_ctime');
  for (const c of ['2026-11-09 17:18', '2026-11-02 00:00']) assert.equal(checkText(HEAD(c, '2026-12-14 08:00'), ctx).hints.filter(h => h.code === 'late_ctime').length, 0, c);
  assert.equal(checkText(text, { ...ctx, firstCommit: null }).hints.filter(h => h.code === 'late_ctime').length, 0, '查不到提交史就不比');
});

test('更新时间不晚于盘上最后写入（留 1 分钟宽容）：晚 40 秒不算，晚 100 秒 Windows 拦、别的系统提示；查不到写入时间就不比', () => {
  const writeMs = Date.parse('2026-12-17T10:36:20+08:00');
  const ctx = { rel: 'a.md', home: null, roster, nowText: '2026-12-17 11:00', mtimeMs: writeMs };
  assert.deepEqual(codes(checkText(HEAD('2026-12-17 10:00', '2026-12-17 10:36'), ctx)), []);
  assert.deepEqual(codes(checkText(HEAD('2026-12-17 10:00', '2026-12-17 10:37'), ctx)), []);
  const hit = checkText(HEAD('2026-12-17 10:00', '2026-12-17 10:38'), ctx);
  assert.deepEqual(codes(hit), ['utime_after_write']); assert.ok(hit.violations[0].message.includes('2026-12-17 10:36'));
  const mac = checkText(HEAD('2026-12-17 10:00', '2026-12-17 10:38'), { ...ctx, platform: 'darwin' });
  assert.deepEqual(codes(mac), []); assert.equal(mac.hints[0].code, 'utime_after_write');
  assert.deepEqual(codes(checkText(HEAD('2026-12-17 10:00', '2026-12-17 10:38'), { rel: 'a.md', home: null, roster, nowText: '2026-12-17 11:00' })), []);
  // 新增和已跟踪一视同仁：不依赖任何 git 信息
  assert.deepEqual(codes(checkText(HEAD('2026-12-17 10:00', '2026-12-17 10:38'), { ...ctx, isNew: true })), ['utime_after_write']);
});

test('已跟踪文件创建时间写晚：逐份 --follow 查首次入库并提示；一键修改回首次入库的分钟', () => {
  const pastMs = Date.now() - 3600e3; const first = BJ(pastMs);
  const past = new Date(pastMs + 8 * 3600e3).toISOString().slice(0, 19) + '+08:00';
  mk('shared/late-ctime.md', HEAD('2026-01-01 08:00', '2026-01-01 08:00'));
  commit('一小时前入库', past);
  const late = BJ(Date.now() - 1800e3); // 比 now 早、比首次入库晚
  mk('shared/late-ctime.md', HEAD(late, late));
  git(['add', 'shared/late-ctime.md']);
  const r = checkAll({ cwd: repo, staged: true, rosterPath });
  const f = r.files.find(x => x.path === 'shared/late-ctime.md');
  assert.ok(f.hints.some(h => h.code === 'late_ctime') || f.violations.some(v => v.code === 'late_ctime'), JSON.stringify(f));
  assert.equal(f.violations.some(v => v.code === 'late_ctime'), LATE_BLOCKS);
  const fixed = fsj(['--fix', '--staged']);
  assert.equal(fixed.status, 0, fixed.stderr);
  const text = readFileSync(p('shared/late-ctime.md'), 'utf8');
  assert.ok(text.includes('ctime: ' + first + '\n'), text.slice(0, 120));
  assert.ok(text.includes(`ctime: ${first}\n`), text.slice(0, 120));
  const r2 = checkAll({ cwd: repo, staged: true, rosterPath });
  assert.ok(!r2.files.some(x => !x.ok || x.hints.some(h => h.code === 'late_ctime')), JSON.stringify(r2.files));
  commit('创建时间改回');
});

test('改过名的文件：跟着旧名查首次入库（默认相似度，搬家顺带改内容也认得出）', () => {
  const pastMs = Date.now() - 3600e3; const first = BJ(pastMs);
  const past = new Date(pastMs + 8 * 3600e3).toISOString().slice(0, 19) + '+08:00';
  mk('shared/renamed-origin.md', HEAD('2026-01-01 08:00', '2026-01-01 08:00') + '改名实验：这一行是这份文件独有的正文。\n');
  commit('改名前的原件入库', past);
  git(['mv', 'shared/renamed-origin.md', 'shared/renamed-now.md']);
  commit('纯改名后提交');
  const late = BJ(Date.now() - 1800e3); // 比现在早、比首次入库晚
  mk('shared/renamed-now.md', HEAD(late, BJ(Date.now())) + '改名实验：这一行是这份文件独有的正文。\n');
  git(['add', 'shared/renamed-now.md']);
  const r = checkAll({ cwd: repo, staged: true, rosterPath });
  const g = r.files.find(x => x.path === 'shared/renamed-now.md');
  assert.equal(g.status, 'M', JSON.stringify(g));
  assert.ok(g.hints.some(h => h.code === 'late_ctime') || g.violations.some(v => v.code === 'late_ctime'), JSON.stringify(g));
  assert.equal(g.violations.some(v => v.code === 'late_ctime'), LATE_BLOCKS);
  const fixed = fsj(['--fix', '--staged']);
  assert.equal(fixed.status, 0, fixed.stderr + fixed.stdout);
  assert.ok(readFileSync(p('shared/renamed-now.md'), 'utf8').includes('ctime: ' + first + '\n'));
  const r2 = checkAll({ cwd: repo, staged: true, rosterPath });
  assert.ok(!r2.files.some(x => !x.ok || x.hints.some(h => h.code === 'late_ctime')), JSON.stringify(r2.files));
  commit('改名件创建时间改回后提交');
});

test('提交前钩子实跑：更新时间晚于盘上最后写入超过 1 分钟的被拦；一键修改回最后写入的那一分钟后放行', () => {
  const nowMin = BJ(Date.now());
  mk('shared/utime-after-write.md', HEAD(BJ(Date.now() - 600e3), nowMin));
  const old = new Date(Date.now() - 300e3); // 把盘上最后写入时间拨回 5 分钟前
  utimesSync(p('shared/utime-after-write.md'), old, old);
  assert.equal(installHook(repo).installed, true);
  git(['add', 'shared/utime-after-write.md']);
  const blocked = rawCommit();
  if (process.platform === 'win32') {
    assert.notEqual(blocked.status, 0);
    const out = blocked.stdout + blocked.stderr;
    assert.ok(out.includes('utime 写着') && out.includes('最后一次真正写入') && !out.includes('比现在'), out);
  }
  const fixed = fsj(['--fix', '--staged']);
  assert.equal(fixed.status, 0, fixed.stderr + fixed.stdout);
  const text = readFileSync(p('shared/utime-after-write.md'), 'utf8');
  assert.ok(text.includes(`utime: ${BJ(Date.now() - 300e3)}\n`), text.slice(0, 120));
  const r = checkAll({ cwd: repo, staged: true, rosterPath });
  assert.equal(r.failed, 0, JSON.stringify(r.files.filter(f => !f.ok)));
  commit('更新时间改回后提交');
  assert.equal(git(['log', '-1', '--format=%s']).trim(), '更新时间改回后提交');
  assert.equal(installHook(repo, { uninstall: true }).removed, true);
});

test('提交前钩子实跑：过了 12-21，创建时间晚于首次进 git 的也被拦，一键修后放行', () => {
  const pastMs = Date.now() - 3600e3;
  const past = new Date(pastMs + 8 * 3600e3).toISOString().slice(0, 19) + '+08:00';
  mk('shared/late-ctime-hook.md', HEAD('2026-01-01 08:00', '2026-01-01 08:00'));
  commit('一小时前入库（钩子用）', past);
  const late = BJ(Date.now() - 1800e3);
  mk('shared/late-ctime-hook.md', HEAD(late, late));
  git(['add', 'shared/late-ctime-hook.md']);
  const env = { ...ENV, GIT_CONFIG_GLOBAL: join(tmp, 'gitconfig'), FSJ_TEAMS_JSON: rosterPath, FSJ_LATE_CTIME_BLOCK_FROM: '2000-01-01 00:00' };
  assert.equal(installHook(repo).installed, true);
  const blocked = spawnSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'x'], { encoding: 'utf8', env });
  assert.notEqual(blocked.status, 0);
  assert.ok((blocked.stdout + blocked.stderr).includes('创建时间写晚了'), blocked.stdout + blocked.stderr);
  const fixed = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/fsj.mjs', import.meta.url)), 'check', 'md', '--fix', '--staged'], { cwd: repo, encoding: 'utf8', env });
  assert.equal(fixed.status, 0, fixed.stderr + fixed.stdout);
  const ok = spawnSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', '创建时间改回后提交'], { encoding: 'utf8', env });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(git(['log', '-1', '--format=%s']).trim(), '创建时间改回后提交');
  assert.equal(installHook(repo, { uninstall: true }).removed, true);
});

test('ctime 补值一律用逐份 --follow 的首次入库：改名又搬目录、提交人 UTC 时区，都给首次入库的北京时间分钟', () => {
  // 模拟 36 目录搬迁：旧路径入库（UTC 时区提交人）→ 整目录改名到新路径（内容也改过）
  const pastMs = Date.now() - 3600e3; const first = BJ(pastMs);
  const pastIso = new Date(pastMs).toISOString().slice(0, 19) + '+00:00'; // UTC 作者：钟面就是 UTC // 刻意 UTC 时区
  mkdirSync(join(repo, 'agents/108/36/003·bing'), { recursive: true });
  mk('agents/108/36/003·bing/workspace/moved-doc.md', `---\nuser_rowid: ${A}\nctime: 2026-01-01\nutime: 2026-01-01\naliases: [搬迁实验]\n---\n\n搬迁实验：这份文档独有的正文。\n`);
  commit('UTC 作者在旧目录入库', pastIso);
  mkdirSync(join(repo, 'agents/108/003·bing/workspace'), { recursive: true });
  git(['mv', 'agents/108/36/003·bing/workspace/moved-doc.md', 'agents/108/003·bing/workspace/moved-doc.md']);
  commit('纯改名入库');
  mk('agents/108/003·bing/workspace/moved-doc.md', `---\nuser_rowid: ${A}\nctime: 2026-01-01\nutime: 2026-01-01\naliases: [搬迁实验]\n---\n\n搬迁实验：这份文档独有的正文，搬家后另一次提交改了一句。\n`);
  commit('搬家后改内容');
  // ctime 只写了日期 → 应补成首次入库的北京时间分钟（不是粗筛的串线值，也不是 UTC 钟点）
  const m = fixAll({ cwd: repo, targets: ['agents/108/003·bing/workspace/moved-doc.md'], rosterPath, apply: false });
  const e = m.entries[0];
  assert.ok(e, JSON.stringify(m));
  assert.ok(e.after_header.includes(`ctime: ${first}\n`), e.after_header);
  const note = (e.manual || []).join('') + JSON.stringify(e.edits);
  assert.ok(!e.after_header.includes('2026-01-01'), e.after_header);
});
