// fsj mem M1 全量自动化测试（零外部依赖，Node 22+ node:test + node:assert）
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';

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
import { recallDifyAndCompare, syncToDify } from '../src/mem/dify.mjs';
import { readAgentMemOverview } from '../src/mem/overview.mjs';
import {
  addCausal,
  listFieldAliases,
  listReminders,
  migrateSchemaV2,
  recordReminder,
  recordReminderFeedback,
  resolveCanonicalKey,
  upsertFieldAlias,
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
  assert.match(out, /sync-dify/);
  assert.match(out, /recall-dify/);
});

function startMockDifyServer() {
  const state = { datasets: [], docs: new Map(), calls: [] };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const auth = req.headers.authorization || '';
      const url = new URL(req.url, 'http://127.0.0.1');
      state.calls.push({ method: req.method, path: url.pathname, hasAuth: auth.startsWith('Bearer ') });
      if (auth !== 'Bearer dataset-test-secret-key') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'unauthorized', message: 'Invalid token' }));
        return;
      }
      const json = body ? JSON.parse(body) : {};
      res.writeHead(200, { 'Content-Type': 'application/json' });

      if (req.method === 'GET' && url.pathname === '/v1/datasets') {
        res.end(JSON.stringify({ data: state.datasets }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/datasets') {
        const ds = { id: 'ds-' + (state.datasets.length + 1), name: json.name };
        state.datasets.push(ds);
        res.end(JSON.stringify(ds));
        return;
      }
      const createMatch = url.pathname.match(/^\/v1\/datasets\/([^/]+)\/document\/create-by-text$/);
      if (req.method === 'POST' && createMatch) {
        const docId = 'dify-doc-' + (state.docs.size + 1);
        state.docs.set(docId, { id: docId, datasetId: createMatch[1], name: json.name, text: json.text });
        res.end(JSON.stringify({ document: { id: docId, name: json.name } }));
        return;
      }
      const updateMatch = url.pathname.match(/^\/v1\/datasets\/([^/]+)\/documents\/([^/]+)\/update-by-text$/);
      if (req.method === 'POST' && updateMatch) {
        const docId = updateMatch[2];
        state.docs.set(docId, { id: docId, datasetId: updateMatch[1], name: json.name, text: json.text });
        res.end(JSON.stringify({ document: { id: docId, name: json.name } }));
        return;
      }
      const retrieveMatch = url.pathname.match(/^\/v1\/datasets\/([^/]+)\/retrieve$/);
      if (req.method === 'POST' && retrieveMatch) {
        const hits = [...state.docs.values()].map((d, i) => ({
          score: Number((0.92 - i * 0.08).toFixed(4)),
          segment: { content: d.text.slice(0, 120), document: { id: d.id, name: d.name } },
        }));
        res.end(JSON.stringify({ query: { content: json.query }, records: hits }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'not found' }));
    });
  });
  return new Promise((resolveStart) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolveStart({ server, baseUrl: `http://127.0.0.1:${addr.port}`, state });
    });
  });
}

