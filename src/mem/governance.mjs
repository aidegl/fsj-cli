// fsj mem · 三层 Schema 治理引擎（L1 硬锁 / 变更前备份+完整性校验+自动回滚 / 健康度指标 / 因果表）
import { copyFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  L1_LOCKED_TABLES,
  DEFAULT_FIELD_ALIASES,
  VALID_STRATEGIES,
  VALID_REMINDER_FEEDBACK,
  assertIdent,
  assertOrigin,
  assertSqlType,
  ensureSubconsciousTables,
  ensureV2Governance,
  nowIso8,
  today8,
  openMemDb,
} from './schema.mjs';

function backupDb(db, dbPath, opLabel) {
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } catch {}
  const backupDir = join(dirname(dbPath), '.backups');
  mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = join(backupDir, `memory-${stamp}-${opLabel}.db`);
  copyFileSync(dbPath, backupPath);
  return backupPath;
}

function tableExists(db, tableName) {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(tableName);
  return Boolean(row);
}

function getTableColumns(db, tableName) {
  assertIdent(tableName, '表名');
  return db.prepare(`PRAGMA table_info("${tableName}")`).all();
}

export function logTelemetry(db, { action, tableName, columnName, queryText = null, hitCount = 1, sessionId = null, outcome = null, strategy = null }) {
  const ts = nowIso8();
  const day = ts.slice(0, 10);
  const cols = db.prepare('PRAGMA table_info("query_telemetry")').all().map((c) => c.name);
  const cleanStrategy = strategy && VALID_STRATEGIES.has(strategy) ? strategy : null;
  if (cols.includes('strategy')) {
    db.prepare(`
      INSERT INTO query_telemetry (ts, day, action, table_name, column_name, strategy, query_text, hit_count, session_id, outcome)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(ts, day, action, tableName, columnName, cleanStrategy, queryText, hitCount, sessionId, outcome);
  } else {
    db.prepare(`
      INSERT INTO query_telemetry (ts, day, action, table_name, column_name, query_text, hit_count, session_id, outcome)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(ts, day, action, tableName, columnName, queryText, hitCount, sessionId, outcome);
  }
}

export function migrateSchemaV2(dbPath) {
  return runGuardedMigration(
    dbPath,
    { op: 'migrate_v2_governance', tableName: 'schema_registry', tier: 'L1_locked', note: '补齐 origin/immutable/confidence/field_aliases/query_telemetry.strategy（无损）' },
    (db) => {
      ensureV2Governance(db);
      return 'ensureV2Governance(origin, immutable, confidence, field_aliases, query_telemetry.strategy)';
    }
  );
}

export function listFieldAliases(db, { canonicalKey = null, sourceSystem = null } = {}) {
  if (!tableExists(db, 'field_aliases')) {
    return DEFAULT_FIELD_ALIASES
      .map(([ck, src, raw, hint, note]) => ({ canonical_key: ck, source_system: src, raw_name: raw, table_hint: hint, note }))
      .filter((r) => (!canonicalKey || r.canonical_key === canonicalKey) && (!sourceSystem || r.source_system === sourceSystem));
  }
  const where = [];
  const params = [];
  if (canonicalKey) { where.push('canonical_key = ?'); params.push(canonicalKey); }
  if (sourceSystem) { where.push('source_system = ?'); params.push(sourceSystem); }
  const sql = `SELECT * FROM field_aliases ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY canonical_key, source_system, raw_name`;
  return db.prepare(sql).all(...params);
}

export function upsertFieldAlias(dbPath, { canonicalKey, sourceSystem, rawName, tableHint = '', note = '' }) {
  assertIdent(canonicalKey, '标准键 canonical_key');
  assertIdent(sourceSystem, '来源系统 source_system');
  if (!rawName || !String(rawName).trim()) throw new Error('raw_name 不能为空');
  return runGuardedMigration(
    dbPath,
    { op: 'upsert_alias', tableName: 'field_aliases', columnName: canonicalKey, tier: 'L1_locked', note: `${sourceSystem}:${rawName} -> ${canonicalKey}` },
    (db) => {
      ensureV2Governance(db);
      const ts = nowIso8();
      db.prepare(`
        INSERT INTO field_aliases (canonical_key, source_system, raw_name, table_hint, note, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_system, raw_name) DO UPDATE SET
          canonical_key = excluded.canonical_key,
          table_hint = excluded.table_hint,
          note = excluded.note
      `).run(canonicalKey, sourceSystem, String(rawName).trim(), String(tableHint || ''), String(note || ''), ts);
      return `UPSERT field_aliases (${sourceSystem}:${rawName} -> ${canonicalKey})`;
    }
  );
}

export function resolveCanonicalKey(db, { sourceSystem = null, rawName }) {
  const aliases = listFieldAliases(db, sourceSystem ? { sourceSystem } : {});
  const exact = aliases.find((a) => a.raw_name === rawName && (!sourceSystem || a.source_system === sourceSystem));
  return exact ? exact.canonical_key : null;
}

// 执行受保护 DDL：先备份 → 执行 → PRAGMA integrity_check → 失败自动从备份还原
function runGuardedMigration(dbPath, { op, tableName, columnName = null, tier = null, note = '' }, mutator) {
  let db = openMemDb(dbPath);
  const backupPath = backupDb(db, dbPath, op);
  const ts = nowIso8();
  let sqlExecuted = '';
  try {
    db.exec('BEGIN IMMEDIATE;');
    sqlExecuted = mutator(db) || '';
    const chk = db.prepare('PRAGMA integrity_check;').get();
    if (!chk || chk.integrity_check !== 'ok') {
      throw new Error('SQLite integrity_check 未通过：' + JSON.stringify(chk));
    }
    db.prepare(`
      INSERT INTO schema_migrations (op, table_name, column_name, tier, sql_executed, backup_path, status, note, applied_at)
      VALUES (?, ?, ?, ?, ?, ?, 'applied', ?, ?)
    `).run(op, tableName, columnName, tier, sqlExecuted, backupPath, note, ts);
    db.exec('COMMIT;');
    db.close();
    return { ok: true, op, tableName, columnName, tier, backupPath, sqlExecuted };
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    try { db.close(); } catch {}
    // 自动用变更前备份恢复，确保零半截态
    if (existsSync(backupPath)) {
      copyFileSync(backupPath, dbPath);
    }
    // 在恢复后的库中记录回滚审计行
    try {
      const rdb = openMemDb(dbPath);
      rdb.prepare(`
        INSERT INTO schema_migrations (op, table_name, column_name, tier, sql_executed, backup_path, status, note, applied_at)
        VALUES (?, ?, ?, ?, ?, ?, 'rolled_back', ?, ?)
      `).run(op, tableName, columnName, tier, sqlExecuted || '(failed before sql)', backupPath, String(err.message), ts);
      rdb.close();
    } catch {}
    throw err;
  }
}

export function createBizTable(dbPath, { tableName, columns, description = '', origin = 'agent_custom' }) {
  assertIdent(tableName, '业务表名');
  const cleanOrigin = assertOrigin(origin);
  if (L1_LOCKED_TABLES.has(tableName) || tableName.startsWith('system_')) {
    throw new Error(`拒绝建表 "${tableName}"：system_* 与 L1 系统表名受保护，专员业务表请使用领域名（如 mj_jobs / scene_builds）`);
  }
  if (!Array.isArray(columns) || !columns.length) {
    throw new Error('create-table 至少需要一个字段定义（格式：name:TYPE）');
  }

  const parsedCols = columns.map((c) => {
    const [rawName, rawType = 'TEXT'] = typeof c === 'string' ? c.split(':') : [c.name, c.type];
    assertIdent(rawName, '字段名');
    const colType = assertSqlType(rawType);
    const tier = rawName.startsWith('exp_') ? 'L3_exp' : 'L2_biz';
    return { name: rawName, type: colType, tier, desc: typeof c === 'object' && c.description ? c.description : '' };
  });

  const hasId = parsedCols.some((c) => c.name === 'id');
  const colDefs = [
    ...(hasId ? [] : ['"id" TEXT PRIMARY KEY']),
    ...parsedCols.map((c) => (c.name === 'id' ? `"id" ${c.type} PRIMARY KEY` : `"${c.name}" ${c.type}`)),
    '"created_at" TEXT NOT NULL',
    '"updated_at" TEXT NOT NULL',
  ];

  return runGuardedMigration(
    dbPath,
    { op: 'create_table', tableName, tier: 'L2_biz', note: description },
    (db) => {
      if (tableExists(db, tableName)) {
        throw new Error(`表 "${tableName}" 已存在，请使用 add-field 扩列`);
      }
      const sql = `CREATE TABLE "${tableName}" (${colDefs.join(', ')});`;
      db.exec(sql);
      ensureV2Governance(db);
      const ts = nowIso8();
      const ins = db.prepare(`
        INSERT OR REPLACE INTO schema_registry
          (table_name, column_name, col_type, tier, origin, immutable, confidence, status, description, observation_days, change_count, null_rate, drift_rate, stability_score, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 0, 0.5, 'active', ?, ?, 0, 0.0, 0.0, 1.0, ?, ?)
      `);
      if (!hasId) ins.run(tableName, 'id', 'TEXT', 'L2_biz', cleanOrigin, '业务行主键', 0, ts, ts);
      for (const c of parsedCols) {
        ins.run(tableName, c.name, c.type, c.tier, cleanOrigin, c.desc || description, c.tier === 'L3_exp' ? 14 : 0, ts, ts);
      }
      ins.run(tableName, 'created_at', 'TEXT', 'L2_biz', cleanOrigin, '创建时间', 0, ts, ts);
      ins.run(tableName, 'updated_at', 'TEXT', 'L2_biz', cleanOrigin, '更新时间', 0, ts, ts);
      return sql;
    }
  );
}

export function addField(dbPath, { tableName, columnName, colType = 'TEXT', tier = 'exp', origin = 'agent_custom', description = '', observationDays = 14 }) {
  assertIdent(tableName, '表名');
  assertIdent(columnName, '字段名');
  const sqlType = assertSqlType(colType);
  const cleanOrigin = assertOrigin(origin);

  if (L1_LOCKED_TABLES.has(tableName) || tableName.startsWith('system_')) {
    throw new Error(`拒绝修改 L1 锁死表 "${tableName}"：系统标准化表结构不可由专员扩列（请建专员业务表或走 052 架构升级）`);
  }

  const normalizedTier = tier === 'biz' || tier === 'L2_biz' ? 'L2_biz' : tier === 'exp' || tier === 'L3_exp' ? 'L3_exp' : null;
  if (!normalizedTier) {
    throw new Error(`非法 tier "${tier}"：仅允许 biz (L2 自治) 或 exp (L3 实验)`);
  }
  if (normalizedTier === 'L3_exp' && !columnName.startsWith('exp_')) {
    throw new Error(`实验区字段必须以 "exp_" 开头（收到 "${columnName}"），便于睡眠体检自动识别与晋升/淘汰`);
  }

  return runGuardedMigration(
    dbPath,
    { op: 'add_field', tableName, columnName, tier: normalizedTier, note: description },
    (db) => {
      if (!tableExists(db, tableName)) {
        throw new Error(`目标表 "${tableName}" 不存在，请先运行 fsj mem schema create-table`);
      }
      const existing = getTableColumns(db, tableName);
      if (existing.some((c) => c.name === columnName)) {
        throw new Error(`字段 "${tableName}.${columnName}" 已存在，禁止重复添加或直接覆写类型`);
      }
      ensureV2Governance(db);
      const sql = `ALTER TABLE "${tableName}" ADD COLUMN "${columnName}" ${sqlType};`;
      db.exec(sql);
      const ts = nowIso8();
      db.prepare(`
        INSERT INTO schema_registry
          (table_name, column_name, col_type, tier, origin, immutable, confidence, status, description, observation_days, change_count, null_rate, drift_rate, stability_score, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 0, 0.5, 'active', ?, ?, 0, 0.0, 0.0, 1.0, ?, ?)
      `).run(tableName, columnName, sqlType, normalizedTier, cleanOrigin, description, normalizedTier === 'L3_exp' ? observationDays : 0, ts, ts);
      return sql;
    }
  );
}

export function promoteField(dbPath, { tableName, columnName, note = '' }) {
  assertIdent(tableName, '表名');
  assertIdent(columnName, '字段名');
  if (L1_LOCKED_TABLES.has(tableName)) {
    throw new Error(`拒绝操作 L1 锁死表 "${tableName}"`);
  }
  return runGuardedMigration(
    dbPath,
    { op: 'promote_field', tableName, columnName, tier: 'L2_biz', note },
    (db) => {
      const reg = db.prepare('SELECT * FROM schema_registry WHERE table_name=? AND column_name=?').get(tableName, columnName);
      if (!reg) throw new Error(`未在 schema_registry 找到 "${tableName}.${columnName}"`);
      if (reg.tier === 'L1_locked') throw new Error('L1 锁死字段已是最高标准，无需晋升');
      if (reg.tier === 'L2_biz') throw new Error(`"${tableName}.${columnName}" 已是 L2 自治字段（晋升 L1 需跨 ≥3 岗复现并经 052+东城评审）`);
      if (reg.status !== 'active') throw new Error(`仅 active 状态的实验字段可晋升（当前：${reg.status}）`);
      const ts = nowIso8();
      db.prepare(`
        UPDATE schema_registry
        SET tier='L2_biz', change_count=change_count+1, updated_at=?
        WHERE table_name=? AND column_name=?
      `).run(ts, tableName, columnName);
      logTelemetry(db, { action: 'promote', tableName, columnName, queryText: note || 'promote L3->L2', hitCount: 1 });
      return `UPDATE schema_registry SET tier='L2_biz' WHERE table_name='${tableName}' AND column_name='${columnName}'`;
    }
  );
}

export function deprecateField(dbPath, { tableName, columnName, note = '' }) {
  assertIdent(tableName, '表名');
  assertIdent(columnName, '字段名');
  if (L1_LOCKED_TABLES.has(tableName)) {
    throw new Error(`拒绝废弃 L1 系统标准化锁死字段 "${tableName}.${columnName}"`);
  }
  return runGuardedMigration(
    dbPath,
    { op: 'deprecate_field', tableName, columnName, tier: 'deprecated', note },
    (db) => {
      const reg = db.prepare('SELECT * FROM schema_registry WHERE table_name=? AND column_name=?').get(tableName, columnName);
      if (!reg) throw new Error(`未在 schema_registry 找到 "${tableName}.${columnName}"`);
      if (reg.tier === 'L1_locked') throw new Error(`拒绝废弃 L1 锁死字段 "${tableName}.${columnName}"`);
      const ts = nowIso8();
      db.prepare(`
        UPDATE schema_registry
        SET status='deprecated', change_count=change_count+1, updated_at=?
        WHERE table_name=? AND column_name=?
      `).run(ts, tableName, columnName);
      logTelemetry(db, { action: 'deprecate', tableName, columnName, queryText: note || 'soft deprecate', hitCount: 1 });
      return `UPDATE schema_registry SET status='deprecated' WHERE table_name='${tableName}' AND column_name='${columnName}'`;
    }
  );
}

export function inspectSchema(db) {
  const tables = db.prepare(`
    SELECT name FROM sqlite_master
    WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'
    ORDER BY name
  `).all().map((r) => r.name);

  const registry = db.prepare('SELECT * FROM schema_registry ORDER BY tier, table_name, column_name').all();
  const migrations = db.prepare('SELECT * FROM schema_migrations ORDER BY version DESC LIMIT 20').all();
  const counts = {};
  for (const t of tables) {
    assertIdent(t, '表名');
    counts[t] = db.prepare(`SELECT COUNT(*) AS c FROM "${t}"`).get().c;
  }
  return { tables, counts, registry, migrations };
}

export function computeSearchStrategies(db) {
  const counts = { fts5: 0, short_like: 0, l2_sql: 0, tree_path: 0, dify: 0 };
  const qtCols = db.prepare('PRAGMA table_info("query_telemetry")').all().map((c) => c.name);
  const hasStrategy = qtCols.includes('strategy');

  // 对单次 search 事件去重（documents 搜索会同时记 id + title 两条，按 id/ts/table 归并或过滤 id 重复行）
  const rows = db.prepare(`
    SELECT table_name, column_name, query_text, ${hasStrategy ? 'strategy' : 'NULL AS strategy'}
    FROM query_telemetry
    WHERE action = 'search' AND NOT (table_name = 'system_documents' AND column_name = 'id')
  `).all();

  for (const r of rows) {
    let strat = r.strategy;
    if (!strat || !VALID_STRATEGIES.has(strat)) {
      if (r.column_name === 'exp_dify_chunk_score' || String(r.query_text || '').startsWith('dify:')) strat = 'dify';
      else if (r.table_name !== 'system_documents') strat = 'l2_sql';
      else if (String(r.query_text || '').trim().length <= 2) strat = 'short_like';
      else strat = 'fts5';
    }
    counts[strat] = (counts[strat] || 0) + 1;
  }

  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  let entropy = 0;
  let activeKinds = 0;
  if (total > 0) {
    for (const c of Object.values(counts)) {
      if (c > 0) {
        activeKinds += 1;
        const p = c / total;
        entropy -= p * Math.log2(p);
      }
    }
  }
  const maxEntropy = Math.log2(Object.keys(counts).length); // log2(5) ≈ 2.3219
  const norm = maxEntropy > 0 ? Number((entropy / maxEntropy).toFixed(3)) : 0;
  return {
    ...counts,
    total,
    active_kinds: activeKinds,
    shannon_entropy: Number(entropy.toFixed(3)),
    shannon_norm: norm,
  };
}

// 真实提醒与反馈统计（仅统计 is_test=0 且带真实 task_id 的实战提醒；测试搜索与测试提醒不计分）
// 口径（026 12-17 定、01 批）：用上＝feedback ∈ {useful, rework_avoided}；没用上＝irrelevant＋没反馈；用上率＝用上 ÷ 递出。
// 旧算法率（useful ÷ judged）暂留两个星期做新旧对照，之后删。
export function computeReminderStats(db, { recentLimit = 30 } = {}) {
  if (!tableExists(db, 'subconscious_reminders')) {
    return {
      delivered: 0,
      judged: 0,
      useful: 0,
      rework_avoided: 0,
      irrelevant: 0,
      pending: 0,
      test_count: 0,
      useful_rate: null,
      unused: 0,
      no_feedback: 0,
      old_useful_rate: null,
      items: [],
    };
  }
  const agg = db.prepare(`
    SELECT
      SUM(CASE WHEN is_test = 0 AND trim(coalesce(task_id, '')) != '' THEN 1 ELSE 0 END) AS delivered,
      SUM(CASE WHEN is_test = 0 AND trim(coalesce(task_id, '')) != '' AND feedback IS NOT NULL THEN 1 ELSE 0 END) AS judged,
      SUM(CASE WHEN is_test = 0 AND trim(coalesce(task_id, '')) != '' AND feedback IN ('useful', 'rework_avoided') THEN 1 ELSE 0 END) AS useful,
      SUM(CASE WHEN is_test = 0 AND trim(coalesce(task_id, '')) != '' AND feedback = 'rework_avoided' THEN 1 ELSE 0 END) AS rework_avoided,
      SUM(CASE WHEN is_test = 0 AND trim(coalesce(task_id, '')) != '' AND feedback = 'irrelevant' THEN 1 ELSE 0 END) AS irrelevant,
      SUM(CASE WHEN is_test = 0 AND trim(coalesce(task_id, '')) != '' AND feedback IS NULL THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN is_test = 1 THEN 1 ELSE 0 END) AS test_count
    FROM subconscious_reminders
  `).get();

  const delivered = Number(agg?.delivered || 0);
  const judged = Number(agg?.judged || 0);
  const useful = Number(agg?.useful || 0);
  const reworkAvoided = Number(agg?.rework_avoided || 0);
  const irrelevant = Number(agg?.irrelevant || 0);
  const pending = Number(agg?.pending || 0);
  const testCount = Number(agg?.test_count || 0);
  // 新口径：没用上 = irrelevant + 没反馈（分母＝递出）
  const unused = delivered - useful;
  const usefulRate = delivered > 0 ? Number((useful / delivered).toFixed(3)) : null;
  // 旧算法率（分母＝有反馈）只留两个星期对照，别再往上盖新指标
  const oldUsefulRate = judged > 0 ? Number((useful / judged).toFixed(3)) : null;

  const items = db.prepare(`
    SELECT id, agent_id, task_id, session_id, task_text, insight_id, source_doc_id, source_path, title, summary, category,
           match_score, delivered_at, feedback, feedback_note, feedback_at, is_test
    FROM subconscious_reminders
    WHERE is_test = 0
    ORDER BY delivered_at DESC
    LIMIT ?
  `).all(recentLimit);

  return {
    delivered,
    judged,
    useful,
    rework_avoided: reworkAvoided,
    irrelevant,
    pending,
    test_count: testCount,
    useful_rate: usefulRate,
    unused,
    no_feedback: pending,
    old_useful_rate: oldUsefulRate,
    items,
  };
}

// 实战总分（悬浮窗折算分，0..100）：只用「用上率 × 递出条数折算（递满 50 条算满）」。
// 旧的「帮避开返工」后 40 分项已删——那种反馈 150 条里只有 3 条，恒为 0；原始两数（用上率、递出条数）在 reminders 块里直接看。
export function computeRealValueScore(reminderStats) {
  const delivered = Number(reminderStats?.delivered || 0);
  const usefulRate = Number(reminderStats?.useful_rate || 0);
  if (delivered <= 0 || usefulRate <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round(usefulRate * Math.min(1, delivered / 50) * 100)));
}

