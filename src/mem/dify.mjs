// fsj mem · M2 Mac mini Dify 知识库单向增量同步与语义召回对比（零外部依赖，密钥仅运行时读取绝不落盘/打印）
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ensureM2Columns, nowIso8, openMemDb, readConfig } from './schema.mjs';
import { createBizTable, logTelemetry } from './governance.mjs';
import { searchDocs } from './scanner.mjs';

export const DEFAULT_DIFY_BASE_URL = 'https://dify.100000whys.cn';

// 运行时加载 .env（绝不打印或写回任何密钥值）
export function loadRuntimeEnv(envFilePath = null) {
  const out = {};
  if (envFilePath && existsSync(envFilePath)) {
    const lines = readFileSync(envFilePath, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const k = line.slice(0, eq).trim();
      const v = line.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
      out[k] = v;
    }
  }
  return out;
}

export function resolveDifyConfig(db, flags = {}) {
  const envFromFile = loadRuntimeEnv(flags['env-file'] ? resolve(flags['env-file']) : null);
  const pick = (k) => process.env[k] || envFromFile[k] || '';

  const cfgRows = db.prepare('SELECT key, value FROM mem_config WHERE key IN (?, ?)').all('dify_base_url', 'dify_dataset_id');
  const cfgMap = Object.fromEntries(cfgRows.map((r) => [r.key, r.value]));

  const baseUrl = String(flags['base-url'] || pick('DIFY_BASE_URL') || cfgMap.dify_base_url || DEFAULT_DIFY_BASE_URL).replace(/\/+$/, '');
  const datasetId = String(flags['dataset-id'] || pick('DIFY_DATASET_ID') || cfgMap.dify_dataset_id || '').trim();
  const apiKey = String(pick('DIFY_DATASET_API_KEY') || '').trim();

  return { baseUrl, datasetId, apiKey };
}

async function difyFetchJson(url, { method = 'GET', apiKey, body = null, timeoutMs = 20000 }) {
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };
  const resp = await fetch(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await resp.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!resp.ok) {
    const detail = json?.message || json?.code || text.slice(0, 180);
    throw new Error(`Dify API HTTP ${resp.status} (${method} ${new URL(url).pathname}): ${detail}`);
  }
  return json;
}

async function ensureDatasetId({ baseUrl, apiKey, datasetId, datasetName }) {
  if (datasetId) return { datasetId, created: false };
  // 先查重，避免重复建同名知识库（正身唯一）
  const list = await difyFetchJson(`${baseUrl}/v1/datasets?page=1&limit=100`, { apiKey });
  const existing = (list?.data || []).find((d) => d.name === datasetName);
  if (existing?.id) return { datasetId: existing.id, created: false };

  const created = await difyFetchJson(`${baseUrl}/v1/datasets`, {
    method: 'POST',
    apiKey,
    body: {
      name: datasetName,
      description: `FSJ 自进化记忆引擎单向同步知识库（本地 SQLite 为正身，严禁反向覆盖）`,
      permission: 'only_me',
      indexing_technique: 'high_quality',
    },
  });
  if (!created?.id) throw new Error('Dify 创建知识库未返回 dataset id');
  return { datasetId: created.id, created: true };
}

