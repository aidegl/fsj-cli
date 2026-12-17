// fsj mem · L1 系统锁死表结构与数据库连接正身（M1，Node 22+ 原生 node:sqlite + FTS5）
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const L1_LOCKED_TABLES = new Set([
  'mem_config',
  'system_documents',
  'system_documents_fts',
  'system_tags',
  'system_document_tags',
  'system_relations',
  'causal_relations',
  'schema_registry',
  'field_aliases',
  'query_telemetry',
  'schema_migrations',
  'subconscious_insights',
  'subconscious_tasks',
  'subconscious_reminders',
  'subconscious_guard_log',
  'subconscious_digests',
]);

export const VALID_SQL_TYPES = new Set(['TEXT', 'INTEGER', 'REAL', 'BLOB', 'NUMERIC']);
export const VALID_ORIGINS = new Set(['hap_auto', 'org_std', 'agent_custom']);
export const VALID_STRATEGIES = new Set(['fts5', 'short_like', 'l2_sql', 'tree_path', 'dify']);
export const VALID_REMINDER_FEEDBACK = new Set(['useful', 'irrelevant', 'rework_avoided']);
export const IDENT_RE = /^[a-z][a-z0-9_]{0,62}$/;

export function nowIso8() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return d.toISOString().replace('Z', '+08:00');
}

export function today8() {
  return nowIso8().slice(0, 10);
}

export function assertIdent(name, label = '标识符') {
  if (typeof name !== 'string' || !IDENT_RE.test(name)) {
    throw new Error(`非法${label} "${name}"：只允许小写字母开头，含小写字母、数字和下划线（≤63 字符）`);
  }
}

export function assertSqlType(type) {
  const upper = String(type || '').toUpperCase();
  if (!VALID_SQL_TYPES.has(upper)) {
    throw new Error(`不支持的字段类型 "${type}"：仅允许 ${[...VALID_SQL_TYPES].join(' / ')}`);
  }
  return upper;
}

export function assertOrigin(origin) {
  const v = String(origin || 'agent_custom').trim();
  if (!VALID_ORIGINS.has(v)) {
    throw new Error(`非法字段来源 "${origin}"：仅允许 ${[...VALID_ORIGINS].join(' / ')}`);
  }
  return v;
}

export function openMemDb(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = FULL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
}

export function openMemDbReadOnly(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 3000;');
  return db;
}

