// 技能使用记录——离线采集与汇总（052 2026-12-25；口径由 01 12-24 定，台账第四件；026 12-25 五处调整）
//
// 记什么：只记「事件元数据」——谁、何时、加载了哪个技能、出自哪个会话。**不读、不存、不输出任何对话内容与提示词。**
// 「加载」的口径：只算对话里显式调用了 Skill 工具的；照着技能说明文件直接读、或直接跑技能里的脚本，不算。
//   （026 12-25 指出：061 用 character-card 和 notion-cover 出过卡和封面，但不是通过 Skill 工具调用的，
//    所以这些技能在表里显示为「从没加载过」——这是口径边界，不是漏采。表头写清楚，看的人别误当清池依据。）
// 怎么采：不给人装钩子（一条坏钩子会拖慢全队）。各会话的记录文件本来就记着每次工具调用，
//   这里离线读它、只把「Skill 工具被调用」的那一行挑出来。流式逐行读，先用字符串过滤再解析——
//   记录文件合计有好几个 GB，逐行都解析一遍太慢。
// 怎么认人：会话记录按「启动它的工作目录」分文件夹，文件夹名是路径的转义形态，
//   形如 D--Item-fsj4-agents-108-052-xiaofeng → 052。对不上的（在 fsj-cli、社区仓等目录下开的会话）记为未归属，如实列出。
// 幂等：同一会话、同一技能、同一时刻只算一次——记录被重读不会翻倍。
// 第一版范围（01 定）：只出汇总表，不入库、不挂守护。「fsj 命令调用」那一类事件另由 fsj.mjs 入口埋点补充，不在这里。
// 未覆盖：Mac 上两个人的会话记录不在本机，由调用方在输出里标明。
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export const DEFAULT_PROJECTS_DIR = 'C:/Users/99739/.claude/projects';
export const SKILL_MARKERS = ['"name":"Skill"', '"name": "Skill"'];

/** 会话记录所在文件夹名 → 人的编号；不是据点下开的会话回 null */
export function agentOfProjectKey(key) {
  const m = /-agents-\d+-(\d{3})-[a-z]+$/i.exec(String(key || ''));
  return m ? m[1] : null;
}

/** 一行记录里的技能加载事件（可能一条消息里调了多个技能）。没有就回空数组 */
export function skillEventsOfLine(line, fallback = {}) {
  if (!SKILL_MARKERS.some((m) => line.includes(m))) return [];
  let j;
  try { j = JSON.parse(line); } catch { return []; }
  const content = Array.isArray(j?.message?.content) ? j.message.content : [];
  const sessionId = String(j.sessionId ?? fallback.sessionId ?? '');
  const out = [];
  for (const b of content) {
    if (!b || b.type !== 'tool_use' || b.name !== 'Skill') continue;
    const skill = String(b.input?.skill ?? '').trim();
    if (skill) out.push({ skill, used_at: String(j.timestamp ?? ''), session_id: sessionId });
  }
  return out;
}

/**
 * 扫全部会话记录，收集技能加载事件。
 * @returns {Promise<{ events: Array<{agent_id: string|null, project_key: string, session_id: string, skill: string, used_at: string}>, files: number, bytes: number, unreadable: string[] }>}
 */
export async function scanSkillUsage({ projectsDir = DEFAULT_PROJECTS_DIR } = {}) {
  const events = [];
  const seen = new Set();
  let files = 0; let bytes = 0;
  const unreadable = [];
  if (!existsSync(projectsDir)) return { events, files, bytes, unreadable };
  const isTs = (s) => Number.isFinite(Date.parse(s));
  for (const key of readdirSync(projectsDir)) {
    const pdir = join(projectsDir, key);
    let st;
    try { st = statSync(pdir); } catch { continue; }
    if (!st.isDirectory()) continue;
    const agentId = agentOfProjectKey(key);
    for (const f of readdirSync(pdir)) {
      if (!f.endsWith('.jsonl')) continue;
      const fp = join(pdir, f);
      try { bytes += statSync(fp).size; } catch { continue; }
      files++;
      const sessionIdFromFile = f.replace(/\.jsonl$/, '');
      const rl = createInterface({ input: createReadStream(fp, { encoding: 'utf8' }), crlfDelay: Infinity });
      try {
        for await (const line of rl) {
          for (const e of skillEventsOfLine(line, { sessionId: sessionIdFromFile })) {
            if (!isTs(e.used_at)) continue;
            const sid = e.session_id || sessionIdFromFile;
            const dedupe = `${sid}\u0000${e.skill}\u0000${e.used_at}`;
            if (seen.has(dedupe)) continue;
            seen.add(dedupe);
            events.push({ agent_id: agentId, project_key: key, session_id: sid, skill: e.skill, used_at: e.used_at });
          }
        }
      } catch (err) {
        unreadable.push(fp);
      }
    }
  }
  return { events, files, bytes, unreadable };
}

/**
 * 汇总：按「人 × 技能」出近 N 天各用了几次、涉及几个会话、上次什么时候用；以及按日序列（026 12-25 调整）。
 * @param {Array<{agent_id: string|null, skill: string, used_at: string, session_id: string}>} events
 * @param {{ now?: number, windows?: number[], agent?: string|null, skill?: string }} o
 */
