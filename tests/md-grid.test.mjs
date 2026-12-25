// fsj check md 认格字段校验测试（079 定稿 v1；有字段则校验、无字段不报错）
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkText } from '../src/doc/md-check.mjs';

// 合法基线文档（四项必填齐、无认格字段）→ 不应产生认格相关的违规
const BASE = `---
user_rowid: a8515e76-7b02-4baf-bedd-3ff011b1a9e5
ctime: 2026-12-13 19:49
utime: 2026-12-13 19:49
aliases: [测试文档]
---

正文。
`;

const ctx = { rel: 'test.md', isNew: false, home: null, roster: { byRowid: new Map(), byErp: new Map() } };
const codes = (text) => checkText(text, ctx).violations.map((v) => v.code);
const gridCodes = (text) => codes(text).filter((c) => c.startsWith('bad_grid') || c.startsWith('bad_parent') || c === 'parent_violation' || c.includes('grid_def') || c.includes('reviewer') || c.includes('zhengshen') || c === 'empty_grid_def' || c === 'empty_reviewer' || c === 'empty_zhengshen');

test('无认格字段：不报错（存量文档兼容）', () => {
  assert.deepEqual(gridCodes(BASE), []);
});

test('grid 合法段：每个段的边界值都不报错', () => {
  for (const v of [9991, 10000, 9960, 9921, 9929, 8901, 8999, 8700, 8808, 8600, 7951, 7999, 7901, 7950]) {
    const t = BASE.replace('aliases:', `grid: ${v}\naliases:`);
    assert.deepEqual(gridCodes(t), [], `格值 ${v} 应合法`);
  }
});

test('grid 非法值：负数、小数、非数字、不在段内 → 报错', () => {
  for (const [v, desc] of [[0, '零'], [-1, '负数'], [99.5, '小数'], [8000, '未分配段'], [9000, '段界外'], ['abc', '非数字']]) {
    const t = BASE.replace('aliases:', `grid: ${v}\naliases:`);
    const gc = gridCodes(t);
    assert.ok(gc.length > 0, `格值 ${v}（${desc}）应报错`);
  }
});

test('parent_grid：子不高于父 → 不报错；子高于父 → 报 parent_violation', () => {
  const ok = BASE.replace('aliases:', 'grid: 7960\nparent_grid: 9960\naliases:');
  assert.deepEqual(gridCodes(ok), []);
  const bad = BASE.replace('aliases:', 'grid: 9960\nparent_grid: 7960\naliases:');
  assert.ok(gridCodes(bad).includes('parent_violation'), '子 9960 高于父 7960 应报');
});

test('grid_def：自定义格有含义 → 不报；预定义格写 grid_def → 报；空的 → 报', () => {
  const custom = BASE.replace('aliases:', 'grid: 7960\ngrid_def: 我自己的测试格\naliases:');
  assert.deepEqual(gridCodes(custom).filter((c) => c.includes('grid_def')), []);
  const predef = BASE.replace('aliases:', 'grid: 9960\ngrid_def: 不该给预定义格另写\naliases:');
  assert.ok(gridCodes(predef).some((c) => c.includes('grid_def')), '预定义格不该有 grid_def');
  const empty = BASE.replace('aliases:', 'grid: 7960\ngrid_def: \naliases:');
  assert.ok(gridCodes(empty).some((c) => c.includes('grid_def')), '空 grid_def 应报');
});

test('zhengshen：合法路径/URL 不报；空报；乱字符报', () => {
  const url = BASE.replace('aliases:', 'zhengshen: https://app.notion.com/p/42f9054c\naliases:');
  assert.deepEqual(gridCodes(url).filter((c) => c.includes('zhengshen')), []);
  const path = BASE.replace('aliases:', 'zhengshen: /docs/rules/v1.md\naliases:');
  assert.deepEqual(gridCodes(path).filter((c) => c.includes('zhengshen')), []);
  const empty = BASE.replace('aliases:', 'zhengshen: \naliases:');
  assert.ok(gridCodes(empty).some((c) => c.includes('zhengshen')), '空 zhengshen 应报');
  const bad = BASE.replace('aliases:', 'zhengshen: !!乱写的!!\naliases:');
  assert.ok(gridCodes(bad).some((c) => c.includes('zhengshen')), '乱字符应报');
});

test('reviewer：非空不报；空报', () => {
  const ok = BASE.replace('aliases:', 'reviewer: 047 林璟鉴\naliases:');
  assert.deepEqual(gridCodes(ok).filter((c) => c.includes('reviewer')), []);
  const empty = BASE.replace('aliases:', 'reviewer: \naliases:');
  assert.ok(gridCodes(empty).some((c) => c.includes('reviewer')), '空 reviewer 应报');
});

test('全字段齐且合法：零认格违规', () => {
  const full = BASE.replace('aliases:', 'grid: 7960\nparent_grid: 9960\ngrid_def: 域自定义格\nreviewer: 047 林璟鉴\nzhengshen: https://app.notion.com/p/42f9054c\naliases:');
  assert.deepEqual(gridCodes(full), []);
});
