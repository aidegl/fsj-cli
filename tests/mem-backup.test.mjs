// fsj mem backup 测试（零外部依赖，Node 22+ node:test + node:assert）
// 三个要害：①正在写的库（WAL 里还有没落盘的写入）也能备全 ②源库一个字节都不被改 ③保留策略只清「这个人」的旧份
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { backupMemDb, stampOf, DEFAULT_KEEP } from '../src/mem/backup.mjs';

function workdir() {
  return mkdtempSync(join(tmpdir(), 'fsj-mem-backup-'));
}

// 建一个小记忆库：有登记主人的 mem_config，有数据表
function makeDb(path, agent, rows) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('CREATE TABLE IF NOT EXISTS mem_config (key TEXT PRIMARY KEY, value TEXT)');
  db.exec('CREATE TABLE IF NOT EXISTS subconscious_insights (id INTEGER PRIMARY KEY, title TEXT)');
  db.prepare('INSERT OR REPLACE INTO mem_config VALUES (?, ?)').run('agent_id', agent);
  const ins = db.prepare('INSERT INTO subconscious_insights (title) VALUES (?)');
  for (let i = 0; i < rows; i++) ins.run(`经验 ${i}`);
  return db;
}

const count = (p) => {
  const db = new DatabaseSync(p, { readOnly: true });
  try { return db.prepare('SELECT COUNT(*) AS c FROM subconscious_insights').get().c; } finally { db.close(); }
};

test('stampOf：YYYYMMDD-HHMM，本地时间，各位补零', () => {
  assert.equal(stampOf(new Date(2026, 0, 5, 7, 3)), '20260105-0703');
  assert.equal(stampOf(new Date(2026, 11, 24, 20, 21)), '20261224-2021');
});

test('基本备份：行数一致、完整性 ok、文件名带归属与时间戳', () => {
  const dir = workdir();
  const src = join(dir, 'memory.db');
  makeDb(src, '052', 12).close();
  const out = join(dir, 'backups');
  const res = backupMemDb({ dbPath: src, backupDir: out, now: new Date(2026, 11, 24, 20, 30) });
  assert.equal(res.ok, true);
  assert.equal(res.agentId, '052');
  assert.match(res.file.replace(/\\/g, '/'), /\/backups\/052-memory-20261224-2030\.db$/);
  assert.equal(existsSync(res.file), true);
  assert.equal(count(res.file), 12);
  assert.equal(res.removed.length, 0);
  assert.ok(res.sizeBytes > 0);
});

test('正在写的库也能备全：写连接不关（写入还在 WAL 里没落盘），备份里一条不少', () => {
  const dir = workdir();
  const src = join(dir, 'memory.db');
  const writer = makeDb(src, '061', 5); // 不关：保持写入中
  try {
    const res = backupMemDb({ dbPath: src, backupDir: join(dir, 'backups') });
    assert.equal(res.agentId, '061');
    assert.equal(count(res.file), 5);
  } finally {
    writer.close();
  }
});

test('源库不被改：备份前后表里的数据一模一样', () => {
  const dir = workdir();
  const src = join(dir, 'memory.db');
  makeDb(src, '004', 9).close();
  const before = new DatabaseSync(src, { readOnly: true });
  const rowsBefore = JSON.stringify(before.prepare('SELECT * FROM subconscious_insights ORDER BY id').all());
  const cfgBefore = JSON.stringify(before.prepare('SELECT * FROM mem_config ORDER BY key').all());
  before.close();
  backupMemDb({ dbPath: src, backupDir: join(dir, 'backups') });
  const after = new DatabaseSync(src, { readOnly: true });
  assert.equal(JSON.stringify(after.prepare('SELECT * FROM subconscious_insights ORDER BY id').all()), rowsBefore);
  assert.equal(JSON.stringify(after.prepare('SELECT * FROM mem_config ORDER BY key').all()), cfgBefore);
  after.close();
});

test('保留策略：只留最新 N 份，只清「这个人」的旧份，别人的备份不碰', () => {
  const dir = workdir();
  const src = join(dir, 'memory.db');
  makeDb(src, '052', 1).close();
  const out = join(dir, 'backups');

  const runs = [
    new Date(2026, 11, 20, 3, 30),
    new Date(2026, 11, 22, 3, 30),
    new Date(2026, 11, 24, 3, 30),
  ];
  const resList = runs.map((now) => backupMemDb({ dbPath: src, backupDir: out, keep: 2, now }));
  assert.equal(resList[0].removed.length, 0);
  assert.equal(resList[1].removed.length, 0);
  assert.deepEqual(resList[2].removed, ['052-memory-20261220-0330.db']); // 清掉最旧那份
  const files = readdirSync(out).filter((f) => f.startsWith('052-')).sort();
  assert.deepEqual(files, ['052-memory-20261222-0330.db', '052-memory-20261224-0330.db']);
});

test('别人的备份与不相干文件不会被清', () => {
  const dir = workdir();
  const src = join(dir, 'memory.db');
  makeDb(src, '052', 1).close();
  const out = join(dir, 'backups');
  backupMemDb({ dbPath: src, backupDir: out, now: new Date(2026, 11, 24, 3, 30) }); // 建出目录
  writeFileSync(join(out, '001-memory-20200101-0000.db'), 'not-a-real-db');
  writeFileSync(join(out, 'README.txt'), '说明');
  for (const [d, h] of [[20, 3], [21, 3], [22, 3], [23, 3]]) {
    backupMemDb({ dbPath: src, backupDir: out, keep: 2, now: new Date(2026, 11, d, h, 30) });
  }
  const files = readdirSync(out).sort();
  assert.ok(files.includes('001-memory-20200101-0000.db'), '别人的备份还在');
  assert.ok(files.includes('README.txt'), '不相干文件还在');
  assert.equal(files.filter((f) => f.startsWith('052-')).length, 2);
  assert.equal(readFileSync(join(out, '001-memory-20200101-0000.db'), 'utf8'), 'not-a-real-db');
});

test('库里没登记主人时：按文件名兜底；显式传 agentId 时以它为准并清掉非法字符', () => {
  const dir = workdir();
  const src = join(dir, 'xiaofeng.db');
  const db = new DatabaseSync(src);
  db.exec('CREATE TABLE subconscious_insights (id INTEGER PRIMARY KEY, title TEXT)');
  db.close();
  const out = join(dir, 'backups');
  assert.equal(backupMemDb({ dbPath: src, backupDir: out }).agentId, 'xiaofeng');
  assert.equal(backupMemDb({ dbPath: src, backupDir: out, agentId: '../Evil 052' }).agentId, 'evil052');
});

test('keep 传 0 或不是数字：按默认份数走', () => {
  const dir = workdir();
  const src = join(dir, 'memory.db');
  makeDb(src, '052', 1).close();
  const out = join(dir, 'backups');
  const r1 = backupMemDb({ dbPath: src, backupDir: out, keep: 0, now: new Date(2026, 11, 24, 1, 0) });
  const r2 = backupMemDb({ dbPath: src, backupDir: out, keep: 'abc', now: new Date(2026, 11, 24, 2, 0) });
  assert.equal(r1.kept <= DEFAULT_KEEP, true);
  assert.equal(r2.kept <= DEFAULT_KEEP, true);
  assert.equal(readdirSync(out).length, 2);
});

test('源库不存在：明确报错，不建空备份', () => {
  const dir = workdir();
  const missing = join(dir, 'nope.db');
  assert.throws(() => backupMemDb({ dbPath: missing, backupDir: join(dir, 'backups') }), /记忆库不存在/);
});
