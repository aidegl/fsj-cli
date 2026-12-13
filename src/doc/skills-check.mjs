// fsj check skills — 全局与组织级技能白名单校验（P0 防污染红线）
// 正身白名单：D:/Item/fsj4/scripts/global-skills-allowlist.json
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const DEFAULT_ALLOWLIST_PATH = 'D:/Item/fsj4/scripts/global-skills-allowlist.json';

function toNativePath(p) {
  return process.platform === 'win32' ? resolve(p).replace(/\//g, '\\') : resolve(p);
}

export function loadAllowlist(allowlistPath = null) {
  const fullPath = resolve(allowlistPath || process.env.FSJ_SKILLS_ALLOWLIST || DEFAULT_ALLOWLIST_PATH);
  if (!existsSync(fullPath)) {
    throw new Error(`找不到技能白名单文件：${toNativePath(fullPath)}`);
  }
  const raw = JSON.parse(readFileSync(fullPath, 'utf8'));
  if (!raw || typeof raw !== 'object') {
    throw new Error(`技能白名单格式无效：${toNativePath(fullPath)}`);
  }
  return {
    path: toNativePath(fullPath),
    user_global_dir: raw.user_global_dir || '',
    user_global_allowed: Array.isArray(raw.user_global_allowed) ? raw.user_global_allowed.map(String) : [],
    org_fsj4_dir: raw.org_fsj4_dir || '',
    org_fsj4_allowed: Array.isArray(raw.org_fsj4_allowed) ? raw.org_fsj4_allowed.map(String) : [],
  };
}

function scanSkillDir(dirPath, allowedList, scope, scopeLabel) {
  const nativeDir = dirPath ? toNativePath(dirPath) : '';
  const allowed = new Set(allowedList);
  if (!dirPath || !existsSync(dirPath)) {
    return {
      scope,
      scope_label: scopeLabel,
      dir: nativeDir,
      exists: false,
      allowed: [...allowed],
      found: [],
      violations: [],
    };
  }
  const entries = readdirSync(dirPath, { withFileTypes: true });
  const found = [];
  const violations = [];
  for (const ent of entries) {
    const isLink = ent.isSymbolicLink();
    const isDir = ent.isDirectory();
    if (!isDir && !isLink) continue;
    const full = toNativePath(join(dirPath, ent.name));
    const kind = isLink ? 'symlink' : 'dir';
    found.push({ name: ent.name, path: full, kind, allowed: allowed.has(ent.name) });
    if (!allowed.has(ent.name)) {
      violations.push({
        code: 'unauthorized_skill',
        scope,
        scope_label: scopeLabel,
        name: ent.name,
        path: full,
        kind,
        message: `越权技能 "${ent.name}" 不在${scopeLabel}白名单内：${full}`,
      });
    }
  }
  found.sort((a, b) => a.name.localeCompare(b.name));
  violations.sort((a, b) => a.name.localeCompare(b.name));
  return {
    scope,
    scope_label: scopeLabel,
    dir: nativeDir,
    exists: true,
    allowed: [...allowed],
    found,
    violations,
  };
}

export function checkSkills({ allowlistPath = null, userGlobalDir = null, orgFsj4Dir = null } = {}) {
  const cfg = loadAllowlist(allowlistPath);
  const userDir = userGlobalDir || cfg.user_global_dir;
  const orgDir = orgFsj4Dir || cfg.org_fsj4_dir;

  const scopes = [
    scanSkillDir(userDir, cfg.user_global_allowed, 'user_global', '用户全局技能目录'),
    scanSkillDir(orgDir, cfg.org_fsj4_allowed, 'org_fsj4', '组织级技能目录'),
  ];
  const violations = scopes.flatMap((s) => s.violations);

  return {
    ok: violations.length === 0,
    allowlist_path: cfg.path,
    checked_dirs: scopes.length,
    violation_count: violations.length,
    scopes,
    violations,
  };
}

export function formatSkillsReport(res) {
  const lines = [];
  if (res.ok) {
    lines.push(`【fsj check skills】✓ 通过（白名单：${res.allowlist_path}）`);
    for (const sc of res.scopes) {
      const names = sc.found.map((f) => f.name).join(', ') || '（空）';
      lines.push(`  - ${sc.scope_label}（${sc.dir}）：${sc.found.length} 项合规 [${names}]`);
    }
    return lines.join('\n');
  }
  lines.push(`【fsj check skills】✘ P0 越权报警：发现 ${res.violation_count} 个白名单外技能（白名单：${res.allowlist_path}）`);
  for (const v of res.violations) {
    lines.push(`  [P0] ${v.scope_label} | 越权技能：${v.name}（${v.kind === 'symlink' ? '软链接' : '目录'}）`);
    lines.push(`       完整路径：${v.path}`);
  }
  lines.push('  处理：非全机/全员通用技能一律挪回个人据点 .claude/skills/；确需入白名单须经东城或 01 审批并登记白名单。');
  return lines.join('\n');
}

export async function run(argv = [], { json = false } = {}) {
  let allowlistPath = null;
  let userGlobalDir = null;
  let orgFsj4Dir = null;
  let wantJson = json;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') wantJson = true;
    else if (a === '--allowlist' && argv[i + 1]) allowlistPath = argv[++i];
    else if (a === '--user-dir' && argv[i + 1]) userGlobalDir = argv[++i];
    else if (a === '--org-dir' && argv[i + 1]) orgFsj4Dir = argv[++i];
    else if (a === '-h' || a === '--help') {
      console.log('用法：fsj check skills [--allowlist <白名单.json>] [--user-dir <目录>] [--org-dir <目录>] [--json]');
      return 0;
    }
  }
  try {
    const res = checkSkills({ allowlistPath, userGlobalDir, orgFsj4Dir });
    if (wantJson) console.log(JSON.stringify(res, null, 2));
    else console.log(formatSkillsReport(res));
    return res.ok ? 0 : 1;
  } catch (err) {
    if (wantJson) console.log(JSON.stringify({ ok: false, error: err.message }, null, 2));
    else console.error(`【fsj check skills】✘ 错误：${err.message}`);
    return 2;
  }
}
