// fsj mem · 非侵入文件扫描、FTS5 检索、全量 ID 差集对账、MJ 台账导入与 JSONL 快照/重建
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, relative, resolve, basename } from 'node:path';
import {
  L1_LOCKED_TABLES,
  assertIdent,
  ensureM2Columns,
  initSchema,
  nowIso8,
  openMemDb,
  readConfig,
} from './schema.mjs';
import { createBizTable, logTelemetry } from './governance.mjs';

export const DEFAULT_EXCLUDES = new Set([
  'node_modules',
  '.git',
  'dist',
  'out',
  'build',
  '.next',
  'tmp',
  '.backups',
  'archive',
  '.hyperframes',
]);

function sha256(str) {
  return createHash('sha256').update(str, 'utf8').digest('hex');
}

function normRel(rootDir, absPath) {
  return relative(rootDir, absPath).replace(/\\/g, '/');
}

export function parseFrontmatter(raw) {
  const text = raw.replace(/^﻿/, '');
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { fm: {}, body: text };

  const fmLines = m[1].split(/\r?\n/);
  const fm = {};
  let currentListKey = null;

  for (const line of fmLines) {
    const listMatch = line.match(/^\s*-\s+(.*)$/);
    if (listMatch && currentListKey) {
      const val = listMatch[1].trim().replace(/^['"]|['"]$/g, '');
      if (val) fm[currentListKey].push(val);
      continue;
    }
    currentListKey = null;
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].trim();
    const valRaw = kv[2].trim();
    if (!valRaw) {
      fm[key] = [];
      currentListKey = key;
    } else if (valRaw.startsWith('[') && valRaw.endsWith(']')) {
      fm[key] = valRaw
        .slice(1, -1)
        .split(',')
        .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
        .filter(Boolean);
    } else {
      fm[key] = valRaw.replace(/^['"]|['"]$/g, '');
    }
  }
  return { fm, body: m[2] };
}

function inferTitle(fm, body, relPath) {
  if (typeof fm.title === 'string' && fm.title.trim()) return fm.title.trim();
  if (Array.isArray(fm.aliases) && fm.aliases.length && fm.aliases[0]) return String(fm.aliases[0]).trim();
  if (typeof fm.name === 'string' && fm.name.trim()) return fm.name.trim();
  // 仅在正文前 5 个非空行内取一级标题，避免把长日志中段的小节标题误认成整篇文档标题
  const headLines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 5);
  for (const line of headLines) {
    const h1 = line.match(/^#\s+(.+)$/);
    if (h1) return h1[1].trim();
  }
  return basename(relPath);
}

function buildContextSnippet(text, token, radius = 55) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  if (!token) return flat.slice(0, radius * 2);
  const idx = flat.toLowerCase().indexOf(token.toLowerCase());
  if (idx === -1) return flat.slice(0, radius * 2);
  const start = Math.max(0, idx - radius);
  const end = Math.min(flat.length, idx + token.length + radius);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < flat.length ? '…' : '';
  const hit = flat.slice(idx, idx + token.length);
  return prefix + flat.slice(start, idx) + `[${hit}]` + flat.slice(idx + token.length, end) + suffix;
}

function inferDocType(relPath) {
  if (/\/SKILL\.md$/i.test(relPath) || /^SKILL\.md$/i.test(relPath)) return 'skill';
  if (/storyboard/i.test(relPath)) return 'storyboard';
  if (/report/i.test(relPath)) return 'report';
  if (/readme\.md$/i.test(relPath)) return 'readme';
  return 'doc';
}

function extractTags(fm, relPath, docType) {
  const set = new Set();
  if (docType) set.add(docType);
  if (Array.isArray(fm.tags)) fm.tags.forEach((t) => set.add(String(t).trim()));
  if (typeof fm.tags === 'string' && fm.tags.trim()) set.add(fm.tags.trim());
  if (typeof fm.name === 'string' && fm.name.trim()) set.add(fm.name.trim());
  if (relPath.includes('long-wind')) set.add('long-wind');
  if (relPath.includes('remotion-autowork')) set.add('remotion-autowork');
  if (relPath.includes('.claude/skills/')) set.add('private-skill');
  return [...set].filter(Boolean);
}

function walkMarkdown(rootDir, targetPath, excludeSet, out) {
  if (!existsSync(targetPath)) return;
  const st = statSync(targetPath);
  if (st.isFile()) {
    if (targetPath.toLowerCase().endsWith('.md')) out.push(targetPath);
    return;
  }
  const entries = readdirSync(targetPath, { withFileTypes: true });
  for (const ent of entries) {
    if (ent.isDirectory()) {
      if (excludeSet.has(ent.name)) continue;
      walkMarkdown(rootDir, join(targetPath, ent.name), excludeSet, out);
    } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) {
      out.push(join(targetPath, ent.name));
    }
  }
}

export function scanDiskDocs(rootDir, includePaths = [], extraExcludes = []) {
  const absRoot = resolve(rootDir);
  const excludeSet = new Set([...DEFAULT_EXCLUDES, ...extraExcludes]);
  const files = [];
  if (includePaths && includePaths.length) {
    for (const rel of includePaths) {
      walkMarkdown(absRoot, resolve(absRoot, rel), excludeSet, files);
    }
  } else {
    walkMarkdown(absRoot, absRoot, excludeSet, files);
  }
  const uniq = [...new Set(files)].sort();
  const docs = [];
  const byId = new Map();
  const dupIds = [];

  for (const abs of uniq) {
    const relPath = normRel(absRoot, abs);
    const raw = readFileSync(abs, 'utf8');
    const { fm, body } = parseFrontmatter(raw);
    const hasFmId = typeof fm.id === 'string' && fm.id.trim().length > 0;
    const id = hasFmId ? fm.id.trim() : 'doc-' + sha256(relPath).slice(0, 12);
    const idSource = hasFmId ? 'frontmatter' : 'path_hash';
    const contentHash = sha256(raw);
    const docType = inferDocType(relPath);
    const title = inferTitle(fm, body, relPath);
    const tags = extractTags(fm, relPath, docType);
    const validStatus = new Set(['draft', 'verified', 'deprecated', 'archived']);
    const status = typeof fm.status === 'string' && validStatus.has(fm.status) ? fm.status : 'verified';

    const doc = {
      id,
      idSource,
      title,
      filePath: relPath,
      docType,
      contentHash,
      status,
      tags,
      body,
      charCount: raw.length,
    };
    if (byId.has(id)) {
      dupIds.push({ id, files: [byId.get(id).filePath, relPath] });
    } else {
      byId.set(id, doc);
    }
    docs.push(doc);
  }
  return { docs, byId, dupIds };
}

export function indexDocs(db) {
  const t0 = performance.now();
  ensureM2Columns(db);
  const cfg = readConfig(db);
  const { docs, dupIds } = scanDiskDocs(cfg.rootDir, cfg.includePaths, cfg.excludeDirs);
  if (dupIds.length) {
    throw new Error('发现重复文档 ID，拒绝索引：' + JSON.stringify(dupIds));
  }

  const ts = nowIso8();
  const existingMap = new Map(
    db.prepare('SELECT id, file_path, content_hash FROM system_documents').all().map((r) => [r.id, r])
  );
  const diskIds = new Set(docs.map((d) => d.id));

  let inserted = 0;
  let updated = 0;
  let unchanged = 0;
  let removed = 0;

  db.exec('BEGIN IMMEDIATE;');
  try {
    const upsertDoc = db.prepare(`
      INSERT INTO system_documents
        (id, id_source, agent_id, title, file_path, doc_type, content_hash, status, dify_doc_id, dify_synced_hash, dify_sync_state, char_count, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'pending', ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        id_source=excluded.id_source,
        title=excluded.title,
        file_path=excluded.file_path,
        doc_type=excluded.doc_type,
        content_hash=excluded.content_hash,
        status=excluded.status,
        dify_sync_state=CASE WHEN system_documents.dify_synced_hash = excluded.content_hash AND system_documents.dify_doc_id IS NOT NULL THEN system_documents.dify_sync_state ELSE 'pending' END,
        char_count=excluded.char_count,
        updated_at=excluded.updated_at
    `);
    const delFts = db.prepare('DELETE FROM system_documents_fts WHERE doc_id = ?');
    const insFts = db.prepare('INSERT INTO system_documents_fts (doc_id, title, body, tags) VALUES (?, ?, ?, ?)');
    const upsertTag = db.prepare(`
      INSERT INTO system_tags (tag, category, usage_count, created_at, updated_at)
      VALUES (?, 'auto', 0, ?, ?)
      ON CONFLICT(tag) DO UPDATE SET updated_at=excluded.updated_at
    `);
    const delDocTags = db.prepare('DELETE FROM system_document_tags WHERE doc_id = ?');
    const insDocTag = db.prepare('INSERT OR IGNORE INTO system_document_tags (doc_id, tag) VALUES (?, ?)');

    for (const d of docs) {
      const prev = existingMap.get(d.id);
      if (prev && prev.content_hash === d.contentHash && prev.file_path === d.filePath) {
        unchanged++;
        continue;
      }
      if (prev) updated++;
      else inserted++;

      upsertDoc.run(d.id, d.idSource, cfg.agentId, d.title, d.filePath, d.docType, d.contentHash, d.status, d.charCount, ts, ts);
      delFts.run(d.id);
      insFts.run(d.id, d.title, d.body, d.tags.join(' '));
      delDocTags.run(d.id);
      for (const tg of d.tags) {
        upsertTag.run(tg, ts, ts);
        insDocTag.run(d.id, tg);
      }
    }

    // 清理孤儿记录（文件已删）
    const delDoc = db.prepare('DELETE FROM system_documents WHERE id = ?');
    for (const oldId of existingMap.keys()) {
      if (!diskIds.has(oldId)) {
        delFts.run(oldId);
        delDoc.run(oldId);
        removed++;
      }
    }

    // 重算 system_tags.usage_count
    db.exec(`
      UPDATE system_tags
      SET usage_count = (SELECT COUNT(*) FROM system_document_tags WHERE system_document_tags.tag = system_tags.tag);
      DELETE FROM system_tags WHERE usage_count = 0;
    `);

    if (inserted + updated > 0) {
      logTelemetry(db, {
        action: 'write',
        tableName: 'system_documents',
        columnName: 'content_hash',
        queryText: `index:+${inserted}/~${updated}/-${removed}`,
        hitCount: inserted + updated,
      });
    }
    db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw err;
  }

  return {
    agent_id: cfg.agentId,
    scanned_files: docs.length,
    inserted,
    updated,
    unchanged,
    removed,
    elapsed_ms: Number((performance.now() - t0).toFixed(1)),
  };
}

export function reconcileDocs(db, { fix = false, snapshotPath = null } = {}) {
  const t0 = performance.now();
  const cfg = readConfig(db);
  const { docs, byId, dupIds } = scanDiskDocs(cfg.rootDir, cfg.includePaths, cfg.excludeDirs);

  const dbRows = db.prepare('SELECT id, file_path, content_hash, id_source FROM system_documents').all();
  const dbById = new Map(dbRows.map((r) => [r.id, r]));

  const missingInDb = [];
  const dirtyHash = [];
  const movedPath = [];
  const matched = [];

  for (const d of docs) {
    const row = dbById.get(d.id);
    if (!row) {
      missingInDb.push({ id: d.id, file_path: d.filePath });
    } else {
      matched.push(d.id);
      if (row.content_hash !== d.contentHash) {
        dirtyHash.push({ id: d.id, file_path: d.filePath });
      }
      if (row.file_path !== d.filePath) {
        movedPath.push({ id: d.id, old_path: row.filePath, new_path: d.filePath });
      }
    }
  }

  const orphanInDb = [];
  for (const r of dbRows) {
    if (!byId.has(r.id)) {
      orphanInDb.push({ id: r.id, file_path: r.file_path });
    }
  }

  let fixedResult = null;
  if (fix && (missingInDb.length || orphanInDb.length || dirtyHash.length || movedPath.length)) {
    if (dupIds.length) {
      throw new Error('存在重复 ID，请先人工解决后再 --fix：' + JSON.stringify(dupIds));
    }
    fixedResult = indexDocs(db);
  }

  const afterReport = fixedResult ? reconcileDocs(db, { fix: false, snapshotPath: null }) : null;

  let snapshotInfo = null;
  if (snapshotPath) {
    snapshotInfo = exportSnapshot(db, snapshotPath);
  }

  const base = afterReport || {
    disk_count: docs.length,
    db_count: dbRows.length,
    matched_count: matched.length,
    missing_in_db: missingInDb,
    orphan_in_db: orphanInDb,
    dup_ids: dupIds,
    dirty_hash: dirtyHash,
    moved_path: movedPath,
    unstamped_count: docs.filter((d) => d.idSource === 'path_hash').length,
    ok: missingInDb.length === 0 && orphanInDb.length === 0 && dupIds.length === 0 && dirtyHash.length === 0 && movedPath.length === 0,
  };

  logTelemetry(db, {
    action: 'read',
    tableName: 'system_documents',
    columnName: 'content_hash',
    queryText: `reconcile:ok=${base.ok}`,
    hitCount: base.disk_count,
  });

  return {
    agent_id: cfg.agentId,
    ...base,
    fixed: fixedResult,
    snapshot: snapshotInfo,
    elapsed_ms: Number((performance.now() - t0).toFixed(1)),
  };
}

export function searchDocs(db, { query, tableName = null, fieldName = null, limit = 10, sessionId = null, outcome = null }) {
  const q = String(query || '').trim();
  if (!q) throw new Error('搜索词不能为空');

  // 如果指定了专员业务表（如 --table mj_jobs），支持直接按字段检索并计账埋点
  if (tableName && tableName !== 'system_documents') {
    assertIdent(tableName, '表名');
    const cols = db.prepare(`PRAGMA table_info("${tableName}")`).all().map((c) => c.name);
    if (!cols.length) throw new Error(`表 "${tableName}" 不存在`);
    const targetCols = fieldName ? [fieldName] : cols.filter((c) => !['created_at', 'updated_at'].includes(c));
    if (fieldName) {
      assertIdent(fieldName, '字段名');
      if (!cols.includes(fieldName)) throw new Error(`字段 "${tableName}.${fieldName}" 不存在`);
    }
    const where = targetCols.map((c) => `CAST("${c}" AS TEXT) LIKE ?`).join(' OR ');
    const params = targetCols.map(() => `%${q}%`);
    const rows = db.prepare(`SELECT * FROM "${tableName}" WHERE ${where} LIMIT ?`).all(...params, limit);
    for (const c of fieldName ? [fieldName] : targetCols.slice(0, 3)) {
      logTelemetry(db, {
        action: 'search',
        tableName,
        columnName: c,
        strategy: 'l2_sql',
        queryText: q,
        hitCount: rows.length,
        sessionId,
        outcome,
      });
    }
    return { mode: 'biz_table', table: tableName, field: fieldName || '*', query: q, count: rows.length, hits: rows };
  }

  // 主路径：FTS5 trigram + 中文短词/多词 LIKE 兜底
  let rows = [];
  let engine = 'fts5_trigram';
  const tokens = q.split(/\s+/).filter(Boolean);

  if (tokens.length === 1 && q.length >= 3) {
    try {
      const escaped = `"${q.replace(/"/g, '""')}"`;
      rows = db.prepare(`
        SELECT
          d.id, d.title, d.file_path, d.doc_type, d.status, d.char_count, d.updated_at,
          snippet(system_documents_fts, 2, '[', ']', '…', 24) AS snippet,
          bm25(system_documents_fts) AS rank
        FROM system_documents_fts
        JOIN system_documents d ON d.id = system_documents_fts.doc_id
        WHERE system_documents_fts MATCH ?
        ORDER BY rank
        LIMIT ?
      `).all(escaped, limit);
    } catch {}
  }

  if (!rows.length) {
    engine = 'like_fallback';
    const clauses = tokens.map(() => "(f.title LIKE ? OR f.body LIKE ? OR f.tags LIKE ?)");
    const params = tokens.flatMap((t) => [`%${t}%`, `%${t}%`, `%${t}%`]);
    const rawRows = db.prepare(`
      SELECT
        d.id, d.title, d.file_path, d.doc_type, d.status, d.char_count, d.updated_at,
        f.body AS _body
      FROM system_documents_fts f
      JOIN system_documents d ON d.id = f.doc_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY d.updated_at DESC
      LIMIT ?
    `).all(...params, limit);
    rows = rawRows.map(({ _body, ...rest }) => ({
      ...rest,
      snippet: buildContextSnippet(_body, tokens[0]),
    }));
  }

  // 埋点：记录检索次数与活跃度（默认计到 title + id，如传 --field 则精确计到该列）
  const trackedFields = fieldName ? [fieldName] : ['title', 'id'];
  const stratTag = engine === 'fts5_trigram' ? 'fts5' : 'short_like';
  for (const col of trackedFields) {
    logTelemetry(db, {
      action: 'search',
      tableName: 'system_documents',
      columnName: col,
      strategy: stratTag,
      queryText: q,
      hitCount: rows.length,
      sessionId,
      outcome,
    });
  }

  return { mode: 'documents', engine, query: q, count: rows.length, hits: rows };
}

export function importMjLedger(dbPath, ledgerPath) {
  if (!existsSync(ledgerPath)) throw new Error(`台账文件不存在：${ledgerPath}`);
  const dbCheck = openMemDb(dbPath);
  const exists = dbCheck.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='mj_jobs'").get();
  dbCheck.close();

  if (!exists) {
    createBizTable(dbPath, {
      tableName: 'mj_jobs',
      description: '061 角色立绘 Midjourney 出图台账（从 ledger.jsonl 只读导入）',
      columns: [
        { name: 'job_id', type: 'TEXT', description: 'Midjourney 任务 UUID' },
        { name: 'character_name', type: 'TEXT', description: '角色/用途备注' },
        { name: 'mj_params', type: 'TEXT', description: '提取参数（--ar/--v/--chaos）' },
        { name: 'prompt', type: 'TEXT', description: '完整提示词' },
        { name: 'boss_verdict', type: 'TEXT', description: '东城审核口径：pending/pass/revise/reject' },
        { name: 'source_ledger', type: 'TEXT', description: '来源台账路径（只读溯源）' },
        { name: 'recorded_at', type: 'TEXT', description: '出图时间' },
      ],
    });
  }

  const lines = readFileSync(ledgerPath, 'utf8')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  const db = openMemDb(dbPath);
  const ts = nowIso8();
  let imported = 0;
  db.exec('BEGIN IMMEDIATE;');
  try {
    const upsert = db.prepare(`
      INSERT INTO mj_jobs (id, job_id, character_name, mj_params, prompt, boss_verdict, source_ledger, recorded_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        character_name=excluded.character_name,
        mj_params=excluded.mj_params,
        prompt=excluded.prompt,
        recorded_at=excluded.recorded_at,
        updated_at=excluded.updated_at
    `);
    for (const line of lines) {
      const obj = JSON.parse(line);
      const jobId = obj.jobId || obj.id;
      if (!jobId) continue;
      const prompt = String(obj.prompt || '');
      const paramTokens = prompt.match(/--[a-z]+\s+\S+/gi) || [];
      upsert.run(
        jobId,
        jobId,
        String(obj.note || ''),
        paramTokens.join(' '),
        prompt,
        ledgerPath.replace(/\\/g, '/'),
        String(obj.t || ts),
        ts,
        ts
      );
      imported++;
    }
    logTelemetry(db, { action: 'write', tableName: 'mj_jobs', columnName: 'job_id', queryText: `import_mj:${imported}`, hitCount: imported });
    db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw err;
  } finally {
    db.close();
  }
  return { table: 'mj_jobs', imported, source: ledgerPath };
}

// 导出可 Git diff 的确定性 JSONL 文本快照（保底 SQLite 二进制丢账）
export function exportSnapshot(db, snapshotPath) {
  const lines = [];
  const emit = (type, data) => lines.push(JSON.stringify({ _type: type, ...data }));

  for (const r of db.prepare('SELECT key, value, updated_at FROM mem_config ORDER BY key').all()) {
    emit('config', r);
  }
  for (const r of db.prepare('SELECT * FROM schema_registry ORDER BY table_name, column_name').all()) {
    emit('schema_registry', r);
  }

  // 导出 L2/L3 专员业务表 DDL 与业务行
  const bizTables = db.prepare(`
    SELECT name, sql FROM sqlite_master
    WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'
    ORDER BY name
  `).all().filter((t) => !L1_LOCKED_TABLES.has(t.name));

  for (const t of bizTables) {
    emit('biz_table_ddl', { table_name: t.name, sql: t.sql });
  }

  for (const r of db.prepare('SELECT * FROM system_documents ORDER BY id').all()) {
    emit('document_meta', r);
  }
  for (const r of db.prepare('SELECT * FROM system_tags ORDER BY tag').all()) {
    emit('tag', r);
  }
  for (const r of db.prepare('SELECT * FROM system_document_tags ORDER BY doc_id, tag').all()) {
    emit('doc_tag', r);
  }
  for (const r of db.prepare('SELECT * FROM system_relations ORDER BY id').all()) {
    emit('relation', r);
  }
  for (const r of db.prepare('SELECT * FROM causal_relations ORDER BY id').all()) {
    emit('causal_relation', r);
  }

  for (const t of bizTables) {
    assertIdent(t.name, '表名');
    const rows = db.prepare(`SELECT * FROM "${t.name}" ORDER BY id`).all();
    for (const row of rows) {
      emit('biz_row', { table_name: t.name, row });
    }
  }

  mkdirSync(dirname(snapshotPath), { recursive: true });
  writeFileSync(snapshotPath, lines.join('\n') + '\n', 'utf8');
  return { path: snapshotPath, records: lines.length, biz_tables: bizTables.map((t) => t.name) };
}

// 从 JSONL 快照 + 磁盘 Markdown 原文无损重建 SQLite 库（防二进制损坏/跨机同步）
export function restoreFromSnapshot({ dbPath, rootDir, snapshotPath }) {
  if (!existsSync(snapshotPath)) throw new Error(`快照文件不存在：${snapshotPath}`);
  const records = readFileSync(snapshotPath, 'utf8')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => JSON.parse(s));

  const cfgMap = {};
  for (const r of records) {
    if (r._type === 'config') cfgMap[r.key] = r.value;
  }
  const agentId = cfgMap.agent_id || 'unknown';
  const effectiveRoot = rootDir || cfgMap.root_dir || '';
  const includePaths = cfgMap.include_paths ? JSON.parse(cfgMap.include_paths) : [];
  const excludeDirs = cfgMap.exclude_dirs ? JSON.parse(cfgMap.exclude_dirs) : [];

  const db = openMemDb(dbPath);
  initSchema(db, { agentId, rootDir: effectiveRoot, includePaths, excludeDirs });

  db.exec('BEGIN IMMEDIATE;');
  try {
    // 1. 恢复业务表 DDL
    for (const r of records) {
      if (r._type === 'biz_table_ddl') {
        assertIdent(r.table_name, '表名');
        db.exec(r.sql.replace(/^CREATE TABLE\s+/i, 'CREATE TABLE IF NOT EXISTS '));
      }
    }

    // 2. 恢复 schema_registry
    const insReg = db.prepare(`
      INSERT OR REPLACE INTO schema_registry
        (table_name, column_name, col_type, tier, status, description, observation_days, change_count, null_rate, drift_rate, stability_score, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of records) {
      if (r._type === 'schema_registry') {
        insReg.run(
          r.table_name, r.column_name, r.col_type, r.tier, r.status, r.description,
          r.observation_days, r.change_count, r.null_rate, r.drift_rate, r.stability_score,
          r.created_at, r.updated_at
        );
      }
    }

    // 3. 恢复业务行
    let bizRowsRestored = 0;
    for (const r of records) {
      if (r._type === 'biz_row') {
        assertIdent(r.table_name, '表名');
        const cols = Object.keys(r.row);
        cols.forEach((c) => assertIdent(c, '字段名'));
        const placeholders = cols.map(() => '?').join(', ');
        const colList = cols.map((c) => `"${c}"`).join(', ');
        db.prepare(`INSERT OR REPLACE INTO "${r.table_name}" (${colList}) VALUES (${placeholders})`).run(...cols.map((c) => r.row[c]));
        bizRowsRestored++;
      }
    }

    // 4. 恢复因果边与文档关系
    const insCausal = db.prepare(`
      INSERT OR REPLACE INTO causal_relations (id, agent_id, source, target, relation, confidence, evidence, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    let causalRestored = 0;
    for (const r of records) {
      if (r._type === 'causal_relation') {
        insCausal.run(r.id, r.agent_id, r.source, r.target, r.relation, r.confidence, r.evidence, r.status, r.created_at, r.updated_at);
        causalRestored++;
      }
    }

    const insRel = db.prepare(`
      INSERT OR REPLACE INTO system_relations (id, source_doc_id, target_doc_id, relation_type, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const r of records) {
      if (r._type === 'relation') {
        insRel.run(r.id, r.source_doc_id, r.target_doc_id, r.relation_type, r.note, r.created_at);
      }
    }

    db.exec('COMMIT;');

    // 5. 从磁盘原文重索引文档与 FTS5（保留快照里已验证的 dify_doc_id / dify_synced_hash / dify_sync_state / status）
    const idxRes = indexDocs(db);
    const updMeta = db.prepare('UPDATE system_documents SET dify_doc_id=?, dify_synced_hash=?, dify_sync_state=?, status=? WHERE id=?');
    for (const r of records) {
      if (r._type === 'document_meta') {
        updMeta.run(r.dify_doc_id ?? null, r.dify_synced_hash ?? null, r.dify_sync_state ?? 'pending', r.status ?? 'verified', r.id);
      }
    }

    const rec = reconcileDocs(db, { fix: false });
    db.close();
    return {
      ok: rec.ok,
      dbPath,
      snapshot_records: records.length,
      docs_indexed: idxRes.scanned_files,
      biz_rows_restored: bizRowsRestored,
      causal_restored: causalRestored,
      reconcile_ok: rec.ok,
    };
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    db.close();
    throw err;
  }
}