const L1_DDL = `
CREATE TABLE IF NOT EXISTS mem_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS system_documents (
  id TEXT PRIMARY KEY,
  id_source TEXT NOT NULL CHECK (id_source IN ('frontmatter', 'path_hash')),
  agent_id TEXT NOT NULL,
  title TEXT NOT NULL,
  file_path TEXT NOT NULL UNIQUE,
  doc_type TEXT NOT NULL DEFAULT 'doc',
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'verified' CHECK (status IN ('draft', 'verified', 'deprecated', 'archived')),
  dify_doc_id TEXT,
  dify_synced_hash TEXT,
  dify_sync_state TEXT NOT NULL DEFAULT 'pending' CHECK (dify_sync_state IN ('pending', 'synced', 'skipped', 'error')),
  char_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS system_documents_fts USING fts5(
  doc_id UNINDEXED,
  title,
  body,
  tags,
  tokenize='trigram'
);

CREATE TABLE IF NOT EXISTS system_tags (
  tag TEXT PRIMARY KEY,
  category TEXT NOT NULL DEFAULT 'general',
  usage_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS system_document_tags (
  doc_id TEXT NOT NULL,
  tag TEXT NOT NULL,
  PRIMARY KEY (doc_id, tag),
  FOREIGN KEY (doc_id) REFERENCES system_documents(id) ON DELETE CASCADE,
  FOREIGN KEY (tag) REFERENCES system_tags(tag) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS system_relations (
  id TEXT PRIMARY KEY,
  source_doc_id TEXT NOT NULL,
  target_doc_id TEXT NOT NULL,
  relation_type TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS causal_relations (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  source TEXT NOT NULL,
  target TEXT NOT NULL,
  relation TEXT NOT NULL DEFAULT 'causes',
  confidence REAL NOT NULL DEFAULT 0.5 CHECK (confidence >= 0.0 AND confidence <= 1.0),
  evidence TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'hypothesis' CHECK (status IN ('hypothesis', 'supported', 'validated', 'rejected')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schema_registry (
  table_name TEXT NOT NULL,
  column_name TEXT NOT NULL,
  col_type TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('L1_locked', 'L2_biz', 'L3_exp')),
  origin TEXT NOT NULL DEFAULT 'org_std' CHECK (origin IN ('hap_auto', 'org_std', 'agent_custom')),
  immutable INTEGER NOT NULL DEFAULT 0 CHECK (immutable IN (0, 1)),
  confidence REAL NOT NULL DEFAULT 0.5 CHECK (confidence >= 0.0 AND confidence <= 1.0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deprecated', 'archived')),
  description TEXT NOT NULL DEFAULT '',
  observation_days INTEGER NOT NULL DEFAULT 14,
  change_count INTEGER NOT NULL DEFAULT 0,
  null_rate REAL NOT NULL DEFAULT 0.0,
  drift_rate REAL NOT NULL DEFAULT 0.0,
  stability_score REAL NOT NULL DEFAULT 1.0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (table_name, column_name)
);

CREATE TABLE IF NOT EXISTS field_aliases (
  canonical_key TEXT NOT NULL,
  source_system TEXT NOT NULL,
  raw_name TEXT NOT NULL,
  table_hint TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  PRIMARY KEY (source_system, raw_name)
);

CREATE INDEX IF NOT EXISTS idx_fa_canonical ON field_aliases(canonical_key);

CREATE TABLE IF NOT EXISTS query_telemetry (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  day TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('search', 'read', 'write', 'promote', 'deprecate')),
  table_name TEXT NOT NULL,
  column_name TEXT NOT NULL,
  strategy TEXT,
  query_text TEXT,
  hit_count INTEGER NOT NULL DEFAULT 0,
  session_id TEXT,
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('pass', 'revise', 'fail'))
);

CREATE INDEX IF NOT EXISTS idx_qt_field_day ON query_telemetry(table_name, column_name, day);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY AUTOINCREMENT,
  op TEXT NOT NULL,
  table_name TEXT NOT NULL,
  column_name TEXT,
  tier TEXT,
  sql_executed TEXT NOT NULL,
  backup_path TEXT,
  status TEXT NOT NULL CHECK (status IN ('applied', 'rolled_back', 'failed')),
  note TEXT,
  applied_at TEXT NOT NULL
);
`;

const L1_REGISTRY_SEEDS = [
  ['system_documents', 'id', 'TEXT', '跨文档永不变身份锚（Frontmatter 唯一保留项或路径确定性锚）'],
  ['system_documents', 'id_source', 'TEXT', 'ID 来源：frontmatter 或 path_hash'],
  ['system_documents', 'agent_id', 'TEXT', '归属专员标识或 rowid'],
  ['system_documents', 'title', 'TEXT', '文档语义标题'],
  ['system_documents', 'file_path', 'TEXT', '相对据点路径'],
  ['system_documents', 'doc_type', 'TEXT', '文档类型（skill/doc/report/storyboard 等）'],
  ['system_documents', 'content_hash', 'TEXT', 'SHA-256 正文摘要（差集对账核心列）'],
  ['system_documents', 'status', 'TEXT', '生命周期状态：draft/verified/deprecated/archived'],
  ['system_documents', 'dify_doc_id', 'TEXT', 'Mac mini Dify 知识库远端文档 ID（M2）'],
  ['system_documents', 'dify_synced_hash', 'TEXT', '最近一次成功同步到 Dify 时的 content_hash（增量比对锚）'],
  ['system_documents', 'dify_sync_state', 'TEXT', 'Dify 单向同步状态（pending/synced/skipped/error）'],
  ['system_documents', 'char_count', 'INTEGER', '正文字符数'],
  ['system_documents', 'created_at', 'TEXT', '东八区创建时间'],
  ['system_documents', 'updated_at', 'TEXT', '东八区更新时间'],
  ['causal_relations', 'id', 'TEXT', '因果边唯一标识'],
  ['causal_relations', 'agent_id', 'TEXT', '提出该因果关系的专员'],
  ['causal_relations', 'source', 'TEXT', '原因节点'],
  ['causal_relations', 'target', 'TEXT', '结果节点'],
  ['causal_relations', 'relation', 'TEXT', '因果关系类型（默认 causes）'],
  ['causal_relations', 'confidence', 'REAL', '未校准主观信心 0..1'],
  ['causal_relations', 'evidence', 'TEXT', 'JSON 证据来源列表'],
  ['causal_relations', 'status', 'TEXT', '四态：hypothesis/supported/validated/rejected（rejected 为一等公民）'],
];