export async function syncToDify(dbPath, flags = {}) {
  const t0 = performance.now();
  const dryRun = Boolean(flags['dry-run']);
  const db = openMemDb(dbPath);
  ensureM2Columns(db);
  const cfg = readConfig(db);
  const { baseUrl, datasetId: initDatasetId, apiKey } = resolveDifyConfig(db, flags);
  const datasetName = flags['dataset-name'] || `fsj-mem-${cfg.agentId}`;

  const allDocs = db.prepare(`
    SELECT id, title, file_path, doc_type, content_hash, status, dify_doc_id, dify_synced_hash, dify_sync_state
    FROM system_documents
    ORDER BY file_path
  `).all();

  const plan = { to_create: [], to_update: [], unchanged: [], skipped_unverified: [] };
  for (const d of allDocs) {
    if (d.status !== 'verified') {
      plan.skipped_unverified.push({ id: d.id, file_path: d.file_path, status: d.status });
      continue;
    }
    if (d.dify_doc_id && d.dify_synced_hash === d.content_hash && d.dify_sync_state === 'synced') {
      plan.unchanged.push({ id: d.id, file_path: d.file_path, dify_doc_id: d.dify_doc_id });
    } else if (d.dify_doc_id) {
      plan.to_update.push(d);
    } else {
      plan.to_create.push(d);
    }
  }

  if (dryRun) {
    db.close();
    return {
      ok: true,
      dry_run: true,
      base_url: baseUrl,
      dataset_id: initDatasetId || `(将自动查找/新建 ${datasetName})`,
      has_api_key: Boolean(apiKey),
      counts: {
        total_docs: allDocs.length,
        to_create: plan.to_create.length,
        to_update: plan.to_update.length,
        unchanged: plan.unchanged.length,
        skipped_unverified: plan.skipped_unverified.length,
      },
      to_create: plan.to_create.map((d) => ({ id: d.id, file_path: d.file_path })),
      to_update: plan.to_update.map((d) => ({ id: d.id, file_path: d.file_path, dify_doc_id: d.dify_doc_id })),
      skipped_unverified: plan.skipped_unverified,
      elapsed_ms: Number((performance.now() - t0).toFixed(1)),
    };
  }

  if (!apiKey) {
    db.close();
    throw new Error(
      `缺少 DIFY_DATASET_API_KEY（未检测到环境变量或 --env-file）。请在 Mac mini Dify（${baseUrl}）知识库 → API 访问创建 dataset-xxx 密钥后，通过环境变量 DIFY_DATASET_API_KEY 或 --env-file 传入（绝不写进 git 或命令日志）。`
    );
  }

  let datasetId = initDatasetId;
  let datasetCreated = false;
  try {
    const ds = await ensureDatasetId({ baseUrl, apiKey, datasetId, datasetName });
    datasetId = ds.datasetId;
    datasetCreated = ds.created;

    const ts = nowIso8();
    const upsertCfg = db.prepare(
      'INSERT INTO mem_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at'
    );
    upsertCfg.run('dify_base_url', baseUrl, ts);
    upsertCfg.run('dify_dataset_id', datasetId, ts);

    const updDoc = db.prepare(
      'UPDATE system_documents SET dify_doc_id=?, dify_synced_hash=?, dify_sync_state=?, updated_at=? WHERE id=?'
    );
    const updSkip = db.prepare(
      "UPDATE system_documents SET dify_sync_state='skipped', updated_at=? WHERE id=? AND dify_sync_state='pending'"
    );
    for (const s of plan.skipped_unverified) updSkip.run(ts, s.id);

    const created = [];
    const updated = [];
    const errors = [];

    for (const d of plan.to_create) {
      try {
        const absPath = resolve(cfg.rootDir, d.file_path);
        const rawText = readFileSync(absPath, 'utf8');
        const res = await difyFetchJson(`${baseUrl}/v1/datasets/${datasetId}/document/create-by-text`, {
          method: 'POST',
          apiKey,
          body: {
            name: `${d.title} [${d.id}]`,
            text: rawText,
            indexing_technique: 'high_quality',
            process_rule: { mode: 'automatic' },
          },
        });
        const remoteId = res?.document?.id;
        if (!remoteId) throw new Error('响应缺少 document.id');
        updDoc.run(remoteId, d.content_hash, 'synced', nowIso8(), d.id);
        created.push({ id: d.id, file_path: d.file_path, dify_doc_id: remoteId });
      } catch (err) {
        updDoc.run(null, d.dify_synced_hash || null, 'error', nowIso8(), d.id);
        errors.push({ id: d.id, file_path: d.file_path, op: 'create', error: err.message });
      }
    }

    for (const d of plan.to_update) {
      try {
        const absPath = resolve(cfg.rootDir, d.file_path);
        const rawText = readFileSync(absPath, 'utf8');
        const res = await difyFetchJson(`${baseUrl}/v1/datasets/${datasetId}/documents/${d.dify_doc_id}/update-by-text`, {
          method: 'POST',
          apiKey,
          body: {
            name: `${d.title} [${d.id}]`,
            text: rawText,
          },
        });
        const remoteId = res?.document?.id || d.dify_doc_id;
        updDoc.run(remoteId, d.content_hash, 'synced', nowIso8(), d.id);
        updated.push({ id: d.id, file_path: d.file_path, dify_doc_id: remoteId });
      } catch (err) {
        updDoc.run(d.dify_doc_id, d.dify_synced_hash || null, 'error', nowIso8(), d.id);
        errors.push({ id: d.id, file_path: d.file_path, op: 'update', error: err.message });
      }
    }

    if (created.length + updated.length > 0) {
      logTelemetry(db, {
        action: 'write',
        tableName: 'system_documents',
        columnName: 'dify_sync_state',
        queryText: `sync_dify:+${created.length}/~${updated.length}/=${plan.unchanged.length}`,
        hitCount: created.length + updated.length,
      });
    }

    return {
      ok: errors.length === 0,
      dry_run: false,
      base_url: baseUrl,
      dataset_id: datasetId,
      dataset_created: datasetCreated,
      counts: {
        created: created.length,
        updated: updated.length,
        unchanged: plan.unchanged.length,
        skipped_unverified: plan.skipped_unverified.length,
        errors: errors.length,
      },
      created,
      updated,
      errors,
      elapsed_ms: Number((performance.now() - t0).toFixed(1)),
    };
  } finally {
    db.close();
  }
}

