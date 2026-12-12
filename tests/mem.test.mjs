// fsj mem M1 全量自动化测试（零外部依赖，Node 22+ node:test + node:assert）
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

function cleanupDir(dir) {
  for (let i = 0; i < 8; i++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (e) {
      if (i === 7) return;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
    }
  }
}

import { initSchema, openMemDb } from '../src/mem/schema.mjs';
import {
  addCausal,
  addField,
  computeFieldHealth,
  createBizTable,
  deprecateField,
  inspectSchema,
  promoteField,
  updateCausalStatus,
} from '../src/mem/governance.mjs';
import {
  importMjLedger,
  indexDocs,
  reconcileDocs,
  restoreFromSnapshot,
  searchDocs,
} from '../src/mem/scanner.mjs';

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'fsj-mem-test-'));
  const root = join(dir, 'agent-root');
  mkdirSync(join(root, '.claude/skills/demo-skill'), { recursive: true });
  mkdirSync(join(root, 'workspace/notes'), { recursive: true });
  mkdirSync(join(root, 'workspace/node_modules/ignored-pkg'), { recursive: true });

  writeFileSync(
    join(root, '.claude/skills/demo-skill/SKILL.md'),
    `---\nname: demo-skill\ntags: [视觉, 柔化]\naliases:\n  - 演示视觉技能\n---\n# 演示技能\n老者防皱眉柔化经验与仙侠光照规律。\n`,
    'utf8'
  );
  writeFileSync(
    join(root, 'workspace/notes/scene-report.md'),
    `---\nid: DOC-EXPLICIT-001\ntitle: 天孚宫场景压测报告\ntags: [3D, long-wind]\nstatus: verified\n---\n# 天孚宫压测\n首帧时间 1.9 秒，帧率 60fps。\n`,
    'utf8'
  );
  // 应被自动忽略的 node_modules 文档
  writeFileSync(
    join(root, 'workspace/node_modules/ignored-pkg/README.md'),
    '# Should be ignored\n',
    'utf8'
  );

  const ledgerPath = join(root, 'workspace/ledger.jsonl');
  writeFileSync(
    ledgerPath,
    JSON.stringify({ t: '2026-12-12T03:30:00Z', jobId: 'job-001', note: '公孙睿-蓝白道长', prompt: '仙风道骨 --ar 3:4 --v 8.2' }) + '\n' +
    JSON.stringify({ t: '2026-12-12T03:45:00Z', jobId: 'job-002', note: '天机老宗师', prompt: '琥珀双眸 --ar 3:4 --v 8.2 --chaos 5' }) + '\n',
    'utf8'
  );

  const dbPath = join(dir, 'memory.db');
  return { dir, root, dbPath, ledgerPath };
}

test('M1-1: init + index + non-invasive scan + exclude node_modules + reconcile 0 diff', () => {
  const { dir, root, dbPath } = makeFixture();
  try {
    const skillPath = join(root, '.claude/skills/demo-skill/SKILL.md');
    const beforeContent = readFileSync(skillPath, 'utf8');

    const db = openMemDb(dbPath);
    initSchema(db, { agentId: '061', rootDir: root, includePaths: ['.claude/skills', 'workspace'] });
    const idx = indexDocs(db);
    assert.equal(idx.scanned_files, 2, 'node_modules 必须被排除，仅扫描 2 篇文档');
    assert.equal(idx.inserted, 2);

    // 验证非侵入：原始 MD 文件字节完全未变
    assert.equal(readFileSync(skillPath, 'utf8'), beforeContent);

    const rec = reconcileDocs(db, { fix: false });
    assert.equal(rec.ok, true);
    assert.equal(rec.disk_count, 2);
    assert.equal(rec.db_count, 2);
    assert.equal(rec.missing_in_db.length, 0);
    assert.equal(rec.orphan_in_db.length, 0);
    assert.equal(rec.dup_ids.length, 0);
    assert.equal(rec.dirty_hash.length, 0);
    assert.equal(rec.unstamped_count, 1, '1 篇用 path_hash，1 篇用显式 frontmatter id');
    db.close();
  } finally {
    cleanupDir(dir);
  }
});