export function ensureM2Columns(db) {
  const cols = db.prepare('PRAGMA table_info("system_documents")').all().map((c) => c.name);
  if (!cols.includes('dify_synced_hash')) {
    db.exec('ALTER TABLE system_documents ADD COLUMN dify_synced_hash TEXT;');
  }
  const ts = nowIso8();
  db.prepare(`
    INSERT OR IGNORE INTO schema_registry
      (table_name, column_name, col_type, tier, status, description, observation_days, change_count, null_rate, drift_rate, stability_score, created_at, updated_at)
    VALUES ('system_documents', 'dify_synced_hash', 'TEXT', 'L1_locked', 'active', '最近一次成功同步到 Dify 时的 content_hash（增量比对锚）', 0, 0, 0.0, 0.0, 1.0, ?, ?)
  `).run(ts, ts);
}

export const DEFAULT_FIELD_ALIASES = [
  ['agent_rowid', 'hap_members', 'rowid', '成员档案表', 'HAP 成员主表唯一行锚点'],
  ['agent_rowid', 'hap_tasks', 'owner', '任务表', 'HAP 任务责任人字段'],
  ['agent_rowid', 'frontmatter', 'user_rowid', 'MD文档', 'Obsidian Frontmatter 必选作者锚'],
  ['agent_rowid', 'mem', 'agent_id', 'system_documents', '本地 SQLite 记忆库归属专员列'],
  ['agent_rowid', 'causal', 'agent_id', 'causal_relations', '因果关系表归属专员列'],
  ['doc_id', 'frontmatter', 'id', 'MD文档', '文档永不变身份锚'],
  ['doc_id', 'mem', 'id', 'system_documents', '本地记忆文档主键'],
  ['doc_id', 'dify', 'dify_doc_id', 'Dify知识库', '远端 Dify 文档映射 ID'],
  ['content_hash', 'mem', 'content_hash', 'system_documents', 'SHA-256 正文摘要'],
  ['content_hash', 'dify', 'dify_synced_hash', 'Dify知识库', 'Dify 增量同步比对摘要'],
];

