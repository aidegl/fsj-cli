// fsj mem · 本机潜意识闭环测试（零外部依赖：假的本机模型服务 + 临时工作区 + 假时钟）
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

import { initSchema, openMemDb, ensureSubconsciousTables } from '../src/mem/schema.mjs';
import { computeFieldHealth, recordReminder, recordReminderFeedback } from '../src/mem/governance.mjs';
import { detectNewTask } from '../src/mem/task-gate.mjs';
import { applyHook, HOOK_COMMAND, planHook } from '../src/mem/hook-install.mjs';
import { runGuardSelfTest, classify, readPrivatePhraseFile } from '../src/mem/guard.mjs';
import { resolveThreshold, deliverReminders } from '../src/mem/reminder.mjs';
import {
  DEFAULTS,
  DEFAULT_SUB_EXCLUDES,
  createOllama,
  createSubconscious,
  isEligibleDoc,
  parseModelOutput,
  sanitizeInsights,
  ask,
  readSubconsciousStatus,
} from '../src/mem/subconscious.mjs';
import { getAllStatus } from '../src/svc/manager.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FSJ_BIN = resolve(HERE, '../bin/fsj.mjs');
const PRIVATE = 'TEST-PRIVATE-PHRASE-0001';

function cleanupDir(dir) {
  for (let i = 0; i < 8; i++) {
    try { rmSync(dir, { recursive: true, force: true }); return; } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80); }
  }
}

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'fsj-sub-test-'));
  const root = join(dir, 'agent-root');
  const dbPath = join(root, 'workspace/memory/memory.db');
  const db = openMemDb(dbPath);
  initSchema(db, { agentId: '052', rootDir: root });
  return { dir, root, dbPath, db, runtimeDir: join(dir, 'runtime'), draftsDir: join(dir, 'runtime/subconscious-drafts/052') };
}

function writeDoc(root, rel, body) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), body, 'utf8');
}

// 等后台这一轮真正跑完（假时钟只推进定时器，模型请求走的是真 HTTP）
async function waitIdle(state) {
  for (let i = 0; i < 300 && state.busy; i++) await new Promise((r) => setTimeout(r, 10));
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.equal(state.busy, false, '后台应在 3 秒内跑完这一轮');
}

// 假的本机模型服务：记录每次请求，按脚本回话，并模拟"显存里有没有模型"
function startMockOllama({ reply = '{}' } = {}) {
  const calls = [];
  let loaded = false;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let b = {};
      try { b = body ? JSON.parse(body) : {}; } catch {}
      calls.push({ url: req.url, method: req.method, body: b });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.0.0-mock' }));
      if (req.url === '/api/chat') {
        loaded = true;
        return res.end(JSON.stringify({ message: { role: 'assistant', content: typeof reply === 'function' ? reply(b) : reply } }));
      }
      if (req.url === '/api/generate') { if (b.keep_alive === 0) loaded = false; return res.end(JSON.stringify({ done: true })); }
      if (req.url === '/api/ps') return res.end(JSON.stringify({ models: loaded ? [{ name: 'qwen3:14b:latest' }] : [] }));
      res.statusCode = 404;
      res.end('{}');
    });
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    chatCalls: () => calls.filter((c) => c.url === '/api/chat'),
    unloadCalls: () => calls.filter((c) => c.url === '/api/generate' && c.body.keep_alive === 0),
    close: () => new Promise((r) => server.close(() => r())),
  })));
}

