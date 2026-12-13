// tests/skills-check.test.mjs — 全局与组织级技能白名单校验测试（P0 防污染红线）
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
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
