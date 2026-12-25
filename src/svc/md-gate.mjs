// md-gate — 全库文档头守护巡检（01 派 12-25：门只在「提交那一刻」查「本次暂存的文件」，
// 没人提交的文档永远没人拦，所以存量又堆到 98 份。这里每天把全仓跑一遍，不合规就亮灯、写日志。）
// 职责单一：每 MD_GATE_INTERVAL_MS（默认 24 小时）跑一次 checkAll()（＝fsj check md 全仓），
// 结果写 runtimeDir/md-gate-state.json；不合规清单有变化时报一次警并写 svc 日志，清零时记恢复。
// 红线：只读扫描，不改不删任何文档；要修由人跑 fsj check md --fix 或按打回单改。
// 手动跑一次看结果：fsj svc md-gate --once
import { appendFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { checkAll } from '../doc/md-check.mjs';

const INTERVAL_MS = Number(process.env.MD_GATE_INTERVAL_MS || 24 * 3600 * 1000);
const REPO = process.env.MD_GATE_REPO || 'D:/Item/fsj4';
const RUNTIME_DIR = process.env.FSJ_SVC_RUNTIME_DIR || 'D:/Item/fsj-run/svc';
const STATE_PATH = resolve(RUNTIME_DIR, 'md-gate-state.json');
const LOG_PATH = resolve(RUNTIME_DIR, 'md-gate.log');
const HEARTBEAT_PATH = resolve(RUNTIME_DIR, 'md-gate.heartbeat');

function nowIso8() {
  // 与 fsj svc 其余日志同口径：带时区偏移的本地时间
  const d = new Date(); const off = -d.getTimezoneOffset(); const sign = off >= 0 ? '+' : '-';
  const pad = (n) => String(Math.abs(n)).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}

const CN = { bad_ctime: '创建时间格式不对', bad_utime: '更新时间格式不对', future_ctime: '创建时间写到未来', future_utime: '更新时间写到未来', late_ctime: '创建时间晚于第一次进 git', utime_after_write: '更新时间晚于最后写入', missing_user_rowid: '缺身份证号', bad_user_rowid: '身份证号不对', wrong_owner: '身份证号是别人的', unknown_user_rowid: '身份证号不在名单里', erp_rowid: '身份证号填成了成员表编号', missing_aliases: '缺中文标题', alias_not_chinese: '中文标题里没有中文', empty_aliases: '中文标题是空的', bad_key: '键名不合规', old_key: '用了旧键 usr_rowid', dup_key: '键重复', no_frontmatter: '没有文档头', missing_ctime: '缺创建时间', missing_utime: '缺更新时间', time_order: '创建时间比更新时间还晚', bad_filename: '文件名不是英文小写', file_limit: '据点超过 100 个文件', unreadable: '读不了' };

// 把一轮检查结果压成状态文件要的样子（纯函数，方便测）
export function summarize(res, extra = {}) {
  const siteOf = (p) => { const s = String(p).split('\\').join('/').split('/'); return (s[0] === 'agents' && s[1] === '108') ? s[2].slice(0, 3) : (s.length >= 3 ? s.slice(0, 2).join('/') : s[0]); };
  const bad = res.files.filter((f) => !f.ok);
  const norm = (p) => String(p).split(String.fromCharCode(92)).join("/");
  const byCode = {}; const bySite = {};
  for (const f of bad) {
    bySite[siteOf(f.path)] = (bySite[siteOf(f.path)] || 0) + 1;
    for (const v of f.violations) byCode[v.code] = (byCode[v.code] || 0) + 1;
  }
  return {
    ok: bad.length === 0, ts: extra.ts || '', interval_ms: extra.interval_ms || INTERVAL_MS, repo: extra.repo || REPO,
    checked: res.checked, failed: bad.length, by_code: byCode, by_site: bySite,
    hints_late_ctime: res.files.reduce((n, f) => n + f.hints.filter((h) => h.code === 'late_ctime').length, 0),
    over_limit: (res.outposts || []).filter((o) => o.over_limit).map((o) => ({ name: o.name, files: o.files })),
    violations: bad.map((f) => ({ path: norm(f.path), codes: f.violations.map((v) => v.code), first: CN[f.violations[0].code] || f.violations[0].message, line: f.violations[0].line })),
  };
}

export const fingerprint = (state) => state.violations.map((v) => v.path).sort().join('|');

function log(line) { try { appendFileSync(LOG_PATH, `[${nowIso8()}] ${line}\n`, 'utf8'); } catch { /* 日志失败不致命 */ } }
function heartbeat() { try { writeFileSync(HEARTBEAT_PATH, nowIso8(), 'utf8'); } catch { /* noop */ } }

export async function patrolOnce({ lastFingerprint = '' } = {}) {
  let state;
  try { state = summarize(checkAll({ cwd: REPO }), { ts: nowIso8() }); }
  catch (err) {
    writeFileSync(STATE_PATH, JSON.stringify({ ok: false, error: err.message, ts: nowIso8(), interval_ms: INTERVAL_MS, repo: REPO }, null, 2), 'utf8');
    log(`check_error ${err.message}`);
    return { state: null, fingerprint: '' };
  }
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), 'utf8'); heartbeat();
  const fp = fingerprint(state);
  if (state.ok) { if (lastFingerprint) log(`recovered 全仓文档头全部合规（查了 ${state.checked} 份），恢复绿灯`); }
  else if (fp !== lastFingerprint) {
    const by = Object.entries(state.by_site).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}×${v}`).join('、');
    log(`ALERT 全仓文档头不合规 ${state.failed} 份（共查 ${state.checked} 份）：${by}`);
    for (const v of state.violations.slice(0, 40)) log(`ALERT ${v.path}（第 ${v.line} 行 ${v.first}）`);
    if (state.violations.length > 40) log(`ALERT …其余 ${state.violations.length - 40} 份见 md-gate-state.json`);
    log('ALERT 处理：047 按据点出打回单发本人改；本人不在班由 01 转达。机器能改的由 047 跑 fsj check md --fix（先 --dry-run），只改文档头不动正文，按据点分批提交。');
  }
  return { state, fingerprint: fp };
}

// 入口：cli.mjs 显式调用（不从本文件 import 时自启，免得测试一 import 就起常驻）
export async function runMdGate(args = []) {
  if (args.includes('--once')) {
    const { state } = await patrolOnce();
    if (!state) { console.error('✘ 跑不了，见 ' + LOG_PATH); process.exit(2); }
    const head = `【md-gate】查了 ${state.checked} 份：${state.checked - state.failed} 份合规，${state.failed} 份不合规`;
    console.log(state.ok ? head : `✘ ${head}`);
    for (const v of state.violations) console.log(`  ${v.path}（第 ${v.line} 行 ${v.first}）`);
    console.log(`  状态文件：${STATE_PATH}`);
    process.exit(state.ok ? 0 : 1);
  }
  log(`started pid=${process.pid} interval_ms=${INTERVAL_MS} repo=${REPO} state=${STATE_PATH}`);
  writeFileSync(STATE_PATH, JSON.stringify({ ok: null, ts: nowIso8(), interval_ms: INTERVAL_MS, repo: REPO, note: 'starting' }, null, 2), 'utf8');
  let fp = (await patrolOnce()).fingerprint;
  const timer = setInterval(async () => { fp = (await patrolOnce({ lastFingerprint: fp })).fingerprint; }, INTERVAL_MS);
  timer.unref?.();
  setInterval(() => {}, 1 << 30); // 常驻：进程守护探活靠进程存在
}