// 确保 dify_recall_logs 表（含 L3 实验字段 exp_dify_chunk_score）经 CLI 治理建表
function ensureRecallLogTable(dbPath) {
  const dbCheck = openMemDb(dbPath);
  const exists = dbCheck.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='dify_recall_logs'").get();
  dbCheck.close();
  if (!exists) {
    createBizTable(dbPath, {
      tableName: 'dify_recall_logs',
      description: 'M2 Dify 语义召回 vs 本地 FTS5 对比与 exp_dify_chunk_score 实验观测表',
      columns: [
        { name: 'query_text', type: 'TEXT', description: '检索问题' },
        { name: 'dataset_id', type: 'TEXT', description: 'Dify 知识库 ID' },
        { name: 'local_hit_count', type: 'INTEGER', description: '本地 SQLite FTS5 命中数' },
        { name: 'dify_hit_count', type: 'INTEGER', description: 'Dify 语义召回分片数' },
        { name: 'exp_dify_chunk_score', type: 'REAL', description: 'L3 实验字段：Dify 首条召回分片最高语义相关度分值（0..1）' },
        { name: 'top_chunk_doc', type: 'TEXT', description: 'Dify 首条命中文档名' },
        { name: 'outcome', type: 'TEXT', description: '本次召回任务实效：pass/revise/fail' },
      ],
    });
  }
}

export async function recallDifyAndCompare(dbPath, { query, flags = {} }) {
  const q = String(query || '').trim();
  if (!q) throw new Error('recall-dify 需要提供查询词');

  const topK = flags['top-k'] ? Number(flags['top-k']) : 5;
  const searchMethod = flags.method || 'semantic_search';
  const sessionId = flags.session || null;
  const outcome = flags.outcome || null;

  ensureRecallLogTable(dbPath);

  const db = openMemDb(dbPath);
  ensureM2Columns(db);
  const { baseUrl, datasetId, apiKey } = resolveDifyConfig(db, flags);
  if (!apiKey) {
    db.close();
    throw new Error('缺少 DIFY_DATASET_API_KEY，无法调用 Dify 语义召回接口（请通过环境变量或 --env-file 传入）');
  }
  if (!datasetId) {
    db.close();
    throw new Error('尚未绑定 Dify dataset_id：请先运行 fsj mem sync-dify 或显式传入 --dataset-id');
  }

  try {
    // 1. 本地 SQLite FTS5 / LIKE 检索基线
    const tLocal = performance.now();
    const localRes = searchDocs(db, { query: q, limit: topK, sessionId, outcome });
    const localMs = Number((performance.now() - tLocal).toFixed(1));

    // 2. Mac mini Dify 语义召回
    const tDify = performance.now();
    const difyResp = await difyFetchJson(`${baseUrl}/v1/datasets/${datasetId}/retrieve`, {
      method: 'POST',
      apiKey,
      body: {
        query: q,
        retrieval_model: {
          search_method: searchMethod,
          reranking_enable: false,
          top_k: topK,
          score_threshold_enabled: false,
        },
      },
    });
    const difyMs = Number((performance.now() - tDify).toFixed(1));

    const records = Array.isArray(difyResp?.records) ? difyResp.records : [];
    const chunks = records.map((rec) => ({
      score: typeof rec.score === 'number' ? Number(rec.score.toFixed(4)) : null,
      document_id: rec?.segment?.document?.id || null,
      document_name: rec?.segment?.document?.name || '(unknown)',
      content_preview: String(rec?.segment?.content || '').replace(/\s+/g, ' ').slice(0, 140),
    }));
    const topScore = chunks.length && chunks[0].score !== null ? chunks[0].score : null;
    const topDocName = chunks.length ? chunks[0].document_name : '';

    // 3. 写入 dify_recall_logs + 埋点 L3 实验字段 exp_dify_chunk_score
    const ts = nowIso8();
    const rowId = 'RCL-' + randomUUID().slice(0, 8);
    db.prepare(`
      INSERT INTO dify_recall_logs
        (id, query_text, dataset_id, local_hit_count, dify_hit_count, exp_dify_chunk_score, top_chunk_doc, outcome, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(rowId, q, datasetId, localRes.count, chunks.length, topScore, topDocName, outcome, ts, ts);

    logTelemetry(db, {
      action: 'search',
      tableName: 'dify_recall_logs',
      columnName: 'exp_dify_chunk_score',
      strategy: 'dify',
      queryText: q,
      hitCount: chunks.length,
      sessionId,
      outcome,
    });

    return {
      ok: true,
      recall_id: rowId,
      query: q,
      dataset_id: datasetId,
      local: { engine: localRes.engine, count: localRes.count, elapsed_ms: localMs, top_hits: localRes.hits.slice(0, 3).map((h) => ({ id: h.id, title: h.title, file_path: h.file_path })) },
      dify: { method: searchMethod, count: chunks.length, elapsed_ms: difyMs, top_score: topScore, chunks },
    };
  } finally {
    db.close();
  }
}