test('M2-1 & M2-2: one-way incremental Dify sync (verified only, no key leak) + recall-dify & exp_dify_chunk_score', async () => {
  const { dir, root, dbPath } = makeFixture();
  // 新增一篇 draft 草稿：必须被 sync-dify 跳过
  writeFileSync(
    join(root, 'workspace/notes/wip-draft.md'),
    '---\nid: DOC-DRAFT-001\ntitle: 未定稿草稿\nstatus: draft\n---\n# 草稿\n尚未验证，禁止同步到 Dify。\n',
    'utf8'
  );
  const envFile = join(dir, '.env.local');
  writeFileSync(envFile, 'DIFY_DATASET_API_KEY=dataset-test-secret-key\n', 'utf8');

  const { server, baseUrl, state } = await startMockDifyServer();
  try {
    const db = openMemDb(dbPath);
    initSchema(db, { agentId: '061', rootDir: root, includePaths: ['.claude/skills', 'workspace'] });
    indexDocs(db);
    db.close();

    // 1. Dry-run 不需要 key 也不发网：2 verified 待新建 + 1 draft 跳过
    const dry = await syncToDify(dbPath, { 'dry-run': true, 'base-url': baseUrl });
    assert.equal(dry.ok, true);
    assert.equal(dry.counts.to_create, 2);
    assert.equal(dry.counts.skipped_unverified, 1);
    assert.equal(state.calls.length, 0);

    // 2. 首次单向同步：自动建 dataset + 只推 2 篇 verified
    const r1 = await syncToDify(dbPath, { 'base-url': baseUrl, 'env-file': envFile });
    assert.equal(r1.ok, true);
    assert.equal(r1.dataset_created, true);
    assert.equal(r1.counts.created, 2);
    assert.equal(r1.counts.updated, 0);
    assert.equal(r1.counts.skipped_unverified, 1);
    assert.equal(state.docs.size, 2, 'draft 草稿绝对不能被上传');

    // 3. 二次幂等重跑：全部 unchanged，0 新建 0 更新
    const callsBefore = state.calls.length;
    const r2 = await syncToDify(dbPath, { 'base-url': baseUrl, 'env-file': envFile });
    assert.equal(r2.ok, true);
    assert.equal(r2.counts.created, 0);
    assert.equal(r2.counts.updated, 0);
    assert.equal(r2.counts.unchanged, 2);
    assert.equal(state.calls.length, callsBefore, '未改动文档不应发任何 Dify 写请求');

    // 4. 修改 1 篇 verified 文档 → 重索引 → 增量同步只更新那 1 篇
    const scenePath = join(root, 'workspace/notes/scene-report.md');
    const updatedBody = readFileSync(scenePath, 'utf8') + '\n追加 M2 实测增量行。\n';
    writeFileSync(scenePath, updatedBody, 'utf8');
    const dbIdx = openMemDb(dbPath);
    indexDocs(dbIdx);
    dbIdx.close();

    const r3 = await syncToDify(dbPath, { 'base-url': baseUrl, 'env-file': envFile });
    assert.equal(r3.ok, true);
    assert.equal(r3.counts.created, 0);
    assert.equal(r3.counts.updated, 1);
    assert.equal(r3.counts.unchanged, 1);
    assert.equal(readFileSync(scenePath, 'utf8'), updatedBody, '单向同步严禁反向改动本地正身文件');

    // 5. 语义召回对比 + L3 exp_dify_chunk_score 埋点
    const recRes = await recallDifyAndCompare(dbPath, {
      query: '防皱眉',
      flags: { 'base-url': baseUrl, 'env-file': envFile, session: 'm2-test', outcome: 'pass' },
    });
    assert.equal(recRes.ok, true);
    assert.equal(recRes.local.count, 1);
    assert.equal(recRes.dify.count, 2);
    assert.equal(recRes.dify.top_score, 0.92);

    // 6. 验证健康度看板自动记录 exp_dify_chunk_score 与 M2 进度，且密钥绝未落库/落快照
    const snapPath = join(dir, 'snapshot.jsonl');
    const dbChk = openMemDb(dbPath);
    const recSnap = reconcileDocs(dbChk, { fix: false, snapshotPath: snapPath });
    assert.equal(recSnap.ok, true);
    const health = computeFieldHealth(dbChk);
    const expField = health.fields.find((f) => f.table_name === 'dify_recall_logs' && f.column_name === 'exp_dify_chunk_score');
    assert.ok(expField, 'exp_dify_chunk_score 必须在 schema_registry 与健康度报告中');
    assert.equal(expField.tier, 'L3_exp');
    assert.equal(expField.search_hits_30d, 2);
    assert.equal(expField.hit_efficacy, 1);
    assert.equal(health.summary.m2_progress.dify_verified_synced, 2);
    assert.equal(health.summary.m2_progress.dify_verified_total, 2);
    dbChk.close();

    const snapRaw = readFileSync(snapPath, 'utf8');
    assert.equal(snapRaw.includes('dataset-test-secret-key'), false, 'API Key 绝不可出现在 JSONL 快照中');
  } finally {
    await new Promise((r) => server.close(r));
    cleanupDir(dir);
  }
});

