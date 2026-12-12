// fsj mem · CLI 路由入口（init / index / search / schema / causal / reconcile / restore）
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { initSchema, openMemDb, readConfig } from './schema.mjs';
import {
  addCausal,
  addField,
  computeFieldHealth,
  createBizTable,
  deprecateField,
  inspectSchema,
  listFieldAliases,
  migrateSchemaV2,
  promoteField,
  resolveCanonicalKey,
  updateCausalStatus,
  upsertFieldAlias,
} from './governance.mjs';
import {
  importMjLedger,
  indexDocs,
  reconcileDocs,
  restoreFromSnapshot,
  searchDocs,
} from './scanner.mjs';
import { recallDifyAndCompare, syncToDify } from './dify.mjs';

function parseFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      const key = tok.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(tok);
    }
  }
  return { flags, positional };
}

function needDb(flags) {
  const p = flags.db ? resolve(flags.db) : resolve(process.cwd(), 'workspace/memory/memory.db');
  if (!existsSync(p)) {
    throw new Error(`未找到记忆库 "${p}"，请先运行 fsj mem init --agent <id> --root <dir> --db <path>`);
  }
  return p;
}

function printUsage() {
  console.log([
    'fsj mem — 自进化本地 SQLite 记忆引擎 CLI（M1 · Node 原生 node:sqlite + FTS5）',
    '',
    '核心命令：',
    '  fsj mem init      --agent <id> --root <dir> --db <path> [--include <a,b,c>]',
    '  fsj mem index     --db <path> [--import-mj-ledger <ledger.jsonl>]',
    '  fsj mem search    <query> --db <path> [--table <t>] [--field <f>] [--limit N] [--session <sid>] [--outcome pass|revise|fail]',
    '  fsj mem schema    inspect | health | create-table | add-field | promote | deprecate | migrations --db <path>',
    '  fsj mem causal      add | update | list --db <path>',
    '  fsj mem reconcile   --db <path> [--diff] [--fix] [--snapshot <file.jsonl>]',
    '  fsj mem restore     --db <new.db> --root <dir> --snapshot <file.jsonl>',
    '  fsj mem sync-dify   --db <path> [--dry-run] [--base-url <url>] [--dataset-id <id>] [--dataset-name <name>] [--env-file <path>]',
    '  fsj mem recall-dify <query> --db <path> [--top-k 5] [--method semantic_search|hybrid_search] [--session <sid>] [--outcome pass|revise|fail] [--env-file <path>]',
    '  (任意命令附加 --json 输出机器可读 JSON；DIFY_DATASET_API_KEY 仅通过环境变量或 --env-file 运行时读取)',
  ].join('\n'));
}

