// 记忆库备份（052 2026-12-24）：把 memory.db 做一份一致性快照放进备份目录，按人保留最近 N 份。
//
// 为什么要有它：现行 memory.db 被各人 workspace/memory/.gitignore 忽略，只在 D 盘这一处；
//   旧的记忆备份定时任务 12-14 起禁用（它备份的是已退役的旧系统），入 git 的快照不含潜意识数据——全队无备份。
// 怎么做：VACUUM INTO——WAL 模式下也是一致快照（像给一本正在写的账本拍全景照，翻到一半的那页也是完整的），
//   源库只读打开，一个字节都不写。备份完做完整性检查，坏了就删掉这份并报错，绝不留一份坏备份充数。
// 保留：同一个人的备份按文件名里的时间戳排，只留最新 keep 份；清理只删「这个人、这个命名格式」的文件。
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const DEFAULT_BACKUP_DIR = 'D:/Item/fsj-run/backup/memory';
export const DEFAULT_KEEP = 7;
const SAFE_ID = /^[a-z0-9_-]{1,32}$/;
/** 三类行数核对的表清单（01 12-24 口径：经验／提醒／过门日志，与原库一致才算数） */
const USAGE_COUNTS = [
  ['subconscious_insights', '经验'],
  ['subconscious_reminders', '提醒'],
  ['subconscious_gate_log', '过门日志'],
];

/** 文件名用的时间戳：YYYYMMDD-HHMM（本地时间） */
export function stampOf(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`;
}

/** 库里登记的主人（mem_config.agent_id）；表或行不存在回 null */
function ownerOf(src) {
  const ro = new DatabaseSync(src, { readOnly: true });
  try {
    try {
      const row = ro.prepare("SELECT value FROM mem_config WHERE key = 'agent_id'").get();
      return row && row.value ? String(row.value) : null;
    } catch {
      return null;
    }
  } finally {
    ro.close();
  }
}

/**
 * 备份一个记忆库。
 * @param {{ dbPath: string, backupDir?: string, agentId?: string|null, keep?: number, now?: Date }} o
 *   agentId 不传就读库里的登记；库里也没有按文件名兜底（去掉扩展名）。
 * @returns {{ ok: true, agentId: string, file: string, sizeBytes: number, kept: number, removed: string[] }}
 */
export function backupMemDb({ dbPath, backupDir = DEFAULT_BACKUP_DIR, agentId = null, keep = DEFAULT_KEEP, now = new Date() } = {}) {
  if (!dbPath) throw new Error('backupMemDb：缺 dbPath');
  const src = resolve(String(dbPath));
  if (!existsSync(src)) throw new Error(`记忆库不存在：${src}`);

  const clean = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32);
  const base = src.replace(/\\/g, '/').split('/').pop().replace(/\.db$/i, '');
  const id = clean(agentId) || clean(ownerOf(src)) || clean(base) || 'agent';
  if (!SAFE_ID.test(id)) throw new Error(`备份归属标识不合法：${id}`);

  const dir = resolve(String(backupDir));
  mkdirSync(dir, { recursive: true });
  const name = `${id}-memory-${stampOf(now)}.db`;
  const file = join(dir, name);
  if (existsSync(file)) unlinkSync(file); // 同一分钟重复跑：覆盖这一份

  const ro = new DatabaseSync(src, { readOnly: true });
  let srcCounts = null;
  try {
    ro.exec(`VACUUM INTO '${file.replace(/\\/g, '/').replace(/'/g, "''")}'`);
    // 三类行数（经验／提醒／过门日志）在备份时点读取——01 口径：与备份库一致才算数
    srcCounts = {};
    for (const [t] of USAGE_COUNTS) {
      try { srcCounts[t] = ro.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c; } catch { srcCounts[t] = null; }
    }
  } finally {
    ro.close();
  }

  // 完整性检查：坏的备份不如没有
  const chk = new DatabaseSync(file, { readOnly: true });
  let integrity = '';
  let bakCounts = {};
  try {
    integrity = String(chk.prepare('PRAGMA integrity_check').get().integrity_check);
    for (const [t] of USAGE_COUNTS) {
      try { bakCounts[t] = chk.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c; } catch { bakCounts[t] = null; }
    }
  } finally {
    chk.close();
  }
  if (integrity !== 'ok') {
    unlinkSync(file);
    throw new Error(`备份完整性检查没过（${integrity}），已删除这份备份：${file}`);
  }
  // 行数核对：备份比源少＝丢行（截断/漏了），删这份备份并报错；备份比源多不可能（VACUUM INTO 是时点快照）
  if (srcCounts && bakCounts) {
    for (const [t, label] of USAGE_COUNTS) {
      if (srcCounts[t] !== null && bakCounts[t] !== null && bakCounts[t] < srcCounts[t]) {
        unlinkSync(file);
        throw new Error(`${label}行数核对异常：源 ${srcCounts[t]}、备份 ${bakCounts[t]}——备份丢行，已删除这份备份：${file}`);
      }
    }
  }

  // 只留最新 keep 份（含刚做的这份）；只动「这个人、这个命名格式」的文件
  const n = Number.isFinite(Number(keep)) && Number(keep) > 0 ? Math.floor(Number(keep)) : DEFAULT_KEEP;
  const pat = new RegExp(`^${id.replace(/[-]/g, '\\-')}-memory-\\d{8}-\\d{4}\\.db$`);
  const mine = readdirSync(dir).filter((f) => pat.test(f)).sort(); // 文件名前缀同、时间戳定长，字典序即时间序
  const removed = [];
  for (const f of mine.slice(0, Math.max(0, mine.length - n))) {
    unlinkSync(join(dir, f));
    removed.push(f);
  }
  return { ok: true, agentId: id, file, sizeBytes: statSync(file).size, kept: Math.min(mine.length, n), removed, row_counts: { source: srcCounts, backup: bakCounts } };
}