export function recordReminder(db, {
  agentId,
  taskId,
  taskText,
  sessionId = null,
  insightId = null,
  sourceDocId = null,
  sourcePath = null,
  title,
  summary,
  category = 'pitfall',
  matchScore = 0,
  isTest = false,
  isProbe = false,
}) {
  ensureSubconsciousTables(db);
  if (!taskId || !String(taskId).trim()) throw new Error('task_id 不能为空');
  if (!title || !String(title).trim()) throw new Error('提醒 title 不能为空');
  const id = 'REM-' + randomUUID().slice(0, 8);
  const ts = nowIso8();
  const cleanCat = ['pitfall', 'lesson', 'rule', 'experience'].includes(category) ? category : 'pitfall';
  const cleanTitle = String(title).trim().slice(0, 200);
  const cleanSummary = String(summary || '').trim().slice(0, 600);
  const cleanScore = Number(matchScore || 0);
  db.prepare(`
    INSERT INTO subconscious_reminders
      (id, agent_id, task_id, session_id, task_text, insight_id, source_doc_id, source_path, title, summary, category, match_score, delivered_at, is_test, is_probe)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    String(agentId || 'unknown'),
    String(taskId).trim(),
    sessionId ? String(sessionId) : null,
    String(taskText || '').slice(0, 500),
    insightId ? String(insightId) : null,
    sourceDocId ? String(sourceDocId) : null,
    sourcePath ? String(sourcePath) : null,
    cleanTitle,
    cleanSummary,
    cleanCat,
    cleanScore,
    ts,
    isTest ? 1 : 0,
    isProbe ? 1 : 0
  );
  return {
    id,
    agent_id: String(agentId || 'unknown'),
    task_id: String(taskId).trim(),
    session_id: sessionId ? String(sessionId) : null,
    insight_id: insightId ? String(insightId) : null,
    source_path: sourcePath ? String(sourcePath) : null,
    title: cleanTitle,
    summary: cleanSummary,
    category: cleanCat,
    match_score: cleanScore,
    delivered_at: ts,
    is_test: isTest ? 1 : 0,
  };
}

// 反馈闭环：有用/避开返工给对应经验加权；累计被判无关 3 次的经验自动归档，不再递出
export const IRRELEVANT_ARCHIVE_THRESHOLD = 3;

export function recordReminderFeedback(db, { id, feedback, note = '' }) {
  ensureSubconsciousTables(db);
  const fb = String(feedback || '').trim();
  if (!VALID_REMINDER_FEEDBACK.has(fb)) {
    throw new Error(`非法反馈 "${feedback}"：仅允许 useful（有用）/ irrelevant（无关）/ rework_avoided（避开一次返工）`);
  }
  const row = db.prepare('SELECT * FROM subconscious_reminders WHERE id = ?').get(id);
  if (!row) throw new Error(`未找到提醒记录 "${id}"`);
  const ts = nowIso8();
  db.prepare(`
    UPDATE subconscious_reminders
    SET feedback = ?, feedback_note = ?, feedback_at = ?
    WHERE id = ?
  `).run(fb, String(note || '').slice(0, 500), ts, id);

  let insight = null;
  if (row.insight_id) {
    if (fb === 'irrelevant') {
      db.prepare(`
        UPDATE subconscious_insights
        SET irrelevant_count = irrelevant_count + 1,
            status = CASE WHEN irrelevant_count + 1 >= ? THEN 'archived' ELSE status END,
            updated_at = ?
        WHERE id = ?
      `).run(IRRELEVANT_ARCHIVE_THRESHOLD, ts, row.insight_id);
    } else {
      db.prepare(`
        UPDATE subconscious_insights
        SET useful_count = useful_count + 1, updated_at = ?
        WHERE id = ?
      `).run(ts, row.insight_id);
    }
    insight = db.prepare('SELECT id, status, useful_count, irrelevant_count FROM subconscious_insights WHERE id = ?').get(row.insight_id) || null;
  }
  return { id, prev_feedback: row.feedback, feedback: fb, feedback_note: String(note || ''), feedback_at: ts, insight };
}

export function listReminders(db, { taskId = null, feedback = null, includeTest = false, limit = 50 } = {}) {
  if (!tableExists(db, 'subconscious_reminders')) return [];
  const where = [];
  const params = [];
  if (!includeTest) where.push('is_test = 0');
  if (taskId) { where.push('task_id = ?'); params.push(taskId); }
  if (feedback === 'pending') where.push('feedback IS NULL');
  else if (feedback) { where.push('feedback = ?'); params.push(feedback); }
  params.push(Number(limit) || 50);
  const sql = `
    SELECT * FROM subconscious_reminders
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY delivered_at DESC
    LIMIT ?
  `;
  return db.prepare(sql).all(...params);
}

// 列表的真实总数（与 listReminders 同一套过滤条件，不含 limit）——cli 印「共 N 条」用
export function countReminders(db, { taskId = null, feedback = null, includeTest = false } = {}) {
  if (!tableExists(db, 'subconscious_reminders')) return 0;
  const where = [];
  const params = [];
  if (!includeTest) where.push('is_test = 0');
  if (taskId) { where.push('task_id = ?'); params.push(taskId); }
  if (feedback === 'pending') where.push('feedback IS NULL');
  else if (feedback) { where.push('feedback = ?'); params.push(feedback); }
  const sql = `SELECT COUNT(*) AS c FROM subconscious_reminders ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`;
  return Number(db.prepare(sql).get(...params)?.c || 0);
}

export function computeFieldHealth(db, { readOnly = false } = {}) {
  const since30d = new Date(Date.now() + 8 * 3600 * 1000 - 30 * 86400 * 1000).toISOString().slice(0, 10);
  const regRows = db.prepare('SELECT * FROM schema_registry ORDER BY tier, table_name, column_name').all();
  const aliases = listFieldAliases(db);
  const aliasByTableCol = new Map();
  const aliasByRawNonGeneric = new Map();
  const GENERIC_COL_NAMES = new Set(['id', 'status', 'title', 'created_at', 'updated_at', 'note', 'description']);
  for (const a of aliases) {
    if (a.table_hint) aliasByTableCol.set(`${a.table_hint}.${a.raw_name}`, a.canonical_key);
    if (!GENERIC_COL_NAMES.has(a.raw_name) && !aliasByRawNonGeneric.has(a.raw_name)) {
      aliasByRawNonGeneric.set(a.raw_name, a.canonical_key);
    }
  }

  // 因果统计提前算，供字段置信度公式实算使用
  const causalRows = db.prepare('SELECT id, source, target, relation, confidence, evidence, status, created_at, updated_at FROM causal_relations ORDER BY updated_at DESC').all();
  const cStat = {
    total: causalRows.length,
    hypothesis: causalRows.filter((c) => c.status === 'hypothesis').length,
    supported: causalRows.filter((c) => c.status === 'supported').length,
    validated: causalRows.filter((c) => c.status === 'validated').length,
    rejected: causalRows.filter((c) => c.status === 'rejected').length,
  };
  const causalFalsificationRate = cStat.total > 0 ? Number((cStat.rejected / cStat.total).toFixed(3)) : null;

  const telByField = new Map();
  const telRows = db.prepare(`
    SELECT
      table_name,
      column_name,
      SUM(CASE WHEN action='search' THEN hit_count ELSE 0 END) AS search_hits_30d,
      COUNT(*) AS total_events_30d,
      COUNT(DISTINCT day) AS active_days_30d,
      COUNT(DISTINCT CASE WHEN session_id IS NOT NULL THEN session_id END) AS sessions_30d,
      SUM(CASE WHEN outcome='pass' THEN 1 ELSE 0 END) AS pass_cnt,
      SUM(CASE WHEN outcome IS NOT NULL THEN 1 ELSE 0 END) AS judged_cnt
    FROM query_telemetry
    WHERE day >= ?
    GROUP BY table_name, column_name
  `).all(since30d);
  for (const t of telRows) {
    telByField.set(`${t.table_name}.${t.column_name}`, t);
  }

  const regCols = db.prepare('PRAGMA table_info("schema_registry")').all().map((c) => c.name);
  const canPersistConf = !readOnly && regCols.includes('confidence');
  const updConfStmt = canPersistConf
    ? db.prepare('UPDATE schema_registry SET confidence = ?, null_rate = ?, stability_score = ? WHERE table_name = ? AND column_name = ?')
    : null;

  // 采样每个业务/系统表的空值率，实算四性置信度与稳定性
  const fields = [];
  for (const r of regRows) {
    let nullRate = r.null_rate;
    let totalRows = 0;
    if (tableExists(db, r.table_name)) {
      try {
        const stat = db.prepare(`SELECT COUNT(*) AS n, SUM(CASE WHEN "${r.column_name}" IS NULL OR "${r.column_name}" = '' THEN 1 ELSE 0 END) AS nulls FROM "${r.table_name}"`).get();
        totalRows = stat.n || 0;
        nullRate = totalRows > 0 ? Number(((stat.nulls || 0) / totalRows).toFixed(3)) : 0;
      } catch {}
    }

    const driftPenalty = Math.min(1, r.drift_rate || 0);
    const changePenalty = Math.min(0.5, (r.change_count || 0) * 0.1);
    const stability = Number(Math.max(0, 1 - (changePenalty + nullRate * 0.4 + driftPenalty * 0.5)).toFixed(3));

    const tel = telByField.get(`${r.table_name}.${r.column_name}`) || {
      search_hits_30d: 0,
      total_events_30d: 0,
      active_days_30d: 0,
      sessions_30d: 0,
      pass_cnt: 0,
      judged_cnt: 0,
    };

    const usageFreq = Number((tel.active_days_30d / 30).toFixed(3));
    const hitEfficacy = tel.judged_cnt > 0 ? Number((tel.pass_cnt / tel.judged_cnt).toFixed(3)) : null;

    // 置信度硬公式（禁主观打分）：0.4×非空填充率 + 0.3×30日查询命中率 + 0.3×(1-因果证伪率)
    const nonNullRate = totalRows > 0 ? Math.max(0, 1 - nullRate) : (r.tier === 'L1_locked' ? 1 : 0.5);
    const effectiveHits = r.tier === 'L1_locked'
      ? Math.max(tel.search_hits_30d, tel.total_events_30d)
      : tel.search_hits_30d;
    const hitRate30d = Math.min(1, effectiveHits / 10);
    // 字段关联因果证伪率：若因果边明确提及该字段则取字段级证伪率；否则 L1 根基字段为 0，L2/L3 按全局证伪率折算参考
    const relatedCausal = causalRows.filter((c) =>
      `${c.source} ${c.target} ${c.evidence}`.includes(r.column_name)
    );
    const fieldFalsificationRate = relatedCausal.length > 0
      ? relatedCausal.filter((c) => c.status === 'rejected').length / relatedCausal.length
      : (r.tier === 'L1_locked' ? 0 : (causalFalsificationRate || 0) * 0.25);
    const confidence = Number(Math.max(0, Math.min(1,
      0.4 * nonNullRate + 0.3 * hitRate30d + 0.3 * (1 - fieldFalsificationRate)
    )).toFixed(3));

    if (updConfStmt) {
      try { updConfStmt.run(confidence, nullRate, stability, r.table_name, r.column_name); } catch {}
    }

    const origin = r.origin || (r.tier === 'L1_locked' ? 'org_std' : 'agent_custom');
    const immutable = r.immutable !== undefined ? Boolean(r.immutable) : (r.tier === 'L1_locked');
    const canonicalKey = aliasByTableCol.get(`${r.table_name}.${r.column_name}`)
      || aliasByRawNonGeneric.get(r.column_name)
      || null;

    let verdict = '稳态运行';
    let recommendation = '继续观测';
    if (r.tier === 'L1_locked') {
      verdict = '健康锁死';
      recommendation = '系统标准化基石字段，不可修改';
    } else if (r.status === 'deprecated') {
      verdict = '已软废弃';
      recommendation = '冷置观察期后随迁移归档';
    } else if (r.tier === 'L3_exp') {
      if (tel.search_hits_30d >= 10 && stability >= 0.88 && (hitEfficacy === null || hitEfficacy >= 0.75)) {
        verdict = '达晋升线';
        recommendation = '建议执行 fsj mem schema promote 升为 L2 自治字段';
      } else if (stability < 0.6) {
        verdict = '漂移告警';
        recommendation = '空值或漂移过高，建议收敛枚举或与既有字段合并';
      } else if (tel.search_hits_30d === 0 && tel.total_events_30d === 0) {
        verdict = '待激活/冷置';
        recommendation = '观察窗满 30 天仍零检索则软废弃';
      } else {
        verdict = '实验观测中';
        recommendation = '继续积累检索与任务验收样本';
      }
    } else if (r.tier === 'L2_biz') {
      if (stability < 0.7) {
        verdict = '稳定性偏低';
        recommendation = '检查空值率或字段语义拆分';
      } else {
        verdict = '专员自治健康';
        recommendation = '维持本岗自治维护';
      }
    }

    fields.push({
      table_name: r.table_name,
      column_name: r.column_name,
      col_type: r.col_type,
      tier: r.tier,
      origin,
      immutable,
      canonical_key: canonicalKey,
      confidence,
      confidence_breakdown: {
        non_null_rate: Number(nonNullRate.toFixed(3)),
        hit_rate_30d: Number(hitRate30d.toFixed(3)),
        falsification_rate: Number(fieldFalsificationRate.toFixed(3)),
      },
      status: r.status,
      total_rows: totalRows,
      search_hits_30d: tel.search_hits_30d,
      total_events_30d: tel.total_events_30d,
      active_days_30d: tel.active_days_30d,
      usage_freq_30d: usageFreq,
      null_rate: nullRate,
      stability_score: stability,
      hit_efficacy: hitEfficacy,
      verdict,
      recommendation,
    });
  }

  const depCount = regRows.filter((r) => r.status === 'deprecated' || r.status === 'archived').length;
  const nonL1Count = regRows.filter((r) => r.tier !== 'L1_locked').length;
  const activeFields = fields.filter((f) => f.status === 'active');
  const l1Count = activeFields.filter((f) => f.tier === 'L1_locked').length;
  const l2Count = activeFields.filter((f) => f.tier === 'L2_biz').length;
  const l3Count = activeFields.filter((f) => f.tier === 'L3_exp').length;
  const deadExpCount = activeFields.filter((f) => f.tier === 'L3_exp' && f.search_hits_30d === 0 && f.total_events_30d === 0).length;

  // 搜索策略分布与香农熵（只读结构诊断项，不计入真价值总分）
  const strategies = computeSearchStrategies(db);
  const structuredRatio = activeFields.length > 0 ? (l1Count + l2Count) / activeFields.length : 1;
  const nonDeadRatio = activeFields.length > 0 ? 1 - (deadExpCount / activeFields.length) : 1;
  const avgConfidence = activeFields.length > 0
    ? activeFields.reduce((s, f) => s + f.confidence, 0) / activeFields.length
    : 0;
  const schemaNormRate = Number((structuredRatio * 0.5 + nonDeadRatio * 0.25 + avgConfidence * 0.25).toFixed(3));

  // 真实战绩评分（0..100）：废除建表/手填因果/测试搜索白送分，仅由真实任务提醒反馈与避开返工决定
  const reminderStats = computeReminderStats(db);
  const entropyScore = computeRealValueScore(reminderStats);

  // 潜意识沉淀与红黄绿灯拦截只读统计
  const insightsCount = tableExists(db, 'subconscious_insights')
    ? Number(db.prepare("SELECT COUNT(*) AS c FROM subconscious_insights WHERE status = 'active'").get()?.c || 0)
    : 0;
  const guardStats = tableExists(db, 'subconscious_guard_log')
    ? db.prepare(`
        SELECT
          SUM(CASE WHEN light = 'red' AND decision = 'blocked' THEN 1 ELSE 0 END) AS red_blocked,
          SUM(CASE WHEN light = 'yellow' AND decision = 'draft_only' THEN 1 ELSE 0 END) AS yellow_drafts,
          SUM(CASE WHEN light = 'green' AND decision = 'allowed' THEN 1 ELSE 0 END) AS green_allowed
        FROM subconscious_guard_log
      `).get()
    : { red_blocked: 0, yellow_drafts: 0, green_allowed: 0 };

  // M2 验收进度汇总（真实检索轮次 >=20、已证伪因果边 >=3、verified 文档 Dify 同步数）
  const searchEventsRow = db.prepare("SELECT COUNT(*) AS c FROM query_telemetry WHERE action='search' AND column_name IN ('title', 'exp_dify_chunk_score') OR (action='search' AND table_name != 'system_documents')").get();
  const difyDocStat = db.prepare(`
    SELECT
      SUM(CASE WHEN status='verified' THEN 1 ELSE 0 END) AS verified_total,
      SUM(CASE WHEN status='verified' AND dify_sync_state='synced' THEN 1 ELSE 0 END) AS verified_synced
    FROM system_documents
  `).get();

  return {
    generated_at: nowIso8(),
    summary: {
      total_fields: regRows.length,
      l1_locked: l1Count,
      l2_biz: l2Count,
      l3_exp: l3Count,
      deprecated_or_archived: depCount,
      avg_confidence: Number(avgConfidence.toFixed(3)),
      schema_norm_rate: schemaNormRate,
      schema_norm_pct: Math.round(schemaNormRate * 100),
      entropy_score: entropyScore,
      score_model: 'real_reminder_value_v2',
      entropy_pruned_ratio: nonL1Count > 0 ? Number((depCount / nonL1Count).toFixed(3)) : 0,
      search_strategies: strategies,
      reminders: {
        delivered: reminderStats.delivered,
        judged: reminderStats.judged,
        useful: reminderStats.useful,
        rework_avoided: reminderStats.rework_avoided,
        irrelevant: reminderStats.irrelevant,
        pending: reminderStats.pending,
        test_count: reminderStats.test_count,
        useful_rate: reminderStats.useful_rate,
        unused: reminderStats.unused,
        no_feedback: reminderStats.no_feedback,
        old_useful_rate: reminderStats.old_useful_rate,
      },
      subconscious: {
        insights_active: insightsCount,
        red_blocked: Number(guardStats?.red_blocked || 0),
        yellow_drafts: Number(guardStats?.yellow_drafts || 0),
        green_allowed: Number(guardStats?.green_allowed || 0),
      },
      causal_total: cStat.total,
      causal_validated: cStat.validated,
      causal_supported: cStat.supported,
      causal_hypothesis: cStat.hypothesis,
      causal_rejected: cStat.rejected,
      causal_falsification_rate: causalFalsificationRate,
      alias_count: aliases.length,
      m2_progress: {
        search_runs: searchEventsRow?.c || 0,
        search_target: 20,
        causal_rejected: cStat.rejected,
        causal_rejected_target: 3,
        dify_verified_synced: difyDocStat?.verified_synced || 0,
        dify_verified_total: difyDocStat?.verified_total || 0,
      },
    },
    aliases,
    causal_items: causalRows,
    reminder_items: reminderStats.items,
    fields,
  };
}

export function addCausal(db, { agentId, source, target, relation = 'causes', confidence = 0.5, evidence = [], status = 'hypothesis' }) {
  const ts = nowIso8();
  const id = 'CAU-' + randomUUID().slice(0, 8);
  const conf = Number(confidence);
  if (Number.isNaN(conf) || conf < 0 || conf > 1) {
    throw new Error('confidence 必须在 0.0 到 1.0 之间');
  }
  const allowed = new Set(['hypothesis', 'supported', 'validated', 'rejected']);
  if (!allowed.has(status)) {
    throw new Error(`非法因果状态 "${status}"：仅允许 ${[...allowed].join(' / ')}`);
  }
  db.prepare(`
    INSERT INTO causal_relations (id, agent_id, source, target, relation, confidence, evidence, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, agentId, source, target, relation, conf, JSON.stringify(evidence), status, ts, ts);
  logTelemetry(db, { action: 'write', tableName: 'causal_relations', columnName: 'status', queryText: `${id}:${status}`, hitCount: 1 });
  return { id, agent_id: agentId, source, target, relation, confidence: conf, evidence, status, created_at: ts };
}

export function updateCausalStatus(db, { id, status, evidenceAppend = null }) {
  const allowed = new Set(['hypothesis', 'supported', 'validated', 'rejected']);
  if (!allowed.has(status)) {
    throw new Error(`非法因果状态 "${status}"`);
  }
  const row = db.prepare('SELECT * FROM causal_relations WHERE id=?').get(id);
  if (!row) throw new Error(`未找到因果记录 "${id}"`);
  const ev = JSON.parse(row.evidence || '[]');
  if (evidenceAppend) ev.push(evidenceAppend);
  const ts = nowIso8();
  db.prepare('UPDATE causal_relations SET status=?, evidence=?, updated_at=? WHERE id=?').run(status, JSON.stringify(ev), ts, id);
  logTelemetry(db, { action: 'write', tableName: 'causal_relations', columnName: 'status', queryText: `${id}->${status}`, hitCount: 1 });
  return { id, prev_status: row.status, status, evidence: ev, updated_at: ts };
}
