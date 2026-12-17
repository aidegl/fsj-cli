// skills-gate — 技能白名单守护巡检（台账㊰，01 派 12-17；ChatCut 往全局目录装 26 技能之防复发）
// 职责单一：每 SKILLS_GATE_INTERVAL_MS（默认 10 分钟）跑一次 checkSkills()，
// 结果写 runtimeDir/skills-gate-state.json；违规（含 chatcut- 前缀等一切白名单外技能）时
// 报警一次并写 svc 日志，恢复时记恢复。悬浮窗经 services.json 探活显示，详情走状态文件与日志。
// 红线：只读扫描，不改不删任何技能目录；正身白名单 D:/Item/fsj4/scripts/global-skills-allowlist.json。
import { appendFileSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { checkSkills } from '../doc/skills-check.mjs';

const INTERVAL_MS = Number(process.env.SKILLS_GATE_INTERVAL_MS || 10 * 60 * 1000);
const RUNTIME_DIR = process.env.FSJ_SVC_RUNTIME_DIR || 'C:/temp/fsj-logs/svc';
const STATE_PATH = resolve(RUNTIME_DIR, 'skills-gate-state.json');
const LOG_PATH = resolve(RUNTIME_DIR, 'skills-gate.log');
const HEARTBEAT_PATH = resolve(RUNTIME_DIR, 'skills-gate.heartbeat');

function nowIso8() {
  // 12-18 01 验收修正：统一为「带时区偏移的本地时间」（YYYY-MM-DD HH:mm:ss+08:00），
  // 与 fsj svc 其余日志同口径；此前写 UTC 无时区，读者会把下午四点看成夜里零点。
  const d = new Date();
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const pad = (n) => String(Math.abs(n)).padStart(2, '0');
  const hh = pad(Math.floor(Math.abs(off) / 60));
  const mm = pad(Math.abs(off) % 60);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${hh}:${mm}`;
}

function writeState(state) {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), 'utf8');
}

function log(line) {
  try {
    appendFileSync(LOG_PATH, `[${nowIso8()}] ${line}\n`, 'utf8');
  } catch { /* 日志失败不致命 */ }
}

let lastViolationFingerprint = '';

async function patrol() {
  let res;
  try {
    res = checkSkills();
  } catch (err) {
    const state = { ok: false, error: err.message, ts: nowIso8(), interval_ms: INTERVAL_MS };
    writeState(state);
    log(`check_error ${err.message}`);
    return;
  }
  const fp = res.violations.map((v) => `${v.scope}:${v.name}`).sort().join('|');
  const changed = fp !== lastViolationFingerprint;
  writeState({
    ok: res.ok,
    ts: nowIso8(),
    interval_ms: INTERVAL_MS,
    checked_dirs: res.checked_dirs,
    violation_count: res.violation_count,
    violations: res.violations.map((v) => ({ scope: v.scope, name: v.name, path: v.path, kind: v.kind })),
    allowlist_path: res.allowlist_path,
  });
  try { writeFileSync(HEARTBEAT_PATH, nowIso8(), 'utf8'); } catch { /* noop */ }
  if (res.ok) {
    if (changed && lastViolationFingerprint) log('recovered 所有越权技能已清，恢复绿灯');
  } else if (changed) {
    // 只在违规集合变化时报警一次，不重复刷屏
    log(`ALERT 越权技能 ${res.violation_count} 个：${fp}`);
    for (const v of res.violations) log(`ALERT ${v.scope_label} | ${v.name} | ${v.path}（${v.kind === 'symlink' ? '软链接' : '目录'}）`);
    log('ALERT 处理：047/052/01 有权挪——整体挪进 D:/Item/fsj-quarantine/（不删），挪完跑 fsj check skills、回读 skills-gate-state.json、记一行、报 01；非全机/全员通用技能挪回个人据点；确需入白名单须经东城或 01 审批登记。chatcut- 前缀先看 ChatCut agent.log 修改时间，十分钟内有活动先报 01 再动。');
  }
  lastViolationFingerprint = fp;
}

async function main() {
  log(`started pid=${process.pid} interval_ms=${INTERVAL_MS} state=${STATE_PATH}`);
  writeState({ ok: null, ts: nowIso8(), interval_ms: INTERVAL_MS, note: 'starting' });
  await patrol();
  const timer = setInterval(patrol, INTERVAL_MS);
  timer.unref?.();
  // 常驻：不退出（进程守护探活靠进程存在）
  setInterval(() => {}, 1 << 30);
}

main().catch((err) => { log(`fatal ${err && err.stack || err}`); process.exit(1); });