test('M3-1: Schema v2 four-attribute governance (origin/immutable/confidence), field_aliases, strategy Shannon entropy & read-only overview', () => {
  const { dir, root, dbPath } = makeFixture();
  try {
    const db = openMemDb(dbPath);
    initSchema(db, { agentId: '061-test', rootDir: root, includePaths: ['.claude/skills', 'workspace/notes'], excludeDirs: ['node_modules'] });
    indexDocs(db);

    // 触发多种搜索策略（fts5 + short_like + l2_sql）
    searchDocs(db, { query: '防皱眉柔化' });
    searchDocs(db, { query: '压测' });
    addCausal(db, { agentId: '061-test', source: 'A', target: 'B', status: 'rejected', confidence: 0.9 });
    addCausal(db, { agentId: '061-test', source: 'C', target: 'D', status: 'validated', confidence: 0.85 });
    db.close();

    // 建业务表并指定来源 hap_auto，新增实验字段 agent_custom，测试同义别名写入与解析
    createBizTable(dbPath, { tableName: 'erp_tasks', columns: ['owner:TEXT', 'title:TEXT'], origin: 'hap_auto' });
    addField(dbPath, { tableName: 'erp_tasks', columnName: 'exp_priority', colType: 'TEXT', tier: 'exp', origin: 'agent_custom' });
    upsertFieldAlias(dbPath, { canonicalKey: 'agent_rowid', sourceSystem: 'hap_custom', rawName: 'executor_id', tableHint: 'erp_tasks', note: '测试别名' });

    // 执行幂等无损迁移
    const mig = migrateSchemaV2(dbPath);
    assert.equal(mig.ok, true);

    const db2 = openMemDb(dbPath);
    searchDocs(db2, { query: 'x', tableName: 'erp_tasks', fieldName: 'owner' });
    const aliases = listFieldAliases(db2, { canonicalKey: 'agent_rowid' });
    assert.ok(aliases.length >= 5, '必含预置 agent_rowid 跨端同义映射与新增别名');
    assert.equal(resolveCanonicalKey(db2, { sourceSystem: 'hap_custom', rawName: 'executor_id' }), 'agent_rowid');
    assert.equal(resolveCanonicalKey(db2, { sourceSystem: 'frontmatter', rawName: 'user_rowid' }), 'agent_rowid');
    db2.close();

    // 只读聚合模块验证：四性字段 + 香农熵 > 0 + 废除白送分后无真实提醒反馈即 0 分 + 零写入
    const ov = readAgentMemOverview({ id: '061', label: '061 测试', dbPath });
    assert.equal(ov.ok, true);
    assert.equal(ov.schema_version, '2.1.0');
    assert.equal(ov.entropy_score, 0, '未发生真实提醒与反馈前，绝不白送分');
    assert.ok(ov.search_strategies.shannon_entropy > 0, '三种策略检索应产生非零香农熵');
    assert.equal(ov.search_strategies.fts5, 1);
    assert.equal(ov.search_strategies.short_like, 1);
    assert.equal(ov.search_strategies.l2_sql, 1);
    assert.equal(ov.causal.rejected, 1);
    assert.equal(ov.causal.validated, 1);

    const ownerField = ov.fields.find((f) => f.table_name === 'erp_tasks' && f.column_name === 'owner');
    assert.equal(ownerField.origin, 'hap_auto');
    assert.equal(ownerField.immutable, false);
    assert.equal(ownerField.canonical_key, 'agent_rowid');
    assert.ok(ownerField.confidence >= 0 && ownerField.confidence <= 1);
  } finally {
    cleanupDir(dir);
  }
});