test('M1-2: reconcile detects missing, dirty, orphan, and duplicate IDs and heals via --fix', () => {
  const { dir, root, dbPath } = makeFixture();
  try {
    const db = openMemDb(dbPath);
    initSchema(db, { agentId: '061', rootDir: root, includePaths: ['.claude/skills', 'workspace'] });
    indexDocs(db);

    // 1. 新增文件 → missing_in_db
    const newDoc = join(root, 'workspace/notes/new-note.md');
    writeFileSync(newDoc, '# 新增实验笔记\n记录一次参数对照。\n', 'utf8');
    // 2. 修改已有文件 → dirty_hash
    const sceneDoc = join(root, 'workspace/notes/scene-report.md');
    writeFileSync(sceneDoc, readFileSync(sceneDoc, 'utf8') + '\n补充一行。\n', 'utf8');
    // 3. 删除已有文件 → orphan_in_db
    unlinkSync(join(root, '.claude/skills/demo-skill/SKILL.md'));

    const diff = reconcileDocs(db, { fix: false });
    assert.equal(diff.ok, false);
    assert.equal(diff.missing_in_db.length, 1);
    assert.equal(diff.dirty_hash.length, 1);
    assert.equal(diff.orphan_in_db.length, 1);

    // --fix 自动修复至 0 差集
    const healed = reconcileDocs(db, { fix: true });
    assert.equal(healed.ok, true);
    assert.equal(healed.missing_in_db.length, 0);
    assert.equal(healed.orphan_in_db.length, 0);
    assert.equal(healed.dirty_hash.length, 0);

    // 4. 制造重复 frontmatter ID → 必须被拦下并拒绝 --fix
    writeFileSync(join(root, 'workspace/notes/dup-copy.md'), '---\nid: DOC-EXPLICIT-001\n---\n# 重复 ID\n', 'utf8');
    const dupCheck = reconcileDocs(db, { fix: false });
    assert.equal(dupCheck.ok, false);
    assert.equal(dupCheck.dup_ids.length, 1);
    assert.throws(() => reconcileDocs(db, { fix: true }), /重复 ID/);
    db.close();
  } finally {
    cleanupDir(dir);
  }
});

test('M1-3: FTS5 trigram + 2-char Chinese fallback search + telemetry logging', () => {
  const { dir, root, dbPath } = makeFixture();
  try {
    const db = openMemDb(dbPath);
    initSchema(db, { agentId: '061', rootDir: root, includePaths: ['.claude/skills', 'workspace'] });
    indexDocs(db);

    // 3+ 字中文走 FTS5 trigram
    const r1 = searchDocs(db, { query: '防皱眉', sessionId: 'sess-a', outcome: 'pass' });
    assert.equal(r1.engine, 'fts5_trigram');
    assert.equal(r1.count, 1);
    assert.match(r1.hits[0].file_path, /demo-skill\/SKILL\.md$/);

    // 2 字中文走 LIKE 兜底照样命中，且片段必须围绕命中词截窗并带高亮
    const r2 = searchDocs(db, { query: '仙侠', sessionId: 'sess-b', outcome: 'pass' });
    assert.equal(r2.count, 1);
    assert.match(r2.hits[0].snippet, /\[仙侠\]/);

    // 首段无 # 标题而中段有 # 标题的长日志，应回退用文件名作 title
    writeFileSync(
      join(root, 'workspace/notes/session-log.md'),
      '第一行流水\n第二行流水\n第三行流水\n第四行流水\n第五行流水\n第六行流水\n# 中段某个旧章节\n正文提到皱眉柔化细节。\n',
      'utf8'
    );
    indexDocs(db);
    const logRow = db.prepare("SELECT title FROM system_documents WHERE file_path='workspace/notes/session-log.md'").get();
    assert.equal(logRow.title, 'session-log.md');
    const r3 = searchDocs(db, { query: '皱眉' });
    assert.equal(r3.hits.some((h) => /\[皱眉\]/.test(h.snippet)), true);

    const health = computeFieldHealth(db);
    const titleField = health.fields.find((f) => f.table_name === 'system_documents' && f.column_name === 'title');
    assert.ok(titleField, 'title 字段必须在健康度报告里');
    assert.equal(titleField.search_hits_30d, 4);
    assert.equal(titleField.hit_efficacy, 1);
    db.close();
  } finally {
    cleanupDir(dir);
  }
});

