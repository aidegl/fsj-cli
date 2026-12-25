// tests/md-gate.test.mjs — 全库文档头守护巡检：结果汇总与一次性运行
import test from 'node:test';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarize, fingerprint } from '../src/svc/md-gate.mjs';

const FSJ_BIN = fileURLToPath(new URL('../bin/fsj.mjs', import.meta.url));
const A = '11111111-1111-4111-8111-111111111111';
const HEAD = (c, u) => `---\nuser_rowid: ${A}\nctime: ${c}\nutime: ${u}\naliases: [测试]\n---\n正文\n`;

const fake = (files, outposts = []) => ({ checked: files.length, files, outposts, skipped: [] });
const okFile = (path) => ({ path, ok: true, violations: [], hints: [] });
const badFile = (path, code, line = 3) => ({ path, ok: false, violations: [{ code, message: 'x', line }], hints: [] });

test('MDGATE-1: 汇总——按据点、按毛病各数一遍，全合规才算 ok，超线据点与只提示的也带上', () => {
  const res = fake([
    okFile('agents/108/001·jia/workspace/a.md'),
    { ...okFile('agents/108/002·yi/workspace/b.md'), hints: [{ code: 'late_ctime', message: 'y', line: 3 }] },
    badFile('agents\\108\\002·yi\\workspace\\c.md', 'bad_ctime'),
    badFile('agents/108/002·yi/workspace/d.md', 'missing_user_rowid', 2),
    badFile('xiaozhi-server/inbox.md', 'missing_user_rowid', 2),
  ], [{ name: '061·linghushuang', files: 167, over_limit: true }, { name: '001·jia', files: 9, over_limit: false }]);
  const s = summarize(res, { ts: '2026-12-25 03:00:00+08:00', repo: 'X' });
  assert.equal(s.ok, false); assert.equal(s.checked, 5); assert.equal(s.failed, 3);
  assert.deepEqual(s.by_code, { bad_ctime: 1, missing_user_rowid: 2 });
  assert.deepEqual(s.by_site, { '002': 2, 'xiaozhi-server': 1 });
  assert.equal(s.violations[0].first, '创建时间格式不对', '毛病要翻成大白话');
  assert.equal(s.violations[0].path, 'agents/108/002·yi/workspace/c.md', '路径统一成正斜杠');
  assert.equal(s.hints_late_ctime, 1);
  assert.deepEqual(s.over_limit, [{ name: '061·linghushuang', files: 167 }]);
  assert.equal(summarize(fake([okFile('a.md')])).ok, true);
  assert.equal(fingerprint(s), 'agents/108/002·yi/workspace/c.md|agents/108/002·yi/workspace/d.md|xiaozhi-server/inbox.md');
});

test('MDGATE-2: --once 在一个小仓库上真跑一遍：全合规退出 0，有不合规退出 1 并列出路径与第几行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fsj-mdgate-')); const repo = join(dir, 'repo');
  try {
    mkdirSync(join(repo, 'docs'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'good.md'), HEAD('2026-05-01 09:07', '2026-05-03 18:45'));
    fs.writeFileSync(join(dir, 'teams.json'), JSON.stringify({ members: [{ no: '1', cn_name: '甲', user_rowid: A }] }), 'utf8');
    const env = { ...process.env, MD_GATE_REPO: repo, FSJ_SVC_RUNTIME_DIR: dir, FSJ_TEAMS_JSON: join(dir, 'teams.json') };
    const good = spawnSync(process.execPath, [FSJ_BIN, 'svc', 'md-gate', '--once'], { encoding: 'utf8', env });
    assert.equal(good.status, 0, good.stdout + good.stderr);
    assert.match(good.stdout, /查了 1 份：1 份合规，0 份不合规/);
    writeFileSync(join(repo, 'docs', 'bad.md'), '没有文档头的文件\n');
    const bad = spawnSync(process.execPath, [FSJ_BIN, 'svc', 'md-gate', '--once'], { encoding: 'utf8', env });
    assert.equal(bad.status, 1, bad.stdout + bad.stderr);
    assert.match(bad.stdout, /1 份不合规/); assert.match(bad.stdout, /docs\/bad\.md（第 1 行 没有文档头）/);
    const state = JSON.parse(fs.readFileSync(join(dir, 'md-gate-state.json'), 'utf8'));
    assert.equal(state.ok, false); assert.equal(state.failed, 1); assert.equal(state.repo, repo);
    const log = fs.readFileSync(join(dir, 'md-gate.log'), 'utf8');
    assert.match(log, /ALERT 全仓文档头不合规 1 份/); assert.match(log, /047 按据点出打回单/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