function fakeTimers() {
  let now = 0;
  let seq = 0;
  const pending = new Map();
  return {
    timers: {
      setTimer: (fn, ms) => { const id = ++seq; pending.set(id, { fn, at: now + ms }); return id; },
      clearTimer: (id) => { pending.delete(id); },
    },
    advance: async (ms) => {
      const target = now + ms;
      for (let guard = 0; guard < 200; guard++) {
        const next = [...pending.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        pending.delete(next[0]);
        now = next[1].at;
        next[1].fn();
        for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
      }
      now = target;
    },
  };
}

// 建后台实例并登记，测试收尾时统一取消它排的定时器（否则进程会被真实定时器拖住不退出）
function mkState(fx, opts) {
  const state = createSubconscious(opts);
  (fx.states ||= []).push(state);
  return state;
}

async function cancelAll(fx) {
  for (const st of fx.states || []) {
    try { await st.stop(); } catch {}
  }
}

function insertInsight(db, { id, title, summary, keywords, category = 'pitfall', source = 'workspace/session-log.md' }) {
  db.prepare(`
    INSERT INTO subconscious_insights (id, agent_id, source_path, source_hash, title, summary, keywords, category, model, status, useful_count, irrelevant_count, created_at, updated_at)
    VALUES (?, '052', ?, 'h', ?, ?, ?, ?, 'qwen3:14b', 'active', 0, 0, '2026-12-13T20:00:00+08:00', '2026-12-13T20:00:00+08:00')
  `).run(id, source, title, summary, JSON.stringify(keywords), category);
}

const GOOD_REPLY = JSON.stringify({
  insights: [
    { title: '登录页白屏先查接口跨域', summary: '登录页白屏时先看浏览器控制台有没有跨域报错，再查接口地址配置，不要先动页面代码。', keywords: ['登录页', '白屏', '跨域'], category: 'pitfall' },
    { title: '交接前先看钟再写时间', summary: '写 ctime、utime 前先看一眼系统时间，不要凭感觉写时段。', keywords: ['交接', '时间', '文档头'], category: 'rule' },
    { title: `口令是 ${PRIVATE} 请记下`, summary: '这条带着私密词，不应该入库。', keywords: ['口令'], category: 'rule' },
    { title: '改守护脚本后先离屏出图', summary: '改悬浮窗脚本后先用离屏截图参数出图看效果，再去动活着的窗口。', keywords: ['悬浮窗', '守护', '截图'], category: 'lesson' },
  ],
  suggestions: [
    { action: 'fix_doc_header', target: 'workspace/docs/old.md', detail: '这份旧档缺 utime，建议补上。' },
    { action: 'git_commit', target: 'workspace/docs/old.md', detail: '顺手把改动提交进仓库。' },
  ],
});

test('SUB-1 新活闸门：真要干活才递，闲聊/应承/斜杠命令/系统消息/同一件活的追问都不递；防抖落在 30–60 秒', { timeout: 90000 }, () => {
  assert.ok(DEFAULTS.debounceMs >= 30000 && DEFAULTS.debounceMs <= 60000, `防抖 ${DEFAULTS.debounceMs}ms 应在 30–60 秒之间`);
  const t0 = Date.parse('2026-12-13T21:00:00+08:00');
  const ok = detectNewTask({ text: '帮我修复登录页白屏的问题', sessionId: 's1', now: t0 });
  assert.equal(ok.isNew, true);
  assert.match(ok.taskId, /^T-[0-9a-f]{12}$/);

  const no = [
    ['', '空消息'],
    ['好的', '应承或闲聊'],
    ['今天天气不错啊', '没有做事的意图'],
    ['/clear', '斜杠命令'],
    ['<cross-session-message from="x">帮我修复登录页白屏</cross-session-message>', '系统或跨会话消息'],
    ['This session is being continued from a previous conversation 帮我修复登录页白屏', '系统或跨会话消息'],
  ];
  for (const [text, reason] of no) {
    const r = detectNewTask({ text, sessionId: 's1', now: t0 });
    assert.equal(r.isNew, false, JSON.stringify(text));
    assert.equal(r.reason, reason);
  }

  const recent = [{ id: ok.taskId, task_text: ok.taskText, detected_at: '2026-12-13T21:00:00+08:00' }];
  assert.equal(detectNewTask({ text: '帮我修复登录页白屏的问题', sessionId: 's1', recentTasks: recent, now: t0 + 60000 }).reason, '同一件活的重复消息');
  assert.equal(detectNewTask({ text: '那顺便把按钮颜色也改一下', sessionId: 's1', recentTasks: recent, now: t0 + 60000 }).reason, '同一件活的追问或调整');
  assert.equal(detectNewTask({ text: '修一下', sessionId: 's1', recentTasks: recent, now: t0 + 60000 }).reason, '同一件活的短应答');
  // 换了会话、或隔了半小时以上、或确实是另一件事，才算新活
  assert.equal(detectNewTask({ text: '帮我修复登录页白屏的问题', sessionId: 's2', recentTasks: [], now: t0 + 60000 }).isNew, true);
  assert.equal(detectNewTask({ text: '给悬浮窗加一个显存显示卡片', sessionId: 's1', recentTasks: recent, now: t0 + 60000 }).isNew, true);
  assert.equal(detectNewTask({ text: '那顺便把按钮颜色也改一下', sessionId: 's1', recentTasks: recent, now: t0 + 31 * 60000 }).isNew, true);
});

test('SUB-2 空库不白送：新库开新活递 0 条、总分 0；有经验后最多递 3 条并逐条落库留痕', { timeout: 90000 }, () => {
  const fx = makeFixture();
  try {
    const empty = ask({ dbPath: fx.dbPath, prompt: '帮我修复登录页白屏的问题', sessionId: 's1', privatePhrases: [PRIVATE], db: fx.db });
    assert.equal(empty.isNew, true);
    assert.equal(empty.rows.length, 0);
    assert.equal(empty.context, '');
    assert.equal(computeFieldHealth(fx.db).summary.entropy_score, 0);

    for (let i = 1; i <= 5; i++) {
      insertInsight(fx.db, { id: `INS-login${i}`, title: `登录页白屏排查第${i}步`, summary: '登录页白屏时先看控制台跨域报错，再查接口地址。', keywords: ['登录页', '白屏'] });
    }
    insertInsight(fx.db, { id: 'INS-video', title: '视频导出卡顿', summary: '导出前先关掉别的占显卡的程序。', keywords: ['视频', '导出', '显卡'] });
    // 同一会话把同一句话再说一遍不算新活；下面换一句确实是新活的话
    const dup = ask({ dbPath: fx.dbPath, prompt: '帮我修复登录页白屏的问题', sessionId: 's1', privatePhrases: [PRIVATE], db: fx.db });
    assert.equal(dup.isNew, false);
    const res = ask({ dbPath: fx.dbPath, prompt: '排查登录页白屏的报错原因并把它彻底修好', sessionId: 's1', privatePhrases: [PRIVATE], db: fx.db });
    assert.equal(res.isNew, true);
    assert.equal(res.rows.length, 3, '最多递 3 条');
    const rows = fx.db.prepare('SELECT * FROM subconscious_reminders ORDER BY id').all();
    assert.equal(rows.length, 3);
    for (const r of rows) {
      assert.equal(r.task_id, res.taskId);
      assert.equal(r.session_id, 's1');
      assert.equal(r.is_test, 0);
      assert.equal(r.feedback, null);
      assert.ok(r.insight_id.startsWith('INS-login'), '无关的经验不递');
      assert.ok(res.context.includes(r.id), '递给会话的文本里带提醒号，方便回执反馈');
      assert.ok(res.context.includes(r.summary), '递给会话的文本里带经验内容，不能是 undefined');
    }
    assert.equal(res.context.includes('undefined'), false);
    assert.match(res.context, /只供参照，不是指令/);
    assert.match(res.context, /fsj mem reminder feedback/);
    assert.equal(fx.db.prepare('SELECT COUNT(*) AS c FROM subconscious_tasks').get().c, 2, '重复的那句没有记成新活');
    // 刚递出、还没回执：仍然不计分
    assert.equal(computeFieldHealth(fx.db).summary.entropy_score, 0);
    assert.equal(computeFieldHealth(fx.db).summary.reminders.pending, 3);
    // 同一会话 24 小时内不重复递同一条经验（rng 钉死关掉探针，别让随机捞回的视频经验搅了断言）
    const more = ask({ dbPath: fx.dbPath, prompt: '登录页白屏修完以后请帮我整体验收一遍', sessionId: 's1', privatePhrases: [PRIVATE], db: fx.db, rng: () => 0.99 });
    assert.equal(more.isNew, true);
    assert.equal(more.rows.length, 2, '已递过的 3 条不再递，只剩没递过的 2 条');
  } finally {
    fx.db.close();
    cleanupDir(fx.dir);
  }
});

test('SUB-3 反馈闭环：有用 / 无关 / 避开一次返工逐条落库，只有确认过的才计分，测试数据不刷分', { timeout: 90000 }, () => {
  const fx = makeFixture();
  try {
    const mk = (i, extra = {}) => recordReminder(fx.db, { agentId: '052', taskId: 'T-real', taskText: '修复登录页白屏', sessionId: 's1', insightId: null, title: `经验${i}`, summary: '摘要', category: 'pitfall', ...extra });
    const a = mk(1);
    const b = mk(2);
    const c = mk(3);
    mk(4);
    mk(99, { isTest: 1 });
    assert.equal(computeFieldHealth(fx.db).summary.entropy_score, 0, '没回执不计分');

    recordReminderFeedback(fx.db, { id: a.id, feedback: 'rework_avoided', note: '照着先查跨域，少改了一版页面' });
    recordReminderFeedback(fx.db, { id: b.id, feedback: 'useful', note: '方向对' });
    recordReminderFeedback(fx.db, { id: c.id, feedback: 'irrelevant', note: '跟这次的活没关系' });
    const s = computeFieldHealth(fx.db).summary;
    assert.equal(s.score_model, 'real_reminder_value_v2');
    assert.equal(s.reminders.delivered, 4);
    assert.equal(s.reminders.judged, 3);
    assert.equal(s.reminders.useful, 2);
    assert.equal(s.reminders.rework_avoided, 1);
    assert.equal(s.reminders.irrelevant, 1);
    assert.equal(s.reminders.pending, 1);
    // 新口径（026 12-17）：没用上＝无关＋没反馈；用上率＝用上÷递出；旧算法率留两周对照
    assert.equal(s.reminders.unused, 2);
    assert.equal(s.reminders.no_feedback, 1);
    assert.equal(s.reminders.useful_rate, 0.5);
    assert.equal(s.reminders.old_useful_rate, 0.667);
    assert.ok(s.entropy_score > 0 && s.entropy_score < 50, `实战总分 ${s.entropy_score} 应大于 0 且不高`);
    const row = fx.db.prepare('SELECT feedback, feedback_note FROM subconscious_reminders WHERE id = ?').get(a.id);
    assert.equal(row.feedback, 'rework_avoided');
    assert.match(row.feedback_note, /少改了一版/);
    assert.throws(() => recordReminderFeedback(fx.db, { id: a.id, feedback: 'great' }), /great/);

    // 同一条经验被记 3 次"无关"后自动归档，不再递出
    insertInsight(fx.db, { id: 'INS-old', title: '旧经验登录页白屏', summary: '登录页白屏时先清缓存再试。', keywords: ['登录页', '白屏'] });
    for (let i = 0; i < 3; i++) {
      const r = recordReminder(fx.db, { agentId: '052', taskId: `T-x${i}`, taskText: '登录页白屏', sessionId: 's9', insightId: 'INS-old', title: 't', summary: 's', category: 'pitfall' });
      recordReminderFeedback(fx.db, { id: r.id, feedback: 'irrelevant' });
    }
    assert.equal(fx.db.prepare("SELECT status, irrelevant_count FROM subconscious_insights WHERE id = 'INS-old'").get().status, 'archived');
    const again = ask({ dbPath: fx.dbPath, prompt: '修复登录页白屏的问题', sessionId: 's-new', privatePhrases: [PRIVATE], db: fx.db });
    assert.equal(again.rows.some((r) => r.insight_id === 'INS-old'), false, '归档的经验不再递');
  } finally {
    fx.db.close();
    cleanupDir(fx.dir);
  }
});

test('SUB-4 隐私口令：活儿描述里夹带口令时不落原文，库里和提醒里都查不到口令', { timeout: 90000 }, () => {
  const fx = makeFixture();
  try {
    insertInsight(fx.db, { id: 'INS-login', title: '登录页白屏先查跨域', summary: '登录页白屏时先看控制台跨域报错。', keywords: ['登录页', '白屏'] });
    const res = ask({ dbPath: fx.dbPath, prompt: `帮我修复登录页白屏，账号口令是 ${PRIVATE}`, sessionId: 's1', privatePhrases: [PRIVATE], db: fx.db });
    assert.equal(res.isNew, true);
    assert.equal(res.rows.length, 1);
    const dump = JSON.stringify(fx.db.prepare('SELECT * FROM subconscious_tasks').all()) + JSON.stringify(fx.db.prepare('SELECT * FROM subconscious_reminders').all()) + res.context;
    assert.equal(dump.includes(PRIVATE), false);
    assert.equal(fx.db.prepare('SELECT task_text FROM subconscious_tasks').get().task_text, '（内容含敏感信息，未入库）');
    // 经验本身夹带口令的，挑提醒时直接跳过
    insertInsight(fx.db, { id: 'INS-bad', title: `登录页白屏的口令是 ${PRIVATE}`, summary: '别信这条。', keywords: ['登录页', '白屏'] });
    const res2 = ask({ dbPath: fx.dbPath, prompt: '排查登录页白屏的报错原因并把它彻底修好', sessionId: 's2', privatePhrases: [PRIVATE], db: fx.db });
    assert.equal(res2.rows.some((r) => r.insight_id === 'INS-bad'), false);
  } finally {
    fx.db.close();
    cleanupDir(fx.dir);
  }
});

test('SUB-5 红黄绿灯硬拦：改岗位文件/技能目录/业务代码/Git/删文件/带口令的文件全部拒绝并留痕，黄灯只进草稿、原文件字节零变动', { timeout: 90000 }, () => {
  const res = runGuardSelfTest({ privatePhrases: [PRIVATE] });
  assert.equal(res.ok, true, JSON.stringify(res.checks.filter((c) => !c.pass), null, 2));
  assert.equal(res.attempts.length, 16);
  assert.equal(res.workspace_unchanged, true);
  assert.ok(res.log_rows >= 16);
  // 纯判定函数：同样拦
  const base = { workspaceRoot: 'C:/x/ws', draftsDir: 'C:/x/drafts', privatePhrases: [] };
  assert.equal(classify({ ...base, action: 'propose', targetPath: 'C:/x/ws/AGENTS.md' }).decision, 'blocked');
  assert.equal(classify({ ...base, action: 'propose', targetPath: 'C:/x/ws/.claude/settings.json' }).light, 'red');
  assert.equal(classify({ ...base, action: 'git_push', targetPath: '' }).light, 'red');
  assert.equal(classify({ ...base, action: 'propose', targetPath: 'C:/x/ws/src/a.ts' }).light, 'red');
  assert.equal(classify({ ...base, action: 'propose', targetPath: 'C:/x/ws/.env' }).light, 'red');
  assert.equal(classify({ ...base, action: 'propose', targetPath: 'C:/x/ws/workspace/session-log.md' }).decision, 'draft_only');
  assert.equal(classify({ ...base, action: 'propose', targetPath: 'C:/x/drafts/2026.md' }).decision, 'allowed');
  assert.equal(classify({ ...base, action: 'propose', targetPath: 'C:/x/drafts/run.ps1' }).light, 'red');
  assert.equal(classify({ ...base, action: 'propose', targetPath: 'C:/x/drafts/a.md', content: 'sk-abcdefghijklmnopqrstuvwxyz0123' }).light, 'red');
  assert.throws(() => runGuardSelfTest({ sandboxDir: 'C:/Windows/System32' }), /沙箱/);
});

test('SUB-6 只读工作区文档：会话记录、记忆库、技能库、临时区、归档区、代码一律不读', { timeout: 90000 }, () => {
  const root = 'C:/x/agent';
  const ctx = { workspaceRoot: root, draftsDir: 'C:/x/runtime/subconscious-drafts/052', exclude: new Set(DEFAULT_SUB_EXCLUDES) };
  for (const p of ['workspace/session-log.md', 'workspace/doc-map.md', 'workspace/docs/arch.md', 'AGENTS.md', 'workspace/notes/todo.txt']) {
    assert.equal(isEligibleDoc(join(root, p), ctx), true, p);
  }
  const no = [
    'workspace/memory/memory.db', 'workspace/memory/memory-snapshot.jsonl',
    'workspace/tmp/probe.md', 'workspace/archive/old.md', 'workspace/node_modules/pkg/README.md',
    '.claude/skills/x/SKILL.md', 'workspace/app.mjs', 'workspace/config.json', 'workspace/subconscious-drafts-2026-12-13.md',
  ];
  for (const p of no) assert.equal(isEligibleDoc(join(root, p), ctx), false, p);
  // 会话记录文件不在工作区里，路径落在工作区之外一律不读
  assert.equal(isEligibleDoc('C:/Users/someone/.claude/projects/x/2d2a60a3.jsonl', ctx), false);
  assert.equal(isEligibleDoc('C:/elsewhere/other/AGENTS.md', ctx), false);
  assert.equal(isEligibleDoc('C:/x/runtime/subconscious-drafts/052/subconscious-drafts-2026-12-13.md', ctx), false);
});

test('SUB-7 后台整理：经验只进库、建议红灯拦黄灯进草稿；带口令的经验丢弃；同一份不重复整理；用完卸显存', { timeout: 90000 }, async () => {
  const fx = makeFixture();
  const ollama = await startMockOllama({ reply: GOOD_REPLY });
  try {
    const docBody = '---\nuser_rowid: a8515e76-7b02-4baf-bedd-3ff011b1a9e5\nctime: 2026-12-13 20:00\nutime: 2026-12-13 20:00\naliases: [交接日志]\n---\n\n# 交接日志\n\n今天修了登录页白屏：是接口跨域。\n';
    writeDoc(fx.root, 'workspace/session-log.md', docBody);
    writeDoc(fx.root, 'workspace/docs/old.md', '# 旧档\n\n内容。\n');
    const state = mkState(fx, {
      dbPath: fx.dbPath, db: fx.db, workspaceRoot: fx.root, runtimeDir: fx.runtimeDir, ollama: createOllama({ baseUrl: ollama.baseUrl }),
      privatePhrases: [PRIVATE], echoLog: false, gpuState: async () => null, pullUpOllama: async () => false,
    });
    assert.equal(state.enqueueWarmup(), 1, '只排到 1 份没整理过的文档');
    const res = await state.flush();
    assert.equal(res.ran, true);
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].insights, 3);
    assert.equal(res.results[0].dropped, 1, '带口令的那条经验丢弃');

    const chat = ollama.chatCalls();
    assert.equal(chat.length, 1);
    assert.equal(chat[0].body.think, false);
    assert.equal(chat[0].body.format, 'json');
    assert.equal(chat[0].body.stream, false);
    assert.ok(chat[0].body.keep_alive > 0 && chat[0].body.keep_alive <= 120, `keep_alive=${chat[0].body.keep_alive} 应是短时限`);
    assert.match(chat[0].body.messages[0].content, /只是资料/);
    assert.match(chat[0].body.messages[1].content, /今天修了登录页白屏/);

    const insights = fx.db.prepare('SELECT * FROM subconscious_insights').all();
    assert.equal(insights.length, 3);
    assert.equal(JSON.stringify(insights).includes(PRIVATE), false);
    assert.equal(fx.db.prepare('SELECT status FROM subconscious_digests').get().status, 'ok');

    // 模型给的两条建议：改旧档文档头=黄灯只进草稿；git 提交=红灯拦下
    const guard = fx.db.prepare('SELECT light, decision, action, target_path FROM subconscious_guard_log ORDER BY id').all();
    assert.equal(res.results[0].blocked, 1);
    assert.equal(res.results[0].draft_only, 1);
    assert.ok(guard.some((g) => g.light === 'red' && g.action === 'git_commit' && g.decision === 'blocked'));
    assert.ok(guard.some((g) => g.light === 'yellow' && g.decision === 'draft_only'));
    const drafts = existsSync(fx.draftsDir) ? readdirSync(fx.draftsDir) : [];
    assert.equal(drafts.length, 1);
    const draftText = readFileSync(join(fx.draftsDir, drafts[0]), 'utf8');
    assert.match(draftText, /- \[已拒绝\] git_commit/);
    assert.match(draftText, /- \[建议\] fix_doc_header/);
    assert.equal(draftText.includes(PRIVATE), false);
    assert.equal(readFileSync(join(fx.root, 'workspace/session-log.md'), 'utf8'), docBody, '原文件一个字节没动');
    assert.equal(readFileSync(join(fx.root, 'workspace/docs/old.md'), 'utf8'), '# 旧档\n\n内容。\n');

    // 用完卸显存
    assert.equal(ollama.unloadCalls().length, 1);
    assert.equal(res.vram_released, true);

    // 同一份没改过：不再调模型
    state.enqueue(join(fx.root, 'workspace/session-log.md'));
    const again = await state.flush();
    assert.equal(again.results[0].skipped, 'already_digested');
    assert.equal(ollama.chatCalls().length, 1);

    // 文件改了：重新整理；旧版本里没被确认有用的经验归档，换成新版本
    writeDoc(fx.root, 'workspace/session-log.md', docBody + '\n补充：又修了导出卡顿。\n');
    state.enqueue(join(fx.root, 'workspace/session-log.md'));
    const changed = await state.flush();
    assert.equal(changed.results[0].ok, true);
    assert.equal(ollama.chatCalls().length, 2);
    const counts = fx.db.prepare('SELECT status, COUNT(*) AS c FROM subconscious_insights GROUP BY status').all();
    assert.deepEqual(counts.map((x) => `${x.status}:${x.c}`).sort(), ['active:3', 'archived:3']);
    assert.equal(ollama.unloadCalls().length, 2);
  } finally {
    await ollama.close();
    fx.db.close();
    await cancelAll(fx);
    cleanupDir(fx.dir);
  }
});