test('M4-1: zero free points on empty DB + tables + 5 causal rows + test searches; score rises only on real reminder feedback', () => {
  const { dir, root, dbPath } = makeFixture();
  try {
    const db = openMemDb(dbPath);
    initSchema(db, { agentId: '052-rubric', rootDir: root, includePaths: ['.claude/skills', 'workspace/notes'], excludeDirs: ['node_modules'] });
    indexDocs(db);
    db.close();

    // 1. 建完业务表 + 手填 5 条因果（含 3 条证伪）+ 跑 10 次无任务归属测试搜索
    createBizTable(dbPath, { tableName: 'work_orders', columns: ['title:TEXT', 'status:TEXT'], origin: 'agent_custom' });
    const db2 = openMemDb(dbPath);
    for (let i = 1; i <= 5; i++) {
      addCausal(db2, {
        agentId: '052-rubric',
        source: `手填原因${i}`,
        target: `手填结果${i}`,
        status: i <= 3 ? 'rejected' : 'validated',
        confidence: 0.9,
      });
    }
    for (let i = 0; i < 6; i++) searchDocs(db2, { query: '防皱眉柔化' });
    for (let i = 0; i < 4; i++) searchDocs(db2, { query: '压测' });

    const h0 = computeFieldHealth(db2);
    assert.equal(h0.summary.entropy_score, 0, '建表 + 手填5条因果 + 10次测试搜索，真实分必须严格为 0');

    // 2. 测试提醒（isTest=true）即使标 useful/rework_avoided 也绝不刷分
    const tr = recordReminder(db2, {
      agentId: '052-rubric',
      taskId: 'test-run-1',
      taskText: '测试刷分',
      title: '测试提醒',
      summary: '不计入真分',
      isTest: true,
    });
    recordReminderFeedback(db2, { id: tr.id, feedback: 'rework_avoided', note: '测试' });
    assert.equal(computeFieldHealth(db2).summary.entropy_score, 0, '测试提醒不得刷分');

    // 3. 真实任务递送 3 条提醒，未反馈前仍为 0 分
    const r1 = recordReminder(db2, { agentId: '052-rubric', taskId: 'task-real-01', taskText: '打包场景包', title: '防皱眉参数', summary: '不要把柔化开满' });
    const r2 = recordReminder(db2, { agentId: '052-rubric', taskId: 'task-real-01', taskText: '打包场景包', title: '缓存指纹', summary: '产物须带内容哈希' });
    const r3 = recordReminder(db2, { agentId: '052-rubric', taskId: 'task-real-01', taskText: '打包场景包', title: '无关旧经验', summary: '仅作噪音对照' });
    assert.equal(computeFieldHealth(db2).summary.entropy_score, 0, '只递提醒不确认有用不得得分');

    // 4. 记真实反馈：1 条避开返工 + 1 条有用 + 1 条无关 → 分数真实上升且战绩字段准确
    recordReminderFeedback(db2, { id: r1.id, feedback: 'rework_avoided', note: '挡住一次返工' });
    recordReminderFeedback(db2, { id: r2.id, feedback: 'useful', note: '省了查文档时间' });
    recordReminderFeedback(db2, { id: r3.id, feedback: 'irrelevant', note: '与本次无关' });
    assert.equal(listReminders(db2, { taskId: 'task-real-01' }).length, 3);
    db2.close();

    const ov = readAgentMemOverview({ id: '052', label: '052 慕容风', dbPath });
    assert.equal(ov.ok, true);
    assert.ok(ov.entropy_score > 0 && ov.entropy_score < 50, `早期 3 条真实反馈应为温和真实分，实得 ${ov.entropy_score}`);
    assert.equal(ov.reminders.delivered, 3);
    assert.equal(ov.reminders.useful, 2);
    assert.equal(ov.reminders.rework_avoided, 1);
    assert.equal(ov.reminders.irrelevant, 1);
    assert.equal(ov.reminders.pending, 0);
    assert.equal(ov.reminders.items.length, 3);
  } finally {
    cleanupDir(dir);
  }
});
