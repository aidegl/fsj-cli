// fsj mem · CLI 路由入口（init / index / search / schema / causal / reconcile / restore）
import { dirname, resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { initSchema, openMemDb, readConfig } from './schema.mjs';
import {
  addCausal,
  addField,
  computeFieldHealth,
  countReminders,
  createBizTable,
  deprecateField,
  inspectSchema,
  listFieldAliases,
  listReminders,
  migrateSchemaV2,
  promoteField,
  recordReminderFeedback,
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
import { ask as askSubconscious, readSubconsciousStatus, runDaemon, runDigestOnce } from './subconscious.mjs';
import { applyHook, planHook } from './hook-install.mjs';
import { runGuardSelfTest } from './guard.mjs';

// 从会话工作目录向上找最近的 workspace/memory/memory.db（钩子里拿到的是会话当前目录）
function findMemDb(startDir) {
  let cur = resolve(startDir || process.cwd());
  for (let i = 0; i < 8; i++) {
    const p = resolve(cur, 'workspace/memory/memory.db');
    if (existsSync(p)) return p;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return resolve(startDir || process.cwd(), 'workspace/memory/memory.db');
}

function readHookStdin() {
  try {
    const raw = readFileSync(0, 'utf8');
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

async function loadSubService(id, configPath) {
  const mgr = await import('../svc/manager.mjs');
  const cfg = mgr.loadServicesConfig(configPath ? resolve(configPath) : null);
  const s = cfg.services.find((x) => x.id === id);
  if (!s) throw new Error(`服务清单里没有 "${id}"（可选：${cfg.services.map((x) => x.id).join(', ')}）`);
  return { service: s, runtimeDir: cfg.runtimeDir };
}

// 提醒门槛按人配（01 12-24 定 B 案：读台账，不走 env——守护不传台账里的 env，钩子进程也看不到那些变量）。
//   服务清单 memAgents[] 里按记忆库路径找到本人，取 reminderThreshold；没配、或台账读不出，一律回 undefined，
//   走原来的「按人环境变量 > 全局环境变量 > 默认 10」。这个函数在钩子路径上跑，任何异常都不能挡住对话。
async function lookupReminderThreshold(dbPath, configPath) {
  try {
    if (!dbPath) return undefined;
    const mgr = await import('../svc/manager.mjs');
    const cfg = mgr.loadServicesConfig(configPath ? resolve(configPath) : null);
    const norm = (p) => resolve(String(p)).replace(/\\/g, '/').toLowerCase();
    const target = norm(dbPath);
    const hit = (cfg.memAgents || []).find((a) => a && a.dbPath && norm(a.dbPath) === target);
    const raw = hit ? hit.reminderThreshold : undefined;
    if (raw === undefined || raw === null || raw === '') return undefined;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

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
  const p = flags.db ? resolve(flags.db) : findMemDb(process.cwd());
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
    '  fsj mem backup     [--db <path>] [--out-dir <dir>] [--agent <id>] [--keep N]   （记忆库一致性备份，只读源库；默认放 D:/Item/fsj-run/backup/memory，每人留最近 7 份）',
    '  fsj mem skill-usage [--days N] [--agent <id>] [--skill <名>] [--limit N]   （技能使用汇总：离线扫会话记录，只取「谁何时加载了哪个技能」，不读对话内容；不入库）',
    '  fsj mem reminder    list [--limit N] | feedback --id <REM-xxx> --value used|unused [--note "…"]   （list 默认只列最近 30 条）',
    '  fsj mem sub        status | digest | ask | guard-test | run --db <path> [--svc <服务id>] [--runtime-dir <dir>]（本机潜意识后台）',
    '  fsj mem sub hook   [--cwd <据点目录>] [--dry-run] [--uninstall]（把「开新活时递提醒」的会话钩子装进该据点，重复跑不会装两份）',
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
        const rm = s.reminders || { delivered: 0, useful: 0, rework_avoided: 0, judged: 0, irrelevant: 0, pending: 0 };
        const lines = [
          `【mem schema health】实战总分 ${s.entropy_score}/100（仅计真实提醒与避开返工；建表与测试搜索不加分）`,
          `真实战绩：提醒 ${rm.delivered} 次｜确认有用 ${rm.useful} 次｜帮避开返工 ${rm.rework_avoided} 次｜无关 ${rm.irrelevant} 次｜待反馈 ${rm.pending} 次`,
          `结构诊断（不计分）：Schema 规范度 ${s.schema_norm_pct}%｜均置信度 ${(s.avg_confidence * 100).toFixed(1)}%｜字段 ${s.total_fields}（L1 ${s.l1_locked} / L2 ${s.l2_biz} / L3 ${s.l3_exp} / 废弃 ${s.deprecated_or_archived}）｜同义映射 ${s.alias_count} 条`,
          `搜索策略诊断（不计分）：H=${s.search_strategies.shannon_entropy}（共 ${s.search_strategies.total} 次：fts5=${s.search_strategies.fts5} / short=${s.search_strategies.short_like} / l2=${s.search_strategies.l2_sql} / dify=${s.search_strategies.dify}）`,
          `因果边诊断（不计分）：${s.causal_total}（已验证 ${s.causal_validated} / 已证伪 ${s.causal_rejected}，证伪率 ${s.causal_falsification_rate === null ? '—' : (s.causal_falsification_rate * 100).toFixed(1) + '%'}）`,
          `M2 进度：检索 ${m2.search_runs}/${m2.search_target}｜已证伪因果 ${m2.causal_rejected}/${m2.causal_rejected_target}｜Dify 同步 ${m2.dify_verified_synced}/${m2.dify_verified_total} verified`,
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
      emit(res, (r) => `【mem schema migrate】✓ 已无损升级至 Schema v2.1.0（含潜意识提醒/沉淀/边界审计表，备份：${r.backupPath}）`);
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

  if (sub === 'backup') {
    // 记忆库备份（052 12-24）：一致性快照到备份目录，按人保留最近 N 份。源库只读，不写一个字节。
    //   默认备当前目录找到的库（--db 可指别处）；归属读库里的登记（--agent 可覆盖）。
    //   --all：备服务清单 memAgents 里全部人的库（每日定时任务用，01 12-25 批）。
    const { backupMemDb, DEFAULT_BACKUP_DIR, DEFAULT_KEEP } = await import('./backup.mjs');
    if (flags.all) {
      const mgr = await import('../svc/manager.mjs');
      const cfg = mgr.loadServicesConfig(flags.config ? resolve(String(flags.config)) : null);
      const list = (cfg.memAgents || []).filter((a) => a.dbPath);
      if (!list.length) throw new Error('服务清单 memAgents 里没有任何库可备');
      const results = [];
      for (const a of list) {
        try {
          results.push(backupMemDb({ dbPath: a.dbPath, backupDir: flags['out-dir'] ? resolve(String(flags['out-dir'])) : DEFAULT_BACKUP_DIR, agentId: a.id, keep: flags.keep !== undefined ? Number(flags.keep) : DEFAULT_KEEP }));
        } catch (e) { results.push({ ok: false, agentId: a.id, error: String((e && e.message) || e) }); }
      }
      const okAll = results.every((x) => x.ok);
      emit({ ok: okAll, results }, (r) => r.results.map((x) => x.ok ? `✓ ${x.agentId} → ${x.file}（${(x.sizeBytes / 1024).toFixed(0)} KB），保留 ${x.kept} 份` : `✘ ${x.agentId}：${x.error}`).join('\n'));
      if (!okAll) process.exitCode = 1;
      return;
    }
    const res = backupMemDb({
      dbPath: needDb(flags),
      backupDir: flags['out-dir'] ? resolve(String(flags['out-dir'])) : DEFAULT_BACKUP_DIR,
      agentId: flags.agent ? String(flags.agent) : null,
      keep: flags.keep !== undefined ? flags.keep : DEFAULT_KEEP,
    });
    emit(res, (r) =>
      `【mem backup】✓ ${r.agentId} 的记忆库已备份\n` +
      `  备份文件：${r.file}（${(r.sizeBytes / 1024).toFixed(0)} KB，完整性检查通过）\n` +
      `  现保留 ${r.kept} 份${r.removed.length ? `，清掉旧的 ${r.removed.length} 份` : ''}`);
    return;
  }

  if (sub === 'skill-usage') {
    // 技能使用记录·第一版（01 12-24 定口径）：离线扫会话记录，出一张「人 × 技能」的使用汇总表。
    //   只提取技能加载事件的元数据（谁、何时、哪个技能、哪个会话），不读不存不输出任何对话内容。
    //   本版不入库、不挂守护；「fsj 命令调用」那一类事件另由入口埋点补充。
    const { scanSkillUsage, summarize, collectSkillPool } = await import('./skill-usage.mjs');
    const windows = flags.days ? [Math.max(1, Math.trunc(Number(flags.days)) || 7)] : [7, 30];
    const limit = flags.limit ? Math.max(1, Math.trunc(Number(flags.limit))) : 25;
    // 会话记录不在本机的人：如实标「未覆盖」，不让看表的人以为他们零使用
    const UNCOVERED = [{ agent: '046', why: '会话记录在 Mac 上' }, { agent: '097', why: '会话记录在 Mac 上' }];
    const t0 = Date.now();
    const scanned = await scanSkillUsage({});
    const sum = summarize(scanned.events, { windows, agent: flags.agent ? String(flags.agent) : undefined, skill: flags.skill ? String(flags.skill) : undefined });
    const pool = flags.skill || flags.agent ? new Map() : collectSkillPool({});
    const usedRecently = new Set(summarize(scanned.events, { windows: [Math.max(...windows)] }).skills.map((s) => s.skill));
    const usedAny = new Set(scanned.events.map((e) => e.skill));
    const zero = [...pool.entries()].filter(([name]) => !usedRecently.has(name))
      .map(([skill, entry]) => ({ skill, where: entry.where, registered_at: entry.registered_at, covered: entry.covered, never: !usedAny.has(skill) })).sort((a, b) => a.skill.localeCompare(b.skill));
    const res = {
      ok: true, windows, files: scanned.files, bytes: scanned.bytes, unreadable: scanned.unreadable,
      events: scanned.events.length, people: sum.people, daily: sum.daily, uncovered: UNCOVERED, ms: Date.now() - t0,
      pairs_total: sum.pairs.length, pairs: sum.pairs.slice(0, limit), skills_total: sum.skills.length, skills: sum.skills.slice(0, limit),
      pool: { total: pool.size, zero_total: zero.length, zero: zero.slice(0, limit), never_used_total: zero.filter((z) => z.never).length },
    };
    const fmtT = (ms) => { const d = new Date(ms); const p = (n) => String(n).padStart(2, '0'); return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
    const pad = (s, n) => (String(s).length >= n ? String(s) + ' ' : String(s) + ' '.repeat(n - String(s).length));
    const wid = Math.min(34, Math.max(8, ...sum.pairs.slice(0, limit).map((x) => x.skill.length)));
    emit(res, (r) => {
      const head = [`【mem skill-usage】扫了 ${r.files} 个会话文件（${(r.bytes / 1024 / 1024 / 1024).toFixed(2)} GB）｜技能加载 ${r.events} 次｜有记录的 ${r.people.length} 人｜用时 ${(r.ms / 1000).toFixed(1)} 秒`];
      head.push(`  覆盖范围：只含本机上的会话记录；${r.uncovered.map((u) => `${u.agent}（${u.why}）`).join('、')} 未覆盖，别把他们当成零使用。`);
      if (r.unreadable.length) head.push(`  有 ${r.unreadable.length} 个文件读到一半坏了，已跳过。`);
      head.push('');
      head.push(`按人 × 技能（近 ${r.windows.join('／')} 天；共 ${r.pairs_total} 行，列前 ${r.pairs.length} 行）`);
      head.push(`  ${pad('人', 6)}${pad('技能', wid)}${r.windows.map((d) => pad('近' + d + '天', 8)).join('')}${pad('会话', 6)}${pad('总计', 7)}上次使用`);
      if (!r.pairs.length) head.push('  （这个范围里没有记录）');
      for (const x of r.pairs) head.push(`  ${pad(x.agent_id ?? '未归属', 6)}${pad(x.skill, wid)}${r.windows.map((d) => pad(x.win[d], 8)).join('')}${pad(x.sessions ?? '-', 6)}${pad(x.total, 7)}${fmtT(x.last)}`);
      // 按日序列（026 12-25：没有分母看不出趋势）
      if (r.daily && r.daily.length) {
        head.push('');
        head.push(`按日（共 ${r.daily.length} 天有记录）`);
        head.push(`  ${pad('日期', 12)}${pad('加载次数', 10)}${pad('会话数', 8)}`);
        for (const d of r.daily) head.push(`  ${pad(d.date, 12)}${pad(d.loads, 10)}${pad(d.sessions, 8)}`);
      }
      if (r.pool.total) {
        head.push('');
        head.push('口径说明：只算对话里显式调用了 Skill 工具的加载——照着说明文件直接读、或直接跑技能里的脚本，不算。');
        head.push('零使用分三类（026 12-25 调整）：①主人不在覆盖范围（Mac 侧）；②登记不满 30 天（新技能还没到盯盘线）；③真零使用。只有③才提清池申请（东城定的线是满 30 天零使用才提）。');
        const eligible = r.pool.zero.filter((z) => { const age = Date.now() - Date.parse(z.registered_at); return !(Number.isFinite(age) && age < 30 * 86400000); });
        head.push(`零使用：技能池登记 ${r.pool.total} 个｜近 ${Math.max(...r.windows)} 天零加载 ${r.pool.zero_total} 个｜其中不满 30 天 ${r.pool.zero_total - eligible.length} 个（排除）｜真零使用 ${eligible.length} 个`);
        for (const z of eligible) head.push(`  ${z.skill}${z.never ? '（从没加载过）' : ''}  登记 ${z.registered_at || '?'}  登记在：${z.where.map((w) => w.replace(/^D:\/Item\/fsj4\/agents\/108\//, '据点 ').replace(/^D:\/Item\/fsj4\//, '组织库 ').replace(/^C:\/Users\/99739\//, '用户 ')).join('、')}`);
        if (eligible.length < r.pool.zero_total) head.push(`  （${r.pool.zero_total - eligible.length} 个不满 30 天已排除，不算零使用）`);
      }
      // 未归属合计（026 12-25：表头单报一个）
      const unassigned = r.pairs.filter((x) => !x.agent_id || x.agent_id === 'null');
      if (unassigned.length) head.push(`\n未归属合计：${unassigned.length} 行（在 fsj-cli、社区仓等非据点目录下开的会话）`);
      return head.join('\n');
    });
    return;
  }

  if (sub === 'reminder') {
    const action = restPos[0] || 'list';
    const dbPath = needDb(flags);
    const db = openMemDb(dbPath);
    try {
      if (action === 'list') {
        // 「共 N 条」印表里的真实总数（026 12-17：此前印的是列出来的条数，会骗人）；--limit 只管列多少条，默认 30
        const filters = {
          taskId: flags.task || null,
          feedback: flags.feedback || null,
          includeTest: Boolean(flags['include-test']),
        };
        const total = countReminders(db, filters);
        const rows = listReminders(db, { ...filters, limit: flags.limit ? Number(flags.limit) : 30 });
        emit({ count: total, shown: rows.length, items: rows }, (r) =>
          `【mem reminder list】共 ${r.count} 条（从新到旧，只列出最近 ${r.shown} 条；要更多用 --limit N）\n` +
          r.items.map((x) => `- ${x.id} [${x.feedback || '待反馈'}] (${x.delivered_at.slice(0, 16).replace('T', ' ')}) ${x.title} — ${x.summary.slice(0, 60)}`).join('\n')
        );
        return;
      }
      if (action === 'feedback') {
        if (!flags.id || !flags.value) {
          throw new Error('用法：fsj mem reminder feedback --db <path> --id <REM-xxx> --value used|unused|useful|irrelevant|rework_avoided [--note "..."]（用上／没用上，没用上含没反馈的）');
        }
        // 别名（026 12-17）：used=useful（含避开返工走全称）、unused=irrelevant；库里存的全称不变
        const FEEDBACK_ALIASES = { used: 'useful', unused: 'irrelevant' };
        const rawValue = String(flags.value);
        const value = FEEDBACK_ALIASES[rawValue.toLowerCase()] ?? rawValue;
        const res = recordReminderFeedback(db, { id: flags.id, feedback: value, note: flags.note || '' });
        emit(res, (r) => `【mem reminder feedback】✓ ${r.id} 已记录反馈：${r.feedback}${r.feedback_note ? '（' + r.feedback_note + '）' : ''}`);
        return;
      }
      throw new Error(`未知 reminder 动词 "${action}"：支持 list | feedback`);
    } finally {
      db.close();
    }
  }

  if (sub === 'sub') {
    const action = restPos[0] || 'status';
    const svc = flags.svc ? await loadSubService(String(flags.svc), flags.config) : null;
    const svcOpts = (svc?.service?.sub && typeof svc.service.sub === 'object') ? svc.service.sub : {};
    const dbPath = flags.db ? resolve(String(flags.db)) : (svcOpts.dbPath ? resolve(svcOpts.dbPath) : null);
    // 运行目录放心跳、日志、锁、草稿；默认走服务清单里的 runtimeDir，测试或多实例时可用 --runtime-dir 另指
    const runtimeDir = flags['runtime-dir'] ? resolve(String(flags['runtime-dir'])) : (svc?.runtimeDir || undefined);

    if (action === 'status') {
      const statusDb = dbPath || findMemDb(flags.cwd);
      const ledgerThreshold = await lookupReminderThreshold(statusDb, flags.config);
      const res = readSubconsciousStatus({ dbPath: statusDb, agentId: svcOpts.agentId || null, runtimeDir, privatePatternsPath: svcOpts.privatePatternsPath });
      emit(res, (r) => {
        if (!r.ok) return `【mem sub status】✘ ${r.error}`;
        const hb = r.heartbeat || {};
        const beatAge = hb.last_beat ? Math.round((Date.now() - Date.parse(String(hb.last_beat).replace(' ', 'T'))) / 1000) : null;
        const alive = Boolean(hb.running) && beatAge !== null && beatAge < 90;
        const rem = r.reminders;
        return [
          `【mem sub status】${r.agent_id} 本机潜意识后台 ${alive ? `运行中（PID ${hb.pid}，${beatAge} 秒前有心跳）` : '未运行'}`,
          `  工作区（只读文件，不读会话记录）：${r.workspace_root}`,
          `  经验库：${r.insights_active} 条在用经验｜已整理 ${r.digests_done} 份文件｜记忆库 ${r.db_path}`,
          `  提醒战绩：递出 ${rem.delivered} 次｜确认有用 ${rem.useful} 次｜帮避开返工 ${rem.rework_avoided} 次｜待反馈 ${rem.pending} 条`,
          `  提醒门槛：${ledgerThreshold !== undefined ? `${ledgerThreshold}（服务清单里按人配置；0＝不按分数挡）` : '没在服务清单里配，按环境变量，再没有就用默认 10'}`,
          `  草稿区：${r.drafts_dir}`,
          `  隐私词过滤：${r.private_phrases?.state === 'ok' ? `已配 ${r.private_phrases.count} 条` : r.private_phrases?.state === 'broken' ? '文件不是合法 JSON，当前按 0 条处理' : '未配置'}（改了配置文件不用重启，下一批自动生效）`,
          `  日志：${r.log_file}${hb.last_error ? `\n  最近一次异常：${hb.last_error}` : ''}`,
        ].join('\n');
      });
      return;
    }

    if (action === 'ask') {
      // 钩子入口：stdin 收 {session_id, prompt, cwd}，只在"是新活且有相关经验"时输出一段补充上下文，否则零输出
      const hookMode = !flags.prompt;
      const ev = hookMode ? readHookStdin() : { session_id: flags.session || 'manual', prompt: flags.prompt, cwd: flags.cwd || process.cwd() };
      const prompt = String(ev.prompt || '');
      if (!prompt.trim()) {
        if (hookMode) process.exit(0);
        throw new Error('用法：fsj mem sub ask --prompt "要做的事" [--session <会话id>] [--db <path>]（不带 --prompt 时读会话钩子的标准输入）');
      }
      let res;
      try {
        // 手动模拟（--prompt）默认记为测试数据，永远不进实战总分；会话钩子进来的才是实战
        // 门槛：台账里给这个人配了就用（B 案），没配回 undefined 走环境变量与默认值
        const askDb = dbPath || findMemDb(ev.cwd);
        res = askSubconscious({ dbPath: askDb, prompt, sessionId: ev.session_id || 'manual', isTest: !hookMode && flags.test !== false, threshold: await lookupReminderThreshold(askDb, flags.config) });
      } catch (err) {
        if (hookMode) process.exit(0); // 钩子绝不阻塞对话
        throw err;
      }
      if (hookMode) {
        if (res.context) {
          process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: res.context } }) + '\n');
        }
        process.exit(0);
      }
      emit(res, (r) => (r.isNew
        ? `【mem sub ask】是新活 ${r.taskId}｜递出 ${r.rows.length} 条提醒${r.context ? '\n' + r.context : '\n（经验库里暂时没有对得上的经验）'}`
        : `【mem sub ask】不递提醒：${r.reason}`));
      return;
    }

    if (action === 'digest') {
      const res = await runDigestOnce({
        ...svcOpts,
        runtimeDir,
        dbPath: dbPath || findMemDb(flags.cwd),
        path: flags.path ? resolve(String(flags.path)) : null,
        limit: flags.limit,
        force: Boolean(flags.force),
        echoLog: true,
        ollamaBaseUrl: flags['ollama-url'],
        model: flags.model,
      });
      emit(res, (r) =>
        `【mem sub digest】排队 ${r.queued} 份｜${r.ran ? `已跑｜显存已卸=${r.vram_released}` : (r.reason || '没有要整理的文件')}\n` +
        (r.results || []).map((x) => `- ${x.path}：${x.skipped ? `跳过（${x.skipped}）` : `经验 ${x.insights} 条｜建议 ${x.proposals} 条（红灯拦 ${x.blocked} / 进草稿 ${x.draft_only}）｜${x.ms}ms`}`).join('\n'));
      return;
    }

    if (action === 'guard-test') {
      const res = runGuardSelfTest({});
      emit(res, (r) =>
        `【mem sub guard-test】${r.ok ? '✓ 全部通过' : '✘ 有未通过项'}（沙箱 ${r.sandbox_dir}，跑完即删）\n` +
        r.checks.map((c) => `${c.pass ? '✓' : '✘'} ${c.name}｜应 ${c.expect}｜实 ${c.got}`).join('\n'));
      if (!res.ok) process.exitCode = 1;
      return;
    }

    if (action === 'hook') {
      // 在谁的目录下跑就装进谁的据点：往 .claude/settings.local.json 加一条「开新活时递提醒」的会话钩子
      const cwd = flags.cwd ? resolve(String(flags.cwd)) : process.cwd();
      const plan = planHook({
        cwd,
        uninstall: Boolean(flags.uninstall),
        ...(flags['backup-dir'] ? { backupDir: resolve(String(flags['backup-dir'])) } : {}),
      });
      const res = flags['dry-run'] ? { ...plan, wrote: false, dry_run: true } : applyHook(plan);
      const brief = { ...res };
      delete brief.before;
      delete brief.after;
      emit(brief, (r) => {
        const verb = r.action === 'uninstall' ? '卸下钩子' : '装上钩子';
        const state = r.changed
          ? (r.wrote ? `✓ 已${verb}` : `将${verb}（预演，没动文件）`)
          : `已是${r.action === 'uninstall' ? '没装' : '装好'}的状态，没动`;
        const lines = [`【mem sub hook】${state}`, `  配置文件：${r.settings_path}`];
        if (r.changed) lines.push(r.existed ? `  原文件备份到：${r.backup_path}` : '  原本没有这个文件，新建');
        if (r.action === 'install' && (r.changed || r.installed)) {
          lines.push(`  钩子命令：${r.command}`, '  新开一个会话才生效；验证：fsj mem sub status --cwd <据点目录>');
        }
        return lines.join('\n');
      });
      return;
    }

    if (action === 'run') {
      if (!dbPath) throw new Error('常驻后台必须指明记忆库：--svc <服务id>（读服务清单里的 sub.dbPath）或 --db <path>');
      const res = await runDaemon({ ...svcOpts, dbPath, logFile: svc?.service?.logFile, runtimeDir });
      return;
    }

    throw new Error(`未知 sub 动词 "${action}"：支持 status | digest | ask | hook | guard-test | run`);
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