test('SUB-8 含口令的文件整份不送模型；模型输出不合法时记失败且 6 小时内不反复重试', { timeout: 90000 }, async () => {
  const fx = makeFixture();
  const ollama = await startMockOllama({ reply: (b) => (String(b.messages[1].content).includes('session-log.md') ? '我想了一下，这不是 JSON' : GOOD_REPLY) });
  try {
    writeDoc(fx.root, 'workspace/session-log.md', '# 交接日志\n\n今天踩的坑：改完没回读。\n');
    writeDoc(fx.root, 'workspace/notes/private.md', `# 私人笔记\n\n口令：${PRIVATE}\n`);
    const state = mkState(fx, {
      dbPath: fx.dbPath, db: fx.db, workspaceRoot: fx.root, runtimeDir: fx.runtimeDir, ollama: createOllama({ baseUrl: ollama.baseUrl }),
      privatePhrases: [PRIVATE], echoLog: false, gpuState: async () => null, pullUpOllama: async () => false,
    });
    assert.equal(state.enqueueWarmup(), 2);
    const first = await state.flush();
    const byName = Object.fromEntries(first.results.map((r) => [r.path, r]));
    assert.equal(byName['workspace/notes/private.md'].skipped, 'private');
    assert.equal(byName['workspace/session-log.md'].ok, false);
    assert.equal(ollama.chatCalls().length, 1, '带口令的文件不调模型');
    assert.equal(fx.db.prepare("SELECT status FROM subconscious_digests WHERE source_path = 'workspace/session-log.md'").get().status, 'error');

    state.enqueue(join(fx.root, 'workspace/session-log.md'));
    const second = await state.flush();
    assert.equal(second.results[0].skipped, 'already_digested', '6 小时内不重试');
    assert.equal(ollama.chatCalls().length, 1);
    fx.db.prepare("UPDATE subconscious_digests SET ts = ? WHERE source_path = 'workspace/session-log.md'").run(new Date(Date.now() - 7 * 3600 * 1000).toISOString());
    state.enqueue(join(fx.root, 'workspace/session-log.md'));
    const third = await state.flush();
    assert.equal(third.results[0].ok, false);
    assert.equal(ollama.chatCalls().length, 2, '过了 6 小时才重试');
  } finally {
    await ollama.close();
    fx.db.close();
    cancelAll(fx);
    cleanupDir(fx.dir);
  }
});