export function ensureSubconsciousTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS subconscious_insights (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      source_path TEXT NOT NULL,
      source_hash TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      keywords TEXT NOT NULL DEFAULT '[]',
      category TEXT NOT NULL DEFAULT 'pitfall' CHECK (category IN ('pitfall', 'lesson', 'rule', 'experience')),
      model TEXT NOT NULL DEFAULT 'qwen3:14b',
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
      useful_count INTEGER NOT NULL DEFAULT 0,
      irrelevant_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sub_ins_source ON subconscious_insights(source_path, status);

    CREATE TABLE IF NOT EXISTS subconscious_tasks (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      session_id TEXT,
      task_text TEXT NOT NULL,
      reminders_count INTEGER NOT NULL DEFAULT 0,
      detected_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sub_task_session ON subconscious_tasks(session_id, detected_at);

    CREATE TABLE IF NOT EXISTS subconscious_reminders (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      session_id TEXT,
      task_text TEXT NOT NULL,
      insight_id TEXT,
      source_doc_id TEXT,
      source_path TEXT,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'pitfall' CHECK (category IN ('pitfall', 'lesson', 'rule', 'experience')),
      match_score REAL NOT NULL DEFAULT 0.0,
      delivered_at TEXT NOT NULL,
      feedback TEXT CHECK (feedback IS NULL OR feedback IN ('useful', 'irrelevant', 'rework_avoided')),
      feedback_note TEXT,
      feedback_at TEXT,
      is_test INTEGER NOT NULL DEFAULT 0 CHECK (is_test IN (0, 1)),
      is_probe INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_sub_rem_task ON subconscious_reminders(task_id, is_test);
    CREATE INDEX IF NOT EXISTS idx_sub_rem_fb ON subconscious_reminders(is_test, feedback);

    CREATE TABLE IF NOT EXISTS subconscious_guard_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      light TEXT NOT NULL CHECK (light IN ('red', 'yellow', 'green')),
      action TEXT NOT NULL,
      target_path TEXT NOT NULL,
      decision TEXT NOT NULL CHECK (decision IN ('blocked', 'draft_only', 'allowed')),
      reason TEXT NOT NULL,
      draft_path TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_sub_guard_light ON subconscious_guard_log(light, ts);

    CREATE TABLE IF NOT EXISTS subconscious_digests (
      agent_id TEXT NOT NULL,
      source_path TEXT NOT NULL,
      source_hash TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('ok', 'empty', 'error')),
      insight_count INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      ts TEXT NOT NULL,
      PRIMARY KEY (agent_id, source_path)
    );

    -- 门槛挑选留痕（01 12-17 定采甲：每次挑提醒记「过门槛几条／拦掉几条」，026 盯盘复盘用）
    CREATE TABLE IF NOT EXISTS subconscious_gate_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      task_id TEXT,
      threshold REAL NOT NULL,
      candidates_passed INTEGER NOT NULL DEFAULT 0,
      candidates_blocked INTEGER NOT NULL DEFAULT 0,
      probes_picked INTEGER NOT NULL DEFAULT 0,
      delivered INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_sub_gate_agent ON subconscious_gate_log(agent_id, ts);
  `);
  // 早期试点库可能已建表但缺列：无损补列
  const insCols = db.prepare('PRAGMA table_info("subconscious_insights")').all().map((c) => c.name);
  if (!insCols.includes('useful_count')) db.exec('ALTER TABLE subconscious_insights ADD COLUMN useful_count INTEGER NOT NULL DEFAULT 0;');
  if (!insCols.includes('irrelevant_count')) db.exec('ALTER TABLE subconscious_insights ADD COLUMN irrelevant_count INTEGER NOT NULL DEFAULT 0;');
  const remCols = db.prepare('PRAGMA table_info("subconscious_reminders")').all().map((c) => c.name);
  if (!remCols.includes('session_id')) db.exec('ALTER TABLE subconscious_reminders ADD COLUMN session_id TEXT;');
  if (!remCols.includes('insight_id')) db.exec('ALTER TABLE subconscious_reminders ADD COLUMN insight_id TEXT;');
  // 采甲探针：低分段随机留一成照递的提醒打标（12-17 026 定）
  if (!remCols.includes('is_probe')) db.exec('ALTER TABLE subconscious_reminders ADD COLUMN is_probe INTEGER NOT NULL DEFAULT 0;');
}

export function ensureV2Governance(db) {
  const ts = nowIso8();
  const regCols = db.prepare('PRAGMA table_info("schema_registry")').all().map((c) => c.name);
  if (!regCols.includes('origin')) {
    db.exec("ALTER TABLE schema_registry ADD COLUMN origin TEXT NOT NULL DEFAULT 'org_std';");
    db.exec("UPDATE schema_registry SET origin = CASE WHEN tier = 'L1_locked' THEN 'org_std' ELSE 'agent_custom' END;");
  }
  if (!regCols.includes('immutable')) {
    db.exec('ALTER TABLE schema_registry ADD COLUMN immutable INTEGER NOT NULL DEFAULT 0;');
    db.exec("UPDATE schema_registry SET immutable = CASE WHEN tier = 'L1_locked' THEN 1 ELSE 0 END;");
  }
  if (!regCols.includes('confidence')) {
    db.exec('ALTER TABLE schema_registry ADD COLUMN confidence REAL NOT NULL DEFAULT 0.5;');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS field_aliases (
      canonical_key TEXT NOT NULL,
      source_system TEXT NOT NULL,
      raw_name TEXT NOT NULL,
      table_hint TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      PRIMARY KEY (source_system, raw_name)
    );
    CREATE INDEX IF NOT EXISTS idx_fa_canonical ON field_aliases(canonical_key);
  `);

  const seedAlias = db.prepare(`
    INSERT OR IGNORE INTO field_aliases (canonical_key, source_system, raw_name, table_hint, note, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (const [ck, src, raw, hint, note] of DEFAULT_FIELD_ALIASES) {
    seedAlias.run(ck, src, raw, hint, note, ts);
  }

  const qtCols = db.prepare('PRAGMA table_info("query_telemetry")').all().map((c) => c.name);
  if (!qtCols.includes('strategy')) {
    db.exec('ALTER TABLE query_telemetry ADD COLUMN strategy TEXT;');
  }
  // 无损回填历史 search 埋点的检索策略
  db.exec(`
    UPDATE query_telemetry
    SET strategy = CASE
      WHEN column_name = 'exp_dify_chunk_score' OR query_text LIKE 'dify:%' THEN 'dify'
      WHEN table_name != 'system_documents' THEN 'l2_sql'
      WHEN query_text IS NOT NULL AND length(trim(query_text)) <= 2 THEN 'short_like'
      ELSE 'fts5'
    END
    WHERE action = 'search' AND (strategy IS NULL OR strategy = '');
  `);

  ensureSubconsciousTables(db);

  db.prepare(`
    INSERT INTO mem_config (key, value, updated_at) VALUES ('schema_version', '2.1.0', ?)
    ON CONFLICT(key) DO UPDATE SET value='2.1.0', updated_at=excluded.updated_at
  `).run(ts);
}

export function initSchema(db, { agentId, rootDir, includePaths = [], excludeDirs = [] }) {
  const ts = nowIso8();
  db.exec(L1_DDL);
  ensureM2Columns(db);
  ensureV2Governance(db);

  const upsertCfg = db.prepare(
    'INSERT INTO mem_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at'
  );
  upsertCfg.run('agent_id', String(agentId), ts);
  upsertCfg.run('root_dir', String(rootDir), ts);
  upsertCfg.run('include_paths', JSON.stringify(includePaths), ts);
  upsertCfg.run('exclude_dirs', JSON.stringify(excludeDirs), ts);
  upsertCfg.run('schema_version', '2.1.0', ts);

  const seedReg = db.prepare(`
    INSERT OR IGNORE INTO schema_registry
      (table_name, column_name, col_type, tier, origin, immutable, confidence, status, description, observation_days, change_count, null_rate, drift_rate, stability_score, created_at, updated_at)
    VALUES (?, ?, ?, 'L1_locked', 'org_std', 1, 0.85, 'active', ?, 0, 0, 0.0, 0.0, 1.0, ?, ?)
  `);
  for (const [tbl, col, typ, desc] of L1_REGISTRY_SEEDS) {
    seedReg.run(tbl, col, typ, desc, ts, ts);
  }
}

export function readConfig(db) {
  const rows = db.prepare('SELECT key, value FROM mem_config').all();
  const map = {};
  for (const r of rows) map[r.key] = r.value;
  return {
    agentId: map.agent_id || 'unknown',
    rootDir: map.root_dir || '',
    includePaths: map.include_paths ? JSON.parse(map.include_paths) : [],
    excludeDirs: map.exclude_dirs ? JSON.parse(map.exclude_dirs) : [],
    schemaVersion: map.schema_version || '1.0.0',
  };
}
