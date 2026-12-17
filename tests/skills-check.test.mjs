// tests/skills-check.test.mjs — 全局与组织级技能白名单校验测试（P0 防污染红线）
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkSkills } from '../src/doc/skills-check.mjs';

const FSJ_BIN = new URL('../bin/fsj.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

function makeSkillFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'fsj-skills-chk-'));
  const userDir = join(dir, 'user-skills');
  const orgDir = join(dir, 'org-skills');
  mkdirSync(join(userDir, 'ego-browser'), { recursive: true });
  mkdirSync(join(orgDir, 'a2a-client'), { recursive: true });
  mkdirSync(join(orgDir, 'web-chatgpt'), { recursive: true });
  const allowlist = join(dir, 'allowlist.json');
  writeFileSync(allowlist, JSON.stringify({
    user_global_dir: userDir,
    user_global_allowed: ['ego-browser'],
    org_fsj4_dir: orgDir,
    org_fsj4_allowed: ['a2a-client', 'web-chatgpt'],
  }, null, 2), 'utf8');
  return { dir, userDir, orgDir, allowlist };
}

test('SKILLS-1: passes when all global and org skills are in allowlist', () => {
  const fx = makeSkillFixture();
  try {
    const res = checkSkills({ allowlistPath: fx.allowlist });
    assert.equal(res.ok, true);
    assert.equal(res.violation_count, 0);
    const cli = spawnSync(process.execPath, [FSJ_BIN, 'check', 'skills', '--allowlist', fx.allowlist], { encoding: 'utf8' });
    assert.equal(cli.status, 0);
    assert.match(cli.stdout, /通过/);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('SKILLS-2: catches unauthorized directory in user global or org dir and exits 1 with full path', () => {
  const fx = makeSkillFixture();
  try {
    const rogueUser = join(fx.userDir, 'remotion-rogue');
    const rogueOrg = join(fx.orgDir, 'hyperframes-unapproved');
    mkdirSync(rogueUser, { recursive: true });
    mkdirSync(rogueOrg, { recursive: true });

    const res = checkSkills({ allowlistPath: fx.allowlist });
    assert.equal(res.ok, false);
    assert.equal(res.violation_count, 2);
    assert.ok(res.violations.some((v) => v.scope === 'user_global' && v.name === 'remotion-rogue'));
    assert.ok(res.violations.some((v) => v.scope === 'org_fsj4' && v.name === 'hyperframes-unapproved'));

    const cli = spawnSync(process.execPath, [FSJ_BIN, 'check', 'skills', '--allowlist', fx.allowlist], { encoding: 'utf8' });
    assert.equal(cli.status, 1);
    assert.match(cli.stdout, /remotion-rogue/);
    assert.match(cli.stdout, /hyperframes-unapproved/);
    assert.match(cli.stdout, /P0/);
    assert.match(cli.stdout, /找当班的 052 慕容风或 047 林璟鉴/, '被拦的人要知道找谁');
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('SKILLS-3: catches unauthorized junction/symlink and fails closed on missing allowlist', () => {
  const fx = makeSkillFixture();
  try {
    const target = join(fx.dir, 'external-skill');
    mkdirSync(target, { recursive: true });
    const linkPath = join(fx.userDir, 'chatcut-link');
    symlinkSync(target, linkPath, 'junction');

    const res = checkSkills({ allowlistPath: fx.allowlist });
    assert.equal(res.ok, false);
    assert.equal(res.violation_count, 1);
    assert.equal(res.violations[0].name, 'chatcut-link');

    const missing = spawnSync(process.execPath, [FSJ_BIN, 'check', 'skills', '--allowlist', join(fx.dir, 'nope.json')], { encoding: 'utf8' });
    assert.equal(missing.status, 2);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

// 12-17 ChatCut 事故：同一批技能装进了第二个用户全局落点 ~/.agents/skills，门原先不盯

function makeAgentsFixture(extraAllowed = []) {
  const fx = makeSkillFixture();
  const agentsDir = join(fx.dir, 'agents-skills');
  mkdirSync(join(agentsDir, 'orca-cli'), { recursive: true });
  const target = join(fx.dir, 'shared-web-chatgpt');
  mkdirSync(target, { recursive: true });
  symlinkSync(target, join(agentsDir, 'web-chatgpt'), 'junction');
  const cfg = JSON.parse(readFileSync(fx.allowlist, 'utf8'));
  cfg.user_extra_dirs = [{ dir: agentsDir, label: '用户全局技能目录（.agents）', allowed: ['orca-cli', 'web-chatgpt', ...extraAllowed] }];
  writeFileSync(fx.allowlist, JSON.stringify(cfg, null, 2), 'utf8');
  return { ...fx, agentsDir };
}

test('SKILLS-4: 白名单配了 .agents 目录就一并盯：合规的放过，越权目录和联接都报 P0', () => {
  const fx = makeAgentsFixture();
  try {
    const ok = checkSkills({ allowlistPath: fx.allowlist });
    assert.equal(ok.ok, true); assert.equal(ok.checked_dirs, 3);
    assert.equal(ok.scopes[2].scope, 'user_extra');

    mkdirSync(join(fx.agentsDir, 'chatcut-doctor'), { recursive: true });
    const rogueTarget = join(fx.dir, 'rogue-target'); mkdirSync(rogueTarget, { recursive: true });
    symlinkSync(rogueTarget, join(fx.agentsDir, 'chatcut-link'), 'junction');
    // 普通文件不算技能（ChatCut 留的清单文件是文件），不报
    writeFileSync(join(fx.agentsDir, '.chatcut-desktop-skills.json'), '{}', 'utf8');

    const res = checkSkills({ allowlistPath: fx.allowlist });
    assert.equal(res.ok, false); assert.equal(res.violation_count, 2);
    assert.deepEqual(res.violations.map((v) => v.scope + ':' + v.name).sort(), ['user_extra:chatcut-doctor', 'user_extra:chatcut-link']);
    assert.ok(res.violations.every((v) => v.scope_label === '用户全局技能目录（.agents）'));
    assert.ok(res.violations.every((v) => v.path.startsWith(fx.agentsDir)), '报出来的完整路径要落在 .agents 目录里');

    const cli = spawnSync(process.execPath, [FSJ_BIN, 'check', 'skills', '--allowlist', fx.allowlist], { encoding: 'utf8' });
    assert.equal(cli.status, 1);
    assert.match(cli.stdout, /chatcut-doctor/); assert.match(cli.stdout, /chatcut-link/); assert.match(cli.stdout, /P0/);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('SKILLS-5: 白名单没配其他落点就不查（老白名单照常工作）；可以配多组；--extra-dir 可以临时指过去', () => {
  const fx = makeAgentsFixture();
  try {
    mkdirSync(join(fx.agentsDir, 'chatcut-doctor'), { recursive: true });
    const cfg = JSON.parse(readFileSync(fx.allowlist, 'utf8'));
    delete cfg.user_extra_dirs;
    writeFileSync(fx.allowlist, JSON.stringify(cfg, null, 2), 'utf8');
    const res = checkSkills({ allowlistPath: fx.allowlist });
    assert.equal(res.ok, true); assert.equal(res.checked_dirs, 2);

    // 配两组就盯两组，各用各的放行名单
    const second = join(fx.dir, 'hermes-skills'); mkdirSync(second, { recursive: true });
    cfg.user_extra_dirs = [{ dir: fx.agentsDir, label: '落点一', allowed: ['orca-cli', 'web-chatgpt', 'chatcut-doctor'] }, { dir: second, label: '落点二', allowed: [] }];
    writeFileSync(fx.allowlist, JSON.stringify(cfg, null, 2), 'utf8');
    const two = checkSkills({ allowlistPath: fx.allowlist });
    assert.equal(two.ok, true); assert.equal(two.checked_dirs, 4);
    assert.deepEqual(two.scopes.slice(2).map((x) => x.scope_label), ['落点一', '落点二']);
    mkdirSync(join(second, 'stageshow'), { recursive: true });
    const twoBad = checkSkills({ allowlistPath: fx.allowlist });
    assert.equal(twoBad.violation_count, 1); assert.equal(twoBad.violations[0].scope_label, '落点二');
    rmSync(join(second, 'stageshow'), { recursive: true, force: true });

    // 探针：白名单不给新目录，用命令行参数指过去，照样新建一个空目录当探针区
    const probe = join(fx.dir, 'probe-agents'); mkdirSync(probe, { recursive: true });
    const clean = spawnSync(process.execPath, [FSJ_BIN, 'check', 'skills', '--allowlist', fx.allowlist, '--extra-dir', probe], { encoding: 'utf8' });
    assert.equal(clean.status, 0, clean.stdout); assert.match(clean.stdout, /其他落点/);
    mkdirSync(join(probe, 'some-unapproved-skill'), { recursive: true });
    const dirty = spawnSync(process.execPath, [FSJ_BIN, 'check', 'skills', '--allowlist', fx.allowlist, '--extra-dir', probe], { encoding: 'utf8' });
    assert.equal(dirty.status, 1); assert.match(dirty.stdout, /some-unapproved-skill/);
    const asJson = spawnSync(process.execPath, [FSJ_BIN, 'check', 'skills', '--allowlist', fx.allowlist, '--extra-dir', probe, '--json'], { encoding: 'utf8' });
    assert.equal(JSON.parse(asJson.stdout).scopes[2].scope, 'user_extra');
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