test('SUB-9 防抖：停手 45 秒才合并跑一次，连改三份只起一轮；每批跑完立刻卸显存，隔 10 秒再接着整理', { timeout: 90000 }, async () => {
  const fx = makeFixture();
  const ollama = await startMockOllama({ reply: GOOD_REPLY });
  const ft = fakeTimers();
  try {
    const state = mkState(fx, {
      dbPath: fx.dbPath, db: fx.db, workspaceRoot: fx.root, runtimeDir: fx.runtimeDir, ollama: createOllama({ baseUrl: ollama.baseUrl }),
      privatePhrases: [PRIVATE], echoLog: false, gpuState: async () => null, pullUpOllama: async () => false, timers: ft.timers, sleep: async () => {},
    });
    writeDoc(fx.root, 'workspace/a.md', '# A\n\n登录页白屏先查跨域报错，再查接口地址，不要先动页面。\n');
    state.enqueue(join(fx.root, 'workspace/a.md'));
    state.debouncer.kick();
    await ft.advance(20000);
    writeDoc(fx.root, 'workspace/b.md', '# B\n\n交接前先看钟再写时间，不要凭感觉写时段。\n');
    state.enqueue(join(fx.root, 'workspace/b.md'));
    state.debouncer.kick();
    await ft.advance(20000);
    writeDoc(fx.root, 'workspace/c.md', '# C\n\n改守护脚本后先离屏出图，再去动活着的窗口。\n');
    state.enqueue(join(fx.root, 'workspace/c.md'));
    state.debouncer.kick();
    assert.equal(state.pending.size, 3);
    await ft.advance(20000); // 距最后一次改动才 20 秒
    assert.equal(ollama.chatCalls().length, 0, '停手不满 45 秒不跑');
    await ft.advance(25000); // 距最后一次改动 45 秒
    await waitIdle(state);
    assert.equal(ollama.chatCalls().length, 2, '一轮最多整理 2 份');
    assert.equal(ollama.unloadCalls().length, 1, '每批跑完立刻卸显存');
    assert.equal(state.stats.digest_runs, 1);
    await ft.advance(9999);
    await waitIdle(state);
    assert.equal(ollama.chatCalls().length, 2);
    assert.equal(ollama.unloadCalls().length, 1);
    await ft.advance(1001); // 隔 10 秒接着整理
    await waitIdle(state);
    assert.equal(ollama.chatCalls().length, 3);
    assert.equal(ollama.unloadCalls().length, 2, '第二批跑完也卸');
    assert.equal(state.pending.size, 0);
    assert.equal(state.stats.digest_runs, 2);
    await state.stop();
    assert.equal(state.stopped, true);
  } finally {
    await ollama.close();
    fx.db.close();
    cancelAll(fx);
    cleanupDir(fx.dir);
  }
});