test('M1-4: 3-tier Schema governance (L1 lock, L3 exp_ guard, backup+rollback, promote, deprecate)', () => {
  const { dir, root, dbPath, ledgerPath } = makeFixture();
  try {
    const db = openMemDb(dbPath);
    initSchema(db, { agentId: '061', rootDir: root });
    db.close();

    // L1 锁死表拒绝任何扩列或废弃
    assert.throws(() => addField(dbPath, { tableName: 'system_documents', columnName: 'exp_x', tier: 'exp' }), /拒绝修改 L1/);
    assert.throws(() => deprecateField(dbPath, { tableName: 'system_documents', columnName: 'id' }), /拒绝废弃 L1/);
    assert.throws(() => createBizTable(dbPath, { tableName: 'system_custom', columns: ['a:TEXT'] }), /拒绝建表/);

    // 合法建 L2 业务表（通过 MJ 台账导入）
    const imp = importMjLedger(dbPath, ledgerPath);
    assert.equal(imp.imported, 2);

    // L3 实验字段必须 exp_ 开头
    assert.throws(() => addField(dbPath, { tableName: 'mj_jobs', columnName: 'lighting_mood', tier: 'exp' }), /exp_/);

    // 合法加实验字段 + 自动落备份
    const added = addField(dbPath, { tableName: 'mj_jobs', columnName: 'exp_lighting_mood', colType: 'TEXT', tier: 'exp', description: '光影情绪词' });
    assert.equal(added.ok, true);
    assert.equal(existsSync(added.backupPath), true);

    // 重复加同一列触发失败回滚并留 rolled_back 审计记录
    assert.throws(() => addField(dbPath, { tableName: 'mj_jobs', columnName: 'exp_lighting_mood', colType: 'TEXT', tier: 'exp' }), /已存在/);

    // 晋升 L3 → L2 + 软废弃另一个实验字段
    const prom = promoteField(dbPath, { tableName: 'mj_jobs', columnName: 'exp_lighting_mood', note: '14天达标' });
    assert.equal(prom.ok, true);

    addField(dbPath, { tableName: 'mj_jobs', columnName: 'exp_unused_v1', colType: 'TEXT', tier: 'exp' });
    const dep = deprecateField(dbPath, { tableName: 'mj_jobs', columnName: 'exp_unused_v1', note: '30天零检索' });
    assert.equal(dep.ok, true);

    const db2 = openMemDb(dbPath);
    const ins = inspectSchema(db2);
    assert.ok(ins.migrations.some((m) => m.status === 'rolled_back'), '失败迁移必须留 rolled_back 审计');
    assert.ok(readdirSync(join(dir, '.backups')).length >= 3, '每次迁移前必须留备份');

    // 因果边 + rejected 证伪率统计
    const c1 = addCausal(db2, { agentId: '061', source: '加机械眼镜', target: '失去仙风道骨', confidence: 0.8, status: 'hypothesis' });
    const c2 = addCausal(db2, { agentId: '061', source: '全白背景高对比', target: '自动去皱纹', confidence: 0.6, status: 'hypothesis' });
    updateCausalStatus(db2, { id: c2.id, status: 'rejected', evidenceAppend: '实测 v1 仍出现皱眉，需显式写温和微笑' });
    updateCausalStatus(db2, { id: c1.id, status: 'validated', evidenceAppend: '公孙睿 v2 去机械镜过审' });

    const health = computeFieldHealth(db2);
    assert.equal(health.summary.causal_total, 2);
    assert.equal(health.summary.causal_rejected, 1);
    assert.equal(health.summary.causal_falsification_rate, 0.5);
    assert.ok(health.summary.deprecated_or_archived >= 1);
    db2.close();
  } finally {
    cleanupDir(dir);
  }
});

test('M1-5: JSONL text snapshot export + lossless restore into fresh DB', () => {
  const { dir, root, dbPath, ledgerPath } = makeFixture();
  try {
    const db = openMemDb(dbPath);
    initSchema(db, { agentId: '061', rootDir: root, includePaths: ['.claude/skills', 'workspace'] });
    indexDocs(db);
    addCausal(db, { agentId: '061', source: '显式温和微笑提示词', target: '老者立绘不皱眉', confidence: 0.9, status: 'validated' });
    db.close();

    importMjLedger(dbPath, ledgerPath);
    addField(dbPath, { tableName: 'mj_jobs', columnName: 'exp_lighting_mood', colType: 'TEXT', tier: 'exp' });

    const snapPath = join(dir, 'memory-snapshot.jsonl');
    const db2 = openMemDb(dbPath);
    try {
      const rec = reconcileDocs(db2, { fix: false, snapshotPath: snapPath });
      assert.equal(rec.ok, true);
      assert.equal(existsSync(snapPath), true);
    } finally {
      db2.close();
    }

    // 删除原库，从 JSONL 快照 + 磁盘原文重建到全新路径
    const restoredPath = join(dir, 'restored/memory.db');
    const res = restoreFromSnapshot({ dbPath: restoredPath, rootDir: root, snapshotPath: snapPath });
    assert.equal(res.ok, true);
    assert.equal(res.docs_indexed, 2);
    assert.equal(res.biz_rows_restored, 2);
    assert.equal(res.causal_restored, 1);

    // 验证重建后的库可正常 FTS5 检索且 L2/L3 业务表与因果边完整保留
    const rdb = openMemDb(restoredPath);
    const s1 = searchDocs(rdb, { query: '防皱眉' });
    assert.equal(s1.count, 1);
    const s2 = searchDocs(rdb, { query: '公孙睿', tableName: 'mj_jobs', fieldName: 'character_name' });
    assert.equal(s2.count, 1);
    const regCol = rdb.prepare("SELECT tier FROM schema_registry WHERE table_name='mj_jobs' AND column_name='exp_lighting_mood'").get();
    assert.equal(regCol.tier, 'L3_exp');
    rdb.close();
  } finally {
    cleanupDir(dir);
  }
});

test('M1-6: Global fsj mem CLI binary responds cleanly', () => {
  const out = execFileSync(process.execPath, ['D:/Item/fsj-cli/bin/fsj.mjs', 'mem', 'help'], { encoding: 'utf8' });
  assert.match(out, /fsj mem/);
  assert.match(out, /reconcile/);
});
