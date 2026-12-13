// fsj mem · 把「开新活时递提醒」的会话钩子装进某个据点的 .claude/settings.local.json
// 谁的据点谁跑：幂等、改之前先把原文件备份到据点外、文件不是合法 JSON 就拒绝改（不猜、不覆盖别人的配置）
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const HOOK_EVENT = 'UserPromptSubmit';
export const HOOK_COMMAND = `node ${resolve(HERE, '../../bin/fsj.mjs').replace(/\\/g, '/')} mem sub ask`;
const MARK = ' mem sub ask';

export function defaultBackupDir() {
  return process.platform === 'win32' ? 'C:/temp/fsj-logs/svc/hook-backups' : resolve(tmpdir(), 'fsj-logs/hook-backups');
}

const isOurs = (h) => Boolean(h) && typeof h === 'object' && typeof h.command === 'string' && h.command.includes(MARK);

function loadSettings(path) {
  if (!existsSync(path)) return { exists: false, data: {} };
  let data;
  try { data = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')); } catch {
    throw new Error(`${path} 不是合法 JSON，拒绝改动（先手工修好再装）`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${path} 顶层不是对象，拒绝改动`);
  const { hooks } = data;
  if (hooks !== undefined && (!hooks || typeof hooks !== 'object' || Array.isArray(hooks))) throw new Error(`${path} 的 hooks 不是对象，拒绝改动`);
  const groups = hooks?.[HOOK_EVENT];
  if (groups !== undefined && !Array.isArray(groups)) throw new Error(`${path} 的 hooks.${HOOK_EVENT} 不是数组，拒绝改动`);
  return { exists: true, data };
}

const stamp = (now) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
};

export function planHook({ cwd, command = HOOK_COMMAND, backupDir = defaultBackupDir(), uninstall = false, now = new Date() }) {
  const settingsPath = resolve(cwd, '.claude/settings.local.json');
  const { exists, data } = loadSettings(settingsPath);
  const groups = data.hooks?.[HOOK_EVENT] || [];
  const installed = groups.some((g) => Array.isArray(g?.hooks) && g.hooks.some(isOurs));
  const backupPath = (exists && (installed || !uninstall))
    ? resolve(backupDir, `${stamp(now)}-${basename(resolve(cwd))}.settings.local.json`)
    : null;
  let after = data;
  if (uninstall && installed) {
    const kept = [];
    for (const g of groups) {
      if (!Array.isArray(g?.hooks) || !g.hooks.some(isOurs)) { kept.push(g); continue; }
      const rest = g.hooks.filter((h) => !isOurs(h));
      if (rest.length) kept.push({ ...g, hooks: rest });
    }
    after = { ...data, hooks: { ...(data.hooks || {}) } };
    if (kept.length) after.hooks[HOOK_EVENT] = kept;
    else delete after.hooks[HOOK_EVENT];
    if (!Object.keys(after.hooks).length) delete after.hooks;
  } else if (!uninstall && !installed) {
    after = { ...data, hooks: { ...(data.hooks || {}), [HOOK_EVENT]: [...groups, { hooks: [{ type: 'command', command, timeout: 5 }] }] } };
  }
  return {
    action: uninstall ? 'uninstall' : 'install',
    settings_path: settingsPath,
    existed: exists,
    installed,
    changed: JSON.stringify(after) !== JSON.stringify(data),
    backup_path: backupPath,
    command,
    before: data,
    after,
  };
}

export function applyHook(plan) {
  if (!plan.changed) return { ...plan, wrote: false };
  mkdirSync(dirname(plan.settings_path), { recursive: true });
  if (plan.backup_path) {
    mkdirSync(dirname(plan.backup_path), { recursive: true });
    copyFileSync(plan.settings_path, plan.backup_path);
  }
  const tmp = `${plan.settings_path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(plan.after, null, 2)}\n`, 'utf8');
  renameSync(tmp, plan.settings_path);
  return { ...plan, wrote: true };
}