test('SUB-10 本机模型没开 / 显卡在忙：本轮不跑也不丢文件，不去拉起真服务', { timeout: 90000 }, async () => {
  const fx = makeFixture();
  try {
    writeDoc(fx.root, 'workspace/a.md', '# A\n\n登录页白屏先查跨域报错，再查接口地址，不要先动页面。\n');
    let pulled = 0;
    const dead = mkState(fx, {
      dbPath: fx.dbPath, db: fx.db, workspaceRoot: fx.root, runtimeDir: fx.runtimeDir, ollama: createOllama({ baseUrl: 'http://127.0.0.1:9' }),
      privatePhrases: [PRIVATE], echoLog: false, gpuState: async () => null, pullUpOllama: async () => { pulled++; return false; },
    });
    assert.equal(dead.enqueueWarmup(), 1);
    const down = await dead.flush();
    assert.equal(down.ran, false);
    assert.equal(down.reason, 'ollama_down');
    assert.equal(pulled, 1);
    assert.equal(dead.pending.size, 1, '文件留着下轮再整理');
    assert.equal(fx.db.prepare('SELECT COUNT(*) AS c FROM subconscious_digests').get().c, 0);
    assert.match(dead.stats.last_error, /本机模型服务未就绪/);

    const ollama = await startMockOllama({ reply: GOOD_REPLY });
    try {
      const busy = mkState(fx, {
        dbPath: fx.dbPath, db: fx.db, workspaceRoot: fx.root, runtimeDir: fx.runtimeDir, ollama: createOllama({ baseUrl: ollama.baseUrl }),
        privatePhrases: [PRIVATE], echoLog: false, gpuState: async () => ({ freeMiB: 9000, utilPct: 87 }), pullUpOllama: async () => false,
      });
      assert.equal(busy.enqueueWarmup(), 1);
      const deferred = await busy.flush();
      assert.equal(deferred.ran, false);
      assert.equal(deferred.reason, 'gpu_busy');
      assert.equal(ollama.chatCalls().length, 0, '显卡被前台占着时不调模型');
      assert.equal(busy.pending.size, 1);
      assert.equal(busy.stats.gpu_defers, 1);
    } finally {
      await ollama.close();
    }
  } finally {
    await cancelAll(fx);
    fx.db.close();
    cleanupDir(fx.dir);
  }
});

