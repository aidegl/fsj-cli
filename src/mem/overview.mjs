// src/mem/overview.mjs — 只读聚合单个 Agent 的本地 SQLite 自进化指标（零写入、零 LLM Token）
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { openMemDbReadOnly, readConfig, nowIso8 } from './schema.mjs';
import { computeFieldHealth } from './governance.mjs';
import { scanDiskDocs } from './scanner.mjs';

export function readAgentMemOverview({ id = 'unknown', label = '', dbPath }) {
  const fullPath = resolve(dbPath);
  if (!existsSync(fullPath)) {
    return {
      ok: false,
      exists: false,
      agent_key: id,
      label: label || id,
      db_path: fullPath,
      error: 'memory.db 不存在',
      ts: nowIso8(),
    };
  }

  const db = openMemDbReadOnly(fullPath);
  try {
    const cfg = readConfig(db);
    const health = computeFieldHealth(db, { readOnly: true });
    const s = health.summary;

    const docStats = db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status='verified' THEN 1 ELSE 0 END) AS verified,
        SUM(CASE WHEN status='draft' THEN 1 ELSE 0 END) AS draft,
        SUM(CASE WHEN status='verified' AND dify_sync_state='synced' THEN 1 ELSE 0 END) AS dify_synced
      FROM system_documents
    `).get();

    // 轻量只读磁盘对账（不写库、不写 telemetry，只算差集数）
    let reconcileDiff = null;
    let diskCount = null;
    if (cfg.rootDir && existsSync(cfg.rootDir)) {
      try {
        const { docs: diskDocs, dupIds } = scanDiskDocs(cfg.rootDir, cfg.includePaths, cfg.excludeDirs);
        diskCount = diskDocs.length;
        const dbMap = new Map(
          db.prepare('SELECT id, content_hash FROM system_documents').all().map((r) => [r.id, r.content_hash])
        );
        let diff = dupIds.length;
        const seen = new Set();
        for (const d of diskDocs) {
          seen.add(d.id);
          const dbHash = dbMap.get(d.id);
          if (!dbHash || dbHash !== d.contentHash) diff += 1;
        }
        for (const idKey of dbMap.keys()) {
          if (!seen.has(idKey)) diff += 1;
        }
        reconcileDiff = diff;
      } catch {}
    }

    return {
      ok: true,
      exists: true,
      agent_key: id,
      agent_id: cfg.agentId,
      label: label || id,
      db_path: fullPath,
      schema_version: cfg.schemaVersion,
      ts: nowIso8(),
      entropy_score: s.entropy_score,
      score_model: s.score_model || 'real_reminder_value_v2',
      schema_norm_pct: s.schema_norm_pct,
      schema_norm_rate: s.schema_norm_rate,
      avg_confidence: s.avg_confidence,
      reminders: {
        ...(s.reminders || { delivered: 0, judged: 0, useful: 0, rework_avoided: 0, irrelevant: 0, pending: 0, test_count: 0, useful_rate: null }),
        items: health.reminder_items || [],
      },
      subconscious: s.subconscious || { insights_active: 0, red_blocked: 0, yellow_drafts: 0, green_allowed: 0 },
      tiers: {
        l1: s.l1_locked,
        l2: s.l2_biz,
        l3: s.l3_exp,
        deprecated: s.deprecated_or_archived,
        total: s.total_fields,
      },
      search_strategies: s.search_strategies,
      causal: {
        total: s.causal_total,
        validated: s.causal_validated,
        supported: s.causal_supported,
        hypothesis: s.causal_hypothesis,
        rejected: s.causal_rejected,
        falsification_rate: s.causal_falsification_rate,
        items: health.causal_items,
      },
      docs: {
        total: docStats?.total || 0,
        verified: docStats?.verified || 0,
        draft: docStats?.draft || 0,
        dify_synced: docStats?.dify_synced || 0,
        disk_count: diskCount,
        reconcile_diff: reconcileDiff,
      },
      aliases: {
        total: health.aliases.length,
        items: health.aliases,
      },
      fields: health.fields,
    };
  } finally {
    db.close();
  }
}
