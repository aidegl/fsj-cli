// src/a2a/bridge-store.mjs — A2A 零轮询桥接状态库（Node 22+ 原生 node:sqlite）
// 职责：conv_id -> session_id 映射、msg_id 幂等记录、防乒乓/突发频控（闸门2）、日上限硬闸与租户配额位（闸门3）
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, appendFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function nowIso8() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('Z', '+08:00');
}

export function today8() {
  return nowIso8().slice(0, 10);
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS conv_sessions (
  conv_id TEXT PRIMARY KEY,
  session_id TEXT,
  peer_agent TEXT NOT NULL DEFAULT '',
  tenant_id TEXT NOT NULL DEFAULT 'internal',
  auto_turns INTEGER NOT NULL DEFAULT 0,
  recent_timestamps TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'circuit_broken')),
  broken_reason TEXT NOT NULL DEFAULT '',
  last_msg_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS daily_quota (
  day TEXT NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'internal',
  llm_calls INTEGER NOT NULL DEFAULT 0,
  fast_path_calls INTEGER NOT NULL DEFAULT 0,
  blocked_calls INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  total_cost_usd REAL NOT NULL DEFAULT 0.0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (day, tenant_id)
);

CREATE TABLE IF NOT EXISTS bridge_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  msg_id TEXT NOT NULL,
  task_id TEXT NOT NULL DEFAULT '',
  conv_id TEXT NOT NULL DEFAULT '',
  from_agent TEXT NOT NULL DEFAULT '',
  tenant_id TEXT NOT NULL DEFAULT 'internal',
  route TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0.0,
  summary TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_be_conv ON bridge_events(conv_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_be_msg ON bridge_events(msg_id);
`;

export class BridgeStore {
  constructor(dbPath, {
    maxTurns = 6,
    maxDailyCalls = 30,
    burstWindowMs = 60_000,
    maxBurst = 4,
    tenantDailyLimits = {},
    alertLogPath = null,
    nowMs = () => Date.now(),
  } = {}) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = FULL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA_SQL);

    this.maxTurns = maxTurns;
    this.maxDailyCalls = maxDailyCalls;
    this.burstWindowMs = burstWindowMs;
    this.maxBurst = maxBurst;
    this.tenantDailyLimits = tenantDailyLimits;
    this.alertLogPath = alertLogPath;
    this.nowMs = nowMs;
  }

  close() {
    try { this.db.close(); } catch {}
  }

  _writeAlert(alert) {
    if (!this.alertLogPath) return;
    try {
      mkdirSync(dirname(this.alertLogPath), { recursive: true });
      appendFileSync(this.alertLogPath, JSON.stringify({ ts: nowIso8(), ...alert }) + '\n', 'utf8');
    } catch {}
  }

  _ensureQuotaRow(day, tenantId) {
    const ts = nowIso8();
    this.db.prepare(`
      INSERT OR IGNORE INTO daily_quota
        (day, tenant_id, llm_calls, fast_path_calls, blocked_calls, input_tokens, output_tokens, cache_read_tokens, total_cost_usd, updated_at)
      VALUES (?, ?, 0, 0, 0, 0, 0, 0, 0.0, ?)
    `).run(day, tenantId, ts);
  }

  getDailyLimit(tenantId = 'internal') {
    if (Object.prototype.hasOwnProperty.call(this.tenantDailyLimits, tenantId)) {
      return Number(this.tenantDailyLimits[tenantId]);
    }
    return this.maxDailyCalls;
  }

  getConv(convId) {
    return this.db.prepare('SELECT * FROM conv_sessions WHERE conv_id = ?').get(convId) || null;
  }

  // 闸门 2（防乒乓死循环 + 突发超频）与 闸门 3（自然日硬上限）——原子预检并预占额度
  checkAndReserveLlm({ convId, peerAgent = '', tenantId = 'internal', msgId = '' }) {
    const ts = nowIso8();
    const day = today8();
    const now = this.nowMs();
    const limit = this.getDailyLimit(tenantId);

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this._ensureQuotaRow(day, tenantId);
      let conv = this.db.prepare('SELECT * FROM conv_sessions WHERE conv_id = ?').get(convId);
      if (!conv) {
        this.db.prepare(`
          INSERT INTO conv_sessions
            (conv_id, session_id, peer_agent, tenant_id, auto_turns, recent_timestamps, state, broken_reason, last_msg_id, created_at, updated_at)
          VALUES (?, NULL, ?, ?, 0, '[]', 'active', '', '', ?, ?)
        `).run(convId, peerAgent, tenantId, ts, ts);
        conv = this.db.prepare('SELECT * FROM conv_sessions WHERE conv_id = ?').get(convId);
      }

      // 幂等护栏：同 msg_id 若已成功处理过，直接拒重复唤醒
      const dup = msgId
        ? this.db.prepare("SELECT * FROM bridge_events WHERE msg_id = ? AND route IN ('llm_wake', 'fast_script', 'fast_local')").get(msgId)
        : null;
      if (dup) {
        this.db.exec('COMMIT;');
        return { allowed: false, code: 'DUPLICATE_MSG', reason: `消息 ${msgId} 已处理（幂等跳过）`, session_id: conv.session_id };
      }

      // 闸门 2A：会话已熔断
      if (conv.state === 'circuit_broken') {
        this.db.prepare('UPDATE daily_quota SET blocked_calls = blocked_calls + 1, updated_at = ? WHERE day = ? AND tenant_id = ?')
          .run(ts, day, tenantId);
        this.db.exec('COMMIT;');
        return {
          allowed: false,
          code: 'CIRCUIT_BROKEN_PINGPONG',
          reason: `[CIRCUIT_BROKEN:PINGPONG] 会话 ${convId} 已处于熔断状态（${conv.broken_reason}），需人工执行 fsj a2a circuit-reset --conv ${convId} 恢复`,
          session_id: conv.session_id,
        };
      }

      // 闸门 2B：同会话自动往返超过 maxTurns 硬上限
      if (conv.auto_turns >= this.maxTurns) {
        const reason = `同会话自动往返已达硬上限 ${conv.auto_turns}/${this.maxTurns} 轮（防乒乓死循环）`;
        this.db.prepare("UPDATE conv_sessions SET state = 'circuit_broken', broken_reason = ?, updated_at = ? WHERE conv_id = ?")
          .run(reason, ts, convId);
        this.db.prepare('UPDATE daily_quota SET blocked_calls = blocked_calls + 1, updated_at = ? WHERE day = ? AND tenant_id = ?')
          .run(ts, day, tenantId);
        this.db.exec('COMMIT;');
        this._writeAlert({ level: 'CRITICAL', gate: 'GATE2_PINGPONG', conv_id: convId, peer_agent: peerAgent, tenant_id: tenantId, reason });
        return {
          allowed: false,
          code: 'CIRCUIT_BROKEN_PINGPONG',
          reason: `[CIRCUIT_BROKEN:PINGPONG] ${reason}，已强制截断并写告警，待人工介入`,
          session_id: conv.session_id,
        };
      }

      // 闸门 2C：短时间窗口突发连发熔断
      const recent = JSON.parse(conv.recent_timestamps || '[]').filter((t) => now - t <= this.burstWindowMs);
      if (recent.length >= this.maxBurst) {
        const reason = `${Math.round(this.burstWindowMs / 1000)}s 内连续触发 ${recent.length} 次（上限 ${this.maxBurst} 次），疑似高频循环`;
        this.db.prepare("UPDATE conv_sessions SET state = 'circuit_broken', broken_reason = ?, recent_timestamps = ?, updated_at = ? WHERE conv_id = ?")
          .run(reason, JSON.stringify(recent), ts, convId);
        this.db.prepare('UPDATE daily_quota SET blocked_calls = blocked_calls + 1, updated_at = ? WHERE day = ? AND tenant_id = ?')
          .run(ts, day, tenantId);
        this.db.exec('COMMIT;');
        this._writeAlert({ level: 'CRITICAL', gate: 'GATE2_BURST', conv_id: convId, peer_agent: peerAgent, tenant_id: tenantId, reason });
        return {
          allowed: false,
          code: 'CIRCUIT_BROKEN_RATE',
          reason: `[CIRCUIT_BROKEN:RATE] ${reason}，已强制熔断并告警，待人工介入`,
          session_id: conv.session_id,
        };
      }

      // 闸门 3：自然日 LLM 唤醒次数硬闸（按租户/来源隔离）
      const q = this.db.prepare('SELECT llm_calls FROM daily_quota WHERE day = ? AND tenant_id = ?').get(day, tenantId);
      if ((q?.llm_calls || 0) >= limit) {
        const reason = `租户 ${tenantId} 今日（${day}）LLM 唤醒已达硬上限 ${q.llm_calls}/${limit} 次`;
        this.db.prepare('UPDATE daily_quota SET blocked_calls = blocked_calls + 1, updated_at = ? WHERE day = ? AND tenant_id = ?')
          .run(ts, day, tenantId);
        this.db.exec('COMMIT;');
        this._writeAlert({ level: 'WARN', gate: 'GATE3_DAILY_QUOTA', conv_id: convId, peer_agent: peerAgent, tenant_id: tenantId, reason });
        return {
          allowed: false,
          code: 'CIRCUIT_BROKEN_DAILY',
          reason: `[CIRCUIT_BROKEN:DAILY_QUOTA] ${reason}，已熔断 LLM 唤醒（0-token 轻量指令仍可用）`,
          session_id: conv.session_id,
        };
      }

      // 预占本次额度（单事务防并发竞态突破硬闸）
      recent.push(now);
      const nextTurn = conv.auto_turns + 1;
      this.db.prepare(`
        UPDATE conv_sessions
        SET auto_turns = ?, recent_timestamps = ?, last_msg_id = ?, peer_agent = ?, updated_at = ?
        WHERE conv_id = ?
      `).run(nextTurn, JSON.stringify(recent), msgId, peerAgent || conv.peer_agent, ts, convId);
      this.db.prepare('UPDATE daily_quota SET llm_calls = llm_calls + 1, updated_at = ? WHERE day = ? AND tenant_id = ?')
        .run(ts, day, tenantId);
      this.db.exec('COMMIT;');

      return {
        allowed: true,
        conv_id: convId,
        session_id: conv.session_id || null,
        turn: nextTurn,
        daily_used: (q?.llm_calls || 0) + 1,
        daily_limit: limit,
      };
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  }

  recordLlmCompletion({ convId, sessionId, tenantId = 'internal', usage = {}, costUsd = 0 }) {
    const ts = nowIso8();
    const day = today8();
    this._ensureQuotaRow(day, tenantId);
    if (sessionId) {
      this.db.prepare('UPDATE conv_sessions SET session_id = ?, updated_at = ? WHERE conv_id = ?')
        .run(sessionId, ts, convId);
    }
    this.db.prepare(`
      UPDATE daily_quota
      SET input_tokens = input_tokens + ?,
          output_tokens = output_tokens + ?,
          cache_read_tokens = cache_read_tokens + ?,
          total_cost_usd = total_cost_usd + ?,
          updated_at = ?
      WHERE day = ? AND tenant_id = ?
    `).run(
      Number(usage.input_tokens || 0),
      Number(usage.output_tokens || 0),
      Number(usage.cache_read_input_tokens || usage.cache_read_tokens || 0),
      Number(costUsd || 0),
      ts,
      day,
      tenantId
    );
  }

  recordFastPath({ tenantId = 'internal' } = {}) {
    const ts = nowIso8();
    const day = today8();
    this._ensureQuotaRow(day, tenantId);
    this.db.prepare('UPDATE daily_quota SET fast_path_calls = fast_path_calls + 1, updated_at = ? WHERE day = ? AND tenant_id = ?')
      .run(ts, day, tenantId);
  }

  logEvent({ msgId, taskId = '', convId = '', fromAgent = '', tenantId = 'internal', route, sessionId = '', durationMs = 0, usage = {}, costUsd = 0, summary = '' }) {
    this.db.prepare(`
      INSERT INTO bridge_events
        (ts, msg_id, task_id, conv_id, from_agent, tenant_id, route, session_id, duration_ms, input_tokens, output_tokens, cache_read_tokens, cost_usd, summary)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      nowIso8(),
      String(msgId || ''),
      String(taskId || ''),
      String(convId || ''),
      String(fromAgent || ''),
      String(tenantId || 'internal'),
      String(route || 'unknown'),
      String(sessionId || ''),
      Math.round(durationMs || 0),
      Number(usage.input_tokens || 0),
      Number(usage.output_tokens || 0),
      Number(usage.cache_read_input_tokens || usage.cache_read_tokens || 0),
      Number(costUsd || 0),
      String(summary || '').slice(0, 240)
    );
  }

  resetCircuit({ convId = null, all = false } = {}) {
    const ts = nowIso8();
    if (all) {
      const r = this.db.prepare("UPDATE conv_sessions SET state = 'active', auto_turns = 0, recent_timestamps = '[]', broken_reason = '', updated_at = ?").run(ts);
      return { reset_count: r.changes, scope: 'all' };
    }
    if (!convId) throw new Error('请提供 --conv <conv_id> 或 --all');
    const r = this.db.prepare("UPDATE conv_sessions SET state = 'active', auto_turns = 0, recent_timestamps = '[]', broken_reason = '', updated_at = ? WHERE conv_id = ?").run(ts, convId);
    return { reset_count: r.changes, scope: convId };
  }

  getStatusSnapshot() {
    const day = today8();
    const quotas = this.db.prepare('SELECT * FROM daily_quota WHERE day = ? ORDER BY tenant_id').all(day);
    const convs = this.db.prepare('SELECT conv_id, session_id, peer_agent, tenant_id, auto_turns, state, broken_reason, updated_at FROM conv_sessions ORDER BY updated_at DESC LIMIT 20').all();
    const recentEvents = this.db.prepare('SELECT ts, msg_id, conv_id, from_agent, route, duration_ms, input_tokens, output_tokens, cost_usd, summary FROM bridge_events ORDER BY id DESC LIMIT 15').all();
    return {
      day,
      limits: {
        maxTurns: this.maxTurns,
        maxDailyCalls: this.maxDailyCalls,
        burstWindowMs: this.burstWindowMs,
        maxBurst: this.maxBurst,
      },
      today_quotas: quotas,
      broken_conversations: convs.filter((c) => c.state === 'circuit_broken'),
      conversations: convs,
      recent_events: recentEvents,
    };
  }
}