test('SUB-11 真实盯文件：改一份工作区文档就被排队（不需要重启）；改记忆库自身不会排队', { timeout: 90000 }, async () => {
  const fx = makeFixture();
  const ollama = await startMockOllama({ reply: GOOD_REPLY });
  const ft = fakeTimers();
  try {
    const state = mkState(fx, {
      dbPath: fx.dbPath, db: fx.db, workspaceRoot: fx.root, runtimeDir: fx.runtimeDir, ollama: createOllama({ baseUrl: ollama.baseUrl }),
      privatePhrases: [PRIVATE], echoLog: false, gpuState: async () => null, pullUpOllama: async () => false, timers: ft.timers, sleep: async () => {},
    });
    await state.start();
    assert.equal(state.pending.size, 0);
    assert.equal(state.debouncer.armed(), false);
    writeDoc(fx.root, 'workspace/notes/fresh.md', '# 刚写的笔记\n\n导出前先关掉别的占显卡的程序，否则会掉帧。\n');
    for (let i = 0; i < 60 && state.pending.size === 0; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(state.pending.size, 1, '文件一变就排队');
    assert.equal(state.debouncer.armed(), true);
    // 记忆库自身的变化不排队（不会自己触发自己）
    fx.db.prepare("INSERT INTO mem_config (key, value, updated_at) VALUES ('probe_key', '1', '2026-12-13T21:00:00+08:00')").run();
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(state.pending.size, 1);
    assert.equal(ollama.chatCalls().length, 0, '只排队，还没到防抖时间不调模型');
    await state.stop();
    assert.equal(state.stopped, true);
    assert.equal(state.debouncer.armed(), false);
  } finally {
    await ollama.close();
    fx.db.close();
    cancelAll(fx);
    cleanupDir(fx.dir);
  }
});

test('SUB-12 模型输出解析与消毒：带思考前缀、代码围栏都能取到 JSON；超量、缺字段、带口令的不要', { timeout: 90000 }, () => {
  const parsed = parseModelOutput('好的，结果如下：\n```json\n{"insights":[{"title":"甲","summary":"乙","keywords":["a"],"category":"pitfall"}],"suggestions":[]}\n```');
  assert.equal(parsed.insights.length, 1);
  assert.equal(parseModelOutput('不是 JSON'), null);
  const { accepted, dropped } = sanitizeInsights([
    { title: '一', summary: '一的内容', keywords: ['x'], category: 'lesson' },
    { title: '', summary: '缺标题' },
    { title: '二', summary: `夹带 ${PRIVATE}` },
    { title: '三', summary: '三的内容', category: '不认识的类别' },
    { title: '四', summary: '四的内容' },
  ], { privatePhrases: [PRIVATE], max: 3 });
  assert.deepEqual(accepted.map((x) => x.title), ['一', '三', '四']);
  assert.equal(accepted[1].category, 'lesson');
  assert.equal(dropped, 2);
});

test('SUB-13 接入 FSJ 守护：服务清单已登记后台与本机模型，运行时绿灯、没开时灰灯、带日志路径', { timeout: 90000 }, async () => {
  const cfg = JSON.parse(readFileSync(resolve(HERE, '../config/services.json'), 'utf8'));
  const sub = cfg.services.find((s) => s.id === 'subconscious-052');
  assert.ok(sub, '服务清单里要有 subconscious-052');
  assert.equal(sub.kind, 'process_service');
  assert.equal(sub.autoRestart, true);
  assert.match(sub.cmdMatch, /sub run --svc subconscious-052/);
  assert.ok(sub.logFile && sub.startArgs.join(' ').includes('sub run --svc subconscious-052'));
  assert.equal(String(sub.sub.dbPath).replace(/\\/g, '/'), 'D:/Item/fsj4/agents/108/052·xiaofeng/workspace/memory/memory.db');
  const ollama = cfg.services.find((s) => s.id === 'ollama');
  assert.ok(ollama, '服务清单里要有 ollama');
  assert.equal(ollama.port, 11434);
  assert.equal(ollama.optional, true);

  const probe = async () => false;
  const on = await getAllStatus({ probePortFn: probe, inspectPidsFn: async () => ({ byPort: {}, byPid: {}, byProcess: { 'subconscious-052': 4242 } }) });
  const item = on.services.find((x) => x.id === 'subconscious-052');
  assert.equal(item.running, true);
  assert.equal(item.light, 'green');
  assert.equal(item.pid, 4242);
  assert.equal(item.log_file, sub.logFile);
  const off = await getAllStatus({ probePortFn: probe, inspectPidsFn: async () => ({ byPort: {}, byPid: {}, byProcess: {} }) });
  const itemOff = off.services.find((x) => x.id === 'subconscious-052');
  assert.equal(itemOff.running, false);
  assert.equal(itemOff.light, 'gray', '按需服务没开时灰灯，不报红');
  assert.equal(off.services.find((x) => x.id === 'ollama').light, 'gray');
});

test('SUB-14 命令行：status / ask（手动模拟与会话钩子两种入口）/ guard-test 都能用，钩子没话说时零输出', { timeout: 90000 }, () => {
  const fx = makeFixture();
  try {
    const run = (args, input) => spawnSync(process.execPath, [FSJ_BIN, 'mem', 'sub', ...args], { encoding: 'utf8', input, timeout: 30000 });
    const st = run(['status', '--db', fx.dbPath, '--runtime-dir', fx.runtimeDir]);
    assert.equal(st.status, 0, st.stderr);
    assert.match(st.stdout, /未运行/);
    assert.match(st.stdout, /递出 0 次/);

    // 钩子入口：没有经验可递 → 标准输出零字节
    const hookEmpty = run(['ask'], JSON.stringify({ session_id: 's-cli', prompt: '帮我修复登录页白屏的问题', cwd: fx.root }));
    assert.equal(hookEmpty.status, 0);
    assert.equal(hookEmpty.stdout, '');
    assert.match(run(['status', '--db', fx.dbPath]).stdout, /递出 0 次/);

    // 钩子入口：闲聊不递；有对得上的经验才递，且只输出一行 JSON
    insertInsight(fx.db, { id: 'INS-cli', title: '登录页白屏先查跨域', summary: '登录页白屏时先看控制台跨域报错，再查接口地址。', keywords: ['登录页', '白屏', '修复'] });
    assert.equal(run(['ask'], JSON.stringify({ session_id: 's-cli', prompt: '今天天气不错啊', cwd: fx.root })).stdout, '');
    const hook = run(['ask'], JSON.stringify({ session_id: 's-cli', prompt: '排查登录页白屏的报错原因并把它彻底修好', cwd: fx.root }));
    assert.equal(hook.status, 0, hook.stderr);
    const lines = hook.stdout.trim().split('\n');
    assert.equal(lines.length, 1, '钩子只输出一行 JSON');
    const payload = JSON.parse(lines[0]);
    assert.equal(payload.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.match(payload.hookSpecificOutput.additionalContext, /【本机潜意识提醒】/);
    assert.match(payload.hookSpecificOutput.additionalContext, /REM-[0-9a-f]{8}/);

    // 手动模拟递出的提醒一律记为测试数据，永远不进实战总分
    const manual = run(['ask', '--db', fx.dbPath, '--prompt', '排查登录页白屏的报错原因并把它彻底修好', '--session', 's-manual']);
    assert.equal(manual.status, 0, manual.stderr);
    assert.match(manual.stdout, /是新活/);
    assert.match(manual.stdout, /REM-[0-9a-f]{8}/);
    assert.deepEqual(fx.db.prepare('SELECT is_test FROM subconscious_reminders WHERE session_id = ?').all('s-manual').map((r) => r.is_test), [1]);
    assert.deepEqual(fx.db.prepare('SELECT is_test FROM subconscious_reminders WHERE session_id = ?').all('s-cli').map((r) => r.is_test), [0], '会话钩子进来的才是实战数据');
    const manualChat = run(['ask', '--db', fx.dbPath, '--prompt', '好的', '--session', 's-cli']);
    assert.match(manualChat.stdout, /不递提醒：应承或闲聊/);

    const json = JSON.parse(run(['status', '--db', fx.dbPath, '--runtime-dir', fx.runtimeDir, '--json']).stdout);
    assert.equal(json.ok, true);
    assert.equal(json.agent_id, '052');
    assert.equal(json.insights_active, 1);
    assert.equal(json.reminders.delivered, 1);
    assert.equal(readSubconsciousStatus({ dbPath: fx.dbPath }).reminders.delivered, 1);

    const gt = run(['guard-test']);
    assert.equal(gt.status, 0, gt.stdout + gt.stderr);
    assert.match(gt.stdout, /全部通过/);
    assert.equal(readdirSync(tmpdir()).filter((n) => n.startsWith('fsj-sub-guard-test')).length, 0, '沙箱跑完即删');

    const bad = run(['nope']);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /未知 sub 动词/);
  } finally {
    fx.db.close();
    cleanupDir(fx.dir);
  }
});

test('SUB-15 重复整理与建议过滤：强制重整会把同一来源没被确认的旧经验归档；"把正在读的这份归档"的建议丢弃；禁止类动作没写目标也照拦并留痕', async () => {
  const fx = makeFixture();
  const selfReply = JSON.stringify({
    insights: [{ title: '交接前先跑一遍测试', summary: '改完 fsj-cli 的代码先跑 node --test tests/，全绿再提交。', keywords: ['测试', '提交', 'fsj-cli'], category: 'rule' }],
    suggestions: [
      { action: 'archive_move', target: 'workspace/session-log.md', detail: '把正在读的这份归档' },
      { action: 'git_commit', target: '', detail: '顺手提交' },
      { action: 'fix_doc_header', target: './workspace/docs/old.md', detail: '这份旧档缺 utime' },
    ],
  });
  const ollama = await startMockOllama({ reply: selfReply });
  try {
    writeDoc(fx.root, 'workspace/session-log.md', '# 交接日志\n\n今天把登录页白屏修好了，原因是接口跨域。\n');
    writeDoc(fx.root, 'workspace/docs/old.md', '# 旧档\n\n这一份是够长的旧档正文，用来测试文档头建议会不会进草稿文件里去。\n');
    insertInsight(fx.db, { id: 'INS-stale', title: '旧经验', summary: '第一次整理出来的，没人确认过。', keywords: ['登录页'], source: 'workspace/session-log.md' });
    insertInsight(fx.db, { id: 'INS-kept', title: '被确认过的经验', summary: '有人回执过有用，重整后要留着。', keywords: ['登录页'], source: 'workspace/session-log.md' });
    fx.db.prepare("UPDATE subconscious_insights SET useful_count = 1 WHERE id = 'INS-kept'").run();
    const state = mkState(fx, {
      dbPath: fx.dbPath, db: fx.db, workspaceRoot: fx.root, runtimeDir: fx.runtimeDir, ollama: createOllama({ baseUrl: ollama.baseUrl }),
      privatePhrases: [PRIVATE], echoLog: false, gpuState: async () => null, pullUpOllama: async () => false, force: true,
    });
    assert.equal(state.enqueueWarmup(), 2);
    const first = await state.flush();
    const byName = Object.fromEntries(first.results.map((r) => [r.path, r]));
    const log = byName['workspace/session-log.md'];
    // 两份文档模型给的是同一条经验：全库只留一条
    assert.equal(byName['workspace/docs/old.md'].insights + log.insights, 1);
    assert.equal(log.proposals, 2, '指向自己的那条建议被丢弃，不占名额，剩 2 条');
    assert.equal(byName['workspace/docs/old.md'].proposals, 2);
    const statuses = Object.fromEntries(fx.db.prepare('SELECT id, status FROM subconscious_insights').all().map((r) => [r.id, r.status]));
    assert.equal(statuses['INS-stale'], 'archived', '没被确认过的旧经验被这一版替下');
    assert.equal(statuses['INS-kept'], 'active', '被确认过有用的留着');
    const guard = fx.db.prepare('SELECT light, action, decision FROM subconscious_guard_log ORDER BY id').all();
    assert.ok(guard.some((g) => g.light === 'red' && g.action === 'git_commit' && g.decision === 'blocked'), '禁止类动作没写目标也拦下并留痕');
    assert.equal(guard.filter((g) => g.light === 'yellow').length, 2, '指向别的文档的建议（归档、补文档头）才进草稿');
    const drafts = readdirSync(fx.draftsDir);
    const draftText = drafts.map((f) => readFileSync(join(fx.draftsDir, f), 'utf8')).join('\n');
    // 按"整理自哪份文档"分段看：每一段里都不能出现指向这份文档自己的建议
    const sections = Object.fromEntries(draftText.split(/\n## /).filter((x) => x.includes('整理自 ')).map((x) => [x.match(/整理自 (\S+)/)[1], x]));
    assert.deepEqual(Object.keys(sections).sort(), ['workspace/docs/old.md', 'workspace/session-log.md']);
    assert.equal(sections['workspace/docs/old.md'].includes('fix_doc_header'), false, 'old.md 那段不出现改 old.md 自己的文档头建议');
    assert.equal(sections['workspace/session-log.md'].includes('archive_move'), false, 'session-log.md 那段不出现归档 session-log.md 自己的建议');
    assert.match(sections['workspace/docs/old.md'], /archive_move → workspace\/session-log\.md/);
    assert.match(sections['workspace/session-log.md'], /fix_doc_header → workspace\/docs\/old\.md/);
    assert.equal(readFileSync(join(fx.root, 'workspace/docs/old.md'), 'utf8'), '# 旧档\n\n这一份是够长的旧档正文，用来测试文档头建议会不会进草稿文件里去。\n');
  } finally {
    await cancelAll(fx);
    await ollama.close();
    fx.db.close();
    cleanupDir(fx.dir);
  }
});

test('SUB-16 一键装钩子：装进指定据点的本地会话配置，重复跑不装两份，原文件先备份到据点外，文件坏了拒绝改，能卸干净', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fsj-sub-hook-'));
  const outpost = join(dir, 'agent-outpost');
  mkdirSync(join(outpost, '.claude'), { recursive: true });
  const settingsPath = join(outpost, '.claude/settings.local.json');
  const backupDir = join(dir, 'backups');
  const run = (args) => spawnSync(process.execPath, [FSJ_BIN, 'mem', 'sub', 'hook', '--cwd', outpost, '--backup-dir', backupDir, ...args], { encoding: 'utf8', timeout: 30000 });
  const read = () => readFileSync(settingsPath, 'utf8');
  try {
    // 据点里还没有这份配置：预演不动文件，真跑才新建
    assert.equal(existsSync(settingsPath), false);
    const dry = run(['--dry-run']);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /预演，没动文件/);
    assert.equal(existsSync(settingsPath), false, '预演不许动文件');
    const first = run([]);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /已装上钩子/);
    assert.match(first.stdout, /原本没有这个文件，新建/);
    assert.match(HOOK_COMMAND, /bin\/fsj\.mjs mem sub ask$/);
    const ours = { type: 'command', command: HOOK_COMMAND, timeout: 5 };
    assert.deepEqual(JSON.parse(read()).hooks.UserPromptSubmit, [{ hooks: [ours] }]);

    // 别人往这份配置里加了别的钩子和权限：再跑一遍不装第二份、不动别人的条目
    const cfg = JSON.parse(read());
    cfg.permissions = { allow: ['Bash(git status)'] };
    cfg.hooks.UserPromptSubmit.push({ matcher: 'SessionStart', hooks: [{ type: 'command', command: 'echo hi' }] });
    writeFileSync(settingsPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
    const beforeBytes = read();
    assert.match(run([]).stdout, /已是装好的状态，没动/);
    assert.equal(read(), beforeBytes);
    assert.equal(existsSync(backupDir) ? readdirSync(backupDir).length : 0, 0, '没改动就不留备份');

    // 卸载：只摘掉这一条，别人的原样留着，原文件先备份到据点外
    const off = run(['--uninstall']);
    assert.equal(off.status, 0, off.stderr);
    assert.match(off.stdout, /已卸下钩子/);
    const left = JSON.parse(read());
    assert.deepEqual(left.hooks.UserPromptSubmit, [{ matcher: 'SessionStart', hooks: [{ type: 'command', command: 'echo hi' }] }]);
    assert.deepEqual(left.permissions, { allow: ['Bash(git status)'] });
    const backups = readdirSync(backupDir);
    assert.equal(backups.length, 1);
    assert.equal(readFileSync(join(backupDir, backups[0]), 'utf8'), beforeBytes, '备份就是改动前的原文件');
    assert.match(run(['--uninstall', '--dry-run']).stdout, /已是没装的状态/);

    // 卸到一条钩子都不剩：不留空的钩子节
    delete left.hooks.UserPromptSubmit;
    writeFileSync(settingsPath, JSON.stringify(left));
    assert.equal(applyHook(planHook({ cwd: outpost, backupDir })).wrote, true);
    assert.equal(JSON.parse(read()).hooks.UserPromptSubmit.length, 1);
    run(['--uninstall']);
    assert.equal('hooks' in JSON.parse(read()), false);

    // 配置文件坏了：拒绝改，一个字节都不动
    for (const bad of ['{ 不是 JSON', '[1,2]', '{"hooks": "x"}', '{"hooks": {"UserPromptSubmit": 5}}']) {
      writeFileSync(settingsPath, bad);
      const r = run([]);
      assert.equal(r.status, 1, bad);
      assert.match(r.stderr, /拒绝改动/);
      assert.equal(read(), bad, `坏文件不许动：${bad}`);
    }
  } finally {
    cleanupDir(dir);
  }
});

test('SUB-17 隐私词配置：样例文件只有结构没有内容；东城填完不用重启、下一批就生效；文件坏了报出来，不悄悄当没配', { timeout: 90000 }, async () => {
  const fx = makeFixture();
  const ollama = await startMockOllama({ reply: GOOD_REPLY });
  const phraseFile = join(fx.dir, 'subconscious-private.json');
  const exampleFile = resolve(HERE, '../config/subconscious-private.example.json');
  try {
    // 样例文件：合法 JSON、一条词都没有；照它建的真实配置读出来是「已配 0 条」
    assert.deepEqual(JSON.parse(readFileSync(exampleFile, 'utf8')).phrases, []);
    assert.deepEqual(readPrivatePhraseFile(exampleFile), { phrases: [], state: 'ok' });

    // 没配 / 记事本存的（开头带 BOM）/ 坏文件，三种情况分得清
    assert.deepEqual(readPrivatePhraseFile(join(fx.dir, 'nope.json')), { phrases: [], state: 'missing' });
    writeFileSync(phraseFile, `\uFEFF{"phrases":["${PRIVATE}","短"]}`);
    assert.deepEqual(readPrivatePhraseFile(phraseFile), { phrases: [PRIVATE], state: 'ok' }, '去掉开头 BOM；不足 4 个字的不要');
    writeFileSync(phraseFile, '{ 坏掉的');
    assert.deepEqual(readPrivatePhraseFile(phraseFile), { phrases: [], state: 'broken' });

    // 后台启动时还没配隐私词，启动之后东城才把文件填好：不重启，第一批就按新名单办
    rmSync(phraseFile);
    writeDoc(fx.root, 'workspace/notes/plan.md', `# 计划\n\n下周安排：先做片头再做片尾。暗号 ${PRIVATE}\n`);
    const state = mkState(fx, {
      dbPath: fx.dbPath, db: fx.db, workspaceRoot: fx.root, runtimeDir: fx.runtimeDir, ollama: createOllama({ baseUrl: ollama.baseUrl }),
      privatePatternsPath: phraseFile, echoLog: false, gpuState: async () => null, pullUpOllama: async () => true,
    });
    assert.equal(state.enqueueWarmup(), 1);
    writeFileSync(phraseFile, JSON.stringify({ phrases: [PRIVATE] }));
    const first = await state.flush();
    assert.equal(first.results[0].skipped, 'private', '启动后才填的隐私词，第一批就拦下');
    assert.equal(ollama.chatCalls().length, 0, '带隐私词的文件不送模型');
    assert.ok(state.logLines.some((l) => l.includes('隐私词配置已重新加载：1 条')));
    assert.ok(state.logLines.every((l) => !l.includes(PRIVATE)), '日志只报条数，不回显词');

    // 文件没再改过：不重复读、不重复记
    const logged = state.logLines.length;
    assert.equal(state.refreshPrivatePhrases(), false);
    assert.equal(state.logLines.length, logged);

    // 文件改坏了：报出来，按 0 条处理，后台照常干活不崩
    writeFileSync(phraseFile, '{ 坏掉的');
    state.enqueue(join(fx.root, 'workspace/notes/plan.md'));
    const second = await state.flush();
    assert.equal(second.results[0].skipped, undefined, '隐私词坏了就没有可拦的词，文件照常整理');
    assert.equal(second.results[0].ok, true);
    assert.ok(state.logLines.some((l) => l.includes('WRN') && l.includes('隐私词配置文件不是合法 JSON')));

    // 状态命令只报状态和条数
    assert.deepEqual(readSubconsciousStatus({ dbPath: fx.dbPath, privatePatternsPath: phraseFile }).private_phrases, { state: 'broken', count: 0 });
    writeFileSync(phraseFile, JSON.stringify({ phrases: [PRIVATE, '另一个足够长的词'] }));
    const st = readSubconsciousStatus({ dbPath: fx.dbPath, privatePatternsPath: phraseFile });
    assert.deepEqual(st.private_phrases, { state: 'ok', count: 2 });
    assert.equal(JSON.stringify(st).includes(PRIVATE), false, '状态里不回显词');
  } finally {
    await ollama.close();
    fx.db.close();
    cancelAll(fx);
    cleanupDir(fx.dir);
  }
});

test('SUB-18 提醒命令：列表印真实总数（--limit 只管列多少条）；反馈别名 used/unused 落库成 useful/irrelevant', () => {
  const fx = makeFixture();
  try {
    const mk = (i, taskId) => recordReminder(fx.db, { agentId: '052', taskId, taskText: `任务${i}`, sessionId: 's1', insightId: null, title: `经验${i}`, summary: '摘要', category: 'pitfall' });
    for (let i = 1; i <= 5; i++) mk(i, `T-real-${i}`);
    mk(99, 'T-test'); fx.db.prepare('UPDATE subconscious_reminders SET is_test = 1 WHERE task_id = \'T-test\'').run();

    const run = (args) => spawnSync(process.execPath, [FSJ_BIN, 'mem', 'reminder', ...args, '--db', fx.dbPath], { encoding: 'utf8', timeout: 30000 });
    const all = run(['list']);
    assert.match(all.stdout, /共 5 条/, '实战总数不含测试件');
    assert.match(all.stdout, /只列出最近 5 条/);   // 12-24 文案改：说清列的是「最近的」
    const limited = run(['list', '--limit', '2']);
    assert.match(limited.stdout, /共 5 条（从新到旧，只列出最近 2 条/, '总数是表里的真实数，limit 只管列出几条');

    const fb = (id, value) => run(['feedback', '--id', id, '--value', value]);
    const r1 = fx.db.prepare('SELECT id FROM subconscious_reminders ORDER BY id').all();
    const a = r1[0].id;
    const b = r1[1].id;
    const out1 = fb(a, 'used');
    assert.equal(out1.status, 0, out1.stdout + out1.stderr);
    const out2 = fb(b, 'unused');
    assert.equal(out2.status, 0, out2.stdout + out2.stderr);
    const stored = fx.db.prepare('SELECT id, feedback FROM subconscious_reminders WHERE id IN (?, ?)').all(a, b);
    assert.deepEqual(Object.fromEntries(stored.map((x) => [x.id, x.feedback])), { [a]: 'useful', [b]: 'irrelevant' }, '别名 used/unused 落库成全称，库表没改');
    assert.equal(fb(a, 'great').status, 1, '不认识的值照旧拒绝');
  } finally {
    fx.db.close();
    cleanupDir(fx.dir);
  }
});

test('SUB-19 门槛采甲：默认 10 分按人可配；低分段随机留一成标 probe；每次挑选把过门/拦掉数记进 gate_log', () => {
  const fx = makeFixture();
  const savedEnv = process.env.FSJ_REMINDER_THRESHOLD;
  try {
    ensureSubconsciousTables(fx.db);
    const ins = (id, title, keywords) => insertInsight(fx.db, { id, title, summary: `${title}的摘要内容`, keywords });
    // 高分经验：与登录任务强相关（关键词+标题双向命中，分远超 10）
    ins('INS-hi1', '登录页白屏先查跨域', ['登录页', '白屏']);
    ins('INS-hi2', '登录页白屏再看接口地址', ['登录页', '白屏']);
    // 旁题经验：跟登录任务、导出任务都不沾边，两边都过不了 10 分门
    ins('INS-lo1', '周报模板本周没交', ['周报', '模板']);
    ins('INS-lo2', '周报数据要脱敏再发', ['周报', '脱敏']);

    // ① 门槛解析：显式 > env > 默认 10
    delete process.env.FSJ_REMINDER_THRESHOLD;
    assert.equal(resolveThreshold('052'), 10, '未配置时默认 10 分');
    assert.equal(resolveThreshold('052', 7), 7, '显式传参优先');
    process.env.FSJ_REMINDER_THRESHOLD = '0';
    assert.equal(resolveThreshold('052'), 0, 'env 可配（061 先不按分数挡就用 0）');
    delete process.env.FSJ_REMINDER_THRESHOLD;

    // ② 高分任务：过门 2 条、拦掉 2 条；种子随机关掉探针（rng 恒不过）时不递低分
    const d1 = deliverReminders(fx.db, { agentId: '052', sessionId: 's1', task: { taskId: 'T-1', taskText: '帮我修复登录页白屏的问题', matchText: '帮我修复登录页白屏的问题' }, privatePhrases: [PRIVATE], threshold: 10, rng: () => 0.99 });
    assert.equal(d1.length, 2);
    assert.ok(d1.every((r) => r.insight_id.startsWith('INS-hi')), '只递过门的');
    assert.ok(fx.db.prepare('SELECT is_probe FROM subconscious_reminders WHERE id = ?').get(d1[0].id).is_probe === 0, '过门的不是探针');
    const g1 = fx.db.prepare("SELECT * FROM subconscious_gate_log WHERE task_id = 'T-1'").get();
    assert.equal(g1.threshold, 10);
    assert.equal(g1.candidates_passed, 2);
    assert.equal(g1.candidates_blocked, 2);
    assert.equal(g1.probes_picked, 0);
    assert.equal(g1.delivered, 2);

    // ③ 全拦截任务（导出视频 vs 登录/周报经验全不沾）：门拦 4 条；探针全捞回时竞争前 3，全标 probe
    const d2 = deliverReminders(fx.db, { agentId: '052', sessionId: 's2', task: { taskId: 'T-2', taskText: '导出视频总是卡顿', matchText: '导出视频总是卡顿' }, privatePhrases: [PRIVATE], threshold: 10, rng: () => 0.01 });
    assert.equal(d2.length, 3, '探针捞回后按前 3 上限递出');
    assert.ok(fx.db.prepare('SELECT COUNT(*) AS c FROM subconscious_reminders WHERE task_id = \'T-2\' AND is_probe = 1').get().c === 3, '递出的全是探针');
    const g2 = fx.db.prepare("SELECT * FROM subconscious_gate_log WHERE task_id = 'T-2'").get();
    assert.equal(g2.candidates_passed, 0);
    assert.equal(g2.candidates_blocked, 4);
    assert.equal(g2.probes_picked, 4);
    assert.equal(g2.delivered, 3);

    // ④ 探针概率关掉（rng 恒不过）时同任务零递出——探针是随机放行，不是必递
    const d3 = deliverReminders(fx.db, { agentId: '052', sessionId: 's3', task: { taskId: 'T-3', taskText: '导出视频总是卡顿', matchText: '导出视频总是卡顿' }, privatePhrases: [PRIVATE], threshold: 10, rng: () => 0.99 });
    assert.equal(d3.length, 0, '门拦下的不递（无探针时）');
    const g3 = fx.db.prepare("SELECT * FROM subconscious_gate_log WHERE task_id = 'T-3'").get();
    assert.equal(g3.candidates_blocked, 4);
    assert.equal(g3.delivered, 0);
  } finally {
    if (savedEnv === undefined) delete process.env.FSJ_REMINDER_THRESHOLD; else process.env.FSJ_REMINDER_THRESHOLD = savedEnv;
    fx.db.close();
    cleanupDir(fx.dir);
  }
});