export async function run(rawArgs, { json = false } = {}) {
  const { flags, positional } = parseFlags(rawArgs);
  const [sub, ...restPos] = positional;
  const emit = (obj, textFn) => {
    if (json || flags.json) console.log(JSON.stringify(obj, null, 2));
    else console.log(textFn(obj));
  };

  if (!sub || sub === 'help' || flags.help) {
    printUsage();
    return;
  }

  if (sub === 'init') {
    const agentId = flags.agent;
    const rootDir = flags.root ? resolve(flags.root) : process.cwd();
    const dbPath = flags.db ? resolve(flags.db) : resolve(rootDir, 'workspace/memory/memory.db');
    if (!agentId) throw new Error('用法：fsj mem init --agent <id> --root <dir> --db <path> [--include <p1,p2>]');
    const includePaths = flags.include ? String(flags.include).split(',').map((s) => s.trim()).filter(Boolean) : [];
    const excludeDirs = flags.exclude ? String(flags.exclude).split(',').map((s) => s.trim()).filter(Boolean) : [];

    const db = openMemDb(dbPath);
    initSchema(db, { agentId, rootDir, includePaths, excludeDirs });
    const cfg = readConfig(db);
    const regCount = db.prepare('SELECT COUNT(*) AS c FROM schema_registry').get().c;
    db.close();

    emit({ ok: true, dbPath, config: cfg, l1_registered_fields: regCount }, (r) =>
      `【mem init】已初始化 ${r.dbPath}\n专员：${r.config.agentId}｜根目录：${r.config.rootDir}\nL1 系统锁死字段已登记：${r.l1_registered_fields} 项`
    );
    return;
  }

  if (sub === 'index') {
    const dbPath = needDb(flags);
    const db = openMemDb(dbPath);
    const docRes = indexDocs(db);
    db.close();
    let mjRes = null;
    if (flags['import-mj-ledger']) {
      mjRes = importMjLedger(dbPath, resolve(flags['import-mj-ledger']));
    }
    emit({ ok: true, documents: docRes, mj_ledger: mjRes }, (r) => {
      const lines = [
        `【mem index】扫描 ${r.documents.scanned_files} 篇（新增 ${r.documents.inserted} / 更新 ${r.documents.updated} / 未变 ${r.documents.unchanged} / 清理 ${r.documents.removed}）耗时 ${r.documents.elapsed_ms}ms`,
      ];
      if (r.mj_ledger) lines.push(`【MJ 台账导入】表 ${r.mj_ledger.table} 导入 ${r.mj_ledger.imported} 条（来源 ${r.mj_ledger.source}）`);
      return lines.join('\n');
    });
    return;
  }

  if (sub === 'search') {
    const dbPath = needDb(flags);
    const query = restPos.join(' ') || flags.query || '';
    const limit = flags.limit ? Number(flags.limit) : 10;
    const db = openMemDb(dbPath);
    const res = searchDocs(db, {
      query,
      tableName: flags.table || null,
      fieldName: flags.field || null,
      limit,
      sessionId: flags.session || null,
      outcome: flags.outcome || null,
    });
    db.close();
    emit(res, (r) => {
      if (r.mode === 'biz_table') {
        return `【mem search ${r.table}.${r.field}】"${r.query}" 命中 ${r.count} 条\n` +
          r.hits.map((h) => `- ${h.id} | ${h.character_name || h.title || JSON.stringify(h).slice(0, 80)}`).join('\n');
      }
      return `【mem search (${r.engine})】"${r.query}" 命中 ${r.count} 篇\n` +
        r.hits.map((h) => `- [${h.doc_type}] ${h.title} (${h.id}) · ${h.file_path}\n  ${String(h.snippet || '').replace(/\s+/g, ' ').slice(0, 120)}`).join('\n');
    });
    return;
  }

  if (sub === 'reconcile') {
    const dbPath = needDb(flags);
    const fix = Boolean(flags.fix);
    const snapshotPath = flags.snapshot ? resolve(flags.snapshot) : null;
    const db = openMemDb(dbPath);
    const res = reconcileDocs(db, { fix, snapshotPath });
    db.close();
    emit(res, (r) => {
      const lines = [
        `【mem reconcile】${r.ok ? '✓ 全部对齐' : '⚠ 存在差异'}（耗时 ${r.elapsed_ms}ms）`,
        `磁盘文档：${r.disk_count}｜库内记录：${r.db_count}｜完全匹配：${r.matched_count}`,
        `差集：missing=${r.missing_in_db.length} / orphan=${r.orphan_in_db.length} / dup=${r.dup_ids.length} / dirty=${r.dirty_hash.length} / moved=${r.moved_path.length}`,
        `非侵入 path_hash 文档数：${r.unstamped_count}`,
      ];
      if (r.snapshot) lines.push(`JSONL 快照已导出：${r.snapshot.path}（${r.snapshot.records} 行，含业务表：${r.snapshot.biz_tables.join(', ') || '无'}）`);
      return lines.join('\n');
    });
    return;
  }

  if (sub === 'restore') {
    if (!flags.db || !flags.snapshot) throw new Error('用法：fsj mem restore --db <new.db> --root <dir> --snapshot <file.jsonl>');
    const res = restoreFromSnapshot({
      dbPath: resolve(flags.db),
      rootDir: flags.root ? resolve(flags.root) : '',
      snapshotPath: resolve(flags.snapshot),
    });
    emit(res, (r) =>
      `【mem restore】${r.ok ? '✓ 无损重建通过' : '⚠ 重建后存在差异'} → ${r.dbPath}\n快照记录：${r.snapshot_records}｜重索引文档：${r.docs_indexed}｜业务行：${r.biz_rows_restored}｜因果边：${r.causal_restored}`
    );
    return;
  }

  if (sub === 'schema') {
    const action = restPos[0];
    const dbPath = needDb(flags);

    if (action === 'inspect') {
      const db = openMemDb(dbPath);
      const res = inspectSchema(db);
      db.close();
      emit(res, (r) => {
        const lines = [`【mem schema inspect】共 ${r.tables.length} 张表，登记字段 ${r.registry.length} 项`];
        for (const t of r.tables) lines.push(`- ${t} (${r.counts[t]} 行)`);
        return lines.join('\n');
      });
      return;
    }

    if (action === 'health') {
      const db = openMemDb(dbPath);
      const res = computeFieldHealth(db);
      db.close();
      emit(res, (r) => {
        const s = r.summary;
        const m2 = s.m2_progress;
        const lines = [
          `【mem schema health】控熵总分 ${s.entropy_score}/100｜Schema 规范度 ${s.schema_norm_pct}%｜均置信度 ${(s.avg_confidence * 100).toFixed(1)}%`,
          `字段总计 ${s.total_fields}（L1锁死 ${s.l1_locked} / L2自治 ${s.l2_biz} / L3实验 ${s.l3_exp} / 已废弃 ${s.deprecated_or_archived}）｜同义映射 ${s.alias_count} 条`,
          `搜索策略熵：H=${s.search_strategies.shannon_entropy}（归一 ${s.search_strategies.shannon_norm}，共 ${s.search_strategies.total} 次：fts5=${s.search_strategies.fts5} / short=${s.search_strategies.short_like} / l2=${s.search_strategies.l2_sql} / dify=${s.search_strategies.dify}）`,
          `因果边：${s.causal_total}（已验证 ${s.causal_validated} / 已证伪 ${s.causal_rejected}，证伪率 ${s.causal_falsification_rate === null ? '—' : (s.causal_falsification_rate * 100).toFixed(1) + '%'}）`,
          `M2 进度：真实检索 ${m2.search_runs}/${m2.search_target}｜已证伪因果 ${m2.causal_rejected}/${m2.causal_rejected_target}｜Dify 单向同步 ${m2.dify_verified_synced}/${m2.dify_verified_total} verified`,
        ];
        for (const f of r.fields) {
          lines.push(`- ${f.table_name}.${f.column_name} [${f.tier}/${f.origin}${f.canonical_key ? ' -> ' + f.canonical_key : ''}] 置信=${(f.confidence * 100).toFixed(0)}% 检索=${f.search_hits_30d} → ${f.verdict}`);
        }
        return lines.join('\n');
      });
      return;
    }

    if (action === 'migrate') {
      const res = migrateSchemaV2(dbPath);
      emit(res, (r) => `【mem schema migrate】✓ 已无损升级至 Schema v2.0.0（origin/immutable/confidence/field_aliases/strategy，备份：${r.backupPath}）`);
      return;
    }

    if (action === 'alias') {
      const subAct = restPos[1] || 'list';
      if (subAct === 'list') {
        const db = openMemDb(dbPath);
        const rows = listFieldAliases(db, { canonicalKey: flags.canonical || null, sourceSystem: flags.source || null });
        db.close();
        emit({ count: rows.length, aliases: rows }, (r) =>
          `【mem schema alias list】共 ${r.count} 条同义映射\n` +
          r.aliases.map((a) => `- ${a.canonical_key}  <--  ${a.source_system}:${a.raw_name}${a.table_hint ? ' (' + a.table_hint + ')' : ''}`).join('\n')
        );
        return;
      }
      if (subAct === 'add') {
        if (!flags.canonical || !flags.source || !flags.raw) {
          throw new Error('用法：fsj mem schema alias add --db <path> --canonical <标准键> --source <来源系统> --raw <原字段名> [--table "..."] [--note "..."]');
        }
        const res = upsertFieldAlias(dbPath, {
          canonicalKey: flags.canonical,
          sourceSystem: flags.source,
          rawName: flags.raw,
          tableHint: flags.table || '',
          note: flags.note || '',
        });
        emit(res, (r) => `【mem schema alias add】✓ ${r.note}（已备份至 ${r.backupPath}）`);
        return;
      }
      if (subAct === 'resolve') {
        if (!flags.raw) throw new Error('用法：fsj mem schema alias resolve --db <path> --raw <原字段名> [--source <来源系统>]');
        const db = openMemDb(dbPath);
        const ck = resolveCanonicalKey(db, { sourceSystem: flags.source || null, rawName: flags.raw });
        db.close();
        emit({ raw_name: flags.raw, source_system: flags.source || null, canonical_key: ck }, (r) =>
          `【mem schema alias resolve】${r.source_system ? r.source_system + ':' : ''}${r.raw_name} -> ${r.canonical_key || '（未映射）'}`
        );
        return;
      }
      throw new Error(`未知 alias 动词 "${subAct}"：支持 list | add | resolve`);
    }

    if (action === 'create-table') {
      if (!flags.table || !flags.cols) throw new Error('用法：fsj mem schema create-table --db <path> --table <name> --cols "col1:TEXT,col2:INTEGER" [--origin agent_custom|org_std|hap_auto] [--desc "..."]');
      const cols = String(flags.cols).split(',').map((s) => s.trim()).filter(Boolean);
      const res = createBizTable(dbPath, { tableName: flags.table, columns: cols, description: flags.desc || '', origin: flags.origin || 'agent_custom' });
      emit(res, (r) => `【mem schema create-table】✓ 已建业务表 ${r.tableName}（已备份至 ${r.backupPath}）`);
      return;
    }

    if (action === 'add-field') {
      if (!flags.table || !flags.name) throw new Error('用法：fsj mem schema add-field --db <path> --table <t> --name <col> [--type TEXT] [--tier exp|biz] [--origin agent_custom|org_std|hap_auto] [--desc "..."]');
      const res = addField(dbPath, {
        tableName: flags.table,
        columnName: flags.name,
        colType: flags.type || 'TEXT',
        tier: flags.tier || 'exp',
        origin: flags.origin || 'agent_custom',
        description: flags.desc || '',
        observationDays: flags.days ? Number(flags.days) : 14,
      });
      emit(res, (r) => `【mem schema add-field】✓ 新增 ${r.tableName}.${r.columnName} [${r.tier}]（已备份至 ${r.backupPath}）`);
      return;
    }

    if (action === 'promote') {
      if (!flags.table || !flags.name) throw new Error('用法：fsj mem schema promote --db <path> --table <t> --name <col> [--note "..."]');
      const res = promoteField(dbPath, { tableName: flags.table, columnName: flags.name, note: flags.note || '' });
      emit(res, (r) => `【mem schema promote】✓ ${r.tableName}.${r.columnName} 已晋升为 L2 自治字段`);
      return;
    }

    if (action === 'deprecate') {
      if (!flags.table || !flags.name) throw new Error('用法：fsj mem schema deprecate --db <path> --table <t> --name <col> [--note "..."]');
      const res = deprecateField(dbPath, { tableName: flags.table, columnName: flags.name, note: flags.note || '' });
      emit(res, (r) => `【mem schema deprecate】✓ ${r.tableName}.${r.columnName} 已标记软废弃`);
      return;
    }

    if (action === 'migrations') {
      const db = openMemDb(dbPath);
      const rows = db.prepare('SELECT * FROM schema_migrations ORDER BY version DESC LIMIT 30').all();
      db.close();
      emit({ count: rows.length, migrations: rows }, (r) =>
        `【mem schema migrations】最近 ${r.count} 条\n` +
        r.migrations.map((m) => `#${m.version} [${m.status}] ${m.op} ${m.table_name}${m.column_name ? '.' + m.column_name : ''} (${m.applied_at})`).join('\n')
      );
      return;
    }

    throw new Error(`未知 schema 动词 "${action || ''}"：支持 inspect | health | create-table | add-field | promote | deprecate | migrations`);
  }

  if (sub === 'causal') {
    const action = restPos[0];
    const dbPath = needDb(flags);
    const db = openMemDb(dbPath);
    try {
      if (action === 'add') {
        const cfg = readConfig(db);
        if (!flags.source || !flags.target) throw new Error('用法：fsj mem causal add --db <path> --source "..." --target "..." [--confidence 0.7] [--status hypothesis|supported|validated|rejected] [--evidence "..."]');
        const res = addCausal(db, {
          agentId: cfg.agentId,
          source: flags.source,
          target: flags.target,
          relation: flags.relation || 'causes',
          confidence: flags.confidence !== undefined ? Number(flags.confidence) : 0.5,
          evidence: flags.evidence ? [flags.evidence] : [],
          status: flags.status || 'hypothesis',
        });
        emit(res, (r) => `【mem causal add】✓ ${r.id} [${r.status}] ${r.source} -> ${r.target} (conf=${r.confidence})`);
        return;
      }
      if (action === 'update') {
        if (!flags.id || !flags.status) throw new Error('用法：fsj mem causal update --db <path> --id <CAU-xxx> --status hypothesis|supported|validated|rejected [--evidence "..."]');
        const res = updateCausalStatus(db, { id: flags.id, status: flags.status, evidenceAppend: flags.evidence || null });
        emit(res, (r) => `【mem causal update】✓ ${r.id} ${r.prev_status} -> ${r.status}`);
        return;
      }
      if (action === 'list') {
        const rows = db.prepare('SELECT * FROM causal_relations ORDER BY updated_at DESC').all();
        emit({ count: rows.length, items: rows }, (r) =>
          `【mem causal list】共 ${r.count} 条\n` +
          r.items.map((c) => `- ${c.id} [${c.status}] ${c.source} -> ${c.target} (conf=${c.confidence})`).join('\n')
        );
        return;
      }
      throw new Error(`未知 causal 动词 "${action || ''}"：支持 add | update | list`);
    } finally {
      db.close();
    }
  }

  if (sub === 'sync-dify') {
    const dbPath = needDb(flags);
    const res = await syncToDify(dbPath, flags);
    emit(res, (r) => {
      if (r.dry_run) {
        return [
          `【mem sync-dify (dry-run)】目标 ${r.base_url}｜dataset=${r.dataset_id}｜API Key=${r.has_api_key ? '已检测' : '缺失'}`,
          `计划（仅 verified 单向推送）：新建 ${r.counts.to_create} / 更新 ${r.counts.to_update} / 未变跳过 ${r.counts.unchanged} / 非 verified 跳过 ${r.counts.skipped_unverified}（耗时 ${r.elapsed_ms}ms）`,
        ].join('\n');
      }
      const lines = [
        `【mem sync-dify】${r.ok ? '✓ 单向增量同步完成' : '⚠ 部分失败'}（耗时 ${r.elapsed_ms}ms）`,
        `目标：${r.base_url}｜dataset=${r.dataset_id}${r.dataset_created ? '（新建）' : ''}`,
        `结果：新建 ${r.counts.created} / 更新 ${r.counts.updated} / 未变跳过 ${r.counts.unchanged} / 非 verified 跳过 ${r.counts.skipped_unverified} / 失败 ${r.counts.errors}`,
      ];
      for (const e of r.errors) lines.push(`  ✘ ${e.file_path} (${e.op}): ${e.error}`);
      return lines.join('\n');
    });
    return;
  }

  if (sub === 'recall-dify') {
    const dbPath = needDb(flags);
    const query = restPos.join(' ') || flags.query || '';
    const res = await recallDifyAndCompare(dbPath, { query, flags });
    emit(res, (r) => {
      const lines = [
        `【mem recall-dify】"${r.query}"（记录 ${r.recall_id}，已写入 L3 exp_dify_chunk_score 埋点）`,
        `- 本地 SQLite (${r.local.engine})：命中 ${r.local.count} 篇（${r.local.elapsed_ms}ms）`,
        `- Mac mini Dify (${r.dify.method})：召回 ${r.dify.count} 片（${r.dify.elapsed_ms}ms），最高相关度=${r.dify.top_score ?? '—'}`,
      ];
      for (const c of r.dify.chunks.slice(0, 3)) {
        lines.push(`  · [score=${c.score}] ${c.document_name}: ${c.content_preview}`);
      }
      return lines.join('\n');
    });
    return;
  }

  throw new Error(`未知 mem 子命令 "${sub}"，运行 fsj mem help 查看用法`);
}