export function summarize(events, { now = Date.now(), windows = [7, 30], agent = undefined, skill = undefined } = {}) {
  const win = [...new Set(windows)].sort((a, b) => a - b);
  const cell = () => ({ total: 0, sessions: new Set(), last: 0, win: Object.fromEntries(win.map((d) => [d, 0])), daily: {} });
  const byPair = new Map();
  const bySkill = new Map();
  const people = new Set();
  const dailyMap = new Map(); // 'YYYY-MM-DD' → { loads, sessions: Set }
  for (const e of events) {
    if (agent !== undefined && (e.agent_id ?? null) !== agent) continue;
    if (skill !== undefined && e.skill !== skill) continue;
    const who = e.agent_id ?? null;
    const t = Date.parse(e.used_at);
    if (!Number.isFinite(t)) continue;
    if (who) people.add(who);
    const day = new Date(t).toISOString().slice(0, 10);
    let dl = dailyMap.get(day);
    if (!dl) dailyMap.set(day, dl = { loads: 0, sessions: new Set() });
    dl.loads++; dl.sessions.add(e.session_id);
    let pair = byPair.get(`${who}\u0000${e.skill}`);
    if (!pair) byPair.set(`${who}\u0000${e.skill}`, pair = { agent_id: who, skill: e.skill, ...cell() });
    let sk = bySkill.get(e.skill);
    if (!sk) bySkill.set(e.skill, sk = { skill: e.skill, ...cell() });
    for (const c of [pair, sk]) {
      c.total++;
      c.sessions.add(e.session_id);
      if (t > c.last) c.last = t;
      c.daily[day] = (c.daily[day] || 0) + 1;
      for (const d of win) if (t >= now - d * 86400000) c.win[d]++;
    }
  }
  const rank = (a, b) => (b.win[win[0]] - a.win[win[0]]) || (b.total - a.total) || a.skill.localeCompare(b.skill);
  const daily = [...dailyMap.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([date, v]) => ({ date, loads: v.loads, sessions: v.sessions.size }));
  const peopleObjects = [...people].sort().map((id) => {
    const pe = events.filter((e) => (e.agent_id ?? null) === id);
    const sess = new Set(pe.map((e) => e.session_id));
    return { agent_id: id, loads: pe.length, sessions: sess.size };
  });
  return {
    windows: win,
    pairs: [...byPair.values()].map((x) => ({ ...x, sessions: x.sessions.size })).sort((a, b) => rank(a, b) || String(a.agent_id).localeCompare(String(b.agent_id))),
    skills: [...bySkill.values()].map((x) => ({ ...x, sessions: x.sessions.size })).sort(rank),
    people: peopleObjects,
    daily,
  };
}

/** 技能池：各处登记的技能目录名（组织库、各人据点、用户全局）。带登记日期和覆盖范围（026 12-25 调整） */
export function collectSkillPool({ fsjRoot = 'D:/Item/fsj4', userHome = 'C:/Users/99739' } = {}) {
  const dirs = [
    { path: join(fsjRoot, '.claude', 'skills'), covered: true, gitRoot: fsjRoot },
    { path: join(userHome, '.claude', 'skills'), covered: true, gitRoot: null },
    { path: join(userHome, '.agents', 'skills'), covered: true, gitRoot: null },
  ];
  const agentsDir = join(fsjRoot, 'agents', '108');
  if (existsSync(agentsDir)) {
    for (const a of readdirSync(agentsDir)) {
      const p = join(agentsDir, a, '.claude', 'skills');
      if (existsSync(p)) dirs.push({ path: p, covered: true, gitRoot: fsjRoot });
    }
  }
  const pool = new Map(); // 技能名 → { where: [...], registered_at: ISO 日期, covered: 布尔 }
  for (const { path: d, covered, gitRoot } of dirs) {
    let names;
    try { names = readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const n of names) {
      if (!n.isDirectory() || n.name.startsWith('.')) continue;
      const skillMd = join(d, n.name, 'SKILL.md');
      if (!existsSync(skillMd)) continue;
      let regDate = '';
      // 登记日期优先取 git 首次提交时间（git checkout/rebase 会碰 mtime，不可靠——026 12-25 指出）
      if (gitRoot) {
        try {
          const rel = skillMd.replace(/\\/g, '/').replace(gitRoot.replace(/\\/g, '/') + '/', '');
          const out = execFileSync('git', ['-C', gitRoot, 'log', '--follow', '--diff-filter=A', '--format=%ad', '--date=short', '--', rel], { encoding: 'utf8', timeout: 5000 });
          regDate = out.trim().split('\n').pop() || '';
        } catch {}
      }
      if (!regDate) { try { regDate = statSync(skillMd).mtime.toISOString().slice(0, 10); } catch {} }
      const entry = pool.get(n.name);
      if (entry) {
        entry.where.push(d.replace(/\\/g, '/'));
        if (!entry.covered && covered) entry.covered = true;
        if (regDate < entry.registered_at) entry.registered_at = regDate; // 最早日期
      } else {
        pool.set(n.name, { skill: n.name, where: [d.replace(/\\/g, '/')], registered_at: regDate, covered });
      }
    }
  }
  return pool;
}
