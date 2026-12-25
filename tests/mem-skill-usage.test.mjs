// fsj mem skill-usage 测试（零外部依赖，Node 22+ node:test + node:assert）
// 要害：①只挑得出真正的技能加载事件，正文里长得像的不算 ②按会话所属据点认人 ③同一事件重读不翻倍 ④窗口计数与上次使用对
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentOfProjectKey, skillEventsOfLine, scanSkillUsage, summarize, collectSkillPool } from '../src/mem/skill-usage.mjs';

function cleanupDir(dir) {
  for (let i = 0; i < 8; i++) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch { if (i === 7) return; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60); }
  }
}

// 造一条「工具调用」记录：content 是消息里的内容块数组
const toolLine = ({ ts, session, cwd = 'D:\\Item\\fsj4\\agents\\108\\052·xiaofeng', blocks }) =>
  JSON.stringify({ type: 'assistant', timestamp: ts, sessionId: session, cwd, message: { role: 'assistant', content: blocks } });
const skillBlock = (skill) => ({ type: 'tool_use', name: 'Skill', input: { skill } });
const otherBlock = (name, input = {}) => ({ type: 'tool_use', name, input });

test('agentOfProjectKey：据点下开的会话认出人，别的目录认不出', () => {
  assert.equal(agentOfProjectKey('D--Item-fsj4-agents-108-052-xiaofeng'), '052');
  assert.equal(agentOfProjectKey('D--Item-fsj4-agents-108-001-jingjingzong'), '001');
  assert.equal(agentOfProjectKey('D--Item-fsj-cli'), null);
  assert.equal(agentOfProjectKey('D--Item-dongcheng-ai-community'), null);
  assert.equal(agentOfProjectKey('D--Item-fsj3-teams-zsfy-xiaofeng'), null);
  assert.equal(agentOfProjectKey(''), null);
});

test('skillEventsOfLine：只认工具调用块里的 Skill；正文里长得像的不算；一条消息调两个都收', () => {
  const real = toolLine({ ts: '2026-12-24T10:00:00.000Z', session: 's1', blocks: [otherBlock('Bash', { command: 'ls' }), skillBlock('orca-cli')] });
  assert.deepEqual(skillEventsOfLine(real), [{ skill: 'orca-cli', used_at: '2026-12-24T10:00:00.000Z', session_id: 's1' }]);
  // 陷阱：普通文本里引用了同样的字样，但不是工具调用
  const trap = JSON.stringify({ type: 'user', timestamp: '2026-12-24T10:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '日志里出现过 "name":"Skill" 这样的字' }] } });
  assert.deepEqual(skillEventsOfLine(trap), []);
  // 不是 JSON 的行
  assert.deepEqual(skillEventsOfLine('this is not json "name":"Skill"'), []);
  // 一条消息里调了两个技能
  const two = toolLine({ ts: '2026-12-24T10:00:02.000Z', session: 's1', blocks: [skillBlock('ego-browser'), skillBlock('orca-cli')] });
  assert.deepEqual(skillEventsOfLine(two).map((e) => e.skill), ['ego-browser', 'orca-cli']);
  // 技能名为空的不收
  assert.deepEqual(skillEventsOfLine(toolLine({ ts: '2026-12-24T10:00:03.000Z', session: 's1', blocks: [skillBlock('  ')] })), []);
});

test('scanSkillUsage：跨文件收集、按据点认人、重读不翻倍、坏文件记下来不中断', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fsj-skill-usage-'));
  try {
    const projects = join(root, 'projects');
    const mine = join(projects, 'D--Item-fsj4-agents-108-052-xiaofeng');
    const other = join(projects, 'D--Item-fsj4-agents-108-061-linghushuang');
    const unknown = join(projects, 'D--Item-fsj-cli');
    for (const d of [mine, other, unknown]) mkdirSync(d, { recursive: true });
    const l1 = toolLine({ ts: '2026-12-20T02:00:00.000Z', session: 'a', blocks: [skillBlock('orca-cli')] });
    const l2 = toolLine({ ts: '2026-12-24T12:00:00.000Z', session: 'a', blocks: [skillBlock('ego-browser')] });
    const dup = toolLine({ ts: '2026-12-24T12:00:00.000Z', session: 'a', blocks: [skillBlock('ego-browser')] }); // 同一事件被重写进文件
    writeFileSync(join(mine, 'a.jsonl'), [l1, l2, dup, '{坏掉的半行'].join('\n') + '\n');
    writeFileSync(join(other, 'b.jsonl'), toolLine({ ts: '2026-12-23T09:00:00.000Z', session: 'b', blocks: [skillBlock('notion-cover')] }) + '\n');
    writeFileSync(join(unknown, 'c.jsonl'), toolLine({ ts: '2026-12-24T01:00:00.000Z', session: 'c', blocks: [skillBlock('ego-browser')] }) + '\n');
    writeFileSync(join(mine, 'note.txt'), '不是会话文件，跳过');

    const res = await scanSkillUsage({ projectsDir: projects });
    assert.equal(res.files, 3);
    const key = (e) => `${e.agent_id}|${e.skill}|${e.session_id}|${e.used_at}`;
    const got = res.events.map(key).sort();
    assert.deepEqual(got, [
      '052|ego-browser|a|2026-12-24T12:00:00.000Z',
      '052|orca-cli|a|2026-12-20T02:00:00.000Z',
      '061|notion-cover|b|2026-12-23T09:00:00.000Z',
      'null|ego-browser|c|2026-12-24T01:00:00.000Z', // 在 fsj-cli 目录下开的会话：认不出人，如实记为未归属
    ]);
    assert.equal(res.events.filter((e) => e.skill === 'ego-browser' && e.agent_id === '052').length, 1, '同一事件重复出现只算一次');
    assert.ok(res.bytes > 0);
    assert.deepEqual(res.unreadable, []);
  } finally {
    cleanupDir(root);
  }
});

test('summarize：近 7 天／近 30 天各算各的、上次使用取最新、按人按技能可筛', () => {
  const now = Date.parse('2026-12-25T00:00:00.000Z');
  const day = 86400000;
  const ev = [
    { agent_id: '052', skill: 'orca-cli', used_at: new Date(now - 1 * day).toISOString() },
    { agent_id: '052', skill: 'orca-cli', used_at: new Date(now - 10 * day).toISOString() },
    { agent_id: '052', skill: 'orca-cli', used_at: new Date(now - 40 * day).toISOString() }, // 30 天外，只进总计
    { agent_id: '061', skill: 'orca-cli', used_at: new Date(now - 3 * day).toISOString() },
    { agent_id: null, skill: 'ego-browser', used_at: new Date(now - 2 * day).toISOString() },
  ];
  const s = summarize(ev, { now, windows: [7, 30] });
  const p = (a, sk) => s.pairs.find((x) => x.agent_id === a && x.skill === sk);
  assert.deepEqual([p('052', 'orca-cli').total, p('052', 'orca-cli').win[7], p('052', 'orca-cli').win[30]], [3, 1, 2]);
  assert.equal(p('052', 'orca-cli').last, now - 1 * day, '上次使用取最新那条');
  assert.deepEqual([p(null, 'ego-browser').win[7], p('061', 'orca-cli').win[7]], [1, 1], '未归属的会话按空值归到一行');
  assert.equal(s.pairs[0].agent_id, '052', '近 7 天次数相同，按总计从多到少排——052 的 orca-cli 总计 3 次排第一');
  assert.deepEqual(s.people.map((p) => p.agent_id), ['052', '061']);
  // 按技能跨人汇总
  assert.deepEqual([s.skills.find((x) => x.skill === 'orca-cli').total, s.skills.find((x) => x.skill === 'orca-cli').win[7]], [4, 2]);
  // 筛选
  assert.deepEqual(summarize(ev, { now, windows: [30], agent: '061' }).pairs.map((x) => x.skill), ['orca-cli']);
  assert.equal(summarize(ev, { now, windows: [30], skill: 'ego-browser' }).pairs.length, 1);
  // 空输入
  assert.deepEqual(summarize([], { now }).pairs, []);
});

test('collectSkillPool：只收带 SKILL.md 的技能目录，并记下它登记在哪几处', () => {
  const root = mkdtempSync(join(tmpdir(), 'fsj-skill-pool-'));
  try {
    const mk = (p) => { mkdirSync(p, { recursive: true }); writeFileSync(join(p, 'SKILL.md'), '---\nname: x\n---\n'); };
    mk(join(root, 'fsj4', '.claude', 'skills', 'org-skill'));
    mk(join(root, 'home', '.claude', 'skills', 'ego-browser'));
    mk(join(root, 'fsj4', 'agents', '108', '052·xiaofeng', '.claude', 'skills', 'ego-browser'));
    mkdirSync(join(root, 'home', '.claude', 'skills', 'no-skill-md'), { recursive: true }); // 没有 SKILL.md：不算技能
    const pool = collectSkillPool({ fsjRoot: join(root, 'fsj4'), userHome: join(root, 'home') });
    assert.deepEqual([...pool.keys()].sort(), ['ego-browser', 'org-skill']);
    const eb = pool.get('ego-browser');
    assert.equal(eb.where.length, 2, '同一个技能登记在两处都记下');
    assert.equal(eb.covered, true, '本机登记的覆盖 = true');
    assert.equal(typeof eb.registered_at, 'string', '有登记日期');
  } finally {
    cleanupDir(root);
  }
});
